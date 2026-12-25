// Harness Wave 2 chain fix (2026-12-15) — regression tests for the live hash-chain failure:
// with HARNESS_WORKLOG on, harness/activity-verify reported entry_hash_mismatch at a paid
// traffic entry. Root cause: cost_usd is a DECIMAL(12,4) column, but the entry hash was
// computed over the unrounded JS number (DataForSEO costs carry 5–6 decimal places), so the
// recompute over the stored (rounded) value could never match the stored hash. These tests
// pin: (1) costs beyond 4dp verify after the round-trip, (2) a large nested payload verifies,
// (3) tampering still fails, (4) a pre-fix legacy row (hash over unrounded cost, stored cost
// rounded by the column) is anchored — original cost recovered and attested in a later chain
// entry — after which the chain verifies, and tampering with the legacy row fails again,
// (5) a memory-update call through dispatch logs state 'written', not 'read',
// (6) the chain-anchor TOOL through dispatch: the owner's API key can run it (a role check
// can(auth,'admin') can never pass for a key — found live at the first go-live attempt),
// a member role is refused (hidden as 404 by the Stress #56 rule).
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_w2chainfix
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w2';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const W = await import('../src/harness/worklog.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const email = `w2cf-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `W2CF Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `w2cf-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const keyAuth = async (t, scopes = ['read', 'run', 'write']) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'w2cf test', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row }, keyId: k.id };
};
const V = { verified: ['chainfix check'], not_checked: ['nothing else'] };
const baseEntry = (t, extra = {}) => ({
  workspaceId: t.workspaceId, projectId: t.projectId, tool: 'traffic/competitor-monitoring',
  actor: { user_id: t.userId }, request: { probe: true }, response: { state: 'ok' },
  approver: { kind: 'auto' }, resultState: { state: 'spent' }, state: 'spent',
  summary: 'chainfix probe entry', verified: V, ...extra,
});

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('a cost with more than 4 decimal places verifies after the storage round-trip', async () => {
  const t = await tenant();
  await W.writeEntry(baseEntry(t, { costUsd: 0.00225 }));            // 5dp DataForSEO-style price
  await W.writeEntry(baseEntry(t, { costUsd: 1.375683 }));           // 6dp
  await W.writeEntry(baseEntry(t, { costUsd: 0.030000000000000004 })); // JS float-noise sum
  await W.writeEntry(baseEntry(t, { costUsd: 0.011 }));              // clean 4dp control
  const v = await W.verifyChain(t.workspaceId);
  assert.equal(v.ok, true, `chain must verify, got ${JSON.stringify(v)}`);
  assert.equal(v.entries, 4);
  const rows = await W.listEntries(t.workspaceId, {});
  assert.equal(rows[3].cost_usd, W.storageCost(0.00225), 'the stored cost is the storage-precision value the hash covers');
});

test('a large deeply-nested payload verifies after the storage round-trip', async () => {
  const t = await tenant();
  const competitors = Array.from({ length: 60 }, (_, i) => ({
    domain: `competitor-${i}.example`, rank: i + 1, visibility: 0.30000000000000004 / (i + 1),
    traffic_share: 1 / 3, lat: 37.964177123456, lng: -84.392408, name: `Café ☕ Roofing ${i}`,
    task_id: 1234567890123456789, scores: [0.123456789012345678, 1e21, 5e-7, -0.0, 1.50],
    nested: { level1: { level2: { level3: [{ deep: 'ünïcode ✓', values: [0.1, 0.2, 0.30000000000000004] }] } } },
  }));
  await W.writeEntry(baseEntry(t, {
    request: { tool: 'traffic/competitor-monitoring', args: { project: t.projectId, competitors } },
    response: { state: 'ok', rows: competitors.length, totals: { cost: 0.00225, share: 0.3333333333333333 } },
    costUsd: 0,
  }));
  const v = await W.verifyChain(t.workspaceId);
  assert.equal(v.ok, true, `chain must verify, got ${JSON.stringify(v)}`);
});

test('tampering with a stored entry still fails verification', async () => {
  const t = await tenant();
  await W.writeEntry(baseEntry(t, { costUsd: 0.0023, summary: 'first' }));
  await W.writeEntry(baseEntry(t, { costUsd: 0.0023, summary: 'second' }));
  assert.equal((await W.verifyChain(t.workspaceId)).ok, true);
  await q('UPDATE harness_work_log SET cost_usd = 9.9999 WHERE workspace_id = ? AND sequence_no = 1', [t.workspaceId]);
  const v = await W.verifyChain(t.workspaceId);
  assert.equal(v.ok, false); assert.equal(v.at_sequence_no, 1);
});

test('a pre-fix legacy row anchors (original cost recovered), verifies, and tamper after anchor fails', async () => {
  const t = await tenant();
  // Simulate the pre-fix write exactly: hash computed over the UNROUNDED cost 0.00225 while
  // the DECIMAL(12,4) column stored 0.0023 (the insert below lets the column round it).
  const fields = {
    workspace_id: t.workspaceId, project_id: t.projectId, sequence_no: 1,
    tool: 'traffic/competitor-monitoring',
    actor_json: { user_id: t.userId }, request_json: { tool: 'traffic/competitor-monitoring', args: { project: t.projectId } },
    response_json: { state: 'ok', status: 200 }, approver_json: { kind: 'auto' },
    result_state_json: { state: 'spent' }, state: 'spent', summary: 'legacy traffic entry',
    role_id: null, cost_usd: 0.00225, verified_json: V, prev_hash: '',
  };
  const legacyHash = W.entryHashFor(fields);
  await q(`INSERT INTO harness_work_log (workspace_id, project_id, sequence_no, tool, actor_json, request_json, response_json, approver_json, result_state_json, state, summary, role_id, cost_usd, verified_json, prev_hash, entry_hash)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [t.workspaceId, t.projectId, 1, fields.tool, JSON.stringify(fields.actor_json), JSON.stringify(fields.request_json),
     JSON.stringify(fields.response_json), JSON.stringify(fields.approver_json), JSON.stringify(fields.result_state_json),
     fields.state, fields.summary, null, 0.00225, JSON.stringify(V), '', legacyHash]);
  const stored = await one('SELECT cost_usd FROM harness_work_log WHERE workspace_id = ? AND sequence_no = 1', [t.workspaceId]);
  assert.equal(Number(stored.cost_usd), 0.0023, 'the column rounded the cost, as in production');
  // A normal post-fix entry chained on top of the legacy row.
  await W.writeEntry(baseEntry(t, { costUsd: 0.011, summary: 'post-fix entry' }));
  const before = await W.verifyChain(t.workspaceId);
  assert.equal(before.ok, false, 'unanchored legacy row must fail verification');
  assert.equal(before.at_sequence_no, 1);
  assert.equal(typeof W.anchorLegacyEntries, 'function', 'anchorLegacyEntries exists');
  const anchor = await W.anchorLegacyEntries(t.workspaceId, { actor: { user_id: t.userId } });
  assert.equal(anchor.anchored, 1);
  assert.equal(anchor.recovered[1], 0.00225, 'the original pre-rounding cost is recovered and attested');
  const after = await W.verifyChain(t.workspaceId);
  assert.equal(after.ok, true, `anchored chain must verify, got ${JSON.stringify(after)}`);
  assert.deepEqual(after.legacy, [{ sequence_no: 1, mode: 'anchor-recovered' }]);
  const bundle = await W.exportBundle(t.workspaceId);
  assert.equal(bundle.chain.ok, true);
  // Tampering with the legacy row after the anchor breaks it again.
  await q("UPDATE harness_work_log SET summary = 'tampered legacy' WHERE workspace_id = ? AND sequence_no = 1", [t.workspaceId]);
  const tampered = await W.verifyChain(t.workspaceId);
  assert.equal(tampered.ok, false); assert.equal(tampered.at_sequence_no, 1);
});

test('the chain-anchor tool through dispatch: owner key anchors, member role is refused', async () => {
  const t = await tenant(); const { auth } = await keyAuth(t);
  // Same legacy construction as the anchor unit test: hash over the unrounded cost.
  const legacyFields = {
    workspace_id: t.workspaceId, project_id: t.projectId, sequence_no: 1,
    tool: 'traffic/competitor-monitoring', actor_json: { user_id: t.userId },
    request_json: { probe: 'legacy' }, response_json: { state: 'ok' }, approver_json: { kind: 'auto' },
    result_state_json: { state: 'spent' }, state: 'spent', summary: 'pre-fix legacy entry',
    role_id: null, cost_usd: 0.00225, verified_json: V, prev_hash: '',
  };
  await q(`INSERT INTO harness_work_log (workspace_id, project_id, sequence_no, tool, actor_json, request_json, response_json, approver_json, result_state_json, state, summary, role_id, cost_usd, verified_json, prev_hash, entry_hash)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [t.workspaceId, t.projectId, 1, legacyFields.tool, JSON.stringify(legacyFields.actor_json), JSON.stringify(legacyFields.request_json),
     JSON.stringify(legacyFields.response_json), JSON.stringify(legacyFields.approver_json), JSON.stringify(legacyFields.result_state_json),
     'spent', legacyFields.summary, null, 0.00225, JSON.stringify(V), '', W.entryHashFor(legacyFields)]);
  assert.equal((await W.verifyChain(t.workspaceId)).ok, false);
  // A member-role caller is refused (dispatch hides the refusal as a 404).
  const memberAuth = { ...auth, user: { ...t.user, role: 'member' } };
  const refused = await runTool({ auth: memberAuth, toolkit: 'harness', slug: 'chain-anchor', args: { project: t.projectId, run: true, confirm: true } });
  assert.equal(refused.status, 404, `member must be refused, got ${refused.status}`);
  assert.equal((await W.verifyChain(t.workspaceId)).ok, false, 'a refused anchor writes nothing');
  // The owner's key anchors it.
  const res = await runTool({ auth, toolkit: 'harness', slug: 'chain-anchor', args: { project: t.projectId, run: true, confirm: true } });
  assert.equal(res.status, 200, `owner anchor must succeed, got ${res.status}: ${JSON.stringify(res.body).slice(0, 200)}`);
  assert.equal(res.body.anchored, 1);
  assert.equal((await W.verifyChain(t.workspaceId)).ok, true);
});

test('a memory-update call through dispatch logs state written, not read', async () => {
  const t = await tenant(); const { auth } = await keyAuth(t);
  const res = await runTool({ auth, toolkit: 'harness', slug: 'memory-update', args: { project: t.projectId, run: true, body_md: 'Carrying: chain fix verification note.' } });
  assert.equal(res.status, 200);
  const rows = await W.listEntries(t.workspaceId, { projectId: t.projectId });
  const call = rows.find((e) => e.tool === 'harness/memory-update');
  assert.ok(call, 'the dispatch wrote a row for the memory-update call');
  assert.equal(call.state, 'written', `memory-update must log as written, got ${call.state}`);
});
