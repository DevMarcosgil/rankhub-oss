// Square footage (GLA) saved choices on a real database: the exterior wall thickness is validated, saved per estimate,
// read back, and another company cannot read or change it. The Chrome test covers the page; this one needs no browser.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-gla-db-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const est = await import('../src/field/estimating.js');
const gla = await import('../src/field/estimate-gla.js');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const rect = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
const room = (id, name, v) => ({ id, type: 'area', vertices_pt: v, appearance: { closed: true, seg_tags: v.map(() => null), attrs: { kind: 'room', name, ceiling_ft: 8 } } });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: email });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email}.example`]);
  return { workspaceId, projectId: Number(p.insertId), userId, role: 'owner' };
}

test('exterior wall thickness: explicit consent, legacy choices, measured range, and walled off per company', async () => {
  const s = await tenant('gla-db@example.com');
  const job = await field.createJobTx(s, { customer_name: 'Lee Listing', address: '9 Test Rd, Lexington KY' });
  const e = await est.createEstimate(s, { job_id: job.id, name: 'Listing measure', kind: 'structure' });
  const r = await est.readEstimate(s, e.id);
  await est.saveSketch(s, { id: e.id, revision: r.estimate.revision, kind: 'floor', data: { markups: [room('a', 'Living Room', rect(0, 0, 20, 15))], units: 'ftin', grid_ft: 0.5 } });

  const first = (await gla.readGla(s, e.id)).report;
  assert.equal(first.exterior_wall_in, null);
  assert.equal(first.headline_basis, 'inside_walls');
  assert.equal(first.gla_sf, 300);
  assert.equal(first.gla_ext_sf, null);

  const roomId = first.floors[0].rooms[0].area_id;
  // Note: a save that names no living rooms unticks every room (existing behaviour), so the choices are sent with the thickness.
  // Old forms prefilled six; a room-only save persisted it without user confirmation.
  for (const [legacy, expected] of [[{}, null], [{ exterior_wall_in: 6 }, null], [{ exterior_wall_in: 8 }, 8], [{ exterior_wall_in: 0.25 }, null]]) {
    const data = JSON.stringify({ rooms: { [roomId]: true }, ...legacy });
    await q('INSERT INTO field_estimate_gla (workspace_id, project_id, estimate_id, data) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE data=VALUES(data)',
      [s.workspaceId, s.projectId, e.id, data]);
    assert.equal((await gla.readGla(s, e.id)).report.exterior_wall_in, expected);
  }
  const six = await gla.saveGla(s, { id: e.id, rooms: { [roomId]: true }, exterior_wall_in: 6 });
  assert.equal(six.report.headline_sqft, 336);
  assert.equal((await gla.readGla(s, e.id)).report.exterior_wall_in, 6, 'an explicitly entered six survives readback');
  const clear = await gla.saveGla(s, { id: e.id, rooms: { [roomId]: true }, exterior_wall_in: '' });
  assert.equal(clear.report.headline_basis, 'inside_walls');
  assert.equal((await gla.readGla(s, e.id)).report.exterior_wall_in, null);
  const saved = await gla.saveGla(s, { id: e.id, rooms: { [roomId]: true }, exterior_wall_in: '8' });
  assert.equal(saved.report.exterior_wall_in, 8);
  assert.ok(Math.abs(saved.report.gla_ext_sf - (20 + 16 / 12) * (15 + 16 / 12)) < 0.05);
  assert.equal((await gla.readGla(s, e.id)).report.exterior_wall_in, 8);

  for (const bad of ['-1', '0.2', '25', 'abc']) {
    await assert.rejects(() => gla.saveGla(s, { id: e.id, exterior_wall_in: bad }), (err) => err.statusCode === 400, `refuses ${bad}`);
  }
  assert.equal((await gla.readGla(s, e.id)).report.exterior_wall_in, 8, 'a refused value leaves the saved one');

  // a save that does not mention the thickness keeps it
  await gla.saveGla(s, { id: e.id, rooms: { [roomId]: true } });
  assert.equal((await gla.readGla(s, e.id)).report.exterior_wall_in, 8);

  const other = await tenant('gla-db-other@example.com');
  await assert.rejects(() => gla.readGla(other, e.id), (err) => err.statusCode === 404);
  await assert.rejects(() => gla.saveGla(other, { id: e.id, exterior_wall_in: '12' }), (err) => err.statusCode === 404);
  assert.equal((await gla.readGla(s, e.id)).report.exterior_wall_in, 8, 'the other company changed nothing');
});

test('MCP save, REST estimate read and PDF metadata share the same measured headline', async (t) => {
  const { buildApp } = await import('../src/app.js');
  const { createKey } = await import('../src/api/keys.js');
  const { toRestCall } = await import('../src/api/mcp-tools.js');
  const s = await tenant('gla-api@example.com');
  const job = await field.createJobTx(s, { customer_name: 'Sample Customer' });
  const estimate = await est.createEstimate(s, { job_id: job.id, name: 'GLA API', kind: 'structure' });
  const initial = await est.readEstimate(s, estimate.id);
  await est.saveSketch(s, { id: estimate.id, revision: initial.estimate.revision, kind: 'floor',
    data: { markups: [room('r', 'Living Room', rect(0, 0, 20, 15))], units: 'ftin', grid_ft: 0.5 } });
  const app = await buildApp({ logger: false });
  t.after(() => app.close());
  const key = await createKey({ workspaceId: s.workspaceId, userId: s.userId, name: 'test', scopes: ['read', 'run', 'write'], expiresDays: 1 });
  const headers = { authorization: `Bearer ${key.raw}` };
  const read = async () => {
    const res = await app.inject({ method: 'GET', url: `/api/v1/tools/field/estimate?project=${s.projectId}&id=${estimate.id}`, headers });
    assert.equal(res.statusCode, 200, res.body.slice(0, 250));
    return res.json().extra.gla;
  };
  assert.equal((await read()).headline_sqft, 300);
  for (const [wall, expected] of [[6, 336], [0, 300]]) {
    const call = toRestCall('field_estimate_gla_save', { confirm: true, project: s.projectId, id: estimate.id, exterior_wall_in: wall });
    const res = await app.inject({ method: call.method, url: call.path, payload: call.body, headers });
    assert.equal(res.statusCode, 200, res.body.slice(0, 250));
    assert.equal((await read()).headline_sqft, expected);
    assert.equal((await gla.estimateGlaFile(s, estimate.id)).headline_sqft, expected);
  }
});
