// Gets the current LADD list from https://github.com/Jxck-S/FAA-LADD-Archive, which commits each
// weekly list the FAA sends out. Run once a week by deploy/swimmap-ladd.timer. The map notices the
// new file by itself. Exits with 1 when it fails, and then the list before stays in use.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { FILE, parse } from './ladd.js';

const REPO = process.env.LADD_REPO || 'Jxck-S/FAA-LADD-Archive', NAME = 'industry_filter.txt';
// A list normally loses well under 1% of its names. An incomplete one would show listed aircraft
// to everyone (on 2026-06-30 a quarter of the names were missing at first), so it is refused.
const MAX_LOSS = 0.05;

async function get(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(60e3) });
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.text();
}

export async function update({ file = FILE, fetchText = get, min } = {}) {
  const [c] = JSON.parse(await fetchText(`https://api.github.com/repos/${REPO}/commits?path=${NAME}&per_page=1`));
  const date = c.commit.author.date.slice(0, 10), old = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  if (old?.sha === c.sha) return `the list of ${date} is still the newest`;
  if (Date.parse(date) > Date.now() + 86400e3) throw new Error(`the list has a date in the future: ${date}`);
  if (old && date < old.date) throw new Error(`the list of ${date} is older than the one in use`);
  const text = await fetchText(`https://raw.githubusercontent.com/${REPO}/${c.sha}/${NAME}`), names = parse(text, min);
  if (old) {
    const was = parse(old.text, min), lost = [...was].filter((n) => !names.has(n)).length;
    if (lost > was.size * MAX_LOSS) throw new Error(`refused the list of ${date}: ${lost} of ${was.size} names are missing`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.new', JSON.stringify({ date, sha: c.sha, text }), { mode: 0o640 });
  fs.renameSync(file + '.new', file);
  return `new list of ${date}: ${names.size} names`;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log('[ladd]', await update()); } catch (e) { console.error('[ladd]', e.message); process.exit(1); }
}
