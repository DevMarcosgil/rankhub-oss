/**
 * source-leak-shield.js
 * Blocks HTTP access to source code, build artifacts, source maps, config files,
 * migrations, and agent instruction files; strips server-fingerprinting headers;
 * enforces Cache-Control: no-store on authenticated responses; and sanitizes
 * error payloads so stack traces, file paths, and SQL never leak to clients.
 */

const BLOCKED_PATH_PATTERNS = [
  /(?:^|\/)\.(?:git|env|hg|svn|DS_Store|npmrc|yarnrc|dockerignore|gitignore|htaccess|htpasswd)(?:\/|$|\.)/i,
  /\.(?:map|ts|tsx|mts|cts|d\.ts)(?:\?.*)?$/i,
  /^\/(?:src|views|migrations|scripts|test|tests|docs|node_modules|config|deploy|infra)(?:\/|$)/i,
  /(?:^|\/)(?:package(?:-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|tsconfig\.json|deploy\.py|dockerfile|docker-compose\.ya?ml|claude\.md|agents\.md|delivery_manifest\.md|readme\.md)(?:\/|$)/i,
  /\.(?:sql|sqlite|db|bak|backup|old|orig|swp|swo|log|pem|key|crt|p12|zip|tar|gz|tgz|7z|rar|env|ini|toml|ya?ml)$/i,
  /(?:\.\.|%2e%2e|%252e%252e|%00)/i,
];

const FINGERPRINT_HEADERS = [
  'X-Powered-By',
  'Server',
  'X-AspNet-Version',
  'X-Runtime',
];

const INTERNAL_PATH_REGEX = /(?:\/(?:home|var|srv|opt|usr|etc|app|working_dir|Users)\/[^\s"'<>]+|[A-Za-z]:\\[^\s"'<>]+)/g;
const SQL_LEAK_REGEX = /\b(?:SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+TABLE|ALTER\s+TABLE)\b[\s\S]{0,300}/gi;

export function inspectSourceLeakPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    return { blocked: false, reason: null };
  }
  const pathOnly = rawPath.split('?')[0].split('#')[0];
  let decoded = pathOnly;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    return { blocked: true, reason: 'malformed_uri_encoding' };
  }
  for (const candidate of [pathOnly, decoded]) {
    for (const pattern of BLOCKED_PATH_PATTERNS) {
      if (pattern.test(candidate)) {
        return { blocked: true, reason: `blocked_source_pattern:${pattern.source.slice(0, 32)}` };
      }
    }
  }
  return { blocked: false, reason: null };
}

export function sanitizeErrorForClient(err, ctx = {}) {
  const status = Number(err?.status || err?.statusCode || 500);
  const isClientError = status >= 400 && status < 500;
  let safeMessage = 'Internal server error';

  if (isClientError && typeof err?.publicMessage === 'string' && err.publicMessage.trim()) {
    safeMessage = err.publicMessage.trim().slice(0, 200);
  } else if (isClientError && typeof err?.message === 'string') {
    const cleaned = err.message
      .replace(INTERNAL_PATH_REGEX, '[redacted-path]')
      .replace(SQL_LEAK_REGEX, '[redacted-query]')
      .trim();
    if (cleaned && !cleaned.includes('\n') && cleaned.length <= 160) {
      safeMessage = cleaned;
    } else {
      safeMessage = 'Request could not be processed';
    }
  }

  const payload = {
    error: safeMessage,
    code: typeof err?.code === 'string' && /^[A-Z0-9_]{2,48}$/.test(err.code)
      ? err.code
      : (isClientError ? 'BAD_REQUEST' : 'INTERNAL_ERROR'),
  };
  if (ctx.requestId) {
    payload.requestId = String(ctx.requestId);
  }
  return payload;
}

export function createSourceLeakShieldMiddleware(options = {}) {
  const enabled = Boolean(options.enabled);
  const onBlocked = typeof options.onBlocked === 'function' ? options.onBlocked : null;

  return function sourceLeakShield(req, res, next) {
    if (!enabled) return next();

    for (const h of FINGERPRINT_HEADERS) {
      if (typeof res.removeHeader === 'function') {
        res.removeHeader(h);
      }
    }

    const reqPath = req.originalUrl || req.url || req.path || '';
    const check = inspectSourceLeakPath(reqPath);
    if (check.blocked) {
      if (onBlocked) {
        try {
          onBlocked({ path: reqPath, reason: check.reason, method: req.method || 'GET' }, req);
        } catch {}
      }
      if (typeof res.setHeader === 'function') {
        res.setHeader('Cache-Control', 'no-store');
      }
      return res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' });
    }

    const isAuthenticated = Boolean(req.user || req.session?.userId || req.headers?.authorization);
    const isStaticPublic = /^\/public\/(?:img|fonts|icons)\//.test(reqPath);
    if (isAuthenticated && !isStaticPublic && typeof res.setHeader === 'function') {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    }

    return next();
  };
}

export function createSafeErrorHandler(options = {}) {
  const enabled = Boolean(options.enabled);
  const logger = typeof options.logger === 'function' ? options.logger : null;

  return function safeErrorHandler(err, req, res, next) {
    if (!enabled) return next(err);
    if (res.headersSent) return next(err);

    if (logger) {
      try {
        logger(err, req);
      } catch {}
    }

    const status = Number(err?.status || err?.statusCode || 500);
    const safeStatus = status >= 400 && status <= 599 ? status : 500;
    const body = sanitizeErrorForClient(err, { requestId: req.id || req.headers?.['x-request-id'] });
    return res.status(safeStatus).json(body);
  };
}
