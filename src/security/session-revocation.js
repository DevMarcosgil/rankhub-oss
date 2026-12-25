/**
 * RankHub Pre-Launch Security Hardening — Revocable Session Tokens & Progressive Brute-Force Lockout.
 */
import crypto from 'node:crypto';

function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export function issueSessionToken({ uid, wid, secret, ttlMs = 7 * 24 * 60 * 60 * 1000, nowMs = Date.now(), mfa = false }) {
  if (!secret || typeof secret !== 'string' || secret.length < 32) {
    throw new Error('Session signing secret must be at least 32 characters.');
  }
  const jti = crypto.randomBytes(16).toString('hex');
  const payload = {
    uid: Number(uid),
    wid: Number(wid),
    iat: nowMs,
    exp: nowMs + ttlMs,
    jti,
    mfa: Boolean(mfa),
  };
  const encoded = b64urlEncode(JSON.stringify(payload));
  const sig = b64urlEncode(crypto.createHmac('sha256', secret).update(encoded).digest());
  return { token: `${encoded}.${sig}`, jti, jtiHash: sha256Hex(jti), payload };
}

export async function verifySessionToken({ token, secret, nowMs = Date.now(), isRevoked = null }) {
  if (!token || typeof token !== 'string' || !secret || typeof secret !== 'string') {
    return { ok: false, reason: 'missing_token_or_secret' };
  }
  const parts = token.split('.');
  if (parts.length !== 2) return { ok: false, reason: 'malformed_token' };

  const [encoded, providedSig] = parts;
  const expectedSig = b64urlEncode(crypto.createHmac('sha256', secret).update(encoded).digest());
  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'invalid_signature' };
  }

  let payload;
  try {
    payload = JSON.parse(b64urlDecode(encoded).toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }

  if (!Number.isSafeInteger(payload?.uid) || !Number.isSafeInteger(payload?.wid) || !Number.isFinite(payload?.exp)) {
    return { ok: false, reason: 'invalid_claims' };
  }
  if (payload.exp <= nowMs) {
    return { ok: false, reason: 'expired' };
  }
  if (payload.iat && payload.iat > nowMs + 60_000) {
    return { ok: false, reason: 'future_issued' };
  }

  const jtiHash = payload.jti ? sha256Hex(payload.jti) : null;
  if (typeof isRevoked === 'function') {
    const revoked = await isRevoked({
      uid: payload.uid,
      wid: payload.wid,
      jtiHash,
      iatMs: Number(payload.iat || 0),
    });
    if (revoked) {
      return { ok: false, reason: 'revoked' };
    }
  }

  return { ok: true, payload, jtiHash };
}

export function createLockoutTracker({
  hmacKey,
  maxAttempts = 5,
  windowMs = 15 * 60 * 1000,
  baseLockMs = 5 * 60 * 1000,
  maxLockMs = 60 * 60 * 1000,
} = {}) {
  const key = hmacKey || crypto.randomBytes(32).toString('hex');
  const store = new Map();

  const hashId = (identifier, scope = 'login') =>
    crypto.createHmac('sha256', key).update(`${scope}:${String(identifier).trim().toLowerCase()}`).digest('hex');

  return {
    hashIdentifier: hashId,

    check(identifier, scope = 'login', nowMs = Date.now()) {
      const h = hashId(identifier, scope);
      const rec = store.get(h);
      if (!rec) return { locked: false, remainingMs: 0, attempts: 0 };
      if (rec.lockedUntilMs && rec.lockedUntilMs > nowMs) {
        return { locked: true, remainingMs: rec.lockedUntilMs - nowMs, attempts: rec.failedCount };
      }
      if (nowMs - rec.firstFailedAtMs > windowMs) {
        store.delete(h);
        return { locked: false, remainingMs: 0, attempts: 0 };
      }
      return { locked: false, remainingMs: 0, attempts: rec.failedCount };
    },

    recordFailure(identifier, scope = 'login', nowMs = Date.now()) {
      const h = hashId(identifier, scope);
      let rec = store.get(h);
      if (!rec || (nowMs - rec.firstFailedAtMs > windowMs && (!rec.lockedUntilMs || rec.lockedUntilMs <= nowMs))) {
        rec = { failedCount: 0, firstFailedAtMs: nowMs, lockedUntilMs: null };
      }
      rec.failedCount += 1;
      if (rec.failedCount >= maxAttempts) {
        const exponent = Math.min(rec.failedCount - maxAttempts, 4);
        const lockDuration = Math.min(baseLockMs * (2 ** exponent), maxLockMs);
        rec.lockedUntilMs = nowMs + lockDuration;
      }
      store.set(h, rec);
      return {
        locked: Boolean(rec.lockedUntilMs && rec.lockedUntilMs > nowMs),
        lockedUntilMs: rec.lockedUntilMs,
        failedCount: rec.failedCount,
      };
    },

    reset(identifier, scope = 'login') {
      store.delete(hashId(identifier, scope));
    },
  };
}
