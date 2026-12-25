// test/site-harness.pure.test.js — Site Harness gateway client (pure: a
// stub fetch stands in for the gateway; no network, no database).
// Written failing-first for the Phase 4 integration: these tests were
// authored against the brief before src/harness/site-harness-gateway.js
// existed, and each assertion can fail — including the hostile cases
// (a refusal must surface verbatim, an unverified op must never reach
// the gateway's /execute).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGatewayClient, executionRefusal, GatewayRefusal } from '../src/harness/site-harness-gateway.js';

// Fixture shaped exactly like the real gateway (registry of Dec 22,
// 2026): two sites whose operation counts the listing must carry
// unaltered, and MDN's real operation set — whoami promoted-verified,
// ping failed its probe (405) and stays uncallable.
const SITES = [
  { domain: 'verticalagent.app', tier: 'owned', model_version: 2, operations: 453 },
  { domain: 'developer.mozilla.org', tier: 'public', model_version: 1, operations: 7 },
];
const MDN_OPS = [
  { operation_id: 'get_api_v1_whoami', method: 'GET', path: '/api/v1/whoami', group: 'api', evidence: 'bundle-reference', callable: true, callable_reason: 'promoted: verified by live probe' },
  { operation_id: 'get_api_v1_ping', method: 'GET', path: '/api/v1/ping', group: 'api', evidence: 'bundle-reference', callable: false, callable_reason: 'bundle-reference unverified (probe: HTTP 405)' },
  { operation_id: 'post_api_v1_search', method: 'POST', path: '/api/v1/search', group: 'api', evidence: 'observed', callable: true, callable_reason: 'observed' },
];

function stubGateway({ executeStatus = 200, executePayload = { http_status: 200 } } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET' });
    const respond = (status, payload) => ({ status, json: async () => payload });
    if (url.endsWith('/sites')) return respond(200, { sites: SITES });
    if (url.includes('/sites/developer.mozilla.org/operations')) return respond(200, { site: 'developer.mozilla.org', operations: MDN_OPS });
    if (url.endsWith('/execute')) return respond(executeStatus, executePayload);
    return respond(404, { error: 'not_found' });
  };
  return { calls, client: createGatewayClient({ baseUrl: 'http://127.0.0.1:8765', apiKey: 'shk_test', fetchImpl }) };
}

test('listing: site counts come back exactly as the gateway registry reports them', async () => {
  const { client } = stubGateway();
  const sites = await client.listSites();
  assert.equal(sites.length, 2);
  assert.deepEqual(
    Object.fromEntries(sites.map((s) => [s.domain, s.operations])),
    { 'verticalagent.app': 453, 'developer.mozilla.org': 7 },
    'the tool layer must not invent, drop or recount operations');
  const ops = await client.listOperations('developer.mozilla.org');
  assert.equal(ops.length, MDN_OPS.length, 'operations listing returns every modeled op, unaltered');
  assert.equal(ops.filter((o) => o.callable).length, 2, 'of the fixture ops, exactly the verified/observed reads are callable');
});

test('out-of-scope execution: the gateway 403 surfaces verbatim and is never retried', async () => {
  const { client, calls } = stubGateway({
    executeStatus: 403,
    executePayload: { error: 'out_of_scope', detail: 'key key_test has no scope for developer.mozilla.org/get_api_v1_whoami' },
  });
  await assert.rejects(
    () => client.executeRead('developer.mozilla.org', 'get_api_v1_whoami'),
    (e) => e instanceof GatewayRefusal && e.status === 403 && e.gatewayError === 'out_of_scope'
      && /no scope/.test(e.message),
    'a scope refusal must reach the caller as a refusal, not a result');
  assert.equal(calls.filter((c) => c.url.endsWith('/execute')).length, 1, 'no retry after a refusal');
});

test('unverified op: refused before dispatch — /execute is never called', async () => {
  const { client, calls } = stubGateway();
  await assert.rejects(
    () => client.executeRead('developer.mozilla.org', 'get_api_v1_ping'),
    (e) => e instanceof GatewayRefusal && e.gatewayError === 'operation_not_callable');
  assert.equal(calls.filter((c) => c.url.endsWith('/execute')).length, 0,
    'an unverified op must not be dispatched to the gateway at all');
  assert.equal(executionRefusal(MDN_OPS[1]).startsWith('operation_not_callable'), true);
});

test('read-ops only: a callable write op is still refused from RankHub', async () => {
  const { client, calls } = stubGateway();
  await assert.rejects(
    () => client.executeRead('developer.mozilla.org', 'post_api_v1_search'),
    (e) => e instanceof GatewayRefusal && e.gatewayError === 'read_ops_only');
  assert.equal(calls.filter((c) => c.url.endsWith('/execute')).length, 0);
  assert.equal(executionRefusal(null), 'unknown_operation');
  assert.equal(executionRefusal(MDN_OPS[0]), null, 'a verified GET op is executable');
});
