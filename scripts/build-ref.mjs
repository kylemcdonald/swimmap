// Builds data/ref/ref.json (airports, fixes, navaids, ARTCC boundaries) from
// FAA NASR 28-day subscription CSVs and OurAirports.
// Usage: node scripts/build-ref.mjs [NASR cycle like 26_Nov_2026]
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

const dir = path.resolve('data/ref');
fs.mkdirSync(path.join(dir, 'nasr'), { recursive: true });
const cycle = process.argv[2];
const nasrZip = path.join(dir, 'nasr.zip');
const oa = path.join(dir, 'ourairports.csv');
if (cycle || !fs.existsSync(nasrZip)) {
  if (!cycle) throw new Error('pass a NASR cycle date, e.g. 26_Nov_2026');
  execFileSync('curl', ['-fsSL', '-A', 'Mozilla/5.0', '-o', nasrZip,
    `https://nfdc.faa.gov/webContent/28DaySub/extra/${cycle}_CSV.zip`]);
}
if (!fs.existsSync(oa)) execFileSync('curl', ['-fsSL', '-o', oa, 'https://davidmegginson.github.io/ourairports-data/airports.csv']);
execFileSync('unzip', ['-o', '-q', nasrZip, 'APT_BASE.csv', 'ARB_BASE.csv', 'ARB_SEG.csv', 'FIX_BASE.csv', 'NAV_BASE.csv', '-d', path.join(dir, 'nasr')]);

function* csv(file, enc = 'latin1') {
  const text = fs.readFileSync(file, enc);
  let row = [], cell = '', q = false, header = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') {
      row.push(cell); cell = '';
      if (!header) header = row; else if (row.length > 1) yield Object.fromEntries(header.map((h, j) => [h, row[j]]));
      row = [];
    } else if (c !== '\r') cell += c;
  }
}
const r5 = (x) => Math.round(+x * 1e5) / 1e5;
const nasr = (f) => path.join(dir, 'nasr', f);

// airports: code -> [lat, lon, name, city]
const airports = {};
const put = (code, v, force) => { if (code && (force || !airports[code])) airports[code] = v; };
for (const r of csv(nasr('APT_BASE.csv'))) {
  if (r.SITE_TYPE_CODE !== 'A' && r.SITE_TYPE_CODE !== 'C') continue; // airports + seaplane bases... keep airports
  const v = [r5(r.LAT_DECIMAL), r5(r.LONG_DECIMAL), r.ARPT_NAME, r.CITY];
  put(r.ARPT_ID, v, true);
  if (r.ICAO_ID) put(r.ICAO_ID, v, true);
}
const rank = { large_airport: 0, medium_airport: 1, small_airport: 2, seaplane_base: 3 };
const rows = [...csv(oa, 'utf8')].filter((r) => r.type in rank).sort((a, b) => rank[a.type] - rank[b.type]);
for (const r of rows) {
  const v = [r5(r.latitude_deg), r5(r.longitude_deg), r.name, r.municipality];
  for (const code of [r.icao_code, r.gps_code, r.ident, r.iata_code, r.local_code]) put(code, v);
}

const fixes = {};
for (const r of csv(nasr('FIX_BASE.csv'))) fixes[r.FIX_ID] = [r5(r.LAT_DECIMAL), r5(r.LONG_DECIMAL)];
const navaids = {};
const navRank = (t) => (t.includes('VOR') || t === 'TACAN' ? 0 : 1);
const navSeen = {};
for (const r of csv(nasr('NAV_BASE.csv'))) {
  const k = navRank(r.NAV_TYPE);
  if (navSeen[r.NAV_ID] !== undefined && navSeen[r.NAV_ID] <= k) continue;
  navSeen[r.NAV_ID] = k;
  navaids[r.NAV_ID] = [r5(r.LAT_DECIMAL), r5(r.LONG_DECIMAL)];
}

// ARTCC / FIR boundaries. Prefer HIGH for US centers, UNLIMITED otherwise.
const centers = {};
for (const r of csv(nasr('ARB_BASE.csv'))) centers[r.LOCATION_ID] = { id: r.LOCATION_ID, name: r.LOCATION_NAME, lat: r5(r.LAT_DECIMAL), lon: r5(r.LONG_DECIMAL) };
const segs = {};
for (const r of csv(nasr('ARB_SEG.csv'))) {
  if (r.ALTITUDE === 'LOW') continue;
  (segs[`${r.LOCATION_ID}|${r.ALTITUDE}|${r.TYPE}`] ??= []).push([+r.POINT_SEQ, r5(r.LONG_DECIMAL), r5(r.LAT_DECIMAL), r.LOCATION_NAME]);
}
const boundaries = [];
for (const [key, pts] of Object.entries(segs)) {
  const id = key.split('|')[0];
  pts.sort((a, b) => a[0] - b[0]);
  const ring = [];
  let prev = null;
  for (const [, lon0, lat] of pts) {
    let lon = lon0;
    if (prev !== null) { while (lon - prev > 180) lon -= 360; while (lon - prev < -180) lon += 360; } // unwrap antimeridian
    ring.push([lon, lat]); prev = lon;
  }
  ring.push(ring[0].slice());
  const cx = ring.reduce((s, p) => s + p[0], 0) / ring.length, cy = ring.reduce((s, p) => s + p[1], 0) / ring.length;
  boundaries.push({ id, name: centers[id]?.name || pts[0][3], ring, label: [r5(cx), r5(cy)] });
}

const out = { built: new Date().toISOString(), airports, fixes, navaids, boundaries };
fs.writeFileSync(path.join(dir, 'ref.json'), JSON.stringify(out));
console.log(`airports ${Object.keys(airports).length}, fixes ${Object.keys(fixes).length}, navaids ${Object.keys(navaids).length}, boundaries ${boundaries.length}`);
