// Estimating MCP tools end to end (Cotality Estimate parity lane): each named tool's REST call runs with a real API key against
// the tool routes, so a dropped field, a bad action name or a broken JSON hand-off fails here. The arithmetic itself is covered
// by test/field.estimating.math.test.js and the mapping by test/mcp-r14.test.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-mcp-est-'));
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
    const out = { status: r.statusCode, body: r.body, json: () => JSON.parse(r.body) };
    if (r.statusCode === 200 && /"state":"error"/.test(r.body) && !/"statusCode":/.test(r.body)) throw new Error(`${name}: the handler threw: ${r.body.slice(0, 600)}`); // a thrown handler error is 200 + state error on the REST path; a refused read carries statusCode in the body
    return out;
  };
  return t;
}

test('a write without confirm never makes a REST call', () => {
  for (const [name, args] of [['field_estimate_create', { job_id: 1 }], ['field_estimate_items_save', { id: 1, revision: 1, items: [{ description: 'x' }] }], ['field_estimate_delete', { id: 1 }], ['field_estimate_lock', { id: 1, revision: 1 }]]) {
    assert.ok(toRestCall(name, args).local?.isError, `${name} refuses without confirm`);
  }
  // nested objects travel as JSON text so the body-to-query mapping keeps them whole
  const c = toRestCall('field_estimate_items_save', { confirm: true, id: 3, revision: 2, items: [{ description: 'Paint', unit: 'SF' }] });
  assert.equal(typeof c.body.params.items, 'string'); assert.deepEqual(JSON.parse(c.body.params.items), [{ description: 'Paint', unit: 'SF' }]);
  assert.equal(c.body.action, 'item-save');
  assert.equal(toRestCall('field_estimate_lock', { confirm: true, id: 1, revision: 1, unlock: true }).body.action, 'unlock');
});

test('start, areas (room + roof from a measure), lines, totals, layout, lock, xml, delete through the tool routes', async () => {
  const t = await tenant('mcp-est@example.com');
  const f = await seedRoofr(t);
  const measureTotals = jsonOf((await one('SELECT totals FROM field_measures WHERE id=?', [f.measure_id])).totals, {}); // a JSON column may come back parsed

  const made = await t.call('field_estimate_create', { confirm: true, job_id: f.job.id, name: 'Hail claim', kind: 'structure', layout: { overhead_pct: 10, profit_pct: 10, taxes: [{ name: 'KY sales tax', rate_pct: 6, on: { materials: true } }], coverages: [{ key: 'A', name: 'Dwelling', deductible_cents: 100000 }] } });
  assert.equal(made.status, 200, made.body);
  const id = made.json().result.id; let revision = made.json().result.revision;
  assert.equal(revision, 1);

  const room = await t.call('field_estimate_area_save', { confirm: true, id, revision, area: { kind: 'room', name: 'Kitchen', geometry: { length_ft: 10, width_ft: 12, height_ft: 8, openings: [{ kind: 'door' }, { kind: 'window' }] } } });
  assert.equal(room.status, 200, room.body);
  const kitchen = room.json().result.area; revision = room.json().result.revision;
  assert.equal(kitchen.quantities.WallsSubs, 320); assert.equal(kitchen.quantities.Floor, 120);

  const roof = await t.call('field_estimate_area_save', { confirm: true, id, revision, area: { kind: 'roof', name: 'Main roof', measure_id: f.measure_id, geometry: { soffit_width_ft: 1 } } });
  assert.equal(roof.status, 200, roof.body);
  const main = roof.json().result.area; revision = roof.json().result.revision;
  assert.equal(main.quantities.RoofFloor, Math.round(Number(measureTotals.area_sqft) * 100) / 100);
  assert.equal(main.measure_id, f.measure_id);

  const other = await t.call('field_estimate_area_save', { confirm: true, id, revision, area: { kind: 'roof', name: 'Wrong', measure_id: 999999 } });
  assert.equal(other.status, 404, 'a measure of another job or a missing one is refused');

  const lines = await t.call('field_estimate_items_save', { confirm: true, id, revision, items: [
    { area_id: kitchen.id, description: 'Paint walls', unit: 'SF', quantity_source: 'WallsSubs', waste_pct: 10, unit_materials_cents: 50, unit_labor_cents: 100, apply_tax: [true], coverage_key: 'A', depreciation: { type: 'pct', pct: 20 }, trade: 'PAINTER', labor_hours_per_unit: 0.01 },
    { area_id: main.id, description: 'Remove shingles', unit: 'SQ', quantity_source: 'Squares', unit_labor_cents: 5000, action: 'remove', coverage_key: 'A' },
    { kind: 'note', description: 'Hail damage both slopes' },
  ] });
  assert.equal(lines.status, 200, lines.body);
  revision = lines.json().result.revision;
  assert.equal(lines.json().result.items.length, 3);

  const read = await t.call('field_estimate', { id, recap: 'trade' });
  assert.equal(read.status, 200, read.body);
  const vm = read.json();
  assert.equal(vm.state, 'ok');
  assert.equal(vm.extra.estimate.revision, revision);
  assert.equal(vm.extra.items.length, 3);
  const paint = vm.extra.items.find((l) => l.description === 'Paint walls');
  assert.equal(paint.quantity, 320); assert.equal(paint.total_cents, 320 * 55 + 320 * 100); assert.equal(paint.depreciation_cents, Math.round(0.2 * (320 * 55 + 320 * 100)));
  assert.equal(vm.extra.totals.tax_cents, Math.round(0.06 * 320 * 55));
  assert.equal(vm.extra.totals.coverages[0].coverage_key, 'A');
  assert.equal(vm.extra.recap.by, 'trade'); assert.ok(vm.extra.recap.rows.some((r) => r.key === 'PAINTER'));
  assert.ok(vm.extra.audit.every((v) => v.code !== 'room_no_entry'), 'the kitchen has a door');
  assert.ok(vm.tables.find((x) => x.title === 'Lines').rows.length === 3);

  const list = await t.call('field_estimates', { job: f.job.id });
  assert.equal(list.status, 200, list.body); assert.equal(list.json().extra.estimates.length, 1); assert.equal(list.json().extra.estimates[0].totals.rcv_cents, vm.extra.totals.rcv_cents);

  const layout = await t.call('field_estimate_layout', { confirm: true, id, revision, layout: { ...vm.extra.estimate.layout, overhead_pct: 15, profit_pct: 15 } });
  assert.equal(layout.status, 200, layout.body);
  assert.equal(layout.json().result.layout.overhead_pct, 15); revision = layout.json().result.revision;
  assert.ok(layout.json().result.totals.rcv_cents > vm.extra.totals.rcv_cents, 'more O&P, bigger RCV');

  const stale = await t.call('field_estimate_items_save', { confirm: true, id, revision: revision - 1, items: [{ description: 'Late', unit: 'EA', quantity: 1 }] });
  assert.equal(stale.status, 409, 'a stale revision is refused');

  const locked = await t.call('field_estimate_lock', { confirm: true, id, revision });
  assert.equal(locked.status, 200, locked.body); revision = locked.json().result.revision;
  const refused = await t.call('field_estimate_items_save', { confirm: true, id, revision, items: [{ description: 'Late', unit: 'EA', quantity: 1 }] });
  assert.equal(refused.status, 409, 'a locked estimate is read-only');
  const del0 = await t.call('field_estimate_delete', { confirm: true, id });
  assert.equal(del0.status, 409, 'unlock before delete');
  const unlocked = await t.call('field_estimate_lock', { confirm: true, id, revision, unlock: true });
  assert.equal(unlocked.status, 200, unlocked.body); revision = unlocked.json().result.revision;

  const withXml = await t.call('field_estimate', { id, xml: true });
  assert.equal(withXml.status, 200, withXml.body);
  const x = withXml.json().extra.xml;
  assert.ok(x.xml.includes('<ItemDescription>Paint walls</ItemDescription>') && x.xml.includes('<Type>RoofPlan</Type>'), 'xml carries the lines and the roof diagram');
  assert.match(x.sha256, /^[a-f0-9]{64}$/);
  const dl = await t.b.get(`/field/estimate/${id}.xml?project=${t.projectId}`);
  assert.equal(dl.statusCode, 200, dl.body); assert.match(dl.headers['content-type'], /application\/xml/); assert.equal(dl.headers['x-content-sha256'], x.sha256);
  assert.equal((await t.b.get(`/field/estimate/999999.xml?project=${t.projectId}`)).statusCode, 404);

  const gone = await t.call('field_estimate_delete', { confirm: true, id });
  assert.equal(gone.status, 200, gone.body);
  assert.equal((await t.call('field_estimates', {})).json().extra.estimates.length, 0);
  const gone2 = await t.call('field_estimate', { id }); // a read keeps HTTP 200 on the REST path; the refusal is in the body
  assert.equal(gone2.json().statusCode, 404); assert.equal(gone2.json().state, 'error');
  const log = await q('SELECT said FROM field_log WHERE job_id=? AND kind=? ORDER BY id', [f.job.id, 'estimate']);
  assert.ok(log.length >= 6, `Job Log rows: ${log.length}`);
});
