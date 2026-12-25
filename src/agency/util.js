// Shared helpers for the agency / SaaS / marketplace lane (GHL parity wave 2, lane 15). Pure functions only: validators,
// token minting and the small error type the routes turn into a status code.
import crypto from 'node:crypto';

export class AgencyError extends Error {
  constructor(status, message, code = 'bad_request') { super(message); this.status = status; this.code = code; this.agency = true; }
}
export const fail = (status, message, code) => { throw new AgencyError(status, message, code); };

export const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
export const randomToken = (prefix, bytes = 32) => `${prefix}${crypto.randomBytes(bytes).toString('base64url')}`;
export const tokenEquals = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// Printable text with no control characters, trimmed and length-capped. Empty after cleaning is allowed unless required.
export function cleanText(value, max, { required = false, label = 'Value' } = {}) {
  const s = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  if (required && !s) fail(400, `${label} is required.`);
  return s;
}

export function hexColor(value, { label = 'Colour', allowEmpty = true } = {}) {
  const s = String(value ?? '').trim();
  if (!s) { if (allowEmpty) return ''; fail(400, `${label} is required.`); }
  if (!/^#[0-9a-fA-F]{6}$/.test(s)) fail(400, `${label} must look like #1a2b3c.`);
  return s.toLowerCase();
}

// https URL, no credentials, no whitespace, no script. localhost over http is allowed only when allowLocalHttp (OAuth redirects).
export function safeUrl(value, { label = 'URL', max = 500, allowEmpty = true, allowLocalHttp = false } = {}) {
  const s = String(value ?? '').trim();
  if (!s) { if (allowEmpty) return ''; fail(400, `${label} is required.`); }
  if (s.length > max || /[\s\u0000-\u001f]/.test(s)) fail(400, `${label} is not a valid URL.`);
  let u;
  try { u = new URL(s); } catch { fail(400, `${label} is not a valid URL.`); }
  if (u.username || u.password) fail(400, `${label} must not carry a user name or password.`);
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  if (u.protocol === 'https:') return s;
  if (u.protocol === 'http:' && allowLocalHttp && local) return s;
  return fail(400, `${label} must start with https://.`);
}

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// A public hostname the workspace can prove it owns. No IPs, no single labels, no scheme or path.
export function hostname(value, { label = 'Domain', blocked = [] } = {}) {
  const s = String(value ?? '').trim().toLowerCase().replace(/\.$/, '');
  if (!s || s.length > 190) fail(400, `${label} is required.`);
  const parts = s.split('.');
  if (parts.length < 2 || !parts.every((p) => LABEL.test(p)) || /^\d+$/.test(parts[parts.length - 1])) fail(400, `${label} must be a host name like app.example.com.`);
  if (blocked.some((b) => b && (s === b || s.endsWith(`.${b}`)))) fail(400, `${label} cannot be a RankHub address.`);
  return s;
}

export function cents(value, { label = 'Amount', min = 0, max = 100_000_000, allowNull = false } = {}) {
  if (value === null || value === undefined || value === '') { if (allowNull) return null; fail(400, `${label} is required.`); }
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) fail(400, `${label} must be a whole number of cents between ${min} and ${max}.`);
  return n;
}

// Dollars typed in a form ("49.50") to integer cents, without float drift.
export function dollarsToCents(value, opts = {}) {
  const s = String(value ?? '').trim().replace(/^\$/, '');
  if (!s) return cents('', opts);
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(s)) fail(400, `${opts.label || 'Amount'} must be dollars like 49 or 49.50.`);
  const [d, c = ''] = s.split('.');
  return cents(Number(d) * 100 + Number(c.padEnd(2, '0')), opts);
}

export function pct(value, { label = 'Percent', min = 0, max = 1000, allowNull = false } = {}) {
  if (value === null || value === undefined || value === '') { if (allowNull) return null; fail(400, `${label} is required.`); }
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) fail(400, `${label} must be a number between ${min} and ${max}.`);
  return Math.round(n * 100) / 100;
}

export function positiveInt(value, label = 'Id') {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) fail(400, `${label} is not valid.`);
  return n;
}

export function periodOf(date = new Date()) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}
export function validPeriod(value) {
  const s = String(value ?? '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(s)) fail(400, 'Period must look like 2026-10.');
  return s;
}
export function periodBounds(period) {
  const [y, m] = validPeriod(period).split('-').map(Number);
  return { start: new Date(Date.UTC(y, m - 1, 1)), end: new Date(Date.UTC(y, m, 1)) };
}
