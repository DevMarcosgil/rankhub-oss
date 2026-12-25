// Stairways on an estimate (S6, migration 383). field_estimate_stair_save and the area form store typed properties.
// Stair floor area and Stair edge length stay null until typed, including when risers, rise and run are set.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-stairs-'));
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

async function tenant(email) {
  const t = await H.tenant(email);
  const mint = await t.b.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'key shown once on the settings page');
  t.key = key;
  t.call = callerFor(key, t.projectId);
  return t;
}
// A REST caller on one project, with the key of whoever minted it (the same path the MCP tools take).
function callerFor(key, projectId) {
  return async (name, args = {}) => {
    const c = toRestCall(name, { ...args, project: projectId });
    assert.ok(!c.local, `${name}: refused locally`);
    const r = await app.inject({ method: c.method, url: c.path, payload: c.body, headers: { authorization: `Bearer ${key}` } });
    return { status: r.statusCode, body: r.body, json: () => JSON.parse(r.body) };
  };
}
// A member cannot mint a key on the settings page (403), so the key is created for the member's user directly.
// A member's key may hold read, run and write only (src/security.js ROLE_PERMISSIONS).
async function keyForUser(workspaceId, userId) {
  const k = await createKey({ workspaceId, userId, name: 'agent', scopes: ['read', 'run', 'write'], expiresDays: 90 });
  return k.raw;
}
// Every amount in an answer: numeric *_cents values, and numeric cost, price or amount values. Empty means no money.
function moneyFound(v, path = '$', out = []) {
  if (Array.isArray(v)) v.forEach((x, i) => moneyFound(x, `${path}[${i}]`, out));
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (/_cents$|^(cost|price|amount)$/.test(k) && typeof x === 'number') out.push(`${path}.${k}`);
      else moneyFound(x, `${path}.${k}`, out);
    }
  }
  return out;
}
async function stairsOn(planId) {
  const r = await one('SELECT data FROM field_estimate_sketches WHERE id=?', [planId]);
  return (jsonOf(r.data, { markups: [] }).markups || []).filter((m) => m.appearance?.attrs?.kind === 'stair').length;
}
async function stairRows(estimateId) {
  return Number((await one("SELECT COUNT(*) AS n FROM field_estimate_areas WHERE estimate_id=? AND kind='stair'", [estimateId])).n);
}
async function start(t, f) {
  const made = await t.call('field_estimate_create', { confirm: true, job_id: f.job.id, name: 'Stair claim', kind: 'structure' });
  assert.equal(made.status, 200, made.body);
  return { id: made.json().result.id, revision: made.json().result.revision };
}

test('migration 383 adds stair_type, and a new stair stores no calculated quantity', async () => {
  const col = await one("SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'field_estimate_areas' AND COLUMN_NAME = 'stair_type'");
  assert.equal(Number(col.n), 1);
  const t = await tenant('stairs-add@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const saved = await t.call('field_estimate_stair_save', { confirm: true, id: e.id, revision: e.revision, stair_type: 'landing_return', risers: 14, rise_ft: 7 / 12, run_ft: 10 / 12, overhang_ft: 1 });
  assert.equal(saved.status, 200, saved.body);
  const stair = saved.json().result.stair;
  assert.equal(stair.kind, 'stair');
  assert.equal(stair.name, 'Stairs with a landing and a return');
  assert.equal(stair.quantities.FloorSurfaceStairs, null);
  assert.equal(stair.quantities.FloorPerimeterStairs, null);
  assert.equal(stair.geometry.risers, 14);
  assert.equal(stair.geometry.floor_surface_sf, null);
  const row = await one('SELECT kind, stair_type, quantities, workspace_id, project_id FROM field_estimate_areas WHERE id=? AND workspace_id=? AND project_id=?', [stair.id, t.workspaceId, t.projectId]);
  assert.equal(row.kind, 'stair');
  assert.equal(row.stair_type, 'landing_return');
  assert.equal(jsonOf(row.quantities, {}).FloorSurfaceStairs, null);
  assert.equal(jsonOf(row.quantities, {}).FloorPerimeterStairs, null);
  const html = await t.html(`/field/estimate?project=${t.projectId}&id=${e.id}&tab=sketch`);
  for (const label of ['Stairway', 'Stairs with a landing and a return', 'Stairs with a landing and a second flight', 'Stair floor area', 'Stair edge length', 'data-sk-stair="stairway"', 'data-sk-stair="landing_return"', 'data-sk-stair="landing_second"']) assert.ok(html.includes(label), label);
});

test('typed stair quantities win, blank clears them, and a room on the same plan keeps its own floor area', async () => {
  const t = await tenant('stairs-type@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const room = { id: 'r1', type: 'area', vertices_pt: [[0, 0], [12, 0], [12, 10], [0, 10]], appearance: { closed: true, seg_tags: [null, null, null, null], attrs: { kind: 'room', name: 'Hall', ceiling_ft: 8 } } };
  const sketched = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: e.revision, kind: 'floor', data: { markups: [room], units: 'ftin', grid_ft: 0.5 } });
  assert.equal(sketched.status, 200, sketched.body);
  let revision = sketched.json().result.revision;
  assert.equal(sketched.json().result.areas[0].quantities.Floor, 120);

  const added = await t.call('field_estimate_stair_save', { confirm: true, id: e.id, revision, stair_type: 'landing_second', floor_surface_sf: 33.25, floor_perimeter_ft: 0, ceiling_type: 'flat', base_in: 3.5 });
  assert.equal(added.status, 200, added.body);
  const body = added.json().result;
  revision = body.revision;
  assert.equal(body.areas.length, 2);
  assert.equal(body.areas.find((a) => a.kind === 'room').quantities.Floor, 120);
  assert.equal(body.stair.quantities.FloorSurfaceStairs, 33.25);
  assert.equal(body.stair.quantities.FloorPerimeterStairs, 0);
  const shapeId = body.stair.shape_id;

  const cleared = await t.call('field_estimate_stair_save', { confirm: true, id: e.id, revision, stair_type: 'landing_second', shape_id: shapeId, floor_surface_sf: 'blank', floor_perimeter_ft: 'blank' });
  assert.equal(cleared.status, 200, cleared.body);
  assert.equal(cleared.json().result.stair.quantities.FloorSurfaceStairs, null);
  assert.equal(cleared.json().result.stair.quantities.FloorPerimeterStairs, null);
  assert.equal(cleared.json().result.stair.geometry.ceiling_type, 'flat');
  revision = cleared.json().result.revision;

  const bad = await t.call('field_estimate_stair_save', { confirm: true, id: e.id, revision, stair_type: 'spiral' });
  assert.equal(bad.status, 400, bad.body);
  const still = await one('SELECT quantities FROM field_estimate_areas WHERE id=? AND workspace_id=? AND project_id=?', [body.stair.id, t.workspaceId, t.projectId]);
  assert.equal(jsonOf(still.quantities, {}).FloorSurfaceStairs, null);

  const form = await t.b.post(`/field/estimate?format=json&project=${t.projectId}`, { project: t.projectId, action: 'area-save', id: e.id, revision, a_form: 1, a_kind: 'stair', a_name: 'Side stair', a_stair_type: 'stairway', a_risers: '8', a_rise: '0.6', a_floor_surface: '', a_floor_perimeter: '11' });
  assert.equal(form.statusCode, 200, form.body.slice(0, 400));
  const made = JSON.parse(form.body).result.area;
  assert.equal(made.kind, 'stair');
  assert.equal(made.quantities.FloorSurfaceStairs, null);
  assert.equal(made.quantities.FloorPerimeterStairs, 11);
  assert.equal(made.geometry.risers, 8);
});

test('stair-save refuses an estimate of another workspace', async () => {
  const t = await tenant('stairs-ws-a@example.com');
  const other = await tenant('stairs-ws-b@example.com');
  const of = await seedRoofr(other);
  const oe = await start(other, of);
  const r = await t.call('field_estimate_stair_save', { confirm: true, id: oe.id, revision: oe.revision, stair_type: 'stairway', risers: 12 });
  assert.equal(r.status, 404, r.body);
  assert.equal(await stairRows(oe.id), 0);
});

test('stair-save refuses an estimate of another project in the same workspace', async () => {
  const t = await tenant('stairs-proj-a@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second brand', `stairs-second-${Date.now()}.example`]);
  const elsewhere = callerFor(t.key, p2.insertId);
  const r = await elsewhere('field_estimate_stair_save', { confirm: true, id: e.id, revision: e.revision, stair_type: 'stairway', risers: 12 });
  assert.equal(r.status, 404, r.body);
  assert.equal(await stairRows(e.id), 0);
});

test('stair-save needs money.edit: a member with money.view only is refused and writes nothing', async () => {
  const t = await tenant('stairs-owner-view@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const viewer = await H.withRole(t, 'stairs-viewer@example.com', ['jobs.view', 'jobs.edit', 'money.view'], 'Vic Viewer');
  const r = await callerFor(await keyForUser(t.workspaceId, viewer.userId), t.projectId)('field_estimate_stair_save', { confirm: true, id: e.id, revision: e.revision, stair_type: 'stairway', risers: 12 });
  assert.equal(r.status, 403, r.body);
  assert.equal(await stairRows(e.id), 0);
});

test('stair-save answer carries no money for a caller without money.view; the owner answer does (control)', async () => {
  const t = await tenant('stairs-owner-money@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const owner = await t.call('field_estimate_stair_save', { confirm: true, id: e.id, revision: e.revision, stair_type: 'stairway', risers: 12, floor_surface_sf: 12.5 });
  assert.equal(owner.status, 200, owner.body);
  assert.ok(moneyFound(owner.json()).length > 0, 'control: the owner answer must show money, or this check proves nothing');
  const noView = await H.withRole(t, 'stairs-no-view@example.com', ['jobs.view', 'jobs.edit', 'money.edit'], 'Nia Noview');
  const r = await callerFor(await keyForUser(t.workspaceId, noView.userId), t.projectId)('field_estimate_stair_save', { confirm: true, id: e.id, revision: owner.json().result.revision, stair_type: 'landing_second', floor_surface_sf: 9 });
  assert.equal(r.status, 200, r.body);
  assert.deepEqual(moneyFound(r.json()), []);
  assert.equal(r.json().result.stair.kind, 'stair');
  assert.equal(r.json().result.stair.quantities.FloorSurfaceStairs, 9);
});

test('the area form cannot post a blank stairway type; it defaults to Stairway', async () => {
  const t = await tenant('stairs-form@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const html = await t.html(`/field/estimate?project=${t.projectId}&id=${e.id}&add_area=stair`);
  const select = (html.match(/<select name="a_stair_type"[\s\S]*?<\/select>/) || [])[0];
  assert.ok(select, 'the stairway type select is on the form');
  assert.ok(!/<option value="">/.test(select), 'no blank option');
  assert.match(select, /<option value="stairway"[^>]*selected/);
});

test('stair-save with two floor plans: plan_id picks the plan, none picks the first, a plan of another estimate is refused', async () => {
  const t = await tenant('stairs-two-plans@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const first = await t.call('field_estimate_stair_save', { confirm: true, id: e.id, revision: e.revision, stair_type: 'stairway', risers: 12 });
  assert.equal(first.status, 200, first.body);
  const planA = first.json().result.sketch.id;
  const added = await t.call('field_estimate_plan_add', { confirm: true, id: e.id, revision: first.json().result.revision, kind: 'floor', name: 'Upstairs' });
  assert.equal(added.status, 200, added.body);
  const planB = added.json().result.plan.id;
  assert.notEqual(planB, planA);

  const onB = await t.call('field_estimate_stair_save', { confirm: true, id: e.id, revision: added.json().result.revision, plan_id: planB, stair_type: 'landing_second' });
  assert.equal(onB.status, 200, onB.body);
  assert.equal(await stairsOn(planA), 1);
  assert.equal(await stairsOn(planB), 1);

  const onFirst = await t.call('field_estimate_stair_save', { confirm: true, id: e.id, revision: onB.json().result.revision, stair_type: 'stairway', name: 'Second stair' });
  assert.equal(onFirst.status, 200, onFirst.body);
  assert.equal(await stairsOn(planA), 2);
  assert.equal(await stairsOn(planB), 1);

  const e2 = await start(t, f);
  const elsewhere = await t.call('field_estimate_stair_save', { confirm: true, id: e2.id, revision: e2.revision, stair_type: 'stairway' });
  assert.equal(elsewhere.status, 200, elsewhere.body);
  const planOther = elsewhere.json().result.sketch.id;
  const cross = await t.call('field_estimate_stair_save', { confirm: true, id: e.id, revision: onFirst.json().result.revision, plan_id: planOther, stair_type: 'stairway' });
  assert.equal(cross.status, 404, cross.body);
  assert.equal(await stairsOn(planOther), 1);
  assert.equal(await stairsOn(planA), 2);
  assert.equal(await stairsOn(planB), 1);
});
