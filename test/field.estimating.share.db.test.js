// Share an estimate with another company: grant, revoke, copy, and a company with no grant is denied.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-share-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const jsonOf = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
// A session is valid only while users.workspace_id matches the cookie, so a visit to the other company updates that row first.
async function openAs(userId, workspaceId, projectId) {
  await q('UPDATE users SET workspace_id=? WHERE id=?', [workspaceId, userId]);
  return H.client(userId, workspaceId, projectId);
}

async function jobOf(t, name) {
  const job = await t.must('board', { action: 'create', customer_name: name, address: '1 Oak St' });
  return job.id;
}

test('a grant hides totals until the flag is on, revoke removes it, and another company is denied', async () => {
  const a = await H.tenant('share-a@example.com');
  const b = await H.tenant('share-b@example.com');
  const c = await H.tenant('share-c@example.com');
  await q('INSERT INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [a.userId, b.workspaceId, 'member']);
  const jobA = await jobOf(a, 'Ada');
  const made = await a.must('estimates', { action: 'create', job_id: jobA, name: 'Hail', kind: 'structure' });
  const line = await a.must('estimate', { action: 'item-save', id: made.id, revision: made.revision, item: { kind: 'item', description: 'Shingles', unit: 'SQ', quantity: 2, unit_materials_cents: 250 } });
  const stored = jsonOf((await q('SELECT totals FROM field_estimates WHERE id=? AND workspace_id=?', [made.id, a.workspaceId]))[0].totals);

  const html = await a.html(`/field/estimate?project=${a.projectId}&id=${made.id}`);
  assert.match(html, /Share with another company/);
  assert.match(html, /name="show_totals"/);
  assert.equal(html.includes('name="show_totals" checked'), false);

  const granted = await a.must('estimate', { action: 'share-grant', id: made.id, grantee: `${b.workspaceId}:${b.projectId}`, access: 'read' });
  assert.equal(granted.show_totals, false);
  let asB = await openAs(a.userId, b.workspaceId, b.projectId);
  let view = await asB.read('estimate', `&id=${made.id}&shared=1`);
  assert.equal(view.extra.shared_view.access, 'read');
  assert.equal(view.extra.shared_view.estimate.show_totals, false);
  assert.equal(Object.prototype.hasOwnProperty.call(view.extra.shared_view.estimate, 'totals'), false);
  assert.equal(view.extra.shared_view.items[0].description, 'Shingles');
  assert.equal(view.extra.shared_view.items[0].unit_materials_cents, undefined);

  const back = await openAs(a.userId, a.workspaceId, a.projectId);
  const shown = await back.must('estimate', { action: 'share-grant', id: made.id, grantee: `${b.workspaceId}:${b.projectId}`, access: 'read', show_totals: '1' });
  assert.equal(shown.show_totals, true);
  asB = await openAs(a.userId, b.workspaceId, b.projectId);
  view = await asB.read('estimate', `&id=${made.id}&shared=1`);
  assert.equal(view.extra.shared_view.estimate.show_totals, true);
  assert.deepEqual(view.extra.shared_view.estimate.totals, stored);

  const home = await openAs(a.userId, a.workspaceId, a.projectId);
  const stranger = await c.act('estimate', { action: 'share-grant', id: made.id, grantee: `${b.workspaceId}:${b.projectId}`, access: 'revise' });
  assert.equal(stranger.statusCode, 404);
  const peek = await c.act('estimate', { id: made.id, shared: '1' });
  assert.equal(peek.statusCode, 404);
  const outsider = await home.act('estimate', { action: 'share-grant', id: made.id, grantee: `${c.workspaceId}:${c.projectId}`, access: 'read' });
  assert.equal(outsider.statusCode, 404);

  const shareId = (await q('SELECT id FROM field_estimate_shares WHERE estimate_id=? AND workspace_id=?', [made.id, a.workspaceId]))[0].id;
  const owner = await openAs(a.userId, a.workspaceId, a.projectId);
  const revoked = await owner.must('estimate', { action: 'share-revoke', id: made.id, share_id: shareId });
  assert.equal(revoked.revoked, true);
  const gone = await (await openAs(a.userId, b.workspaceId, b.projectId)).act('estimate', { id: made.id, shared: '1' });
  assert.equal(gone.statusCode, 404);
  assert.equal(line.items[0].description, 'Shingles');
});

test('a copy keeps a child area parent when the child sorts first, and the 50-estimate cap refuses another', async () => {
  const a = await H.tenant('share-copy-a@example.com');
  const b = await H.tenant('share-copy-b@example.com');
  await q('INSERT INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [a.userId, b.workspaceId, 'member']);
  const jobA = await jobOf(a, 'Ada');
  const jobB = await jobOf(b, 'Bea');
  const made = await a.must('estimates', { action: 'create', job_id: jobA, name: 'Hail', kind: 'structure' });
  let revision = made.revision;
  const house = await a.must('estimate', { action: 'area-save', id: made.id, revision, area: { kind: 'room', name: 'House', sort_order: 5, geometry: { length_ft: 10, width_ft: 10, height_ft: 8 } } });
  revision = house.revision;
  const kitchen = await a.must('estimate', { action: 'area-save', id: made.id, revision, area: { kind: 'room', name: 'Kitchen', parent_id: house.area.id, sort_order: 1, geometry: { length_ft: 8, width_ft: 8, height_ft: 8 } } });
  const line = await a.must('estimate', { action: 'item-save', id: made.id, revision: kitchen.revision, item: { kind: 'item', description: 'Paint', unit: 'SF', quantity: 4, area_id: kitchen.area.id, unit_materials_cents: 100 } });
  await q('UPDATE field_estimate_items SET data=JSON_SET(data, \'$.catalog_id\', 999) WHERE id=? AND workspace_id=?', [line.items[0].id, a.workspaceId]);
  await a.must('estimate', { action: 'share-grant', id: made.id, grantee: `${b.workspaceId}:${b.projectId}`, access: 'revise' });

  const asB = await openAs(a.userId, b.workspaceId, b.projectId);
  const copied = await asB.must('estimate', { action: 'share-copy', id: made.id, job_id: jobB, shared: '1' });
  const areas = await q('SELECT id, name, parent_id, sort_order FROM field_estimate_areas WHERE estimate_id=? AND workspace_id=? ORDER BY sort_order, id', [copied.id, b.workspaceId]);
  const copyKitchen = areas.find((r) => r.name === 'Kitchen');
  const copyHouse = areas.find((r) => r.name === 'House');
  assert.ok(Number(copyKitchen.sort_order) < Number(copyHouse.sort_order));
  assert.equal(Number(copyKitchen.parent_id), Number(copyHouse.id));
  const item = (await q('SELECT area_id, catalog_id, data FROM field_estimate_items WHERE estimate_id=? AND workspace_id=?', [copied.id, b.workspaceId]))[0];
  assert.equal(item.catalog_id, null);
  assert.equal(jsonOf(item.data).catalog_id, undefined);
  assert.equal(Number(item.area_id), Number(copyKitchen.id));
  assert.equal(jsonOf(item.data).quantity, 4);

  for (let i = 0; i < 49; i++) await b.must('estimates', { action: 'create', job_id: jobB, name: `Extra ${i}`, kind: 'structure' });
  const full = await asB.act('estimate', { action: 'share-copy', id: made.id, job_id: jobB, shared: '1' });
  assert.equal(full.statusCode, 409);
  assert.match(full.body, /50 estimates/);
});

test('an assigned-only member who is not on the job cannot grant the share', async () => {
  const a = await H.tenant('share-crew-a@example.com');
  const b = await H.tenant('share-crew-b@example.com');
  const jobA = await jobOf(a, 'Ada');
  const made = await a.must('estimates', { action: 'create', job_id: jobA, name: 'Hail', kind: 'structure' });
  const crew = await H.withRole(a, 'share-crew@example.com', ['jobs.view', 'money.view', 'money.edit', 'jobs.assigned_only'], 'Crew');
  await q('INSERT INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [crew.userId, b.workspaceId, 'member']);
  const denied = await crew.act('estimate', { action: 'share-grant', id: made.id, grantee: `${b.workspaceId}:${b.projectId}`, access: 'read' });
  assert.equal(denied.statusCode, 404);
  assert.equal((await q('SELECT COUNT(*) AS n FROM field_estimate_shares WHERE estimate_id=?', [made.id]))[0].n, 0);
});
