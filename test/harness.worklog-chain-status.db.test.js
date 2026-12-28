// Harness 503 fix (2026-12-27) — verifyChainStatus: the checkpoint-anchored
// chain check behind the Harness tab status header. The full verifyChain
// recompute over every work-log row took 21–23 s per /harness render at 359k
// rows and the memory spike got the web process hard-killed mid-render (bare
// 503 until LiteSpeed respawned it). These tests pin the shortcut's contract:
// (1) a mid-chain signed checkpoint + tail verifies with provenance showing
//     ONLY the tail was recomputed (verified_entries == tail length);
// (2) tampering BEFORE the checkpoint is covered by the signed checkpoint
//     (status ok) while the full verifyChain still catches it — the shortcut
//     trusts exactly the signature, nothing more;
// (3) tampering in the tail fails at that entry;
// (4) tampering with the checkpoint's stored head row fails as a mismatch;
// (5) a forged checkpoint signature fails;
// (6) with no checkpoint the status falls back to the full verify and a
//     tamper anywhere fails.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_h503 node --test test/harness.worklog-chain-status.db.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-h503';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const W = await import('../src/harness/worklog.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const email = `h503-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `H503 Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `h503-${seq}.example`]);
  return { workspaceId, userId, projectId: Number(p.insertId) };
}
const V = { verified: ['chain-status check'], not_checked: ['nothing else'] };
const entry = (t, n) => ({
  workspaceId: t.workspaceId, projectId: t.projectId, tool: 'field/board',
  actor: { user_id: t.userId }, request: { n }, response: { state: 'ok' },
  approver: { kind: 'auto' }, resultState: { state: 'read' }, state: 'read',
  summary: `chain status entry ${n}`, verified: V,
});
async function seed(t, count, start = 0) {
  for (let i = 0; i < count; i++) await W.writeEntry(entry(t, start + i));
}
const tamper = (ws, sequenceNo) => q('UPDATE harness_work_log SET summary = ? WHERE workspace_id = ? AND sequence_no = ?', ['tampered content', ws, sequenceNo]);

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('checkpoint + tail: status verifies only the tail, provenance says so', async () => {
  const t = await tenant();
  await seed(t, 1200);
  const cp = await W.createCheckpoint(t.workspaceId);
  assert.equal(cp.head_sequence_no, 1200);
  assert.ok(cp.signed, 'checkpoint must be signed under the test key');
  await seed(t, 800, 1200);
  const s = await W.verifyChainStatus(t.workspaceId);
  assert.equal(s.ok, true, `status must verify, got ${JSON.stringify(s)}`);
  assert.equal(s.entries, 2000, 'entries reports the whole chain length');
  assert.equal(s.verified_from, 1200, 'verified_from is the checkpoint head');
  assert.equal(s.verified_entries, 800, 'verified_entries is the TAIL length, not the chain length');
});

test('tamper before the checkpoint: status trusts the signature, full verify does not', async () => {
  const t = await tenant();
  await seed(t, 300);
  await W.createCheckpoint(t.workspaceId);
  await seed(t, 120, 300);
  await tamper(t.workspaceId, 42);
  const s = await W.verifyChainStatus(t.workspaceId);
  assert.equal(s.ok, true, 'pre-checkpoint tamper is covered by the signed checkpoint');
  assert.equal(s.verified_entries, 120);
  const full = await W.verifyChain(t.workspaceId);
  assert.equal(full.ok, false, 'the full verify still catches the pre-checkpoint tamper');
  assert.equal(full.at_sequence_no, 42);
});

test('tamper in the tail fails at that entry', async () => {
  const t = await tenant();
  await seed(t, 300);
  await W.createCheckpoint(t.workspaceId);
  await seed(t, 200, 300);
  await tamper(t.workspaceId, 350);
  const s = await W.verifyChainStatus(t.workspaceId);
  assert.equal(s.ok, false);
  assert.equal(s.at_sequence_no, 350);
  assert.equal(s.reason, 'entry_hash_mismatch');
  assert.equal(s.verified_from, 300);
});

test('tamper with the checkpoint head row fails as checkpoint_mismatch', async () => {
  const t = await tenant();
  await seed(t, 300);
  await W.createCheckpoint(t.workspaceId);
  await seed(t, 50, 300);
  await q('UPDATE harness_work_log SET entry_hash = ? WHERE workspace_id = ? AND sequence_no = 300', ['f'.repeat(64), t.workspaceId]);
  const s = await W.verifyChainStatus(t.workspaceId);
  assert.equal(s.ok, false);
  assert.equal(s.reason, 'checkpoint_mismatch');
  assert.equal(s.at_sequence_no, 300);
});

test('a forged checkpoint signature fails', async () => {
  const t = await tenant();
  await seed(t, 200);
  await W.createCheckpoint(t.workspaceId);
  await seed(t, 20, 200);
  await q('UPDATE harness_checkpoints SET signature = ? WHERE workspace_id = ?', ['a'.repeat(64), t.workspaceId]);
  const s = await W.verifyChainStatus(t.workspaceId);
  assert.equal(s.ok, false);
  assert.equal(s.reason, 'checkpoint_signature_invalid');
});

test('no checkpoint: falls back to the full verify, tamper anywhere fails', async () => {
  const t = await tenant();
  await seed(t, 120);
  const s = await W.verifyChainStatus(t.workspaceId);
  assert.equal(s.ok, true);
  assert.equal(s.verified_from, 0, 'fallback reports verification from genesis');
  assert.equal(s.verified_entries, 120, 'fallback verified every entry');
  await tamper(t.workspaceId, 60);
  const s2 = await W.verifyChainStatus(t.workspaceId);
  assert.equal(s2.ok, false);
  assert.equal(s2.at_sequence_no, 60);
});

test('checkpoint at the head with an empty tail verifies with zero tail work', async () => {
  const t = await tenant();
  await seed(t, 200);
  await W.createCheckpoint(t.workspaceId);
  const s = await W.verifyChainStatus(t.workspaceId);
  assert.equal(s.ok, true);
  assert.equal(s.entries, 200);
  assert.equal(s.verified_from, 200);
  assert.equal(s.verified_entries, 0);
});
