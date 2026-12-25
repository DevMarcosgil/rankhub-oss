// Harness > Site Harness: the Universal Site Harness as a RankHub tool
// surface (SITE_HARNESS=1; catalog entries in src/ia.js under the same
// flag). Tools-only integration — no Classic/ROS pages in this phase;
// the generic tool page renders these view models, and the same
// handlers serve REST (/api/v1/tools) and MCP.
//
// Three tools:
//   harness/site-models     — list the harnessed sites (registry parity)
//   harness/site-operations — inspect one site-model's operations
//   harness/site-execute    — execute one in-scope READ op through the
//                             gateway (action=execute with run=true, the
//                             platform's own gate: without run the
//                             action never reaches this handler)
//
// Enforcement lives in the gateway (scoped key, rate limit, callability,
// audit). RankHub holds only the gateway key (SITEHARNESS_API_KEY) —
// never a site credential. Gateway refusals (403 out_of_scope, 409
// operation_not_callable, 401) are surfaced verbatim, never retried.
import { registerTool } from './registry.js';
import { gatewayConfig, createGatewayClient, GatewayRefusal } from '../harness/site-harness-gateway.js';

function client() {
  const cfg = gatewayConfig();
  if (!cfg.apiKey) return null;
  return createGatewayClient({ baseUrl: cfg.baseUrl, apiKey: cfg.apiKey });
}

function needsGateway() {
  return {
    state: 'needs',
    message: 'The Site Harness gateway is not configured for this RankHub process.',
    needs: {
      what: 'A scoped Site Harness gateway key for this RankHub instance.',
      envVar: 'SITEHARNESS_API_KEY',
      how: 'Run the gateway (systemd unit site-harness-gateway, 127.0.0.1:8765), mint a scoped key with runtime/keys.py in ~/workspace/site-harness, and set SITEHARNESS_API_KEY (and SITE_HARNESS=1) in the RankHub environment. SITEHARNESS_GATEWAY_URL overrides the gateway address.',
    },
  };
}

function refusalState(e) {
  if (e instanceof GatewayRefusal) {
    return {
      state: 'error',
      message: `Site Harness gateway refused (${e.gatewayError || e.status}): ${e.message}`,
      computed: 'The refusal came from the gateway, which is the enforcement point for scope, rate limits and operation callability. The attempt is in the gateway audit log (runtime/audit.log.jsonl). Nothing was executed.',
    };
  }
  return { state: 'error', message: `Site Harness call failed: ${e.message}` };
}

const param = (input, name) => (input?.params?.[name] ?? input?.[name] ?? '');

registerTool('harness/site-models', async () => {
  const gw = client();
  if (!gw) return needsGateway();
  try {
    const sites = await gw.listSites();
    const totalOps = sites.reduce((n, s) => n + (s.operations || 0), 0);
    return {
      state: 'ok',
      kpis: [
        { label: 'Harnessed sites', value: sites.length },
        { label: 'Operations modeled', value: totalOps },
      ],
      tables: [{
        title: 'Site-models in the registry',
        columns: [
          { key: 'domain', label: 'Site' },
          { key: 'tier', label: 'Tier' },
          { key: 'model_version', label: 'Model' },
          { key: 'operations', label: 'Operations', kind: 'int' },
        ],
        rows: sites.map((s) => ({
          domain: s.domain, tier: s.tier,
          model_version: s.model_version ? `v${s.model_version}` : '—',
          operations: s.operations,
        })),
      }],
      source: { name: 'Site Harness gateway (registry)', fetchedAt: new Date().toISOString() },
      computed: 'Read live from the Site Harness gateway registry on every call — the counts shown are the gateway\u2019s counts, unaltered. The gateway is the system of record for site-models.',
    };
  } catch (e) {
    return refusalState(e);
  }
});

registerTool('harness/site-operations', async ({ input }) => {
  const gw = client();
  if (!gw) return needsGateway();
  const site = String(param(input, 'site') || param(input, 'domain') || '').trim();
  if (!site) {
    return { state: 'empty', message: 'Name a site: pass params.site with a domain from harness/site-models.' };
  }
  try {
    const ops = await gw.listOperations(site);
    return {
      state: 'ok',
      tables: [{
        title: `Operations — ${site}`,
        columns: [
          { key: 'operation_id', label: 'Operation' },
          { key: 'method', label: 'Method' },
          { key: 'path', label: 'Path' },
          { key: 'group', label: 'Group' },
          { key: 'evidence', label: 'Evidence' },
          { key: 'callable', label: 'Callable' },
        ],
        rows: ops.map((o) => ({
          operation_id: o.operation_id, method: o.method, path: o.path,
          group: o.group, evidence: o.evidence,
          callable: o.callable ? 'yes' : `no — ${o.callable_reason || 'unverified'}`,
        })),
        note: 'Callable = observed live, or bundle-reference promoted by a verify-or-fail probe. Anything else is refused at execution.',
      }],
      source: { name: 'Site Harness gateway (site-model)', fetchedAt: new Date().toISOString() },
    };
  } catch (e) {
    return refusalState(e);
  }
});

registerTool('harness/site-execute', async ({ input }) => {
  const gw = client();
  if (!gw) return needsGateway();
  const site = String(param(input, 'site') || param(input, 'domain') || '').trim();
  const operationId = String(param(input, 'operation_id') || '').trim();
  if (!site || !operationId) {
    return { state: 'empty', message: 'Pass params.site and params.operation_id (see harness/site-operations). Execution needs action=execute with run=true.' };
  }
  try {
    const result = await gw.executeRead(site, operationId, (input?.params?.params) || {});
    return {
      state: 'ok',
      kpis: [
        { label: 'HTTP status', value: result.http_status },
        { label: 'Via', value: result.via || 'api' },
        { label: 'Latency', value: `${result.latency_ms} ms` },
        { label: 'Body size', value: `${result.body_size} bytes` },
      ],
      ...(result.json ? {
        tables: [{
          title: `${site} — ${operationId} (JSON)`,
          columns: [{ key: 'field', label: 'Field' }, { key: 'value', label: 'Value' }],
          rows: Object.entries(result.json).slice(0, 50).map(([k, v]) => ({
            field: k, value: typeof v === 'object' ? JSON.stringify(v).slice(0, 200) : String(v),
          })),
        }],
      } : {}),
      ...(result.body_excerpt && !result.json ? {
        message: String(result.body_excerpt).slice(0, 1000),
      } : {}),
      source: { name: `Site Harness gateway → ${result.url || site}`, fetchedAt: new Date().toISOString() },
      computed: 'Executed by the Site Harness gateway under its scoped key; the gateway enforced scope, rate limit and callability and wrote the attempt to its audit log. RankHub holds no credential for the target site.',
    };
  } catch (e) {
    return refusalState(e);
  }
});
