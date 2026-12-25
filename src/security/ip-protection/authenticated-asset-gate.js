/**
 * authenticated-asset-gate.js
 * Partitions static JS/CSS assets so proprietary application scripts require
 * an authenticated session and same-origin browser fetch headers.
 */

const DEFAULT_PUBLIC_ALLOWLIST = [
  /^\/public\/(?:img|images|fonts|icons|favicon)\//i,
  /^\/public\/js\/(?:login|auth|public|portal|guest|vendor-public)[^/]*\.m?js$/i,
  /^\/public\/css\/(?:login|auth|public|portal|reset|tokens)[^/]*\.css$/i,
  /^\/favicon\.ico$/i,
  /^\/robots\.txt$/i,
];

const PROTECTED_ASSET_PREFIXES = [
  /^\/public\/js\//i,
  /^\/public\/css\//i,
  /^\/assets\/js\//i,
];

export function classifyAssetAccess(rawPath, extraAllowlist = []) {
  if (typeof rawPath !== 'string' || !rawPath) {
    return { isProtectedAsset: false, isPublicAllowed: true };
  }
  const clean = rawPath.split('?')[0].split('#')[0];
  const isAsset = PROTECTED_ASSET_PREFIXES.some((re) => re.test(clean));
  if (!isAsset) {
    return { isProtectedAsset: false, isPublicAllowed: true };
  }
  const allowlist = extraAllowlist.length
    ? [...DEFAULT_PUBLIC_ALLOWLIST, ...extraAllowlist]
    : DEFAULT_PUBLIC_ALLOWLIST;
  const isPublicAllowed = allowlist.some((re) => re.test(clean));
  return { isProtectedAsset: !isPublicAllowed, isPublicAllowed };
}

export function checkSameSiteAssetFetch(headers = {}) {
  const secFetchSite = String(headers['sec-fetch-site'] || '').toLowerCase().trim();
  if (secFetchSite && secFetchSite === 'cross-site') {
    return { allowed: false, reason: 'cross_site_asset_fetch_blocked' };
  }
  return { allowed: true, reason: null };
}

export function createAuthenticatedAssetGateMiddleware(options = {}) {
  const enabled = Boolean(options.enabled);
  const extraAllowlist = Array.isArray(options.extraPublicAllowlist) ? options.extraPublicAllowlist : [];
  const onBlocked = typeof options.onBlocked === 'function' ? options.onBlocked : null;

  return function authenticatedAssetGate(req, res, next) {
    if (!enabled) return next();

    const reqPath = req.originalUrl || req.url || req.path || '';
    const { isProtectedAsset } = classifyAssetAccess(reqPath, extraAllowlist);
    if (!isProtectedAsset) return next();

    const fetchCheck = checkSameSiteAssetFetch(req.headers || {});
    if (!fetchCheck.allowed) {
      if (onBlocked) {
        try { onBlocked({ path: reqPath, reason: fetchCheck.reason }, req); } catch {}
      }
      return res.status(403).json({ error: 'Cross-site asset access denied', code: 'XSSI_BLOCKED' });
    }

    const isAuthenticated = Boolean(req.user || req.session?.userId || req.headers?.authorization);
    if (!isAuthenticated) {
      if (onBlocked) {
        try { onBlocked({ path: reqPath, reason: 'unauthenticated_proprietary_asset' }, req); } catch {}
      }
      if (typeof res.setHeader === 'function') {
        res.setHeader('Cache-Control', 'no-store');
      }
      return res.status(401).json({ error: 'Authentication required', code: 'AUTH_REQUIRED' });
    }

    if (typeof res.setHeader === 'function') {
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      res.setHeader('Vary', 'Cookie, Authorization');
    }
    return next();
  };
}
