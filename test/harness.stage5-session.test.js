// Harness Stage 5 — the approval queue as a session (ladder V70/V278).
// Read/session layer only: the session summary groups what is waiting, states
// the attention budget, names what expires soon, gives EVERY pending item its
// designed no-decision path, and reports the last 7 days of outcomes —
// including items that expired unacted. Nothing here decides or executes.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_stage5
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-stage5';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const P = await import('../src/harness/policy.js');
const SESSION = await import('../src/harness/approval-session.js');
const K = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const { parseScopes } = await import('../src/security.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `s5-${seq}@example.com`, password: 'longenough123', workspaceName: `S5 Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `s5-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const queue = (t, tool, extra = {}) => P.queueApproval(t.workspaceId, {
  projectId: t.projectId, tool, action: 'send', payload: { kind: 'tool', toolkit: 'crm', slug: 'x' },
  requester: { api_key_id: 7, kind: 'api-key' }, tier: 3, reason: 'test item', ...extra,
});

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('session: pending items group by tool with the attention budget stated, oldest first', async () => {
  const t = await tenant();
  await queue(t, 'crm/send-email');
  await queue(t, 'crm/send-email');
  await queue(t, 'field/job');
  const s = await SESSION.approvalSession(t.workspaceId, { projectId: t.projectId });
  assert.equal(s.pending_count, 3);
  assert.equal(s.attention.cap, 5);
  assert.equal(s.attention.within_cap, true);
  assert.equal(s.groups[0].tool, 'crm/send-email');
  assert.equal(s.groups[0].count, 2);
  assert.equal(s.items.length, 3);
  // every item carries its designed no-decision path (V278)
  for (const it of s.items) {
    assert.equal(it.no_decision.on_expiry, 'expires_unacted');
    assert.ok(it.expires_at, 'the expiry is named, not implied');
    assert.match(it.no_decision.effect, /never runs/);
  }
  assert.match(s.no_decision_default, /expires_unacted/);
});

test('session: over the attention cap is said plainly, and soon-expiring items are named', async () => {
  const t = await tenant();
  for (let i = 0; i < 6; i += 1) await queue(t, 'crm/send-email');
  const soon = await queue(t, 'books/pay', { expiresAt: new Date(Date.now() + 3600e3) });
  const s = await SESSION.approvalSession(t.workspaceId, { projectId: t.projectId });
  assert.equal(s.pending_count, 7);
  assert.equal(s.attention.within_cap, false);
  assert.match(s.attention.note, /over the attention budget/);
  // the default 24h TTL items are NOT "expiring soon" — only the 1h item is
  assert.equal(s.expiring_soon.window_hours, 4);
  assert.deepEqual(s.expiring_soon.ids, [soon.id]);
});

test('session: the 7-day history counts outcomes — executed, rejected, and expired unacted — with a median decision time', async () => {
  const t = await tenant();
  const a = await queue(t, 'crm/send-email');
  const b = await queue(t, 'crm/send-email');
  const c = await queue(t, 'crm/send-email');
  const now = Date.now();
  const createdAt = new Date(now - 3 * 3600e3).toISOString().slice(0, 23).replace('T', ' ');
  const decidedAt = new Date(now - 2 * 3600e3).toISOString();
  await q('UPDATE harness_approvals SET created_at=? WHERE id IN (?,?)', [createdAt, a.id, b.id]);
  await q("UPDATE harness_approvals SET status='executed', decided_at=?, decision_json=? WHERE id=?",
    [decidedAt.slice(0, 23).replace('T', ' '), JSON.stringify({ decision: 'approved', by: 1, at: decidedAt }), a.id]);
  await q("UPDATE harness_approvals SET status='rejected', decided_at=?, decision_json=? WHERE id=?",
    [decidedAt.slice(0, 23).replace('T', ' '), JSON.stringify({ decision: 'rejected', by: 1, at: decidedAt }), b.id]);
  await q("UPDATE harness_approvals SET status='expired' WHERE id=?", [c.id]);
  const s = await SESSION.approvalSession(t.workspaceId, { projectId: t.projectId });
  assert.equal(s.history_7d.by_status.executed, 1);
  assert.equal(s.history_7d.by_status.rejected, 1);
  assert.equal(s.history_7d.expired_unacted, 1, 'expiry is counted as an outcome, not silence');
  assert.ok(s.history_7d.median_time_to_decision_ms > 0);
});

test('session: tenant isolation and the tool surface — a scoped key reads its own workspace session only', async () => {
  const t = await tenant();
  const other = await tenant();
  await queue(t, 'crm/send-email');
  await queue(other, 'crm/send-email');
  await queue(other, 'crm/send-email');
  const mine = await SESSION.approvalSession(t.workspaceId, { projectId: t.projectId });
  assert.equal(mine.pending_count, 1);
  const theirs = await SESSION.approvalSession(other.workspaceId, { projectId: other.projectId });
  assert.equal(theirs.pending_count, 2);

  const k = await K.createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 's5 reader', scopes: ['read', 'run', 'toolkit:harness'] });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const auth = { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: parseScopes(row.scopes), apiKeyId: k.id, apiKey: row };
  const res = await runTool({ auth, toolkit: 'harness', slug: 'approvals', args: { project: t.projectId, action: 'session', run: true } });
  assert.equal(res.status, 200);
  assert.equal(res.body.session.pending_count, 1);
  assert.equal(res.body.session.attention.cap, 5);
});
