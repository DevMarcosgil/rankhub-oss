/**
 * RankHub Pre-Launch Security Hardening — OAuth2 / OIDC SSO Security Guards.
 */
import crypto from 'node:crypto';

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function isRegisteredRedirectUri(candidate, registeredUris = [], { allowLocalhostHttp = false } = {}) {
  if (typeof candidate !== 'string' || !candidate.trim() || !Array.isArray(registeredUris)) return false;
  let parsed;
  try {
    parsed = new URL(candidate.trim());
  } catch {
    return false;
  }
  if (parsed.hash) return false;
  const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !(allowLocalhostHttp && isLocal && parsed.protocol === 'http:')) {
    return false;
  }

  const normalized = parsed.toString();
  for (const reg of registeredUris) {
    try {
      const regUrl = new URL(String(reg).trim()).toString();
      if (regUrl === normalized) return true;
    } catch {
      // skip invalid registered URI
    }
  }
  return false;
}

export function generatePkcePair() {
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier, 'ascii').digest());
  return { verifier, challenge, method: 'S256' };
}

export function verifyPkceChallenge(verifier, expectedChallenge) {
  if (typeof verifier !== 'string' || verifier.length < 43 || verifier.length > 128) return false;
  if (typeof expectedChallenge !== 'string' || !expectedChallenge) return false;
  const computed = b64url(crypto.createHash('sha256').update(verifier, 'ascii').digest());
  const a = Buffer.from(computed, 'utf8');
  const b = Buffer.from(expectedChallenge, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function issueOAuthStateCookie({ secret, nextPath = '/overview', ttlMs = 10 * 60 * 1000, nowMs = Date.now() }) {
  if (!secret || secret.length < 32) throw new Error('OAuth state secret must be >= 32 characters.');
  const state = b64url(crypto.randomBytes(24));
  const nonce = b64url(crypto.randomBytes(24));
  const pkce = generatePkcePair();
  const payload = { state, nonce, verifier: pkce.verifier, next: nextPath, exp: nowMs + ttlMs };
  const encoded = b64url(JSON.stringify(payload));
  const sig = b64url(crypto.createHmac('sha256', secret).update(encoded).digest());
  return {
    state,
    nonce,
    codeChallenge: pkce.challenge,
    codeChallengeMethod: pkce.method,
    cookieValue: `${encoded}.${sig}`,
  };
}

export function verifyOAuthStateCallback({ cookieValue, returnedState, secret, nowMs = Date.now() }) {
  if (!cookieValue || !returnedState || !secret) return { ok: false, reason: 'missing_params' };
  const parts = String(cookieValue).split('.');
  if (parts.length !== 2) return { ok: false, reason: 'malformed_cookie' };

  const [encoded, sig] = parts;
  const expectedSig = b64url(crypto.createHmac('sha256', secret).update(encoded).digest());
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'invalid_signature' };
  }

  let payload;
  try {
    const pad = encoded.length % 4 === 0 ? '' : '='.repeat(4 - (encoded.length % 4));
    payload = JSON.parse(Buffer.from(encoded.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64').toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }

  if (!Number.isFinite(payload?.exp) || payload.exp <= nowMs) {
    return { ok: false, reason: 'state_expired' };
  }

  const sA = Buffer.from(String(returnedState), 'utf8');
  const sB = Buffer.from(String(payload.state || ''), 'utf8');
  if (sA.length !== sB.length || !crypto.timingSafeEqual(sA, sB)) {
    return { ok: false, reason: 'state_mismatch' };
  }

  return { ok: true, nonce: payload.nonce, verifier: payload.verifier, next: payload.next };
}

export function validateOidcIdTokenClaims({
  claims,
  expectedIssuer,
  expectedAudience,
  expectedNonce,
  nowSec = Math.floor(Date.now() / 1000),
  clockSkewSec = 60,
}) {
  if (!claims || typeof claims !== 'object') return { ok: false, reason: 'missing_claims' };
  if (claims.iss !== expectedIssuer) return { ok: false, reason: 'issuer_mismatch' };

  const audList = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audList.includes(expectedAudience)) return { ok: false, reason: 'audience_mismatch' };

  if (!Number.isFinite(claims.exp) || claims.exp <= nowSec - clockSkewSec) {
    return { ok: false, reason: 'token_expired' };
  }
  if (claims.nbf !== undefined && claims.nbf > nowSec + clockSkewSec) {
    return { ok: false, reason: 'token_not_yet_valid' };
  }
  if (expectedNonce && claims.nonce !== expectedNonce) {
    return { ok: false, reason: 'nonce_mismatch' };
  }
  if (claims.email_verified !== true) {
    return { ok: false, reason: 'email_not_verified' };
  }
  if (typeof claims.email !== 'string' || !claims.email.includes('@')) {
    return { ok: false, reason: 'missing_email' };
  }

  return { ok: true, email: claims.email.trim().toLowerCase(), sub: String(claims.sub || '') };
}
