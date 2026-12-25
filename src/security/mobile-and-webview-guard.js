// src/security/mobile-and-webview-guard.js
// Defensive guard for Capacitor 8 iOS app (mobile/capacitor.config.ts, views/mobile/boot.js, src/native.js, src/crm/push.js).
// Prevents WKWebView bridge exposure to untrusted origins, deep-link/Universal Link open redirects,
// malformed APNs device tokens, and cross-workspace push notification leakage on shared field devices.
// Node 22 ESM, zero external deps.

export const DEFAULT_ALLOWED_APP_HOSTS = Object.freeze([
  'ops.example.com',
  'app.ops.example.com',
  'verticalagent.app',
  'app.verticalagent.app',
]);

export const NATIVE_UA_RE = /\bRankHubApp\/(\d{1,3}(?:\.\d{1,3}){0,2})\b/;
const APNS_TOKEN_RE = /^[a-fA-F0-9]{64,200}$/;

export function isAllowedWebViewOrigin(rawUrl, { allowedHosts = DEFAULT_ALLOWED_APP_HOSTS, allowLocalhost = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return { ok: false, reason: 'Empty URL' };
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'Malformed URL' };
  }
  const host = parsed.hostname.toLowerCase();
  if (allowLocalhost && (host === 'localhost' || host === '127.0.0.1') && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    return { ok: true, origin: parsed.origin, host };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: `Disallowed protocol: ${parsed.protocol}` };
  }
  const allowed = allowedHosts.map((h) => String(h || '').trim().toLowerCase()).filter(Boolean);
  if (!allowed.includes(host)) {
    return { ok: false, reason: `Host "${host}" is not allowed inside the Capacitor WKWebView bridge` };
  }
  return { ok: true, origin: parsed.origin, host };
}

export function sanitizeMobileDeepLink(rawUrl, {
  allowedHosts = DEFAULT_ALLOWED_APP_HOSTS,
  allowedSchemes = ['https:', 'rankhub:'],
  allowedPathPrefixes = ['/field', '/ros', '/jobs', '/today', '/messages', '/account'],
  fallbackPath = '/field',
} = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, safePath: fallbackPath, reason: 'Empty deep link' };
  }
  const trimmed = rawUrl.trim();
  const lower = trimmed.toLowerCase();
  if (
    /[\r\n\0]/.test(trimmed) ||
    trimmed.startsWith('//') ||
    trimmed.includes('..') ||
    lower.includes('%2e%2e') ||
    trimmed.includes('\\') ||
    lower.includes('%5c')
  ) {
    return { ok: false, safePath: fallbackPath, reason: 'Control characters, traversal, or protocol-relative URL rejected' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, safePath: fallbackPath, reason: 'Malformed deep link URL' };
  }
  if (!allowedSchemes.includes(parsed.protocol)) {
    return { ok: false, safePath: fallbackPath, reason: `Disallowed deep link scheme: ${parsed.protocol}` };
  }
  if (parsed.protocol === 'https:') {
    const host = parsed.hostname.toLowerCase();
    const allowed = allowedHosts.map((h) => h.toLowerCase());
    if (!allowed.includes(host)) {
      return { ok: false, safePath: fallbackPath, reason: `Off-host Universal Link rejected: ${host}` };
    }
  }
  const normalizedPath = parsed.protocol === 'https:'
    ? parsed.pathname
    : `/${parsed.hostname}${parsed.pathname}`.replace(/\/+/g, '/');

  if (normalizedPath.includes('..') || normalizedPath.includes('\\')) {
    return { ok: false, safePath: fallbackPath, reason: 'Path traversal in deep link rejected' };
  }
  const allowedPrefix = allowedPathPrefixes.some((p) => normalizedPath === p || normalizedPath.startsWith(`${p}/`));
  if (!allowedPrefix) {
    return { ok: false, safePath: fallbackPath, reason: `Path "${normalizedPath}" outside allowed deep-link routes` };
  }
  return {
    ok: true,
    safePath: `${normalizedPath}${parsed.search}`,
  };
}

export function validateApnsDeviceToken(token) {
  if (typeof token !== 'string') return { ok: false, error: 'Device token must be a string' };
  const cleaned = token.trim();
  if (!APNS_TOKEN_RE.test(cleaned)) {
    return { ok: false, error: 'Invalid APNs device token format (expected 64-200 hex chars)' };
  }
  return { ok: true, token: cleaned.toLowerCase() };
}

export function bindDeviceTokenToWorkspace({ token, userId, workspaceId } = {}) {
  const tokenRes = validateApnsDeviceToken(token);
  if (!tokenRes.ok) return tokenRes;
  const uid = Number(userId);
  const wid = Number(workspaceId);
  if (!Number.isInteger(uid) || uid <= 0 || !Number.isInteger(wid) || wid <= 0) {
    return { ok: false, error: 'userId and workspaceId must be positive integers' };
  }
  return {
    ok: true,
    token: tokenRes.token,
    operations: [
      { action: 'detach_other_bindings', where: { deviceToken: tokenRes.token, notWorkspaceId: wid } },
      { action: 'upsert_binding', values: { deviceToken: tokenRes.token, userId: uid, workspaceId: wid } },
    ],
  };
}

export function parseNativeAppUserAgent(ua) {
  if (typeof ua !== 'string') return { isNative: false, version: null, securityBoundary: false };
  const match = ua.match(NATIVE_UA_RE);
  if (!match) return { isNative: false, version: null, securityBoundary: false };
  return { isNative: true, version: match[1], securityBoundary: false };
}
