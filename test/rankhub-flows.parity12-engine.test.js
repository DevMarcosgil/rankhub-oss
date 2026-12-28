// Flows Parity Wave 2 — core node completion fixtures:
// multi-condition IF/Switch/Filter, Merge join semantics, Wait resume modes,
// HTTP vault-auth injection + pagination + binary responses, and the native
// starter-template regression sweep (byte-identical outcomes vs the baseline
// captured on unmodified main — see test/fixtures/).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { executeWorkflow } from '../src/flows/engine.js';
import { createCredentialStore } from '../src/flows/credentials.js';
import { verifyBinaryEnvelope, decodeBinaryToUtf8 } from '../src/flows/binary-data.js';
import { STARTER_FLOW_TEMPLATES } from '../src/flows/templates.js';

const SCOPE = { workspaceId: 1, projectId: 22, userId: 7, projectName: 'Bluegrass Test Services LLC' };
const NOW = '2026-12-24T12:00:00.000Z';
const ENV = { RANKHUB_FLOWS: '1' };

function branchGraph(ifParams) {
  return {
    nodes: [
      { id: 't', name: 'Start', type: 'trigger.manual', parameters: {} },
      { id: 'c', name: 'Check', type: 'logic.if', parameters: ifParams },
      { id: 'y', name: 'Yes Path', type: 'logic.set', parameters: { fields: { routed: 'yes' } } },
      { id: 'n', name: 'No Path', type: 'logic.set', parameters: { fields: { routed: 'no' } } },
    ],
    connections: {
      Start: { main: [[{ node: 'Check', type: 'main', index: 0 }]] },
      Check: { main: [[{ node: 'Yes Path', type: 'main', index: 0 }], [{ node: 'No Path', type: 'main', index: 0 }]] },
    },
  };
}

test('Wave 2.1: IF evaluates the full condition group (AND, typed coercion)', async () => {
  const wf = {
    id: 201,
    external_live_enabled: 0,
    graph: branchGraph({
      conditions: [
        { field: '{{ $json.amount }}', operator: 'gt', value: 100, type: 'number' },
        { field: '{{ $json.status }}', operator: 'eq', value: 'paid', type: 'string' },
      ],
      combinator: 'and',
    }),
  };
  const res = await executeWorkflow({
    workflow: wf,
    input: [
      { id: 1, amount: '250', status: 'paid' },   // string amount coerces to number -> true
      { id: 2, amount: 250, status: 'open' },     // status fails -> false
      { id: 3, amount: 50, status: 'paid' },      // amount fails -> false
    ],
    scope: SCOPE, env: ENV, nowIso: NOW,
  });
  assert.equal(res.status, 'succeeded');
  assert.deepEqual(res.run_data['Yes Path'][0].outputs[0].map((i) => i.json.id), [1]);
  assert.deepEqual(res.run_data['No Path'][0].outputs[0].map((i) => i.json.id), [2, 3]);
});

test('Wave 2.1: IF OR group with boolean / dateTime / string typed operators', async () => {
  const wf = {
    id: 202,
    external_live_enabled: 0,
    graph: branchGraph({
      conditions: [
        { field: '{{ $json.vip }}', operator: 'is_true', type: 'boolean' },
        { field: '{{ $json.due }}', operator: 'after', value: '2026-12-01T00:00:00.000Z', type: 'dateTime' },
        { field: '{{ $json.city }}', operator: 'starts_with', value: 'Lex', type: 'string' },
      ],
      combinator: 'or',
    }),
  };
  const res = await executeWorkflow({
    workflow: wf,
    input: [
      { id: 1, vip: true, due: '2026-11-01T00:00:00.000Z', city: 'Richmond' },
      { id: 2, vip: false, due: '2026-12-20T00:00:00.000Z', city: 'Richmond' },
      { id: 3, vip: false, due: '2026-11-01T00:00:00.000Z', city: 'Lexington' },
      { id: 4, vip: false, due: '2026-11-01T00:00:00.000Z', city: 'Richmond' },
    ],
    scope: SCOPE, env: ENV, nowIso: NOW,
  });
  assert.deepEqual(res.run_data['Yes Path'][0].outputs[0].map((i) => i.json.id), [1, 2, 3]);
  assert.deepEqual(res.run_data['No Path'][0].outputs[0].map((i) => i.json.id), [4]);
});

test('Wave 2.1: legacy single-condition IF and Switch keep their exact behavior', async () => {
  const wf = {
    id: 203,
    external_live_enabled: 0,
    graph: branchGraph({ field: '{{ $json.severity }}', operator: 'eq', value: 'safety' }),
  };
  const res = await executeWorkflow({
    workflow: wf,
    input: [{ id: 1, severity: 'safety' }, { id: 2, severity: 'routine' }],
    scope: SCOPE, env: ENV, nowIso: NOW,
  });
  assert.deepEqual(res.run_data['Yes Path'][0].outputs[0].map((i) => i.json.id), [1]);
  assert.deepEqual(res.run_data['No Path'][0].outputs[0].map((i) => i.json.id), [2]);

  const switchWf = {
    id: 204,
    external_live_enabled: 0,
    graph: {
      nodes: [
        { id: 't', name: 'Start', type: 'trigger.manual', parameters: {} },
        { id: 's', name: 'Route', type: 'logic.switch', parameters: { field: '{{ $json.tier }}', rules: [{ value: 'gold', operator: 'eq' }] } },
        { id: 'g', name: 'Gold', type: 'logic.set', parameters: { fields: { lane: 'gold' } } },
        { id: 'o', name: 'Other', type: 'logic.set', parameters: { fields: { lane: 'other' } } },
      ],
      connections: {
        Start: { main: [[{ node: 'Route', type: 'main', index: 0 }]] },
        Route: { main: [[{ node: 'Gold', type: 'main', index: 0 }], [{ node: 'Other', type: 'main', index: 0 }]] },
      },
    },
  };
  const sres = await executeWorkflow({
    workflow: switchWf,
    input: [{ id: 1, tier: 'gold' }, { id: 2, tier: 'basic' }],
    scope: SCOPE, env: ENV, nowIso: NOW,
  });
  assert.deepEqual(sres.run_data.Gold[0].outputs[0].map((i) => i.json.id), [1]);
  assert.deepEqual(sres.run_data.Other[0].outputs[0].map((i) => i.json.id), [2]);
});

test('Wave 2.1: Switch routes by per-rule condition groups; Filter honors groups', async () => {
  const switchWf = {
    id: 205,
    external_live_enabled: 0,
    graph: {
      nodes: [
        { id: 't', name: 'Start', type: 'trigger.manual', parameters: {} },
        {
          id: 's', name: 'Route', type: 'logic.switch',
          parameters: {
            rules: [
              { conditions: [{ field: '{{ $json.tier }}', operator: 'eq', value: 'gold', type: 'string' }], combinator: 'and', output_name: 'gold' },
              { conditions: [{ field: '{{ $json.amount }}', operator: 'gt', value: 1000, type: 'number' }], combinator: 'and', output_name: 'big' },
            ],
          },
        },
        { id: 'g', name: 'Gold', type: 'logic.set', parameters: { fields: { lane: 'gold' } } },
        { id: 'b', name: 'Big', type: 'logic.set', parameters: { fields: { lane: 'big' } } },
        { id: 'o', name: 'Other', type: 'logic.set', parameters: { fields: { lane: 'other' } } },
      ],
      connections: {
        Start: { main: [[{ node: 'Route', type: 'main', index: 0 }]] },
        Route: { main: [[{ node: 'Gold', type: 'main', index: 0 }], [{ node: 'Big', type: 'main', index: 0 }], [{ node: 'Other', type: 'main', index: 0 }]] },
      },
    },
  };
  const res = await executeWorkflow({
    workflow: switchWf,
    input: [
      { id: 1, tier: 'gold', amount: 10 },
      { id: 2, tier: 'basic', amount: 5000 },
      { id: 3, tier: 'basic', amount: 10 },
    ],
    scope: SCOPE, env: ENV, nowIso: NOW,
  });
  assert.deepEqual(res.run_data.Gold[0].outputs[0].map((i) => i.json.id), [1]);
  assert.deepEqual(res.run_data.Big[0].outputs[0].map((i) => i.json.id), [2]);
  assert.deepEqual(res.run_data.Other[0].outputs[0].map((i) => i.json.id), [3]);

  const filterWf = {
    id: 206,
    external_live_enabled: 0,
    graph: {
      nodes: [
        { id: 't', name: 'Start', type: 'trigger.manual', parameters: {} },
        {
          id: 'f', name: 'Keep', type: 'logic.filter',
          parameters: {
            conditions: [
              { field: '{{ $json.status }}', operator: 'eq', value: 'paid', type: 'string' },
              { field: '{{ $json.amount }}', operator: 'gt', value: 0, type: 'number' },
            ],
            combinator: 'and',
          },
        },
      ],
      connections: { Start: { main: [[{ node: 'Keep', type: 'main', index: 0 }]] } },
    },
  };
  const fres = await executeWorkflow({
    workflow: filterWf,
    input: [
      { id: 1, status: 'paid', amount: 10 },
      { id: 2, status: 'paid', amount: 0 },
      { id: 3, status: 'open', amount: 10 },
    ],
    scope: SCOPE, env: ENV, nowIso: NOW,
  });
  assert.deepEqual(fres.run_data.Keep[0].outputs[0].map((i) => i.json.id), [1]);
});

function mergeGraph(mode, extraParams = {}) {
  return {
    nodes: [
      { id: 't', name: 'Start', type: 'trigger.manual', parameters: {} },
      { id: 'a', name: 'Side A', type: 'logic.set', parameters: { fields: { side_a: 'A' } } },
      { id: 'b', name: 'Side B', type: 'logic.set', parameters: { fields: { side_b: 'B' } } },
      { id: 'm', name: 'Join', type: 'logic.merge', parameters: { mode, ...extraParams } },
    ],
    connections: {
      Start: { main: [[{ node: 'Side A', type: 'main', index: 0 }, { node: 'Side B', type: 'main', index: 0 }]] },
      'Side A': { main: [[{ node: 'Join', type: 'main', index: 0 }]] },
      'Side B': { main: [[{ node: 'Join', type: 'main', index: 1 }]] },
    },
  };
}
const MERGE_INPUT = [{ id: 1 }, { id: 2 }];

test('Wave 2.3: Merge waits for both inputs and executes once (append)', async () => {
  const res = await executeWorkflow({
    workflow: { id: 210, external_live_enabled: 0, graph: mergeGraph('append') },
    input: MERGE_INPUT, scope: SCOPE, env: ENV, nowIso: NOW,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.run_data.Join.length, 1, 'merge executed exactly once for two inputs');
  const out = res.run_data.Join[0].outputs[0];
  assert.equal(out.length, 4);
  assert.deepEqual(out.map((i) => i.json.id), [1, 2, 1, 2]);
  assert.equal(out[0].json.side_a, 'A');
  assert.equal(out[2].json.side_b, 'B');
});

test('Wave 2.3: Merge combine_by_index pairs items across inputs', async () => {
  const res = await executeWorkflow({
    workflow: { id: 211, external_live_enabled: 0, graph: mergeGraph('combine_by_index') },
    input: MERGE_INPUT, scope: SCOPE, env: ENV, nowIso: NOW,
  });
  const out = res.run_data.Join[0].outputs[0];
  assert.equal(out.length, 2);
  assert.deepEqual(out[0].json, { id: 1, side_a: 'A', side_b: 'B' });
  assert.deepEqual(out[1].json, { id: 2, side_a: 'A', side_b: 'B' });
});

test('Wave 2.3: Merge wait mode passes the first input through once both arrived; choose_branch picks an input', async () => {
  const waitRes = await executeWorkflow({
    workflow: { id: 212, external_live_enabled: 0, graph: mergeGraph('wait') },
    input: MERGE_INPUT, scope: SCOPE, env: ENV, nowIso: NOW,
  });
  assert.equal(waitRes.run_data.Join.length, 1);
  assert.deepEqual(waitRes.run_data.Join[0].outputs[0].map((i) => i.json), [
    { id: 1, side_a: 'A' },
    { id: 2, side_a: 'A' },
  ]);

  const chooseRes = await executeWorkflow({
    workflow: { id: 213, external_live_enabled: 0, graph: mergeGraph('choose_branch', { output_input_index: 1 }) },
    input: MERGE_INPUT, scope: SCOPE, env: ENV, nowIso: NOW,
  });
  assert.deepEqual(chooseRes.run_data.Join[0].outputs[0].map((i) => i.json), [
    { id: 1, side_b: 'B' },
    { id: 2, side_b: 'B' },
  ]);
});

test('Wave 2.3: Merge merge_by_key joins across inputs; single-input merge unchanged', async () => {
  const keyRes = await executeWorkflow({
    workflow: { id: 214, external_live_enabled: 0, graph: mergeGraph('merge_by_key', { key: 'id' }) },
    input: MERGE_INPUT, scope: SCOPE, env: ENV, nowIso: NOW,
  });
  const out = keyRes.run_data.Join[0].outputs[0];
  assert.equal(out.length, 2);
  assert.deepEqual(out[0].json, { id: 1, side_a: 'A', side_b: 'B' });

  const single = {
    nodes: [
      { id: 't', name: 'Start', type: 'trigger.manual', parameters: {} },
      { id: 'a', name: 'Side A', type: 'logic.set', parameters: { fields: { side_a: 'A' } } },
      { id: 'm', name: 'Join', type: 'logic.merge', parameters: { mode: 'append' } },
    ],
    connections: {
      Start: { main: [[{ node: 'Side A', type: 'main', index: 0 }]] },
      'Side A': { main: [[{ node: 'Join', type: 'main', index: 0 }]] },
    },
  };
  const singleRes = await executeWorkflow({
    workflow: { id: 215, external_live_enabled: 0, graph: single },
    input: MERGE_INPUT, scope: SCOPE, env: ENV, nowIso: NOW,
  });
  assert.equal(singleRes.run_data.Join.length, 1);
  assert.deepEqual(singleRes.run_data.Join[0].outputs[0].map((i) => i.json.id), [1, 2]);
});

test('Wave 2.4: Wait honors an absolute resume_at; legacy delay is unchanged', async () => {
  const wf = {
    id: 216,
    external_live_enabled: 0,
    graph: {
      nodes: [
        { id: 't', name: 'Start', type: 'trigger.manual', parameters: {} },
        { id: 'w', name: 'Hold', type: 'logic.wait', parameters: { resume_at: '2027-02-01T00:00:00.000Z' } },
      ],
      connections: { Start: { main: [[{ node: 'Hold', type: 'main', index: 0 }]] } },
    },
  };
  const res = await executeWorkflow({ workflow: wf, input: { id: 1 }, scope: SCOPE, env: ENV, nowIso: NOW });
  const held = res.run_data.Hold[0].outputs[0][0].json;
  assert.equal(held.resume_at, '2027-02-01T00:00:00.000Z');
  assert.equal(held.wait_until, '2027-02-01T00:00:00.000Z');
  assert.equal(held.wait_delay_minutes, Math.round((Date.parse('2027-02-01T00:00:00.000Z') - Date.parse(NOW)) / 60000));

  const legacy = {
    id: 217,
    external_live_enabled: 0,
    graph: {
      nodes: [
        { id: 't', name: 'Start', type: 'trigger.manual', parameters: {} },
        { id: 'w', name: 'Hold', type: 'logic.wait', parameters: { delay_minutes: 45 } },
      ],
      connections: { Start: { main: [[{ node: 'Hold', type: 'main', index: 0 }]] } },
    },
  };
  const lres = await executeWorkflow({ workflow: legacy, input: { id: 1 }, scope: SCOPE, env: ENV, nowIso: NOW });
  const lheld = lres.run_data.Hold[0].outputs[0][0].json;
  assert.equal(lheld.wait_delay_minutes, 45);
  assert.equal(lheld.resume_at, '2026-12-24T12:45:00.000Z');
  assert.equal(lheld.wait_until, undefined);
});

function httpWorkflow(nodeParams, id = 220) {
  return {
    id,
    external_live_enabled: 1,
    graph: {
      nodes: [
        { id: 't', name: 'Start', type: 'trigger.manual', parameters: {} },
        { id: 'h', name: 'Call API', type: 'external.http_request', parameters: nodeParams },
      ],
      connections: { Start: { main: [[{ node: 'Call API', type: 'main', index: 0 }]] } },
    },
  };
}
const LIVE_ENV = { RANKHUB_FLOWS: '1', FLOWS_EXTERNAL_LIVE_ENABLED: '1' };

test('Wave 2.2: HTTP auth is injected from the vault at run time — never stored, never logged', async () => {
  const credentialStore = createCredentialStore({ inMemory: true, env: { FLOWS_VAULT_KEY: 'parity-test-key' } });
  await credentialStore.createCredential(SCOPE, {
    name: 'CRM API Key', provider_kind: 'http_header',
    payload: { name: 'X-API-Key', value: 'SECRET_VALUE_123' },
  });
  await credentialStore.createCredential(SCOPE, {
    name: 'Bearer Cred', provider_kind: 'http_bearer',
    payload: { token: 'tok_secret_9' },
  });
  await credentialStore.createCredential(SCOPE, {
    name: 'Legacy Login', provider_kind: 'http_basic',
    payload: { username: 'marcos', password: 'pw_secret_7' },
  });

  const captured = [];
  const adapter = async (req) => { captured.push(req); return { status: 200, body: { ok: true } }; };

  const headerWf = httpWorkflow({
    method: 'GET', url: 'https://api.example.test/contacts',
    auth: { kind: 'header', credential_ref: 'CRM API Key' },
  });
  const res = await executeWorkflow({
    workflow: headerWf, input: { id: 1 }, scope: SCOPE,
    env: LIVE_ENV, nowIso: NOW, externalHttpAdapter: adapter, credentialStore,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].headers['X-API-Key'], 'SECRET_VALUE_123');
  assert.doesNotMatch(JSON.stringify(res.run_data), /SECRET_VALUE_123/);
  assert.doesNotMatch(JSON.stringify(headerWf.graph), /SECRET_VALUE_123/);

  const bearerWf = httpWorkflow({
    method: 'GET', url: 'https://api.example.test/me',
    auth: { kind: 'bearer', credential_ref: 'Bearer Cred' },
  }, 221);
  const bres = await executeWorkflow({
    workflow: bearerWf, input: { id: 1 }, scope: SCOPE,
    env: LIVE_ENV, nowIso: NOW, externalHttpAdapter: adapter, credentialStore,
  });
  assert.equal(bres.status, 'succeeded');
  assert.equal(captured[1].headers.Authorization, 'Bearer tok_secret_9');
  assert.doesNotMatch(JSON.stringify(bres.run_data), /tok_secret_9/);

  const basicWf = httpWorkflow({
    method: 'POST', url: 'https://legacy.example.test/submit',
    auth: { kind: 'basic', credential_ref: 'Legacy Login' },
  }, 222);
  const cres = await executeWorkflow({
    workflow: basicWf, input: { id: 1 }, scope: SCOPE,
    env: LIVE_ENV, nowIso: NOW, externalHttpAdapter: adapter, credentialStore,
  });
  const expectedBasic = `Basic ${Buffer.from('marcos:pw_secret_7', 'utf8').toString('base64')}`;
  assert.equal(captured[2].headers.Authorization, expectedBasic);
  assert.doesNotMatch(JSON.stringify(cres.run_data), /pw_secret_7/);
  assert.doesNotMatch(JSON.stringify(cres.run_data), new RegExp(expectedBasic.replace(/[+/=]/g, '\\$&')));
});

test('Wave 2.2: dark mode never resolves the vault and previews the auth reference masked', async () => {
  let adapterCalled = false;
  const wf = httpWorkflow({
    method: 'GET', url: 'https://api.example.test/contacts',
    auth: { kind: 'header', credential_ref: 'CRM API Key' },
  }, 223);
  wf.external_live_enabled = 0;
  const res = await executeWorkflow({
    workflow: wf, input: { id: 1 }, scope: SCOPE,
    env: ENV, nowIso: NOW,
    externalHttpAdapter: async () => { adapterCalled = true; return {}; },
    credentialStore: {
      resolveForRuntime: async () => { throw new Error('vault_must_not_be_touched_while_dark'); },
    },
  });
  assert.equal(adapterCalled, false);
  const out = res.run_data['Call API'][0].outputs[0][0].json;
  assert.equal(out.external_status, 'dark_dry_run_blocked');
  assert.equal(out.live_call_made, false);
  assert.deepEqual(out.request_preview.auth, { kind: 'header', credential_ref: 'CRM API Key', injected: false });
  assert.doesNotMatch(JSON.stringify(res.run_data), /SECRET/);
});

test('Wave 2.2: an unresolvable credential fails the node honestly in live mode', async () => {
  // G-21 contract change (2026-12-28): an unresolvable credential is a
  // needs_config node state, not a failed run — the run succeeds, no call is
  // made, and the reason names the credential reference only.
  const credentialStore = createCredentialStore({ inMemory: true, env: { FLOWS_VAULT_KEY: 'parity-test-key' } });
  const wf = httpWorkflow({
    method: 'GET', url: 'https://api.example.test/x',
    auth: { kind: 'bearer', credential_ref: 'Does Not Exist' },
  }, 224);
  let adapterCalled = false;
  const res = await executeWorkflow({
    workflow: wf, input: { id: 1 }, scope: SCOPE,
    env: LIVE_ENV, nowIso: NOW,
    externalHttpAdapter: async () => { adapterCalled = true; return { status: 200 }; },
    credentialStore,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(adapterCalled, false);
  const out = res.run_data['Call API'][0].outputs[0][0].json;
  assert.equal(out.external_status, 'needs_config');
  assert.equal(out.live_call_made, false);
  assert.match(out.needs_config_reason, /credential_unresolved:Does Not Exist/);
});

test('Wave 2.2: HTTP pagination follows page params and next-URL cursors', async () => {
  const pageCalls = [];
  const pageAdapter = async (req) => {
    pageCalls.push(req.query.page);
    if (req.query.page === 1) return [{ id: 1 }, { id: 2 }];
    if (req.query.page === 2) return [{ id: 3 }];
    return [];
  };
  const pageWf = httpWorkflow({
    method: 'GET', url: 'https://api.example.test/items',
    pagination: { mode: 'page_param', param: 'page', start: 1, max_pages: 5 },
  }, 225);
  const pres = await executeWorkflow({
    workflow: pageWf, input: { id: 0 }, scope: SCOPE,
    env: LIVE_ENV, nowIso: NOW, externalHttpAdapter: pageAdapter,
  });
  assert.equal(pres.status, 'succeeded');
  assert.deepEqual(pageCalls, [1, 2, 3]);
  const pout = pres.run_data['Call API'][0].outputs[0][0].json;
  assert.deepEqual(pout.response, [{ id: 1 }, { id: 2 }, { id: 3 }]);
  assert.deepEqual(pout.pagination, { mode: 'page_param', pages: 3 });

  const cursorAdapter = async (req) => {
    if (req.url.endsWith('/p2')) return { results: [{ id: 3 }], next: null };
    return { results: [{ id: 1 }, { id: 2 }], next: 'https://api.example.test/p2' };
  };
  const cursorWf = httpWorkflow({
    method: 'GET', url: 'https://api.example.test/feed',
    pagination: { mode: 'next_url', next_url_field: 'next', max_pages: 5 },
  }, 226);
  const cres = await executeWorkflow({
    workflow: cursorWf, input: { id: 0 }, scope: SCOPE,
    env: LIVE_ENV, nowIso: NOW, externalHttpAdapter: cursorAdapter,
  });
  const cout = cres.run_data['Call API'][0].outputs[0][0].json;
  assert.equal(cout.pagination.pages, 2);
  assert.equal(cout.response.length, 2);
  assert.deepEqual(cout.response[0].results, [{ id: 1 }, { id: 2 }]);
});

test('Wave 2.2: HTTP file responses land as verified binary envelopes', async () => {
  const wf = httpWorkflow({
    method: 'GET', url: 'https://api.example.test/report.csv',
    response_format: 'file', file_name: 'report.csv', mime_type: 'text/csv',
  }, 227);
  const res = await executeWorkflow({
    workflow: wf, input: { id: 1 }, scope: SCOPE,
    env: LIVE_ENV, nowIso: NOW,
    externalHttpAdapter: async () => ({ status: 200, body: 'a,b\n1,2' }),
  });
  assert.equal(res.status, 'succeeded');
  const item = res.run_data['Call API'][0].outputs[0][0];
  assert.equal(item.json.response_binary.fileName, 'report.csv');
  assert.ok(item.binary?.data, 'binary envelope attached');
  assert.equal(verifyBinaryEnvelope(item.binary.data).valid, true);
  assert.equal(decodeBinaryToUtf8(item.binary.data), 'a,b\n1,2');
});

test('Wave 1.2 + engine: a preserved errorWorkflow setting actually routes failures', async () => {
  const errWf = {
    id: 'err1',
    external_live_enabled: 0,
    graph: {
      nodes: [
        { id: 'et', name: 'Err Start', type: 'trigger.manual', parameters: {} },
        { id: 'es', name: 'Mark Handled', type: 'logic.set', parameters: { fields: { handled: true } } },
      ],
      connections: { 'Err Start': { main: [[{ node: 'Mark Handled', type: 'main', index: 0 }]] } },
    },
  };
  const mainWf = {
    id: 'main1',
    external_live_enabled: 0,
    graph: {
      nodes: [
        { id: 't', name: 'Start', type: 'trigger.manual', parameters: {} },
        { id: 'x', name: 'Call Missing', type: 'logic.execute_workflow', parameters: { workflow_id: 'missing-child' } },
      ],
      connections: { Start: { main: [[{ node: 'Call Missing', type: 'main', index: 0 }]] } },
      settings: { errorWorkflow: 'err1' },
    },
  };
  const res = await executeWorkflow({
    workflow: mainWf, input: { id: 1 }, scope: SCOPE, env: ENV, nowIso: NOW,
    subWorkflowResolver: async (scope, id) => (id === 'err1' ? errWf : null),
  });
  assert.equal(res.status, 'failed');
  assert.equal(res.error_workflow_result?.status, 'succeeded');
  assert.equal(res.error_workflow_result.run_data['Mark Handled'][0].outputs[0][0].json.handled, true);
});

test('Native starter templates: outcomes byte-identical to the unmodified-main baseline', async () => {
  const baseline = JSON.parse(readFileSync(new URL('./fixtures/flows-native-templates-baseline.json', import.meta.url), 'utf8'));
  const INPUT = {
    severity: 'routine',
    summary: 'Loose gutter bracket on east side',
    location_note: 'East fascia',
    customer_name: 'Alex Rivera',
    phone: '859-555-0100',
    email: 'alex@example.test',
    amount: 250,
    status: 'open',
    message: 'Need a roof estimate for a leak',
    text: 'Need a roof estimate for a leak',
    query: 'roof repair cost',
  };
  for (const tpl of STARTER_FLOW_TEMPLATES) {
    const res = await executeWorkflow({
      workflow: { id: 99, graph: tpl.graph, external_live_enabled: 0 },
      input: INPUT,
      scope: SCOPE,
      env: ENV,
      nowIso: NOW,
    });
    const nodes = {};
    for (const [name, entries] of Object.entries(res.run_data || {})) {
      nodes[name] = entries.map((e) => ({ status: e.status, outputs: e.outputs }));
    }
    const outcome = {
      status: res.status,
      pending_approvals: (res.pending_approvals || []).map((a) => ({ action_kind: a.action_kind, title: a.title })),
      nodes,
    };
    assert.deepEqual(outcome, baseline[tpl.template_key], `template ${tpl.template_key} outcome changed`);
  }
});
