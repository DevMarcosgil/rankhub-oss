// S10 review: every roof-plan write is refused for a viewer (login and key), cannot reach another workspace's or another
// project's estimate or measure, never shows money to a caller without money.view, and refuses a blank pitch or an
// oversized drawing. Each call goes through the named MCP tool or the page's own button.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_URL = process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-roof-rev-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';
import { toRestCall } from '../src/api/mcp-tools.js';
import { offsetLngLat } from '../public/field-geometry.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const est = await import('../src/field/estimating.js');
const { createKey } = await import('../src/api/keys.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const callWith = (t, key) => async (name, args = {}) => {
  const c = toRestCall(name, { ...args, project: t.projectId });
  assert.ok(!c.local, `${name}: refused locally`);
  const r = await app.inject({ method: c.method, url: c.path, payload: c.body, headers: { authorization: `Bearer ${key}` } });
  return { status: r.statusCode, body: r.body, json: () => JSON.parse(r.body) };
};
async function tenant(email) {
  const t = await H.tenant(email);
  const mint = await t.b.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'key shown once on the settings page');
  t.call = callWith(t, key);
  return t;
}
// An estimate with one drawn roof (unequal rafters), so a face id and a revision exist.
async function drawn(t) {
  const f = await seedRoofr(t);
  const made = await t.call('field_estimate_create', { confirm: true, job_id: f.job.id, name: 'Roof review', kind: 'structure' });
  assert.equal(made.status, 200, made.body);
  const id = made.json().result.id;
  const first = await t.call('field_estimate_roof_unequal', { confirm: true, id, revision: made.json().result.revision, length_ft: 40, run_a_ft: 10, run_b_ft: 20, pitch: 6, x: 0, y: 0 });
  assert.equal(first.status, 200, first.body.slice(0, 300));
  return { f, id, revision: first.json().result.revision, faceId: first.json().result.sketch.data.markups[0].id, planId: first.json().result.sketch.id };
}
// One valid body for every roof button (the page's action name and its fields).
const buttons = (e, measureId) => [
  ['roof-corner', { face_id: e.faceId, seg: 0, at: 'middle' }],
  ['roof-hole', { face_id: e.faceId, hole_kind: 'skylight', x: 20, y: 5, width_ft: 4, depth_ft: 2 }],
  ['roof-dormer', { face_id: e.faceId, x: 20, y: 5, width_ft: 4, depth_ft: 4, pitch: 6 }],
  ['roof-unequal', { length_ft: 10, run_a_ft: 4, run_b_ft: 4, pitch: 6, x: 60, y: 0 }],
  ['roof-properties', { name: 'Blocked', soffit_width_ft: 2 }],
  ['roof-transform', { face_id: e.faceId, how: 'mirror' }],
  ['roof-from-measure', { measure_id: measureId, replace: 'true' }],
].map(([action, body]) => [action, { id: e.id, revision: e.revision, ...body }]);
// Every *_cents field anywhere in a reply that still holds a number.
const amounts = (v, out = []) => {
  if (Array.isArray(v)) v.forEach((x) => amounts(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (/_cents$/.test(k) && x !== null) out.push(k); else amounts(x, out); }
  return out;
};
const planState = async (t, e) => {
  const rows = await q('SELECT id, data, revision FROM field_estimate_sketches WHERE estimate_id=? AND workspace_id=? AND project_id=?', [e.id, t.workspaceId, t.projectId]);
  return JSON.stringify(rows);
};

test('a viewer login and a viewer key are refused with 403 on every roof button; the plan does not change', async () => {
  const t = await tenant('roof-rev-viewer@example.com');
  const e = await drawn(t);
  const before = await planState(t, e);
  const viewer = await H.withRole(t, 'roof-rev-viewer-login@example.com', ['jobs.view', 'money.view'], 'Vic Viewer');
  for (const [action, body] of buttons(e, e.f.measure_id)) {
    const r = await viewer.b.post(`/field/estimate?project=${t.projectId}&action=${action}`, body);
    assert.equal(r.statusCode, 403, `${action} as a viewer: ${r.body.slice(0, 200)}`);
  }
  const viewerKey = await createKey({ workspaceId: t.workspaceId, userId: viewer.userId, name: 'viewer key', scopes: ['read', 'run', 'write', 'publish'], expiresDays: 30 });
  const byKey = callWith(t, viewerKey.raw);
  const tools = {
    'roof-corner': 'field_estimate_roof_corner', 'roof-hole': 'field_estimate_roof_hole', 'roof-dormer': 'field_estimate_roof_dormer', 'roof-unequal': 'field_estimate_roof_unequal',
    'roof-properties': 'field_estimate_roof_properties', 'roof-transform': 'field_estimate_roof_transform', 'roof-from-measure': 'field_estimate_roof_from_measure',
  };
  for (const [action, body] of buttons(e, e.f.measure_id)) {
    const r = await byKey(tools[action], { confirm: true, ...body, replace: body.replace === 'true' ? true : undefined });
    assert.equal(r.status, 403, `${tools[action]} with a viewer key: ${r.body.slice(0, 200)}`);
  }
  assert.equal(await planState(t, e), before, 'no plan row changed');
});

test('another workspace and another project of the same workspace cannot reach the estimate or its measure through any roof button', async () => {
  const t = await tenant('roof-rev-a@example.com');
  const e = await drawn(t);
  const before = await planState(t, e);
  const stranger = await tenant('roof-rev-b@example.com');
  const theirs = await seedRoofr(stranger);
  for (const [action, body] of buttons(e, theirs.measure_id)) {
    const r = await stranger.b.post(`/field/estimate?project=${stranger.projectId}&action=${action}`, body);
    assert.equal(r.statusCode, 404, `${action} from another workspace: ${r.body.slice(0, 200)}`);
  }
  const pB = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', `second-${Date.now()}.example`])).insertId);
  const other = H.client(t.userId, t.workspaceId, pB);
  for (const [action, body] of buttons(e, e.f.measure_id)) {
    const r = await other.b.post(`/field/estimate?project=${pB}&action=${action}`, body);
    assert.equal(r.statusCode, 404, `${action} from another project: ${r.body.slice(0, 200)}`);
  }
  assert.equal(await planState(t, e), before, 'no plan row changed');
});

test('a measure from another workspace, another project or another job cannot feed this estimate', async () => {
  const t = await tenant('roof-rev-measure@example.com');
  const e = await drawn(t);
  const facets = JSON.stringify([{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ring: [[0, 0], [20, 0], [20, 10], [0, 10]].map(([x, y]) => offsetLngLat([-84.5, 37.8], x, y)), pitch: 6 }]);
  const stranger = await tenant('roof-rev-measure-b@example.com');
  const foreign = await seedRoofr(stranger);
  await q('UPDATE field_measures SET facets=? WHERE id=? AND workspace_id=?', [facets, foreign.measure_id, stranger.workspaceId]);
  const pB = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', `second-${Date.now()}.example`])).insertId);
  const tB = { ...H.client(t.userId, t.workspaceId, pB), workspaceId: t.workspaceId, projectId: pB, userId: t.userId };
  const inB = await seedRoofr(tB);
  await q('UPDATE field_measures SET facets=? WHERE id=? AND workspace_id=?', [facets, inB.measure_id, t.workspaceId]);
  const job2 = await t.must('board', { action: 'create', customer_name: 'Lee Other', address: '9 Test Ln, Richmond KY', squares: '10' });
  const m2 = await q('INSERT INTO field_measures (workspace_id, project_id, job_id, source, status, facets, edges, totals, accuracy, revision) VALUES (?,?,?,?,?,?,?,?,?,1)',
    [t.workspaceId, t.projectId, job2.id, 'manual', 'final', facets, '[]', '{}', 'unverified']);
  const before = await planState(t, e);
  for (const [why, id] of [['another workspace', foreign.measure_id], ['another project', inB.measure_id], ['another job', m2.insertId], ['no such measure', 999999]]) {
    const r = await t.call('field_estimate_roof_from_measure', { confirm: true, id: e.id, revision: e.revision, measure_id: id, replace: true });
    assert.equal(r.status, 404, `${why}: ${r.body.slice(0, 200)}`);
  }
  assert.equal(await planState(t, e), before, 'the plan did not change');
});

test('a role that can edit but not view money gets no totals back from a roof write', async () => {
  const t = await tenant('roof-rev-money@example.com');
  const e = await drawn(t);
  const editor = await H.withRole(t, 'roof-rev-editor@example.com', ['jobs.view', 'money.edit'], 'Ed Editor');
  const key = await createKey({ workspaceId: t.workspaceId, userId: editor.userId, name: 'editor key', scopes: ['read', 'run', 'write', 'publish'], expiresDays: 30 });
  const asEditor = callWith(t, key.raw);
  const mine = await t.call('field_estimate_roof_properties', { confirm: true, id: e.id, revision: e.revision, soffit_width_ft: 1 });
  assert.equal(mine.status, 200, mine.body.slice(0, 300));
  assert.ok(amounts(mine.json()).length > 0, 'the owner sees the totals');
  const theirs = await asEditor('field_estimate_roof_properties', { confirm: true, id: e.id, revision: mine.json().result.revision, soffit_width_ft: 2 });
  assert.equal(theirs.status, 200, theirs.body.slice(0, 300));
  assert.deepEqual(amounts(theirs.json()), [], 'no amount reaches a caller without money.view (a hidden amount is null)');
  assert.equal(theirs.json().result.sketch.data.props.soffit_width_ft, 2, 'the geometry still saved');
});

test('a blank pitch, a blank point and an oversized drawing are plain 400s and change nothing', async () => {
  const t = await tenant('roof-rev-bounds@example.com');
  const e = await drawn(t);
  const before = await planState(t, e);
  const blankPitch = await t.call('field_estimate_roof_dormer', { confirm: true, id: e.id, revision: e.revision, face_id: e.faceId, x: 20, y: 5, width_ft: 4, depth_ft: 4, pitch: '' });
  assert.ok([400, 422].includes(blankPitch.status), `blank pitch: ${blankPitch.status} ${blankPitch.body.slice(0, 200)}`);
  const blankPoint = await t.b.post(`/field/estimate?project=${t.projectId}&action=roof-hole`, { id: e.id, revision: e.revision, face_id: e.faceId, hole_kind: 'skylight', x: '', y: '', width_ft: 4, depth_ft: 2 });
  assert.equal(blankPoint.statusCode, 400, blankPoint.body.slice(0, 200));
  const huge = JSON.stringify({ markups: [], pad: 'x'.repeat(1024 * 1024 + 10) });
  await assert.rejects(est.roofProperties(t.scope, { id: e.id, revision: e.revision, name: 'Big', data: huge }), (err) => err.statusCode === 400 && /too large/.test(err.message));
  const many = JSON.stringify({ markups: Array.from({ length: 201 }, (_, i) => ({ id: `m${i}`, type: 'area', vertices_pt: [[0, 0], [1, 0], [1, 1]] })) });
  const tooMany = await t.b.post(`/field/estimate?project=${t.projectId}&action=roof-properties`, { id: e.id, revision: e.revision, name: 'Many', data: many });
  assert.equal(tooMany.statusCode, 400, tooMany.body.slice(0, 200));
  assert.equal(await planState(t, e), before, 'the plan did not change');
});
