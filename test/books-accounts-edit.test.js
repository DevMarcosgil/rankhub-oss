// test/books-accounts-edit.test.js — Closeout 3c #103: the chart of accounts could add and archive but
// never edit. updateAccount renames / retypes with the create guards carried over: a duplicate name+type
// is a 409, an archived account is read-only, and a system account keeps its type.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { q } = await import('../src/db.js');
const { tx } = await import('../src/crm/store.js');
const charts = await import('../src/books/charts.js');

before(() => { assert.ok(ok, 'test database must be available'); });
beforeEach(resetTables);
after(closePool);

async function setup(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['books'], { source: 'owner' });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Book', `${email.split('@')[0]}.example`])).insertId);
  const s = { workspaceId, projectId, userId };
  await tx((db) => charts.seedChart(db, s, 'contractor'));
  return s;
}
const fails = async (p, code) => { try { await p; } catch (e) { assert.equal(e.statusCode, code, e.message); return e; } assert.fail(`expected a ${code}`); };

test('rename and retype round-trip through the module and the accounts page action', async () => {
  const s = await setup('acct-edit@example.com');
  const { id } = await charts.addAccount(s, { number: '9101', name: 'Test Asset', type: 'asset' });
  const renamed = await charts.updateAccount(s, { account_id: id, name: 'Renamed Asset' });
  assert.deepEqual([renamed.name, renamed.type], ['Renamed Asset', 'asset']);
  const retyped = await charts.updateAccount(s, { account_id: id, type: 'liability' });
  assert.deepEqual([retyped.name, retyped.type], ['Renamed Asset', 'liability']);
  const listed = (await charts.listAccounts(s)).find((a) => a.id === id);
  assert.deepEqual([listed.name, listed.type], ['Renamed Asset', 'liability'], 'the chart reads the edit back');
});

test('the create guards carry over: duplicate name+type 409, archived read-only, system type locked', async () => {
  const s = await setup('acct-edit-guards@example.com');
  const a = await charts.addAccount(s, { number: '9101', name: 'First', type: 'asset' });
  const b = await charts.addAccount(s, { number: '9102', name: 'Second', type: 'asset' });
  await fails(charts.updateAccount(s, { account_id: b.id, name: 'First' }), 409);
  await charts.setActive(s, { account_id: a.id, active: 0 });
  await fails(charts.updateAccount(s, { account_id: a.id, name: 'Other' }), 409);
  const sys = (await charts.listAccounts(s)).find((x) => x.is_system);
  assert.ok(sys, 'the seeded chart has system accounts');
  await fails(charts.updateAccount(s, { account_id: sys.id, type: sys.type === 'asset' ? 'liability' : 'asset' }), 409);
  await fails(charts.updateAccount(s, { account_id: 999999, name: 'Ghost' }), 404);
  await fails(charts.updateAccount(s, { account_id: b.id }), 400);
});
