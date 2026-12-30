// Map view: the data of a grid of points around the place (~5 km apart), summed (or averaged) over
// 12 h, 24 h, 2 d, 3 d, 1 w or a custom duration, drawn smoothly (bilinear interpolation) in fixed
// colour classes, with a timeline to move the end of the window hour by hour.
import { VAR_BY_KEY, baseUnit, displayUnit, convert, decimals } from './vars.js?v=159';
import {
  HOUR, FORECAST_DAYS, fetchGridHourly, floorLocalHour, wallMs, fmtWall, zonedToUnix, unixToZonedInput,
} from './data.js?v=159';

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
const STEP = 0.05;            // grid spacing in degrees (~5 km)
const ROWS = 13;              // 13 rows: about 65 km north-south
const MAX_COLS = 21;
const TL_BACK = 7 * 24;       // the timeline: 7 days before now…
const TL_AHEAD = 72;          // …to 3 days of forecast (or around the chosen date)
const MAX_CUSTOM_H = 31 * 24;
const PX = 32;                // pixels per grid step in the interpolated image
const PLAY_MS = 350;          // one hour per frame when playing

// ---------- Colour classes ----------
// Fixed limits for each variable, in base units, the same whatever the duration (like rivermap):
// a colour always means the same amount. Totals below the first limit are not coloured; for
// means, values below the first limit take the first colour.
const SCALES = {
  precip: { limits: [0.2, 1, 5, 10, 20, 30, 40, 50, 75, 100, 150, 200, 300, 400], palette: 'rain' }, // mm
  snow: { limits: [0.2, 1, 2, 5, 10, 15, 20, 30, 40, 50, 75, 100, 150, 200], palette: 'rain' },      // cm
  temp: { limits: [-20, -15, -10, -5, -2, 0, 2, 5, 10, 15, 20, 25, 30, 35], palette: 'temp' },        // °C
  speed: { limits: [5, 10, 15, 20, 30, 40, 50, 60, 80, 100, 120], palette: 'seq' },                   // km/h
  depth: { limits: [0.02, 0.05, 0.1, 0.2, 0.3, 0.5, 0.75, 1, 1.5, 2, 3], palette: 'seq' },             // m
  height: { limits: [100, 250, 500, 750, 1000, 1500, 2000, 2500, 3000], palette: 'seq' },             // m
  '%': { limits: [10, 20, 30, 40, 50, 60, 70, 80, 90], palette: 'seq' },
  'W/m²': { limits: [25, 50, 100, 150, 200, 300, 400, 500, 700], palette: 'seq' },
  kPa: { limits: [0.1, 0.2, 0.4, 0.6, 0.8, 1, 1.5, 2, 3], palette: 'seq' },
  'kg/m²': { limits: [2, 5, 10, 15, 20, 25, 30, 40, 50], palette: 'seq' },
  'm³/m³': { limits: [0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45], palette: 'seq' },
};
const SCALE_BY_KEY = {
  et0_fao_evapotranspiration: { limits: [0.2, 0.5, 1, 2, 3, 5, 8, 12, 20, 30], palette: 'seq' }, // mm
  sunshine_duration: { limits: [0.5, 1, 2, 3, 5, 8, 12, 18, 24, 36, 48].map((h) => h * 3600), palette: 'seq' }, // s
  pressure_msl: { limits: [980, 990, 995, 1000, 1005, 1010, 1015, 1020, 1025, 1030, 1035], palette: 'seq' }, // hPa
  surface_pressure: { limits: [700, 750, 800, 850, 900, 925, 950, 975, 1000, 1025], palette: 'seq' }, // hPa
};
// Colour stops, interpolated to the number of classes. 'rain' follows rivermap's scale: pale
// cyan → blue → green → yellow → orange → pink → purple.
const STOPS = {
  rain: ['#d4f7f0', '#8fe6e0', '#7ec8e8', '#8fb3e3', '#9db4c8', '#a3d3b0', '#a9e59a', '#c9f08a', '#e6f57d', '#f2ec7d', '#f2cf7f', '#f0a088', '#ea86c8', '#b56fa8'],
  temp: ['#2b2f8f', '#3f7fd9', '#9cc7f2', '#eeeeee', '#f7c59b', '#e4572e', '#9e1b1b'],
  seq: ['#e3f0fd', '#9dc8f7', '#519ced', '#2370cd', '#0f4a96', '#0b2e5e'],
};

function hexRgb(h) { const n = parseInt(h.slice(1), 16); return [n >> 16, (n >> 8) & 255, n & 255]; }
function ramp(name, n) {
  const st = STOPS[name].map(hexRgb);
  if (n === st.length) return st;
  return Array.from({ length: n }, (_, i) => {
    const x = n === 1 ? 0 : (i / (n - 1)) * (st.length - 1), a = Math.floor(x), t = x - a, b = Math.min(a + 1, st.length - 1);
    return st[a].map((c, k) => Math.round(c + (st[b][k] - c) * t));
  });
}

// { limits, colors: [[r,g,b]], sum } for a variable.
function scaleFor(key) {
  const v = VAR_BY_KEY[key];
  const sc = SCALE_BY_KEY[key] || SCALES[v.family || v.fixedUnit] || SCALES['%'];
  const sum = v.kind === 'sum';
  const n = sum ? sc.limits.length : sc.limits.length + 1;
  return { limits: sc.limits, colors: ramp(sc.palette, n), sum };
}
// Class index of a value, -1 = not coloured.
function classOf(val, sc) {
  if (val == null || Number.isNaN(val)) return -1;
  let k = 0;
  while (k < sc.limits.length && val >= sc.limits[k]) k++;
  return sc.sum ? k - 1 : k;
}

// ---------- State ----------

let ctx;                 // from app.js: getLoc, getVars, getUnits, getModel
let map, overlay, centerMarker, legendCtl, readoutCtl;
let grid = null;         // { lat0, lon0, rows, cols, points, id }
let hours = 24;          // duration of the window
let custom = false;
let varKey = 'rain';
let E = null;            // end of the window shown (unix s)
let tl = null;           // timeline { t0, t1 }
let block = null;        // downloaded data { id, from, t1, times, cs: [Float64Array], cn: [Int32Array] }
let busy = null;         // AbortController of the running download
let shown = null;        // values of the grid points for the window shown
let playing = null;
const ui = { open: false };

const tz = () => ctx.getLoc()?.tz || Intl.DateTimeFormat().resolvedOptions().timeZone;
const nowHour = () => floorLocalHour(Date.now() / 1000, tz());
const limitHour = () => nowHour() + FORECAST_DAYS * 86400;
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

// A grid of ROWS rows around the point, snapped to the lattice, with about square cells.
function makeGrid(lat, lon) {
  const cols = Math.min(MAX_COLS, Math.max(ROWS, Math.round(ROWS / Math.max(0.3, Math.cos(lat * Math.PI / 180)))) | 1);
  const snap = (x) => Math.round(x / STEP) * STEP;
  const lat0 = snap(lat) - ((ROWS - 1) / 2) * STEP;
  const lon0 = snap(lon) - ((cols - 1) / 2) * STEP;
  const points = [];
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < cols; c++) points.push({ lat: +(lat0 + r * STEP).toFixed(4), lon: +(((lon0 + c * STEP + 540) % 360) - 180).toFixed(4) });
  }
  return { lat0, lon0, rows: ROWS, cols, points, id: `${snap(lat).toFixed(2)},${snap(lon).toFixed(2)}` };
}

// ---------- Timeline ----------

// The timeline around an end time: 7 days before now (or before it) to 3 days after.
function timelineAround(e) {
  const now = nowHour();
  let t1 = Math.min(limitHour(), Math.max(e, now) + TL_AHEAD * HOUR);
  if (e < now - TL_BACK * HOUR) t1 = e + TL_AHEAD * HOUR;
  t1 = Math.min(t1, limitHour());
  return { t0: Math.min(e, t1 - (TL_BACK + TL_AHEAD) * HOUR), t1 };
}

function renderTimeline() {
  const sl = $('map-slider');
  sl.min = tl.t0; sl.max = tl.t1; sl.step = HOUR; sl.value = E;
  const z = tz(), span = tl.t1 - tl.t0;
  const ticks = [];
  // One tick a day at local midnight, labelled with the day; "now" marked.
  const first = floorLocalHour(tl.t0, z);
  for (let t = first; t <= tl.t1; t += HOUR) {
    const w = new Date(wallMs(t, z));
    if (w.getUTCHours() !== 0 || t < tl.t0) continue;
    const pct = ((t - tl.t0) / span) * 100;
    // The day of the month; the month's name on the 1st and on the first tick.
    const label = w.getUTCDate() === 1 || !ticks.length ? fmtWall(wallMs(t, z), false, false).replace(/^\w+ /, '') : w.getUTCDate();
    ticks.push(`<span class="tick" style="left:${pct}%"><span>${label}</span></span>`);
  }
  const now = nowHour();
  if (now >= tl.t0 && now <= tl.t1) ticks.push(`<span class="tick now" style="left:${((now - tl.t0) / span) * 100}%"><span>now</span></span>`);
  $('map-ticks').innerHTML = ticks.join('');
}

// ---------- Data ----------

const blockId = () => `${grid.id}|${varKey}|${ctx.getModel()}`;

// Make sure the data cover the timeline and the duration before its start; download if not.
async function ensureBlock(ctrl) {
  const from = tl.t0 - hours * HOUR;
  if (block && block.id === blockId() && block.from <= from && block.t1 >= tl.t1) return true;
  status(`Loading ${grid.points.length} points…`, 'loading');
  const got = await fetchGridHourly({ points: grid.points, key: varKey, startSec: from, endSec: tl.t1, model: ctx.getModel(), tz: tz(), signal: ctrl.signal });
  if (ctrl !== busy) return false;
  // Running sums and counts per point: any window's total in constant time while scrubbing.
  const cs = got.values.map((row) => {
    const a = new Float64Array(row.length + 1);
    row.forEach((v, i) => { a[i + 1] = a[i] + (v ?? 0); });
    return a;
  });
  const cn = got.values.map((row) => {
    const a = new Int32Array(row.length + 1);
    row.forEach((v, i) => { a[i + 1] = a[i] + (v == null ? 0 : 1); });
    return a;
  });
  block = { id: blockId(), from, t1: tl.t1, times: got.times, cs, cn };
  status('');
  return true;
}

// Value of each point over the `hours` hours ending at E (base units).
function windowValues() {
  const i1 = Math.round((E - block.from) / HOUR); // number of hours from the start of the block to E
  const i0 = i1 - hours;
  if (i0 < 0 || i1 > block.times.length) return null;
  const sum = VAR_BY_KEY[varKey].kind === 'sum';
  return block.cs.map((a, p) => {
    const n = block.cn[p][i1] - block.cn[p][i0];
    if (n < 0.9 * hours) return null;
    const s = a[i1] - a[i0];
    return sum ? s : s / n;
  });
}

// ---------- Drawing ----------

// Value at a fractional grid position (row, col), bilinear between the 4 points around it.
function valueAt(vals, r, c) {
  const { rows, cols } = grid;
  if (r < 0 || c < 0 || r > rows - 1 || c > cols - 1) return null;
  const r0 = Math.min(Math.floor(r), rows - 2), c0 = Math.min(Math.floor(c), cols - 2);
  const fr = r - r0, fc = c - c0;
  const q = [vals[r0 * cols + c0], vals[r0 * cols + c0 + 1], vals[(r0 + 1) * cols + c0], vals[(r0 + 1) * cols + c0 + 1]];
  const w = [(1 - fr) * (1 - fc), (1 - fr) * fc, fr * (1 - fc), fr * fc];
  let s = 0, ws = 0;
  q.forEach((x, k) => { if (x != null) { s += x * w[k]; ws += w[k]; } });
  return ws > 0.5 ? s / ws : null;
}

const canvas = document.createElement('canvas');
function draw() {
  shown = windowValues();
  const z = tz();
  $('map-when').textContent = `${fmtWall(wallMs(E - hours * HOUR, z))} → ${fmtWall(wallMs(E, z))}${E > nowHour() ? ' (forecast)' : ''}`;
  if (!shown) return;
  const sc = scaleFor(varKey);
  const { rows, cols } = grid;
  const W = (cols - 1) * PX + 1, H = (rows - 1) * PX + 1;
  canvas.width = W; canvas.height = H;
  const g = canvas.getContext('2d');
  const img = g.createImageData(W, H);
  for (let y = 0; y < H; y++) {
    const r = (rows - 1) - y / PX; // row 0 is the south
    for (let x = 0; x < W; x++) {
      const k = classOf(valueAt(shown, r, x / PX), sc);
      if (k < 0) continue;
      const o = (y * W + x) * 4, col = sc.colors[k];
      img.data[o] = col[0]; img.data[o + 1] = col[1]; img.data[o + 2] = col[2]; img.data[o + 3] = 185;
    }
  }
  g.putImageData(img, 0, 0);
  const bounds = [[grid.lat0, grid.lon0], [grid.lat0 + (rows - 1) * STEP, grid.lon0 + (cols - 1) * STEP]];
  if (overlay) { overlay.setUrl(canvas.toDataURL()); overlay.setBounds(L.latLngBounds(bounds)); }
  else overlay = L.imageOverlay(canvas.toDataURL(), bounds, { opacity: 1, className: 'rain-overlay' }).addTo(map);
  renderLegend(sc);
  updateReadout();
}

// ---------- Legend (on the map, highest class at the top, like rivermap) ----------

let legendOpen = true;
function renderLegend(sc) {
  if (!legendCtl) return;
  const v = VAR_BY_KEY[varKey];
  const from = baseUnit(v), unit = displayUnit(v, ctx.getUnits());
  const f = (x) => { const y = convert(x, from, unit); return +y.toFixed(Math.abs(y) < 1 && y !== 0 ? 2 : Math.abs(y) < 10 ? 1 : 0); };
  // Each class is labelled with its lower limit; for means the first one has none ("below").
  const rows = sc.colors.map((c, k) => {
    const lo = sc.sum ? sc.limits[k] : sc.limits[k - 1];
    return `<div class="lg-row"><span class="sw" style="background:rgb(${c.join(',')})"></span><span class="lb">${lo == null ? '' : f(lo)}</span></div>`;
  }).reverse();
  const el = legendCtl.getContainer();
  el.innerHTML = `<button type="button" class="lg-head" title="${legendOpen ? 'Hide' : 'Show'} the classes">${unit} ${legendOpen ? '▾' : '▸'}</button>`
    + (legendOpen ? `<div class="lg-body">${rows.join('')}</div>` : '');
  el.querySelector('.lg-head').onclick = (e) => { L.DomEvent.stopPropagation(e); legendOpen = !legendOpen; renderLegend(sc); };
  $('map-legend').textContent = `${v.label}, ${v.kind === 'sum' ? 'total' : 'mean'} over ${fmtDur(hours)} (${unit})`
    + `${sc.sum ? ` · below ${f(sc.limits[0])} ${unit} not coloured` : ''} · tap the map for the value at a point`;
}

// Value under the pointer (or the last tapped point).
let probe = null;
function updateReadout() {
  const el = readoutCtl?.getContainer();
  if (!el) return;
  if (!probe || !shown) { el.hidden = true; return; }
  const r = (probe.lat - grid.lat0) / STEP, c = (probe.lng - grid.lon0) / STEP;
  const val = valueAt(shown, r, c);
  const v = VAR_BY_KEY[varKey];
  const unit = displayUnit(v, ctx.getUnits());
  el.hidden = val == null; // outside the loaded area
  el.textContent = val == null ? '' : `${convert(val, baseUnit(v), unit).toFixed(decimals(unit))} ${unit}`;
}

// ---------- Loading ----------

async function refresh() {
  if (!ui.open || !ctx.getLoc()) return;
  if (!grid) grid = makeGrid(ctx.getLoc().lat, ctx.getLoc().lon);
  if (E == null) E = nowHour();
  if (!tl || E < tl.t0 || E > tl.t1) tl = timelineAround(E);
  busy?.abort();
  const ctrl = busy = new AbortController();
  syncUI();
  try {
    if (!(await ensureBlock(ctrl))) return;
    draw();
  } catch (e) {
    if (e.name === 'AbortError') return;
    status(`Could not load the map data: ${e.message}`, 'error');
  }
}

// Moving along the timeline: no download, only a new picture.
function setEnd(e, { redraw = true } = {}) {
  E = Math.max(MIN_E(), Math.min(e, limitHour()));
  if (tl && E >= tl.t0 && E <= tl.t1 && block?.id === blockId()) {
    $('map-slider').value = E;
    $('map-end').value = unixToZonedInput(E, tz());
    $('map-now').classList.toggle('active', E === nowHour());
    if (redraw) draw();
    return;
  }
  refresh();
}
const MIN_E = () => Date.UTC(1940, 0, 8) / 1000;

// ---------- Controls ----------

function syncUI() {
  for (const b of document.querySelectorAll('#map-dur [data-h]')) {
    const on = b.dataset.h === 'custom' ? custom : !custom && Number(b.dataset.h) === hours;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on);
  }
  $('map-custom').hidden = !custom;
  $('map-end').value = unixToZonedInput(E, tz());
  $('map-now').classList.toggle('active', E === nowHour());
  const sel = $('map-var');
  const keys = mappableVars();
  if (!keys.includes(varKey)) varKey = keys[0];
  sel.innerHTML = keys.map((k) => `<option value="${k}">${VAR_BY_KEY[k].label}</option>`).join('');
  sel.value = varKey;
  sel.hidden = keys.length < 2;
  renderTimeline();
}

function stopPlay() {
  clearInterval(playing);
  playing = null;
  $('map-play').textContent = '▶';
  $('map-play').setAttribute('aria-pressed', 'false');
}
function togglePlay() {
  if (playing) { stopPlay(); return; }
  if (!tl) return;
  if (E >= tl.t1) setEnd(tl.t0);
  $('map-play').textContent = '❚❚';
  $('map-play').setAttribute('aria-pressed', 'true');
  playing = setInterval(() => {
    if (E >= tl.t1) { stopPlay(); return; }
    setEnd(E + HOUR);
  }, PLAY_MS);
}

function readCustom() {
  const q = Math.max(1, Math.floor(Number($('map-qty').value) || 1));
  return Math.min(MAX_CUSTOM_H, q * ($('map-qty-unit').value === 'd' ? 24 : 1));
}

function initControls() {
  $('map-dur').addEventListener('click', (e) => {
    const b = e.target.closest('[data-h]');
    if (!b) return;
    if (b.dataset.h === 'custom') { custom = true; hours = readCustom(); } else { custom = false; hours = Number(b.dataset.h); }
    refresh();
  });
  const onCustom = () => { hours = readCustom(); refresh(); };
  $('map-qty').addEventListener('change', onCustom);
  $('map-qty-unit').addEventListener('change', onCustom);
  $('map-prev').onclick = () => { stopPlay(); setEnd(E - hours * HOUR); };
  $('map-next').onclick = () => { stopPlay(); setEnd(E + hours * HOUR); };
  $('map-now').onclick = () => { stopPlay(); tl = null; E = nowHour(); refresh(); };
  $('map-end').addEventListener('change', () => {
    const e = zonedToUnix($('map-end').value, tz());
    if (e != null) { stopPlay(); setEnd(e); }
  });
  // The slider redraws as it moves (cheap: the data are already there).
  $('map-slider').addEventListener('input', () => { stopPlay(); setEnd(Number($('map-slider').value)); });
  $('map-play').onclick = togglePlay;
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
  legendCtl = L.control({ position: 'topleft' }); // under the zoom buttons, clear of the credits and the Mapbox logo
  legendCtl.onAdd = () => { const d = L.DomUtil.create('div', 'map-classes'); L.DomEvent.disableClickPropagation(d); return d; };
  legendCtl.addTo(map);
  readoutCtl = L.control({ position: 'topright' });
  readoutCtl.onAdd = () => { const d = L.DomUtil.create('div', 'map-readout'); d.hidden = true; return d; };
  readoutCtl.addTo(map);
  map.on('mousemove click', (e) => { probe = e.latlng; updateReadout(); });
  map.on('mouseout', () => { if (matchMedia('(hover: hover)').matches) { probe = null; updateReadout(); } });
  // After moving the map away from the grid, offer to load the area in view.
  map.on('moveend', () => {
    if (!grid) return;
    const c = map.getCenter();
    const far = Math.abs(c.lat - (grid.lat0 + ((grid.rows - 1) / 2) * STEP)) > STEP * 4
      || Math.abs(c.lng - (grid.lon0 + ((grid.cols - 1) / 2) * STEP)) > STEP * 4;
    $('map-here').hidden = !far;
  });
}

let gridLoc = null;
function focusGrid() {
  const loc = ctx.getLoc();
  if (!loc) return;
  gridLoc = loc;
  grid = makeGrid(loc.lat, loc.lon);
  if (centerMarker) centerMarker.setLatLng([loc.lat, loc.lon]);
  else centerMarker = L.circleMarker([loc.lat, loc.lon], { radius: 5, color: '#fff', weight: 2, fillColor: '#e4572e', fillOpacity: 1, interactive: false }).addTo(map);
  map.fitBounds([[grid.lat0, grid.lon0], [grid.lat0 + (grid.rows - 1) * STEP, grid.lon0 + (grid.cols - 1) * STEP]]);
  $('map-here').hidden = true;
}

// ---------- API for app.js ----------

export function initMapView(context) {
  ctx = context;
  initControls();
}

export function showMapView(on) {
  ui.open = on;
  if (!on) { busy?.abort(); stopPlay(); return; }
  if (typeof L === 'undefined') { status('Map library could not be loaded (offline?).', 'error'); return; }
  const first = !map;
  ensureMap();
  setTimeout(() => map.invalidateSize(), 50);
  if (first || !grid) focusGrid();
  refresh();
}

// The place, the variables, units or model changed in the app.
export function onAppChange() {
  if (!ui.open || !map) return;
  if (ctx.getLoc() !== gridLoc) focusGrid();
  refresh();
}
