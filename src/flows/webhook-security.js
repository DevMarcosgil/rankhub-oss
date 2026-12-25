// Timing-Safe HMAC-SHA256 Inbound Webhook Signature Verifier with Replay Protection
// Uses crypto.timingSafeEqual and a configurable timestamp skew window (default 300s).

import crypto from 'node:crypto';

export function signWebhookPayload({ secret, rawBody, timestampSec = Math.floor(Date.now() / 1000) }) {
  const ts = Number(timestampSec);
  const msg = `${ts}.${typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody ?? {})}`;
  const sig = crypto.createHmac('sha256', String(secret)).update(msg).digest('hex');
  return { timestamp: String(ts), signature: `sha256=${sig}` };
}

export function verifyWebhookSignature({ secret, rawBody, signatureHeader, timestampHeader, maxSkewSeconds = 300, nowSec = Math.floor(Date.now() / 1000) }) {
  if (!secret) return { valid: false, reason: 'missing_secret' };
  if (!signatureHeader || !timestampHeader) return { valid: false, reason: 'missing_signature_headers' };

  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > maxSkewSeconds) {
    return { valid: false, reason: 'timestamp_outside_replay_window' };
  }

  const provided = String(signatureHeader).replace(/^sha256=/i, '').trim();
  const msg = `${ts}.${typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody ?? {})}`;
  const expected = crypto.createHmac('sha256', String(secret)).update(msg).digest('hex');

  const a = Buffer.from(provided, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || a.length === 0) {
    return { valid: false, reason: 'signature_length_mismatch' };
  }
  const ok = crypto.timingSafeEqual(a, b);
  return ok ? { valid: true } : { valid: false, reason: 'signature_mismatch' };
}
