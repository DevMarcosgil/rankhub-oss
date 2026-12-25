// D-A2-065 database side: the loop warning comes back from updateNumber and on the numbers list, is scoped to one
// project (a number in another workspace or another project of the same workspace never counts), and never blocks a save.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const P = await import('../src/crm/phone/store.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);

const addRow = (workspaceId, projectId, e164, route = 'forward', forward_to = '') => q(
  "INSERT INTO crm_phone_numbers (workspace_id, project_id, e164, label, token, kind, source, status, route, forward_to) VALUES (?,?,?,?,?,?,?,?,?,?)",
  [workspaceId, projectId, e164, 'Test', `${String(projectId).padStart(4, '0')}${e164.slice(-4)}`.padEnd(32, '0'), 'local', 'manual', 'active', route, forward_to]);

test('updateNumber warns when the new forward target forwards straight back, and the save still goes through', async () => {
  const { workspaceId: ws } = await createWorkspaceWithOwner({ email: 'loop1@example.com', password: 'longenough123', workspaceName: 'WS loop' });
  const pr = (await q("INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)", [ws, 'Loop', 'loop.example'])).insertId;
  const scope = { workspaceId: ws, projectId: pr, userId: null };
  const a = (await addRow(ws, pr, '+15025550001', 'voicemail')).insertId;
  const b = (await addRow(ws, pr, '+15025550002', 'forward', '+15025550001')).insertId;

  const r = await P.updateNumber(scope, { number_id: a, route: 'forward', forward_to: '+15025550002' });
  assert.equal(r.id, Number(a));
  assert.match(r.loop_warning, /forwards back here/);
  const row = await q('SELECT route, forward_to FROM crm_phone_numbers WHERE id=?', [a]);
  assert.equal(row[0].forward_to, '+15025550002', 'saved despite the warning');

  const list = await P.listNumbers(scope);
  assert.match(list.find((n) => Number(n.id) === Number(b)).loop_warning, /forwards to/);
  assert.match(list.find((n) => Number(n.id) === Number(a)).loop_warning, /forwards to/, 'both sides of the loop are flagged');
});

test('no warning for a one-way forward, and a loop in another project or workspace is never seen', async () => {
  const { workspaceId: ws } = await createWorkspaceWithOwner({ email: 'iso1@example.com', password: 'longenough123', workspaceName: 'WS iso' });
  const { workspaceId: ws2 } = await createWorkspaceWithOwner({ email: 'iso2@example.com', password: 'longenough123', workspaceName: 'WS other' });
  const p1 = (await q("INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)", [ws, 'P1', 'p1.example'])).insertId;
  const p2 = (await q("INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)", [ws, 'P2', 'p2.example'])).insertId;
  const p3 = (await q("INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)", [ws2, 'P3', 'p3.example'])).insertId;
  // P2 and P3 hold numbers that would complete a loop with P1's number if they were visible.
  const a = (await addRow(ws, p1, '+15025550011', 'voicemail')).insertId;
  await addRow(ws, p2, '+15025550012', 'forward', '+15025550011');
  await addRow(ws2, p3, '+15025550013', 'forward', '+15025550011');

  const r = await P.updateNumber({ workspaceId: ws, projectId: p1, userId: null }, { number_id: a, route: 'forward', forward_to: '+15025550012' });
  assert.equal(r.loop_warning, '', 'the same e164 in another project is not a return leg');
  const r2 = await P.updateNumber({ workspaceId: ws2, projectId: p3, userId: null }, { number_id: (await q('SELECT id FROM crm_phone_numbers WHERE project_id=? LIMIT 1', [p3]))[0].id, route: 'forward', forward_to: '+15025550011' });
  assert.equal(r2.loop_warning, '', 'the other workspace cannot see P1 numbers');
  const one = await P.listNumbers({ workspaceId: ws, projectId: p1, userId: null });
  assert.equal(one.length, 1);
  assert.equal(one[0].loop_warning, '');
});
