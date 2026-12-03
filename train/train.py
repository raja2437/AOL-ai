#!/usr/bin/env python3
"""
BurnScan model trainer.

Fits the burned / unburned pixel classifier used by the BurnScan web app from real
fire perimeters, using exactly the same Sentinel-2 pipeline as the browser
(same bucket, scene choice, cloud / smoke masking, offset handling and features).

Input: a GeoJSON FeatureCollection of fire perimeters (EPSG:4326). Each feature needs
  properties.before  'YYYY-MM-DD'  a date shortly before ignition
  properties.after   'YYYY-MM-DD'  a date after containment
  properties.name    optional label
Good sources: NIFC WFIGS / InterAgency Fire Perimeter History (US), MTBS (US),
CWFIS / NBAC (Canada), EFFIS (Europe).

Labels: pixels well inside a perimeter = burned, pixels in a ring outside it =
unburned; a band either side of the line is ignored (perimeters are imprecise,
and unburned islands inside them are real).

Usage
  python train.py perimeters.geojson                 # train, write ../model.json + ../model.js
  python train.py perimeters.geojson --evaluate ../model.json   # score an existing model only
  python train.py perimeters.geojson --cache features.npz      # reuse extracted pixels on reruns
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path

import mgrs as mgrslib
import numpy as np
import rasterio
from pyproj import Transformer
from rasterio.features import rasterize
from rasterio.windows import Window
from scipy import ndimage
from shapely.geometry import Point, shape, mapping
import shapely

# ---- constants: keep in sync with engine.js -----------------------------------------
BUCKET = "https://sentinel-cogs.s3.us-west-2.amazonaws.com"
PREFIX = "sentinel-s2-l2a-cogs"
RES = 20
PIXEL_HA = RES * RES / 10000
MIN_REFL, DARK_SUM = 1e-4, 0.02
SCL_NODATA, SCL_SAT, SCL_WATER, SCL_SNOW = 0, 1, 6, 11
SCL_CLOUDY = {3, 8, 9, 10}
FEATURES = ["dNBR", "postNBR", "preNBR", "dNBR2"]
DEFAULTS = dict(window_days=20, max_scenes=4, max_cloud=95, aot_threshold=0.6, cloud_buffer=2)
SCENE_RE = re.compile(r"/(S2[A-D])_(\d{1,2}[C-X][A-Z]{2})_(\d{8})_(\d+)_L2A/$")

GDAL_ENV = dict(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR", CPL_VSIL_CURL_ALLOWED_EXTENSIONS=".tif",
                GDAL_HTTP_MULTIRANGE="YES", GDAL_HTTP_MERGE_CONSECUTIVE_RANGES="YES",
                VSI_CACHE="TRUE", GDAL_HTTP_MAX_RETRY="4", GDAL_HTTP_RETRY_DELAY="1")


def shp_transform(fn, geom):
    """Reproject a shapely geometry with a pyproj transform function."""
    return shapely.transform(geom, lambda xy: np.column_stack(fn(xy[:, 0], xy[:, 1])))


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def fetch(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=60) as r:
        return r.read()


# ---- scene discovery ----------------------------------------------------------------
@dataclass
class Scene:
    id: str
    date: dt.date
    cloud: float
    epsg: int
    geometry: object
    bands: dict
    offset_flag: bool
    offset_checked: bool = False
    coverage: float = 0.0


def mgrs_tile(lon, lat):
    s = mgrslib.MGRS().toMGRS(lat, lon, MGRSPrecision=0)
    s = s.decode() if isinstance(s, bytes) else s
    m = re.match(r"^(\d{1,2})([C-X])([A-Z]{2})$", s)
    return dict(zone=int(m[1]), band=m[2], sq=m[3], id=s)


def list_scenes(tile, start: dt.date, end: dt.date) -> list[Scene]:
    months, d = [], dt.date(start.year, start.month, 1)
    while d <= end:
        months.append((d.year, d.month))
        d = dt.date(d.year + (d.month == 12), d.month % 12 + 1, 1)
    best = {}
    for y, m in months:
        p = f"{PREFIX}/{tile['zone']}/{tile['band']}/{tile['sq']}/{y}/{m}/"
        xml = fetch(f"{BUCKET}/?list-type=2&delimiter=/&prefix={p}").decode()
        for pref in re.findall(r"<Prefix>([^<]+)</Prefix>", xml):
            mm = SCENE_RE.search(pref)
            if not mm:
                continue
            plat, _, ymd, seq = mm.groups()
            date = dt.date(int(ymd[:4]), int(ymd[4:6]), int(ymd[6:]))
            if start <= date <= end and (plat + ymd not in best or best[plat + ymd][1] < int(seq)):
                best[plat + ymd] = (pref, int(seq), date)

    def load(v):
        pref, _, date = v
        sid = pref.rstrip("/").split("/")[-1]
        try:
            j = json.loads(fetch(f"{BUCKET}/{pref}{sid}.json"))
        except Exception:
            return None
        p = j["properties"]

        def band(k):
            rb = (j["assets"][k].get("raster:bands") or [{}])[0]
            return dict(href=j["assets"][k]["href"], scale=rb.get("scale", 1), offset=rb.get("offset", 0))

        epsg = p.get("proj:epsg") or int(str(p.get("proj:code", ":0")).split(":")[1])
        return Scene(sid, date, p.get("eo:cloud_cover", 0), epsg, shape(j["geometry"]),
                     {"nir": band("nir08"), "swir1": band("swir16"), "swir2": band("swir22"),
                      "scl": band("scl"), "aot": band("aot")},
                     p.get("earthsearch:boa_offset_applied") is True)

    with ThreadPoolExecutor(8) as ex:
        items = [s for s in ex.map(load, best.values()) if s]
    return sorted(items, key=lambda s: s.date)


def resolve_offset(s: Scene):
    """Same rule as engine.js: trust a true flag, otherwise verify from the B12 overview."""
    if s.offset_checked:
        return
    s.offset_checked = True
    applied = s.offset_flag or s.bands["swir2"]["offset"] == 0
    if not applied:
        try:
            with rasterio.open(s.bands["swir2"]["href"]) as ds:
                ovs = ds.overviews(1)
                f = ovs[-1] if ovs else 1
                d = ds.read(1, out_shape=(max(1, ds.height // f), max(1, ds.width // f)))
            nz = d[d > 0]
            if nz.size and (nz < 900).mean() > 0.02:
                applied = True
                log(f"    {s.id}: offset flag false but pixels show it removed — not subtracting")
        except Exception:
            pass
    if applied:
        for b in s.bands.values():
            if b["offset"] < 0:
                b["offset"] = 0


# ---- grid & compositing ---------------------------------------------------------------
@dataclass
class Grid:
    x0: float
    y0: float
    w: int
    h: int
    epsg: int
    aoi: np.ndarray = field(repr=False)


def build_grid(aoi_ll, scene: Scene) -> Grid:
    to_utm = Transformer.from_crs(4326, scene.epsg, always_xy=True).transform
    aoi_u = shp_transform(to_utm, aoi_ll)
    minx, miny, maxx, maxy = aoi_u.bounds
    with rasterio.open(scene.bands["scl"]["href"]) as ds:
        ox, oy = ds.transform.c, ds.transform.f
    x0 = ox + np.floor((minx - ox) / RES) * RES
    y0 = oy - np.floor((oy - maxy) / RES) * RES
    w, h = int(np.ceil((maxx - x0) / RES)), int(np.ceil((y0 - miny) / RES))
    tr = rasterio.transform.from_origin(x0, y0, RES, RES)
    aoi = rasterize([aoi_u], out_shape=(h, w), transform=tr, fill=0, default_value=1, dtype="uint8")
    return Grid(x0, y0, w, h, scene.epsg, aoi.astype(bool))


def read_window(href, g: Grid, dtype):
    out = np.zeros((g.h, g.w), dtype=dtype)
    with rasterio.open(href) as ds:
        ox, oy = ds.transform.c, ds.transform.f
        gx, gy = int(round((g.x0 - ox) / RES)), int(round((oy - g.y0) / RES))
        x0, y0 = max(0, gx), max(0, gy)
        x1, y1 = min(ds.width, gx + g.w), min(ds.height, gy + g.h)
        if x1 > x0 and y1 > y0:
            out[y0 - gy:y1 - gy, x0 - gx:x1 - gx] = ds.read(1, window=Window(x0, y0, x1 - x0, y1 - y0))
    return out


def composite(scenes, target: dt.date, g: Grid, o):
    shp = (g.h, g.w)
    nir, sw1, sw2 = (np.zeros(shp, np.float32) for _ in range(3))
    scl = np.zeros(shp, np.uint8)
    filled = np.zeros(shp, bool)
    ordered = sorted((s for s in scenes if s.cloud <= o["max_cloud"] and s.coverage > 0.02),
                     key=lambda s: abs((s.date - target).days))
    used = 0
    for s in ordered:
        if used >= o["max_scenes"] or filled[g.aoi].mean() >= 0.998:
            break
        resolve_offset(s)
        sclw = read_window(s.bands["scl"]["href"], g, np.uint8)
        aotw = read_window(s.bands["aot"]["href"], g, np.uint16)
        cloudy = np.isin(sclw, list(SCL_CLOUDY))
        if o["cloud_buffer"] > 0:
            k = 2 * o["cloud_buffer"] + 1
            cloudy = ndimage.maximum_filter(cloudy.astype(np.uint8), size=k) > 0
        aot = aotw * s.bands["aot"]["scale"] + s.bands["aot"]["offset"]
        smoke = (aotw > 0) & (aot > o["aot_threshold"])
        take = (g.aoi & ~filled & (sclw != SCL_NODATA) & (sclw != SCL_SAT)
                & ~cloudy & (sclw != SCL_SNOW) & ~smoke)
        if not take.any():
            continue
        bands = {k: read_window(s.bands[k]["href"], g, np.uint16) for k in ("nir", "swir1", "swir2")}
        refl = {k: np.maximum(MIN_REFL, v * s.bands[k]["scale"] + s.bands[k]["offset"]) for k, v in bands.items()}
        take &= (bands["nir"] > 0) & (bands["swir1"] > 0) & (bands["swir2"] > 0)
        take &= (refl["nir"] + refl["swir2"]) >= DARK_SUM
        nir[take], sw1[take], sw2[take], scl[take] = refl["nir"][take], refl["swir1"][take], refl["swir2"][take], sclw[take]
        filled |= take
        used += 1
        log(f"    {s.date} {s.id}: +{100 * take.sum() / g.aoi.sum():.1f}%")
    return dict(nir=nir, sw1=sw1, sw2=sw2, scl=scl, filled=filled)


def features(pre, post):
    nd = lambda a, b: np.where(a + b == 0, 0, (a - b) / np.where(a + b == 0, 1, a + b))
    preNBR, postNBR = nd(pre["nir"], pre["sw2"]), nd(post["nir"], post["sw2"])
    dNBR2 = nd(pre["sw1"], pre["sw2"]) - nd(post["sw1"], post["sw2"])
    f = dict(dNBR=preNBR - postNBR, postNBR=postNBR, preNBR=preNBR, dNBR2=dNBR2)
    return np.stack([f[k] for k in FEATURES], axis=-1)


def process_fire(feat, o, buffer_m, edge_m):
    props = feat["properties"]
    name = props.get("name") or props.get("NAME") or props.get("IncidentName") or "fire"
    before = dt.date.fromisoformat(props["before"])
    after = dt.date.fromisoformat(props["after"])
    perim = shape(feat["geometry"])
    log(f"\n== {name}  ({before} -> {after})")

    # AOI = perimeter bbox + buffer (in degrees, approximately)
    lat = perim.centroid.y
    dlat, dlon = buffer_m / 111_320, buffer_m / (111_320 * np.cos(np.radians(lat)))
    minx, miny, maxx, maxy = perim.bounds
    from shapely.geometry import box
    aoi = box(minx - dlon, miny - dlat, maxx + dlon, maxy + dlat)

    W = dt.timedelta(days=o["window_days"])
    samples = [Point(x, y) for x in np.linspace(aoi.bounds[0], aoi.bounds[2], 15)
               for y in np.linspace(aoi.bounds[1], aoi.bounds[3], 15)]
    best = None
    seen = set()
    for x, y in [(aoi.centroid.x, aoi.centroid.y), *aoi.exterior.coords[:4]]:
        t = mgrs_tile(x, y)
        if t["id"] in seen:
            continue
        seen.add(t["id"])
        pre_s, post_s = list_scenes(t, before - W, before), list_scenes(t, after, after + W)
        for s in pre_s + post_s:
            s.coverage = sum(s.geometry.contains(p) for p in samples) / len(samples)
        score = min(max((s.coverage for s in pre_s), default=0), max((s.coverage for s in post_s), default=0))
        if not best or score > best[0]:
            best = (score, t, pre_s, post_s)
    score, tile, pre_s, post_s = best
    if not pre_s or not post_s:
        log("   no scenes — skipped")
        return None
    log(f"   tile {tile['id']} coverage {score:.0%}")

    ref = max(pre_s, key=lambda s: s.coverage)
    g = build_grid(aoi, ref)
    pre = composite(pre_s, before, g, o)
    post = composite(post_s, after, g, o)
    X = features(pre, post)

    # labels from the perimeter
    to_utm = Transformer.from_crs(4326, g.epsg, always_xy=True).transform
    pu = shp_transform(to_utm, perim)
    tr = rasterio.transform.from_origin(g.x0, g.y0, RES, RES)
    inside = rasterize([mapping(pu)], out_shape=(g.h, g.w), transform=tr, fill=0, default_value=1).astype(bool)
    e = max(1, int(round(edge_m / RES)))
    core_in = ndimage.binary_erosion(inside, iterations=e)
    core_out = ~ndimage.binary_dilation(inside, iterations=e)
    valid = (g.aoi & pre["filled"] & post["filled"]
             & (pre["scl"] != SCL_WATER) & (post["scl"] != SCL_WATER))
    clear_frac = (pre["filled"] & post["filled"])[inside].mean() if inside.any() else 0
    log(f"   perimeter {inside.sum() * PIXEL_HA:,.0f} ha, {clear_frac:.0%} clear on both dates")
    return dict(name=name, X=X, valid=valid, burned=core_in & valid, unburned=core_out & valid,
                inside=inside, perim_ha=float(inside.sum() * PIXEL_HA), clear_inside=float(clear_frac))


# ---- model ----------------------------------------------------------------------------
def predict(model, X):
    z = model["intercept"] + ((X - np.array(model["mean"])) / np.array(model["std"])) @ np.array(model["coef"])
    return 1 / (1 + np.exp(-z))


def fit(Xs, ys, C=1.0):
    from sklearn.linear_model import LogisticRegression
    X, y = np.concatenate(Xs), np.concatenate(ys)
    mean, std = X.mean(0), X.std(0) + 1e-9
    clf = LogisticRegression(C=C, max_iter=2000).fit((X - mean) / std, y)
    return dict(mean=mean.tolist(), std=std.tolist(), coef=clf.coef_[0].tolist(), intercept=float(clf.intercept_[0]))


def scores(y, p):
    tp, fp = int(((p == 1) & (y == 1)).sum()), int(((p == 1) & (y == 0)).sum())
    fn, tn = int(((p == 0) & (y == 1)).sum()), int(((p == 0) & (y == 0)).sum())
    prec, rec = tp / max(1, tp + fp), tp / max(1, tp + fn)
    return dict(accuracy=(tp + tn) / max(1, len(y)), precision=prec, recall=rec,
                f1=2 * prec * rec / max(1e-9, prec + rec))


def sample(fire, n, rng):
    out_X, out_y = [], []
    for lab, mask in ((1, fire["burned"]), (0, fire["unburned"])):
        idx = np.flatnonzero(mask)
        if idx.size:
            idx = rng.choice(idx, min(n, idx.size), replace=False)
            out_X.append(fire["X"].reshape(-1, len(FEATURES))[idx])
            out_y.append(np.full(idx.size, lab))
    return np.concatenate(out_X), np.concatenate(out_y)


def evaluate(model, fires, label):
    log(f"\n{label}")
    log(f"  {'fire':28s} {'perimeter ha':>12s} {'mapped ha*':>11s} {'acc':>6s} {'prec':>6s} {'rec':>6s}")
    allY, allP = [], []
    for f in fires:
        X = f["X"].reshape(-1, len(FEATURES))
        lab = (f["burned"] | f["unburned"]).ravel()
        p = (predict(model, X) >= model.get("threshold", 0.5)).astype(int)
        y = f["burned"].ravel()[lab].astype(int)
        s = scores(y, p[lab])
        mapped = (p.reshape(f["valid"].shape) & f["valid"]).sum() * PIXEL_HA
        log(f"  {f['name'][:28]:28s} {f['perim_ha']:12,.0f} {mapped:11,.0f} {s['accuracy']:6.3f} {s['precision']:6.3f} {s['recall']:6.3f}")
        allY.append(y); allP.append(p[lab])
    tot = scores(np.concatenate(allY), np.concatenate(allP))
    log(f"  overall accuracy {tot['accuracy']:.3f}  precision {tot['precision']:.3f}  recall {tot['recall']:.3f}  F1 {tot['f1']:.3f}")
    log("  *mapped ha = all clear pixels in the AOI classed burned (no smoothing); perimeters include unburned islands")
    return tot


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("perimeters", help="GeoJSON FeatureCollection with before/after properties")
    ap.add_argument("--out", default=str(Path(__file__).resolve().parent.parent / "model.json"))
    ap.add_argument("--evaluate", metavar="MODEL_JSON", help="only score an existing model")
    ap.add_argument("--cache", metavar="NPZ", help="cache extracted pixels here (reused if present)")
    ap.add_argument("--samples", type=int, default=20000, help="max pixels per class per fire")
    ap.add_argument("--buffer-m", type=float, default=2000, help="unburned ring width around each perimeter")
    ap.add_argument("--edge-m", type=float, default=60, help="ignore this band either side of the perimeter line")
    ap.add_argument("--C", type=float, default=1.0, help="inverse L2 regularisation strength")
    ap.add_argument("--seed", type=int, default=0)
    a = ap.parse_args()
    o = dict(DEFAULTS)
    rng = np.random.default_rng(a.seed)

    fires = None
    if a.cache and Path(a.cache).exists():
        z = np.load(a.cache, allow_pickle=True)
        fires = list(z["fires"])
        log(f"loaded {len(fires)} fires from {a.cache}")
    if fires is None:
        fc = json.loads(Path(a.perimeters).read_text())
        with rasterio.Env(**GDAL_ENV):
            fires = [f for f in (process_fire(ft, o, a.buffer_m, a.edge_m) for ft in fc["features"]) if f]
        if a.cache:
            np.savez_compressed(a.cache, fires=np.array(fires, dtype=object))
    if not fires:
        sys.exit("no usable fires")

    if a.evaluate:
        evaluate(json.loads(Path(a.evaluate).read_text()), fires, f"Evaluating {a.evaluate}")
        return

    # leave-one-fire-out cross-validation (honest estimate of performance on a new fire)
    if len(fires) >= 2:
        cv = []
        for i, held in enumerate(fires):
            tr = [sample(f, a.samples, rng) for j, f in enumerate(fires) if j != i]
            m = fit([t[0] for t in tr], [t[1] for t in tr], a.C) | {"features": FEATURES, "threshold": 0.5}
            cv.append(evaluate(m, [held], f"Fold {i + 1}/{len(fires)}: held out {held['name']}"))
        log(f"\nLeave-one-fire-out mean F1 {np.mean([c['f1'] for c in cv]):.3f}, "
            f"accuracy {np.mean([c['accuracy'] for c in cv]):.3f}")

    tr = [sample(f, a.samples, rng) for f in fires]
    m = fit([t[0] for t in tr], [t[1] for t in tr], a.C)
    model = {
        "name": f"logreg-{dt.date.today().isoformat()}",
        "type": "logistic_regression",
        "provenance": f"Trained by train/train.py on {len(fires)} fire perimeter(s): "
                      + ", ".join(f["name"] for f in fires)[:400],
        "features": FEATURES, **m, "threshold": 0.5,
    }
    evaluate(model, fires, "Final model on training fires (optimistic)")
    out = Path(a.out)
    out.write_text(json.dumps(model, indent=2) + "\n")
    out.with_suffix(".js").write_text(
        "// Generated from model.json — loaded as a script so the app also works from file://\n"
        f"window.BURNSCAN_MODEL = {json.dumps(model, indent=2)};\n")
    log(f"\nwrote {out} and {out.with_suffix('.js')}")


if __name__ == "__main__":
    main()
