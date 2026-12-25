/**
 * api-anti-scraping-guard.js
 * Caps bulk pagination, blocks debug/introspection flags, and throttles
 * sequential entity-ID enumeration on /api/.../:id routes.
 */

const BLOCKED_QUERY_FLAGS = new Set([
  'debug', 'trace', 'explain', 'raw', 'dump', 'stack', '__proto__', 'constructor', 'prototype',
]);

const PAGINATION_KEYS = ['limit', 'pagesize', 'page_size', 'per_page', 'perpage', 'count', 'take'];

export function extractApiEntityPattern(rawPath) {
  if (typeof rawPath !== 'string') return null;
  const clean = rawPath.split('?')[0].split('#')[0];
  if (!clean.startsWith('/api/')) return null;
  const match = clean.match(/^(\/api\/[a-z0-9/_-]+?)\/(\d+)(?:\/|$)/i);
  if (!match) return null;
  return { pattern: `${match[1]}/:id`, entityId: match[2] };
}

export function inspectAndCapApiQuery(query = {}, options = {}) {
  const maxPageSize = Number(options.maxPageSize || 100);
  const blockedFlags = [];
  const cappedKeys = [];

  if (!query || typeof query !== 'object') {
    return { blockedFlags, cappedKeys };
  }

  for (const key of Object.keys(query)) {
    const lower = key.toLowerCase();
    if (BLOCKED_QUERY_FLAGS.has(lower)) {
      blockedFlags.push(key);
      continue;
    }
    if (PAGINATION_KEYS.includes(lower)) {
      const parsed = Number(query[key]);
      if (Number.isFinite(parsed) && parsed > maxPageSize) {
        query[key] = String(maxPageSize);
        cappedKeys.push({ key, original: parsed, cappedTo: maxPageSize });
      }
    }
  }
  return { blockedFlags, cappedKeys };
}

export function createApiAntiScrapingMiddleware(options = {}) {
  const enabled = Boolean(options.enabled);
  const maxPageSize = Number(options.maxPageSize || 100);
  const maxUniqueIdsPerMin = Number(options.maxUniqueIdsPerMin || 40);
  const windowMs = 60_000;
  const buckets = new Map();
  const onViolation = typeof options.onViolation === 'function' ? options.onViolation : null;

  return function apiAntiScrapingGuard(req, res, next) {
    if (!enabled) return next();

    const reqPath = req.originalUrl || req.url || req.path || '';
    if (!reqPath.startsWith('/api/')) return next();

    const { blockedFlags, cappedKeys } = inspectAndCapApiQuery(req.query || {}, { maxPageSize });
    if (blockedFlags.length > 0) {
      if (onViolation) {
        try { onViolation({ type: 'blocked_debug_query', blockedFlags, path: reqPath }, req); } catch {}
      }
      return res.status(400).json({ error: 'Invalid query parameter', code: 'INVALID_QUERY_FLAG' });
    }
    if (cappedKeys.length > 0 && typeof res.setHeader === 'function') {
      res.setHeader('X-RankHub-Pagination-Capped', String(maxPageSize));
    }

    const entity = extractApiEntityPattern(reqPath);
    if (entity) {
      const now = Date.now();
      const actor = req.user?.id ? `u:${req.user.id}` : `ip:${req.ip || 'unknown'}`;
      const bucketKey = `${actor}|${entity.pattern}`;

      if (buckets.size > 5000) {
        for (const [k, entry] of buckets.entries()) {
          if (now - entry.windowStart > windowMs) buckets.delete(k);
        }
      }

      let entry = buckets.get(bucketKey);
      if (!entry || now - entry.windowStart > windowMs) {
        entry = { windowStart: now, ids: new Set() };
        buckets.set(bucketKey, entry);
      }
      entry.ids.add(entity.entityId);

      if (entry.ids.size > maxUniqueIdsPerMin) {
        if (onViolation) {
          try {
            onViolation({
              type: 'api_enumeration_probe',
              pattern: entity.pattern,
              uniqueIds: entry.ids.size,
              limit: maxUniqueIdsPerMin,
            }, req);
          } catch {}
        }
        if (typeof res.setHeader === 'function') {
          res.setHeader('Retry-After', '60');
        }
        return res.status(429).json({ error: 'Rate limit exceeded', code: 'ENUMERATION_THROTTLED' });
      }
    }

    return next();
  };
}
