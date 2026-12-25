// Day 1 (Dec 20, 2026): mail failure modes. A transient send failure must not
// silently destroy a seat invitation or an account token.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables } from './helpers.js';
await ensureTestDb();
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { createInvitation, emailAccountToken } = await import('../src/accounts.js');
const { one, closePool } = await import('../src/db.js');
before(async () => { await resetTables(); });
after(async () => { await closePool(); });
const failMailer = async () => ({ sent: false });

test('undelivered seat invitation stays pending and acceptable', async () => {
  const owner = await createWorkspaceWithOwner({ email: 'day1-owner@example.org', password: 'test-day1-only!', workspaceName: 'Day1', plan: 'internal' });
  const r = await createInvitation({ workspaceId: owner.workspaceId, invitedBy: owner.userId, email: 'seat@example.org', role: 'member' }, { mailer: failMailer });
  assert.equal(r.ok, false);
  assert.equal(r.undelivered, true);
  const row = await one('SELECT revoked_at, accepted_at FROM workspace_invitations WHERE workspace_id=? AND email=?', [owner.workspaceId, 'seat@example.org']);
  assert.ok(row, 'invitation row exists');
  assert.equal(row.revoked_at, null, 'not revoked on mail failure');
  assert.equal(row.accepted_at, null);
});

test('undelivered verify/reset token stays live until expiry', async () => {
  const owner = await createWorkspaceWithOwner({ email: 'day1-token@example.org', password: 'test-day1-only!', workspaceName: 'Day1T', plan: 'internal' });
  const user = await one('SELECT * FROM users WHERE id=?', [owner.userId]);
  const r = await emailAccountToken(user, 'reset', { mailer: failMailer });
  assert.deepEqual(r, { sent: false });
  const live = await one("SELECT COUNT(*) n FROM account_tokens WHERE user_id=? AND purpose='reset' AND consumed_at IS NULL", [owner.userId]);
  assert.equal(Number(live.n), 1, 'token not consumed on mail failure');
});
