import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const salt = Buffer.from('00112233', 'hex');
process.env.PASSWORD_HASH = `${salt.toString('hex')}:${crypto.scryptSync('correct horse', salt, 32).toString('hex')}`;
const ladd = await import('../server/ladd.js'), state = await import('../server/state.js'), auth = await import('../server/auth.js');
const { update } = await import('../server/ladd-update.js'), { follow } = await import('../server/tail.js');
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'swimmap-')), today = new Date().toISOString().slice(0, 10), iso = () => new Date().toISOString().slice(0, 19) + 'Z';
const use = (names, date = today) => ladd.use(new Set(names), date);

const flt = (id, ref, more = '') => `<fltdOutput><fltdMessage acid="${id}" depArpt="KDEN" arrArpt="KBOS" flightRef="${ref}" msgType="FlightCreate" sourceFacility="KZDV" sourceTimeStamp="${iso()}"><flightPlanInformation><qualifiedAircraftId><aircraftId>${id}</aircraftId></qualifiedAircraftId>${more}</flightPlanInformation></fltdMessage></fltdOutput>`;
const fi = (type, body) => `<fiOutput><fiMessage msgType="${type}" sourceFacility="KZDV" sourceTimeStamp="${iso()}">${body}</fiMessage></fiOutput>`;
const say = (...all) => { for (const x of all) state.ingest(`<tfmDataService>${x}</tfmDataService>`, {}); };
const ids = (d) => d.f.map((f) => f.id).sort();

test('call signs: prefixes, padding, and names that are also places', () => {
  use(['N123AB', 'N1', 'IBE304', 'CGUWT', 'N51']);
  for (const x of ['N123AB', 'LN123AB', 'tn123ab', 'N1', 'LN1', 'IBE0304', 'CGUWT', 'C-GUWT']) assert.equal(ladd.listed(x), true, x);
  for (const x of ['LAN1', 'N123A', 'IBE3040', 'UAL1', '', undefined]) assert.equal(ladd.listed(x), false, String(x));
  assert.equal(ladd.mentions({ depArpt: 'N51', fix: 'CGUWT', remarks: 'VIA CGUWT' }), false);
  assert.equal(ladd.mentions({ a: [{ remarks: 'with N123AB' }] }), true);
  assert.equal(ladd.mentions({ aircraftId: { '#text': 'CGUWT' } }), true);
});

test('the public view never has a listed flight; the full view has all, marked', () => {
  use(['N123AB']); state.drain({});
  say(flt('UAL1', 1), flt('N123AB', 2), flt('SWA3', 3, '<remarks>FOLLOWS N123AB</remarks>'));
  const { full, pub } = state.drain({});
  assert.deepEqual(ids(full), ['N123AB', 'SWA3', 'UAL1']); assert.deepEqual(ids(pub), ['UAL1']);
  assert.deepEqual(ids(state.hello({}, false)), ['UAL1']); assert.equal(state.hello({}, true).f.filter((f) => f.ld).length, 2);
  for (const o of [pub, state.hello({}, false)]) assert.doesNotMatch(JSON.stringify(o), /N123AB/);
  assert.equal(state.flightDetail('2', false), null); assert.equal(state.flightDetail('2', true).id, 'N123AB'); assert.equal(state.flightDetail('1', false).id, 'UAL1');
});

test('a flight that takes a listed call sign is removed from the public view and stays away', () => {
  use(['N777XX']); say(flt('EJA9', 20)); assert.deepEqual(ids(state.drain({}).pub), ['EJA9']);
  say(flt('N777XX', 20)); let d = state.drain({}); assert.deepEqual(d.pub.rm, ['20']); assert.deepEqual(ids(d.pub), []);
  say(flt('EJA9', 20)); d = state.drain({}); assert.deepEqual(ids(d.pub), []); assert.deepEqual(ids(d.full), ['EJA9']);
  assert.doesNotMatch(JSON.stringify(state.hello({}, false)), /EJA9|N777XX/);
});

test('flow items: a listed slot is cut out, and an advisory that names a listed aircraft is withheld', () => {
  use(['N123AB']);
  say(fi('GDP', `<groundDelayProgram><airport>BOS</airport><advisoryNumber>7</advisoryNumber><slot><aircraftId>UAL8</aircraftId></slot><slot><aircraftId>N123AB</aircraftId></slot></groundDelayProgram>`),
    fi('GADV', `<generalAdvisory><advisoryNumber>8</advisoryNumber><dateSent>${iso()}</dateSent><advisoryTitle>SEARCH FOR N123AB</advisoryTitle></generalAdvisory>`));
  const { full, pub } = state.drain({});
  assert.equal(full.fl.length, 2); assert.equal(pub.fl.length, 1); assert.match(JSON.stringify(pub), /UAL8/);
  for (const o of [pub, state.hello({}, false)]) assert.doesNotMatch(JSON.stringify(o), /N123AB/);
});

test('a new list hides at once; without a current list the public sees nothing', () => {
  use(['N0NE1']); say(flt('DAL5', 50)); assert.ok(ids(state.drain({}).pub).includes('DAL5'));
  use(['DAL5']); state.relist(); assert.ok(state.drain({}).pub.rm.includes('50')); assert.ok(!ids(state.hello({}, false)).includes('DAL5'));
  use(['N0NE1'], '2026-01-01'); say(flt('DAL6', 51));
  const d = state.drain({}); assert.deepEqual([d.pub.f, d.pub.fl, d.pub.feed], [[], [], []]);
  const h = state.hello({}, false); assert.deepEqual([h.f, h.fl, h.feed, h.held], [[], [], [], true]); assert.equal(state.flightDetail('51', false), null);
});

test('password: only the right one, a limit on guesses, and cookies that cannot be made up', async () => {
  assert.equal(await auth.check('nope', 'a'), 'wrong'); assert.equal(await auth.check('correct horse', 'a'), 'ok'); assert.equal(await auth.check({}, 'a'), 'wrong');
  for (let i = 0; i < 6; i++) await auth.check('nope', 'a');
  assert.equal(await auth.check('correct horse', 'a'), 'wait'); assert.equal(await auth.check('correct horse', 'b'), 'ok');
  const c = auth.start().split(';')[0], req = (cookie) => ({ headers: { cookie } });
  assert.ok(auth.session(req(c)) > Date.now()); assert.ok(auth.session(req(`x=1; ${c}`)));
  assert.equal(auth.session(req(c), Date.now() + 13 * 3600e3), 0);
  const [end, sig] = c.split('=')[1].split('.');
  for (const bad of ['', `${c}0`, `__Host-swimmap=${+end + 1}.${sig}`, `__Host-swimmap=${end}.${'0'.repeat(64)}`]) assert.equal(auth.session(req(bad)), 0);
});

test('list update: saved once, and refused when names are missing', async () => {
  const file = path.join(dir(), 'l.json'), names = (a, b) => Array.from({ length: b - a }, (_, i) => `N${a + i}A`).join('\r\n');
  const web = (sha, date, text) => ({ file, min: 10, fetchText: async (u) => (u.includes('/commits?') ? JSON.stringify([{ sha, commit: { author: { date } } }]) : text) });
  assert.match(await update(web('a', '2026-12-15T00:00:00Z', names(100, 300))), /200 names/);
  assert.match(await update(web('a', '2026-12-15T00:00:00Z', '')), /still the newest/);
  await assert.rejects(update(web('b', '2026-12-22T00:00:00Z', names(150, 300))), /50 of 200/);
  await assert.rejects(update(web('b', '2026-12-22T00:00:00Z', '<html>')), /not a LADD list/);
  await assert.rejects(update(web('b', '2026-12-08T00:00:00Z', names(100, 300))), /older/);
  assert.equal(JSON.parse(fs.readFileSync(file)).sha, 'a');
});

test('following the collectors: appended batches, a renamed file, the next file, and nothing twice', async () => {
  const d = dir(), t0 = Date.now(), got = [], st = new Date(t0).toISOString().slice(0, 14).replace(/[-:]/g, '').replace('T', '-') + (new Date(t0).getUTCMinutes() < 30 ? '00' : '30');
  const batch = (...n) => zlib.gzipSync(n.map((i) => JSON.stringify([t0 + i, { i }, `<é${i}>`]) + '\n').join('')), a = path.join(d, `${st}.${t0}.a.jsonl.gz`), b = path.join(d, `${st}.${t0 + 7}.b.jsonl.gz.open`);
  fs.writeFileSync(a + '.open', batch(1, 2, 3));
  const stop = follow(d, t0 + 1, (xml, p) => got.push(xml), { every: 10 }), pause = () => new Promise((r) => setTimeout(r, 80));
  await pause(); const x = batch(4, 5); fs.appendFileSync(a + '.open', x.subarray(0, 25)); await pause(); fs.appendFileSync(a + '.open', x.subarray(25)); await pause();
  fs.appendFileSync(a + '.open', batch(6)); fs.renameSync(a + '.open', a); fs.writeFileSync(b, batch(7)); await pause();
  await new Promise((r) => setTimeout(r, 400)); fs.unlinkSync(a); fs.appendFileSync(b, batch(8)); await pause(); await stop();
  assert.deepEqual(got, [2, 3, 4, 5, 6, 7, 8].map((i) => `<é${i}>`));
});

test('files are read in order of time, also when a later one is there at the start', async () => {
  const d = dir(), slot = Math.floor(Date.now() / 18e5) * 18e5, got = []; let caught = 0;
  const name = (t, k, who) => { const x = new Date(Math.floor(t / 18e5) * 18e5).toISOString(); return path.join(d, `${x.slice(0, 10).replaceAll('-', '')}-${x.slice(11, 13)}${x.slice(14, 16)}.${t}.${who}.jsonl.gz${k}`); };
  const put = (t, k, who) => fs.writeFileSync(name(t, k, who), zlib.gzipSync(Array.from({ length: 3000 }, (_, i) => JSON.stringify([t + i * 100, {}, crypto.randomBytes(400).toString('hex')]) + '\n').join('')));
  put(slot - 18e5, '', 'a'); put(slot - 18e5 + 50, '', 'b'); put(slot, '.open', 'a'); put(slot + 50, '.open', 'b');
  const stop = follow(d, 0, (xml, p, t) => got.push(t), { every: 10, onCaughtUp: () => { caught = got.length; } });
  while (!caught) await new Promise((r) => setTimeout(r, 20));
  await stop(); assert.equal(caught, 12000);
  let top = 0, worst = 0; for (const t of got) { worst = Math.max(worst, top - t); top = Math.max(top, t); }
  assert.ok(worst < 120e3, `${worst} ms out of order`); assert.ok(got.findIndex((t) => t >= slot) >= 6000);
});
