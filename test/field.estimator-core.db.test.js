// test/field.estimator-core.db.test.js — database-backed half of RF-01..RF-03 (migration 322): the catalog item's mapping
// list through the store, the /field/catalog page and the CSV import, the measure page's 14-field manual form, and the
// proposal's "Round quantities" switch repricing through updateProposal. Same harness as test/field.catalog.test.js;
// the pure formula lives in test/field.estimator-core.pure.test.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-estimator-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const catalog = await import('../src/field/catalog.js');
const proposals = await import('../src/field/proposals.js');
const G = await import('../src/field/geometry.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read, act, must };
}
const rejects = async (p, code, re) => { try { await p; } catch (e) { assert.equal(e.statusCode, code, e.message); if (re) assert.match(e.message, re); return; } assert.fail('expected a failure'); };

test('migration 322: field_catalog.measure_keys (JSON, NULL) and field_proposals.round_qty (default 1)', async () => {
  const col = async (t, c) => one('SELECT is_nullable AS n, column_type AS ty, column_default AS d FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=? AND column_name=?', [t, c]);
  const mk = await col('field_catalog', 'measure_keys');
  assert.ok(mk, 'field_catalog.measure_keys exists'); assert.equal(mk.n, 'YES'); assert.match(mk.ty, /json|longtext/i);
  const rq = await col('field_proposals', 'round_qty');
  assert.ok(rq, 'field_proposals.round_qty exists'); assert.equal(rq.n, 'NO'); assert.equal(String(rq.d).replace(/'/g, ''), '1');
  assert.ok(await one("SELECT name FROM schema_migrations WHERE name='322_field_estimator_core.sql'"));
});

test('catalog store: a mapping list of one unit group, legacy single keys, rows that predate 322, the change log', async () => {
  const t = await tenant('est1@example.com');
  const starter = await catalog.upsertCatalogItem(t.scope, { name: 'Starter', type: 'material', measure_keys: ['eave_ft', 'rake_ft'], coverage: '120.33', unit: 'bundle' });
  assert.deepEqual(starter.measure_keys, ['eave_ft', 'rake_ft']); assert.equal(starter.measure_key, 'eave_ft'); assert.equal(starter.unit_group, 'lf'); assert.equal(starter.coverage_unit, 'ft');
  const rawKeys = (await one('SELECT measure_keys AS k FROM field_catalog WHERE id=?', [starter.id])).k; // mysql2 parses a JSON column into an array; a LONGTEXT alias returns the string
  assert.deepEqual(typeof rawKeys === 'string' ? JSON.parse(rawKeys) : rawKeys, ['eave_ft', 'rake_ft'], 'stored as a JSON list');
  const viaKey = await catalog.upsertCatalogItem(t.scope, { name: 'Shingles', measure_key: 'squares_pitched', coverage: '0.3333', unit: 'bundle' });
  assert.deepEqual(viaKey.measure_keys, ['squares_pitched']); assert.equal(viaKey.coverage_unit, 'squares');
  await rejects(catalog.upsertCatalogItem(t.scope, { name: 'Mixed', measure_keys: 'eave_ft+squares', coverage: '1', unit: 'each' }), 400, /one unit group/);
  await rejects(catalog.upsertCatalogItem(t.scope, { name: 'Bad', measure_keys: ['gutter_ft'], coverage: '1', unit: 'each' }), 400, /unknown measurement field/);
  // Clearing the mapping (the form's hidden blank) → no mapping, key 'each'; the log keeps the before/after lists.
  const cleared = await catalog.upsertCatalogItem(t.scope, { id: starter.id, revision: starter.revision, measure_keys: '' });
  assert.deepEqual(cleared.measure_keys, []); assert.equal(cleared.measure_key, 'each'); assert.equal(cleared.coverage_unit, null); assert.equal(cleared.revision, starter.revision + 1);
  const log = await catalog.listCatalogLog(t.scope, starter.id);
  assert.deepEqual(log.filter(l => l.field_name === 'measure_keys').map(l => [l.old_value, l.new_value]), [['eave_ft+rake_ft', null]]);
  assert.deepEqual(log.filter(l => l.field_name === 'measure_key').map(l => [l.old_value, l.new_value]), [['eave_ft', 'each']]);
  const same = await catalog.upsertCatalogItem(t.scope, { id: viaKey.id, revision: viaKey.revision, measure_keys: ['squares_pitched'] });
  assert.equal(same.revision, viaKey.revision, 'the same list is no change');
  // A row written before migration 322 (measure_keys NULL) reads its key as a one-element list and prices.
  const r = await q('INSERT INTO field_catalog (workspace_id, project_id, name, type, measure_key, coverage, unit, cost_cents, waste_pct, tax_pct, pitch_band, active) VALUES (?,?,?,?,?,?,?,?,?,?,?,1)',
    [t.workspaceId, t.projectId, 'Old ridge cap', 'material', 'ridge_ft', 20, 'bundle', 4000, 0, 0, 'any']);
  const old = await catalog.readCatalogItem(t.scope, r.insertId);
  assert.deepEqual(old.measure_keys, ['ridge_ft']); assert.equal(old.unit_group, 'lf');
  assert.equal(catalog.qtyFor(old, { ridge_ft: 108.33 }), 6);
  const byId = await catalog.catalogById(t.scope, [r.insertId]);
  assert.deepEqual(byId.get(r.insertId).measure_keys, ['ridge_ft']);
  const seeded = await catalog.seedJumpstart(t.scope);
  assert.ok(seeded.created > 0);
  const list = await catalog.listCatalog(t.scope, { active: '1' });
  const drip = list.find(i => i.name === 'Drip edge - eaves'); const dump = list.find(i => i.name === 'Dump fee');
  assert.deepEqual(drip.measure_keys, ['eave_ft']); assert.deepEqual(dump.measure_keys, []); assert.equal(dump.measure_key, 'each');
});

test('/field/catalog page: grouped mapping picker, repeated form values, the Mapping column, CSV import with measure_keys', async () => {
  const t = await tenant('est2@example.com');
  const made = await t.must('catalog', { action: 'create', name: 'Hip and ridge', type: 'material', measure_keys: ['', 'hip_ft', 'ridge_ft'], coverage: '25', unit: 'bundle' });
  assert.deepEqual(made.measure_keys, ['hip_ft', 'ridge_ft']);
  const page = await t.read('catalog', `&item=${made.id}`);
  assert.deepEqual(page.extra.mapping_groups.map(g => [g.key, g.unit, g.keys.length]), [['lf', 'ft', 10], ['sqft', 'sqft', 3], ['squares', 'squares', 3]]);
  assert.deepEqual(page.extra.editing.measure_keys, ['hip_ft', 'ridge_ft']); assert.equal(page.extra.editing.coverage_unit, 'ft');
  const row = page.tables[0].rows.find(r => r.id === made.id);
  assert.equal(row.measure, 'hips (ft) + ridges (ft)'); assert.equal(row.coverage, '25 ft');
  assert.equal(page.tables[0].columns.find(c => c.key === 'measure').label, 'Mapping');
  const html = await t.b.get(`/field/catalog?project=${t.projectId}&item=${made.id}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /id="cat-mapping"[^>]*multiple/); assert.match(html.body, /<optgroup label="Linear feet"/); assert.match(html.body, /<optgroup label="Squares \(100 sqft\)"/);
  assert.match(html.body, /<option value="hip_ft" selected>/); assert.match(html.body, /id="cat-cov-unit"[^>]*>\(ft\)/); assert.match(html.body, /\/static\/field-catalog\.js/);
  assert.equal((await t.act('catalog', { action: 'create', name: 'Mixed', measure_keys: ['eave_ft', 'area_sqft'], coverage: '1', unit: 'each' })).statusCode, 400);
  const csv = 'name,type,measure_keys,coverage,unit,cost\nStarter roll,material,eave_ft+rake_ft,120.33,roll,41.50\nNails,material,,1,box,\n';
  const preview = await t.must('catalog', { action: 'import-preview', csv });
  assert.deepEqual(preview.rows.map(r => r.disposition), ['new', 'new']);
  await t.must('catalog', { action: 'import-apply', csv });
  const list = await catalog.listCatalog(t.scope, { active: '1' });
  assert.deepEqual(list.find(i => i.name === 'Starter roll').measure_keys, ['eave_ft', 'rake_ft']); assert.equal(list.find(i => i.name === 'Starter roll').cost_cents, 4150);
  assert.deepEqual(list.find(i => i.name === 'Nails').measure_keys, []);
});

test('/field/measure manual form: the 14 fields (sq ft and squares linked), CSV header, totals table', async () => {
  const t = await tenant('est3@example.com');
  const job = await t.must('board', { action: 'create', customer_name: 'Dana Ross', customer_email: 'dana@example.com', address: '12 Test Ln, Richmond KY' });
  const m = await t.must('measure', { action: 'create', job_id: job.id, source: 'manual' });
  const typed = await t.must('measure', { action: 'manual', job_id: job.id, measure_id: m.id, revision: 1, squares_pitched: '17.26', area_flat_sqft: '200', eave_ft: '147.79', rake_ft: '95.1', ridge_ft: '108.33', valley_ft: '53.48', step_ft: '18.1', curb_ft: '12', pitch: '7' });
  assert.equal(typed.totals.area_pitched_sqft, 1726); assert.equal(typed.totals.squares_flat, 2); assert.equal(typed.totals.area_sqft, 1926); assert.equal(typed.totals.squares, 19.26); assert.equal(typed.totals.curb_ft, 12);
  assert.equal(typed.totals.predominant_pitch, '7/12'); assert.deepEqual(typed.totals.by_pitch.map(b => b.pitch), [0, 7]);
  const page = await t.read('measure', `&job=${job.id}`);
  assert.deepEqual(page.extra.measure_keys, G.MEASURE_KEYS); assert.deepEqual(page.tables[0].rows.map(r => r.key), G.MEASURE_KEYS);
  assert.ok(page.tables[0].rows.every(r => r.label), 'every contract key has a label on the totals table');
  const csv = await t.b.get(`/field/measure/${m.id}.csv`);
  assert.equal(csv.body.split('\n')[0], G.MEASURE_KEYS.join(',')); assert.match(csv.body.split('\n')[1], /^1926,19\.26,147\.79,95\.1,108\.33,/);
  assert.equal(csv.body.split('\n')[1].split(',').length, G.MEASURE_KEYS.length);
});

test('proposal: round_qty defaults on, lines carry the raw quantity and the arithmetic, the switch off reprices at 2 dp', async () => {
  const a = await tenant('est4@example.com');
  const f = await seedRoofr(a);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  assert.equal(made.round_qty, 1);
  let p = await proposals.readProposal(a.scope, made.id);
  assert.equal(p.round_qty, true);
  const shingles = () => p.options[0].lines.find(l => l.name === 'Architectural shingles');
  assert.equal(shingles().qty, 28, '24.6 squares × 1.1 → 28 (the fixture number)'); assert.equal(shingles().quantity, 24.6); assert.deepEqual(shingles().measure_keys, ['squares']);
  assert.equal(shingles().qty_text, 'Mapped to: squares · Coverage: 1 squares per sq · 24.6 squares ÷ 1 = 24.6 · + 10% waste = 27.06 → rounded up to 28');
  assert.equal(p.options[0].lines.find(l => l.name === 'Dump fee').qty_text, 'Quantity typed by hand (no measurement mapping): 1');
  const off = await proposals.updateProposal(a.scope, { id: made.id, revision: p.revision, round_qty: ['0', '0'] });
  assert.equal(off.round_qty, 0);
  p = await proposals.readProposal(a.scope, made.id);
  assert.equal(p.round_qty, false); assert.equal(shingles().qty, 27.06); assert.equal(shingles().cost_cents, Math.round(27.06 * 9000 * 1.06), 'COGS = adjusted × unit cost (+ purchase tax)');
  assert.equal(p.options[0].lines.find(l => l.name === 'Synthetic underlayment').qty, 2.46);
  assert.match(shingles().qty_text, /\(not rounded: 27\.06\)$/);
  const on = await proposals.updateProposal(a.scope, { id: made.id, revision: p.revision, round_qty: ['0', '1'] });
  assert.equal(on.round_qty, 1);
  p = await proposals.readProposal(a.scope, made.id);
  assert.equal(shingles().qty, 28);
  const page = await a.read('proposal', `&id=${made.id}`);
  assert.equal(page.extra.p.round_qty, true);
  const html = await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /name="round_qty" value="1" checked/); assert.match(html.body, /title="Mapped to: squares · Coverage: 1 squares per sq/);
  assert.match(html.body, /\(24\.6 before waste and rounding\)/);
});
