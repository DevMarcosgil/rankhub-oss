// test/r13-sales.catalog-tax-csv.test.js — r13 Roofr #47 (2026-10-06): several named tax rates per catalog item, frozen
// per proposal line (line cost = base + each rate's rounded cents; option cost = sum of the lines; a signed total never
// moves when the catalog changes later), and a CSV price-list file upload with a column mapping and a preview that saves
// nothing until Apply. Synthetic data; TEST prices.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-r13-tax-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr, PNG_1PX, SIGNER } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
const catalog = await import('../src/field/catalog.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const act = (tool, payload, headers) => b.post(url(tool), payload, headers);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, act, must };
}
function multipart(fields, files) {
  const boundary = `----r13${Date.now().toString(16)}`;
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`), f.data, Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

test('lineTaxes (pure): each named rate rounds on its own; the line cost is the base plus exactly those cents', () => {
  const t = catalog.lineTaxes(252000, [{ name: 'KY sales tax', rate_bp: 600 }, { name: 'Local', rate_bp: 125 }]);
  assert.deepEqual(t, [{ name: 'KY sales tax', rate_bp: 600, cents: 15120 }, { name: 'Local', rate_bp: 125, cents: 3150 }]);
  assert.deepEqual(catalog.lineTaxes(333, [{ name: 'A', rate_bp: 150 }]), [{ name: 'A', rate_bp: 150, cents: 5 }], '4.995 rounds half up to 5');
});

test('named tax rates: frozen per line, cents add up, a signed total is unchanged by later catalog edits, a new draft uses the new rate', async () => {
  const a = await tenant('tax-owner@example.com');
  const f = await seedRoofr(a);
  await q('UPDATE field_catalog SET tax_pct=0 WHERE id=?', [f.catalog['Architectural shingles']]);
  const ky = await a.must('catalog', { action: 'tax-rate-save', name: 'KY sales tax', pct: '6' });
  const local = await catalog.saveTaxRate(a.scope, { name: 'Local', pct: '1.25' });
  await assert.rejects(catalog.saveTaxRate(a.scope, { name: 'Bad', pct: '40' }), { statusCode: 400 });
  await assert.rejects(catalog.saveTaxRate(a.scope, { name: 'Local', pct: '2' }), { statusCode: 409 });
  await a.must('catalog', { action: 'item-taxes', item_id: f.catalog['Architectural shingles'], tax_rate_id: ['', String(ky.id), String(local.id)] });
  const log = await one("SELECT field_name, new_value FROM field_catalog_log WHERE item_id=? AND field_name='tax_rates'", [f.catalog['Architectural shingles']]);
  assert.deepEqual([log.field_name, log.new_value], ['tax_rates', 'KY sales tax, Local']);

  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  let p = await proposals.readProposal(a.scope, made.id);
  const good = p.options.find(o => o.key === 'good');
  const sh = good.lines.find(l => l.name === 'Architectural shingles');
  assert.equal(sh.qty, 28); assert.equal(sh.unit_cost_cents, 9000);
  assert.deepEqual(sh.taxes, [{ name: 'KY sales tax', rate_bp: 600, cents: 15120 }, { name: 'Local', rate_bp: 125, cents: 3150 }]);
  assert.equal(sh.cost_cents, 252000 + 15120 + 3150, 'line cost = base + its tax cents');
  assert.equal(good.cost_cents, good.lines.reduce((s, l) => s + l.cost_cents, 0), 'option cost = sum of the lines');
  assert.equal(good.subtotal_cents, good.lines.reduce((s, l) => s + l.line_total_cents, 0), 'option price = sum of the line prices');
  const otherLine = good.lines.find(l => l.name === 'Synthetic underlayment');
  assert.equal(otherLine.taxes, undefined, 'an item without named rates keeps the single tax_pct');
  assert.equal(otherLine.cost_cents, Math.round(3 * 7000 * 1.06));

  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  await proposals.updateProposal(a.scope, { id: made.id, revision: p.revision }); // reprice with the ridge vent cost
  p = await proposals.readProposal(a.scope, made.id);
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: p.revision });
  const r = await createBrowser(app).post(`${sent.public_path}/sign?format=json`, { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: sent.pdf_sha256 });
  assert.equal(r.statusCode, 200, r.body);
  const signedTotal = r.json().total_cents;

  // Later catalog edits: the KY rate goes to 9% and Local is taken off the item.
  await catalog.saveTaxRate(a.scope, { tax_rate_id: ky.id, name: 'KY sales tax', pct: '9' });
  await catalog.setItemTaxRates(a.scope, { item_id: f.catalog['Architectural shingles'], tax_rate_ids: [ky.id] });
  p = await proposals.readProposal(a.scope, made.id);
  const chosen = p.options.find(o => o.key === p.chosen_option);
  assert.equal(chosen.total_cents, signedTotal, 'the signed total never moves');
  assert.deepEqual(chosen.lines.find(l => l.name === 'Architectural shingles').taxes.map(t => [t.name, t.rate_bp]), [['KY sales tax', 600], ['Local', 125]]);
  assert.equal(Number((await one('SELECT total_cents FROM crm_documents WHERE id=?', [p.document_id])).total_cents), signedTotal);

  const fresh = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const sh2 = (await proposals.readProposal(a.scope, fresh.id)).options[0].lines.find(l => l.name === 'Architectural shingles');
  assert.deepEqual(sh2.taxes, [{ name: 'KY sales tax', rate_bp: 900, cents: 22680 }]);

  const page = await a.b.get(`/field/catalog?project=${a.projectId}&item=${f.catalog['Architectural shingles']}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Named tax rates on this item/); assert.match(page.body, /KY sales tax \(9\.00%\)/);
  const b = await tenant('tax-other@example.com');
  assert.deepEqual(await catalog.listTaxRates(b.scope), []);
  await assert.rejects(catalog.setItemTaxRates(b.scope, { item_id: f.catalog['Architectural shingles'], tax_rate_ids: [ky.id] }), { statusCode: 404 });
});

test('CSV file upload: columns read and mapped (synonyms suggested), preview saves nothing, apply writes; bad mappings refused with a reason', async () => {
  const a = await tenant('csv-owner@example.com');
  const text = '﻿Item,Price,Vendor,Item #,Junk\r\nGutter guard,12.50,ABC Supply,GG-1,x\r\n"Drip edge, white",9.75,Beacon,DE-2,y\r\n';
  const m = catalog.csvMapping(text);
  assert.deepEqual(m.headers, ['Item', 'Price', 'Vendor', 'Item #', 'Junk']);
  assert.deepEqual(m.suggest, ['name', 'cost', 'supplier', 'sku', '']);
  assert.throws(() => catalog.remapCsv(text, { 1: 'cost' }), /Map one CSV column to name/);
  assert.throws(() => catalog.remapCsv(text, { 0: 'name', 1: 'cost', 2: 'cost' }), /Two CSV columns are mapped to cost/);
  assert.throws(() => catalog.remapCsv(text, { 0: 'name', 1: 'price_each' }), /Unknown RankHub column/);

  const up = multipart({ action: 'csv-map', project: String(a.projectId) }, [{ name: 'file', filename: 'abc-prices.csv', type: 'text/csv', data: Buffer.from(text) }]);
  const r1 = await a.act('catalog', up.payload, up.headers);
  assert.equal(r1.statusCode, 200, r1.body);
  const read = r1.json().result;
  assert.deepEqual([read.rows, read.suggest], [2, ['name', 'cost', 'supplier', 'sku', '']]);
  const map = { map_0: 'name', map_1: 'cost', map_2: 'supplier', map_3: 'sku', map_4: '' };
  const prev = await a.must('catalog', { action: 'csv-map-preview', csv: read.csv, ...map, measure_key: 'each' });
  assert.equal(prev.applied, false); assert.deepEqual(prev.counts, { new: 2, update: 0, same: 0, reject: 0 }, 'unmapped columns take the catalog defaults');
  assert.deepEqual(prev.rows.map(x => x.name), ['Gutter guard', 'Drip edge, white'], 'quoted commas survive the mapping');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_catalog WHERE project_id=?', [a.projectId])).n), 0, 'preview writes nothing');
  // A file with unit, measure and category columns, under other header names.
  const text2 = 'Product,Unit Cost,UOM,Measured by,Group\nGutter guard,12.50,piece,each,Gutters\n';
  const prev2 = await a.must('catalog', { action: 'csv-map-preview', csv: text2, map_0: 'name', map_1: 'cost', map_2: 'unit', map_3: 'measure_key', map_4: 'category' });
  assert.deepEqual(prev2.counts, { new: 1, update: 0, same: 0, reject: 0 });
  const applied = await a.must('catalog', { action: 'csv-map-apply', csv: text2, map_0: 'name', map_1: 'cost', map_2: 'unit', map_3: 'measure_key', map_4: 'category' });
  assert.equal(applied.applied, true);
  const item = await one('SELECT cost_cents, unit, category FROM field_catalog WHERE project_id=? AND name=?', [a.projectId, 'Gutter guard']);
  assert.deepEqual([Number(item.cost_cents), item.unit, item.category], [1250, 'piece', 'Gutters']);
  const bad = await a.act('catalog', { action: 'csv-map-preview', csv: text2, map_1: 'cost' });
  assert.equal(bad.statusCode, 400); assert.match(bad.body, /Map one CSV column to name/);
  const big = multipart({ action: 'csv-map', project: String(a.projectId) }, [{ name: 'file', filename: 'x.csv', type: 'text/csv', data: Buffer.from('a,b\n\0\0') }]);
  const r2 = await a.act('catalog', big.payload, big.headers);
  assert.equal(r2.statusCode, 400); assert.match(r2.body, /not a CSV text file/);
});
