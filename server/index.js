// The web server: static files, a small API, and a WebSocket that pushes changes once a second.
// With TLS_CERT and TLS_KEY it serves HTTPS, and REDIRECT_PORT sends plain HTTP there. In deploy/ the
// firewall lets only Cloudflare connect, which is why its headers are believed.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import * as auth from './auth.js';
import * as ladd from './ladd.js';
import * as state from './state.js';
import { follow } from './tail.js';

const PORT = +process.env.PORT || 8760, HOST = process.env.HOST || '127.0.0.1', SPOOL = process.env.SPOOL_DIR || '/var/lib/swimdump/raw';
const MAX_CLIENTS = 1500, SLOW = 6e6, QUIET = 45e3;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const SAFE = {
  'content-security-policy': "default-src 'none'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://*.cartocdn.com; font-src https://*.cartocdn.com; connect-src 'self' https://*.cartocdn.com; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'strict-transport-security': 'max-age=31536000',
};

// ---------- static files, read once ----------
const files = new Map();
const add = (url, file, cache) => {
  const body = fs.readFileSync(file);
  files.set(url, { body, gz: zlib.gzipSync(body), type: MIME[path.extname(file)] || 'application/octet-stream', cache, etag: `"${crypto.createHash('sha256').update(body).digest('hex').slice(0, 20)}"` });
};
const root = path.resolve(import.meta.dirname, '..'), vendor = path.join(root, 'node_modules/maplibre-gl/dist');
for (const f of fs.readdirSync(path.join(root, 'public'))) add(f === 'index.html' ? '/' : '/' + f, path.join(root, 'public', f), 'no-cache');
for (const f of fs.readdirSync(vendor)) if (/\.(mjs|css)$/.test(f)) add('/vendor/' + f, path.join(vendor, f), 'public, max-age=86400');
{ const body = Buffer.from(JSON.stringify(state.boundariesGeoJSON())); files.set('/api/boundaries', { body, gz: zlib.gzipSync(body), type: 'application/json', cache: 'public, max-age=3600', etag: `"${crypto.createHash('sha256').update(body).digest('hex').slice(0, 20)}"` }); }

const json = (res, o, code = 200, more = {}) => { res.writeHead(code, { ...SAFE, 'content-type': 'application/json', 'cache-control': 'no-store', ...more }); res.end(JSON.stringify(o)); };
const sameSite = (req) => { try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; } };
const who = (req) => req.headers['cf-connecting-ip'] || req.socket.remoteAddress; // only Cloudflare can connect

async function body(req, max = 2000) {
  let s = ''; for await (const c of req) { s += c; if (s.length > max) throw new Error('too long'); }
  return JSON.parse(s);
}
async function login(req, res) {
  if (!sameSite(req)) return json(res, { error: 'not allowed' }, 403);
  let password; try { ({ password } = await body(req)); } catch { return json(res, { error: 'bad request' }, 400); }
  const r = await auth.check(password, who(req));
  if (r === 'ok') return json(res, { ok: true }, 200, { 'set-cookie': auth.start() });
  json(res, { error: r === 'wait' ? 'Too many attempts. Try again in ten minutes.' : 'Wrong password.' }, r === 'wait' ? 429 : 401);
}

const { TLS_CERT, TLS_KEY, REDIRECT_PORT, SITE } = process.env;
const handle = (req, res) => {
  const p = req.url.split('?')[0];
  if (req.method === 'POST' && p === '/api/login') return void login(req, res).catch(() => json(res, { error: 'failed' }, 500));
  if (req.method === 'POST' && p === '/api/logout') return json(res, { ok: true }, 200, { 'set-cookie': auth.end() });
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, { error: 'not found' }, 404);
  if (p === '/api/session') return json(res, { full: !!auth.session(req) });
  if (p === '/api/status') return json(res, { tfms: state.tfmsStatus, totals: state.totals });
  if (/^\/api\/flight\/\w{1,40}$/.test(p)) { const f = state.flightDetail(p.slice(12), !!auth.session(req)); return f ? json(res, f) : json(res, { error: 'not found' }, 404); }
  const f = files.get(p);
  if (!f) return json(res, { error: 'not found' }, 404);
  const h = { ...SAFE, 'cache-control': f.cache, etag: f.etag, vary: 'accept-encoding' };
  if ((req.headers['if-none-match'] || '').replace(/^W\//, '') === f.etag) { res.writeHead(304, h); return res.end(); }
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || ''), out = gz ? f.gz : f.body;
  res.writeHead(200, { ...h, 'content-type': f.type, 'content-length': out.length, ...(gz && { 'content-encoding': 'gzip' }) });
  res.end(req.method === 'HEAD' ? undefined : out);
};
const server = TLS_CERT ? https.createServer({ cert: fs.readFileSync(TLS_CERT), key: fs.readFileSync(TLS_KEY) }, handle) : http.createServer(handle);
if (REDIRECT_PORT) http.createServer((req, res) => { res.writeHead(301, { location: `https://${SITE}${req.url}` }); res.end(); }).listen(+REDIRECT_PORT, HOST);

// ---------- live data ----------
//
// Each view is compressed once for all its viewers. A new viewer gets a recent whole picture and
// the changes since, so that many arriving at once cost no more than one.
const pack = (o) => zlib.gzipSync(JSON.stringify(o), { level: 4 });
const conn = { state: 'starting', since: Date.now() };
const views = { pub: { clients: new Set(), base: null, at: 0, since: [] }, full: { clients: new Set(), base: null, at: 0, since: [] } };
const send = (ws, buf) => { if (ws.readyState !== 1) return; if (ws.bufferedAmount > SLOW) return ws.terminate(); ws.send(buf); };
function greet(ws, name) {
  const v = views[name];
  if (!v.base || Date.now() - v.at > 20e3) { v.base = pack(state.hello(conn, name === 'full')); v.at = Date.now(); v.since = []; }
  send(ws, v.base); for (const d of v.since) send(ws, d);
}
const refresh = () => { for (const n in views) { views[n].base = null; for (const ws of views[n].clients) greet(ws, n); } };

const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1024 });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/ws' || !sameSite(req) || wss.clients.size >= MAX_CLIENTS || conn.state === 'starting') return socket.end('HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\n\r\n');
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.end = url.searchParams.get('view') === 'full' ? auth.session(req) : 0; // without a valid session this is the public view
    const name = ws.end ? 'full' : 'pub';
    ws.alive = true; ws.on('pong', () => { ws.alive = true; }); ws.on('error', () => {});
    views[name].clients.add(ws); ws.on('close', () => views[name].clients.delete(ws));
    greet(ws, name);
  });
});
setInterval(() => { for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); } }, 30e3).unref();

let last = 0, usable = false;
function second() {
  const set = (s) => { if (conn.state !== s) { conn.state = s; conn.since = Date.now(); console.log(`[feed] ${s}`); } };
  set(Date.now() - last < QUIET ? 'connected' : 'waiting');
  const d = state.drain({ ...conn });
  for (const ws of views.full.clients) if (ws.end < Date.now()) ws.close(4001, 'session ended');
  for (const n in views) {
    const v = views[n];
    if (!v.clients.size && !v.base) continue;
    if (Date.now() - v.at > 25e3 && !v.clients.size) { v.base = null; v.since = []; continue; }
    const buf = pack(d[n]);
    if (v.base && Date.now() - v.at <= 20e3) v.since.push(buf); else { v.base = null; v.since = []; }
    for (const ws of v.clients) send(ws, buf);
  }
  if (ladd.usable() !== usable) { usable = ladd.usable(); console.log(`[ladd] ${usable ? 'list in use' : 'NO CURRENT LIST: the public sees no flights'}`); refresh(); }
}

ladd.reload();
const from = await state.load() || Date.now() - 30 * 60e3;
const begun = Date.now();
const stop = follow(SPOOL, from, (xml, props, t) => { last = Math.max(last, t); state.ingest(xml, props, t); }, { onCaughtUp: ready });
server.listen(PORT, HOST, () => console.log(`[http] listening on ${HOST}:${PORT}`));

/** Viewers are let in when the backlog has been read. */
function ready() {
  state.resetTick(); conn.state = 'waiting';
  console.log(`[state] ready after ${((Date.now() - begun) / 1000).toFixed(0)} s with ${state.flights.size} flights`);
  usable = ladd.usable(); setInterval(second, 1000);
  setInterval(() => { if (ladd.reload()) { state.relist(); refresh(); } }, 60e3);
  let saving = false;
  setInterval(async () => { if (saving) return; saving = true; try { await state.save(); } catch (e) { console.error('[state]', e.message); } saving = false; }, 300e3);
}

let ending = false;
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => {
  if (ending) return; ending = true;
  await stop(); for (const ws of wss.clients) ws.close(1012);
  if (conn.state !== 'starting') try { await state.save(); } catch (e) { console.error('[state]', e.message); }
  process.exit(0);
});
