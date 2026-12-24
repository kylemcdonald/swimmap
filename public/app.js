import * as maplibregl from '/vendor/maplibre-gl.mjs';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const C = { rr: '#9887ef', s1: css('--s1'), s2: css('--s2'), s3: css('--s3'), s4: css('--s4'), s5: css('--s5'), alt: [0, 1, 2, 3].map((i) => css('--alt-' + i)) };

// ---------- state ----------
const flights = new Map();
const flow = new Map();
const airports = {};
let feed = [];
let hist = [];
let totals = { byType: {} };
let conn = { state: 'connecting' };
let skew = 0; // server clock - browser clock, ms
let selected = null, detail = null;
let query = '', scope = 'air', fxaFilter = null, apFilter = null;
let sort = { key: 'id', desc: false };
let tab = 'flights', feedScope = 'all';
let tfms = null;
const openFlow = new Set(), closedGroups = new Set();
const nowS = () => (Date.now() + skew) / 1000;

const hhmm = (t) => (t ? new Date(t * 1000).toISOString().slice(11, 16) + 'z' : '–');
const dayhhmm = (t) => { if (!t) return '–'; const d = new Date(t * 1000); const same = d.toISOString().slice(0, 10) === new Date(Date.now() + skew).toISOString().slice(0, 10); return (same ? '' : d.toISOString().slice(5, 10) + ' ') + hhmm(t); };
const ago = (t) => { const s = Math.max(0, nowS() - t); return s < 90 ? `${Math.round(s)}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : `${(s / 3600).toFixed(1)}h ago`; };
const isAir = (f, t = nowS()) => f.la != null && t - f.t < 900 && f.st !== 'COMPLETED' && f.st !== 'CANCELLED';

// ---------- map ----------
const map = new maplibregl.Map({
  container: 'map', style: 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json',
  center: [-96, 38.5], zoom: 3.8, attributionControl: { compact: true }, dragRotate: false, pitchWithRotate: false,
});
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-left');
let mapReady = false;
const empty = { type: 'FeatureCollection', features: [] };

function planeIcon() {
  const s = 48, c = document.createElement('canvas'); c.width = c.height = s;
  const g = c.getContext('2d'); g.translate(s / 2, s / 2); g.fillStyle = '#000';
  g.beginPath(); // simple aircraft silhouette pointing up
  g.moveTo(0, -20); g.lineTo(3.5, -10); g.lineTo(3.5, -3); g.lineTo(19, 6); g.lineTo(19, 10); g.lineTo(3.5, 6); g.lineTo(2.5, 15);
  g.lineTo(8, 19); g.lineTo(8, 21.5); g.lineTo(0, 19.5); g.lineTo(-8, 21.5); g.lineTo(-8, 19); g.lineTo(-2.5, 15); g.lineTo(-3.5, 6);
  g.lineTo(-19, 10); g.lineTo(-19, 6); g.lineTo(-3.5, -3); g.lineTo(-3.5, -10); g.closePath(); g.fill();
  return g.getImageData(0, 0, s, s);
}

const LAYERS = [
  { id: 'aircraft', label: 'Aircraft', color: C.alt[2], layers: ['ac'] },
  { id: 'labels', label: 'Callsigns (zoom in)', color: null, layers: ['ac-label'] },
  { id: 'airports', label: 'Airports by traffic', color: '#9c9c9c', layers: ['ap', 'ap-label'] },
  { id: 'fca', label: 'Flow constrained areas (FCA)', color: C.s2, layers: ['fl-fca-fill', 'fl-fca-line', 'fl-fca-pt', 'fl-fca-label'] },
  { id: 'fea', label: 'Flow evaluation areas (FEA)', color: C.s3, layers: ['fl-fea-fill', 'fl-fea-line', 'fl-fea-pt', 'fl-fea-label'] },
  { id: 'rstr', label: 'Restrictions', color: C.s4, layers: ['fl-rstr-pt', 'fl-rstr-label'] },
  { id: 'rrte', label: 'Reroutes', color: C.rr, layers: ['fl-rrte-line', 'fl-rrte-label'] },
  { id: 'other', label: 'Airport configs and other flow', color: C.s5, layers: ['fl-other-fill', 'fl-other-line', 'fl-other-pt', 'fl-other-label'] },
  { id: 'artcc', label: 'ARTCC boundaries', color: '#5a5a5a', layers: ['artcc', 'artcc-label'] },
];
const layerOn = { other: false, ...JSON.parse(localStorage.getItem('layers') || '{}') };
const flowCat = (p) => (p.type === 'FXA' ? (p.fxaType === 'FCA' ? 'fca' : 'fea') : p.type === 'RSTR' ? 'rstr' : p.type === 'REROUTE' ? 'rrte' : 'other');

map.on('load', () => {
  const font = map.getStyle().layers.find((l) => l.layout?.['text-font'])?.layout['text-font'] || ['Open Sans Regular'];
  const label = (extra) => ({ 'text-font': font, 'text-size': 11, ...extra });
  const halo = { 'text-halo-color': '#0b0c0d', 'text-halo-width': 1.4 };
  map.addImage('plane', planeIcon(), { sdf: true });
  for (const s of ['artcc', 'flow', 'ap', 'sel', 'ac']) map.addSource(s, { type: 'geojson', data: empty });

  map.addLayer({ id: 'artcc', type: 'line', source: 'artcc', filter: ['!', ['has', 'label']], paint: { 'line-color': '#5a5a5a', 'line-width': 0.8, 'line-opacity': 0.7 } });
  map.addLayer({ id: 'artcc-label', type: 'symbol', source: 'artcc', filter: ['has', 'label'], layout: label({ 'text-field': ['get', 'id'], 'text-size': 12, 'text-letter-spacing': 0.1 }), paint: { 'text-color': '#7a7a7a', ...halo } });

  map.addLayer({ id: 'fl-rrte-line', type: 'line', source: 'flow', filter: ['==', ['get', 'cat'], 'rrte'], paint: { 'line-color': C.rr, 'line-width': ['case', ['get', 'hot'], 3, 1.2], 'line-opacity': ['case', ['get', 'hot'], 1, 0.45] } });
  map.addLayer({ id: 'fl-rrte-label', type: 'symbol', source: 'flow', filter: ['all', ['==', ['get', 'cat'], 'rrte'], ['!=', ['get', 'label'], '']], minzoom: 4, layout: label({ 'text-field': ['get', 'label'], 'symbol-placement': 'line-center' }), paint: { 'text-color': '#efefef', ...halo } });
  for (const [cat, color] of [['other', C.s5], ['fea', C.s3], ['fca', C.s2], ['rstr', C.s4]]) {
    const is = (shape) => ['all', ['==', ['get', 'cat'], cat], ['==', ['get', 'shape'], shape]];
    if (cat !== 'rstr') {
      map.addLayer({ id: `fl-${cat}-fill`, type: 'fill', source: 'flow', filter: is('polygon'), paint: { 'fill-color': color, 'fill-opacity': 0.12 } });
      map.addLayer({ id: `fl-${cat}-line`, type: 'line', source: 'flow', filter: ['all', ['==', ['get', 'cat'], cat], ['in', ['get', 'shape'], ['literal', ['polygon', 'line']]]], paint: { 'line-color': color, 'line-width': ['case', ['get', 'hot'], 4, 2], 'line-opacity': 0.9 } });
    }
    map.addLayer({ id: `fl-${cat}-pt`, type: 'circle', source: 'flow', filter: ['all', ['==', ['get', 'cat'], cat], ['in', ['get', 'shape'], ['literal', ['point', 'airport']]]],
      paint: { 'circle-radius': ['case', ['get', 'hot'], 9, 5.5], 'circle-color': color, 'circle-opacity': 0.25, 'circle-stroke-color': color, 'circle-stroke-width': 2 } });
    map.addLayer({ id: `fl-${cat}-label`, type: 'symbol', source: 'flow', filter: ['==', ['get', 'cat'], cat], minzoom: cat === 'rstr' ? 4.5 : 3,
      layout: label({ 'text-field': ['get', 'label'], 'text-offset': [0, 1.1], 'text-anchor': 'top', 'symbol-placement': 'point', 'text-optional': true }), paint: { 'text-color': '#efefef', ...halo } });
  }

  map.addLayer({ id: 'ap', type: 'circle', source: 'ap', paint: { 'circle-radius': ['interpolate', ['linear'], ['sqrt', ['get', 'n']], 1, 2, 15, 13], 'circle-color': '#9c9c9c', 'circle-opacity': 0.18, 'circle-stroke-color': '#9c9c9c', 'circle-stroke-width': 1, 'circle-stroke-opacity': 0.7 } });
  map.addLayer({ id: 'ap-label', type: 'symbol', source: 'ap', filter: ['>=', ['get', 'n'], ['step', ['zoom'], 40, 4.5, 15, 6, 4, 8, 1]], layout: label({ 'text-field': ['get', 'code'], 'text-offset': [0, 0.9], 'text-anchor': 'top', 'symbol-sort-key': ['-', ['get', 'n']] }), paint: { 'text-color': '#b8b8b8', ...halo } });

  map.addLayer({ id: 'sel-plan', type: 'line', source: 'sel', filter: ['==', ['get', 'kind'], 'plan'], paint: { 'line-color': '#ffffff', 'line-width': 1.5, 'line-dasharray': [2, 2.5], 'line-opacity': 0.75 } });
  map.addLayer({ id: 'sel-trail', type: 'line', source: 'sel', filter: ['==', ['get', 'kind'], 'trail'], paint: { 'line-color': '#ffffff', 'line-width': 2.5 } });
  map.addLayer({ id: 'sel-fix', type: 'circle', source: 'sel', filter: ['==', ['get', 'kind'], 'fix'], paint: { 'circle-radius': 2.5, 'circle-color': '#0b0c0d', 'circle-stroke-color': '#fff', 'circle-stroke-width': 1 } });
  map.addLayer({ id: 'sel-fix-label', type: 'symbol', source: 'sel', filter: ['in', ['get', 'kind'], ['literal', ['fix', 'end']]], layout: label({ 'text-field': ['get', 'name'], 'text-offset': [0, 0.7], 'text-anchor': 'top', 'text-size': ['case', ['==', ['get', 'kind'], 'end'], 13, 10] }), paint: { 'text-color': '#fff', ...halo } });
  map.addLayer({ id: 'sel-end', type: 'circle', source: 'sel', filter: ['==', ['get', 'kind'], 'end'], paint: { 'circle-radius': 5, 'circle-color': '#fff', 'circle-stroke-color': '#0b0c0d', 'circle-stroke-width': 2 } });

  map.addLayer({ id: 'ac-sel', type: 'circle', source: 'ac', filter: ['get', 'sel'], paint: { 'circle-radius': 14, 'circle-color': 'rgba(255,255,255,0.08)', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1.5 } });
  const altColor = ['step', ['coalesce', ['get', 'al'], 0], C.alt[0], 100, C.alt[1], 240, C.alt[2], 340, C.alt[3]];
  map.addLayer({ id: 'ac', type: 'symbol', source: 'ac',
    layout: { 'icon-image': 'plane', 'icon-size': ['interpolate', ['linear'], ['zoom'], 3, 0.24, 6, 0.36, 9, 0.52], 'icon-rotate': ['get', 'hd'], 'icon-rotation-alignment': 'map', 'icon-allow-overlap': true, 'icon-ignore-placement': true, 'symbol-sort-key': ['get', 'z'] },
    paint: { 'icon-color': ['case', ['get', 'sel'], '#ffffff', altColor], 'icon-halo-color': '#0b0c0d', 'icon-halo-width': 1, 'icon-opacity': ['case', ['get', 'dim'], 0.18, 1] } });
  map.addLayer({ id: 'ac-label', type: 'symbol', source: 'ac', minzoom: 6.2, filter: ['!', ['get', 'dim']],
    layout: label({ 'text-field': ['get', 'id'], 'text-offset': [0, 1.2], 'text-anchor': 'top', 'text-size': 10.5 }), paint: { 'text-color': '#d6d6d6', ...halo } });

  fetch('/api/boundaries').then((r) => r.json()).then((d) => map.getSource('artcc').setData(d));
  buildLayerPanel();
  mapReady = true;
  renderFlowMap(); renderAircraft(); renderAirports();

  map.on('click', (e) => {
    const hit = map.queryRenderedFeatures([[e.point.x - 6, e.point.y - 6], [e.point.x + 6, e.point.y + 6]], { layers: ['ac'] });
    if (hit.length) return select(hit[0].properties.r);
    const fl = map.queryRenderedFeatures(e.point, { layers: flowLayerIds().filter((l) => map.getLayer(l)) });
    if (fl.length) return showFlowItem(fl[0].properties.k);
    const ap = map.queryRenderedFeatures(e.point, { layers: ['ap'] });
    if (ap.length) { apFilter = ap[0].properties.code; scope = 'all'; setTab('flights'); syncScope(); renderChips(); renderAircraft(); renderFlights(); return; }
    select(null);
  });
  const tip = $('#tip');
  map.on('mousemove', (e) => {
    const layers = ['ac', 'ap', ...flowLayerIds()].filter((l) => map.getLayer(l));
    const hit = map.queryRenderedFeatures([[e.point.x - 4, e.point.y - 4], [e.point.x + 4, e.point.y + 4]], { layers })[0];
    map.getCanvas().style.cursor = hit ? 'pointer' : '';
    if (!hit) { tip.hidden = true; return; }
    const p = hit.properties; let html;
    if (hit.layer.id === 'ac') { const f = flights.get(p.r) || {}; html = `<b>${esc(f.id)} <span>${esc(f.ty || '')}</span></b><span>${esc(f.d || '?')} → ${esc(f.a || '?')} · ${f.al != null ? 'FL' + String(f.al).padStart(3, '0') : 'alt –'} · ${f.sp ?? '–'} kt · ${ago(f.t)}</span>`; }
    else if (hit.layer.id === 'ap') html = `<b>${esc(p.code)} <span>${esc(p.name || '')}</span></b><span>${p.dep} departed · ${p.arr} inbound (airborne now)</span>`;
    else { const it = flow.get(p.k); html = `<b>${esc(it?.title || p.title)}</b><span>${esc(it?.label || '')}${p.el ? ' · at ' + esc(p.el) : ''}${it?.end ? ' · until ' + dayhhmm(it.end) : ''}</span>`; }
    tip.innerHTML = html; tip.hidden = false;
    tip.style.left = Math.min(e.point.x + 14, map.getCanvas().clientWidth - 310) + 'px'; tip.style.top = e.point.y + 14 + 'px';
  });
  map.on('mouseout', () => { tip.hidden = true; });
});
const flowLayerIds = () => LAYERS.filter((l) => ['fca', 'fea', 'rstr', 'rrte', 'other'].includes(l.id)).flatMap((l) => l.layers);

function buildLayerPanel() {
  $('#layers').innerHTML = '<h5>Map layers</h5>' + LAYERS.map((l) => `<label><input type="checkbox" data-l="${l.id}" ${layerOn[l.id] === false ? '' : 'checked'}>${l.color ? `<i style="background:${l.color}"></i>` : '<i></i>'}${l.label}</label>`).join('')
    + '<h5>Flight types</h5>' + UCATS.map(([id, name]) => `<label><input type="checkbox" data-uc="${id}" ${ucOff.has(id) ? '' : 'checked'}>${name}<em data-ucn="${id}"></em></label>`).join('');
  const apply = () => { for (const l of LAYERS) for (const id of l.layers) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', layerOn[l.id] === false ? 'none' : 'visible'); };
  $('#layers').onchange = (e) => {
    const uc = e.target.dataset.uc;
    if (uc) { e.target.checked ? ucOff.delete(uc) : ucOff.add(uc); localStorage.setItem('ucOff', JSON.stringify([...ucOff])); renderAircraft(); renderAirports(); renderFlights(); return; }
    layerOn[e.target.dataset.l] = e.target.checked; localStorage.setItem('layers', JSON.stringify(layerOn)); apply();
  };
  apply();
  const fl = ['< FL100', '100–239', '240–339', 'FL340+'];
  $('#legend').innerHTML = `Aircraft altitude<div class="ramp">${C.alt.map((c, i) => `<div><i style="background:${c}"></i>${fl[i]}</div>`).join('')}</div>`;
}

// ---------- LADD: what to show, and the password for it ----------
//
// The server sends only non-LADD flights unless the session has the password. The page always
// starts with those, and drops the rest when they are chosen again.
let laddMode = 'non', laddList = null; // only | all | non
const laddShown = (f) => laddMode === 'all' || !!f.ld === (laddMode === 'only');
const LADD_TAG = '<span class="ladd" title="On the FAA LADD list">LADD</span>';
function renderLadd() {
  $$('#ladd button').forEach((b) => { b.classList.toggle('on', b.dataset.v === laddMode); b.setAttribute('aria-pressed', b.dataset.v === laddMode); });
  document.body.classList.toggle('full', laddMode !== 'non'); $('#lock').hidden = laddMode === 'non';
  $('#about-list').textContent = laddList ? `; the one in use is of ${laddList.date}` : '';
}
function setLadd(v) {
  const was = laddMode; laddMode = v;
  const sel = flights.get(selected); if (selected && !(sel && laddShown(sel))) select(null);
  renderLadd();
  if ((was === 'non') !== (v === 'non')) reconnect(); else renderAll();
}
let wanted = null;
$('#ladd').addEventListener('click', async (e) => {
  const v = e.target.closest('button')?.dataset.v; if (!v || v === laddMode) return;
  if (v === 'non' || laddMode !== 'non') return setLadd(v);
  try { if ((await (await fetch('/api/session')).json()).full) return setLadd(v); } catch {}
  wanted = v; $('#gate-err').textContent = ''; $('#gate').showModal(); $('#gate-pw').focus();
});
$('#gate form').addEventListener('submit', async (e) => {
  e.preventDefault(); const pw = $('#gate-pw'), go = $('#gate .main'); go.disabled = true;
  try {
    const r = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: pw.value }) });
    if (r.ok) { $('#gate').close(); setLadd(wanted); } else { $('#gate-err').textContent = (await r.json()).error; pw.select(); }
  } catch { $('#gate-err').textContent = 'The server cannot be reached.'; }
  go.disabled = false;
});
$('#gate').addEventListener('close', () => { $('#gate-pw').value = ''; });
$('#lock').addEventListener('click', async () => { try { await fetch('/api/logout', { method: 'POST' }); } catch {} setLadd('non'); });
$('#about-open').addEventListener('click', () => $('#about').showModal());
for (const d of $$('dialog')) d.addEventListener('click', (e) => { if (e.target === d || e.target.closest('[data-close]')) d.close(); });

// ---------- filtering ----------
// Operator categories as reported by TFMS; flights with no category yet count as Other.
const UCATS = [['COMMERCIAL', 'Commercial'], ['CARGO', 'Cargo'], ['AIR TAXI', 'Air taxi'], ['GENERAL AVIATION', 'General aviation'], ['MILITARY', 'Military'], ['OTHER', 'Other or unknown']];
const UCAT_IDS = new Set(UCATS.map((u) => u[0]));
const ucOff = new Set(JSON.parse(localStorage.getItem('ucOff') || '[]'));
const ucOf = (f) => { const u = f.uc ? f.uc.replace(/_/g, ' ') : 'OTHER'; return UCAT_IDS.has(u) ? u : 'OTHER'; };
const typeShown = (f) => laddShown(f) && (!ucOff.size || !ucOff.has(ucOf(f)));
function matches(f) {
  if (fxaFilter && !(f.fx && f.fx.includes(fxaFilter))) return false;
  if (apFilter && f.d !== apFilter && f.a !== apFilter && f.d !== 'K' + apFilter && f.a !== 'K' + apFilter) return false;
  if (!query) return true;
  for (const tok of query.split(/\s+/)) {
    if (!tok) continue;
    if (!((f.id && f.id.includes(tok)) || (f.d && f.d.includes(tok)) || (f.a && f.a.includes(tok)) || f.ty === tok)) return false;
  }
  return true;
}
const filtering = () => !!(query || fxaFilter || apFilter);

// ---------- map rendering ----------
function deadReckon(f, t) {
  const dt = t - f.t;
  if (!f.sp || f.hd == null || dt <= 0 || dt > 240) return [f.lo, f.la];
  const d = (f.sp * dt) / 3600 / 60, h = (f.hd * Math.PI) / 180; // degrees of arc
  return [f.lo + (d * Math.sin(h)) / Math.max(0.2, Math.cos((f.la * Math.PI) / 180)), f.la + d * Math.cos(h)];
}
function renderAircraft() {
  if (!mapReady) return;
  const t = nowS(), feats = [], filt = filtering(), byUc = {};
  let air = 0;
  for (const f of flights.values()) {
    if (!laddShown(f) || !isAir(f, t)) continue;
    air++; const u = ucOf(f); byUc[u] = (byUc[u] || 0) + 1;
    if (ucOff.has(u)) continue;
    const dim = filt && !matches(f);
    feats.push({ type: 'Feature', geometry: { type: 'Point', coordinates: deadReckon(f, t) }, properties: { r: f.r, id: f.id, hd: f.hd ?? 0, al: f.al ?? 0, sel: f.r === selected, dim, z: f.r === selected ? 2 : dim ? 0 : 1 } });
  }
  map.getSource('ac').setData({ type: 'FeatureCollection', features: feats });
  $('#k-air').textContent = air.toLocaleString();
  for (const el of $$('#layers [data-ucn]')) el.textContent = (byUc[el.dataset.ucn] || 0).toLocaleString();
}
function renderAirports() {
  if (!mapReady) return;
  const t = nowS(), n = {};
  for (const f of flights.values()) {
    if (!isAir(f, t) || !typeShown(f)) continue;
    if (f.d) (n[f.d] ??= [0, 0])[0]++;
    if (f.a) (n[f.a] ??= [0, 0])[1]++;
  }
  const feats = [];
  for (const code in n) { const a = airports[code]; if (a) feats.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [a[1], a[0]] }, properties: { code, name: a[2], dep: n[code][0], arr: n[code][1], n: n[code][0] + n[code][1] } }); }
  map.getSource('ap').setData({ type: 'FeatureCollection', features: feats });
}
let hotFlow = null;
function renderFlowMap() {
  if (!mapReady) return;
  const feats = [];
  for (const it of flow.values()) for (const ft of it.geo || []) feats.push({ ...ft, properties: { ...ft.properties, cat: flowCat(ft.properties), label: ft.properties.label || ft.properties.el || '', hot: it.k === hotFlow } });
  map.getSource('flow').setData({ type: 'FeatureCollection', features: feats });
}
const unwrap = (coords) => { let prev = null; return coords.map(([lo, la]) => { if (prev != null) { while (lo - prev > 180) lo -= 360; while (lo - prev < -180) lo += 360; } prev = lo; return [lo, la]; }); };
function renderSelection() {
  if (!mapReady) return;
  const feats = [], d = detail;
  if (d && d.r === selected) {
    if (d.wp?.length > 1) {
      feats.push({ type: 'Feature', properties: { kind: 'plan' }, geometry: { type: 'LineString', coordinates: unwrap(d.wp.map((w) => [w[0], w[1]])) } });
      const byT = new Map(d.wp.map((w) => [w[2], w]));
      for (const [name, el] of d.fixes || []) { const w = byT.get(el); if (w && el) feats.push({ type: 'Feature', properties: { kind: 'fix', name }, geometry: { type: 'Point', coordinates: [w[0], w[1]] } }); }
    } else if (d.depAp?.lat != null && d.arrAp?.lat != null) {
      const from = d.la != null ? [d.lo, d.la] : [d.depAp.lon, d.depAp.lat];
      feats.push({ type: 'Feature', properties: { kind: 'plan' }, geometry: { type: 'LineString', coordinates: unwrap([from, ...(d.oceanic || []).filter((p) => p[0] != null).map((p) => [p[0], p[1]]), [d.arrAp.lon, d.arrAp.lat]]) } });
    }
    if (d.trail?.length > 1) feats.push({ type: 'Feature', properties: { kind: 'trail' }, geometry: { type: 'LineString', coordinates: unwrap(d.trail.map((p) => [p[0], p[1]])) } });
    for (const a of [d.depAp, d.arrAp]) if (a?.lat != null) feats.push({ type: 'Feature', properties: { kind: 'end', name: a.code }, geometry: { type: 'Point', coordinates: [a.lon, a.lat] } });
  }
  map.getSource('sel').setData({ type: 'FeatureCollection', features: feats });
}

// ---------- flight selection + detail card ----------
async function loadDetail(fit) {
  const r = selected; if (!r) return;
  try {
    const d = await (await fetch('/api/flight/' + encodeURIComponent(r))).json();
    if (r !== selected) return;
    detail = d.error ? null : d;
  } catch { return; }
  renderDetail(); renderSelection();
  if (fit && detail) {
    const pts = [...(detail.wp || []).map((w) => [w[0], w[1]]), ...(detail.trail || []).map((p) => [p[0], p[1]])];
    for (const a of [detail.depAp, detail.arrAp]) if (a?.lat != null) pts.push([a.lon, a.lat]);
    if (pts.length) fitTo(unwrap(pts));
  }
}
function fitTo(pts, maxZoom = 8) {
  const b = pts.reduce((bb, p) => bb.extend(p), new maplibregl.LngLatBounds(pts[0], pts[0]));
  map.fitBounds(b, { padding: { top: 70, bottom: 70, left: 70, right: 420 }, maxZoom, duration: 700 });
}
function select(r, fit = false) {
  selected = r; detail = null;
  $('#detail').hidden = !r;
  if (r) { $('#detail').innerHTML = '<span class="dim">Loading…</span>'; loadDetail(fit); }
  renderSelection(); renderAircraft();
  $$('#f-table tr.sel').forEach((tr) => tr.classList.remove('sel'));
  if (r) $(`#f-table tr[data-r="${CSS.escape(r)}"]`)?.classList.add('sel');
}
setInterval(() => selected && loadDetail(false), 10000);

const STATUS_TEXT = { ACTIVE: 'In flight', COMPLETED: 'Arrived', CANCELLED: 'Cancelled', PLANNED: 'Planned', PROPOSED: 'Proposed', FILED: 'Filed', SCHEDULED: 'Scheduled' };
function renderDetail() {
  const d = detail, el = $('#detail');
  if (!d) { el.innerHTML = '<button class="x" title="Close">✕</button><span class="dim">This flight is no longer tracked.</span>'; return; }
  const t = nowS(), dep = d.etd?.t, arr = d.eta?.t;
  const prog = dep && arr && arr > dep ? Math.max(0, Math.min(1, (t - dep) / (arr - dep))) : null;
  const kind = (k) => (k ? ` <span class="dim">${esc(k.toLowerCase())}</span>` : '');
  const times = d.times ? Object.entries(d.times).filter(([, v]) => /^\d{4}-/.test(v)).map(([k, v]) => `<tr><td class="dim">${esc(k.replace(/([A-Z])/g, ' $1').toLowerCase())}</td><td>${dayhhmm(Date.parse(v) / 1000)}</td></tr>`).join('') : '';
  const fxa = (d.tmi?.fxa || []).map((x) => `<tr><td>${esc(x.name || x.id)}</td><td class="dim">entry ${dayhhmm(x.entry)}${x.exit && x.exit !== x.entry ? ' · exit ' + hhmm(x.exit) : ''}</td></tr>`).join('');
  const ctl = d.tmi?.ctl || d.ctl;
  el.innerHTML = `<button class="x" title="Close">✕</button>
    <h2>${esc(d.id)} ${d.ld ? LADD_TAG : ''}<small>${esc(STATUS_TEXT[d.st] || d.st || 'Unknown status')}${d.div && d.div !== 'NO_DIVERSION' ? ' · ' + esc(d.div) : ''}</small></h2>
    <div class="od"><div><b>${esc(d.d || '?')}</b><span>${esc(d.depAp?.name || '')}</span><span>${dayhhmm(dep)}${kind(d.etd?.k)}</span></div><div class="arrow">→</div>
      <div><b>${esc(d.a || '?')}</b><span>${esc(d.arrAp?.name || '')}</span><span>${dayhhmm(arr)}${kind(d.eta?.k)}</span></div></div>
    ${prog != null ? `<div class="prog" title="${Math.round(prog * 100)}% of the planned flight time has elapsed"><div style="width:${prog * 100}%"></div></div>` : ''}
    <div class="facts">
      <div><b>${d.al != null ? 'FL' + String(d.al).padStart(3, '0') : '–'}</b><span>altitude</span></div>
      <div><b>${d.sp ?? '–'}</b><span>ground kt</span></div>
      <div><b>${d.hd != null ? String(d.hd).padStart(3, '0') + '°' : '–'}</b><span>track</span></div>
      <div><b>${esc(d.ty || '–')}</b><span>${esc((d.cat || 'aircraft').toLowerCase())}</span></div>
    </div>
    <div class="dim">${d.t ? `Last position ${ago(d.t)} via ${esc(d.src || '')}` : 'No position reports yet'}${d.uc ? ' · ' + esc(d.uc.replace(/_/g, ' ').toLowerCase()) : ''}${d.gufi ? ' · GUFI ' + esc(d.gufi) : ''}</div>
    ${d.route ? `<h4>Filed route</h4><div class="mono">${esc(d.route)}</div>` : ''}
    ${d.ralt || d.tas ? `<div class="dim">Requested ${d.ralt ? 'FL' + String(d.ralt).padStart(3, '0') : ''}${d.tas ? ' · ' + d.tas + ' kt TAS' : ''}</div>` : ''}
    ${d.dfix || d.afix ? `<h4>Fixes</h4><div>${d.dfix ? `Departure fix ${esc(d.dfix[0])} ${hhmm(d.dfix[1])}` : ''}${d.dfix && d.afix ? ' · ' : ''}${d.afix ? `Arrival fix ${esc(d.afix[0])} ${hhmm(d.afix[1])}` : ''}</div>` : ''}
    ${d.centers?.length ? `<h4>Centers along route</h4><div>${d.centers.map(esc).join(' → ')}</div>` : ''}
    ${fxa ? `<h4>Flow areas this flight crosses</h4><table>${fxa}</table>` : ''}
    ${ctl ? `<h4>Traffic management control</h4>${tree(ctl)}` : ''}
    ${times ? `<h4>Airline and gate times</h4><table>${times}</table>` : ''}
    ${d.log?.length ? `<h4>Message history</h4><table>${d.log.slice(-12).reverse().map((l) => `<tr><td class="dim">${hhmm(l[0])}</td><td>${esc(l[1])}</td><td class="dim">${esc(l[2] || '')}</td></tr>`).join('')}</table>` : ''}`;
}
$('#detail').addEventListener('click', (e) => { if (e.target.closest('.x')) select(null); });

function tree(o) {
  if (o == null || typeof o !== 'object') return esc(o);
  o = Array.isArray(o) ? o : Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
  if (Array.isArray(o)) return o.every((x) => typeof x !== 'object') ? o.map(esc).join(o.some((x) => String(x).length > 30) ? '<br>' : ', ') : o.map(tree).join('<hr>');
  const nested = (v) => v != null && typeof v === 'object' && !(Array.isArray(v) && v.every((x) => typeof x !== 'object'));
  const label = (k) => esc(k.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase());
  return `<dl class="tree">${Object.entries(o).map(([k, v]) => (nested(v) ? `<dt class="grp">${label(k)}</dt><dd class="grp">${tree(v)}</dd>` : `<dt>${label(k)}</dt><dd>${tree(v)}</dd>`)).join('')}</dl>`;
}

// ---------- flights tab ----------
function renderFlights() {
  if (tab !== 'flights') return;
  const t = nowS(), rows = [];
  for (const f of flights.values()) {
    const air = isAir(f, t);
    if (scope === 'air' ? !air : scope === 'sched' ? air || f.st === 'COMPLETED' || f.st === 'CANCELLED' || f.la != null : false) continue;
    if (typeShown(f) && matches(f)) rows.push(f);
  }
  const k = sort.key, dir = sort.desc ? -1 : 1;
  rows.sort((a, b) => { const x = a[k], y = b[k]; return x == null ? 1 : y == null ? -1 : x < y ? -dir : x > y ? dir : 0; });
  const shown = rows.slice(0, 250);
  $('#f-count').textContent = rows.length > shown.length ? `Showing first ${shown.length} of ${rows.length.toLocaleString()} flights. Filter to narrow.` : `${rows.length.toLocaleString()} flights`;
  $('#f-table tbody').innerHTML = shown.map((f) => `<tr data-r="${esc(f.r)}"${f.r === selected ? ' class="sel"' : ''}><td>${esc(f.id)}${f.ld ? ' ' + LADD_TAG : ''}</td><td>${esc(f.d || '')}</td><td>${esc(f.a || '')}</td><td class="dim">${esc(f.ty || '')}</td><td class="n">${isAir(f, t) && f.al != null ? String(f.al).padStart(3, '0') : ''}</td><td class="n">${isAir(f, t) ? f.sp ?? '' : ''}</td><td class="n">${hhmm(f.eta)}</td></tr>`).join('');
  $$('#f-table th').forEach((th) => { th.classList.toggle('sorted', th.dataset.s === k); th.classList.toggle('desc', th.dataset.s === k && sort.desc); });
}
$('#f-table tbody').addEventListener('click', (e) => { const tr = e.target.closest('tr'); if (tr) select(tr.dataset.r, true); });
$('#f-table thead').addEventListener('click', (e) => { const th = e.target.closest('th'); if (!th) return; sort = { key: th.dataset.s, desc: sort.key === th.dataset.s ? !sort.desc : false }; renderFlights(); });
$('#q').addEventListener('input', (e) => { query = e.target.value.trim().toUpperCase(); renderFlights(); renderAircraft(); });
function syncScope() { $$('#scope button').forEach((b) => b.classList.toggle('on', b.dataset.v === scope)); }
$('#scope').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; scope = b.dataset.v; syncScope(); renderFlights(); });
function renderChips() {
  const chips = [];
  if (fxaFilter) chips.push(`<span class="chip">Crossing ${esc(flow.get('FXA:' + fxaFilter)?.title || fxaFilter)}<button data-c="fxa" title="Remove filter">✕</button></span>`);
  if (apFilter) chips.push(`<span class="chip">To or from ${esc(apFilter)}<button data-c="ap" title="Remove filter">✕</button></span>`);
  $('#chips').innerHTML = chips.join(' ');
}
$('#chips').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; if (b.dataset.c === 'fxa') fxaFilter = null; else apFilter = null; renderChips(); renderFlights(); renderAircraft(); });

// ---------- flow tab ----------
const GROUP_ORDER = ['Ground Stop', 'Ground Delay Program', 'Airspace Flow Program', 'CTOP', 'Reroute', 'FEA/FCA', 'Restriction', 'Airport Config', 'Advisory'];
const groupColor = (it) => ({ fca: C.s2, fea: C.s3, rstr: C.s4, rrte: C.rr, other: C.s5 }[flowCat({ type: it.type, fxaType: it.body?.feaFcaType })]);
function renderFlow() {
  $('#k-flow').textContent = flow.size.toLocaleString();
  if (tab !== 'flow') return;
  const groups = {};
  for (const it of flow.values()) (groups[it.label] ??= []).push(it);
  const names = Object.keys(groups).sort((a, b) => (GROUP_ORDER.indexOf(a) + 1 || 99) - (GROUP_ORDER.indexOf(b) + 1 || 99) || a.localeCompare(b));
  const t = nowS();
  const list = $('#flow-list'), top = list.scrollTop;
  list.innerHTML = names.length ? names.map((g) => {
    const items = groups[g].sort((a, b) => (b.start || b.ts) - (a.start || a.ts));
    return `<div class="group${closedGroups.has(g) ? ' closed' : ''}" data-g="${esc(g)}"><h3><i class="sw" style="background:${g === 'FEA/FCA' ? `linear-gradient(90deg, ${C.s2} 50%, ${C.s3} 50%)` : groupColor(items[0])}"></i>${esc(g)}<em>${items.length}</em></h3><div class="items">${items.map((it) => {
      const win = it.start || it.end ? `${dayhhmm(it.start)} – ${dayhhmm(it.end)}${it.start > t ? ' · not started' : ''}` : `sent ${dayhhmm(it.ts)}`;
      const open = openFlow.has(it.k);
      return `<div class="item${open ? ' open' : ''}" data-k="${esc(it.k)}"><div class="t">${esc(it.title)}</div><div class="m">${esc(it.sub || '')}</div><div class="m">${win} · from ${esc(it.fac || '?')}</div>${it.geo?.length ? '' : '<div class="geo">Not on map: no location in message</div>'}${open ? flowBody(it) : ''}</div>`;
    }).join('')}</div></div>`;
  }).join('') : '<div class="count">No flow items received yet. They are re-broadcast periodically.</div>';
  list.scrollTop = top;
}
function flowBody(it) {
  const acts = [];
  if (it.geo?.length) acts.push(`<button class="btn" data-act="zoom">Show on map</button>`);
  if (it.type === 'FXA') { const id = it.k.slice(4); let n = 0; for (const f of flights.values()) if (laddShown(f) && f.fx?.includes(id)) n++; acts.push(`<button class="btn" data-act="fxa">Show ${n} flights crossing it</button>`); }
  const advisory = it.body?.advisoryText;
  return `<div class="body">${acts.length ? `<div class="acts">${acts.join('')}</div>` : ''}${advisory ? `<pre>${esc(advisory)}</pre>` : ''}${advisory && it.type === 'GADV' ? '' : tree({ ...it.body, advisoryText: undefined })}</div>`;
}
function zoomFlow(it) {
  const pts = (it.geo || []).flatMap((ft) => (ft.geometry.type === 'Point' ? [ft.geometry.coordinates] : ft.geometry.type === 'LineString' ? ft.geometry.coordinates : ft.geometry.coordinates[0]));
  if (pts.length) fitTo(pts, 7);
  hotFlow = it.k; renderFlowMap();
}
function showFlowItem(k) {
  const it = flow.get(k); if (!it) return;
  setTab('flow'); closedGroups.delete(it.label); openFlow.add(k); hotFlow = k; renderFlow(); renderFlowMap();
  $(`.item[data-k="${CSS.escape(k)}"]`)?.scrollIntoView({ block: 'nearest' });
}
$('#flow-list').addEventListener('click', (e) => {
  const h = e.target.closest('h3');
  if (h) { const g = h.parentElement.dataset.g; closedGroups.has(g) ? closedGroups.delete(g) : closedGroups.add(g); return renderFlow(); }
  const item = e.target.closest('.item'); if (!item) return;
  const it = flow.get(item.dataset.k); if (!it) return;
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'zoom') return zoomFlow(it);
  if (act === 'fxa') { fxaFilter = it.k.slice(4); scope = 'all'; syncScope(); renderChips(); setTab('flights'); renderAircraft(); return; }
  if (e.target.closest('.body')) return;
  openFlow.has(it.k) ? openFlow.delete(it.k) : openFlow.add(it.k);
  hotFlow = openFlow.has(it.k) ? it.k : null; renderFlow(); renderFlowMap();
});

// ---------- feed tab ----------
const FEED_COLOR = { flight: C.s1, flow: C.s2, status: C.s3 };
function renderFeed() {
  if (tab !== 'feed') return;
  const rows = feed.filter((e) => (feedScope === 'all' || e.c === feedScope) && (e.c !== 'flight' || laddShown(e))).slice(-200).reverse();
  $('#feed-list').innerHTML = rows.map((e) => `<div class="feed"${e.r ? ` data-r="${esc(e.r)}"` : ''}${e.k ? ` data-k="${esc(e.k)}"` : ''}><time>${new Date(e.t * 1000).toISOString().slice(11, 19)}</time><span class="ty" title="${esc(e.c)} message"><i style="background:${FEED_COLOR[e.c]}"></i>${esc(e.y)}</span><span class="s">${esc(e.s)}</span><span class="f">${esc(e.f || '')}</span></div>`).join('')
    || '<div class="count">Waiting for messages…</div>';
}
$('#feed-list').addEventListener('click', (e) => { const row = e.target.closest('.feed'); if (!row) return; if (row.dataset.r) select(row.dataset.r, true); else if (row.dataset.k) showFlowItem(row.dataset.k); });
$('#feed-scope').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; feedScope = b.dataset.v; $$('#feed-scope button').forEach((x) => x.classList.toggle('on', x === b)); renderFeed(); });

// ---------- system tab ----------
const SERIES = [['track', 'Position reports', C.s1], ['flight', 'Other flight messages', C.s2], ['flow', 'Flow messages', C.s3]];
let chartBuckets = [];
function renderSystem() {
  if (tab !== 'system') return;
  const B = 10; // seconds per bucket
  const buckets = new Map();
  for (const h of hist) { const k = Math.floor(h.t / 1000 / B) * B; const b = buckets.get(k) || { t: k, track: 0, flight: 0, flow: 0, n: 0 }; b.track += h.track; b.flight += h.flight; b.flow += h.flow; b.n++; buckets.set(k, b); }
  chartBuckets = [...buckets.values()].slice(0, -1).map((b) => ({ t: b.t, track: b.track / b.n, flight: b.flight / b.n, flow: b.flow / b.n }));
  const W = 400, H = 150, L = 30, R = 6, T = 8, Bm = 18;
  const max = Math.max(5, ...chartBuckets.flatMap((b) => [b.track, b.flight, b.flow]));
  const step = max > 80 ? 40 : max > 40 ? 20 : max > 16 ? 10 : max > 8 ? 5 : 2;
  const t0 = chartBuckets[0]?.t ?? 0, t1 = chartBuckets.at(-1)?.t ?? 1;
  const x = (t) => L + ((t - t0) / Math.max(1, t1 - t0)) * (W - L - R), y = (v) => H - Bm - (v / max) * (H - T - Bm);
  let grid = '';
  for (let v = 0; v <= max; v += step) grid += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="#303132" stroke-width="1"/><text x="${L - 5}" y="${y(v) + 3.5}" text-anchor="end" fill="#9c9c9c" font-size="10">${v}</text>`;
  const lines = SERIES.map(([k, , c]) => `<path d="${chartBuckets.map((b, i) => `${i ? 'L' : 'M'}${x(b.t).toFixed(1)} ${y(b[k]).toFixed(1)}`).join('')}" fill="none" stroke="${c}" stroke-width="2" stroke-linejoin="round"/>`).join('');
  const xl = chartBuckets.length ? `<text x="${L}" y="${H - 4}" fill="#9c9c9c" font-size="10">${hhmm(t0)}</text><text x="${W - R}" y="${H - 4}" text-anchor="end" fill="#9c9c9c" font-size="10">${hhmm(t1)}</text>` : '';
  const types = Object.entries(totals.byType || {}).sort((a, b) => b[1] - a[1]);
  const tmax = types[0]?.[1] || 1;
  const rows = tfms?.rows || [];
  const off = rows.filter((r) => r.state !== 'ENABLED');
  const groups = {};
  for (const r of rows) { const g = (groups[`${r.svc} ${r.fn === '---' ? '' : r.fn} ${r.dir.toLowerCase()}`.replace(/\s+/g, ' ')] ??= { n: 0, off: 0, msgs: 0, last: 0, facs: [] }); g.n++; if (r.state !== 'ENABLED') { g.off++; g.facs.push(r.fac); } if (r.fac === '---' || g.n === 1) g.msgs = Math.max(g.msgs, r.n); g.last = Math.max(g.last, r.t); }
  const el = $('#system'), top = el.parentElement.scrollTop;
  el.innerHTML = `<h3>Messages per second <small>last 15 minutes, 10 s average</small></h3>
    <div class="legend">${SERIES.map(([, n, c]) => `<span><i style="background:${c}"></i>${n}</span>`).join('')}</div>
    <div class="chart"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${grid}${lines}${xl}<line id="xh" y1="${T}" y2="${H - Bm}" stroke="#9c9c9c" stroke-width="1" visibility="hidden"/></svg><div class="tt" hidden></div></div>
    <h3>Feed</h3>
    <div>${conn.state === 'connected' ? 'Receiving' : 'No new data'} since ${dayhhmm((conn.since || 0) / 1000)} · ${(totals.messages || 0).toLocaleString()} messages, ${((totals.bytes || 0) / 1e6).toFixed(1)} MB since ${dayhhmm((totals.since || 0) / 1000)}</div>
    <h3>Messages by type <small>since server start</small></h3>
    <div class="bars">${types.map(([k, v]) => `<span>${esc(k)}</span><div><div class="bar" style="width:${(v / tmax) * 100}%"></div></div><span class="n">${v.toLocaleString()}</span>`).join('')}</div>
    <h3>TFMS service status <small>${tfms?.t ? 'reported ' + ago(tfms.t) : 'waiting for first status message (sent about once a minute)'}</small></h3>
    ${rows.length ? `<div class="dim" style="margin-bottom:6px">${rows.length - off.length} of ${rows.length} interfaces enabled${off.length ? '' : '.'}</div>
    <table><thead><tr><th>Interface</th><th>State</th><th class="n">Feeds</th><th class="n">Messages</th></tr></thead><tbody>${Object.entries(groups).map(([k, g]) => `<tr style="cursor:default"><td>${esc(k)}</td><td><span class="st${g.off ? ' off' : ''}" title="${esc(g.facs.join(', '))}">${g.off ? (g.off === g.n ? 'Disabled' : `${g.off} disabled`) : 'Enabled'}</span></td><td class="n">${g.n}</td><td class="n" title="Last message ${g.last ? hhmm(g.last) : 'never'}">${g.msgs.toLocaleString()}</td></tr>`).join('')}</tbody></table>
    ${off.length ? `<h3>Disabled interfaces</h3><div class="dim">${off.map((r) => esc(`${r.svc} ${r.fn} ${r.fac !== '---' ? r.fac : ''} (${r.dir.toLowerCase()})`)).join(' · ')}</div>` : ''}` : ''}`;
  el.parentElement.scrollTop = top;
  const svg = $('svg', el), tt = $('.tt', el), xh = $('#xh', el);
  svg.onmousemove = (e) => {
    if (!chartBuckets.length) return;
    const r = svg.getBoundingClientRect(), px = ((e.clientX - r.left) / r.width) * W;
    const b = chartBuckets.reduce((best, c) => (Math.abs(x(c.t) - px) < Math.abs(x(best.t) - px) ? c : best));
    xh.setAttribute('x1', x(b.t)); xh.setAttribute('x2', x(b.t)); xh.setAttribute('visibility', 'visible');
    tt.hidden = false; tt.innerHTML = `<b>${hhmm(b.t)}</b><br>${SERIES.map(([k, n, c]) => `<i style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${c};margin-right:5px"></i>${n}: ${b[k].toFixed(1)}/s`).join('<br>')}`;
    tt.style.left = (x(b.t) / W) * r.width > r.width / 2 ? '36px' : 'auto'; tt.style.right = (x(b.t) / W) * r.width > r.width / 2 ? 'auto' : '8px';
  };
  svg.onmouseleave = () => { tt.hidden = true; xh.setAttribute('visibility', 'hidden'); };
}
async function pollStatus() {
  try { const d = await (await fetch('/api/status')).json(); tfms = d.tfms; totals = d.totals; if ($('.chart .tt') && !$('.chart .tt').hidden) return; renderSystem(); } catch {}
}
setInterval(() => tab === 'system' && pollStatus(), 5000);

// ---------- tabs / header ----------
function setTab(t) {
  tab = t;
  $$('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
  $$('.tab').forEach((s) => s.classList.toggle('on', s.id === 'tab-' + t));
  ({ flights: renderFlights, flow: renderFlow, feed: renderFeed, system: () => { renderSystem(); pollStatus(); } })[t]();
}
$('#tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setTab(b.dataset.tab); });
function renderHeader() {
  const pill = $('#conn'), ok = wsOpen && conn.state === 'connected';
  pill.className = 'pill ' + (ok ? 'ok' : !wsOpen || conn.state === 'error' || conn.state === 'disconnected' ? 'bad' : '');
  $('b', pill).textContent = !wsOpen ? 'Connecting to the map' : ok ? 'Live' : 'No new data from the feed';
  let n = 0; for (const f of flights.values()) if (laddShown(f)) n++;
  $('#k-all').textContent = n.toLocaleString();
  const last = hist.slice(-10);
  $('#k-rate').textContent = last.length ? (last.reduce((s, h) => s + h.track + h.flight + h.flow + h.status, 0) / last.length).toFixed(0) : '–';
  const lag = [...hist].reverse().find((h) => h.lag != null)?.lag;
  $('#k-lag').textContent = lag == null ? '–' : lag < 60e3 ? (lag / 1000).toFixed(1) + ' s' : Math.round(lag / 60e3) + ' min';
}
setInterval(() => { $('#clock').textContent = new Date(Date.now() + skew).toISOString().slice(11, 19) + ' UTC'; }, 1000);

// ---------- websocket ----------
let wsOpen = false;
function applyFlights(list) { for (const f of list) { flights.set(f.r, f); if (f.r === selected && detail && f.la != null && f.t !== detail.t) { Object.assign(detail, { la: f.la, lo: f.lo, al: f.al, sp: f.sp, hd: f.hd, t: f.t }); (detail.trail ??= []).push([f.lo, f.la, f.al, f.t]); renderSelection(); } } }
function renderAll() { renderFlowMap(); renderAircraft(); renderAirports(); renderFlights(); renderFlow(); renderFeed(); renderHeader(); }
const unpack = async (b) => new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).json();
let socket = null, retry = 0, timer = 0;
function connect() {
  clearTimeout(timer);
  const ws = socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws${laddMode === 'non' ? '' : '?view=full'}`);
  ws.binaryType = 'arraybuffer';
  let queue = Promise.resolve(); // messages are unpacked one after the other, in order
  ws.onclose = () => { if (ws !== socket) return; wsOpen = false; renderHeader(); timer = setTimeout(connect, Math.min(30e3, 1500 * 2 ** retry++) * (0.7 + Math.random() * 0.6)); };
  ws.onmessage = (ev) => { queue = queue.then(async () => { const m = await unpack(ev.data); if (ws === socket) receive(m); }).catch((e) => { console.error(e); ws.close(); }); };
}
/** Drop everything received and start again, with or without LADD flights. */
function reconnect() { const old = socket; socket = null; old?.close(); wsOpen = false; flights.clear(); flow.clear(); feed = []; renderAll(); connect(); }
function receive(m) {
  if (m.t === 'hello') {
    wsOpen = true; retry = 0;
    if (m.view === 'public' && laddMode !== 'non') { laddMode = 'non'; select(null); } // the session has ended
    skew = m.now - Date.now(); conn = m.conn; flights.clear(); flow.clear(); feed = m.feed; hist = m.hist; totals = m.totals; laddList = m.ladd;
    $('#held').hidden = !m.held;
    Object.assign(airports, m.ap); applyFlights(m.f); for (const it of m.fl) flow.set(it.k, it);
    renderLadd(); renderAll();
    return;
  }
  conn = m.s.conn; hist.push(m.s); if (hist.length > 900) hist.shift();
  Object.assign(airports, m.ap); applyFlights(m.f);
  for (const r of m.rm) { flights.delete(r); if (r === selected && laddMode === 'non') select(null); }
  for (const it of m.fl) flow.set(it.k, it);
  for (const k of m.flrm) flow.delete(k);
  if (m.fl.length || m.flrm.length) { renderFlowMap(); if (!openFlow.size || tab !== 'flow') renderFlow(); else $('#k-flow').textContent = flow.size.toLocaleString(); }
  if (m.feed.length) { feed.push(...m.feed); if (feed.length > 400) feed = feed.slice(-400); if (!$('#feed-list:hover')) renderFeed(); }
  renderHeader();
}
connect();
setInterval(renderAircraft, 2000);
setInterval(() => { renderAirports(); if (!$('#f-table:hover')) renderFlights(); }, 5000);
