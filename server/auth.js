// The password for flights on the LADD list. PASSWORD_HASH is made by scripts/hash-password.mjs.
// A correct password gives a signed cookie; nothing about sessions is stored on the server.
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);
const HOURS = 12, NAME = '__Host-swimmap';
const [salt, hash] = (process.env.PASSWORD_HASH || '').split(':').map((x) => Buffer.from(x, 'hex'));
const secret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const mac = (s) => crypto.createHmac('sha256', secret).update(`${process.env.PASSWORD_HASH}.${s}`).digest('hex'); // a new password ends all sessions
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);

/** When the session of this request ends (ms), or 0 when there is none. */
export function session(req, now = Date.now()) {
  const m = new RegExp(`(?:^|;\\s*)${NAME}=(\\d+)\\.([0-9a-f]{64})(?:;|$)`).exec(req.headers.cookie || '');
  return m && +m[1] > now && same(Buffer.from(m[2]), Buffer.from(mac(m[1]))) ? +m[1] : 0;
}
const cookie = (v, age) => `${NAME}=${v}; Path=/; Max-Age=${age}; HttpOnly; Secure; SameSite=Strict`;
export const start = (now = Date.now()) => { const end = String(now + HOURS * 3600e3); return cookie(`${end}.${mac(end)}`, HOURS * 3600); };
export const end = () => cookie('', 0);

// At most 8 wrong passwords per address, and 100 from all, in ten minutes.
const WINDOW = 600e3; let wrong = [], busy = 0;
/** 'ok', 'wrong', or 'wait'. */
export async function check(password, who, now = Date.now()) {
  wrong = wrong.filter((w) => now - w.t < WINDOW);
  if (busy > 4 || wrong.length >= 100 || wrong.filter((w) => w.who === who).length >= 8) return 'wait';
  const w = { t: now, who }; wrong.push(w); busy++; // counted before the check, so that parallel guesses count too
  try {
    if (!hash?.length || typeof password !== 'string' || password.length > 200) return 'wrong';
    if (!same(await scrypt(password, salt, 32), hash)) return 'wrong';
    wrong = wrong.filter((x) => x !== w);
    return 'ok';
  } finally { busy--; }
}
