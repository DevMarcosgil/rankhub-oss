// Exterior plan review fixes (S11): another workspace, another project of the same workspace, a caller without the permission,
// bounded plan numbers, a named shape that is not an exterior plan, and a replace that keeps the typed footprint.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-ext-rev-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';
import { toRestCall } from '../src/api/mcp-tools.js';
import { jsonOf } from '../src/field/measure.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const { createKey } = await import('../src/api/keys.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const rect = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
const wallShape = (id, pts, attrs = {}) => ({ id, type: 'area', vertices_pt: pts, appearance: { closed: true, seg_tags: pts.map(() => null), attrs: { kind: 'wall', name: 'North', ...attrs } } });
const roomShape = (id, pts, attrs = {}) => ({ id, type: 'area', vertices_pt: pts, appearance: { closed: true, seg_tags: pts.map(() => null), attrs: { kind: 'room', name: 'Room', ceiling_ft: 8, ...attrs } } });

function callerFor(key, projectId) {
  return async (name, args = {}) => {
    const c = toRestCall(name, { ...args, project: projectId });
    assert.ok(!c.local, `${name}: refused locally`);
    const r = await app.inject({ method: c.method, url: c.path, payload: c.body, headers: { authorization: `Bearer ${key}` } });
    return { status: r.statusCode, body: r.body, json: () => JSON.parse(r.body) };
  };
}
async function tenant(email) {
  const t = await H.tenant(email);
  const mint = await t.b.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'key shown once on the settings page');
  t.key = key;
  t.call = callerFor(key, t.projectId);
  return t;
}
async function keyForUser(workspaceId, userId) {
  const k = await createKey({ workspaceId, userId, name: 'agent', scopes: ['read', 'run', 'write'], expiresDays: 90 });
  return k.raw;
}
// Every amount in an answer: numeric *_cents values, and numeric cost, price or amount values. Empty means no money.
function moneyFound(v, p = '$', out = []) {
  if (Array.isArray(v)) v.forEach((x, i) => moneyFound(x, `${p}[${i}]`, out));
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (/_cents$|^(cost|price|amount)$/.test(k) && typeof x === 'number') out.push(`${p}.${k}`);
      else moneyFound(x, `${p}.${k}`, out);
    }
  }
  return out;
}
async function start(t, f) {
  const made = await t.call('field_estimate_create', { confirm: true, job_id: f.job.id, name: 'Exterior review', kind: 'structure' });
  assert.equal(made.status, 200, made.body.slice(0, 300));
  return { id: made.json().result.id, revision: made.json().result.revision };
}
const planRows = async (estimateId, kind) => Number((await one('SELECT COUNT(*) AS n FROM field_estimate_sketches WHERE estimate_id=? AND kind=?', [estimateId, kind])).n);
const extAreas = async (estimateId) => Number((await one("SELECT COUNT(*) AS n FROM field_estimate_areas WHERE estimate_id=? AND kind='exterior'", [estimateId])).n);
const wallDoc = { markups: [wallShape('w1', rect(0, 0, 10, 8))], props: { footprint_sf: 100 } };

// ---------- another workspace ----------
test('exterior reads and writes refuse an estimate of another workspace and change nothing', async () => {
  const t = await tenant('extrev-ws-a@example.com');
  const other = await tenant('extrev-ws-b@example.com');
  const of = await seedRoofr(other);
  const oe = await start(other, of);
  const own = await other.call('field_estimate_sketch_save', { confirm: true, id: oe.id, revision: oe.revision, kind: 'exterior', data: wallDoc });
  assert.equal(own.status, 200, own.body.slice(0, 300));
  const rev = own.json().result.revision;
  const planId = own.json().result.sketch.id;
  const read = await t.call('field_estimate', { id: oe.id, kind: 'exterior' });
  assert.ok(read.status === 404 || read.json().state === 'error', read.body.slice(0, 300));
  assert.ok(!read.json().extra?.sketch, 'no drawing in the answer');
  assert.ok(!read.body.includes('"w1"'), 'the other workspace drawing is not in the answer');
  const save = await t.call('field_estimate_sketch_save', { confirm: true, id: oe.id, revision: rev, kind: 'exterior', plan_id: planId, data: { markups: [wallShape('x9', rect(0, 0, 3, 3))] } });
  assert.equal(save.status, 404, save.body.slice(0, 300));
  const built = await t.call('field_estimate_exterior_from_plans', { confirm: true, id: oe.id, revision: rev, plan_id: planId, replace: true });
  assert.equal(built.status, 404, built.body.slice(0, 300));
  const del = await t.call('field_estimate_sketch_delete', { confirm: true, id: oe.id, revision: rev, kind: 'exterior', plan_id: planId });
  assert.equal(del.status, 404, del.body.slice(0, 300));
  assert.equal(await planRows(oe.id, 'exterior'), 1);
  assert.equal(await extAreas(oe.id), 1);
  const stored = jsonOf((await one('SELECT data FROM field_estimate_sketches WHERE id=?', [planId])).data, {});
  assert.deepEqual(stored.markups.map((m) => m.id), ['w1']);
});

// ---------- another project of the same workspace ----------
test('exterior reads and writes refuse an estimate of another project in the same workspace', async () => {
  const t = await tenant('extrev-proj-a@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const own = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: e.revision, kind: 'exterior', data: wallDoc });
  assert.equal(own.status, 200, own.body.slice(0, 300));
  const rev = own.json().result.revision;
  const planId = own.json().result.sketch.id;
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second brand', `extrev-second-${Date.now()}.example`]);
  const elsewhere = callerFor(t.key, p2.insertId);
  const read = await elsewhere('field_estimate', { id: e.id, kind: 'exterior' });
  assert.ok(read.status === 404 || read.json().state === 'error', read.body.slice(0, 300));
  assert.ok(!read.json().extra?.sketch, 'no drawing in the answer');
  assert.ok(!read.body.includes('"w1"'));
  const save = await elsewhere('field_estimate_sketch_save', { confirm: true, id: e.id, revision: rev, kind: 'exterior', plan_id: planId, data: { markups: [wallShape('x9', rect(0, 0, 3, 3))] } });
  assert.equal(save.status, 404, save.body.slice(0, 300));
  const built = await elsewhere('field_estimate_exterior_from_plans', { confirm: true, id: e.id, revision: rev, plan_id: planId, replace: true });
  assert.equal(built.status, 404, built.body.slice(0, 300));
  const del = await elsewhere('field_estimate_sketch_delete', { confirm: true, id: e.id, revision: rev, kind: 'exterior', plan_id: planId });
  assert.equal(del.status, 404, del.body.slice(0, 300));
  assert.equal(await planRows(e.id, 'exterior'), 1);
  assert.equal(await extAreas(e.id), 1);
});

test('a plan id of another estimate is not found, for a save and for from-plans', async () => {
  const t = await tenant('extrev-plan-a@example.com');
  const f = await seedRoofr(t);
  const a = await start(t, f);
  const b = await start(t, f);
  const sa = await t.call('field_estimate_sketch_save', { confirm: true, id: a.id, revision: a.revision, kind: 'exterior', data: wallDoc });
  assert.equal(sa.status, 200, sa.body.slice(0, 300));
  const planOfA = sa.json().result.sketch.id;
  const save = await t.call('field_estimate_sketch_save', { confirm: true, id: b.id, revision: b.revision, kind: 'exterior', plan_id: planOfA, data: wallDoc });
  assert.equal(save.status, 404, save.body.slice(0, 300));
  const built = await t.call('field_estimate_exterior_from_plans', { confirm: true, id: b.id, revision: b.revision, plan_id: planOfA });
  assert.equal(built.status, 404, built.body.slice(0, 300));
  assert.equal(await planRows(b.id, 'exterior'), 0);
});

// ---------- permissions and money ----------
test('exterior writes need money.edit: a member with money.view only is refused and writes nothing', async () => {
  const t = await tenant('extrev-perm@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const own = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: e.revision, kind: 'exterior', data: wallDoc });
  assert.equal(own.status, 200, own.body.slice(0, 300));
  const rev = own.json().result.revision;
  const viewer = await H.withRole(t, 'extrev-viewer@example.com', ['jobs.view', 'jobs.edit', 'money.view'], 'Vic Viewer');
  const asViewer = callerFor(await keyForUser(t.workspaceId, viewer.userId), t.projectId);
  const save = await asViewer('field_estimate_sketch_save', { confirm: true, id: e.id, revision: rev, kind: 'exterior', data: { markups: [wallShape('x9', rect(0, 0, 3, 3))] } });
  assert.equal(save.status, 403, save.body.slice(0, 300));
  const built = await asViewer('field_estimate_exterior_from_plans', { confirm: true, id: e.id, revision: rev, replace: true });
  assert.equal(built.status, 403, built.body.slice(0, 300));
  const del = await asViewer('field_estimate_sketch_delete', { confirm: true, id: e.id, revision: rev, kind: 'exterior' });
  assert.equal(del.status, 403, del.body.slice(0, 300));
  const shape = await asViewer('field_estimate_shape_save', { confirm: true, name: 'Nope', kind: 'floor', data: { markups: [roomShape('r', rect(0, 0, 5, 5))] } });
  assert.equal(shape.status, 403, shape.body.slice(0, 300));
  assert.equal(await planRows(e.id, 'exterior'), 1);
  const stored = jsonOf((await one("SELECT data FROM field_estimate_sketches WHERE estimate_id=? AND kind='exterior'", [e.id])).data, {});
  assert.deepEqual(stored.markups.map((m) => m.id), ['w1']);
});

test('exterior answers carry no money for a caller without money.view; the owner answer does (control)', async () => {
  const t = await tenant('extrev-money@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const owner = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: e.revision, kind: 'exterior', data: wallDoc });
  assert.equal(owner.status, 200, owner.body.slice(0, 300));
  assert.ok(moneyFound(owner.json()).length > 0, 'control: the owner answer must show money, or this check proves nothing');
  const floor = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: owner.json().result.revision, kind: 'floor', data: { markups: [roomShape('k', rect(0, 0, 20, 10), { name: 'Kitchen' })] } });
  assert.equal(floor.status, 200, floor.body.slice(0, 300));
  const noView = await H.withRole(t, 'extrev-noview@example.com', ['jobs.view', 'jobs.edit', 'money.edit'], 'Nia Noview');
  const caller = callerFor(await keyForUser(t.workspaceId, noView.userId), t.projectId);
  const save = await caller('field_estimate_sketch_save', { confirm: true, id: e.id, revision: floor.json().result.revision, kind: 'exterior', data: wallDoc });
  assert.equal(save.status, 200, save.body.slice(0, 300));
  assert.deepEqual(moneyFound(save.json()), []);
  const built = await caller('field_estimate_exterior_from_plans', { confirm: true, id: e.id, revision: save.json().result.revision, replace: true });
  assert.equal(built.status, 200, built.body.slice(0, 300));
  assert.deepEqual(moneyFound(built.json()), []);
  const read = await caller('field_estimate', { id: e.id, kind: 'exterior' });
  assert.equal(read.status, 200, read.body.slice(0, 300));
  assert.deepEqual(moneyFound(read.json()), []);
});

// ---------- bounded numbers, blanks, text ----------
test('exterior plan numbers are bounded and a blank stays out of the plan', async () => {
  const t = await tenant('extrev-bounds@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const send = (props, markups = [wallShape('w1', rect(0, 0, 10, 8))]) => t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: e.revision, kind: 'exterior', data: { markups, props } });
  for (const bad of [{ footprint_sf: -1 }, { footprint_sf: 'abc' }, { footprint_sf: 1e9 }, { perimeter_ft: -5 }, { perimeter_ft: 'NaN' }, { roof_wall_height_ft: 61 }, { roof_wall_height_ft: -1 }]) {
    const r = await send(bad);
    assert.equal(r.status, 400, `${JSON.stringify(bad)}: ${r.body.slice(0, 200)}`);
  }
  const huge = await send({}, [wallShape('w1', [[0, 0], [1e9, 0], [1e9, 5]])]);
  assert.equal(huge.status, 400, huge.body.slice(0, 200));
  const blank = await send({ footprint_sf: '', perimeter_ft: '' });
  assert.equal(blank.status, 200, blank.body.slice(0, 300));
  assert.equal(Object.prototype.hasOwnProperty.call(blank.json().result.sketch.data.props, 'footprint_sf'), false, 'a blank footprint is not stored as 0');
  assert.equal(Object.prototype.hasOwnProperty.call(blank.json().result.sketch.data.props, 'perimeter_ft'), false);
  const many = await send({}, Array.from({ length: 201 }, (_, i) => wallShape(`m${i}`, rect(i * 2, 0, 1, 1))));
  assert.equal(many.status, 400, many.body.slice(0, 200));
  assert.equal(await planRows(e.id, 'exterior'), 1, 'only the blank-footprint save wrote a plan');
});

test('a wall name is stored as typed text and a wall level outside the list becomes drawn', async () => {
  const t = await tenant('extrev-text@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const r = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: e.revision, kind: 'exterior', data: { markups: [wallShape('w1', rect(0, 0, 10, 8), { name: '<img src=x onerror=alert(1)>', level: { evil: 'x'.repeat(5000) } })] } });
  assert.equal(r.status, 200, r.body.slice(0, 300));
  const attrs = r.json().result.sketch.data.markups[0].appearance.attrs;
  assert.equal(attrs.level, 'drawn');
  assert.equal(attrs.name, '<img src=x onerror=alert(1)>', 'kept as text: the page writes it with textContent and EJS escapes it');
  const page = await t.b.get(`/field/estimate?project=${t.projectId}&id=${e.id}&tab=sketch&kind=exterior`);
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.ok(!page.body.includes('<img src=x onerror'), 'the page never carries the name as a tag');
  const tooLong = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: r.json().result.revision, kind: 'exterior', data: { markups: [wallShape('w1', rect(0, 0, 10, 8), { name: 'N'.repeat(121) })] } });
  assert.equal(tooLong.status, 400, tooLong.body.slice(0, 200));
});

// ---------- named shapes ----------
test('an exterior plan cannot be saved as a named shape, and the list answers', async () => {
  const t = await tenant('extrev-shape@example.com');
  const f = await seedRoofr(t);
  await start(t, f);
  const bad = await t.call('field_estimate_shape_save', { confirm: true, name: 'Back wall', kind: 'exterior', data: { markups: [wallShape('w1', rect(0, 0, 10, 8))] } });
  assert.equal(bad.status, 400, bad.body.slice(0, 300));
  assert.match(bad.json().flash || bad.body, /exterior/i);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_saved_shapes')).n), 0);
  const list = await t.call('field_estimate_shapes', { kind: 'exterior' });
  assert.equal(list.status, 200, list.body.slice(0, 300));
  const good = await t.call('field_estimate_shape_save', { confirm: true, name: 'Small room', kind: 'floor', data: { markups: [roomShape('r', rect(0, 0, 5, 5))] } });
  assert.equal(good.status, 200, good.body.slice(0, 300));
});

// ---------- a replace keeps what was typed ----------
test('a replace keeps the typed footprint, and sketch-save cannot ask for walls to be dropped', async () => {
  const t = await tenant('extrev-replace@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const floor = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: e.revision, kind: 'floor', data: { markups: [roomShape('k', rect(0, 0, 20, 10), { name: 'Kitchen' })] } });
  assert.equal(floor.status, 200, floor.body.slice(0, 300));
  const drawn = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: floor.json().result.revision, kind: 'exterior', data: { markups: [wallShape('hand', rect(0, 0, 10, 8))], props: { footprint_sf: 1800 } } });
  assert.equal(drawn.status, 200, drawn.body.slice(0, 300));
  assert.equal(await extAreas(e.id), 1);
  // Extra body fields are not passed on: a plain save with drop_missing keeps the hand-drawn wall's area when the shape is gone.
  const c = toRestCall('field_estimate_sketch_save', { confirm: true, id: e.id, revision: drawn.json().result.revision, kind: 'exterior', data: { markups: [wallShape('other', rect(0, 0, 5, 5))], props: { footprint_sf: 1800 } }, project: t.projectId });
  const raw = await app.inject({ method: c.method, url: c.path, payload: { ...c.body, drop_missing: true }, headers: { authorization: `Bearer ${t.key}` } });
  const sneaky = { status: raw.statusCode, body: raw.body, json: () => JSON.parse(raw.body) };
  assert.equal(sneaky.status, 200, sneaky.body.slice(0, 300));
  assert.equal(await extAreas(e.id), 2, 'a save never removes an area');
  const plain = await t.call('field_estimate_exterior_from_plans', { confirm: true, id: e.id, revision: sneaky.json().result.revision });
  assert.equal(plain.status, 409, 'a second build waits for replace');
  assert.equal(await extAreas(e.id), 2);
  const built = await t.call('field_estimate_exterior_from_plans', { confirm: true, id: e.id, revision: sneaky.json().result.revision, replace: true });
  assert.equal(built.status, 200, built.body.slice(0, 400));
  assert.equal(built.json().result.sketch.data.props.footprint_sf, 1800, 'the typed footprint survives a replace');
  const ext = built.json().result.areas.filter((a) => a.kind === 'exterior');
  assert.equal(ext.filter((a) => a.quantities.Footprint === 1800).length, 1, 'the footprint is on one wall only, not once per wall');
});

// ---------- a revision copy carries the exterior plan and its areas ----------
test('a revision of a locked estimate carries the exterior plan and its areas, linked to the new areas', async () => {
  const t = await tenant('extrev-revision@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const saved = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: e.revision, kind: 'exterior', data: wallDoc });
  assert.equal(saved.status, 200, saved.body.slice(0, 300));
  const oldArea = saved.json().result.areas[0].id;
  const locked = await t.call('field_estimate_lock', { confirm: true, id: e.id, revision: saved.json().result.revision });
  assert.equal(locked.status, 200, locked.body.slice(0, 300));
  const made = await t.call('field_estimate_revision_create', { confirm: true, id: e.id, revision: locked.json().result.revision });
  assert.equal(made.status, 200, made.body.slice(0, 400));
  const newId = made.json().result.id;
  assert.notEqual(newId, e.id);
  const areas = await q("SELECT id, geometry, quantities FROM field_estimate_areas WHERE estimate_id=? AND kind='exterior'", [newId]);
  assert.equal(areas.length, 1, 'the exterior area is copied once');
  assert.equal(jsonOf(areas[0].quantities, {}).Exterior, 80, 'the quantity is not doubled');
  const plans = await q("SELECT data FROM field_estimate_sketches WHERE estimate_id=? AND kind='exterior'", [newId]);
  assert.equal(plans.length, 1);
  const wall = jsonOf(plans[0].data, {}).markups[0];
  assert.equal(Number(wall.appearance.attrs.area_id), Number(areas[0].id), 'the copied wall points at the copied area');
  assert.notEqual(Number(areas[0].id), Number(oldArea));
  assert.equal(jsonOf(plans[0].data, {}).props.footprint_sf, 100);
  assert.equal(await extAreas(e.id), 1, 'the locked estimate keeps its own area');
  const old = jsonOf((await one("SELECT data FROM field_estimate_sketches WHERE estimate_id=? AND kind='exterior'", [e.id])).data, {});
  assert.equal(Number(old.markups[0].appearance.attrs.area_id), Number(oldArea));
});
