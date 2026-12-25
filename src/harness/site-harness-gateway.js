// Site Harness gateway client — pure core (no side effects, no registry
// import; unit-testable with a stub fetch).
//
// The Universal Site Harness gateway (~/workspace/site-harness, REST front
// on 127.0.0.1:8765 by default) owns the site-models, the scoped keys,
// the rate limits and the audit log. RankHub talks to it with ONE scoped
// gateway key (SITEHARNESS_API_KEY) and never holds any site credential:
//   GET  /sites                            -> registry site list
//   GET  /sites/<domain>/operations        -> operations for one site
//   POST /execute {site, operation_id, params} -> execute one operation
// The gateway is the enforcement point: out-of-scope -> 403
// out_of_scope, unverified op -> 409 operation_not_callable, bad key ->
// 401. This client surfaces those refusals verbatim; it never retries a
// refusal and never substitutes its own answer.

export function gatewayConfig(env = process.env) {
  return {
    enabled: env.SITE_HARNESS === '1',
    baseUrl: (env.SITEHARNESS_GATEWAY_URL || 'http://127.0.0.1:8765').replace(/\/+$/, ''),
    apiKey: env.SITEHARNESS_API_KEY || '',
  };
}

export class GatewayRefusal extends Error {
  constructor(status, gatewayError, detail) {
    super(detail || gatewayError || `gateway refused (${status})`);
    this.status = status;
    this.gatewayError = gatewayError || null;
  }
}

// An operation may be executed from RankHub only when the gateway's own
// model marks it callable AND it is a read (GET/HEAD). The gateway would
// refuse the rest anyway (409); refusing here first keeps an unverified
// or write op from ever being dispatched.
export function executionRefusal(op) {
  if (!op) return 'unknown_operation';
  if (!op.callable) return `operation_not_callable: ${op.callable_reason || 'unverified'}`;
  const method = String(op.method || '').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return `read_ops_only: ${method} is not a read`;
  return null;
}

export function createGatewayClient({ baseUrl, apiKey, fetchImpl = fetch, timeoutMs = 30000 }) {
  async function call(method, path, body) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(baseUrl + path, {
        method,
        signal: ctrl.signal,
        headers: {
          'X-API-Key': apiKey,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (e) {
      throw new GatewayRefusal(0, 'gateway_unreachable', `Site Harness gateway unreachable at ${baseUrl}: ${e.message}`);
    } finally {
      clearTimeout(timer);
    }
    const payload = await res.json().catch(() => ({}));
    if (res.status >= 400) {
      throw new GatewayRefusal(res.status, payload.error || null, payload.detail || payload.error || `gateway HTTP ${res.status}`);
    }
    return payload;
  }

  return {
    async listSites() {
      const payload = await call('GET', '/sites');
      return payload.sites || [];
    },
    async listOperations(site) {
      const payload = await call('GET', `/sites/${encodeURIComponent(site)}/operations`);
      return payload.operations || [];
    },
    async execute(site, operationId, params = {}) {
      return call('POST', '/execute', { site, operation_id: operationId, params });
    },
    // Execute with the pre-dispatch refusal: look the op up in the
    // gateway's model first; an unverified or non-read op is refused
    // here and /execute is never called.
    async executeRead(site, operationId, params = {}) {
      const ops = await this.listOperations(site);
      const op = ops.find((o) => o.operation_id === operationId);
      const refusal = executionRefusal(op);
      if (refusal) {
        const i = refusal.indexOf(': ');
        const gatewayError = i > 0 ? refusal.slice(0, i) : refusal;
        const detail = i > 0 ? refusal.slice(i + 2) : refusal;
        throw new GatewayRefusal(409, gatewayError, detail);
      }
      return this.execute(site, operationId, params);
    },
  };
}
