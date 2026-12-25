// test/books-p7b.inventory-location.test.js — recordInventoryMove posts against an explicit location when given
// (Trucks & Stock: a truck's moves post to the truck's Books Location) and appends an optional memo suffix.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { tx } = await import('../src/crm/store.js');
const charts = await import('../src/books/charts.js');
const p7b = await import('../src/books/p7b.js');

before(() => { assert.ok(ok, 'test database must be available'); });
beforeEach(resetTables);
after(closePool);

async function setup(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Book', `${email.split('@')[0]}.example`])).insertId);
  const s = { workspaceId, projectId, userId };
  await tx((db) => charts.seedChart(db, s, 'contractor'));
  const acct = async (number) => Number((await one('SELECT id FROM books_accounts WHERE workspace_id=? AND project_id=? AND number=?', [workspaceId, projectId, number])).id);
  const locId = async (name) => Number((await q('INSERT INTO workspace_locations (workspace_id, name, active) VALUES (?,?,1)', [workspaceId, name])).insertId);
  return { s, acct, locId };
}
const item = async (t, locationId = 0) => (await p7b.createInventoryItem(t.s, {
  sku: 'SKU-1', name: 'Fastener box', unit: 'box', unit_cost: '10', reorder_at: '0', location_id: locationId,
  asset_account_id: await t.acct('1300'), expense_account_id: await t.acct('5000'), receipt_account_id: await t.acct('1000'),
})).id;
const lines = (t, journalId) => q('SELECT location_id FROM books_journal_lines WHERE workspace_id=? AND project_id=? AND journal_id=?', [t.s.workspaceId, t.s.projectId, journalId]);

test('input.location_id overrides the item location on both lines and the memo gets the suffix', async () => {
  const t = await setup('inv-loc-a@example.com');
  const L = await t.locId('Truck 1');
  const id = await item(t, 0);
  const r = await p7b.recordInventoryMove(t.s, { item_id: id, reason: 'in', moved_on: '2026-10-24', quantity: '2', location_id: L, memo_suffix: 'Count at Truck 1' });
  assert.equal(r.location_id, L);
  assert.ok(r.journal_id > 0);
  const ls = await lines(t, r.journal_id);
  assert.equal(ls.length, 2);
  for (const l of ls) assert.equal(Number(l.location_id), L);
  const j = await one('SELECT memo FROM books_journal WHERE workspace_id=? AND project_id=? AND id=?', [t.s.workspaceId, t.s.projectId, r.journal_id]);
  assert.ok(j.memo.endsWith(' Count at Truck 1'), j.memo);
});

test('without input.location_id the item location still posts', async () => {
  const t = await setup('inv-loc-b@example.com');
  const L = await t.locId('Yard');
  const id = await item(t, L);
  const r = await p7b.recordInventoryMove(t.s, { item_id: id, reason: 'in', moved_on: '2026-10-24', quantity: '2' });
  assert.equal(r.location_id, L);
  const ls = await lines(t, r.journal_id);
  assert.equal(ls.length, 2);
  for (const l of ls) assert.equal(Number(l.location_id), L);
  const j = await one('SELECT memo FROM books_journal WHERE workspace_id=? AND project_id=? AND id=?', [t.s.workspaceId, t.s.projectId, r.journal_id]);
  assert.ok(!j.memo.endsWith(' '), j.memo);
});

test('a location from another workspace is rejected and nothing is written', async () => {
  const t = await setup('inv-loc-c@example.com');
  const other = await setup('inv-loc-d@example.com');
  const foreign = await other.locId('Other Truck');
  const id = await item(t, 0);
  await assert.rejects(
    () => p7b.recordInventoryMove(t.s, { item_id: id, reason: 'in', moved_on: '2026-10-24', quantity: '2', location_id: foreign }),
    (e) => e.statusCode === 404 && /Location not found/.test(e.message));
  const it = await one('SELECT on_hand_milli FROM books_inventory_items WHERE workspace_id=? AND project_id=? AND id=?', [t.s.workspaceId, t.s.projectId, id]);
  assert.equal(String(it.on_hand_milli), '0');
  const n = await one('SELECT COUNT(*) AS n FROM books_inventory_moves WHERE workspace_id=? AND project_id=?', [t.s.workspaceId, t.s.projectId]);
  assert.equal(Number(n.n), 0);
});
