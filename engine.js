/*
 * BurnScan engine — Sentinel-2 burn-scar mapping, entirely in the browser.
 *
 * Pipeline
 *   1. AOI polygon (lon/lat)  -> candidate MGRS tiles
 *   2. List Sentinel-2 L2A scenes straight from the public AWS bucket
 *      (s3://sentinel-cogs, no STAC API or key needed)
 *   3. For each period, composite the clear-sky pixels from the scenes closest to
 *      the requested date. Clouds, cloud shadow, cirrus and snow come from the
 *      Sen2Cor scene classification (SCL), smoke from aerosol optical thickness (AOT).
 *   4. NBR = (NIR - SWIR2) / (NIR + SWIR2) using B8A and B12; dNBR = pre - post
 *   5. A logistic-regression model labels each judged pixel burned / unburned
 *   6. Stats: burned hectares and the share of the AOI too obscured to judge
 *
 * Globals required: GeoTIFF, proj4, mgrs
 */
(function (global) {
  'use strict';

  const BUCKET = 'https://sentinel-cogs.s3.us-west-2.amazonaws.com';
  const PREFIX = 'sentinel-s2-l2a-cogs';
  const RES = 20;                         // metres — all bands used are native 20 m
  const PIXEL_HA = (RES * RES) / 10000;   // 0.04 ha at native resolution
  const MAX_AREA_KM2 = 200000;            // largest area accepted
  const MAX_PIXELS = 16e6;                // grid budget; bigger areas run at coarser resolution
  const DAY = 86400000;
  const MIN_REFL = 1e-4;                  // reflectance floor
  const DARK_SUM = 0.02;                  // NIR + SWIR2 below this = too dark to judge

  // Output classes
  const C = {
    OUTSIDE: 0, UNBURNED: 1, BURNED: 2, CLOUD: 3, SMOKE: 4, NODATA: 5, WATER: 6, SNOW: 7,
  };
  const CLASS_NAMES = ['outside', 'unburned', 'burned', 'cloud / shadow', 'smoke / haze',
    'no usable imagery', 'water', 'snow / ice'];

  // Sen2Cor SCL codes
  const SCL = {
    NODATA: 0, SATURATED: 1, DARK: 2, SHADOW: 3, VEG: 4, BARE: 5, WATER: 6,
    UNCLASSIFIED: 7, CLOUD_MED: 8, CLOUD_HIGH: 9, CIRRUS: 10, SNOW: 11,
  };
  // Note: burn scars are frequently labelled "dark area" (2) by Sen2Cor, so it stays valid.
  const SCL_CLOUDY = new Set([SCL.SHADOW, SCL.CLOUD_MED, SCL.CLOUD_HIGH, SCL.CIRRUS]);

  const DEFAULTS = {
    windowDays: 20,        // pre: [before - N, before]; post: [after, after + N]
    maxScenes: 4,          // max scenes composited per tile per period
    maxCloudCover: 95,     // skip scenes whose tile-level cloud cover exceeds this
    aotThreshold: 0.6,     // AOT (550 nm) above this is treated as smoke / thick haze
    cloudBuffer: 2,        // dilate cloud & shadow mask by N 20 m pixels (40 m; scaled at coarser resolution)
    smooth: true,          // 3x3 majority filter on the burn map
  };

  /* ------------------------------------------------------------------ utils */

  const sleep0 = () => new Promise((r) => setTimeout(r, 0));
  const fmtDate = (d) => d.toISOString().slice(0, 10);
  const parseDate = (s) => new Date(s + 'T00:00:00Z');

  function utmDef(epsg) {
    const zone = epsg % 100;
    const south = Math.floor(epsg / 100) === 327;
    return `+proj=utm +zone=${zone}${south ? ' +south' : ''} +datum=WGS84 +units=m +no_defs`;
  }

  function mgrsTile(lon, lat) {
    const s = mgrs.forward([lon, lat], 0);
    const m = s.match(/^(\d{1,2})([C-X])([A-Z]{2})$/);
    if (!m) throw new Error('Could not compute MGRS tile for ' + lon + ',' + lat);
    return { zone: +m[1], band: m[2], sq: m[3], id: m[1] + m[2] + m[3] };
  }

  function ringContains(ring, x, y) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function polyContains(rings, x, y) {
    if (!ringContains(rings[0], x, y)) return false;
    for (let k = 1; k < rings.length; k++) if (ringContains(rings[k], x, y)) return false;
    return true;
  }
  function geomContains(geom, x, y) {
    if (!geom) return false;
    if (geom.type === 'Polygon') return polyContains(geom.coordinates, x, y);
    if (geom.type === 'MultiPolygon') return geom.coordinates.some((p) => polyContains(p, x, y));
    return false;
  }

  function bboxOf(ring) {
    let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
    for (const [x, y] of ring) { if (x < w) w = x; if (x > e) e = x; if (y < s) s = y; if (y > n) n = y; }
    return [w, s, e, n];
  }

  // Sample points inside the AOI, used to measure scene footprint coverage
  function aoiSamples(ring, n = 15) {
    const [w, s, e, nn] = bboxOf(ring);
    const pts = [];
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      const x = w + ((i + 0.5) / n) * (e - w), y = s + ((j + 0.5) / n) * (nn - s);
      if (ringContains(ring, x, y)) pts.push([x, y]);
    }
    if (!pts.length) pts.push([(w + e) / 2, (s + nn) / 2]);
    return pts;
  }

  /* ------------------------------------------------------- scene discovery */

  async function fetchText(url, signal) {
    const r = await fetch(url, { signal });
    if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
    return r.text();
  }

  // Sentinel-2 L2A scene folder names look like S2A_10SFH_20240801_0_L2A
  const SCENE_RE = /\/(S2[A-D])_(\d{1,2}[C-X][A-Z]{2})_(\d{8})_(\d+)_L2A\/$/;

  async function listScenes(tile, start, end, signal) {
    const months = [];
    const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
    while (d <= end) {
      months.push([d.getUTCFullYear(), d.getUTCMonth() + 1]);
      d.setUTCMonth(d.getUTCMonth() + 1);
    }
    const prefixes = (await Promise.all(months.map(async ([y, m]) => {
      const p = `${PREFIX}/${tile.zone}/${tile.band}/${tile.sq}/${y}/${m}/`;
      const xml = await fetchText(`${BUCKET}/?list-type=2&delimiter=/&prefix=${p}`, signal);
      return [...xml.matchAll(/<Prefix>([^<]+)<\/Prefix>/g)].map((x) => x[1]).filter((x) => x !== p);
    }))).flat();

    // keep the latest reprocessing (highest sequence number) per platform+date
    const best = new Map();
    for (const p of prefixes) {
      const m = p.match(SCENE_RE);
      if (!m) continue;
      const [, plat, , ymd, seq] = m;
      const date = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)));
      if (date < start || date > end) continue;
      const key = plat + ymd;
      if (!best.has(key) || best.get(key).seq < +seq) best.set(key, { prefix: p, seq: +seq, date });
    }

    const items = await Promise.all([...best.values()].map(async (s) => {
      const id = s.prefix.split('/').slice(-2, -1)[0];
      try {
        const j = JSON.parse(await fetchText(`${BUCKET}/${s.prefix}${id}.json`, signal));
        return parseItem(j, s.date);
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        return null; // a broken item shouldn't sink the whole run
      }
    }));
    return items.filter(Boolean).sort((a, b) => a.date - b.date);
  }

  function parseItem(j, date) {
    const p = j.properties;
    const band = (key) => {
      const a = j.assets[key];
      const rb = (a['raster:bands'] || [{}])[0];
      return { href: a.href, scale: rb.scale ?? 1, offset: rb.offset ?? 0 };
    };
    return {
      id: j.id,
      tileId: j.id.split('_')[1],
      footBox: bboxOf(j.geometry.coordinates.flat(j.geometry.type === 'Polygon' ? 1 : 2)), // [w,s,e,n]
      date,
      offsetFlag: p['earthsearch:boa_offset_applied'] === true,
      offsetChecked: false,
      cloud: p['eo:cloud_cover'] ?? 0,
      epsg: p['proj:epsg'] || +String(p['proj:code'] || '').split(':')[1],
      geometry: j.geometry,
      bands: {
        nir: band('nir08'), swir1: band('swir16'), swir2: band('swir22'),
        scl: band('scl'), aot: band('aot'),
      },
    };
  }

  /* ---------------------------------------------------------------- raster */

  const tiffCache = new Map();
  function openFile(href) {
    if (!tiffCache.has(href)) {
      // small block cache: big runs touch hundreds of files
      const p = GeoTIFF.fromUrl(href, { allowFullFile: false, cacheSize: 16 });
      p.catch(() => tiffCache.delete(href));
      tiffCache.set(href, p);
    }
    return tiffCache.get(href);
  }

  /**
   * Processing baseline >= 04.00 adds +1000 DN to L2A reflectance (offset -0.1).
   * Earth Search usually removes it already (earthsearch:boa_offset_applied = true)
   * while still listing offset -0.1 in the metadata, and some scenes — notably early
   * Sentinel-2C — are flagged false even though the offset was removed.
   * So: trust a true flag; when it says false, verify from the tile-wide B12 overview.
   * With the offset present virtually no land/water pixel is below ~1000 DN; if a
   * meaningful share is below 900 the offset must already be gone.
   */
  async function resolveOffset(scene, log) {
    if (scene.offsetChecked) return;
    scene.offsetChecked = true;
    const metaOffset = scene.bands.swir2.offset;
    let applied = scene.offsetFlag || metaOffset === 0;
    if (!applied) {
      try {
        const t = await openFile(scene.bands.swir2.href);
        const ov = await t.getImage((await t.getImageCount()) - 1);
        const [d] = await ov.readRasters();
        let nz = 0, low = 0;
        for (let i = 0; i < d.length; i++) if (d[i]) { nz++; if (d[i] < 900) low++; }
        if (nz && low / nz > 0.02) {
          applied = true;
          log(`    note: metadata says the BOA offset is still in this scene, but ${(100 * low / nz).toFixed(0)}% of pixels are below it — treating it as already removed`);
        }
      } catch { /* fall back to metadata */ }
    }
    for (const b of Object.values(scene.bands)) if (applied && b.offset < 0) b.offset = 0;
  }

  /* --------------------------------------------- reading scenes into the grid */

  // Image geometry at an overview level. Overviews carry no georeferencing of their
  // own, so it is derived from the full-resolution image (same origin, scaled pixel).
  const levelCache = new Map();
  function openLevel(href, level) {
    const key = href + '|' + level;
    if (!levelCache.has(key)) {
      const p = openFile(href).then(async (t) => {
        const base = await t.getImage(0);
        const n = await t.getImageCount();
        const img = await t.getImage(Math.min(level, n - 1));
        const [ox, oy] = base.getOrigin();
        const res = (base.getResolution()[0] * base.getWidth()) / img.getWidth();
        return { img, ox, oy, res, w: img.getWidth(), h: img.getHeight() };
      });
      p.catch(() => levelCache.delete(key));
      levelCache.set(key, p);
    }
    return levelCache.get(key);
  }
  function forgetScene(scene) {
    for (const b of Object.values(scene.bands)) {
      tiffCache.delete(b.href);
      for (let k = 0; k < 6; k++) levelCache.delete(b.href + '|' + k);
    }
  }

  const zoneOf = (epsg) => epsg % 100;
  const isSouth = (epsg) => Math.floor(epsg / 100) === 327;

  /**
   * Work out where a scene's image lands in the analysis grid.
   *  - 'shift': same UTM zone (either hemisphere) and the pixel grids line up exactly,
   *    so it is a pure integer offset — the usual case at native 20 m.
   *  - 'map':   anything else (another zone, or overviews whose grids are offset by a
   *    fraction of a pixel): nearest-neighbour reprojection through a lookup table.
   * The patch is the grid rectangle the image covers; null if it misses the grid.
   * Tables are cached per tile geometry, since every scene of a tile shares it.
   */
  const patchCache = new Map();
  async function scenePatch(scene, grid) {
    const L = await openLevel(scene.bands.scl.href, grid.level);
    const key = `${scene.epsg}|${L.ox}|${L.oy}|${L.w}|${L.h}|${grid.level}`;
    if (patchCache.has(key)) return patchCache.get(key);

    let patch = null;
    if (zoneOf(scene.epsg) === zoneOf(grid.epsg)) {
      // express the image origin in the grid's hemisphere (false northing 10,000 km)
      const oy = L.oy + (isSouth(scene.epsg) === isSouth(grid.epsg) ? 0 : (isSouth(scene.epsg) ? -1e7 : 1e7));
      const fx = (grid.x0 - L.ox) / L.res, fy = (oy - grid.y0) / L.res;
      if (Math.abs(L.res - grid.res) < 1e-6 && Math.abs(fx - Math.round(fx)) < 1e-3 && Math.abs(fy - Math.round(fy)) < 1e-3) {
        const gx = Math.round(fx), gy = Math.round(fy); // grid origin in image pixels
        const sx0 = Math.max(0, gx), sy0 = Math.max(0, gy);
        const sx1 = Math.min(L.w, gx + grid.w), sy1 = Math.min(L.h, gy + grid.h);
        if (sx1 > sx0 && sy1 > sy0) {
          patch = { mode: 'shift', c0: sx0 - gx, r0: sy0 - gy, cw: sx1 - sx0, rh: sy1 - sy0, win: [sx0, sy0, sx1, sy1] };
        }
        patchCache.set(key, patch);
        return patch;
      }
    }

    // generic reprojection
    const toGrid = proj4(utmDef(scene.epsg), grid.def);
    const toImg = proj4(grid.def, utmDef(scene.epsg));
    const ex = L.ox + L.w * L.res, ey = L.oy - L.h * L.res;
    let c0 = Infinity, r0 = Infinity, c1 = -Infinity, r1 = -Infinity;
    for (let i = 0; i <= 8; i++) for (let j = 0; j <= 8; j++) {
      if (i > 0 && i < 8 && j > 0 && j < 8) continue; // edges only
      const [gx, gy] = toGrid.forward([L.ox + (i / 8) * (ex - L.ox), L.oy + (j / 8) * (ey - L.oy)]);
      const c = (gx - grid.x0) / grid.res, r = (grid.y0 - gy) / grid.res;
      c0 = Math.min(c0, c); c1 = Math.max(c1, c); r0 = Math.min(r0, r); r1 = Math.max(r1, r);
    }
    c0 = Math.max(0, Math.floor(c0) - 1); r0 = Math.max(0, Math.floor(r0) - 1);
    c1 = Math.min(grid.w, Math.ceil(c1) + 1); r1 = Math.min(grid.h, Math.ceil(r1) + 1);
    if (c1 <= c0 || r1 <= r0) { patchCache.set(key, null); return null; }
    const cw = c1 - c0, rh = r1 - r0;

    // source pixel coords on a coarse lattice, bilinear in between (UTM is smooth)
    const step = 16, lw = Math.ceil(cw / step) + 1, lh = Math.ceil(rh / step) + 1;
    const lx = new Float64Array(lw * lh), ly = new Float64Array(lw * lh);
    for (let j = 0; j < lh; j++) for (let i = 0; i < lw; i++) {
      const gx = grid.x0 + (c0 + Math.min(i * step, cw)) * grid.res;
      const gy = grid.y0 - (r0 + Math.min(j * step, rh)) * grid.res;
      const [sx, sy] = toImg.forward([gx, gy]);
      lx[j * lw + i] = (sx - L.ox) / L.res; ly[j * lw + i] = (L.oy - sy) / L.res;
    }
    const sxArr = new Int32Array(cw * rh), syArr = new Int32Array(cw * rh);
    let wx0 = Infinity, wy0 = Infinity, wx1 = -Infinity, wy1 = -Infinity;
    for (let r = 0; r < rh; r++) {
      const fj = (r + 0.5) / step, j0 = Math.min(lh - 2, Math.floor(fj)), tj = fj - j0;
      for (let c = 0; c < cw; c++) {
        const fi = (c + 0.5) / step, i0 = Math.min(lw - 2, Math.floor(fi)), ti = fi - i0;
        const a = j0 * lw + i0, b = a + 1, cc = a + lw, d = cc + 1;
        const sx = Math.floor((lx[a] * (1 - ti) + lx[b] * ti) * (1 - tj) + (lx[cc] * (1 - ti) + lx[d] * ti) * tj);
        const sy = Math.floor((ly[a] * (1 - ti) + ly[b] * ti) * (1 - tj) + (ly[cc] * (1 - ti) + ly[d] * ti) * tj);
        const k = r * cw + c;
        if (sx < 0 || sy < 0 || sx >= L.w || sy >= L.h) { sxArr[k] = -1; continue; }
        sxArr[k] = sx; syArr[k] = sy;
        if (sx < wx0) wx0 = sx; if (sx > wx1) wx1 = sx; if (sy < wy0) wy0 = sy; if (sy > wy1) wy1 = sy;
      }
    }
    if (wx1 < wx0) { patchCache.set(key, null); return null; }
    const ww = wx1 - wx0 + 1;
    const map = new Int32Array(cw * rh);
    for (let k = 0; k < map.length; k++) map[k] = sxArr[k] < 0 ? -1 : (syArr[k] - wy0) * ww + (sxArr[k] - wx0);
    patch = { mode: 'map', c0, r0, cw, rh, win: [wx0, wy0, wx1 + 1, wy1 + 1], map };
    patchCache.set(key, patch);
    return patch;
  }

  // Read one band of a scene over its patch -> typed array of cw*rh (0 = nodata)
  async function readBand(scene, key, grid, patch, ArrayType, signal) {
    const L = await openLevel(scene.bands[key].href, grid.level);
    const [data] = await L.img.readRasters({ window: patch.win, signal });
    if (patch.mode === 'shift') return data instanceof ArrayType ? data : ArrayType.from(data);
    const out = new ArrayType(patch.cw * patch.rh);
    const m = patch.map;
    for (let k = 0; k < m.length; k++) if (m[k] >= 0) out[k] = data[m[k]];
    return out;
  }

  // Polygon area (m²) of a ring already in projected coordinates
  function ringArea(r) {
    let a = 0;
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] + r[i][0]) * (r[j][1] - r[i][1]);
    return Math.abs(a / 2);
  }

  /**
   * Build the analysis grid in the UTM zone of the AOI centre. Resolution is the
   * finest Sentinel-2 overview level (20/40/80/160/320 m) that keeps the grid under
   * MAX_PIXELS. When a tile in the same zone is available the grid is snapped to it,
   * so native-resolution reads are exact pixel copies.
   */
  async function buildGrid(ring, scenes, signal) {
    const [w, s, e, n] = bboxOf(ring);
    const lon = (w + e) / 2, lat = (s + n) / 2;
    const zone = Math.min(60, Math.floor((lon + 180) / 6) + 1);
    const epsg = (lat < 0 ? 32700 : 32600) + zone;
    const def = utmDef(epsg);
    const toUtm = proj4('EPSG:4326', def);
    // densify edges so the projected ring follows the curved lines of a big lon/lat box
    const dense = [];
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      for (let k = 0; k < 16; k++) dense.push([a[0] + (b[0] - a[0]) * k / 16, a[1] + (b[1] - a[1]) * k / 16]);
    }
    const uRing = dense.map((p) => toUtm.forward(p));
    const areaKm2 = ringArea(uRing) / 1e6;
    if (areaKm2 > MAX_AREA_KM2) {
      throw new Error(`Area too large (${Math.round(areaKm2).toLocaleString()} km²). Please pick an area under ${MAX_AREA_KM2.toLocaleString()} km².`);
    }
    const [minX, minY, maxX, maxY] = bboxOf(uRing);

    // snap reference: a same-zone tile (prefer same hemisphere), else plain multiples
    const sameZone = scenes.filter((sc) => zoneOf(sc.epsg) === zone)
      .sort((a, b) => (isSouth(a.epsg) === isSouth(epsg) ? 0 : 1) - (isSouth(b.epsg) === isSouth(epsg) ? 0 : 1) || b.coverage - a.coverage);
    let level = 0, res = RES, ox = 0, oy = 0;
    for (level = 0; level <= 4; level++) {
      if (sameZone.length) {
        const L = await openLevel(sameZone[0].bands.scl.href, level);
        res = L.res; ox = L.ox;
        oy = L.oy + (isSouth(sameZone[0].epsg) === isSouth(epsg) ? 0 : (isSouth(sameZone[0].epsg) ? -1e7 : 1e7));
      } else { res = RES * 2 ** level; ox = 0; oy = 0; }
      const px = Math.ceil((maxX - minX) / res + 1) * Math.ceil((maxY - minY) / res + 1);
      if (px <= MAX_PIXELS) break;
    }
    if (level > 4) throw new Error('Area too large to process.');
    const x0 = ox + Math.floor((minX - ox) / res) * res;
    const y0 = oy - Math.floor((oy - maxY) / res) * res;
    const gw = Math.ceil((maxX - x0) / res), gh = Math.ceil((y0 - minY) / res);

    // AOI membership per pixel centre (scanline fill)
    const aoi = new Uint8Array(gw * gh);
    let aoiCount = 0;
    for (let r = 0; r < gh; r++) {
      const y = y0 - (r + 0.5) * res;
      const xs = [];
      for (let i = 0, j = uRing.length - 1; i < uRing.length; j = i++) {
        const [xi, yi] = uRing[i], [xj, yj] = uRing[j];
        if ((yi > y) !== (yj > y)) xs.push(xi + ((y - yi) * (xj - xi)) / (yj - yi));
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const c0 = Math.max(0, Math.ceil((xs[k] - x0) / res - 0.5));
        const c1 = Math.min(gw - 1, Math.floor((xs[k + 1] - x0) / res - 0.5));
        for (let c = c0; c <= c1; c++) { aoi[r * gw + c] = 1; aoiCount++; }
      }
    }
    return { x0, y0, w: gw, h: gh, res, level, pixelHa: (res * res) / 1e4, epsg, def, aoi, aoiCount, areaKm2 };
  }

  // Square dilation of a binary mask (separable max filter)
  function dilate(mask, w, h, r) {
    if (r <= 0) return mask;
    const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      let run = 0; // distance since last set pixel, scanning both directions
      const row = y * w;
      run = Infinity;
      for (let x = 0; x < w; x++) { run = mask[row + x] ? 0 : run + 1; if (run <= r) tmp[row + x] = 1; }
      run = Infinity;
      for (let x = w - 1; x >= 0; x--) { run = mask[row + x] ? 0 : run + 1; if (run <= r) tmp[row + x] = 1; }
    }
    for (let x = 0; x < w; x++) {
      let run = Infinity;
      for (let y = 0; y < h; y++) { run = tmp[y * w + x] ? 0 : run + 1; if (run <= r) out[y * w + x] = 1; }
      run = Infinity;
      for (let y = h - 1; y >= 0; y--) { run = tmp[y * w + x] ? 0 : run + 1; if (run <= r) out[y * w + x] = 1; }
    }
    return out;
  }

  /* ------------------------------------------------------------ compositing */

  const nd = (a, b) => (a + b === 0 ? 0 : (a - b) / (a + b));

  /**
   * Build a clear-sky composite for one period. Scenes are visited closest-to-target
   * first; all scenes from one acquisition date (one satellite pass over several tiles)
   * are fetched in parallel. Each AOI pixel is filled from the first scene where it is
   * clear. Stored per pixel: NBR and NBR2 (all the model needs) plus the SCL class.
   */
  async function composite(scenes, target, grid, opts, log, signal) {
    const n = grid.w * grid.h;
    const nbr = new Float32Array(n), nbr2 = new Float32Array(n);
    const scl = new Uint8Array(n);
    const filled = new Uint8Array(n);
    const reason = new Uint8Array(n).fill(C.NODATA); // why an unfilled pixel is unfilled
    let filledCount = 0;
    // buffer is specified in native 20 m pixels; at 160 m+ it rounds to 0 (forcing a
    // 1-pixel buffer there was tested: it hid ~20% more area without cutting errors)
    const bufferPx = Math.round((opts.cloudBuffer * RES) / grid.res);

    const ordered = scenes
      .filter((s) => s.cloud <= opts.maxCloudCover)
      .sort((a, b) => Math.abs(a.date - target) - Math.abs(b.date - target) || a.id.localeCompare(b.id));
    const groups = [];
    for (const s of ordered) {
      const last = groups[groups.length - 1];
      if (last && +last[0].date === +s.date) last.push(s); else groups.push([s]);
    }
    const perTile = new Map();
    const used = [];

    for (const group of groups) {
      if (filledCount >= grid.aoiCount * 0.998) break;
      const todo = group.filter((s) => (perTile.get(s.tileId) || 0) < opts.maxScenes);
      if (!todo.length) continue;
      signal?.throwIfAborted?.();
      log(`  ${fmtDate(group[0].date)} · ${todo.length} scene${todo.length > 1 ? 's' : ''} (${todo.map((s) => s.tileId).join(', ')})`);

      // masks for every scene of this pass, in parallel
      const masks = await Promise.all(todo.map(async (s) => {
        await resolveOffset(s, log);
        const patch = await scenePatch(s, grid);
        if (!patch) return null;
        const [sclW, aotW] = await Promise.all([
          readBand(s, 'scl', grid, patch, Uint8Array, signal),
          readBand(s, 'aot', grid, patch, Uint16Array, signal),
        ]);
        return { s, patch, sclW, aotW };
      }));

      // decide which pixels each scene contributes (earlier scenes in the pass win);
      // a claimed pixel is marked filled = 2 until its reflectance is confirmed
      const contrib = [];
      for (const m of masks) {
        if (!m) continue;
        const { s, patch, sclW, aotW } = m;
        const { c0, r0, cw, rh } = patch;
        const cloudy = new Uint8Array(cw * rh);
        for (let k = 0; k < cloudy.length; k++) if (SCL_CLOUDY.has(sclW[k])) cloudy[k] = 1;
        const cloudyBuf = dilate(cloudy, cw, rh, bufferPx);
        const aotScale = s.bands.aot.scale, aotOff = s.bands.aot.offset;
        const take = new Uint8Array(cw * rh);
        let gain = 0;
        for (let r = 0; r < rh; r++) for (let c = 0; c < cw; c++) {
          const k = r * cw + c, i = (r0 + r) * grid.w + (c0 + c);
          if (!grid.aoi[i] || filled[i]) continue;
          const v = sclW[k];
          if (v === SCL.NODATA || v === SCL.SATURATED) continue;
          let why = 0;
          if (cloudyBuf[k]) why = C.CLOUD;
          else if (v === SCL.SNOW) why = C.SNOW;
          else if (aotW[k] && aotW[k] * aotScale + aotOff > opts.aotThreshold) why = C.SMOKE;
          if (why) { if (reason[i] === C.NODATA) reason[i] = why; continue; }
          take[k] = 1; filled[i] = 2; gain++;
        }
        if (!gain) continue;
        contrib.push({ ...m, take, gain });
      }
      if (!contrib.length) { log('    no new clear pixels'); continue; }

      // reflectance bands for contributing scenes, in parallel
      await Promise.all(contrib.map(async (m) => {
        const { s, patch, take, sclW } = m;
        const [bn, b1, b2] = await Promise.all(['nir', 'swir1', 'swir2']
          .map((k) => readBand(s, k, grid, patch, Uint16Array, signal)));
        const { nir: Bn, swir1: B1, swir2: B2 } = s.bands;
        const { c0, r0, cw } = patch;
        let added = 0;
        for (let k = 0; k < take.length; k++) {
          if (!take[k]) continue;
          const i = (r0 + ((k / cw) | 0)) * grid.w + c0 + (k % cw);
          filled[i] = 0; // release the claim unless the pixel proves usable
          if (!bn[k] || !b1[k] || !b2[k]) continue;
          // L2A can produce slightly negative reflectance on very dark targets (deep
          // terrain shadow); clamp at ~0 and skip near-black pixels so a later scene
          // can fill them — otherwise NBR blows up far outside [-1, 1].
          const rn = Math.max(MIN_REFL, bn[k] * Bn.scale + Bn.offset);
          const r2 = Math.max(MIN_REFL, b2[k] * B2.scale + B2.offset);
          if (rn + r2 < DARK_SUM) continue;
          const r1 = Math.max(MIN_REFL, b1[k] * B1.scale + B1.offset);
          nbr[i] = nd(rn, r2); nbr2[i] = nd(r1, r2);
          scl[i] = sclW[k];
          filled[i] = 1; added++;
        }
        filledCount += added;
        perTile.set(s.tileId, (perTile.get(s.tileId) || 0) + 1);
        used.push({ id: s.id, date: fmtDate(s.date), cloud: s.cloud, pixels: added });
      }));
      for (const m of masks) if (m) forgetScene(m.s);
      log(`    filled ${(100 * filledCount / grid.aoiCount).toFixed(1)}% of area so far`);
      await sleep0();
    }
    return { nbr, nbr2, scl, filled, reason, filledCount, used };
  }

  /* ------------------------------------------------------------------ model */

  function featureVector(names, f) { return names.map((k) => f[k]); }

  function predictProba(model, x) {
    let z = model.intercept;
    for (let i = 0; i < x.length; i++) z += model.coef[i] * ((x[i] - model.mean[i]) / model.std[i]);
    return 1 / (1 + Math.exp(-z));
  }

  function computeFeatures(pre, post, i) {
    const preNBR = pre.nbr[i], postNBR = post.nbr[i];
    return { preNBR, postNBR, dNBR: preNBR - postNBR, dNBR2: pre.nbr2[i] - post.nbr2[i] };
  }

  function classify(grid, pre, post, model, opts) {
    const n = grid.w * grid.h;
    const cls = new Uint8Array(n);
    const dnbr = new Float32Array(n).fill(NaN);
    for (let i = 0; i < n; i++) {
      if (!grid.aoi[i]) continue;
      if (!pre.filled[i] || !post.filled[i]) {
        // prefer the post-fire reason; it's the image people expect to see clearly
        cls[i] = !post.filled[i] ? post.reason[i] : pre.reason[i];
        continue;
      }
      const f = computeFeatures(pre, post, i);
      dnbr[i] = f.dNBR;
      if (pre.scl[i] === SCL.WATER || post.scl[i] === SCL.WATER) { cls[i] = C.WATER; continue; }
      cls[i] = predictProba(model, featureVector(model.features, f)) >= model.threshold ? C.BURNED : C.UNBURNED;
    }
    if (opts.smooth) majority(cls, grid.w, grid.h);
    return { cls, dnbr };
  }

  // 3x3 majority filter between BURNED and UNBURNED (other classes untouched)
  function majority(cls, w, h) {
    const src = cls.slice();
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x, c = src[i];
      if (c !== C.BURNED && c !== C.UNBURNED) continue;
      let b = 0, v = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx; if (xx < 0 || xx >= w) continue;
          const cc = src[yy * w + xx];
          if (cc === C.BURNED) { b++; v++; } else if (cc === C.UNBURNED) v++;
        }
      }
      cls[i] = 2 * b > v ? C.BURNED : (2 * b < v ? C.UNBURNED : c);
    }
  }

  function summarize(grid, cls) {
    const counts = new Array(CLASS_NAMES.length).fill(0);
    for (let i = 0; i < cls.length; i++) if (grid.aoi[i]) counts[cls[i]]++;
    const total = grid.aoiCount, ha = grid.pixelHa;
    const obscured = counts[C.CLOUD] + counts[C.SMOKE] + counts[C.NODATA] + counts[C.SNOW];
    const judged = counts[C.BURNED] + counts[C.UNBURNED];
    return {
      counts,
      resolution: grid.res,
      aoiHa: total * ha,
      burnedHa: counts[C.BURNED] * ha,
      burnedAcres: counts[C.BURNED] * ha * 2.4710538,
      judgedHa: judged * ha,
      waterHa: counts[C.WATER] * ha,
      obscuredHa: obscured * ha,
      obscuredPct: total ? (100 * obscured) / total : 0,
      cloudPct: total ? (100 * counts[C.CLOUD]) / total : 0,
      smokePct: total ? (100 * counts[C.SMOKE]) / total : 0,
      nodataPct: total ? (100 * (counts[C.NODATA] + counts[C.SNOW])) / total : 0,
      burnedPctOfJudged: judged ? (100 * counts[C.BURNED]) / judged : 0,
    };
  }

  /* --------------------------------------------------------------- main run */

  /**
   * @param {Object} p
   * @param {number[][]} p.ring   AOI outer ring, [[lon,lat],...] (closed or open)
   * @param {string} p.before     'YYYY-MM-DD'
   * @param {string} p.after      'YYYY-MM-DD'
   * @param {Object} p.model      model JSON
   * @param {Object} [p.options]
   * @param {Function} [p.log]
   * @param {AbortSignal} [p.signal]
   */
  async function run({ ring, before, after, model, options = {}, log = () => {}, signal }) {
    const opts = { ...DEFAULTS, ...options };
    const tBefore = parseDate(before), tAfter = parseDate(after);
    if (!(tBefore < tAfter)) throw new Error('The before date must be earlier than the after date.');
    const W = opts.windowDays * DAY;
    const preRange = [new Date(tBefore - W), tBefore];
    const postRange = [tAfter, new Date(+tAfter + W)];
    patchCache.clear(); levelCache.clear(); tiffCache.clear();

    // 1. candidate tiles: MGRS tiles under a lattice of points (~25 km apart) inside
    //    the AOI, plus points along its edge
    const [w, s, e, n] = bboxOf(ring);
    const step = 0.22;
    const pts = [];
    for (let x = w; x <= e + step; x += step) for (let y = s; y <= n + step; y += step) {
      const px = Math.min(x, e), py = Math.min(y, n);
      if (ringContains(ring, px, py)) pts.push([px, py]);
    }
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      const k = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
      for (let t = 0; t < k; t++) pts.push([a[0] + (b[0] - a[0]) * t / k, a[1] + (b[1] - a[1]) * t / k]);
    }
    pts.push([(w + e) / 2, (s + n) / 2]);
    const cands = new Map();
    for (const [x, y] of pts) {
      try { const t = mgrsTile(x, y); if (!cands.has(t.id)) cands.set(t.id, t); } catch { /* polar */ }
    }
    log(`Searching ${cands.size} Sentinel-2 tile${cands.size > 1 ? 's' : ''}: ${[...cands.keys()].join(', ')}`);

    // 2. list scenes per tile and period; keep scenes whose footprint touches the AOI
    const samples = aoiSamples(ring, 30);
    const coverage = (g) => samples.filter(([x, y]) => geomContains(g, x, y)).length / samples.length;
    const touches = (b) => b[0] <= e && b[2] >= w && b[1] <= n && b[3] >= s;
    const found = await Promise.all([...cands.values()].map(async (t) => {
      const [preS, postS] = await Promise.all([
        listScenes(t, preRange[0], preRange[1], signal),
        listScenes(t, postRange[0], postRange[1], signal),
      ]);
      const keep = (arr) => arr.filter((sc) => touches(sc.footBox));
      const pre = keep(preS), post = keep(postS);
      for (const sc of [...pre, ...post]) sc.coverage = coverage(sc.geometry);
      return { tile: t, preS: pre, postS: post };
    }));
    const preS = found.flatMap((f) => f.preS), postS = found.flatMap((f) => f.postS);
    if (!preS.length) throw new Error(`No Sentinel-2 scenes found in the ${opts.windowDays} days up to ${before}.`);
    if (!postS.length) throw new Error(`No Sentinel-2 scenes found in the ${opts.windowDays} days from ${after}.`);
    const tileIds = found.filter((f) => f.preS.length || f.postS.length).map((f) => f.tile.id);
    const zones = [...new Set([...preS, ...postS].map((sc) => utmLabel(sc.epsg)))];
    log(`${preS.length} before-scenes and ${postS.length} after-scenes over ${tileIds.length} tile${tileIds.length > 1 ? 's' : ''}` +
      (zones.length > 1 ? ` in ${zones.join(', ')} (reprojected into one grid)` : ''));
    const union = (arr) => samples.filter(([x, y]) => arr.some((sc) => geomContains(sc.geometry, x, y))).length / samples.length;
    const cov = Math.min(union(preS), union(postS));
    if (cov < 0.98) log(`⚠ Imagery covers about ${(cov * 100).toFixed(0)}% of the area; the rest will be reported as no imagery.`);

    // 3. grid & composites
    const grid = await buildGrid(ring, [...preS, ...postS], signal);
    log(`Area: ${Math.round(grid.areaKm2).toLocaleString()} km² · ${grid.w}×${grid.h} px at ${grid.res.toFixed(0)} m` +
      (grid.level ? ' (coarser resolution to fit a large area in memory)' : '') + ` · ${utmLabel(grid.epsg)}`);
    if (!grid.aoiCount) throw new Error('The selected area is smaller than one pixel.');

    log(`Before composite (target ${before}, window ${fmtDate(preRange[0])} → ${before}):`);
    const pre = await composite(preS, tBefore, grid, opts, log, signal);
    log(`After composite (target ${after}, window ${after} → ${fmtDate(postRange[1])}):`);
    const post = await composite(postS, tAfter, grid, opts, log, signal);

    // 4-5. NBR, dNBR, classify
    log('Computing dNBR and classifying pixels…');
    await sleep0();
    const { cls, dnbr } = classify(grid, pre, post, model, opts);
    const stats = summarize(grid, cls);
    log(`Done: ${Math.round(stats.burnedHa).toLocaleString()} ha burned · ${stats.obscuredPct.toFixed(1)}% too obscured to judge`);
    patchCache.clear(); levelCache.clear(); tiffCache.clear();

    return {
      grid, cls, dnbr, stats,
      tile: tileIds.length > 6 ? `${tileIds.length} tiles` : tileIds.join('+'),
      tiles: tileIds,
      before, after, options: opts,
      scenes: { pre: pre.used, post: post.used },
      model: { name: model.name, provenance: model.provenance },
    };
  }

  const utmLabel = (epsg) => `UTM ${zoneOf(epsg)}${isSouth(epsg) ? 'S' : 'N'}`;

  /* -------------------------------------------------------- display helpers */

  /**
   * Reproject a result layer to a lon/lat-bounded canvas suitable for a Leaflet
   * imageOverlay (Web Mercator). Source pixel lookup is computed on a coarse
   * grid and bilinearly interpolated — UTM is smooth at this scale.
   */
  function makeLookup(result, ring, maxDim = 2000) {
    const { grid } = result;
    const [w, s, e, n] = bboxOf(ring);
    const mercY = (lat) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
    const invMercY = (y) => (360 / Math.PI) * Math.atan(Math.exp(y)) - 90;
    const yN = mercY(n), yS = mercY(s);
    const aspect = (yN - yS) / (((e - w) * Math.PI) / 180);
    let W = Math.min(maxDim, Math.max(grid.w, grid.h)), H = Math.round(W * aspect);
    if (H > maxDim) { H = maxDim; W = Math.round(H / aspect); }
    W = Math.max(1, W); H = Math.max(1, H);

    const toUtm = proj4('EPSG:4326', grid.def);
    const step = 16;
    const gw = Math.ceil(W / step) + 1, gh = Math.ceil(H / step) + 1;
    const gx = new Float64Array(gw * gh), gy = new Float64Array(gw * gh);
    for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
      const lon = w + ((Math.min(i * step, W)) / W) * (e - w);
      const lat = invMercY(yN - ((Math.min(j * step, H)) / H) * (yN - yS));
      const [ux, uy] = toUtm.forward([lon, lat]);
      gx[j * gw + i] = (ux - grid.x0) / grid.res;
      gy[j * gw + i] = (grid.y0 - uy) / grid.res;
    }
    const idx = new Int32Array(W * H).fill(-1);
    for (let y = 0; y < H; y++) {
      const fj = (y + 0.5) / step, j0 = Math.min(gh - 2, Math.floor(fj)), tj = fj - j0;
      for (let x = 0; x < W; x++) {
        const fi = (x + 0.5) / step, i0 = Math.min(gw - 2, Math.floor(fi)), ti = fi - i0;
        const a = j0 * gw + i0, b = a + 1, c = a + gw, d = c + 1;
        const px = (gx[a] * (1 - ti) + gx[b] * ti) * (1 - tj) + (gx[c] * (1 - ti) + gx[d] * ti) * tj;
        const py = (gy[a] * (1 - ti) + gy[b] * ti) * (1 - tj) + (gy[c] * (1 - ti) + gy[d] * ti) * tj;
        const sx = Math.floor(px), sy = Math.floor(py);
        if (sx >= 0 && sy >= 0 && sx < grid.w && sy < grid.h) idx[y * W + x] = sy * grid.w + sx;
      }
    }
    return { W, H, idx, bounds: [[s, w], [n, e]] };
  }

  const CLASS_RGBA = {
    [C.UNBURNED]: [0, 0, 0, 0],
    // class colours match the results charts (palette validated for colour-blind
    // separation on the dark UI: burned/unburned/cloud/smoke/water)
    [C.BURNED]: [231, 102, 36, 225],
    [C.CLOUD]: [152, 135, 239, 175],
    [C.SMOKE]: [210, 142, 5, 185],
    [C.NODATA]: [74, 81, 96, 170],
    [C.WATER]: [51, 140, 237, 120],
    [C.SNOW]: [235, 245, 255, 200],
  };

  // USGS-style dNBR severity ramp
  const DNBR_STOPS = [
    [-0.5, [26, 152, 80]], [-0.25, [145, 207, 96]], [-0.1, [217, 239, 139]],
    [0.1, [245, 245, 220]], [0.27, [254, 224, 139]], [0.44, [252, 141, 89]],
    [0.66, [215, 48, 39]], [1.0, [122, 1, 119]],
  ];
  function dnbrColor(v) {
    if (v <= DNBR_STOPS[0][0]) return DNBR_STOPS[0][1];
    for (let k = 1; k < DNBR_STOPS.length; k++) {
      const [x1, c1] = DNBR_STOPS[k];
      if (v <= x1) {
        const [x0, c0] = DNBR_STOPS[k - 1], t = (v - x0) / (x1 - x0);
        return [0, 1, 2].map((i) => Math.round(c0[i] + t * (c1[i] - c0[i])));
      }
    }
    return DNBR_STOPS[DNBR_STOPS.length - 1][1];
  }

  function renderLayer(result, lookup, layer) {
    const { W, H, idx } = lookup;
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d');
    const im = ctx.createImageData(W, H);
    const px = im.data;
    const { cls, dnbr } = result;
    for (let k = 0; k < W * H; k++) {
      const i = idx[k];
      if (i < 0) continue;
      const c = cls[i];
      if (c === C.OUTSIDE) continue;
      let rgba;
      if (layer === 'burn') rgba = CLASS_RGBA[c];
      else if (layer === 'mask') rgba = c === C.BURNED || c === C.UNBURNED ? [0, 0, 0, 0] : CLASS_RGBA[c];
      else if (layer === 'dnbr') {
        if (Number.isNaN(dnbr[i])) rgba = CLASS_RGBA[c];
        else rgba = [...dnbrColor(dnbr[i]), 215];
      }
      if (!rgba) continue;
      px[4 * k] = rgba[0]; px[4 * k + 1] = rgba[1]; px[4 * k + 2] = rgba[2]; px[4 * k + 3] = rgba[3];
    }
    // Burn map: draw the burn as a deep-ember fill with a bright edge, so it reads as
    // a perimeter rather than a flat block. Edge = burned pixel touching a non-burned one.
    if (layer === 'burn') {
      const burned = new Uint8Array(W * H);
      for (let k = 0; k < W * H; k++) if (idx[k] >= 0 && cls[idx[k]] === C.BURNED) burned[k] = 1;
      // edge width in canvas pixels, so it stays visible once the overlay is scaled to fit
      const r = Math.max(1, Math.round(Math.max(W, H) / 450));
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const k = y * W + x;
        if (!burned[k]) continue;
        let edge = false;
        for (let d = 1; d <= r && !edge; d++) {
          edge = (x - d < 0 || !burned[k - d]) || (x + d >= W || !burned[k + d]) ||
                 (y - d < 0 || !burned[k - d * W]) || (y + d >= H || !burned[k + d * W]);
        }
        const c = edge ? BURN_EDGE : BURN_FILL;
        px[4 * k] = c[0]; px[4 * k + 1] = c[1]; px[4 * k + 2] = c[2]; px[4 * k + 3] = c[3];
      }
    }
    ctx.putImageData(im, 0, 0);
    return canvas;
  }
  const BURN_FILL = [231, 102, 36, 215];
  const BURN_EDGE = [255, 196, 128, 255];

  /**
   * Minimal GeoTIFF writer: single band, uncompressed, one strip, little-endian.
   * Supports Uint8Array (classes) and Float32Array (dNBR, NaN = nodata).
   */
  function writeGeoTIFF(values, w, h, x0, y0, res, epsg, nodata) {
    const isFloat = values instanceof Float32Array;
    const bps = isFloat ? 32 : 8;
    const data = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
    const geoKeys = [1, 1, 0, 3, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, epsg];
    const nodataStr = nodata != null ? String(nodata) + '\0' : null;
    // [tag, type, values]; type 2=ASCII 3=SHORT 4=LONG 12=DOUBLE
    const entries = [
      [256, 4, [w]], [257, 4, [h]], [258, 3, [bps]], [259, 3, [1]], [262, 3, [1]],
      [273, 4, [0]], [277, 3, [1]], [278, 4, [h]], [279, 4, [data.length]], [284, 3, [1]],
      [339, 3, [isFloat ? 3 : 1]],
      [33550, 12, [res, res, 0]], [33922, 12, [0, 0, 0, x0, y0, 0]], [34735, 3, geoKeys],
    ];
    if (nodataStr) entries.push([42113, 2, [...nodataStr].map((c) => c.charCodeAt(0))]);
    const size = { 2: 1, 3: 2, 4: 4, 12: 8 };
    const ifdSize = 2 + entries.length * 12 + 4;
    let extra = 8 + ifdSize;
    const extraOffsets = entries.map(([, t, v]) => {
      const n = size[t] * v.length;
      if (n <= 4) return null;
      const o = extra; extra += n + (n % 2); return o;
    });
    const dataOffset = extra;
    entries[5][2] = [dataOffset];
    const buf = new ArrayBuffer(dataOffset + data.length);
    const dv = new DataView(buf);
    dv.setUint16(0, 0x4949); dv.setUint16(2, 42, true); dv.setUint32(4, 8, true);
    dv.setUint16(8, entries.length, true);
    const put = (off, t, v) => v.forEach((x, k) => {
      if (t === 2) dv.setUint8(off + k, x);
      else if (t === 3) dv.setUint16(off + 2 * k, x, true);
      else if (t === 4) dv.setUint32(off + 4 * k, x, true);
      else dv.setFloat64(off + 8 * k, x, true);
    });
    entries.forEach(([tag, t, v], i) => {
      const e = 10 + i * 12;
      dv.setUint16(e, tag, true); dv.setUint16(e + 2, t, true); dv.setUint32(e + 4, v.length, true);
      if (extraOffsets[i] == null) put(e + 8, t, v);
      else { dv.setUint32(e + 8, extraOffsets[i], true); put(extraOffsets[i], t, v); }
    });
    dv.setUint32(10 + entries.length * 12, 0, true);
    new Uint8Array(buf, dataOffset).set(data);
    return buf;
  }

  // Georeferenced single-band GeoTIFF in the tile's UTM CRS
  function exportGeoTIFF(result, which = 'classes') {
    const { grid } = result;
    const buf = which === 'dnbr'
      ? writeGeoTIFF(result.dnbr, grid.w, grid.h, grid.x0, grid.y0, grid.res, grid.epsg, 'nan')
      : writeGeoTIFF(result.cls, grid.w, grid.h, grid.x0, grid.y0, grid.res, grid.epsg, null);
    return new Blob([buf], { type: 'image/tiff' });
  }

  global.BurnScan = {
    run, renderLayer, makeLookup, exportGeoTIFF, writeGeoTIFF, mgrsTile, listScenes,
    computeFeatures, predictProba, dnbrColor,
    C, CLASS_NAMES, CLASS_RGBA, BURN_FILL, BURN_EDGE, DNBR_STOPS, DEFAULTS, PIXEL_HA, MAX_AREA_KM2,
  };
})(typeof window !== 'undefined' ? window : globalThis);
