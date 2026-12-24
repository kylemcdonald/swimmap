// Reads a password from standard input and prints the line for /etc/swimmap/map.env.
import crypto from 'node:crypto';
import fs from 'node:fs';
const p = fs.readFileSync(0, 'utf8').replace(/\r?\n$/, ''), salt = crypto.randomBytes(16);
if (p.length < 12) { console.error('use at least 12 characters'); process.exit(1); }
console.log(`PASSWORD_HASH=${salt.toString('hex')}:${crypto.scryptSync(p, salt, 32).toString('hex')}`);
