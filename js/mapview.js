// Map view: the data of a grid of points around the place, summed (or averaged) over 12 h, 24 h,
// 2 d, 3 d, 1 w or a custom duration up to a chosen end, coloured in 5 fixed classes chosen for
// each variable (and, for totals, each duration).
import { VAR_BY_KEY, baseUnit, displayUnit, convert, decimals } from './vars.js?v=157';
import {
  HOUR, FORECAST_DAYS, fetchGridHourly, floorLocalHour, wallMs, fmtWall, zonedToUnix, unixToZonedInput,
} from './data.js?v=157';

const $ = (id) => document.getElementById(id);

// Mapbox style (made in Mapbox Studio) and public access token (free plan, no card on file).
const MAPBOX_STYLE = 'gregstigli/cmvs4zctk002y01qodrec93a9';
const MAPBOX_TOKEN = 'pk.eyJ1IjoiZ3JlZ3N0aWdsaSIsImEiOiJjbXZzMW5kbTIwMTl6MnhzMXM1ZG41NXQ1In0.8mstinjO817aFMV3ZMJ2Gg';

// The base maps of the app (Mapbox style first, the others in the layers button). Shared by the
// "Pick on map" dialog and the map view.
export function addBaseLayers(map) {
  // Our Mapbox Studio style, served as raster tiles (Static Tiles API). 512 px tiles: a quarter of
  // the requests counted against the monthly quota. If Mapbox stops answering (quota used up,
  // token refused), the map falls back to OpenTopoMap.
  const topo = L.tileLayer(`https://api.mapbox.com/styles/v1/${MAPBOX_STYLE}/tiles/512/{z}/{x}/{y}?access_token=${MAPBOX_TOKEN}`, {
    tileSize: 512, zoomOffset: -1, minZoom: 1, maxZoom: 19, crossOrigin: true,
    attribution: '<a href="https://www.mapbox.com/about/maps/" target="_blank" rel="noopener">© Mapbox</a> '
      + '<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap</a> '
      + '<a href="https://www.mapbox.com/map-feedback/" target="_blank" rel="noopener"><strong>Improve this map</strong></a>',
  }).addTo(map);
  // Mapbox's terms require their wordmark on maps showing their tiles.
  const logo = L.control({ position: 'bottomleft' });
  logo.onAdd = () => L.DomUtil.create('div', 'mapbox-logo-wrap');
  logo.addTo(map);
  logo.getContainer().innerHTML = '<a class="mapbox-logo" href="https://www.mapbox.com/" target="_blank" rel="noopener" aria-label="Mapbox"></a>';
  topo.on('add', () => logo.addTo(map));
  topo.on('remove', () => logo.remove());
  // Other base maps, picked with the layers button (top right). Each one is enlarged past its
  // last real zoom level (maxNativeZoom) instead of showing blank tiles.
  const osmAttr = '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';
  const otm = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, maxNativeZoom: 17, subdomains: 'abc',
    attribution: `${osmAttr}, SRTM · style © <a href="https://opentopomap.org/">OpenTopoMap</a> (CC BY-SA)`,
  });
  const bases = {
    'Mapbox topo': topo,
    OpenTopoMap: otm,
    OpenStreetMap: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: osmAttr }),
    'Satellite (Esri)': L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
      maxZoom: 19, attribution: 'Esri, Maxar, Earthstar Geographics' }),
    'Switzerland · swisstopo': L.tileLayer('https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.pixelkarte-farbe/default/current/3857/{z}/{x}/{y}.jpeg', {
      maxZoom: 19, attribution: '© swisstopo' }),
    'France · IGN': L.tileLayer('https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/png', {
      maxZoom: 19, attribution: '© IGN' }),
  };
  const layers = L.control.layers(bases, null, { position: 'topright' }).addTo(map);
  map.on('baselayerchange', () => layers.collapse());
  let tileErrors = 0;
  topo.on('tileerror', () => {
    if (++tileErrors < 4 || !map.hasLayer(topo)) return;
    map.removeLayer(topo);
    otm.addTo(map);
  });
  return layers;
}

// ---------- Settings ----------

const PRESETS = { 12: '12 h', 24: '24 h', 48: '2 d', 72: '3 d', 168: '1 w' };
const FETCH_MIN_H = 168;      // the current data are fetched for at least 1 week: the presets switch without downloading
const STEP = 0.1;             // grid spacing in degrees (ECMWF IFS 9 km, ERA5-Land 0.1°)
const ROWS = 9;               // 9 rows: about 100 km north-south
const MAX_CUSTOM_H = 31 * 24;
const COLORS = ['#b6d5f8', '#6aabf1', '#257de0', '#1757ac', '#0e3d7e'];
// Below this a sum counts as "nothing" (dry): left out of the classes and not coloured.
const WET = { precip: 0.1, snow: 0.1 };

let ctx;                 // from app.js: getLoc, getVars, getUnits, getModel
let map, cellLayer, centerMarker;
let grid = null;         // { lat0, lon0, rows, cols, points: [{lat, lon}] }
let mapEnd = null;       // end of the window (unix s); null = up to now
let hours = 24;          // duration of the window
let custom = false;
let varKey = 'rain';
let cur = null;          // { id, E, H, times, values } current data of the grid
let busy = null;         // AbortController of the running download
const ui = { open: false };

const tz = () => ctx.getLoc()?.tz || Intl.DateTimeFormat().resolvedOptions().timeZone;
const nowHour = () => floorLocalHour(Date.now() / 1000, tz());
const endSec = () => mapEnd ?? nowHour();
const fmtDur = (h) => PRESETS[h] || (h % 24 ? `${h} h` : `${h / 24} d`);

function status(msg, kind = '') {
  const el = $('map-status');
  el.textContent = msg;
  el.className = `status ${kind}`;
}

// Variables that can be mapped: sums and means (not directions or weather codes).
function mappableVars() {
  const keys = ctx.getVars().filter((k) => ['sum', 'mean'].includes(VAR_BY_KEY[k]?.kind));
  return keys.length ? keys : ['rain'];
}

// ---------- Grid ----------

// A grid of ROWS rows around the point, snapped to the 0.1° lattice, with about square cells.
function makeGrid(lat, lon) {
  const cols = Math.min(15, Math.max(ROWS, Math.round(ROWS / Math.max(0.3, Math.cos(lat * Math.PI / 180)))) | 1);
  const snap = (x) => Math.round(x / STEP) * STEP;
  const lat0 = snap(lat) - ((ROWS - 1) / 2) * STEP;
  const lon0 = snap(lon) - ((cols - 1) / 2) * STEP;
  const points = [];
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < cols; c++) points.push({ lat: +(lat0 + r * STEP).toFixed(4), lon: +(((lon0 + c * STEP + 540) % 360) - 180).toFixed(4) });
  }
  return { lat0, lon0, rows: ROWS, cols, points, id: `${snap(lat).toFixed(1)},${snap(lon).toFixed(1)}` };
}

// ---------- Fixed colour classes ----------
// 4 limits between the 5 classes, in base units, chosen once for each variable: they do not depend
// on the data shown, so a colour always means the same amount.
// Sums: limits for each preset duration (hours); other durations are interpolated on the log of
// the duration, then rounded.
const SUM_CLASSES = {
  precip: { 12: [1, 5, 10, 25], 24: [1, 5, 15, 30], 48: [2, 10, 25, 50], 72: [3, 15, 35, 70], 168: [5, 20, 50, 100] }, // mm
  snow: { 12: [1, 5, 15, 30], 24: [2, 10, 20, 40], 48: [5, 15, 30, 60], 72: [5, 20, 40, 80], 168: [10, 30, 60, 120] }, // cm
};
const SUM_BY_KEY = {
  // Evapotranspiration (mm): about 0.5 to 5 mm a day.
  et0_fao_evapotranspiration: { 12: [0.5, 1, 2, 3], 24: [0.5, 1, 2, 4], 48: [1, 2, 4, 8], 72: [1.5, 3, 6, 12], 168: [3, 7, 14, 28] },
  // Sunshine (s): hours of sun.
  sunshine_duration: Object.fromEntries(Object.entries({ 12: [1, 3, 5, 8], 24: [1, 3, 6, 9], 48: [2, 6, 12, 18], 72: [3, 9, 18, 27], 168: [7, 20, 40, 60] })
    .map(([h, l]) => [h, l.map((x) => x * 3600)])),
};
// Means: the same limits whatever the duration.
const MEAN_CLASSES = {
  temp: [-10, 0, 10, 20],           // °C
  speed: [5, 15, 30, 50],           // km/h
  depth: [0.1, 0.3, 0.6, 1],        // m of snow
  height: [250, 500, 1000, 1500],   // m (boundary layer)
  '%': [20, 40, 60, 80],
  'W/m²': [50, 150, 300, 500],
  kPa: [0.2, 0.5, 1, 1.5],
  'kg/m²': [5, 10, 20, 30],
  'm³/m³': [0.1, 0.2, 0.3, 0.4],
};
const MEAN_BY_KEY = {
  wind_gusts_10m: [20, 40, 60, 90], // km/h
  pressure_msl: [995, 1005, 1015, 1025], // hPa (surface pressure depends on altitude: classes from the map)
};
// Sequential blue ramp, light → dark (validated default ramp: steps 150, 300, 450, 600, 700);
// temperatures go from blue (cold) to red (warm) through a neutral grey.
const COLORS_TEMP = ['#1757ac', '#84b9f3', '#e4e4e4', '#f19a9b', '#d03536'];

function niceRound(x) {
  const step = x < 2 ? 0.5 : x < 10 ? 1 : x < 50 ? 5 : 10;
  return Math.max(step, Math.round(x / step) * step);
}
function interpolate(table, H) {
  const hs = Object.keys(table).map(Number).sort((a, b) => a - b);
  if (table[H]) return table[H];
  const lo = [...hs].reverse().find((h) => h < H) ?? hs[0], hi = hs.find((h) => h > H) ?? hs[hs.length - 1];
  const t = lo === hi ? 0 : Math.log(H / lo) / Math.log(hi / lo);
  return table[lo].map((a, k) => {
    let x = lo === hi ? a * (H / lo) ** 0.6 : a * (table[hi][k] / a) ** t; // past the ends: ~ duration^0.6
    if (x <= 0) x = a;
    return niceRound(x);
  });
}

// { q: [4 limits], wet, colors, fixed } for the variable and duration, in base units.
function classesFor(key, H, vals) {
  const v = VAR_BY_KEY[key];
  const unitKey = v.family || v.fixedUnit;
  let q = null;
  if (v.kind === 'sum') {
    const table = SUM_BY_KEY[key] || SUM_CLASSES[v.family];
    if (table) q = interpolate(table, H);
  } else q = MEAN_BY_KEY[key] || MEAN_CLASSES[unitKey] || null;
  const wet = v.kind === 'sum' ? (WET[v.family] ?? 0) : -Infinity;
  const colors = v.family === 'temp' ? COLORS_TEMP : COLORS;
  if (q) return { q, wet, colors, fixed: true };
  // No fixed classes for this variable: the quintiles of the values on the map.
  const xs = vals.filter((x) => x != null && x >= wet).sort((a, b) => a - b);
  if (xs.length < 5) return null;
  const at = (p) => xs[Math.floor(p * (xs.length - 1))];
  return { q: [at(0.2), at(0.4), at(0.6), at(0.8)], wet, colors, fixed: false };
}

// ---------- Drawing ----------

function classOf(val, br) {
  if (val == null) return -1;
  if (val < br.wet) return -1;
  let k = 0;
  while (k < 4 && val >= br.q[k]) k++;
  return k;
}

// Value of each point over the H hours ending at E (base units), from the current data.
function windowValues(H, E) {
  const v = VAR_BY_KEY[varKey];
  const i1 = cur.times.indexOf(E);
  if (i1 < 0) return null;
  const i0 = i1 - H + 1;
  return cur.values.map((row) => {
    let s = 0, n = 0;
    for (let i = Math.max(0, i0); i <= i1; i++) if (row[i] != null) { s += row[i]; n++; }
    if (n < 0.9 * H) return null;
    return v.kind === 'sum' ? s : s / n;
  });
}

function draw() {
  cellLayer.clearLayers();
  const v = VAR_BY_KEY[varKey];
  const from = baseUnit(v), unit = displayUnit(v, ctx.getUnits());
  const d = decimals(unit);
  const f = (x) => +convert(x, from, unit).toFixed(d);
  const vals = windowValues(hours, endSec());
  const el = $('map-legend');
  if (!vals) { el.innerHTML = ''; return; }
  const br = classesFor(varKey, hours, vals);
  const dark = matchMedia('(prefers-color-scheme: dark)').matches;
  vals.forEach((val, p) => {
    const { lat, lon } = grid.points[p];
    const k = br ? classOf(val, br) : -1;
    const box = [[lat - STEP / 2, lon - STEP / 2], [lat + STEP / 2, lon + STEP / 2]];
    L.rectangle(box, {
      stroke: true, weight: 0.5, color: dark ? '#11161d' : '#ffffff', opacity: 0.6,
      fillColor: k >= 0 ? br.colors[k] : '#000', fillOpacity: k >= 0 ? 0.62 : 0,
    }).bindTooltip(`${val == null ? 'No data' : `${f(val)} ${unit}`}${k >= 0 ? ` · class ${k + 1}/5` : ''}`
      + `<br><span class="muted">${lat.toFixed(2)}°, ${lon.toFixed(2)}°</span>`, { sticky: true })
      .addTo(cellLayer);
  });
  // Legend
  if (!br) { el.innerHTML = ''; return; }
  const sum = br.wet !== -Infinity;
  const rows = br.colors.map((c, k) => {
    const txt = k === 0 ? (sum ? `${f(br.wet)}–${f(br.q[0])}` : `< ${f(br.q[0])}`)
      : k === 4 ? `≥ ${f(br.q[3])}` : `${f(br.q[k - 1])}–${f(br.q[k])}`;
    return `<span class="lg-item"><span class="sw" style="background:${c}"></span>${txt}</span>`;
  });
  if (sum) rows.unshift(`<span class="lg-item"><span class="sw none"></span>&lt; ${f(br.wet)}</span>`);
  el.innerHTML = `<div class="lg-title">${v.label}${v.kind === 'sum' ? ' total' : ' mean'} over ${fmtDur(hours)} (${unit})`
    + `${br.fixed ? '' : ' · classes from the values on this map'}</div><div class="lg-rows">${rows.join('')}</div>`;
}

// ---------- Loading ----------

async function refresh() {
  if (!ui.open || !ctx.getLoc()) return;
  if (!grid) grid = makeGrid(ctx.getLoc().lat, ctx.getLoc().lon);
  busy?.abort();
  const ctrl = busy = new AbortController();
  const E = endSec(), H = hours;
  const span = Math.max(FETCH_MIN_H, H);
  const id = `${grid.id}|${varKey}|${ctx.getModel()}`;
  syncUI();
  try {
    // Current data: reused while the end, place, variable and model stay the same.
    if (!(cur && cur.id === id && cur.E === E && cur.span >= H)) {
      status(`Loading ${grid.points.length} points…`, 'loading');
      const got = await fetchGridHourly({ points: grid.points, key: varKey, startSec: E - span * HOUR, endSec: E, model: ctx.getModel(), tz: tz(), signal: ctrl.signal });
      if (ctrl !== busy) return;
      cur = { id, E, span, ...got };
    }
    draw();
    status('');
  } catch (e) {
    if (e.name === 'AbortError') return;
    status(`Could not load the map data: ${e.message}`, 'error');
  }
}

// ---------- Controls ----------

function syncUI() {
  for (const b of document.querySelectorAll('#map-dur [data-h]')) {
    const on = b.dataset.h === 'custom' ? custom : !custom && Number(b.dataset.h) === hours;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on);
  }
  $('map-custom').hidden = !custom;
  $('map-end').value = unixToZonedInput(endSec(), tz());
  $('map-now').classList.toggle('active', mapEnd == null);
  $('map-next').disabled = endSec() + hours * HOUR > nowHour() + FORECAST_DAYS * 86400;
  const z = tz();
  $('map-when').textContent = `${fmtWall(wallMs(endSec() - hours * HOUR, z))} → ${fmtWall(wallMs(endSec(), z))}`;
  const sel = $('map-var');
  const keys = mappableVars();
  if (!keys.includes(varKey)) varKey = keys[0];
  sel.innerHTML = keys.map((k) => `<option value="${k}">${VAR_BY_KEY[k].label}</option>`).join('');
  sel.value = varKey;
  sel.hidden = keys.length < 2;
}

function setEnd(E) {
  const now = nowHour();
  mapEnd = E == null || E === now ? null : Math.min(E, now + FORECAST_DAYS * 86400);
  refresh();
}

function initControls() {
  $('map-dur').addEventListener('click', (e) => {
    const b = e.target.closest('[data-h]');
    if (!b) return;
    if (b.dataset.h === 'custom') {
      custom = true;
      const q = Math.max(1, Math.floor(Number($('map-qty').value) || 1));
      hours = Math.min(MAX_CUSTOM_H, q * ($('map-qty-unit').value === 'd' ? 24 : 1));
    } else { custom = false; hours = Number(b.dataset.h); }
    refresh();
  });
  const onCustom = () => {
    const q = Math.max(1, Math.floor(Number($('map-qty').value) || 1));
    hours = Math.min(MAX_CUSTOM_H, q * ($('map-qty-unit').value === 'd' ? 24 : 1));
    refresh();
  };
  $('map-qty').addEventListener('change', onCustom);
  $('map-qty-unit').addEventListener('change', onCustom);
  $('map-prev').onclick = () => setEnd(endSec() - hours * HOUR);
  $('map-next').onclick = () => setEnd(endSec() + hours * HOUR);
  $('map-now').onclick = () => setEnd(null);
  $('map-end').addEventListener('change', () => {
    const E = zonedToUnix($('map-end').value, tz());
    if (E != null) setEnd(E);
  });
  $('map-var').onchange = () => { varKey = $('map-var').value; refresh(); };
  $('map-here').onclick = () => {
    const c = map.getCenter().wrap();
    grid = makeGrid(c.lat, c.lng);
    $('map-here').hidden = true;
    refresh();
  };
}

function ensureMap() {
  if (map) return;
  map = L.map('rainmap', { worldCopyJump: true, zoomSnap: 0.5 });
  addBaseLayers(map);
  cellLayer = L.layerGroup().addTo(map);
  // After moving the map away from the grid, offer to load the area in view.
  map.on('moveend', () => {
    if (!grid) return;
    const c = map.getCenter();
    const far = Math.abs(c.lat - (grid.lat0 + ((grid.rows - 1) / 2) * STEP)) > STEP * 2.5
      || Math.abs(c.lng - (grid.lon0 + ((grid.cols - 1) / 2) * STEP)) > STEP * 2.5;
    $('map-here').hidden = !far;
  });
}

function focusGrid() {
  const loc = ctx.getLoc();
  if (!loc) return;
  gridLoc = loc;
  grid = makeGrid(loc.lat, loc.lon);
  if (centerMarker) centerMarker.setLatLng([loc.lat, loc.lon]);
  else centerMarker = L.circleMarker([loc.lat, loc.lon], { radius: 5, color: '#fff', weight: 2, fillColor: '#e4572e', fillOpacity: 1 }).addTo(map);
  centerMarker.bindTooltip(loc.name);
  const pad = STEP / 2;
  map.fitBounds([[grid.lat0 - pad, grid.lon0 - pad], [grid.lat0 + (grid.rows - 1) * STEP + pad, grid.lon0 + (grid.cols - 1) * STEP + pad]]);
  $('map-here').hidden = true;
}

// ---------- API for app.js ----------

export function initMapView(context) {
  ctx = context;
  initControls();
}

export function showMapView(on) {
  ui.open = on;
  if (!on) { busy?.abort(); return; }
  if (typeof L === 'undefined') { status('Map library could not be loaded (offline?).', 'error'); return; }
  const first = !map;
  ensureMap();
  setTimeout(() => map.invalidateSize(), 50);
  if (first || !grid) focusGrid();
  refresh();
}

// The place, the variables, units or model changed in the app.
let gridLoc = null;
export function onAppChange() {
  if (!ui.open || !map) return;
  if (ctx.getLoc() !== gridLoc) focusGrid();
  refresh();
}
