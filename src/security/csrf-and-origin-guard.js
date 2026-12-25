/**
 * RankHub Pre-Launch Security Hardening — Defense-in-Depth CSRF & Fetch Metadata Guard.
 */
import crypto from 'node:crypto';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function generateCsrfToken() {
  return crypto.randomBytes(32).toString('base64url');
}

export function verifyCsrfRequest({
  method,
  headers = {},
  cookieToken,
  presentedToken,
  expectedOrigin = null,
}) {
  const m = String(method || 'GET').toUpperCase();
  if (SAFE_METHODS.has(m)) {
    return { ok: true, skipped: 'safe_method' };
  }

  const fetchSite = String(headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (fetchSite === 'cross-site') {
    return { ok: false, code: 'CSRF_CROSS_SITE_FETCH' };
  }

  const origin = String(headers.origin || '').trim();
  if (expectedOrigin && origin && origin.toLowerCase() !== String(expectedOrigin).trim().toLowerCase()) {
    return { ok: false, code: 'CSRF_ORIGIN_MISMATCH' };
  }

  const c = String(cookieToken || '').trim();
  const p = String(presentedToken || headers['x-csrf-token'] || '').trim();
  if (!c || !p || c.length < 16) {
    return { ok: false, code: 'CSRF_TOKEN_MISSING' };
  }
  const a = Buffer.from(c, 'utf8');
  const b = Buffer.from(p, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, code: 'CSRF_TOKEN_INVALID' };
  }

  return { ok: true };
}
