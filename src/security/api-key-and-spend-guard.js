/**
 * RankHub Pre-Launch Security Hardening — API Key Scope, Prefix/Hash Verification,
 * IP Allowlist, and Atomic Spend-Cap Circuit Breaker.
 */
import crypto from 'node:crypto';

export const ALLOWED_API_SCOPES = Object.freeze(['read', 'run', 'write', 'publish']);

const API_KEY_FORBIDDEN_PREFIXES = [
  '/billing',
  '/account/delete',
  '/account/password',
  '/account/mfa',
  '/projects/purge',
  '/settings/sso',
  '/api/v1/security/readiness',
];

const API_KEY_FORMAT_RE = /^rk_(live|test)_([a-zA-Z0-9_-]{32,128})$/;

export function hashApiKey(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey), 'utf8').digest('hex');
}

export function generateApiKey({ env = 'live' } = {}) {
  const mode = env === 'test' ? 'test' : 'live';
  const secretPart = crypto.randomBytes(32).toString('base64url');
  const fullKey = `rk_${mode}_${secretPart}`;
  return {
    key: fullKey,
    prefix: fullKey.slice(0, 14),
    keyHash: hashApiKey(fullKey),
  };
}

export function verifyApiKeyAccess({
  presentedKey,
  storedRecord,
  requiredScope = 'read',
  routePath = '/',
  clientIp = null,
  nowMs = Date.now(),
}) {
  if (typeof presentedKey !== 'string' || !API_KEY_FORMAT_RE.test(presentedKey.trim())) {
    return { ok: false, code: 'API_KEY_MALFORMED', statusCode: 401 };
  }
  if (!storedRecord || !storedRecord.key_hash || !/^[0-9a-f]{64}$/i.test(storedRecord.key_hash)) {
    return { ok: false, code: 'API_KEY_INVALID', statusCode: 401 };
  }

  const presentedHash = hashApiKey(presentedKey.trim());
  const matches = crypto.timingSafeEqual(
    Buffer.from(presentedHash, 'hex'),
    Buffer.from(storedRecord.key_hash.toLowerCase(), 'hex')
  );
  if (!matches) {
    return { ok: false, code: 'API_KEY_INVALID', statusCode: 401 };
  }

  if (storedRecord.revoked_at) {
    return { ok: false, code: 'API_KEY_REVOKED', statusCode: 401 };
  }
  if (storedRecord.expires_at_ms && Number(storedRecord.expires_at_ms) <= nowMs) {
    return { ok: false, code: 'API_KEY_EXPIRED', statusCode: 401 };
  }

  const normalizedPath = String(routePath || '/').split('?')[0].toLowerCase();
  for (const forbidden of API_KEY_FORBIDDEN_PREFIXES) {
    if (normalizedPath === forbidden || normalizedPath.startsWith(`${forbidden}/`)) {
      return { ok: false, code: 'API_KEY_ROUTE_FORBIDDEN', statusCode: 403 };
    }
  }

  if (Array.isArray(storedRecord.allowed_ips) && storedRecord.allowed_ips.length > 0) {
    const ip = String(clientIp || '').trim();
    if (!ip || !storedRecord.allowed_ips.includes(ip)) {
      return { ok: false, code: 'API_KEY_IP_DENIED', statusCode: 403 };
    }
  }

  const granted = new Set(Array.isArray(storedRecord.scopes) ? storedRecord.scopes : []);
  if (!ALLOWED_API_SCOPES.includes(requiredScope) || !granted.has(requiredScope)) {
    return { ok: false, code: 'API_KEY_INSUFFICIENT_SCOPE', statusCode: 403 };
  }

  return {
    ok: true,
    workspaceId: Number(storedRecord.workspace_id),
    keyId: storedRecord.id,
    scopes: [...granted],
  };
}

export function evaluateSpendCap({
  currentSpendCents,
  requestedCostCents,
  capCents,
}) {
  const current = Number(currentSpendCents);
  const cost = Number(requestedCostCents);
  const cap = Number(capCents);

  if (!Number.isSafeInteger(current) || current < 0) {
    return { allowed: false, code: 'SPEND_INVALID_STATE' };
  }
  if (!Number.isSafeInteger(cost) || cost < 0) {
    return { allowed: false, code: 'SPEND_INVALID_COST' };
  }
  if (cap === null || cap === undefined || Number.isNaN(cap) || cap <= 0) {
    return { allowed: false, code: 'SPEND_CAP_NOT_SET' };
  }
  if (current + cost > cap) {
    return {
      allowed: false,
      code: 'SPEND_CAP_EXCEEDED',
      remainingCents: Math.max(0, cap - current),
      capCents: cap,
    };
  }
  return {
    allowed: true,
    nextSpendCents: current + cost,
    remainingCents: cap - (current + cost),
    capCents: cap,
  };
}
