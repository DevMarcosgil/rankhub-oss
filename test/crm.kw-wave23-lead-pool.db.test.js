// test/crm.kw-wave23-lead-pool.db.test.js - KW Wave 2 F5: lead pool, claim, pause & routing settings.
// Failing-first proofs from the feature sketch:
//  - the feature ships dark: default mode is 'direct' and intake pools nothing;
//  - in pool mode a new form lead lands in the pool unowned;
//  - two claims on one lead produce exactly one owner (the loser is refused);
//  - a paused user receives no round-robin assignments;
//  - round-robin mode assigns at intake, skipping paused members.
// Invented data only; nothing is sent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { tx, createContact } = await import('../src/crm/store.js');
const pool = await import('../src/crm/lead-pool.js');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

const count = async (sql, args = []) => Number((await one(sql, args)).n);

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  return { workspaceId, projectId, userId, scope };
}
async function member(t, email) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, 'x', 'Member', 'member']);
  const userId = Number(u.insertId);
  await q('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?,?,?)', [t.workspaceId, userId, 'member']);
  return userId;
}
const formLead = (t, name) => tx((db) => createContact(db, t.scope, { name, email: `${name.replace(/\s/g, '.').toLowerCase()}@example.com`, source: 'form' }));

test('ships dark: default mode is direct and a form lead is not pooled', async () => {
  const t = await tenant('f5-dark@example.com');
  const s = await pool.getRoutingSettings(t.scope);
  assert.equal(s.mode, 'direct');
  const c = await formLead(t, 'Dark Lead');
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_lead_pool WHERE workspace_id=?', [t.workspaceId]), 0);
  const after = await one('SELECT owner_id FROM crm_contacts WHERE id=?', [c.id]);
  assert.equal(after.owner_id, null);
});

test('pool mode: a form lead lands in the pool unowned and is listed open', async () => {
  const t = await tenant('f5-pool@example.com');
  await pool.saveRoutingSettings(t.scope, { mode: 'pool' });
  const c = await formLead(t, 'Pool Lead');
  const rows = await pool.listPool(t.scope, { open: true });
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].contact_id), Number(c.id));
  assert.equal(rows[0].claimed_by, null);
  assert.equal(rows[0].contact_name, 'Pool Lead');
});

test('two claims on one lead produce exactly one owner', async () => {
  const t = await tenant('f5-claim@example.com');
  const other = await member(t, 'f5-other@example.com');
  await pool.saveRoutingSettings(t.scope, { mode: 'pool' });
  const c = await formLead(t, 'Claimed Lead');
  const [row] = await pool.listPool(t.scope, { open: true });
  const mine = await pool.claimLead({ ...t.scope }, row.id);
  assert.equal(Number(mine.claimed_by), t.userId);
  const contact = await one('SELECT owner_id FROM crm_contacts WHERE id=?', [c.id]);
  assert.equal(Number(contact.owner_id), t.userId);
  await assert.rejects(() => pool.claimLead({ ...t.scope, userId: other }, row.id), (e) => e.crm && e.statusCode === 409);
  const still = await one('SELECT owner_id FROM crm_contacts WHERE id=?', [c.id]);
  assert.equal(Number(still.owner_id), t.userId, 'the losing claim did not steal ownership');
  assert.equal((await pool.listPool(t.scope, { open: true })).length, 0);
});

test('round-robin intake assigns owners in rotation and skips a paused member', async () => {
  const t = await tenant('f5-rr@example.com');
  const second = await member(t, 'f5-second@example.com');
  await pool.saveRoutingSettings(t.scope, { mode: 'round_robin' });
  const a = await formLead(t, 'Lead One');
  const b = await formLead(t, 'Lead Two');
  const owners = [Number((await one('SELECT owner_id FROM crm_contacts WHERE id=?', [a.id])).owner_id), Number((await one('SELECT owner_id FROM crm_contacts WHERE id=?', [b.id])).owner_id)];
  assert.deepEqual([...owners].sort(), [t.userId, second].sort(), 'the two leads went to two different members');
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_lead_pool WHERE workspace_id=?', [t.workspaceId]), 0, 'round-robin assigns directly, no pool rows');
  // Pause the owner of the next turn: both new leads must land on the other member.
  const nextUp = await pool.nextAssignee(t.scope);
  await pool.setPaused(t.scope, nextUp, true);
  const c = await formLead(t, 'Lead Three');
  const d = await formLead(t, 'Lead Four');
  for (const lead of [c, d]) {
    const o = Number((await one('SELECT owner_id FROM crm_contacts WHERE id=?', [lead.id])).owner_id);
    assert.notEqual(o, nextUp, 'a paused member received a round-robin assignment');
  }
  await pool.setPaused(t.scope, nextUp, false);
  const e = await formLead(t, 'Lead Five');
  assert.equal(Number((await one('SELECT owner_id FROM crm_contacts WHERE id=?', [e.id])).owner_id), nextUp, 'unpausing restores the rotation');
});

test('routing settings validate the mode and round-trip the source list', async () => {
  const t = await tenant('f5-settings@example.com');
  await assert.rejects(() => pool.saveRoutingSettings(t.scope, { mode: 'sideways' }), (e) => e.crm && e.statusCode === 400);
  const saved = await pool.saveRoutingSettings(t.scope, { mode: 'pool', sources: ['form', 'webhook'] });
  assert.deepEqual(saved.sources, ['form', 'webhook']);
  // A source outside the enrolled list is not pooled even in pool mode.
  await tx((db) => createContact(db, t.scope, { name: 'Manual Entry', email: 'manual@example.com', source: 'manual' }));
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_lead_pool WHERE workspace_id=?', [t.workspaceId]), 0);
  const c = await formLead(t, 'Form Lead');
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_lead_pool WHERE workspace_id=? AND contact_id=?', [t.workspaceId, c.id]), 1);
});
