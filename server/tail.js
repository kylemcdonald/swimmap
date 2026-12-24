// Receives the messages of swimdump's collectors by following the files they write.
//
// The collectors (https://github.com/kylemcdonald/swimdump) append a synced batch every two seconds to
//   <spool>/20261224-1830.1798137001575.a.jsonl.gz.open
// as a gzip member of lines [receiveMs,{properties},"<xml>"]. A finished file loses ".open" and is
// later deleted. Only reading here means that the map cannot disturb the collectors in any way,
// and that after a restart it catches up with what was received in the meantime.
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const NAME = /^((\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)\.\d+\.\w+\.jsonl\.gz)(\.open)?$/;
const CHUNK = 256 << 10, SLOT = 30 * 60e3;

/** Calls `onMessage(xml, properties, receiveMs)` for everything received after `from`, nearly in
    order of time, and `onCaughtUp()` once when all that was there at first has been read. */
export function follow(dir, from, onMessage, { every = 500, onCaughtUp } = {}) {
  const files = new Map(), buf = Buffer.alloc(CHUNK);
  let stopped = false, wake = null;

  async function open(name, full) {
    const h = await fs.open(path.join(dir, full), 'r'), gz = zlib.createGunzip({ chunkSize: CHUNK }), f = { h, gz, at: 0, idle: 0, bad: false, t: +name.split('.')[1] };
    let rest = [];
    gz.on('error', () => { f.bad = true; }); // a batch torn by a crash; its messages come again in the next file
    gz.on('data', (c) => {
      let i = 0;
      for (let n; (n = c.indexOf(10, i)) >= 0; i = n + 1) {
        const l = rest.length ? Buffer.concat([...rest, c.subarray(i, n)]) : c.subarray(i, n); rest = [];
        f.t = +l.latin1Slice(1, l.indexOf(44));
        if (f.t <= from) continue;
        try { const [t, props, xml] = JSON.parse(l.toString('utf8')); onMessage(xml, props, t); } catch (e) { console.error('[tail]', e.message); }
      }
      if (i < c.length) rest.push(Buffer.from(c.subarray(i)));
    });
    files.set(name, f);
  }
  /** Read what is new. True when there may be more at once. */
  async function read(f) {
    const { bytesRead } = await f.h.read(buf, 0, CHUNK, f.at);
    if (!bytesRead) return false;
    f.at += bytesRead;
    if (!f.bad) await new Promise((r) => { f.gz.write(Buffer.from(buf.subarray(0, bytesRead)), r); }); // called on an error too
    return bytesRead === CHUNK;
  }
  async function round() {
    const open_ = new Set(), here = new Set();
    for (const full of (await fs.readdir(dir)).sort()) {
      const m = NAME.exec(full); if (!m) continue;
      here.add(m[1]); if (m[7]) open_.add(m[1]);
      if (files.has(m[1]) || done.has(m[1]) || Date.UTC(+m[2], m[3] - 1, +m[4], +m[5], +m[6]) + SLOT <= from) continue;
      await open(m[1], full).catch(async (e) => { if (e.code !== 'ENOENT') throw e; await open(m[1], m[1]).catch(() => {}); }); // renamed just now
    }
    for (const n of done) if (!here.has(n)) done.delete(n);
    // Always go on with the file that is furthest behind, so that the collectors' messages mix in order.
    for (const left = new Set(files.values()); left.size && !stopped;) {
      const f = [...left].reduce((a, b) => (b.t < a.t ? b : a));
      if (!await read(f)) left.delete(f);
    }
    for (const [n, f] of files) if (open_.has(n)) f.idle = 0; else if (++f.idle > 20) { files.delete(n); done.add(n); f.gz.destroy(); await f.h.close(); }
  }
  const done = new Set();
  const running = (async () => {
    while (!stopped) {
      try { await round(); onCaughtUp?.(); onCaughtUp = null; } catch (e) { console.error('[tail]', e.message); }
      if (!stopped) await new Promise((r) => { wake = r; setTimeout(r, every); });
    }
    for (const f of files.values()) { f.gz.destroy(); await f.h.close(); }
  })();
  return () => { stopped = true; wake?.(); return running; };
}
