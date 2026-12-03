/* BurnScan UI */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const B = window.BurnScan;
  const C = B.C;

  const PRESETS = [
    { name: 'Central Kalimantan peatlands, Indonesia (2019 haze season) — ~197,000 km²', bbox: [111.5, -3.6, 115.5, 0.4], before: '2019-07-31', after: '2019-10-25', note: 'Very large, crosses the equator and two UTM zones; runs at 160 m. Expect heavy cloud & smoke' },
    { name: 'Ogan Komering Ilir peat fires, South Sumatra (2023)', bbox: [105.2, -3.6, 106.0, -2.9], before: '2023-07-31', after: '2023-10-31', note: 'Peatland fires; runs at 40 m' },
    { name: 'Eaton Fire, California (Jan 2025)', bbox: [-118.19, 34.15, -118.01, 34.26], before: '2025-01-06', after: '2025-01-14', note: 'Official: 14,021 ac / 5,674 ha' },
    { name: 'Palisades Fire, California (Jan 2025)', bbox: [-118.73, 34.02, -118.48, 34.15], before: '2025-01-06', after: '2025-01-14', note: 'Official: 23,448 ac / 9,489 ha' },
    { name: 'Lahaina Fire, Hawaiʻi (Aug 2023)', bbox: [-156.70, 20.86, -156.63, 20.91], before: '2023-08-07', after: '2023-08-12', note: 'Official: ~2,170 ac / ~880 ha; frequent cloud' },
    { name: 'Jasper Fire, Alberta (Jul 2024)', bbox: [-118.25, 52.55, -117.75, 52.95], before: '2024-07-21', after: '2024-08-10', note: 'Official: ~32,700 ha' },
    { name: 'Park Fire, California (Jul 2024) — large', bbox: [-122.05, 39.70, -121.30, 40.45], before: '2024-07-23', after: '2024-08-20', note: 'Official: 429,603 ac / ~173,900 ha; slow (big area)' },
  ];

  /* ---------------------------------------------------------------- model */
  let model = window.BURNSCAN_MODEL;
  function showModel() {
    $('modelInfo').textContent = `${model.name}: ${model.provenance}`;
    const starter = /^starter/i.test(model.provenance || '') || /^starter/i.test(model.name || '');
    const badge = $('modelBadge');
    badge.textContent = starter ? 'Starter model' : 'Trained model';
    badge.classList.toggle('trained', !starter);
    badge.title = model.provenance || model.name;
  }
  showModel();
  $('modelFile').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const m = JSON.parse(await f.text());
      for (const k of ['features', 'mean', 'std', 'coef', 'intercept']) if (!(k in m)) throw new Error(`missing "${k}"`);
      m.threshold ??= 0.5; m.name ??= f.name; m.provenance ??= 'custom model';
      model = m; showModel();
    } catch (err) { alert('Invalid model file: ' + err.message); }
  });

  /* ------------------------------------------------------------------ map */
  const map = L.map('map', { zoomControl: true }).setView([-2.5, 118], 5);
  const sat = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19, attribution: 'Imagery © Esri, Maxar, Earthstar Geographics',
  }).addTo(map);
  // All basemaps come from Esri's keyless tile services (the same server as the
  // satellite layer). CARTO now requires an API key, and OpenStreetMap's volunteer
  // tile servers block apps opened from file:// or localhost without a Referer.
  // maxNativeZoom: Esri serves these down to the given level; Leaflet upscales beyond.
  const esri = (path, opts = {}) => L.tileLayer(`https://server.arcgisonline.com/ArcGIS/rest/services/${path}/MapServer/tile/{z}/{y}/{x}`, { maxZoom: 19, ...opts });
  const dark = L.layerGroup([
    esri('Canvas/World_Dark_Gray_Base', { maxNativeZoom: 16, attribution: 'Basemap © Esri, HERE, Garmin, © OpenStreetMap contributors' }),
    esri('Canvas/World_Dark_Gray_Reference', { maxNativeZoom: 16, pane: 'shadowPane' }), // place labels above the base
  ]);
  const osm = esri('World_Street_Map', { maxNativeZoom: 17, attribution: 'Basemap © Esri, HERE, Garmin, USGS, © OpenStreetMap contributors' });
  L.control.layers({ Satellite: sat, Dark: dark, Streets: osm }, null, { position: 'topright' }).addTo(map);
  L.control.scale({ imperial: false, position: 'bottomleft' }).addTo(map);

  // cursor coordinates
  const coordsEl = $('coords');
  map.on('mousemove', (e) => {
    const { lat, lng } = e.latlng.wrap(); // keep longitude within ±180° after panning around the globe
    coordsEl.hidden = false;
    coordsEl.textContent = `${Math.abs(lat).toFixed(4)}°${lat < 0 ? 'S' : 'N'}  ${Math.abs(lng).toFixed(4)}°${lng < 0 ? 'W' : 'E'}`;
  });
  map.on('mouseout', () => { coordsEl.hidden = true; });

  const aoiLayer = L.featureGroup().addTo(map);
  let ring = null;       // [[lon,lat],...]
  let tooBig = false;
  let overlay = null, lookup = null, result = null, aoiRingForResult = null;

  const shapeStyle = { color: '#ff6b35', weight: 2, fillColor: '#ff6b35', fillOpacity: 0.05, dashArray: '6 5' };
  const drawers = {
    box: new L.Draw.Rectangle(map, { shapeOptions: shapeStyle }),
    poly: new L.Draw.Polygon(map, { shapeOptions: shapeStyle, allowIntersection: false, showArea: true }),
  };
  function startDraw(kind) {
    Object.values(drawers).forEach((d) => d.disable());
    $('drawBox').classList.toggle('active', kind === 'box');
    $('drawPoly').classList.toggle('active', kind === 'poly');
    drawers[kind].enable();
  }
  $('drawBox').onclick = () => startDraw('box');
  $('drawPoly').onclick = () => startDraw('poly');
  map.on(L.Draw.Event.DRAWSTOP, () => { $('drawBox').classList.remove('active'); $('drawPoly').classList.remove('active'); });
  map.on(L.Draw.Event.CREATED, (e) => { areaName = 'Custom area'; $('preset').value = ''; setAoi(e.layer); });
  let areaName = 'Custom area';

  function setAoi(layer) {
    aoiLayer.clearLayers();
    layer.setStyle?.(shapeStyle);
    aoiLayer.addLayer(layer);
    const ll = layer.getLatLngs()[0];
    ring = ll.map((p) => [p.lng, p.lat]);
    const km2 = L.GeometryUtil.geodesicArea(ll) / 1e6;
    tooBig = km2 > B.MAX_AREA_KM2;
    // rough guide; the engine picks the finest overview level that fits in memory
    const res = km2 <= 6000 ? 20 : km2 <= 24000 ? 40 : km2 <= 96000 ? 80 : 160;
    const info = $('aoiInfo');
    info.className = tooBig ? 'info err' : 'info ok';
    if (tooBig) {
      info.textContent = `Area is ${Math.round(km2).toLocaleString()} km², over the ${B.MAX_AREA_KM2.toLocaleString()} km² limit. Draw a smaller area.`;
    } else {
      const size = km2 >= 100 ? `${Math.round(km2).toLocaleString()} km²` : `${Math.round(km2 * 100).toLocaleString()} ha`;
      info.innerHTML = '';
      info.append(document.createTextNode(`${size} selected`));
      const tag = document.createElement('span');
      tag.className = 'tag'; tag.textContent = `~${res} m`;
      tag.title = 'Processing resolution; larger areas run coarser to fit in memory';
      info.append(tag);
    }
    $('hint').classList.add('gone');
    updateRunState();
  }

  for (const [i, p] of PRESETS.entries()) {
    const o = document.createElement('option');
    o.value = i; o.textContent = p.name;
    $('preset').appendChild(o);
  }
  $('preset').onchange = (e) => {
    const p = PRESETS[e.target.value];
    if (!p) return;
    areaName = p.name.split(/ \(| —/)[0];
    const [w, s, ee, n] = p.bbox;
    const rect = L.rectangle([[s, w], [n, ee]]);
    setAoi(rect);
    map.fitBounds(rect.getBounds(), { padding: [30, 30] });
    $('before').value = p.before; $('after').value = p.after;
    const note = document.createElement('div');
    note.className = 'hint'; note.textContent = p.note;
    $('aoiInfo').after(note);
    $('aoiInfo')._note?.remove(); $('aoiInfo')._note = note;
    updateRunState();
  };

  $('searchForm').onsubmit = async (e) => {
    e.preventDefault();
    const q = $('search').value.trim();
    if (!q) return;
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`);
      const [hit] = await r.json();
      if (!hit) return alert('Place not found.');
      const [s, n, w, ee] = hit.boundingbox.map(Number);
      map.fitBounds([[s, w], [n, ee]], { maxZoom: 12 });
    } catch { alert('Place search is unavailable right now.'); }
  };

  /* ---------------------------------------------------------------- dates */
  const today = new Date().toISOString().slice(0, 10);
  $('before').max = today; $('after').max = today;
  // passes from the last run stay on the timeline until a date or the window changes
  let tlPasses = null;
  ['before', 'after', 'windowDays'].forEach((id) => $(id).addEventListener('input', () => { tlPasses = null; updateRunState(); }));

  /* Timeline: before-window | fire gap | after-window, to scale; dots = passes used */
  const DAYMS = 864e5;
  const shortDate = (d) => new Date(d).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  function renderTimeline(passes) {
    if (passes !== undefined) tlPasses = passes;
    passes = tlPasses;
    const tl = $('timeline');
    const b = $('before').value, a = $('after').value;
    const ok = b && a && b < a;
    tl.classList.toggle('empty', !ok);
    const [lp, lg, lq] = ['l-pre', 'l-gap', 'l-post'].map((c) => tl.querySelector('.' + c));
    tl.querySelector('.passes').innerHTML = '';
    if (!ok) { lp.textContent = lg.textContent = lq.textContent = ''; return; }
    const W = Math.max(1, +$('windowDays').value || 20) * DAYMS;
    const tb = Date.parse(b), ta = Date.parse(a);
    const t0 = tb - W, t1 = ta + W, span = t1 - t0;
    // keep the fire gap readable even when it is short relative to the windows
    const pos = (t) => 100 * (t - t0) / span;
    const set = (el, from, to) => { el.style.left = pos(from) + '%'; el.style.width = Math.max(1.5, pos(to) - pos(from)) + '%'; };
    set(tl.querySelector('.win.pre'), t0, tb);
    set(tl.querySelector('.fire'), tb, ta);
    set(tl.querySelector('.win.post'), ta, t1);
    lp.textContent = shortDate(t0);
    lg.textContent = `${Math.round((ta - tb) / DAYMS)} d`;
    lq.textContent = shortDate(t1);
    if (passes) {
      const box = tl.querySelector('.passes');
      [...new Set(passes)].forEach((d, i) => {
        const t = Date.parse(d);
        if (t < t0 || t > t1) return;
        const dot = document.createElement('i');
        dot.style.left = pos(t) + '%'; dot.style.animationDelay = (i * 50) + 'ms';
        dot.title = `Sentinel-2 pass ${d}`;
        box.appendChild(dot);
      });
    }
  }
  renderTimeline();
  function updateRunState() {
    const b = $('before').value, a = $('after').value;
    const datesOk = !!(b && a && b < a);
    $('stepArea').classList.toggle('done', !!ring && !tooBig);
    $('stepDates').classList.toggle('done', datesOk);
    const gap = $('gap').querySelector('span');
    $('gap').className = 'info';
    if (b && a && !datesOk) { gap.textContent = 'The after date must be later than the before date.'; $('gap').className = 'info err'; }
    else if (datesOk) {
      const days = Math.round((new Date(a) - new Date(b)) / 864e5);
      gap.textContent = `${days.toLocaleString()} days between images` +
        (days > 90 ? ' · long gaps let vegetation change, which can look like burning' : '');
    } else gap.textContent = 'Pick a date on each side of the fire.';
    if (!running) $('run').disabled = !(ring && !tooBig && datesOk);
    renderTimeline();
  }

  /* ------------------------------------------------------------------ run */
  const logEl = $('log');
  // stage tracking from the engine's log lines: 0 imagery, 1 before, 2 after, 3 classify
  const STAGE_NAMES = ['Finding Sentinel-2 imagery…', 'Building before-fire composite…', 'Building after-fire composite…', 'Classifying pixels…'];
  let stage = 0, stageFrac = 0;
  function setProgress(st, frac, label) {
    stage = st; stageFrac = Math.max(0, Math.min(1, frac));
    const pct = Math.round(100 * (stage + stageFrac) / 4);
    $('pFill').style.width = pct + '%';
    $('pPct').textContent = pct + '%';
    $('pStage').textContent = label || STAGE_NAMES[Math.min(stage, 3)];
    [...$('stages').children].forEach((li, i) => {
      li.className = i < stage ? 'done' : i === stage && stage < 4 ? 'active' : '';
    });
  }
  function log(msg, cls) {
    const line = document.createElement('div');
    line.textContent = msg;
    if (cls) line.className = cls;
    logEl.appendChild(line);
    logEl.scrollTop = logEl.scrollHeight;
    let m;
    if (msg.startsWith('Before composite')) setProgress(1, 0);
    else if (msg.startsWith('After composite')) setProgress(2, 0);
    else if (msg.startsWith('Computing dNBR')) setProgress(3, 0.3);
    else if ((m = msg.match(/filled ([\d.]+)% of area/)) && (stage === 1 || stage === 2)) setProgress(stage, +m[1] / 100);
    else if (msg.startsWith('Area:') && stage === 0) setProgress(0, 0.8);
    else if (/before-scenes/.test(msg) && stage === 0) setProgress(0, 0.5);
  }
  let running = false;

  let controller = null;
  $('cancel').onclick = () => controller?.abort();

  $('run').onclick = async () => {
    logEl.textContent = '';
    $('results').hidden = true; $('mapPanel').hidden = true; $('runTitle').hidden = true;
    $('progress').hidden = false; $('progress').classList.remove('failed');
    setProgress(0, 0.1);
    if (overlay) { map.removeLayer(overlay); overlay = null; }
    controller = new AbortController();
    running = true;
    $('run').disabled = true; $('run').classList.add('busy'); $('run').querySelector('.label').textContent = 'Mapping…';
    $('cancel').hidden = false;
    const t0 = performance.now();
    try {
      result = await B.run({
        ring, before: $('before').value, after: $('after').value, model,
        options: {
          windowDays: +$('windowDays').value, maxScenes: +$('maxScenes').value,
          aotThreshold: +$('aotThreshold').value, cloudBuffer: +$('cloudBuffer').value,
          smooth: $('smooth').checked,
        },
        log, signal: controller.signal,
      });
      aoiRingForResult = ring;
      window.__burnscan = result; // handy for debugging in the console
      log(`Finished in ${((performance.now() - t0) / 1000).toFixed(0)} s`);
      lookup = B.makeLookup(result, aoiRingForResult);
      setProgress(4, 0, 'Done');
      $('progress').hidden = true;
      showResults();
    } catch (err) {
      $('progress').classList.add('failed');
      $('progress').querySelector('.adv').open = true;
      if (err.name === 'AbortError') { log('Cancelled.', 'err'); $('pStage').textContent = 'Cancelled'; }
      else { console.error(err); log('Error: ' + err.message, 'err'); $('pStage').textContent = 'Something went wrong'; }
    } finally {
      running = false;
      $('run').classList.remove('busy'); $('run').querySelector('.label').textContent = 'Map burned area';
      $('cancel').hidden = true; updateRunState();
    }
  };

  /* -------------------------------------------------------------- results */
  const fmt = (v, d = 0) => v.toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d });
  const currentLayer = () => document.querySelector('input[name=layer]:checked').value;

  function drawOverlay() {
    if (!result) return;
    if (overlay) map.removeLayer(overlay);
    const canvas = B.renderLayer(result, lookup, currentLayer());
    overlay = L.imageOverlay(canvas.toDataURL(), lookup.bounds, { opacity: +$('opacity').value, interactive: false }).addTo(map);
    overlay.getElement()?.style.setProperty('image-rendering', 'pixelated');
    drawLegend();
  }
  document.querySelectorAll('input[name=layer]').forEach((r) => r.addEventListener('change', drawOverlay));
  $('opacity').addEventListener('input', () => overlay?.setOpacity(+$('opacity').value));

  function swatch(rgba, label) {
    return `<span><span class="sw" style="background:rgba(${rgba[0]},${rgba[1]},${rgba[2]},${rgba[3] / 255})"></span>${label}</span>`;
  }
  function drawLegend() {
    const L_ = currentLayer();
    const cls = [[C.CLOUD, 'Cloud / shadow'], [C.SMOKE, 'Smoke / haze'], [C.NODATA, 'No usable imagery'], [C.WATER, 'Water'], [C.SNOW, 'Snow']];
    let html = '';
    if (L_ === 'burn') html += swatch(B.BURN_FILL, 'Burned') + swatch(B.BURN_EDGE, 'Burn edge') + swatch([255, 255, 255, 40], 'Unburned');
    if (L_ === 'dnbr') {
      const st = B.DNBR_STOPS, lo = st[0][0], hi = st[st.length - 1][0];
      const grad = st.map(([v, c]) => `rgb(${c}) ${(100 * (v - lo) / (hi - lo)).toFixed(1)}%`).join(',');
      html += `<div class="ramp" style="background:linear-gradient(90deg,${grad})"></div>
        <div class="ticks"><span>Regrowth</span><span>Unburned</span><span>Low</span><span>Moderate</span><span>High</span></div>`;
    }
    html += cls.map(([c, l]) => swatch(B.CLASS_RGBA[c], l)).join('');
    $('legend').innerHTML = html;
  }

  function showResults() {
    const s = result.stats;
    $('results').hidden = false; $('mapPanel').hidden = false;
    $('resMeta').textContent = `${result.before} → ${result.after}`;
    countUp($('kBurned'), s.burnedHa);
    $('kAcres').textContent = `${fmt(s.burnedAcres)} acres · ${fmt(s.burnedPctOfJudged, 1)}% of clear area`;
    $('kObscured').textContent = fmt(s.obscuredPct, 1) + '%';
    const parts = [['cloud', s.cloudPct], ['smoke', s.smokePct], ['other', s.nodataPct]].filter(([, v]) => v >= 0.05);
    $('kObsDetail').textContent = s.obscuredPct > 0
      ? `${fmt(s.obscuredHa)} ha · ` + parts.map(([k, v]) => `${k} ${fmt(v, 1)}%`).join(' · ')
      : 'Clear on both dates';

    const total = s.counts.reduce((a, b, i) => a + (i ? b : 0), 0) || 1;
    // fixed order + palette validated for colour-blind separation (see style.css tokens)
    const segs = [[C.BURNED, 'var(--c-burned)', 'Burned'], [C.UNBURNED, 'var(--c-unburned)', 'Unburned'],
      [C.CLOUD, 'var(--c-cloud)', 'Cloud'], [C.SMOKE, 'var(--c-smoke)', 'Smoke'], [C.WATER, 'var(--c-water)', 'Water'],
      [C.SNOW, 'var(--c-snow)', 'Snow'], [C.NODATA, 'var(--c-nodata)', 'No data']]
      .filter(([c]) => s.counts[c]);
    $('coverBar').innerHTML = segs.map(([c, col]) => `<span data-c="${c}" style="flex:${s.counts[c]};background:${col}"></span>`).join('');
    $('coverBar').querySelectorAll('span').forEach((el) => {
      const c = +el.dataset.c, seg = segs.find((x) => x[0] === c);
      tipOn(el, () => `<b>${seg[2]}</b><div class="r"><i style="background:${seg[1]}"></i>Share<span>${fmt(100 * s.counts[c] / total, 1)}%</span></div>` +
        `<div class="r"><i style="background:transparent"></i>Area<span>${fmt(s.counts[c] * result.grid.pixelHa)} ha</span></div>`);
    });
    $('coverKey').innerHTML = segs.map(([c, col, name]) => `<span><i style="background:${col}"></i>${name} <b>${fmt(100 * s.counts[c] / total, 1)}%</b></span>`).join('');

    $('detail').innerHTML = [
      ['Area analysed', `${fmt(s.aoiHa)} ha`],
      ['Resolution', `${fmt(s.resolution)} m`],
      ['Judged (clear both dates)', `${fmt(s.judgedHa)} ha`],
      ['Water (excluded)', `${fmt(s.waterHa)} ha`],
      ['Sentinel-2 tile(s)', result.tile],
      ['Model', result.model.name],
    ].map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');

    const sceneList = (arr) => arr.length
      ? arr.map((x) => `<div>${x.date} · ${x.id} · ${fmt(100 * x.pixels / result.grid.aoiCount, 1)}% of area</div>`).join('')
      : '<div>none — all candidate scenes were obscured</div>';
    $('scenes').innerHTML = `<b>Before</b>${sceneList(result.scenes.pre)}<b>After</b>${sceneList(result.scenes.post)}`;

    renderSeverity();
    renderHistogram();

    const warn = $('obsWarn');
    warn.hidden = s.obscuredPct < 25;
    warn.querySelector('span').textContent = `${fmt(s.obscuredPct, 0)}% of the area couldn't be seen clearly on both dates, so burned area is likely undercounted. ` +
      'A longer search window or a later after-date can help.';

    const passes = [...result.scenes.pre, ...result.scenes.post].map((x) => x.date);
    renderTimeline(passes);
    const dfmt = (d) => shortDate(d);
    const rt = $('runTitle');
    rt.querySelector('b').textContent = areaName;
    rt.querySelector('.rt-meta').textContent = `${dfmt(result.before)} → ${dfmt(result.after)} · ${fmt(s.resolution)} m`;
    rt.hidden = false;
    $('hint').classList.add('gone');
    $('mpDates').textContent = `${new Set(passes).size} passes`;

    drawOverlay();
    $('results').scrollIntoView({ behavior: 'smooth', block: 'start' });
    map.fitBounds(lookup.bounds, { paddingTopLeft: [30, 30], paddingBottomRight: [330, 30] });
  }

  /* --------------------------------------------------------------- charts */
  const tip = $('ctip');
  function tipOn(el, html) {
    const move = (e) => {
      const pad = 14, w = tip.offsetWidth, h = tip.offsetHeight;
      let x = e.clientX + pad, y = e.clientY + pad;
      if (x + w > innerWidth - 8) x = e.clientX - w - pad;
      if (y + h > innerHeight - 8) y = e.clientY - h - pad;
      tip.style.left = x + 'px'; tip.style.top = y + 'px';
    };
    el.addEventListener('pointerenter', (e) => { tip.innerHTML = html(); tip.hidden = false; move(e); });
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerleave', () => { tip.hidden = true; });
  }

  // USGS dNBR severity classes (Key & Benson 2006), for pixels the model calls burned
  const SEV = [
    { name: 'High', lo: 0.66, hi: Infinity, col: 'var(--sev-high)' },
    { name: 'Mod-high', lo: 0.44, hi: 0.66, col: 'var(--sev-modhigh)' },
    { name: 'Mod-low', lo: 0.27, hi: 0.44, col: 'var(--sev-modlow)' },
    { name: 'Low', lo: 0.10, hi: 0.27, col: 'var(--sev-low)' },
    { name: 'Below 0.10', lo: -Infinity, hi: 0.10, col: 'var(--sev-verylow)', note: 'burned per model, but dNBR under the USGS low-severity threshold' },
  ];
  function renderSeverity() {
    const { cls, dnbr, grid } = result;
    const counts = SEV.map(() => 0);
    let n = 0;
    for (let i = 0; i < cls.length; i++) {
      if (cls[i] !== C.BURNED || Number.isNaN(dnbr[i])) continue;
      const v = dnbr[i];
      counts[SEV.findIndex((c) => v >= c.lo && v < c.hi)]++; n++;
    }
    const el = $('sevChart');
    if (!n) { el.innerHTML = '<p class="sev-empty">No burned pixels in this area.</p>'; return; }
    const max = Math.max(...counts);
    el.innerHTML = SEV.map((c, k) => `<div class="sev-row" role="row" data-k="${k}">
        <span class="n" role="cell"><i style="background:${c.col}"></i>${c.name}</span>
        <span class="track"><span class="fill" style="background:${c.col}" data-w="${(100 * counts[k] / max).toFixed(2)}"></span></span>
        <span class="v" role="cell">${fmt(counts[k] * grid.pixelHa)}<small>ha</small></span></div>`).join('');
    requestAnimationFrame(() => el.querySelectorAll('.fill').forEach((f) => { f.style.width = f.dataset.w + '%'; }));
    el.querySelectorAll('.sev-row').forEach((row) => {
      const k = +row.dataset.k, c = SEV[k];
      const range = c.hi === Infinity ? `dNBR ≥ ${c.lo}` : c.lo === -Infinity ? `dNBR < ${c.hi}` : `dNBR ${c.lo}–${c.hi}`;
      tipOn(row, () => `<b>${c.name} severity</b><div class="r"><i style="background:${c.col}"></i>${range}</div>` +
        `<div class="r"><i style="background:transparent"></i>Area<span>${fmt(counts[k] * grid.pixelHa)} ha</span></div>` +
        `<div class="r"><i style="background:transparent"></i>Share of burned<span>${fmt(100 * counts[k] / n, 1)}%</span></div>` +
        (c.note ? `<div class="r" style="margin-top:4px">${c.note}</div>` : ''));
    });
  }

  // Stacked histogram of dNBR for clear pixels: burned vs unburned, with severity thresholds
  function renderHistogram() {
    const { cls, dnbr, grid } = result;
    const LO = -0.5, HI = 1.3, STEP = 0.05, NB = Math.round((HI - LO) / STEP);
    const bu = new Float64Array(NB), un = new Float64Array(NB);
    for (let i = 0; i < cls.length; i++) {
      const c = cls[i];
      if ((c !== C.BURNED && c !== C.UNBURNED) || Number.isNaN(dnbr[i])) continue;
      const b = Math.min(NB - 1, Math.max(0, Math.floor((dnbr[i] - LO) / STEP)));
      (c === C.BURNED ? bu : un)[b] += grid.pixelHa;
    }
    let peak = 0, peakBurned = 0;
    for (let b = 0; b < NB; b++) { peak = Math.max(peak, bu[b] + un[b]); peakBurned = Math.max(peakBurned, bu[b]); }
    // The unburned spike near 0 would flatten the burned tail, so the axis is capped
    // at 2.5x the tallest burned bar; taller (unburned) bins are drawn with
    // an axis-break notch and keep their exact values in the tooltip.
    const max = peakBurned ? Math.min(peak, peakBurned * 2.5) : peak;
    const clipped = max < peak;
    const el = $('histChart');
    if (!max) { el.innerHTML = '<p class="sev-empty">No clear pixels to chart.</p>'; return; }
    const W = Math.max(200, el.clientWidth || 320), H = 132, padB = 16, padT = 14, ph = H - padB - padT;
    const x = (v) => (W * (v - LO)) / (HI - LO), bw = W / NB;
    const y = (v) => padT + ph - (ph * v) / max;
    let svg = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Histogram of dNBR for burned and unburned pixels">`;
    svg += `<line class="grid" x1="0" x2="${W}" y1="${padT}" y2="${padT}"/>`;
    svg += `<text x="${W}" y="${padT - 4}" text-anchor="end">${fmt(max)} ha${clipped ? ' · axis clipped' : ''}</text>`;
    for (const [v, lab] of [[0.10, 'low'], [0.27, 'mod'], [0.44, ''], [0.66, 'high']]) {
      svg += `<line class="thr" x1="${x(v)}" x2="${x(v)}" y1="${padT}" y2="${H - padB}"/>`;
      if (lab) svg += `<text class="thr-l" x="${x(v) + 3}" y="${padT + 9}">${lab}</text>`;
    }
    for (let b = 0; b < NB; b++) {
      const x0 = b * bw + 0.6, w = Math.max(0.5, bw - 1.2);
      const yb = y(Math.min(bu[b], max)), yu = y(Math.min(bu[b] + un[b], max));
      svg += `<g class="bin" data-b="${b}">`;
      if (un[b]) svg += `<rect x="${x0}" y="${yu}" width="${w}" height="${Math.max(0, yb - yu - (bu[b] ? 1 : 0))}" fill="var(--c-unburned)" rx="1"/>`;
      if (bu[b]) svg += `<rect x="${x0}" y="${yb}" width="${w}" height="${H - padB - yb}" fill="var(--c-burned)"/>`;
      if (bu[b] + un[b] > max) svg += `<path class="brk" d="M${x0 - 1} ${padT + 8} l${w + 2} -3 v3 l${-w - 2} 3 z"/>`;
      svg += `<rect class="hit" x="${b * bw}" y="0" width="${bw}" height="${H}"/></g>`;
    }
    svg += `<line class="axis" x1="0" x2="${W}" y1="${H - padB}" y2="${H - padB}"/>`;
    for (const v of [-0.5, 0, 0.5, 1.0]) svg += `<text x="${x(v)}" y="${H - 3}" text-anchor="${v === -0.5 ? 'start' : 'middle'}">${v.toFixed(1)}</text>`;
    svg += '</svg>';
    el.innerHTML = svg;
    el.querySelectorAll('.bin').forEach((g) => {
      const b = +g.dataset.b, lo = LO + b * STEP;
      tipOn(g, () => `<b>dNBR ${lo.toFixed(2)} to ${(lo + STEP).toFixed(2)}</b>` +
        `<div class="r"><i style="background:var(--c-burned)"></i>Burned<span>${fmt(bu[b])} ha</span></div>` +
        `<div class="r"><i style="background:var(--c-unburned)"></i>Unburned<span>${fmt(un[b])} ha</span></div>`);
    });
  }

  function countUp(el, target) {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce || target < 10) { el.textContent = fmt(target); return; }
    const t0 = performance.now(), dur = 900;
    const tick = (now) => {
      // rAF timestamps can precede t0 by a frame; clamp so the first frame is never negative
      const k = Math.min(1, Math.max(0, (now - t0) / dur)), e = 1 - Math.pow(1 - k, 3);
      el.textContent = fmt(target * e);
      if (k < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  const baseName = () => `burnscan_${String(result.tile).replace(/[^\w+-]+/g, '-')}_${result.before}_${result.after}`;
  $('dlClasses').onclick = () => download(B.exportGeoTIFF(result, 'classes'), baseName() + '_classes.tif');
  $('dlDnbr').onclick = () => download(B.exportGeoTIFF(result, 'dnbr'), baseName() + '_dnbr.tif');
  $('dlJson').onclick = () => {
    const out = {
      tile: result.tile, before: result.before, after: result.after,
      aoi: { type: 'Polygon', coordinates: [aoiRingForResult] },
      stats: result.stats, classes: B.CLASS_NAMES, scenes: result.scenes,
      options: result.options, model: result.model,
    };
    download(new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' }), baseName() + '_summary.json');
  };
})();
