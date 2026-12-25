// Webhook signature check in Stripe's scheme (header `t=<unix>,v1=<hex>[,v1=<hex>]`, signed text `<t>.<raw body>`, HMAC-SHA256
// with the endpoint secret). Pure: no network, no database. The raw body must be the exact bytes the sender posted. A
// timestamp older (or newer) than the tolerance is refused so a captured request cannot be replayed later.
import crypto from 'node:crypto';

export class ProcessorError extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; this.statusCode = extra.statusCode || 400; Object.assign(this, extra); }
}
export const TOLERANCE_SECONDS = 300;

const textOf = (body) => (Buffer.isBuffer(body) ? body.toString('utf8') : String(body));

export function signPayload(rawBody, secret, timestamp = Math.floor(Date.now() / 1000)) {
  const sig = crypto.createHmac('sha256', String(secret)).update(`${timestamp}.${textOf(rawBody)}`, 'utf8').digest('hex');
  return `t=${timestamp},v1=${sig}`;
}
export function verifySignature(rawBody, header, secret, { now = Date.now(), toleranceSeconds = TOLERANCE_SECONDS } = {}) {
  if (!secret) throw new ProcessorError('no_secret', 'No webhook secret is saved for this project', { statusCode: 400 });
  const parts = String(header || '').split(',').map((p) => p.trim()).filter(Boolean);
  let t = null; const sigs = [];
  for (const p of parts) {
    const i = p.indexOf('=');
    if (i < 0) continue;
    const k = p.slice(0, i); const v = p.slice(i + 1);
    if (k === 't') t = v; else if (k === 'v1') sigs.push(v);
  }
  if (!/^\d{1,12}$/.test(String(t)) || !sigs.length) throw new ProcessorError('bad_signature', 'Signature header is missing or malformed');
  if (Math.abs(Math.floor(now / 1000) - Number(t)) > toleranceSeconds) throw new ProcessorError('stale_signature', 'Signature timestamp is outside the allowed window');
  const want = crypto.createHmac('sha256', String(secret)).update(`${t}.${textOf(rawBody)}`, 'utf8').digest();
  const match = sigs.some((s) => {
    if (!/^[a-f0-9]{64}$/i.test(s)) return false;
    const got = Buffer.from(s, 'hex');
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  });
  if (!match) throw new ProcessorError('bad_signature', 'Signature does not match');
  return true;
}
