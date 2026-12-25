/**
 * client-payload-sanitizer.js
 * Recursively strips proprietary server-side fields from JSON responses.
 */

const FORBIDDEN_KEYS = new Set([
  'systemprompt',
  'system_prompt',
  'prompttemplate',
  'prompt_template',
  'agentinstructions',
  'agent_instructions',
  'internalsql',
  'internal_sql',
  'rawsql',
  'raw_sql',
  'privateformula',
  'private_formula',
  'scoringweights',
  'scoring_weights',
  'sourcepath',
  'source_path',
  'stack',
  'stacktrace',
  'stack_trace',
  'secretkey',
  'secret_key',
  'apikey',
  'api_key',
  'privatekey',
  'private_key',
  'passwordhash',
  'password_hash',
]);

export function stripProprietaryFields(value, options = {}) {
  const maxDepth = Number(options.maxDepth || 12);
  const blocked = options.extraForbiddenKeys?.length
    ? new Set([...FORBIDDEN_KEYS, ...options.extraForbiddenKeys.map((k) => String(k).toLowerCase())])
    : FORBIDDEN_KEYS;
  const seen = new WeakSet();
  const strippedKeys = [];

  function walk(node, depth) {
    if (node === null || node === undefined || typeof node !== 'object') {
      return node;
    }
    if (depth > maxDepth) return '[truncated]';
    if (seen.has(node)) return '[circular]';
    seen.add(node);

    if (Array.isArray(node)) {
      return node.map((item) => walk(item, depth + 1));
    }

    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (blocked.has(k.toLowerCase())) {
        strippedKeys.push(k);
        continue;
      }
      out[k] = walk(v, depth + 1);
    }
    return out;
  }

  return { sanitized: walk(value, 0), strippedKeys };
}

export function createClientPayloadSanitizerMiddleware(options = {}) {
  const enabled = Boolean(options.enabled);
  const onStripped = typeof options.onStripped === 'function' ? options.onStripped : null;

  return function clientPayloadSanitizer(req, res, next) {
    if (!enabled || typeof res.json !== 'function') return next();

    const originalJson = res.json.bind(res);
    res.json = function sanitizedJson(body) {
      const { sanitized, strippedKeys } = stripProprietaryFields(body);
      if (strippedKeys.length > 0 && onStripped) {
        try { onStripped(strippedKeys, req); } catch {}
      }
      return originalJson(sanitized);
    };

    return next();
  };
}
