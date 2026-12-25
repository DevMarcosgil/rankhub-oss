// S9: a named shape saved from a plan, a tray of 8 plus a drop-down, shared by every job in the project,
// and more than one floor plan and roof plan on an estimate (add, rename, delete). Each call goes through the named MCP tool.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-shapes-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';
import { toRestCall } from '../src/api/mcp-tools.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const { createKey } = await import('../src/api/keys.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

async function tenant(email) {
  const t = await H.tenant(email);
  const mint = await t.b.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'key shown once on the settings page');
  t.call = async (name, args = {}) => {
    const c = toRestCall(name, { ...args, project: t.projectId });
    assert.ok(!c.local, `${name}: refused locally`);
    const r = await app.inject({ method: c.method, url: c.path, payload: c.body, headers: { authorization: `Bearer ${key}` } });
    return { status: r.statusCode, body: r.body, json: () => JSON.parse(r.body) };
  };
  return t;
}
async function start(t, jobId, name = 'Sketch claim') {
  const made = await t.call('field_estimate_create', { confirm: true, job_id: jobId, name, kind: 'structure' });
  assert.equal(made.status, 200, made.body);
  return { id: made.json().result.id, revision: made.json().result.revision };
}
const room = (id, name = 'Kitchen', areaId) => ({
  id, type: 'area', vertices_pt: [[0, 0], [12, 0], [12, 10], [0, 10]],
  appearance: { closed: true, seg_tags: [null, null, null, null], attrs: { kind: 'room', name, ceiling_ft: 8, ...(areaId ? { area_id: areaId } : {}) } },
});
const doc = (id, name, areaId) => ({ markups: [room(id, name, areaId)], units: 'ftin', grid_ft: 0.5 });

test('a named shape is saved for every job in the project, the ninth sits in the drop-down, and delete is two calls on the page with no native confirm', async () => {
  const t = await tenant('shapes-tray@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f.job.id);
  const other = await t.must('board', { action: 'create', customer_name: 'Lee Example', customer_email: 'lee@example.com', address: '4 Other Rd' });
  const e2 = await start(t, other.id, 'Other claim');
  const stranger = await tenant('shapes-other@example.com');

  const refused = toRestCall('field_estimate_shape_save', { project: t.projectId, name: 'L kitchen', kind: 'floor', data: doc('r1', 'Kitchen', 9) });
  assert.equal(refused.local.isError, true, 'a shape save without confirm does nothing');

  const saved = await t.call('field_estimate_shape_save', { confirm: true, name: 'L kitchen', kind: 'floor', data: doc('r1', 'Kitchen', 9) });
  assert.equal(saved.status, 200, saved.body);
  const shape = saved.json().result;
  assert.equal(shape.name, 'L kitchen');
  assert.equal(shape.data.markups[0].appearance.attrs.area_id, undefined, 'a saved shape does not keep another estimate area');
  assert.equal(shape.data.markups[0].appearance.attrs.name, 'Kitchen');

  const here = await t.call('field_estimate_shapes', { kind: 'floor' });
  assert.equal(here.status, 200, here.body);
  assert.equal(here.json().extra.saved_shapes.length, 1);
  const onOtherJob = await t.call('field_estimate', { id: e2.id, kind: 'floor' });
  assert.equal(onOtherJob.status, 200, onOtherJob.body);
  assert.equal(onOtherJob.json().extra.saved_shapes[0].id, shape.id, 'the other job in this project sees the shape');
  const hidden = await stranger.call('field_estimate_shapes', {});
  assert.equal(hidden.status, 200, hidden.body);
  assert.equal(hidden.json().extra.saved_shapes.length, 0, 'another workspace does not see it');
  assert.equal((await stranger.call('field_estimate_shape_delete', { confirm: true, shape_id: shape.id })).status, 404);
  assert.equal((await q('SELECT id FROM field_saved_shapes WHERE id=? AND workspace_id=? AND project_id=?', [shape.id, t.workspaceId, t.projectId])).length, 1);

  const bad = await t.call('field_estimate_shape_save', { confirm: true, name: 'Empty', kind: 'floor', data: { markups: [] } });
  assert.equal(bad.status, 400, bad.body);
  assert.equal((await t.call('field_estimate_shape_save', { confirm: true, name: 'Nope', kind: 'attic', data: doc('x', 'X') })).status, 400);

  for (let i = 2; i <= 9; i++) {
    const more = await t.call('field_estimate_shape_save', { confirm: true, name: `Shape ${String(i).padStart(2, '0')}`, kind: 'floor', data: doc(`s${i}`, `Room ${i}`) });
    assert.equal(more.status, 200, more.body);
  }
  const html = await t.html(`/field/estimate?project=${t.projectId}&id=${e.id}&tab=sketch&kind=floor`);
  assert.ok(html.includes('id="sk-shape-save"'), 'the page can save a shape');
  assert.ok(html.includes('id="sk-shape-more"'), 'the drop-down is on the page');
  assert.ok(html.includes('id="sk-plan-add"'), 'the page can add a plan');
  const sketch = html.slice(html.indexOf('id="sketch"'), html.indexOf('id="sk-data"'));
  assert.ok(sketch.includes('id="sketch"') && !sketch.includes('confirm('), 'no native confirm on the sketch');
  const places = [...html.matchAll(/data-sk-place="(\d+)"/g)].map((m) => m[1]);
  assert.equal(places.length, 8, 'the tray shows 8 shapes');
  assert.ok(places.includes(String(shape.id)), 'L kitchen is one of the eight');
  const select = html.slice(html.indexOf('id="sk-shape-more"'), html.indexOf('</select>', html.indexOf('id="sk-shape-more"')));
  assert.ok(select.includes('Shape 09'), 'the ninth shape is in the drop-down');
  assert.ok(!select.includes('Shape 02'), 'the first names stay in the tray');
  assert.ok(!select.includes('L kitchen'), 'the tray names are not repeated in the drop-down');

  const gone = await t.call('field_estimate_shape_delete', { confirm: true, shape_id: shape.id });
  assert.equal(gone.status, 200, gone.body);
  assert.equal(gone.json().result.deleted, true);
  assert.equal((await t.call('field_estimate_shapes', { kind: 'floor' })).json().extra.saved_shapes.find((s) => s.id === shape.id), undefined);
  assert.equal((await t.call('field_estimate_shape_delete', { confirm: true, shape_id: shape.id })).status, 404);
});

test('an estimate holds several floor plans and roof plans: add, rename, delete, and save one without touching the other', async () => {
  const t = await tenant('shapes-plans@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f.job.id);
  let revision = e.revision;

  const first = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision, kind: 'floor', data: doc('r1', 'Kitchen') });
  assert.equal(first.status, 200, first.body);
  revision = first.json().result.revision;
  const planA = first.json().result.sketch.id;
  assert.ok(planA, 'the saved drawing is a plan with an id');
  const kitchenId = first.json().result.areas[0].id;

  const added = await t.call('field_estimate_plan_add', { confirm: true, id: e.id, revision, kind: 'floor' });
  assert.equal(added.status, 200, added.body);
  revision = added.json().result.revision;
  const planB = added.json().result.plan;
  assert.equal(planB.name, 'Floor plan 2', 'a blank name follows the plan that is already there');
  assert.equal(planB.kind, 'floor');
  assert.deepEqual(planB.data.markups, []);

  const named = await t.call('field_estimate_plan_add', { confirm: true, id: e.id, revision, kind: 'roof', name: 'North roof' });
  assert.equal(named.status, 200, named.body);
  revision = named.json().result.revision;
  assert.equal(named.json().result.plan.name, 'North roof');

  const clash = await t.call('field_estimate_plan_add', { confirm: true, id: e.id, revision, kind: 'roof', name: 'North roof' });
  assert.equal(clash.status, 400, 'two plans of one kind cannot share a name');

  const ambiguous = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision, kind: 'floor', data: doc('r2', 'Bath') });
  assert.equal(ambiguous.status, 400, 'saving a floor drawing must say which plan');

  const bath = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision, kind: 'floor', plan_id: planB.id, data: doc('r2', 'Bath') });
  assert.equal(bath.status, 200, bath.body);
  revision = bath.json().result.revision;
  assert.equal(bath.json().result.sketch.id, planB.id);
  assert.equal(bath.json().result.areas[0].name, 'Bath');
  const areas = await q('SELECT id, name FROM field_estimate_areas WHERE estimate_id=? AND workspace_id=? AND project_id=? ORDER BY id', [e.id, t.workspaceId, t.projectId]);
  assert.deepEqual(areas.map((a) => a.name), ['Kitchen', 'Bath'], 'the first plan area stays');

  const read = await t.call('field_estimate', { id: e.id, kind: 'floor', plan: planB.id });
  assert.equal(read.json().extra.plan_id, planB.id);
  assert.equal(read.json().extra.sketch.data.markups[0].appearance.attrs.name, 'Bath');
  assert.equal(read.json().extra.plans.length, 2);
  const firstRead = await t.call('field_estimate', { id: e.id, kind: 'floor' });
  assert.equal(firstRead.json().extra.plan_id, planA, 'with no plan id the first plan is the one returned');

  const stale = revision;
  const renamed = await t.call('field_estimate_plan_rename', { confirm: true, id: e.id, plan_id: planB.id, name: 'Upper floor' });
  assert.equal(renamed.status, 200, renamed.body);
  assert.equal(renamed.json().result.plan.name, 'Upper floor');
  assert.equal(renamed.json().result.revision, stale, 'renaming a plan does not move the estimate revision');
  assert.equal((await t.call('field_estimate_plan_rename', { confirm: true, id: e.id, plan_id: planA, name: 'Upper floor' })).status, 400);

  const html = await t.html(`/field/estimate?project=${t.projectId}&id=${e.id}&tab=sketch&kind=floor&plan=${planB.id}`);
  assert.ok(html.includes('Upper floor'), 'the renamed plan is on the page');
  assert.ok(html.includes('Add floor plan'));
  assert.ok(html.includes(`plan=${planA}"`) || html.includes(`plan=${planA}&`), 'the other plan is a link');

  const removed = await t.call('field_estimate_plan_delete', { confirm: true, id: e.id, revision, kind: 'floor', plan_id: planA });
  assert.equal(removed.status, 200, removed.body);
  revision = removed.json().result.revision;
  assert.equal((await q('SELECT id FROM field_estimate_sketches WHERE id=? AND workspace_id=? AND project_id=?', [planA, t.workspaceId, t.projectId])).length, 0);
  assert.equal((await q('SELECT id FROM field_estimate_sketches WHERE id=? AND workspace_id=? AND project_id=?', [planB.id, t.workspaceId, t.projectId])).length, 1);
  assert.equal((await q('SELECT id FROM field_estimate_areas WHERE id=? AND workspace_id=? AND project_id=?', [kitchenId, t.workspaceId, t.projectId])).length, 1, 'the area stays');
  assert.equal((await t.call('field_estimate_plan_delete', { confirm: true, id: e.id, revision, kind: 'floor', plan_id: planA })).status, 404);
  assert.equal((await t.call('field_estimate_plan_delete', { confirm: true, id: e.id, revision: stale, kind: 'floor', plan_id: planB.id })).status, 409);

  const locked = await t.call('field_estimate_lock', { confirm: true, id: e.id, revision });
  assert.equal(locked.status, 200, locked.body);
  assert.equal((await t.call('field_estimate_plan_add', { confirm: true, id: e.id, revision: locked.json().result.revision, kind: 'floor', name: 'After lock' })).status, 409);
});

// Review fixes (S9): a viewer is refused on every shape and plan write, a second project of the same workspace sees
// nothing of the first, the list carries no drawing, a shape over 100 KB is a plain 400.
test('a viewer login and a viewer key are refused with 403 on shape save and delete and on plan add, rename and delete; nothing changes', async () => {
  const t = await tenant('shapes-viewer@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f.job.id);
  const first = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: e.revision, kind: 'floor', data: doc('r1', 'Kitchen') });
  assert.equal(first.status, 200, first.body);
  const planA = first.json().result.sketch.id;
  const rev = first.json().result.revision;
  const kept = await t.call('field_estimate_shape_save', { confirm: true, name: 'Kept', kind: 'floor', data: doc('k1', 'Kept room') });
  assert.equal(kept.status, 200, kept.body);
  const shapeId = kept.json().result.id;
  const viewer = await H.withRole(t, 'shapes-viewer-login@example.com', ['jobs.view', 'money.view'], 'Vic Viewer');
  const writes = [
    ['shape-save', { name: 'Blocked', kind: 'floor', data: JSON.stringify(doc('b1', 'Blocked')) }],
    ['shape-delete', { shape_id: shapeId }],
    ['plan-add', { id: e.id, revision: rev, kind: 'floor', name: 'Blocked plan' }],
    ['plan-rename', { id: e.id, plan_id: planA, name: 'Renamed' }],
    ['plan-delete', { id: e.id, revision: rev, kind: 'floor', plan_id: planA }],
  ];
  for (const [action, body] of writes) {
    const r = await viewer.b.post(`/field/estimate?project=${t.projectId}&action=${action}`, body);
    assert.equal(r.statusCode, 403, `${action} as a viewer: ${r.body.slice(0, 200)}`);
  }
  const viewerKey = await createKey({ workspaceId: t.workspaceId, userId: viewer.userId, name: 'viewer key', scopes: ['read', 'run', 'write', 'publish'], expiresDays: 30 });
  const byKey = async (name, args) => {
    const c = toRestCall(name, { ...args, project: t.projectId });
    return app.inject({ method: c.method, url: c.path, payload: c.body, headers: { authorization: `Bearer ${viewerKey.raw}` } });
  };
  assert.equal((await byKey('field_estimate_shape_save', { confirm: true, name: 'Blocked key', kind: 'floor', data: doc('b2', 'Key') })).statusCode, 403);
  assert.equal((await byKey('field_estimate_shape_delete', { confirm: true, shape_id: shapeId })).statusCode, 403);
  assert.equal((await byKey('field_estimate_plan_add', { confirm: true, id: e.id, revision: rev, kind: 'floor' })).statusCode, 403);
  assert.equal((await byKey('field_estimate_plan_rename', { confirm: true, id: e.id, plan_id: planA, name: 'Renamed' })).statusCode, 403);
  assert.equal((await byKey('field_estimate_plan_delete', { confirm: true, id: e.id, revision: rev, kind: 'floor', plan_id: planA })).statusCode, 403);
  assert.equal((await q('SELECT id FROM field_saved_shapes WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId])).length, 1, 'no shape was added or removed');
  assert.equal((await q('SELECT id FROM field_estimate_sketches WHERE estimate_id=? AND workspace_id=? AND project_id=?', [e.id, t.workspaceId, t.projectId])).length, 1, 'no plan was added or removed');
  const planRow = await q('SELECT name FROM field_estimate_sketches WHERE id=? AND workspace_id=? AND project_id=?', [planA, t.workspaceId, t.projectId]);
  assert.notEqual(planRow[0].name, 'Renamed', 'the plan keeps its name');
});

test('a second project in the same workspace cannot read, place or delete a shape or a plan of the first project', async () => {
  const t = await tenant('shapes-cross@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f.job.id);
  const first = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: e.revision, kind: 'floor', data: doc('r1', 'Kitchen') });
  assert.equal(first.status, 200, first.body);
  const planA = first.json().result.sketch.id;
  const revA = first.json().result.revision;
  const shape = await t.call('field_estimate_shape_save', { confirm: true, name: 'Mine', kind: 'floor', data: doc('m1', 'Mine room') });
  assert.equal(shape.status, 200, shape.body);
  const shapeId = shape.json().result.id;
  const pB = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', `second-${Date.now()}.example`])).insertId);
  const other = H.client(t.userId, t.workspaceId, pB);

  const listed = await other.read('estimate', '&saved_shapes=1&kind=floor');
  assert.equal(listed.extra.saved_shapes.length, 0, 'the list shows only this project');
  const peek = await other.get('estimate', `&id=${e.id}&shape=${shapeId}`);
  assert.equal(peek.statusCode, 404, peek.body.slice(0, 200));
  assert.ok(!peek.body.includes('markups'), 'no drawing comes back');
  const del = await other.b.post(`/field/estimate?project=${pB}&action=shape-delete`, { shape_id: shapeId });
  assert.equal(del.statusCode, 404, del.body.slice(0, 200));
  const rename = await other.b.post(`/field/estimate?project=${pB}&action=plan-rename`, { id: e.id, plan_id: planA, name: 'Stolen' });
  assert.equal(rename.statusCode, 404, rename.body.slice(0, 200));
  const removed = await other.b.post(`/field/estimate?project=${pB}&action=plan-delete`, { id: e.id, revision: revA, kind: 'floor', plan_id: planA });
  assert.equal(removed.statusCode, 404, removed.body.slice(0, 200));
  const added = await other.b.post(`/field/estimate?project=${pB}&action=plan-add`, { id: e.id, revision: revA, kind: 'floor', name: 'Intruder' });
  assert.equal(added.statusCode, 404, added.body.slice(0, 200));

  assert.equal((await q('SELECT id FROM field_saved_shapes WHERE id=? AND workspace_id=? AND project_id=?', [shapeId, t.workspaceId, t.projectId])).length, 1, 'the shape is still there');
  const planRow = await q('SELECT name FROM field_estimate_sketches WHERE id=? AND workspace_id=? AND project_id=?', [planA, t.workspaceId, t.projectId]);
  assert.notEqual(planRow[0].name, 'Stolen', 'the plan name did not change');
  assert.equal((await q('SELECT id FROM field_estimate_sketches WHERE estimate_id=? AND workspace_id=? AND project_id=?', [e.id, t.workspaceId, t.projectId])).length, 1, 'no plan was added or removed');
  const own = await t.read('estimate', `&id=${e.id}&shape=${shapeId}`);
  assert.equal(own.extra.shape.data.markups.length, 1, 'the first project still reads its own shape');
});

test('the list carries no drawing, one shape is read by id when placed, and a shape over 100 KB is a plain 400', async () => {
  const t = await tenant('shapes-size@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f.job.id);
  const saved = await t.call('field_estimate_shape_save', { confirm: true, name: 'Small', kind: 'floor', data: doc('s1', 'Small room') });
  assert.equal(saved.status, 200, saved.body);
  const list = await t.call('field_estimate_shapes', { kind: 'floor' });
  assert.equal(list.status, 200, list.body);
  const row = list.json().extra.saved_shapes[0];
  assert.deepEqual(Object.keys(row).sort(), ['id', 'kind', 'name', 'updated_at'], 'the list row is id, name, kind and updated time');
  const one = await t.read('estimate', `&id=${e.id}&shape=${row.id}`);
  assert.equal(one.extra.shape.data.markups.length, 1, 'placing reads the drawing of that one shape');
  assert.equal(one.extra.shape.data.markups[0].appearance.attrs.name, 'Small room');
  const big = {
    markups: Array.from({ length: 60 }, (_, k) => ({
      id: `b${k}`, type: 'area', vertices_pt: Array.from({ length: 200 }, (_, i) => [k + i * 0.123456789, (i * 7.654321) % 97.5]),
      appearance: { closed: true, seg_tags: Array(200).fill(null), attrs: { kind: 'room', name: `Big ${k}` } },
    })),
    units: 'ftin', grid_ft: 0.5,
  };
  const tooBig = await t.call('field_estimate_shape_save', { confirm: true, name: 'Too big', kind: 'floor', data: big });
  assert.equal(tooBig.status, 400, tooBig.body);
  assert.match(tooBig.body, /at most 100 KB/);
  assert.equal((await t.call('field_estimate_shapes', { kind: 'floor' })).json().extra.saved_shapes.length, 1, 'the refused shape was not kept');
});
