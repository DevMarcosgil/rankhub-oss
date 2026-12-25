/**
 * forensic-watermark.js
 * Generates non-PII HMAC-SHA256 forensic session watermarks keyed by
 * workspace_id, project_id, and user_id.
 */

import crypto from 'node:crypto';

const DEFAULT_KEY_VERSION = 1;

export function generateForensicWatermark(identity, secret) {
  if (!secret || typeof secret !== 'string' || secret.length < 16) {
    throw new Error('Forensic watermark secret must be at least 16 characters');
  }
  const ws = String(identity?.workspaceId ?? '0');
  const proj = String(identity?.projectId ?? '0');
  const user = String(identity?.userId ?? '0');
  const kv = String(identity?.keyVersion ?? DEFAULT_KEY_VERSION);
  const payload = `v${kv}|ws:${ws}|p:${proj}|u:${user}`;
  return crypto.createHmac('sha256', secret).update(payload).digest('hex').slice(0, 24);
}

export function verifyForensicWatermark(candidateToken, identity, secret) {
  if (typeof candidateToken !== 'string' || candidateToken.length !== 24) {
    return false;
  }
  const expected = generateForensicWatermark(identity, secret);
  return crypto.timingSafeEqual(Buffer.from(candidateToken, 'utf8'), Buffer.from(expected, 'utf8'));
}

export function createForensicWatermarkMiddleware(options = {}) {
  const enabled = Boolean(options.enabled);
  const secret = options.secret || process.env.IP_PROTECTION_WATERMARK_SECRET || '';
  const keyVersion = Number(options.keyVersion || DEFAULT_KEY_VERSION);

  return function forensicWatermark(req, res, next) {
    if (!enabled || !secret || secret.length < 16) return next();

    const userId = req.user?.id || req.session?.userId;
    if (!userId) return next();

    const workspaceId = req.workspaceId || req.user?.workspaceId || 0;
    const projectId = req.projectId || req.user?.projectId || 0;
    const token = generateForensicWatermark({ workspaceId, projectId, userId, keyVersion }, secret);

    if (typeof res.setHeader === 'function') {
      res.setHeader('X-RankHub-Build-Ref', `rh-${keyVersion}-${token}`);
    }
    if (res.locals && typeof res.locals === 'object') {
      res.locals.ipWatermarkToken = `rh-${keyVersion}-${token}`;
    }
    return next();
  };
}
