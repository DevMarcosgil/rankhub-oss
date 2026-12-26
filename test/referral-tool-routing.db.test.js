// Referral pilot — harness/activation-funnel action routing through the tool
// registry, in the shapes real callers use:
//   - run=false (read path): the tool runner strips `action`, so agents pass
//     `mode` — the handler must honor it (same fallback as harness/live-edit);
//   - no action at all defaults to the scoreboard;
//   - a non-platform workspace with an API key gets the empty answer, never
//     another tenant's funnel.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables } from './helpers.js';

const { closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const activation = await import('../src/activation-events.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');

let wsId;
before(async () => {
  await ensureTestDb();
  await resetTables();
  ({ workspaceId: wsId } = await createWorkspaceWithOwner({ workspaceName: 'Routing Co', email: 'routing@example.com', password: 'localtestonly', name: 'Rue Routing', plan: 'free' }));
});
after(async () => { await closePool(); });

const call = (over = {}) => getTool('harness/activation-funnel').handler({
  workspace: { id: 1 }, user: { role: 'owner' },
  req: { auth: {}, body: {}, query: {} }, input: { params: {} }, ...over,
});

test('mode=funnel in the query routes to the single-workspace funnel', async () => {
  const res = await call({ req: { auth: {}, body: {}, query: { mode: 'funnel', workspace_id: String(wsId) } } });
  assert.equal(res.state, 'ok');
  assert.ok(res.funnel, 'funnel payload present');
  assert.equal(res.funnel.workspace_id, wsId);
  assert.deepEqual(res.funnel.reached, ['signup'], 'the signup stamp from createWorkspaceWithOwner is there');
  assert.ok(await activation.activationEventRow(wsId, 'signup'), 'stamp row exists');
});

test('no action defaults to the scoreboard', async () => {
  const res = await call();
  assert.equal(res.state, 'ok');
  assert.equal(res.counts.signup, 1);
  assert.ok(Array.isArray(res.workspaces));
});

test('a foreign workspace API key gets the empty answer', async () => {
  const res = await call({ workspace: { id: 4242 }, user: { role: 'owner' }, req: { auth: { apiKeyId: 9 }, body: {}, query: { mode: 'funnel', workspace_id: String(wsId) } } });
  assert.equal(res.state, 'empty');
  assert.equal(res.funnel, undefined);
});
