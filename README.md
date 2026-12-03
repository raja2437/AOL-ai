# BurnScan

Map wildfire burn scars from Sentinel-2 imagery, entirely in your browser: no account, API key or server.

1. **Pick the area**: draw a box or polygon, or choose a known fire
2. **Enter the before date**
3. **Enter the after date**
4. The app pulls Sentinel-2 L2A scenes near each date from the public AWS archive and **masks clouds, cloud shadow, cirrus, snow and smoke**
5. It computes **NBR** for each date and **dNBR = NBR(before) − NBR(after)**
6. A **trained classifier** labels each 20 m pixel *burned* or *unburned*
7. You get the **burn map**, **hectares burned**, and **how much of the area was too cloudy or smoky to judge**

## Run it

```bash
cd burnscan
python3 -m http.server 8000
```

Then open http://localhost:8000. You can also just double-click `index.html`; all libraries are bundled in `lib/`, so no CDN is needed.

The map opens centred on Indonesia. Pick a preset (for example *Eaton Fire*) and press **Map burned area**. A typical fire takes 10–60 s; a 200,000 km² region takes about 2 minutes.

### Deploy (Vercel, Netlify, GitHub Pages…)

It's a static site: no build step. `vercel.json` tells Vercel to skip install/build and serve the folder as-is; on other hosts, publish the repository root.

## How it works

| Step | Detail |
|---|---|
| Scene discovery | Lists `s3://sentinel-cogs` (Element 84 Earth Search COGs) directly by MGRS tile and month. Needs no STAC API. |
| Search windows | *Before*: scenes from N days before the before-date up to that date. *After*: scenes from the after-date up to N days later. N is 20 by default. This keeps pre-fire imagery strictly pre-fire. |
| Compositing | For each date, scenes are taken closest-first. Each pixel comes from the nearest scene where it is clear, so a cloudy closest scene gets back-filled by the next one (up to 4 scenes per tile). |
| Cloud mask | Sen2Cor SCL classes 3 (shadow), 8/9 (cloud), 10 (cirrus), dilated 2 px (40 m). Class 11 (snow) is also masked. |
| Smoke mask | Aerosol optical thickness (AOT, 550 nm) > 0.6. Dense smoke is usually also caught as cloud by SCL. |
| Bands | B8A (NIR), B11 (SWIR1), B12 (SWIR2), SCL and AOT, all native 20 m. Nothing is resampled. |
| Multi-tile | All tiles under the area are mosaicked. Same-zone tiles at 20 m are exact pixel copies. Tiles in another UTM zone or hemisphere (e.g. across the equator in Indonesia) are reprojected (nearest neighbour) into one grid in the UTM zone of the area's centre. |
| Resolution | 20 m up to ~6,400 km². Larger areas run on Sentinel-2's built-in overviews: 40 m (≤ ~25,000 km²), 80 m (≤ ~100,000 km²), 160 m (up to the 200,000 km² cap). This keeps the browser under ~16 M pixels. The cloud-class overviews are nearest-neighbour sampled, so class codes stay valid. |
| Features | `dNBR`, `postNBR`, `preNBR`, `dNBR2` (NBR2 = (B11−B12)/(B11+B12)) |
| Classifier | Logistic regression (`model.json`), then an optional 3×3 majority filter |
| Water | Pixels classed water on either date are excluded, not counted as unburned |

**Outputs:** burned ha and acres, % of the area obscured (split into cloud, smoke and other), a burn map, a dNBR severity map, a cloud/smoke mask layer, GeoTIFF exports (class raster and float dNBR, in the tile's UTM CRS), and a JSON summary with the scenes used.

Class codes in the exported GeoTIFF: `0` outside area · `1` unburned · `2` burned · `3` cloud/shadow · `4` smoke/haze · `5` no usable imagery · `6` water · `7` snow/ice

## The model

`model.json` ships as a **starter model**. Its decision boundary is hand-calibrated around the USGS low-severity dNBR threshold (≈0.10, Key & Benson 2006). It has **not** been fit to labelled data. Even so, it lands close to official figures:

| Fire | BurnScan (starter) | Official |
|---|---|---|
| Eaton, CA (Jan 2025) | 4,968 ha (+9% of box under cloud) | 5,674 ha |
| Palisades, CA (Jan 2025) | 9,677 ha | 9,489 ha |
| Lahaina, HI (Aug 2023) | 985 ha | ~880 ha |
| Jasper, AB (Jul 2024) | 35,996 ha | ~32,700 ha |
| Park, CA (Jul 2024) | 175,514 ha | ~173,900 ha |

Official numbers are perimeter areas, which include unburned islands, so this is a sanity check rather than an accuracy score.

### Train it on real fire perimeters

```bash
cd train
pip install -r requirements.txt
python train.py perimeters.geojson
```

`perimeters.geojson` is a FeatureCollection of fire perimeters (EPSG:4326). Each feature needs `before` and `after` date properties, and optionally `name`. Good sources are NIFC WFIGS / InterAgency Fire Perimeter History and MTBS (US), CWFIS/NBAC (Canada), and EFFIS (EU). Aim for 20+ fires across different ecosystems and seasons.

The trainer reuses the exact browser pipeline. Labels are burned (inside the perimeter) and unburned (a 2 km ring outside it), ignoring a 60 m band either side of the line. It reports **leave-one-fire-out** cross-validation, the honest measure of how the model does on a fire it has never seen, then writes `model.json` and `model.js`. Reload the app to use the new model, or load any model JSON under *Advanced → Model*.

Score an existing model without retraining:

```bash
python train.py perimeters.geojson --evaluate ../model.json
```

## Known limitations

- **Agricultural harvest** between the two dates looks like burning to dNBR (see the Sacramento Valley edge of the Park Fire preset). Training on perimeters that border farmland fixes most of this.
- **Area cap** is 200,000 km². Areas over ~6,400 km² run at coarser resolution (see above), so small burns and edges blur and hectare totals become approximate.
- **Tropical peatland (e.g. Indonesia)**: the mechanics work at full scale (a 197,000 km² Central Kalimantan run crosses the equator and two UTM zones and finishes in ~2 min). But the *starter* model badly overestimates there: about 1.77 M ha mapped versus roughly 0.3 M ha in official 2019 estimates. Wet-season onset, land clearing and harvests between long-separated dates all shift dNBR. Keep before/after dates close, expect heavy cloud (often 50–70% unjudgeable), and **train on Indonesian burn-area perimeters** (e.g. KLHK SiPongi) before trusting totals.
- The **smoke mask** relies on Sen2Cor's AOT retrieval and cloud classes. Thin smoke can slip through, and it mostly matters for the *after* date during an active fire. Raise the window or move the after-date later if smoke is reported.
- An **after-date long after the fire** lets vegetation regrow, which lowers dNBR. Within a few weeks of containment is best.
- **Earth Search metadata quirk**, handled automatically: the archive lists a −0.1 reflectance offset for processing baseline ≥ 04.00, even when it has already removed it. Some early Sentinel-2C scenes are also flagged as *not* removed when it was. BurnScan checks every such scene against its own pixels before applying the offset, and logs when it overrides the metadata.

## Files

```
index.html, style.css, app.js   UI (Leaflet map, drawing, results)
engine.js                       pipeline: discovery, masking, compositing, NBR, model, GeoTIFF export
model.json / model.js           classifier weights (model.js = same data, loadable from file://)
lib/                            Leaflet, Leaflet.draw, geotiff.js, proj4, mgrs (licenses in lib/LICENSES.md)
train/train.py                  model training & evaluation
```

Imagery: Copernicus Sentinel-2 data, processed by ESA and hosted by Element 84 / AWS Open Data.
