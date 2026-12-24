// The FAA's LADD list (Limiting Aircraft Data Displayed): which aircraft may not be shown.
//
// server/ladd-update.js saves the list once a week; this module reads it, notices when it changes,
// and answers whether something names a listed aircraft. Without a list, or with one older than
// MAX_AGE, `usable()` is false and the server shows the public no flights at all.
import fs from 'node:fs';

export const FILE = process.env.LADD_FILE || 'data/ladd.json';
export const MAX_AGE = 43 * 86400e3;
const clean = (s) => String(s).trim().toUpperCase().replace(/[-+]/g, '');
// Letters and digits, like N123AB. Names of only letters are also names of fixes and airports, so
// they count only where a message gives a call sign.
const mixed = (s) => s.length > 2 && /[A-Z]/.test(s) && /\d/.test(s);

let names = new Set(), mtime = 0;
export let list = null; // { date: 'YYYY-MM-DD', names: n }

export function parse(text, min = 1000) {
  const out = new Set(text.split(/\r?\n/).map(clean).filter((s) => /^[A-Z0-9]{2,8}$/.test(s)));
  if ([...out].filter(mixed).length < min) throw new Error('this is not a LADD list');
  return out;
}
export function use(set, date) { names = set; list = { date, names: set.size }; }

/** Read the saved list again if it changed. True when a new one is in use. */
export function reload() {
  try {
    const t = fs.statSync(FILE).mtimeMs;
    if (t === mtime) return false;
    const c = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    use(parse(c.text), c.date); mtime = t;
    console.log(`[ladd] list of ${c.date}: ${names.size} names`);
    return true;
  } catch (e) { if (e.code !== 'ENOENT') console.error('[ladd]', e.message); return false; }
}
export const usable = (now = Date.now()) => !!list && now - Date.parse(list.date) < MAX_AGE;

/** Is this call sign listed: as it is, with a prefix (LN123AB is N123AB), or with other padding (IBE304, IBE0304)? */
export function listed(id) {
  if (!id) return false;
  const s = clean(id);
  if (names.has(s) || prefixed(s)) return true;
  const m = /^([A-Z]{3})0*(\d+)([A-Z]*)$/.exec(s);
  if (m) for (let w = m[2].length; w <= 4; w++) if (names.has(m[1] + m[2].padStart(w, '0') + m[3])) return true;
  return false;
}
// Two letters only before a longer one: LAN1 is an airline's flight, not N1.
const prefixed = (s) => [1, 2].some((k) => s[k] === 'N' && s.length > 2 * k && /^N\d/.test(s.slice(k)) && names.has(s.slice(k)));

const ID = /^(acid|aircraftId|flightId)$/;
// Places and numbers that can look like a registration: N90 is a facility, N51 an airport, N503B an airway.
const OTHER = /facilit|airway|fix|route|segment|waypoint|airport|arpt|provider|center|sector|runway|specs$|specification|aircraftModel|^(idNumber|gufi|fcaId|tmiId|rerouteId|restrictionId|flightRef|flightReference)$/i;

/** Does any text in a parsed message (or a part of one) name a listed aircraft? */
export function mentions(o, key = '') {
  if (o == null) return false;
  if (typeof o !== 'object') {
    if (ID.test(key)) return listed(o);
    if (OTHER.test(key)) return false;
    for (const [w] of String(o).matchAll(/[A-Za-z0-9]+/g)) { const u = w.toUpperCase(); if (u.length < 12 && (mixed(u) && names.has(u) || prefixed(u))) return true; }
    return false;
  }
  if (Array.isArray(o)) return o.some((x) => mentions(x, key));
  for (const k in o) if (mentions(o[k], k === '#text' ? key : k)) return true;
  return false;
}

/** A copy without the entries of lists that name a listed aircraft, such as its slot in a ground delay program. */
export function prune(o) {
  if (o == null || typeof o !== 'object') return o;
  if (Array.isArray(o)) return o.filter((x) => typeof x !== 'object' || !mentions(x));
  const out = {};
  for (const k in o) if (!(/^(slot|flightInfo|flightData)$/.test(k) && !Array.isArray(o[k]) && mentions(o[k]))) out[k] = prune(o[k]);
  return out;
}
