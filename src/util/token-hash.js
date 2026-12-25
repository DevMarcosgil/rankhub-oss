// src/util/token-hash.js - the ONE place a public share token becomes the value the database stores.
// Every public link (bid, tour, site audit, photo galleries, portals, proposals, reports, ...) is a random token that
// is shown once, when the link is made. Only its SHA-256 (64 lowercase hex) is stored, so a database read, a backup or
// a log line never yields a working link. Lookups hash the incoming token and match the indexed token_hash column.
// MySQL/MariaDB SHA2(token, 256) returns the same lowercase hex, which is how migration 253 backfilled older links.
import crypto from 'node:crypto';

export const hashToken = (token) => crypto.createHash('sha256').update(String(token ?? ''), 'utf8').digest('hex');
// The last 6 characters, kept so the owner's list can tell links apart without holding a working token.
export const tokenHint = (token) => String(token ?? '').slice(-6);
// 32 hex characters (128 bits): the legacy link shape that the route patterns and the log redactor already accept.
export const newHexToken = () => crypto.randomBytes(16).toString('hex');
// 43 base64url characters (256 bits): the shape the newer lanes use.
export const newUrlToken = () => crypto.randomBytes(32).toString('base64url');
