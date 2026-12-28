// G-21 Flows external live nodes (2026-12-28).
// The production external HTTP adapter (src/flows/external-http.js) is the
// piece that makes FLOWS_EXTERNAL_LIVE_ENABLED real: before G-21 no production
// path ever constructed an adapter, so external nodes could only dry-run.
// Contract proven here:
//   - flag off / no adapter wired -> production factory returns null (dark).
//   - live + adapter missing      -> node reports needs_config, run succeeds,
//                                    no call made, no fake success.
//   - live + credential missing   -> needs_config naming the credential REF
//                                    only (never a value), no call made.
//   - live + configured           -> the real adapter performs the call;
//                                    vault secrets reach the adapter-bound
//                                    request only and never enter run_data.
//   - SSRF guard: private/loopback/link-local targets are blocked unless the
//     owner explicitly allowlists the host (FLOWS_EXTERNAL_ALLOW_HOSTS).
//   - timeouts and oversized responses fail closed with coded errors whose
//     messages never carry URL query strings (where injected keys live).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  createExternalHttpAdapter,
  createProductionExternalHttpAdapter,
  resolveExternalHttpAdapter,
  parseAllowHosts,
} from '../src/flows/external-http.js';
import { executeWorkflow } from '../src/flows/engine.js';
import { createCredentialStore } from '../src/flows/credentials.js';
import { STARTER_FLOW_TEMPLATES } from '../src/flows/templates.js';

const SCOPE = { workspaceId: 1, projectId: 21, userId: 7 };

function stubFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  fn.calls = calls;
  return fn;
}

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return {
    status,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : headers[k.toLowerCase()] ?? null) },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

const LIVE_ENV = { RANKHUB_FLOWS: '1', FLOWS_EXTERNAL_LIVE_ENABLED: '1' };

function httpWorkflow(params) {
  return {
    id: 2101,
    external_live_enabled: 1,
    graph: {
      nodes: [
        { id: 't1', name: 'Start', type: 'trigger.manual', parameters: {} },
        { id: 'h1', name: 'Call API', type: 'external.http_request', parameters: params },
      ],
      connections: { Start: { main: [[{ node: 'Call API', type: 'main', index: 0 }]] } },
    },
  };
}

test('production factory: flag off or unset returns null (stays dark)', () => {
  assert.equal(createProductionExternalHttpAdapter({}), null);
  assert.equal(createProductionExternalHttpAdapter({ FLOWS_EXTERNAL_LIVE_ENABLED: '0' }), null);
  assert.equal(typeof createProductionExternalHttpAdapter(LIVE_ENV), 'function');
  // An explicitly injected adapter always wins; otherwise the factory decides.
  const injected = async () => ({});
  assert.equal(resolveExternalHttpAdapter({ injected, env: {} }), injected);
  assert.equal(resolveExternalHttpAdapter({ injected: null, env: {} }), null);
  assert.equal(typeof resolveExternalHttpAdapter({ injected: null, env: LIVE_ENV }), 'function');
});

test('adapter performs the call, parses JSON, and returns status + body', async () => {
  const fetchImpl = stubFetch(async () => jsonResponse({ ok: true, id: 42 }));
  const adapter = createExternalHttpAdapter({ fetchImpl, env: LIVE_ENV });
  const res = await adapter({ method: 'post', url: 'https://api.example.com/v1/things', body: { a: 1 }, headers: { 'X-Test': 'yes' } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true, id: 42 });
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].init.method, 'POST');
  assert.equal(fetchImpl.calls[0].init.headers['X-Test'], 'yes');
  assert.equal(fetchImpl.calls[0].init.body, JSON.stringify({ a: 1 }));
});

test('SSRF guard: private, loopback and metadata targets are blocked before any fetch', async () => {
  const fetchImpl = stubFetch(async () => jsonResponse({}));
  const adapter = createExternalHttpAdapter({ fetchImpl, env: LIVE_ENV });
  for (const url of [
    'http://127.0.0.1:8080/hook',
    'http://localhost/hook',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.5/hook',
    'http://192.168.1.20/hook',
    'http://[::1]/hook',
    'ftp://api.example.com/file',
  ]) {
    await assert.rejects(() => adapter({ method: 'GET', url }), (err) => err.code === 'EXTERNAL_HTTP_BLOCKED_HOST');
  }
  assert.equal(fetchImpl.calls.length, 0);
});

test('allowlist: non-empty FLOWS_EXTERNAL_ALLOW_HOSTS restricts hosts; allowlisting a private host is the owner opt-in', async () => {
  assert.deepEqual(parseAllowHosts(' api.example.com, hooks.example.com '), ['api.example.com', 'hooks.example.com']);
  const fetchImpl = stubFetch(async () => jsonResponse({ ok: true }));
  const adapter = createExternalHttpAdapter({
    fetchImpl,
    env: { ...LIVE_ENV, FLOWS_EXTERNAL_ALLOW_HOSTS: 'api.example.com,127.0.0.1' },
  });
  await assert.rejects(
    () => adapter({ method: 'GET', url: 'https://other.example.com/x' }),
    (err) => err.code === 'EXTERNAL_HTTP_HOST_NOT_ALLOWLISTED'
  );
  const ok = await adapter({ method: 'GET', url: 'http://127.0.0.1:9999/local-hook' });
  assert.equal(ok.status, 200);
  assert.equal(fetchImpl.calls.length, 1);
});

test('timeout fails closed with a coded error and no query string in the message', async () => {
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  const adapter = createExternalHttpAdapter({ fetchImpl, env: { ...LIVE_ENV, FLOWS_EXTERNAL_TIMEOUT_MS: '25' } });
  await assert.rejects(
    () => adapter({ method: 'GET', url: 'https://api.example.com/slow?api_key=SUPERSECRET99' }),
    (err) => {
      assert.equal(err.code, 'EXTERNAL_HTTP_TIMEOUT');
      assert.doesNotMatch(err.message, /SUPERSECRET99/);
      return true;
    }
  );
});

test('oversized responses are truncated and flagged, never buffered whole', async () => {
  const big = 'x'.repeat(5000);
  const fetchImpl = stubFetch(async () => jsonResponse(big, { headers: {} }));
  // plain-text body this time
  fetchImpl.calls.length = 0;
  const textFetch = async () => ({ status: 200, headers: { get: () => 'text/plain' }, text: async () => big });
  const adapter = createExternalHttpAdapter({ fetchImpl: textFetch, env: { ...LIVE_ENV, FLOWS_EXTERNAL_MAX_RESPONSE_BYTES: '1024' } });
  const res = await adapter({ method: 'GET', url: 'https://api.example.com/big' });
  assert.equal(res.truncated, true);
  assert.ok(String(res.body).length <= 1024);
});

test('upstream HTTP errors surface status without leaking the request URL query', async () => {
  const fetchImpl = stubFetch(async () => jsonResponse('nope', { status: 502 }));
  const adapter = createExternalHttpAdapter({ fetchImpl, env: LIVE_ENV });
  const res = await adapter({ method: 'GET', url: 'https://api.example.com/x?token=DO_NOT_LEAK' });
  assert.equal(res.status, 502);
  assert.doesNotMatch(JSON.stringify(res), /DO_NOT_LEAK/);
});

test('engine: live flag on but no adapter wired -> needs_config, run succeeds, no fake success', async () => {
  const res = await executeWorkflow({
    workflow: httpWorkflow({ method: 'GET', url: 'https://api.example.com/ping' }),
    input: {},
    scope: SCOPE,
    env: LIVE_ENV,
    externalHttpAdapter: null,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.mode, 'live');
  const out = res.run_data['Call API'][0].outputs[0][0].json;
  assert.equal(out.external_status, 'needs_config');
  assert.equal(out.live_call_made, false);
  assert.match(out.needs_config_reason, /adapter/);
});

test('engine: dark stays dark_dry_run_blocked (existing contract unchanged)', async () => {
  const res = await executeWorkflow({
    workflow: httpWorkflow({ method: 'GET', url: 'https://api.example.com/ping' }),
    input: {},
    scope: SCOPE,
    env: { RANKHUB_FLOWS: '1', FLOWS_EXTERNAL_LIVE_ENABLED: '0' },
    externalHttpAdapter: null,
  });
  const out = res.run_data['Call API'][0].outputs[0][0].json;
  assert.equal(out.external_status, 'dark_dry_run_blocked');
  assert.equal(out.live_call_made, false);
});

test('engine: live call through the production adapter executes and returns the response', async () => {
  const fetchImpl = stubFetch(async () => jsonResponse({ pong: true }));
  const adapter = createExternalHttpAdapter({ fetchImpl, env: LIVE_ENV });
  const res = await executeWorkflow({
    workflow: httpWorkflow({ method: 'GET', url: 'https://api.example.com/ping' }),
    input: {},
    scope: SCOPE,
    env: LIVE_ENV,
    externalHttpAdapter: adapter,
  });
  assert.equal(res.status, 'succeeded');
  const out = res.run_data['Call API'][0].outputs[0][0].json;
  assert.equal(out.external_status, 'live_executed');
  assert.equal(out.live_call_made, true);
  assert.deepEqual(out.response.body, { pong: true });
  assert.equal(fetchImpl.calls.length, 1);
});

test('engine: vault credential is injected into the adapter-bound request only — never into run_data', async () => {
  const credentialStore = createCredentialStore({ inMemory: true, env: { FLOWS_VAULT_KEY: 'g21-test-key' } });
  await credentialStore.createCredential(SCOPE, { name: 'Partner API', provider_kind: 'http_bearer', payload: { token: 'g21_secret_token_abcdef' } });
  let seenAuth = null;
  const fetchImpl = stubFetch(async (url, init) => { seenAuth = init.headers.Authorization; return jsonResponse({ ok: true }); });
  const adapter = createExternalHttpAdapter({ fetchImpl, env: LIVE_ENV });
  const res = await executeWorkflow({
    workflow: httpWorkflow({ method: 'GET', url: 'https://api.example.com/me', auth: { kind: 'bearer', credential_ref: 'Partner API' } }),
    input: {},
    scope: SCOPE,
    env: LIVE_ENV,
    externalHttpAdapter: adapter,
    credentialStore,
  });
  assert.equal(res.status, 'succeeded');
  const out = res.run_data['Call API'][0].outputs[0][0].json;
  assert.equal(out.external_status, 'live_executed');
  assert.equal(seenAuth, 'Bearer g21_secret_token_abcdef');
  assert.doesNotMatch(JSON.stringify(res.run_data), /g21_secret_token_abcdef/);
});

test('engine: unresolved credential on the live path -> needs_config naming the ref only, no call made', async () => {
  const credentialStore = createCredentialStore({ inMemory: true, env: { FLOWS_VAULT_KEY: 'g21-test-key' } });
  const fetchImpl = stubFetch(async () => jsonResponse({}));
  const adapter = createExternalHttpAdapter({ fetchImpl, env: LIVE_ENV });
  const res = await executeWorkflow({
    workflow: httpWorkflow({ method: 'GET', url: 'https://api.example.com/me', auth: { kind: 'bearer', credential_ref: 'Missing Cred' } }),
    input: {},
    scope: SCOPE,
    env: LIVE_ENV,
    externalHttpAdapter: adapter,
    credentialStore,
  });
  assert.equal(res.status, 'succeeded');
  const out = res.run_data['Call API'][0].outputs[0][0].json;
  assert.equal(out.external_status, 'needs_config');
  assert.equal(out.live_call_made, false);
  assert.match(out.needs_config_reason, /Missing Cred/);
  assert.equal(fetchImpl.calls.length, 0);
});

test('engine: outbound webhook live without adapter -> needs_config; with adapter -> live_executed', async () => {
  const wf = {
    id: 2102,
    external_live_enabled: 1,
    graph: {
      nodes: [
        { id: 't1', name: 'Start', type: 'trigger.manual', parameters: {} },
        { id: 'w1', name: 'Notify', type: 'external.webhook_out', parameters: { url: 'https://hooks.example.com/job' } },
      ],
      connections: { Start: { main: [[{ node: 'Notify', type: 'main', index: 0 }]] } },
    },
  };
  const noAdapter = await executeWorkflow({ workflow: wf, input: { job: 5 }, scope: SCOPE, env: LIVE_ENV, externalHttpAdapter: null });
  const outA = noAdapter.run_data['Notify'][0].outputs[0][0].json;
  assert.equal(outA.webhook_out_status, 'needs_config');
  assert.equal(outA.live_call_made, false);

  const fetchImpl = stubFetch(async () => jsonResponse({ received: true }));
  const adapter = createExternalHttpAdapter({ fetchImpl, env: LIVE_ENV });
  const withAdapter = await executeWorkflow({ workflow: wf, input: { job: 5 }, scope: SCOPE, env: LIVE_ENV, externalHttpAdapter: adapter });
  const outB = withAdapter.run_data['Notify'][0].outputs[0][0].json;
  assert.equal(outB.webhook_out_status, 'live_executed');
  assert.equal(outB.live_call_made, true);
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].init.method, 'POST');
});

test('engine: google.sheets live without adapter -> needs_config instead of a throw', async () => {
  const wf = {
    id: 2103,
    external_live_enabled: 1,
    graph: {
      nodes: [
        { id: 't1', name: 'Start', type: 'trigger.manual', parameters: {} },
        { id: 's1', name: 'Sheet', type: 'google.sheets', parameters: { operation: 'read', spreadsheet_id: 'sheet-1' } },
      ],
      connections: { Start: { main: [[{ node: 'Sheet', type: 'main', index: 0 }]] } },
    },
  };
  const res = await executeWorkflow({ workflow: wf, input: {}, scope: SCOPE, env: LIVE_ENV, googleSheetsAdapter: null });
  assert.equal(res.status, 'succeeded');
  const out = res.run_data['Sheet'][0].outputs[0][0].json;
  assert.equal(out.google_sheets_status, 'needs_config');
  assert.equal(out.live_call_made, false);
});

test('first real workflow template exists, ships dark, and rehearses live with a stub adapter', async () => {
  const tpl = STARTER_FLOW_TEMPLATES.find((t) => t.template_key === 'job-event-to-external-webhook');
  assert.ok(tpl, 'template job-event-to-external-webhook exists');
  const types = tpl.graph.nodes.map((n) => n.type);
  assert.ok(types.includes('external.webhook_out'));
  assert.ok(types.includes('external.http_request'));

  // Dark rehearsal: no env flag -> nothing fires.
  const dark = await executeWorkflow({
    workflow: { id: 2104, graph: tpl.graph, external_live_enabled: 0 },
    input: { job_id: 88, status: 'scheduled' },
    scope: SCOPE,
    env: { RANKHUB_FLOWS: '1' },
    externalHttpAdapter: async () => { throw new Error('must not be called while dark'); },
  });
  assert.equal(dark.status, 'succeeded');

  // Live rehearsal: per-workflow live flag + global flag + stub-backed
  // production adapter -> both external nodes execute, no real network.
  const fetchImpl = stubFetch(async () => jsonResponse({ ok: true }));
  const adapter = createExternalHttpAdapter({ fetchImpl, env: LIVE_ENV });
  const live = await executeWorkflow({
    workflow: { id: 2104, graph: tpl.graph, external_live_enabled: 1 },
    input: { job_id: 88, status: 'scheduled' },
    scope: SCOPE,
    env: LIVE_ENV,
    externalHttpAdapter: adapter,
  });
  assert.equal(live.status, 'succeeded');
  assert.equal(live.mode, 'live');
  assert.ok(fetchImpl.calls.length >= 1);
});

test('deploy.py: FLOWS_EXTERNAL_LIVE_ENABLED is opt-in carry only, never FEATURES_ON', (t) => {
  // OSS port: scripts/deploy.py is hosted-ops and is not ported to the public
  // repo, so this carriage check only runs where deploy.py exists (private).
  if (!fs.existsSync(new URL('../scripts/deploy.py', import.meta.url))) { t.skip('deploy.py not present in OSS tree (hosted ops excluded)'); return; }
  const src = fs.readFileSync(new URL('../scripts/deploy.py', import.meta.url), 'utf8');
  const onBlock = src.slice(src.indexOf('FEATURES_ON = ('), src.indexOf('FEATURES_OPT_IN = ('));
  const optInBlock = src.slice(src.indexOf('FEATURES_OPT_IN = ('));
  // Quoted-entry match only: the FEATURES_ON block carries a pre-existing
  // comment naming the flag ("stays OFF (not in this list)") — that is not an entry.
  assert.doesNotMatch(onBlock, /'FLOWS_EXTERNAL_LIVE_ENABLED'/);
  assert.match(optInBlock, /'FLOWS_EXTERNAL_LIVE_ENABLED'/);
  // The new adapter knobs ride along as passthrough env names, never values.
  assert.match(src, /FLOWS_EXTERNAL_ALLOW_HOSTS/);
  assert.match(src, /FLOWS_EXTERNAL_TIMEOUT_MS/);
});
