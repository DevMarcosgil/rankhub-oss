import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ensureTestDb, resetTables } from './helpers.js';

const { closePool, q } = await import('../src/db.js');
const { accessFor, getAssignment, getRoleMatrix, rosContext, setAssignment, setRoleAccess } = await import('../src/ui/roles.js');

before(async () => { await ensureTestDb(); await resetTables(); });
after(closePool);

test('assignments and saved overrides are scoped to the workspace and cannot grant the owner seat', async () => {
  const insertWorkspace = async slug => (await q('INSERT INTO workspaces (name, slug) VALUES (?, ?)', [slug, slug])).insertId;
  const a = await insertWorkspace('ros-roles-a');
  const b = await insertWorkspace('ros-roles-b');
  const insertUser = async (wid, role, email) =>
    (await q('INSERT INTO users (workspace_id, role, email, password_hash) VALUES (?, ?, ?, ?)', [wid, role, email, 'fixture'])).insertId;
  const member = await insertUser(a, 'member', 'member@ros.example');
  const owner = await insertUser(a, 'owner', 'owner@ros.example');
  const context = (userId, role, options) => rosContext({ user: { id: userId, role }, workspace: { id: a } }, options);
  const optional = { optionalAssignment: true };

  assert.equal((await context(member, 'member')).access.jobs, 'hidden');
  assert.equal(await context(member, 'member', optional), null);
  assert.equal((await context(owner, 'owner', optional)).access.jobs, 'full');

  await setAssignment(b, member, 'cfo');
  await setAssignment(a, owner, 'cfo');
  assert.equal(await getAssignment(b, member), null);
  assert.equal(await getAssignment(a, owner), null);

  await setAssignment(a, member, 'foreman');
  assert.equal((await context(member, 'member')).access.money, 'hidden');
  assert.equal((await context(member, 'member', optional)).roleKey, 'foreman');
  await setRoleAccess(a, 'foreman', { access: { ...accessFor('foreman'), money: 'view' }, approvals: {} });
  assert.equal((await context(member, 'member')).access.money, 'view');
  assert.equal((await getRoleMatrix(b)).find(r => r.key === 'foreman').access.money, 'hidden');

  await q("UPDATE ui_ros_assignments SET role_key = 'owner' WHERE workspace_id = ? AND user_id = ?", [a, member]);
  assert.equal((await context(member, 'member')).roleKey, null);
  assert.equal((await context(member, 'member', optional)).access.jobs, 'hidden');
  for (const invalid of ['', 'unknown']) {
    await q('UPDATE ui_ros_assignments SET role_key = ? WHERE workspace_id = ? AND user_id = ?', [invalid, a, member]);
    assert.equal((await context(member, 'member', optional)).access.jobs, 'hidden');
  }
  await q("INSERT INTO ui_ros_roles (workspace_id, role_key, access) VALUES (?, 'owner', '{}')", [a]);
  assert.equal((await context(owner, 'owner')).access.money, 'full');
  assert.equal((await getRoleMatrix(a)).find(r => r.key === 'owner').access.money, 'full');
});
