/**
 * anti-clone-and-canary.js
 * Detects automated site cloners, headless scrapers, bulk HTML/JS harvesters,
 * and source-code probe attempts via canary traps.
 */

import crypto from 'node:crypto';

const CLONER_USER_AGENT_PATTERNS = [
  /\bhttrack\b/i,
  /\bwebcopier\b/i,
  /\bsitesucker\b/i,
  /\bteleport\s+pro\b/i,
  /\boffline\s+explorer\b/i,
  /\bwebzip\b/i,
  /\bscrapy\b/i,
  /\bcolly\b/i,
  /\bnikto\b/i,
  /\bsqlmap\b/i,
  /\bgobuster\b/i,
  /\bdirbuster\b/i,
  /\bffuf\b/i,
  /\bnuclei\b/i,
  /\bheadlesschrome\b/i,
  /\bphantomjs\b/i,
  /\bplaywright\b/i,
  /\bpuppeteer\b/i,
];

const CANARY_TRAP_PATHS = new Set([
  '/.env',
  '/.env.production',
  '/.git/config',
  '/.git/HEAD',
  '/src/app.js',
  '/backup.sql',
  '/dump.sql',
  '/database.sql',
  '/app.js.map',
  '/bundle.js.map',
  '/CLAUDE.md',
  '/AGENTS.md',
]);

export function hashClientIp(ip, salt = 'rankhub-ip-prot-v1') {
  return crypto.createHash('sha256').update(`${salt}:${String(ip || 'unknown')}`).digest('hex');
}

export function detectClonerUserAgent(userAgent) {
  if (typeof userAgent !== 'string' || !userAgent.trim()) {
    return { matched: false, signature: null };
  }
  for (const pattern of CLONER_USER_AGENT_PATTERNS) {
    if (pattern.test(userAgent)) {
      return { matched: true, signature: pattern.source };
    }
  }
  return { matched: false, signature: null };
}

export function isCanaryTrapPath(rawPath) {
  if (typeof rawPath !== 'string') return false;
  const clean = rawPath.split('?')[0].split('#')[0];
  return CANARY_TRAP_PATHS.has(clean);
}

export function createCrawlVelocityTracker(options = {}) {
  const windowMs = Number(options.windowMs || 60_000);
  const maxUniqueAssets = Number(options.maxUniqueAssets || 45);
  const maxEntries = Number(options.maxEntries || 5000);
  const buckets = new Map();

  function pruneIfNeeded(now) {
    if (buckets.size <= maxEntries) return;
    for (const [k, entry] of buckets.entries()) {
      if (now - entry.windowStart > windowMs) {
        buckets.delete(k);
      }
    }
    while (buckets.size > maxEntries) {
      const oldestKey = buckets.keys().next().value;
      buckets.delete(oldestKey);
    }
  }

  return {
    record(actorKey, pathKey, now = Date.now()) {
      pruneIfNeeded(now);
      let entry = buckets.get(actorKey);
      if (!entry || now - entry.windowStart > windowMs) {
        entry = { windowStart: now, paths: new Set(), count: 0 };
        buckets.set(actorKey, entry);
      }
      entry.paths.add(pathKey);
      entry.count += 1;
      const exceeded = entry.paths.size > maxUniqueAssets;
      return {
        exceeded,
        uniqueCount: entry.paths.size,
        totalCount: entry.count,
        limit: maxUniqueAssets,
      };
    },
    size() {
      return buckets.size;
    },
  };
}

export function createAntiCloneAndCanaryMiddleware(options = {}) {
  const enabled = Boolean(options.enabled);
  const canaryEnabled = Boolean(options.canaryEnabled);
  const ipSalt = options.ipSalt || process.env.IP_PROTECTION_SALT || 'rankhub-ip-prot-v1';
  const recordEvent = typeof options.recordEvent === 'function' ? options.recordEvent : null;
  const onRevokeSession = typeof options.onRevokeSession === 'function' ? options.onRevokeSession : null;
  const tracker = createCrawlVelocityTracker({
    windowMs: 60_000,
    maxUniqueAssets: options.maxUniqueAssetsPerMin || 45,
  });

  function emitAudit(req, eventType, severity, actionTaken, details) {
    if (!recordEvent) return;
    const rawIp = req.ip || req.socket?.remoteAddress || 'unknown';
    const event = {
      workspace_id: Number(req.workspaceId || req.user?.workspaceId || 0),
      project_id: Number(req.projectId || req.user?.projectId || 0),
      user_id: req.user?.id ? Number(req.user.id) : null,
      event_type: eventType,
      severity,
      request_method: String(req.method || 'GET').slice(0, 16),
      request_path: String(req.originalUrl || req.url || '').slice(0, 512),
      client_ip_hash: hashClientIp(rawIp, ipSalt),
      user_agent: String(req.headers?.['user-agent'] || '').slice(0, 255),
      action_taken: actionTaken,
      details_json: JSON.stringify(details || {}),
    };
    try {
      Promise.resolve(recordEvent(event)).catch(() => {});
    } catch {}
  }

  return function antiCloneAndCanary(req, res, next) {
    if (!enabled && !canaryEnabled) return next();

    const reqPath = req.originalUrl || req.url || req.path || '';
    const ua = req.headers?.['user-agent'] || '';

    if (canaryEnabled && isCanaryTrapPath(reqPath)) {
      emitAudit(req, 'canary_source_probe', 'critical', 'blocked_and_flagged', { path: reqPath });
      if (onRevokeSession && (req.user || req.session?.userId)) {
        try {
          Promise.resolve(onRevokeSession(req, 'canary_source_probe')).catch(() => {});
        } catch {}
      }
      return res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' });
    }

    if (!enabled) return next();

    const cloner = detectClonerUserAgent(ua);
    if (cloner.matched) {
      emitAudit(req, 'automated_cloner_blocked', 'high', 'blocked_403', { signature: cloner.signature });
      return res.status(403).json({ error: 'Automated scraping is not permitted', code: 'AUTOMATED_CLIENT_BLOCKED' });
    }

    const isCodeOrView = /\.(?:js|mjs|css|html)(?:\?|$)/i.test(reqPath) || !/\.[a-z0-9]{2,5}(?:\?|$)/i.test(reqPath);
    if (isCodeOrView) {
      const rawIp = req.ip || req.socket?.remoteAddress || 'unknown';
      const actorKey = req.user?.id ? `u:${req.user.id}` : `ip:${hashClientIp(rawIp, ipSalt)}`;
      const velocity = tracker.record(actorKey, reqPath.split('?')[0]);
      if (velocity.exceeded) {
        emitAudit(req, 'crawl_velocity_exceeded', 'high', 'throttled_429', {
          uniqueCount: velocity.uniqueCount,
          limit: velocity.limit,
        });
        if (typeof res.setHeader === 'function') {
          res.setHeader('Retry-After', '60');
        }
        return res.status(429).json({ error: 'Too many requests', code: 'CRAWL_RATE_LIMITED' });
      }
    }

    return next();
  };
}
