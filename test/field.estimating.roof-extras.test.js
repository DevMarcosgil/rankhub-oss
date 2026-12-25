// Roof plan extras through the named tools: unequal rafters, a skylight, roof properties (soffit and fascia),
// a corner, mirror, and a roof plan drawn from a measure's facets. The second company cannot see the first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_URL = process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-roof-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';
import { toRestCall } from '../src/api/mcp-tools.js';
import { offsetLngLat } from '../public/field-geometry.js';
import { slopeFactor } from '../src/field/sketch-math.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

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
async function start(t, f) {
  const made = await t.call('field_estimate_create', { confirm: true, job_id: f.job.id, name: 'Roof extras', kind: 'structure' });
  assert.equal(made.status, 200, made.body);
  return { id: made.json().result.id, revision: made.json().result.revision };
}

test('unequal rafters, a skylight, soffit and fascia, a corner and a mirror save through the tools', async () => {
  const t = await tenant('roof-extras@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const f6 = slopeFactor(6);
  const made = await t.call('field_estimate_roof_unequal', { confirm: true, id: e.id, revision: e.revision, length_ft: 40, run_a_ft: 10, run_b_ft: 20, pitch: 6, x: 0, y: 0 });
  assert.equal(made.status, 200, made.body.slice(0, 400));
  let rev = made.json().result.revision;
  const areas = made.json().result.areas;
  assert.equal(areas.length, 2);
  const byName = Object.fromEntries(areas.map((a) => [a.name, a.quantities]));
  assert.equal(byName['Unequal A'].RoofFloor, r2(400 * f6));
  assert.equal(byName['Unequal B'].RoofFloor, r2(800 * f6));
  assert.equal(byName['Unequal A'].Ridge, 40);
  assert.equal(byName['Unequal B'].Ridge, 0, 'the shared ridge is counted on the first face');
  const faceA = made.json().result.sketch.data.markups[0];
  const cut = await t.call('field_estimate_roof_hole', { confirm: true, id: e.id, revision: rev, face_id: faceA.id, hole_kind: 'skylight', x: 20, y: 5, width_ft: 4, depth_ft: 2 });
  assert.equal(cut.status, 200, cut.body.slice(0, 400));
  rev = cut.json().result.revision;
  const host = cut.json().result.areas.find((a) => a.name === 'Unequal A');
  assert.equal(host.quantities.RoofFloor, r2(392 * f6), '4 x 2 skylight comes off the 400 sf face');
  assert.equal(cut.json().result.sketch.data.markups.find((s) => s.appearance.attrs.kind === 'hole').appearance.attrs.hole_kind, 'skylight');
  const props = await t.call('field_estimate_roof_properties', { confirm: true, id: e.id, revision: rev, soffit_width_ft: 2, fascia_height_ft: 1 });
  assert.equal(props.status, 200, props.body.slice(0, 400));
  rev = props.json().result.revision;
  const qA = props.json().result.areas.find((a) => a.name === 'Unequal A').quantities;
  assert.equal(qA.Soffits, r2((qA.Eaves + qA.Rakes) * 2));
  assert.equal(qA.Fascia, r2(qA.Eaves + qA.Rakes));
  assert.equal(props.json().result.sketch.data.props.soffit_width_ft, 2);
  const corner = await t.call('field_estimate_roof_corner', { confirm: true, id: e.id, revision: rev, face_id: faceA.id, seg: 0, at: 'middle' });
  assert.equal(corner.status, 200, corner.body.slice(0, 300));
  rev = corner.json().result.revision;
  assert.equal(corner.json().result.sketch.data.markups.find((s) => s.id === faceA.id).vertices_pt.length, 5);
  const turned = await t.call('field_estimate_roof_transform', { confirm: true, id: e.id, revision: rev, face_id: faceA.id, how: 'mirror' });
  assert.equal(turned.status, 200, turned.body.slice(0, 300));
  const after = turned.json().result.areas.find((a) => a.name === 'Unequal A').quantities.RoofFloor;
  assert.equal(after, qA.RoofFloor, 'mirroring does not change the roof area');
  const other = await tenant('roof-extras-other@example.com');
  const denied = await other.call('field_estimate_roof_unequal', { confirm: true, id: e.id, revision: turned.json().result.revision, length_ft: 10, run_a_ft: 4, run_b_ft: 4, pitch: 6 });
  assert.equal(denied.status, 404);
});

test('a roof plan is drawn from the measure facets, and a second draw waits for replace', async () => {
  const t = await tenant('roof-from-measure@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const origin = [-84.5, 37.8];
  const ring = [[0, 0], [20, 0], [20, 10], [0, 10]].map(([east, north]) => offsetLngLat(origin, east, north));
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const facets = [{ id, ring, pitch: 6, azimuth_deg: 180 }];
  const edge = (a, b, type) => ({ id: `${type}-${a}`, type, a: ring[a], b: ring[b], facet_ids: [id] });
  const edges = [edge(0, 1, 'eave'), edge(1, 2, 'rake'), edge(2, 3, 'ridge'), edge(3, 0, 'rake')];
  await q('UPDATE field_measures SET facets=?, edges=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(facets), JSON.stringify(edges), f.measure_id, t.workspaceId, t.projectId]);
  const empty = await t.call('field_estimate_roof_from_measure', { confirm: true, id: e.id, revision: e.revision, measure_id: f.measure_id });
  // the seeded measure is overwritten above, so this is the one with facets
  assert.equal(empty.status, 200, empty.body.slice(0, 400));
  const face0 = empty.json().result.areas[0];
  assert.equal(face0.quantities.RoofFloor, r2(200 * slopeFactor(6)));
  assert.equal(face0.quantities.Eaves, 20);
  assert.ok(empty.json().result.sketch.data.markups[0].appearance.seg_tags.includes('eave'));
  const again = await t.call('field_estimate_roof_from_measure', { confirm: true, id: e.id, revision: empty.json().result.revision, measure_id: f.measure_id });
  assert.equal(again.status, 409);
  assert.match(again.json().flash || again.body, /replace/i);
  const replaced = await t.call('field_estimate_roof_from_measure', { confirm: true, id: e.id, revision: empty.json().result.revision, measure_id: f.measure_id, replace: true });
  assert.equal(replaced.status, 200, replaced.body.slice(0, 300));
  assert.equal(replaced.json().result.sketch.data.markups.filter((s) => s.appearance.attrs.kind === 'roof_face').length, 1);
  const bare = await q('UPDATE field_measures SET facets=? WHERE id=? AND workspace_id=? AND project_id=?', ['[]', f.measure_id, t.workspaceId, t.projectId]);
  assert.ok(bare);
  const none = await t.call('field_estimate_roof_from_measure', { confirm: true, id: e.id, revision: replaced.json().result.revision, measure_id: f.measure_id, replace: true });
  assert.equal(none.status, 400);
  assert.match(none.json().flash || none.body, /no facets/);
});
