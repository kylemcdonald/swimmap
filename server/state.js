// In-memory model of the TFMS feed: flights, flow (traffic management) items, TFMS status, and
// message statistics.
//
// There are two views of it. "full" has everything. "pub" leaves out what names an aircraft on the
// LADD list: a flight with `ld` set, and flow items as far as `pubFlow` says. Everything that goes
// to a browser is made by hello(), drain() and flightDetail(), which take care of this.
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { XMLParser } from 'fast-xml-parser';
import * as ladd from './ladd.js';

const REF = process.env.REF_FILE || 'data/ref/ref.json';
const SNAPSHOT = process.env.SNAPSHOT || 'data/state.ndjson';
const TRAIL_MAX = 400;
const now = () => Date.now();
const sec = (iso) => (iso ? Math.floor(Date.parse(iso) / 1000) || 0 : 0);
const arr = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const text = (x) => (x == null ? undefined : typeof x === 'object' ? x['#text'] : String(x));

const parser = new XMLParser({
  ignoreAttributes: false, attributeNamePrefix: '', removeNSPrefix: true,
  parseTagValue: false, parseAttributeValue: false, trimValues: true,
});

// ---------- reference data ----------
let ref = { airports: {}, fixes: {}, navaids: {}, boundaries: [] };
try { ref = JSON.parse(fs.readFileSync(REF, 'utf8')); }
catch { console.warn('[ref] ' + REF + ' is missing: run `npm run build-ref`. Airports and fixes will not be geocoded.'); }
const centers = Object.fromEntries(ref.boundaries.map((b) => [b.id, b]));

export function airport(code) {
  if (!code) return null;
  return ref.airports[code] || (code.length === 3 ? ref.airports['K' + code] : null) || (code.length === 4 && code[0] === 'K' ? ref.airports[code.slice(1)] : null) || null;
}
// Returns {lat, lon, kind} for an airport / fix / navaid / center identifier.
export function geocode(tok) {
  if (!tok) return null;
  let v;
  if (tok.length === 5 && (v = ref.fixes[tok])) return { lat: v[0], lon: v[1], kind: 'fix' };
  if (tok.length <= 3 && (v = ref.navaids[tok])) return { lat: v[0], lon: v[1], kind: 'navaid' };
  if ((v = airport(tok))) return { lat: v[0], lon: v[1], kind: 'airport' };
  if ((v = ref.fixes[tok])) return { lat: v[0], lon: v[1], kind: 'fix' };
  if ((v = centers[tok] || centers[tok.replace(/^K(Z..)$/, '$1')])) return { lat: v.label[1], lon: v.label[0], kind: 'center' };
  return null;
}
export const boundariesGeoJSON = () => {
  const labelled = new Set();
  return {
    type: 'FeatureCollection',
    features: ref.boundaries.flatMap((b) => {
      const line = { type: 'Feature', properties: { id: b.id, name: b.name }, geometry: { type: 'LineString', coordinates: b.ring } };
      if (labelled.has(b.id)) return [line];
      labelled.add(b.id);
      return [line, { type: 'Feature', properties: { id: b.id, name: b.name, label: 1 }, geometry: { type: 'Point', coordinates: b.label } }];
    }),
  };
};

// ---------- state ----------
export const flights = new Map(); // flightRef -> flight
export const flow = new Map(); // key -> flow item
export let tfmsStatus = { t: 0, rows: [] };
let rx = Date.now(); // when the message being handled was received
const dirty = new Set();
let removed = [];
let pubRemoved = []; // flights that the public view had and must drop
const pubFlow = new Map(); // key -> the flow item for the public, or null when it is withheld
const flowDirty = new Set();
let flowRemoved = [];
let feedOut = [];
export const feed = []; // ring buffer of recent messages
const tick = { track: 0, flight: 0, flow: 0, status: 0, bytes: 0, lag: null };
export const totals = { messages: 0, bytes: 0, byType: {}, since: now() };
export const history = []; // per-second stats, last 15 min

/** Withhold a flight from the public, for as long as it is tracked. */
function hide(f) { if (!f.ld) { f.ld = 1; pubRemoved.push(f.r); dirty.add(f.r); } }

function dfind(o, key) {
  if (o == null || typeof o !== 'object') return undefined;
  if (Array.isArray(o)) { for (const x of o) { const r = dfind(x, key); if (r !== undefined) return r; } return undefined; }
  if (key in o) return o[key];
  for (const k in o) { const r = dfind(o[k], key); if (r !== undefined) return r; }
  return undefined;
}

function dms(p, kind) {
  const d = p?.[kind]?.[kind + 'DMS'];
  if (!d) { const dec = p?.[kind]?.[kind + 'Decimal'] ?? p?.[kind + 'Decimal']; return dec != null ? +text(dec) : null; }
  const v = (+d.degrees || 0) + (+d.minutes || 0) / 60 + (+d.seconds || 0) / 3600;
  return d.direction === 'SOUTH' || d.direction === 'WEST' ? -v : v;
}
const altOf = (o) => { const m = o && JSON.stringify(o).match(/\d{2,3}/); return m ? +m[0] : null; };
function bearing(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180, y = Math.sin((lon2 - lon1) * r) * Math.cos(lat2 * r);
  const x = Math.cos(lat1 * r) * Math.sin(lat2 * r) - Math.sin(lat1 * r) * Math.cos(lat2 * r) * Math.cos((lon2 - lon1) * r);
  return (Math.atan2(y, x) / r + 360) % 360;
}
const timeOf = (e, typeKey) => (e?.timeValue ? { t: sec(e.timeValue), k: e[typeKey] } : undefined);

function pushFeed(e) {
  feed.push(e); if (feed.length > 400) feed.shift();
  if (feedOut.length < 60) feedOut.push(e);
}

// ---------- flight data ----------
const BODY_SKIP = new Set(['acid', 'airline', 'arrArpt', 'depArpt', 'cdmPart', 'fdTrigger', 'flightRef', 'major', 'msgType', 'sensitivity', 'sourceFacility', 'sourceTimeStamp']);

function getFlight(refId, acid, dep, arrA) {
  let f = flights.get(refId);
  if (!f) {
    f = { r: refId, id: acid, d: dep, a: arrA, trail: [], log: [], created: rx };
    flights.set(refId, f);
  }
  if (acid) { f.id = acid; if (!(f.ids ??= []).includes(acid)) f.ids.push(acid); if (ladd.listed(acid)) hide(f); }
  if (dep) f.d = dep;
  if (arrA) f.a = arrA;
  return f;
}

function setPosition(f, lat, lon, t, alt, spd, next) {
  if (lat == null || lon == null || !t || t < (f.t || 0)) return;
  const last = f.trail[f.trail.length - 1];
  if (f.la != null && (Math.abs(lat - f.la) > 0.005 || Math.abs(lon - f.lo) > 0.005)) f.hd = Math.round(bearing(f.la, f.lo, lat, lon));
  else if (f.hd == null && next) f.hd = Math.round(bearing(lat, lon, next[0], next[1]));
  f.la = +lat.toFixed(4); f.lo = +lon.toFixed(4); f.t = t;
  if (alt != null) f.al = alt;
  if (spd != null) f.sp = spd;
  if (!last || last[3] !== t) { f.trail.push([f.lo, f.la, f.al ?? null, t]); if (f.trail.length > TRAIL_MAX) f.trail.shift(); }
}

function handleFlightMessage(m) {
  const refId = m.flightRef;
  if (!refId) return;
  const type = m.msgType;
  let kind, body;
  for (const k in m) if (!BODY_SKIP.has(k) && typeof m[k] === 'object') { kind = k; body = m[k]; break; }
  const f = getFlight(refId, m.acid, m.depArpt, m.arrArpt);
  const ts = sec(m.sourceTimeStamp);
  if (!f.ld && ladd.mentions(m)) hide(f);
  f.upd = rx;
  f.src = m.sourceFacility;
  if (m.airline) f.airline = m.airline;
  totals.byType[type] = (totals.byType[type] || 0) + 1;

  if (body) {
    const q = body.qualifiedAircraftId;
    if (q) {
      if (q.aircraftCategory) f.cat = q.aircraftCategory;
      if (q.userCategory) f.uc = q.userCategory;
      if (q.gufi) f.gufi = text(q.gufi);
      if (q.igtd) f.igtd = sec(text(q.igtd));
      if (q.computerId?.idNumber) f.cid = `${text(q.computerId.facilityIdentifier) || ''}/${text(q.computerId.idNumber)}`;
    }
    const status = dfind(body, 'flightStatus'); if (status) f.st = text(status);
    const ty = text(dfind(body, 'aircraftModel')) || text(dfind(body, 'flightAircraftSpecs')) || text(dfind(body, 'newFlightAircraftSpecs')) || text(dfind(body, 'aircraftSpecification'));
    if (ty) f.ty = ty;
    const eta = timeOf(dfind(body, 'eta'), 'etaType'); if (eta) f.eta = eta;
    const etd = timeOf(dfind(body, 'etd'), 'etdType'); if (etd) f.etd = etd;
    const ftd = dfind(body, 'flightTimeData'); if (ftd) f.times = { ...f.times, ...ftd };
    const route = dfind(body, 'newRouteOfFlight') || dfind(body, 'routeOfFlight'); if (route) { const rs = typeof route === 'string' ? route : route.legacyFormat || route['#text']; if (rs) f.route = rs; }
    const afix = dfind(body, 'arrivalFixAndTime'); if (afix?.fixName) f.afix = [afix.fixName, sec(afix.arrTime)];
    const dfix = dfind(body, 'departureFixAndTime'); if (dfix?.fixName) f.dfix = [dfix.fixName, sec(dfix.arrTime)];
    const div = dfind(body, 'diversionIndicator'); if (div) f.div = text(div);
    const trav = dfind(body, 'flightTraversalData2');
    if (trav) {
      const wp = arr(trav.waypoint).map((w) => [+w.longitudeDecimal, +w.latitudeDecimal, +(w.elapsedTime || 0)]).filter((w) => isFinite(w[0]) && isFinite(w[1]));
      if (wp.length > 1) { f.wp = wp; f.fixes = arr(trav.fix).map((x) => [text(x), +(x.elapsedTime || 0)]); }
      if (trav.center) f.centers = arr(trav.center).map((x) => text(x));
    }
    for (const k of ['ctd', 'cta', 'edct', 'controlElement', 'delay']) { // traffic-management control data, when present
      const v = dfind(body, k); if (v !== undefined) (f.ctl ??= {})[k] = v;
    }

    if (kind === 'trackInformation') {
      tick.track++;
      const n = body.ncsmTrackData?.nextEvent;
      setPosition(f, dms(body.position, 'latitude'), dms(body.position, 'longitude'), sec(text(body.timeAtPosition)) || ts,
        altOf(body.reportedAltitude), body.speed != null ? +text(body.speed) || null : null,
        n ? [+n.latitudeDecimal, +n.longitudeDecimal] : null);
      if (!f.st || f.st === 'PLANNED' || f.st === 'PROPOSED' || f.st === 'SCHEDULED' || f.st === 'FILED') f.st = 'ACTIVE';
    } else {
      tick.flight++;
      if (kind === 'oceanicReport') {
        const p = body.reportedPositionData;
        if (p) setPosition(f, dms(p.position, 'latitude'), dms(p.position, 'longitude'), sec(text(p.time)) || ts, altOf(p.altitude), body.speed != null ? +text(body.speed) || null : null, null);
        f.oceanic = arr(body.plannedPositionData).map((p2) => [dms(p2.position, 'longitude'), dms(p2.position, 'latitude'), sec(text(p2.time))]);
      } else if (kind === 'departureInformation') { f.st = 'ACTIVE'; f.dep = sec(text(body.timeOfDeparture)); }
      else if (kind === 'arrivalInformation') { f.st = 'COMPLETED'; f.arr = sec(text(body.timeOfArrival)); }
      else if (kind === 'flightPlanCancellation') f.st = 'CANCELLED';
      else if (kind === 'flightPlanInformation' && !f.st) f.st = 'FILED';
      else if (kind === 'boundaryCrossingUpdate') { const b = body.boundaryPosition; if (b) f.bnd = [JSON.stringify(b).match(/"#text":"(\w+)"/)?.[1] || '', sec(b.boundaryCrossingTime)]; }
      const alt = dfind(body, 'requestedAltitude') || dfind(body, 'newAltitude'); if (alt) f.ralt = altOf(alt);
      const tas = dfind(body, 'filedTrueAirSpeed'); if (tas) f.tas = +text(tas);
      if (kind !== 'ncsmFlightSectors') { // airspace assignment updates are too frequent to be worth listing
        f.log.push([ts, type, m.sourceFacility, m.fdTrigger]); if (f.log.length > 40) f.log.shift();
        pushFeed({ t: ts, c: 'flight', y: type, s: `${f.id} ${f.d || '?'}→${f.a || '?'}`, f: m.sourceFacility, r: refId, ld: f.ld });
      }
    }
  }
  dirty.add(refId);
}
// compact record sent to browsers
export function compact(f) {
  return {
    r: f.r, id: f.id, d: f.d, a: f.a, la: f.la, lo: f.lo, al: f.al, sp: f.sp, hd: f.hd, t: f.t, st: f.st,
    ty: f.ty, cat: f.cat, uc: f.uc, etd: f.etd?.t, etdk: f.etd?.k, eta: f.eta?.t, etak: f.eta?.k,
    fx: f.tmi?.fx, ctl: f.tmi?.ctl ? 1 : undefined, ld: f.ld,
  };
}
export function flightDetail(refId, full) {
  const f = flights.get(refId);
  if (!f || (!full && (f.ld || !ladd.usable()))) return null;
  const ap = (c) => { const a = airport(c); return a ? { code: c, lat: a[0], lon: a[1], name: a[2], city: a[3] } : { code: c }; };
  return { ...f, ids: undefined, depAp: ap(f.d), arrAp: ap(f.a) };
}

// ---------- flow information ----------
const KIND_LABEL = {
  restrictionMessage: 'Restriction', feaFca: 'FEA/FCA', generalAdvisory: 'Advisory', groundDelayProgram: 'Ground Delay Program',
  groundStop: 'Ground Stop', airspaceFlowProgram: 'Airspace Flow Program', ctop: 'CTOP', reroute: 'Reroute',
  airportConfigMessage: 'Airport Config', deicingMessage: 'Deicing', rvrMessage: 'RVR', raptTimelineMessage: 'Route Availability (RAPT)',
};
const pt = (p) => { const la = +text(p?.latitude ?? p?.lat), lo = +text(p?.longitude ?? p?.lon); return isFinite(la) && isFinite(lo) ? [lo, la] : null; };

// Walks any flow message body and pulls out everything with coordinates or a known identifier.
function extractGeo(body, props) {
  const feats = [];
  const airports = new Set();
  const walk = (o, key) => {
    if (o == null) return;
    if (Array.isArray(o)) return o.forEach((x) => walk(x, key));
    if (typeof o !== 'object') {
      if (/^(airport|arpt|airportId|aerodrome|airportName)$/i.test(key) && /^[A-Z0-9]{3,4}$/.test(o)) airports.add(o);
      return;
    }
    if (o.points?.point) {
      const coords = arr(o.points.point).map(pt).filter(Boolean);
      for (let i = 1; i < coords.length; i++) { // keep shapes that cross the antimeridian contiguous
        while (coords[i][0] - coords[i - 1][0] > 180) coords[i][0] -= 360;
        while (coords[i][0] - coords[i - 1][0] < -180) coords[i][0] += 360;
      }
      const extra = { floor: text(o.floor), ceiling: text(o.ceiling) };
      if (coords.length >= 3 && /polygon/i.test(key)) feats.push({ type: 'Feature', properties: { ...props, ...extra, shape: 'polygon' }, geometry: { type: 'Polygon', coordinates: [[...coords, coords[0]]] } });
      else if (coords.length >= 2) feats.push({ type: 'Feature', properties: { ...props, ...extra, shape: 'line' }, geometry: { type: 'LineString', coordinates: coords } });
      else if (coords.length === 1) feats.push({ type: 'Feature', properties: { ...props, shape: 'point' }, geometry: { type: 'Point', coordinates: coords[0] } });
      return;
    }
    const c = (o.center && pt(o.center)) || ((o.latitude != null || o.lat != null) && pt(o));
    if (c) feats.push({ type: 'Feature', properties: { ...props, shape: 'point', radius: text(o.radius) }, geometry: { type: 'Point', coordinates: c } });
    for (const k in o) walk(o[k], k);
  };
  walk(body, '');
  for (const code of airports) {
    const a = airport(code);
    if (a) { feats.push({ type: 'Feature', properties: { ...props, shape: 'airport', el: code }, geometry: { type: 'Point', coordinates: [a[1], a[0]] } }); }
  }
  return { feats, airports: [...airports] };
}

function handleFlowMessage(m, rawLen) {
  const type = m.msgType || 'UNKNOWN';
  totals.byType[type] = (totals.byType[type] || 0) + 1;
  tick.flow++;
  let kind, body;
  for (const k in m) if (typeof m[k] === 'object') { kind = k; body = m[k]; break; }
  if (!body) return;
  const ts = sec(m.sourceTimeStamp);

  if (kind === 'tmiFlightDataList') {
    for (const fd of arr(body.flightData)) {
      const refId = text(fd.flightReference); if (!refId) continue;
      const q = fd.flight || {};
      const f = getFlight(refId, text(q.aircraftId), undefined, undefined);
      if (!f.d) { f.d = text(q.departurePoint?.airport); }
      if (!f.a) { f.a = text(q.arrivalPoint?.airport); }
      if (fd.status && !f.st) f.st = text(fd.status);
      const info = fd.tmiFlightInfoList || {};
      const fx = arr(info.fxaFlightData?.fxaFlight).map((x) => ({
        id: text(x.fxaId?.fcaId), name: text(x.fxaId?.fcaName), entry: sec(text(x.entryTm)), exit: sec(text(x.exitTm)),
        lat: +text(x.entryLat) || null, lon: +text(x.entryLon) || null, hdg: text(x.entryHeading),
      }));
      const rest = { ...info }; delete rest.fxaFlightData; delete rest.tmi;
      f.tmi = { t: ts, fx: fx.length ? fx.map((x) => x.id) : undefined, fxa: fx, tmi: arr(info.tmi), ctl: Object.keys(rest).length ? rest : undefined };
      if (!f.ld && ladd.mentions(fd)) hide(f);
      f.upd = rx;
      dirty.add(refId);
    }
    return;
  }

  let key, title, sub, start, end, removedFlag = false;
  const props = {};
  let geo;
  if (kind === 'restrictionMessage') {
    key = 'RSTR:' + text(body.restrictionId);
    start = sec(text(body.startTime)); end = sec(text(body.stopTime));
    const val = text(body.mitValue) ?? text(body.minitValue) ?? '';
    const cat = text(body.restrictionCategory) || '';
    const els = (text(body.restrictedNasElements) || '').split(/[\s,/]+/).filter(Boolean);
    title = `${text(body.facility) || m.sourceFacility} ${cat}${val ? ' ' + val : ''} · ${els.join(' ') || '—'}`;
    sub = `${text(body.restrictionType) || ''}${body.airports ? ' · airports ' + text(body.airports) : ''}${body.reasonText ? ' · ' + text(body.reasonText) : ''}`;
    Object.assign(props, { label: `${cat} ${val}`.trim() });
    const feats = [];
    for (const el of els) { const g = geocode(el); if (g) feats.push({ type: 'Feature', properties: { ...props, shape: 'point', el, elKind: g.kind }, geometry: { type: 'Point', coordinates: [g.lon, g.lat] } }); }
    geo = { feats, airports: [] };
  } else if (kind === 'feaFca') {
    key = 'FXA:' + text(body.fcaId);
    start = sec(text(body.startTime)); end = sec(text(body.endTime));
    const t = text(body.feaFcaType) || 'FEA';
    title = `${t} ${text(body.fcaName) || ''}`;
    sub = `${text(body.fcaDomain) || ''}${body.fcaReason && text(body.fcaReason) !== 'NONE' ? ' · ' + text(body.fcaReason) : ''} · ${text(body.tmiStatus) || ''}`;
    Object.assign(props, { label: text(body.fcaName), fxaType: t });
    if (/DELETE|CANCEL|PURGE/i.test(text(body.tmiStatus) || '')) removedFlag = true;
    const slim = { ...body }; delete slim.fcaDisplayPreferences; body = slim;
  } else if (kind === 'generalAdvisory') {
    key = `GADV:${text(body.advisoryNumber)}:${text(body.dateSent)}`;
    start = sec(text(body.dateSent)); end = start + 24 * 3600;
    title = text(body.advisoryTitle) || `Advisory ${text(body.advisoryNumber)}`;
    sub = text(body.origin) || '';
  } else if (kind === 'airportConfigMessage') {
    const ap = text(body.airport);
    key = 'APTC:' + ap; start = sec(text(body.eventTime));
    title = `${ap} · arrivals ${text(body.arrRunwayConf) || '?'} · departures ${text(body.depRunwayConf) || '?'}`;
    sub = `arrival rate ${text(body.arrRate) ?? '?'}/h · departure rate ${text(body.depRate) ?? '?'}/h · ${text(body.weather) || ''}${body.remarks ? ' · ' + text(body.remarks) : ''}`;
    props.label = `${ap} ${text(body.arrRate) ?? '?'}/${text(body.depRate) ?? '?'}`;
  } else if (kind === 'deicingMessage') {
    const ap = text(body.airport);
    key = 'DICE:' + ap; start = sec(text(body.eventTime));
    title = `${ap} deicing · status ${text(body.status) ?? '?'}`;
    sub = text(body.remarks) || '';
    props.label = `${ap} deice`;
  } else if (kind === 'raptTimelineMessage') {
    const d = body.RAPTData || {};
    const routes = arr(d.RAPTTimelineData).map((r) => ({ route: text(r.RouteName), trend: text(r.RouteTrend), now: text(arr(r.RAPTBlockageData)[0]?.BlockageStatus), next30min: arr(r.RAPTBlockageData).map((b) => text(b.BlockageStatus)).filter((x, i, a) => a.indexOf(x) === i).join(' → ') }));
    const blocked = routes.filter((r) => r.now && !/GREEN/.test(r.now));
    key = 'RAPT:' + text(d.Metroplex);
    title = `${text(d.Metroplex)} departure routes: ${blocked.length} of ${routes.length} impacted by weather`;
    sub = blocked.slice(0, 8).map((r) => `${r.route} ${r.now}`).join(' · ');
    start = sec(text(d.CIWSProductTime)); end = start + 20 * 60;
    body = { metroplex: text(d.Metroplex), productTime: text(d.CIWSProductTime), impacted: blocked, clear: routes.filter((r) => !blocked.includes(r)).map((r) => r.route) };
    geo = { feats: [], airports: [] };
  } else if (kind === 'reroute') {
    const g = body.rerouteGeneralData || {}, adv = arr(body.rerouteAdvisoryList)[0] || {};
    key = 'RRTE:' + text(g.rerouteId);
    title = text(g.rerouteName) || text(g.tmiId) || 'Reroute';
    start = sec(text(g.rerouteStartTime)); end = sec(text(g.rerouteEndTime));
    sub = `${text(adv.advisoryAction) || ''} ${text(adv.constrainedArea) ? '· ' + text(adv.constrainedArea) : ''} ${text(adv.reason) ? '· ' + text(adv.reason) : ''} · ${text(g.rerouteStatus) || ''}`.trim();
    if (/CANCEL|DELETE|PURGE|EXPIRED/i.test(`${text(g.tmiStatus)} ${text(g.rerouteStatus)}`)) removedFlag = true;
    const feats = [], seen = new Set();
    const segs = arr(body.rerouteRouteData?.rerouteSegmentData);
    for (const sgm of segs) {
      const names = arr(sgm.waypoint).map(text);
      const sig = names.join(' '); if (seen.has(sig)) continue; seen.add(sig);
      const coords = [];
      for (const n of names) {
        const v = ref.fixes[n] || ref.navaids[n]; if (!v) continue;
        const prev = coords[coords.length - 1];
        if (prev && Math.hypot(prev[0] - v[1], prev[1] - v[0]) > 25) continue; // wrong same-named navaid
        coords.push([v[1], v[0]]);
      }
      if (coords.length > 1) feats.push({ type: 'Feature', properties: { shape: 'line', label: '' }, geometry: { type: 'LineString', coordinates: coords } });
    }
    if (feats[0]) feats[0].properties.label = title;
    geo = { feats, airports: [] };
    body = { ...g, protectedSegment: undefined, advisory: adv.advisoryText ? undefined : adv, advisoryText: text(adv.advisoryText),
      segments: segs.slice(0, 60).map((x) => `${arr(x.originList?.airport).map(text).join(' ') || arr(x.originList?.center).map(text).join(' ')} → ${arr(x.destinList?.airport).map(text).join(' ') || arr(x.destinList?.center).map(text).join(' ')}: ${text(x.routeSegment)}`) };
  } else {
    const id = text(dfind(body, 'advisoryNumber')) || text(dfind(body, 'fcaId')) || text(dfind(body, 'rerouteId')) || text(dfind(body, 'ctopId')) || text(dfind(body, 'id')) || text(dfind(body, 'airport')) || text(dfind(body, 'arpt')) || `${m.sourceFacility}:${m.sourceTimeStamp}`;
    key = `${type}:${id}`;
    const ap = text(dfind(body, 'airport')) || text(dfind(body, 'arpt')) || '';
    title = text(dfind(body, 'advisoryTitle')) || text(dfind(body, 'name')) || text(dfind(body, 'rerouteName')) || `${KIND_LABEL[kind] || type} ${ap || id}`;
    sub = m.sourceFacility || '';
    start = sec(text(dfind(body, 'startTime')) || text(dfind(body, 'eventTime')));
    end = sec(text(dfind(body, 'endTime')) || text(dfind(body, 'stopTime')));
    if (/CANCEL|DELETE|PURGE/i.test(text(dfind(body, 'tmiStatus')) || '') || /CNCL|CNX/.test(type)) removedFlag = true;
  }
  props.k = key; props.type = type;
  geo ??= extractGeo(body, props);
  for (const ft of geo.feats) Object.assign(ft.properties, { k: key, type, title });

  if (removedFlag && kind === 'feaFca') { if (flow.delete(key)) flowRemoved.push(key); pubFlow.delete(key); pushFeed({ t: ts, c: 'flow', y: type, s: `${title} (removed)`, f: m.sourceFacility, ld: ladd.mentions(title) ? 1 : undefined }); return; }
  if (end && end * 1000 < now() - 5 * 60e3) { if (flow.delete(key)) flowRemoved.push(key); pubFlow.delete(key); return; }
  const prev = flow.get(key);
  const item = { k: key, type, kind, label: KIND_LABEL[kind] || type, title, sub, fac: m.sourceFacility, ts, start, end, geo: geo.feats, airports: geo.airports, body, rx, refresh: m.refresh };
  flow.set(key, item);
  pubFlow.set(key, forPublic(item));
  flowDirty.add(key);
  if (!prev || prev.ts !== ts) pushFeed({ t: ts, c: 'flow', y: type, s: title, f: m.sourceFacility, k: key, ld: pubFlow.get(key) ? undefined : 1 });
}
/** The item without entries that name a listed aircraft, or null when it names one anywhere else. */
function forPublic(it) {
  if (!ladd.mentions(it)) return it;
  const p = { ...it, body: ladd.prune(it.body) };
  return ladd.mentions(p) ? null : p;
}

function handleStatus(root) {
  tick.status++;
  totals.byType.STATUS = (totals.byType.STATUS || 0) + 1;
  const rows = arr(root.status).map((s) => ({ svc: text(s.service), fn: text(s.businessFunc), fac: text(s.facility), dir: text(s.direction), state: text(s.state), t: sec(text(s.time)), n: +text(s.numberMsgs) || 0 }));
  if (rows.length) tfmsStatus = { t: Math.floor(now() / 1000), rows };
  pushFeed({ t: Math.floor(now() / 1000), c: 'status', y: 'STATUS', s: `${rows.length} service rows, ${rows.filter((r) => r.state !== 'ENABLED').length} not enabled`, f: 'TFMS' });
}

// ---------- entry point for raw messages ----------
export function ingest(xml, propsIn, received = now()) {
  rx = received;
  totals.messages++; totals.bytes += xml.length; tick.bytes += xml.length;
  if (propsIn?.TimeStamp) { const lag = now() - Date.parse(propsIn.TimeStamp); if (isFinite(lag)) tick.lag = lag; }
  let doc;
  try { doc = parser.parse(xml); } catch (e) { console.warn('[parse] bad xml', e.message); return; }
  const root = doc.tfmDataService;
  if (!root) return;
  try {
    if (root.fltdOutput) for (const m of arr(root.fltdOutput.fltdMessage)) handleFlightMessage(m);
    if (root.fiOutput) for (const m of arr(root.fiOutput.fiMessage)) handleFlowMessage(m, xml.length);
    if (root.tfmsStatusOutput) handleStatus(root.tfmsStatusOutput);
    for (const k in root) if (typeof root[k] === 'object' && !['fltdOutput', 'fiOutput', 'tfmsStatusOutput'].includes(k)) totals.byType[k] = (totals.byType[k] || 0) + 1;
  } catch (e) { console.warn('[ingest]', e.stack); }
}

// ---------- housekeeping ----------
function sweep() {
  const t = now(), ts = t / 1000;
  for (const [r, f] of flights) {
    const idle = t - (f.upd || f.created);
    const gone =
      (f.st === 'CANCELLED' && idle > 10 * 60e3) ||
      (f.st === 'COMPLETED' && idle > 20 * 60e3) ||
      (f.t && ts - f.t > 45 * 60 && (!f.eta || f.eta.t < ts - 30 * 60)) ||
      (idle > 4 * 3600e3 && (f.etd?.t || 0) < ts - 2 * 3600) ||
      idle > 24 * 3600e3;
    if (gone) { flights.delete(r); removed.push(r); if (!f.ld) pubRemoved.push(r); dirty.delete(r); }
  }
  for (const [k, it] of flow) {
    const gone = it.end ? it.end * 1000 < t - 5 * 60e3 : t - it.rx > 12 * 3600e3;
    if (gone) { flow.delete(k); pubFlow.delete(k); flowRemoved.push(k); flowDirty.delete(k); }
  }
}
setInterval(sweep, 30e3).unref();

/** Coordinates and names of the airports that these flights and flow items refer to. */
function airportsOf(fs_, items) {
  const ap = {}, add = (c) => { if (c && !(c in ap)) { const a = airport(c); if (a) ap[c] = a; } };
  for (const f of fs_) { add(f.d); add(f.a); }
  for (const it of items) it.airports?.forEach(add);
  return ap;
}

/** Forget the statistics gathered while catching up, which would show as a burst. */
export function resetTick() { tick.track = tick.flight = tick.flow = tick.status = tick.bytes = 0; tick.lag = null; }

/** Everything that changed since the last call, for both views. Called once a second by the server. */
export function drain(conn) {
  const s = { t: now(), ...tick, conn, total: totals.messages };
  history.push(s); if (history.length > 900) history.shift();
  const all = [...dirty].map((r) => flights.get(r)).filter(Boolean), items = [...flowDirty].filter((k) => flow.has(k));
  const make = (f, fl, rm, flrm, feed) => ({ t: 'd', s, f: f.map(compact), rm, fl, flrm, ap: airportsOf(f, fl), feed });
  const full = make(all, items.map((k) => flow.get(k)), removed, flowRemoved, feedOut);
  const ok = ladd.usable();
  const pub = make(ok ? all.filter((f) => !f.ld) : [], ok ? items.map((k) => pubFlow.get(k)).filter(Boolean) : [],
    pubRemoved, [...flowRemoved, ...items.filter((k) => !pubFlow.get(k))], ok ? feedOut.filter((e) => !e.ld) : []);
  dirty.clear(); removed = []; pubRemoved = []; flowDirty.clear(); flowRemoved = []; feedOut = [];
  resetTick();
  return { full, pub };
}
/** The whole picture, for a browser that connects. Without a usable list the public gets no flights. */
export function hello(conn, full) {
  const ok = full || ladd.usable();
  const f = ok ? [...flights.values()].filter((x) => full || !x.ld) : [], fl = ok ? [...(full ? flow : pubFlow).values()].filter(Boolean) : [];
  const ev = ok ? feed.filter((e) => full || (!e.ld && !(e.r && flights.get(e.r)?.ld) && !(e.k && pubFlow.get(e.k) === null))) : [];
  return { t: 'hello', now: now(), view: full ? 'full' : 'public', held: !ok, conn, ladd: ladd.list, f: f.map(compact), fl, ap: airportsOf(f, fl), feed: ev.slice(-150), hist: history, totals };
}
/** After a new LADD list: withhold what is on it now. What was withheld stays so, as the FAA asks. */
export function relist() {
  for (const f of flights.values()) if (!f.ld && (f.ids || [f.id]).some(ladd.listed)) hide(f);
  for (const [k, it] of flow) pubFlow.set(k, forPublic(it));
}

// ---------- persistence (so a restart does not start from an empty map) ----------
/** Save in small steps, so that the map does not stall meanwhile. */
export async function save() {
  const out = fs.createWriteStream(SNAPSHOT + '.tmp', { mode: 0o600 });
  const done = new Promise((ok, no) => out.on('finish', ok).on('error', no)), all = [...flights.values()];
  out.write(JSON.stringify({ at: rx, tfmsStatus }) + '\n');
  for (let i = 0; i < all.length; i += 200) {
    if (!out.write(all.slice(i, i + 200).map((f) => JSON.stringify({ f }) + '\n').join(''))) await new Promise((r) => out.once('drain', r));
    await new Promise(setImmediate);
  }
  for (const it of flow.values()) out.write(JSON.stringify({ it }) + '\n');
  out.end(); await done;
  await fs.promises.rename(SNAPSHOT + '.tmp', SNAPSHOT);
}
/** Returns the receive time of the last message in the snapshot, or 0 when there is none of use. */
export async function load() {
  if (!fs.existsSync(SNAPSHOT)) return 0;
  let at = 0;
  for await (const l of readline.createInterface({ input: fs.createReadStream(SNAPSHOT) })) {
    const o = JSON.parse(l);
    if (o.at) { if (now() - o.at > 3 * 3600e3) return 0; at = o.at; tfmsStatus = o.tfmsStatus; }
    else if (o.f) flights.set(o.f.r, o.f); else flow.set(o.it.k, o.it);
  }
  relist(); pubRemoved = []; dirty.clear();
  console.log(`[state] restored ${flights.size} flights, ${flow.size} flow items`);
  return at;
}
