/**
 * signed-asset-url.js
 * Short-lived HMAC-SHA256 signed URLs bound to workspace_id, project_id, user_id, and assetPath.
 */

import crypto from 'node:crypto';

const DEFAULT_TTL_SECONDS = 300;
const MAX_TTL_SECONDS = 3600;

export function signProtectedAssetUrl(params, secret) {
  if (!secret || typeof secret !== 'string' || secret.length < 16) {
    throw new Error('Signed asset URL secret must be at least 16 characters');
  }
  const cleanPath = String(params.assetPath || '').split('?')[0].split('#')[0];
  if (!cleanPath.startsWith('/')) {
    throw new Error('assetPath must start with /');
  }
  const ttl = Math.min(Math.max(Number(params.ttlSeconds || DEFAULT_TTL_SECONDS), 30), MAX_TTL_SECONDS);
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const expiresAt = nowSec + ttl;
  const ws = String(params.workspaceId ?? '0');
  const proj = String(params.projectId ?? '0');
  const uid = String(params.userId ?? '0');

  const canonical = `v1|${cleanPath}|ws:${ws}|p:${proj}|u:${uid}|exp:${expiresAt}`;
  const signature = crypto.createHmac('sha256', secret).update(canonical).digest('hex');
  return { url: `${cleanPath}?exp=${expiresAt}&sig=${signature}`, expiresAt, signature };
}

export function verifyProtectedAssetUrl(params, secret) {
  if (!secret || typeof secret !== 'string' || secret.length < 16) {
    return { valid: false, reason: 'missing_signing_secret' };
  }
  const cleanPath = String(params.assetPath || '').split('?')[0].split('#')[0];
  const exp = Number(params.expiresAt);
  const sig = String(params.signature || '');
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);

  if (!Number.isFinite(exp) || exp <= 0) return { valid: false, reason: 'invalid_expiry' };
  if (nowSec > exp) return { valid: false, reason: 'signature_expired' };
  if (!/^[a-f0-9]{64}$/i.test(sig)) return { valid: false, reason: 'malformed_signature' };

  const ws = String(params.workspaceId ?? '0');
  const proj = String(params.projectId ?? '0');
  const uid = String(params.userId ?? '0');
  const canonical = `v1|${cleanPath}|ws:${ws}|p:${proj}|u:${uid}|exp:${exp}`;
  const expected = crypto.createHmac('sha256', secret).update(canonical).digest('hex');

  const ok = crypto.timingSafeEqual(Buffer.from(sig.toLowerCase(), 'utf8'), Buffer.from(expected, 'utf8'));
  return ok ? { valid: true, reason: null } : { valid: false, reason: 'signature_mismatch' };
}

export function createSignedAssetUrlMiddleware(options = {}) {
  const enabled = Boolean(options.enabled);
  const secret = options.secret || process.env.IP_PROTECTION_SIGNING_SECRET || '';

  return function signedAssetUrlGuard(req, res, next) {
    if (!enabled) return next();
    const userId = req.user?.id || req.session?.userId;
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required', code: 'AUTH_REQUIRED' });
    }
    const workspaceId = req.workspaceId || req.user?.workspaceId || 0;
    const projectId = req.projectId || req.user?.projectId || 0;
    const assetPath = req.path || (req.originalUrl || '').split('?')[0];
    const check = verifyProtectedAssetUrl({
      assetPath,
      expiresAt: req.query?.exp,
      signature: req.query?.sig,
      workspaceId,
      projectId,
      userId,
    }, secret);

    if (!check.valid) {
      return res.status(403).json({ error: 'Invalid or expired asset link', code: 'SIGNED_URL_INVALID' });
    }
    if (typeof res.setHeader === 'function') {
      res.setHeader('Cache-Control', 'private, no-store');
    }
    return next();
  };
}
