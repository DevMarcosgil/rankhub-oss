import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { humanOwner, actionDigest, emailDigest, validateReview, trustedRole } from '../src/harness/approval-identity.js';

const auth = { kind: 'session', workspace: {id: 7}, user: { id: 12, role: 'owner' } };
const row = { id: 1, workspace_id: 7, project_id: 31, action: 'send', tool: 'crm/messages', policy_hash: 'v1',
  requester: {api_key_id: 3}, payload: {args: {params: {to: 'a@test.invalid', body: 'hi'}}}, expires_at: '2030-01-01' };

test('decisions require an unproxied owner session in the same workspace', () => {
  assert.ok(humanOwner(auth, 7));
  for (const patch of [{user: {id: 12, role: 'admin'}}, {kind: 'api-key'}, {apiKeyId: 5}, {kind: 'delegate'},
    {internal: true}, {support: true}, {impersonator: {}}, {harnessApproval: {}}, {harnessOrigin: {}}]) {
    assert.equal(humanOwner({...auth, ...patch}, 7), false);
  }
  assert.equal(humanOwner(auth, 8), false);
  assert.equal(humanOwner(null, 7), false);
});

test('credential identity is never inherited from model inputs', () => {
  assert.equal(trustedRole({kind: 'api-key', apiKey: {scopes: ['run']}}, {role_id:'owner'}), null);
  assert.equal(trustedRole({kind: 'api-key', apiKey: {scopes: '["role:worker"]'}}, {role_id:'owner'}), 'worker');
});

test('review digest pins every decision to the displayed job, payload, deadline and policy', () => {
  const reviewHash = actionDigest(row);
  const request = { auth, projectId: 31, reviewHash };
  assert.doesNotThrow(() => validateReview(row, request));
  for (const change of [{id: 2}, {tool: 'x'}, {action: 'y'}, {policy_hash:'v2'}, {requester:{api_key_id: 4}},
    {expires_at:'2031-01-01'}, {payload:{args:{params:{to:'b@test.invalid',body:'hi'}}}}]) {
    assert.throws(() => validateReview({...row, ...change}, request), {code: 'approval_changed'});
  }
  assert.throws(() => validateReview(row, {...request, projectId: 32}), {code:'not_found'});
  assert.throws(() => validateReview(row, {...request, reviewHash: null}), {code:'approval_changed'});
});

test('email content binding checks blind copies, destination and both body formats', () => {
  const message = {id: 5, project_id:31, workspace_id:7, body:'body', subject:'subject', destination:'a@test.invalid'};
  const hash = emailDigest(message);
  for (const key of ['cc', 'bcc', 'subject', 'destination', 'body', 'body_html', 'project_id', 'sender_id']) {
    assert.notEqual(hash, emailDigest({...message, [key]:'changed'}));
  }
  assert.equal(hash, emailDigest({...message, status:'blocked'}));
});

test('both claims use atomic database deadlines and scope checks', async () => {
  const policy = await readFile(new URL('../src/harness/policy.js', import.meta.url), 'utf8');
  const claims = policy.match(/UPDATE harness_approvals SET status = '(executing|rejected)'[^"]+/g);
  assert.equal(claims.length, 2);
  for (const claim of claims) {
    assert.match(claim, /expires_at > UTC_TIMESTAMP\(3\)/);
    assert.match(claim, /project_id = \?/);
    assert.match(claim, /status = 'pending'/);
  }
});
