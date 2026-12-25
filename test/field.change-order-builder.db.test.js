// test/field.change-order-builder.db.test.js — Roofr RX-w3-19 (migration 516) against the database: the change-order builder on a
// signed proposal. Sections (add, rename, move, remove), lines typed and from the catalog, credits, tax and totals in cents,
// shared and signed change orders locked, tenant isolation, an older change order (no sections) unchanged, the public page and
// the PDF with sections. Needs TEST_DATABASE_URL.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-co-builder-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr, PNG_1PX, SIGNER } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const proposals = await import('../src/field/proposals.js');
const builder = await import('../src/field/change-order-builder.js');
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
const visitor = () => createBrowser(app);
// A signed proposal on the fixture job (Good option total 905805 cents), and the change orders on it.
async function signedProposal(a, f) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: 1 });
  const token = sent.public_path.slice(3); const v = visitor(); await v.get(`/p/${token}?format=json`);
  const r = await v.post(`/p/${token}/sign?format=json`, { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: sent.pdf_sha256 });
  assert.equal(r.statusCode, 200, r.body);
  return { id: made.id };
}
const typed = (description, qty, unit_price, extra = {}) => ({ description, qty, unit: 'each', unit_price, ...extra });
const edit = (a, id, op, extra = {}) => builder.editChangeOrder(a.scope, { id, op, ...extra });

test('migration 516 adds sections, tax_rate_bp, subtotal_cents and tax_cents to field_change_orders, all additive with safe defaults', async () => {
  const cols = Object.fromEntries((await q("SELECT column_name AS c, is_nullable AS n, column_default AS d FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='field_change_orders'")).map(r => [r.c, r]));
  assert.equal(cols.sections.n, 'YES'); assert.equal(cols.subtotal_cents.n, 'YES');
  assert.equal(String(cols.tax_rate_bp.d).replace(/'/g, ''), '0'); assert.equal(String(cols.tax_cents.d).replace(/'/g, ''), '0');
});

test('sections CRUD: the first section carries the lines already there, rename, move, remove (its lines go), the last one removed returns to the implicit section', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a); const s = await signedProposal(a, f);
  const co = await proposals.createChangeOrder(a.scope, { proposal_id: s.id, description: 'Scope', lines: [typed('Decking sheet', 3, '150.00')] });
  let v = await proposals.readChangeOrder(a.scope, co.id);
  assert.equal(v.grouped, false); assert.equal(v.sections, null); assert.deepEqual(v.groups.map(g => g.name), ['']);
  await edit(a, co.id, 'section-add', { name: 'Added work' });
  v = await proposals.readChangeOrder(a.scope, co.id);
  assert.deepEqual(v.sections, [{ id: 's1', name: 'Changes' }, { id: 's2', name: 'Added work' }], 'the existing line moved into "Changes"');
  assert.deepEqual(v.groups.map(g => [g.name, g.lines.length, g.subtotal_cents]), [['Changes', 1, 45000], ['Added work', 0, 0]]);
  await edit(a, co.id, 'section-add', { name: 'Removed work' });
  await edit(a, co.id, 'section-rename', { section: 's1', name: 'Tear-off findings' });
  await edit(a, co.id, 'section-move', { section: 's3', dir: 'up' });
  v = await proposals.readChangeOrder(a.scope, co.id);
  assert.deepEqual(v.sections.map(x => x.name), ['Tear-off findings', 'Removed work', 'Added work']);
  await edit(a, co.id, 'section-move', { section: 's1', dir: 'up' }); // already first: nothing moves, no error
  assert.deepEqual((await proposals.readChangeOrder(a.scope, co.id)).sections.map(x => x.id), ['s1', 's3', 's2']);
  await assert.rejects(edit(a, co.id, 'section-add', { name: '  ' }), { statusCode: 400 });
  await assert.rejects(edit(a, co.id, 'section-rename', { section: 's9', name: 'x' }), { statusCode: 400 });
  await assert.rejects(edit(a, co.id, 'section-move', { section: 's1', dir: 'sideways' }), { statusCode: 400 });
  await assert.rejects(edit(a, co.id, 'frobnicate'), { statusCode: 400 });
  await edit(a, co.id, 'section-remove', { section: 's1' });
  v = await proposals.readChangeOrder(a.scope, co.id);
  assert.deepEqual(v.sections.map(x => x.name), ['Removed work', 'Added work']); assert.equal(v.lines.length, 0, "the removed section's line is gone"); assert.equal(v.delta_cents, 0);
  await edit(a, co.id, 'section-remove', { section: 's3' }); await edit(a, co.id, 'section-remove', { section: 's2' });
  v = await proposals.readChangeOrder(a.scope, co.id);
  assert.equal(v.sections, null); assert.equal(v.grouped, false);
  const row = await one('SELECT sections FROM field_change_orders WHERE id=?', [co.id]); assert.equal(row.sections, null);
  await assert.rejects(proposals.sendChangeOrder(a.scope, { id: co.id }), (e) => { assert.equal(e.statusCode, 409); assert.match(e.message, /at least one line/); return true; });
});

test('lines: typed, negative (a credit), from the catalog with its price, a catalog item with no price asks for one; totals and tax are cents computed on the server', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a); const s = await signedProposal(a, f);
  await q('UPDATE field_catalog SET unit_materials_cents=10000, unit_labor_cents=2500 WHERE id=?', [f.catalog['Install labor']]);
  const co = await proposals.createChangeOrder(a.scope, { proposal_id: s.id, description: 'Scope', sections: ['Added work', 'Removed work'], tax_pct: '6.5', lines: [typed('Decking sheet', 3, '150.00', { section: 's1', taxable: '1' })] });
  let v = await proposals.readChangeOrder(a.scope, co.id);
  assert.deepEqual([v.grouped, v.tax_rate_bp, v.subtotal_cents, v.tax_cents, v.delta_cents], [true, 650, 45000, 2925, 47925], '6.5% of 450.00 = 29.25');
  assert.equal(v.new_total_cents, 905805 + 47925);
  await edit(a, co.id, 'line-add', { section: 's1', catalog_id: f.catalog['Install labor'], qty: '2', taxable: '1' });
  v = await proposals.readChangeOrder(a.scope, co.id);
  const cat = v.lines.find(l => l.catalog_id === f.catalog['Install labor']);
  assert.deepEqual([cat.description, cat.unit, cat.qty, cat.unit_price_cents, cat.line_total_cents, cat.section, cat.taxable], ['Install labor', 'sq', 2, 12500, 25000, 's1', true], 'name, unit and price come from the catalog row');
  await assert.rejects(edit(a, co.id, 'line-add', { section: 's1', catalog_id: f.catalog['Ridge vent'], qty: '1' }), (e) => { assert.equal(e.statusCode, 400); assert.match(e.message, /has no price in the catalog/); return true; });
  await edit(a, co.id, 'line-add', { section: 's1', catalog_id: f.catalog['Ridge vent'], qty: '4', unit_price: '45.00' });
  await edit(a, co.id, 'line-add', { section: 's2', description: 'Ridge vent not needed', qty: '1', unit_price: '26.00', credit: '1' });
  await edit(a, co.id, 'line-add', { section: 's2', description: 'Typed negative', qty: '2', unit_price: '-10.50', taxable: '1' });
  v = await proposals.readChangeOrder(a.scope, co.id);
  assert.deepEqual(v.groups.map(g => [g.name, g.subtotal_cents, g.taxable_cents]), [['Added work', 45000 + 25000 + 18000, 45000 + 25000], ['Removed work', -2600 - 2100, -2100]]);
  assert.equal(v.subtotal_cents, 88000 - 4700); assert.equal(v.tax_cents, Math.round((70000 - 2100) * 650 / 10000), '6.5% of 678.00 = 44.135 -> 44.14 half up');
  assert.equal(v.tax_cents, 4414); assert.equal(v.delta_cents, 83300 + 4414); assert.equal(v.new_total_cents, 905805 + 87714);
  assert.ok(v.lines.some(l => l.line_total_cents === -2600 && l.unit_price_cents === -2600), 'credit ticked: the price is stored negative');
  // the stored row agrees with the view (the list, the job and the signed sum read delta_cents)
  const row = await one('SELECT delta_cents, subtotal_cents, tax_cents, tax_rate_bp FROM field_change_orders WHERE id=?', [co.id]);
  assert.deepEqual([row.delta_cents, row.subtotal_cents, row.tax_cents, row.tax_rate_bp].map(Number), [87714, 83300, 4414, 650]);
  // edit a line: a typed price replaces the stored cents; a total sent in the request is never read
  const lid = v.lines.find(l => l.description === 'Decking sheet').id;
  await edit(a, co.id, 'line-update', { line: lid, qty: '4', unit_price: '151.00', line_total_cents: '1', delta_cents: '1' });
  v = await proposals.readChangeOrder(a.scope, co.id);
  assert.equal(v.lines.find(l => l.id === lid).line_total_cents, 60400);
  await edit(a, co.id, 'line-update', { line: lid, section: 's2', taxable: '0' });
  v = await proposals.readChangeOrder(a.scope, co.id);
  assert.equal(v.lines.find(l => l.id === lid).section, 's2'); assert.equal(v.lines.find(l => l.id === lid).taxable, undefined);
  await edit(a, co.id, 'line-remove', { line: lid });
  assert.ok(!(await proposals.readChangeOrder(a.scope, co.id)).lines.some(l => l.id === lid));
  await assert.rejects(edit(a, co.id, 'line-remove', { line: 'l999' }), { statusCode: 404 });
  await assert.rejects(edit(a, co.id, 'line-add', { section: 's1', description: 'x', qty: '0', unit_price: '1' }), { statusCode: 400 });
  await assert.rejects(edit(a, co.id, 'line-add', { section: 's9', description: 'x', qty: '1', unit_price: '1' }), { statusCode: 400 });
  await assert.rejects(edit(a, co.id, 'line-add', { section: 's1', description: 'x', qty: '1', unit_price: 'about 5' }), { statusCode: 400 });
  await edit(a, co.id, 'settings', { tax_pct: '0', description: 'New scope' });
  v = await proposals.readChangeOrder(a.scope, co.id);
  assert.equal(v.tax_cents, 0); assert.equal(v.description, 'New scope'); assert.equal(v.delta_cents, v.subtotal_cents);
  await assert.rejects(edit(a, co.id, 'settings', { tax_pct: '40' }), { statusCode: 400 });
});

test('the catalog picker finds priced rows, and a catalog id from another workspace is a 404', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a); const s = await signedProposal(a, f);
  await q('UPDATE field_catalog SET unit_market_cents=7700 WHERE id=?', [f.catalog['Dump fee']]);
  const co = await proposals.createChangeOrder(a.scope, { proposal_id: s.id, description: 'x', lines: [typed('Decking', 1, '10')] });
  const pk = await builder.pickerFor(a.scope, { pick_q: 'dump' });
  assert.ok(pk.rows.some(r => r.name === 'Dump fee' && r.unit_price_cents === 7700) && pk.rows.every(r => /dump/i.test(r.name)));
  const b = await tenant('owner-b@example.com'); const fb = await seedRoofr(b);
  await assert.rejects(edit(a, co.id, 'line-add', { catalog_id: fb.catalog['Dump fee'], qty: '1' }), { statusCode: 404 });
  assert.equal((await builder.pickerFor(b.scope, { pick_q: 'decking' })).rows.length, 0, "B's picker never shows A's catalog");
});

test('a shared change order is locked: edits are refused 409, before and after it is signed; the tool answers the same', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a); const s = await signedProposal(a, f);
  const co = await proposals.createChangeOrder(a.scope, { proposal_id: s.id, description: 'Scope', sections: ['Added work'], lines: [typed('Decking sheet', 3, '150.00')] });
  const sent = await proposals.sendChangeOrder(a.scope, { id: co.id });
  const before = await proposals.readChangeOrder(a.scope, co.id); assert.equal(before.editable, false);
  for (const [op, extra] of [['section-add', { name: 'More' }], ['section-rename', { section: 's1', name: 'x' }], ['section-remove', { section: 's1' }], ['line-add', { section: 's1', description: 'x', qty: '1', unit_price: '1' }], ['line-remove', { line: 'l1' }], ['settings', { tax_pct: '5' }]]) {
    await assert.rejects(edit(a, co.id, op, extra), (e) => { assert.equal(e.statusCode, 409, op); assert.match(e.message, /can no longer be edited/); return true; });
  }
  const route = await a.act('proposal', { action: 'edit-change-order', co_id: co.id, op: 'settings', tax_pct: '5' });
  assert.equal(route.statusCode, 409, 'the page action refuses too (fixture that must fail if the lock is only in the page)');
  const v = visitor();
  const r = await v.post(`${sent.public_path}/sign?format=json`, { ...SIGNER, signature_png: PNG_1PX, hash: sent.pdf_sha256 });
  assert.equal(r.statusCode, 200, r.body);
  await assert.rejects(edit(a, co.id, 'line-add', { section: 's1', description: 'x', qty: '1', unit_price: '1' }), { statusCode: 409 });
  const after = await one('SELECT delta_cents, `lines`, status FROM field_change_orders WHERE id=?', [co.id]);
  assert.equal(after.status, 'signed'); assert.equal(Number(after.delta_cents), 45000);
  assert.equal(proposals.parse(after.lines, []).length, 1, 'nothing changed under the signature');
});

test('tenant isolation: another workspace can neither edit, read nor reach a change order; the page action answers 404', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a); const s = await signedProposal(a, f);
  const co = await proposals.createChangeOrder(a.scope, { proposal_id: s.id, description: 'Scope', lines: [typed('Decking', 1, '10')] });
  const b = await tenant('owner-b@example.com');
  await assert.rejects(builder.editChangeOrder(b.scope, { id: co.id, op: 'section-add', name: 'x' }), { statusCode: 404 });
  await assert.rejects(proposals.readChangeOrder(b.scope, co.id), { statusCode: 404 });
  const route = await b.act('proposal', { action: 'edit-change-order', co_id: co.id, op: 'section-add', name: 'x' });
  assert.equal(route.statusCode, 404);
  // same workspace, another project: scoped by project too
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Other', 'other.example']);
  await assert.rejects(builder.editChangeOrder({ ...a.scope, projectId: p2.insertId }, { id: co.id, op: 'section-add', name: 'x' }), { statusCode: 404 });
  assert.equal((await proposals.readChangeOrder(a.scope, co.id)).sections, null, 'nothing was written');
});

test('an older change order (made before 516: no sections, no tax) reads, totals, shares and renders exactly as before', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a); const s = await signedProposal(a, f);
  const p = await proposals.readProposal(a.scope, s.id);
  const lines = [{ description: 'Replace decking sheet', qty: 3, unit: 'each', unit_price_cents: 15000, line_total_cents: 45000 }, { description: 'Credit: ridge vent not needed', qty: 1, unit: 'each', unit_price_cents: -2600, line_total_cents: -2600 }];
  const ins = await q('INSERT INTO field_change_orders (workspace_id, project_id, proposal_id, number, description, `lines`, delta_cents, public_token) VALUES (?,?,?,?,?,?,?,?)', [a.workspaceId, a.projectId, p.id, 1, 'Old style', JSON.stringify(lines), 42400, null]);
  let v = await proposals.readChangeOrder(a.scope, ins.insertId);
  assert.deepEqual([v.grouped, v.sections, v.subtotal_cents, v.tax_rate_bp, v.tax_cents, v.delta_cents, v.new_total_cents], [false, null, 42400, 0, 0, 42400, 948205]);
  assert.deepEqual(v.lines.map(l => [l.description, l.qty, l.unit, l.unit_price_cents, l.line_total_cents]), [['Replace decking sheet', 3, 'each', 15000, 45000], ['Credit: ridge vent not needed', 1, 'each', -2600, -2600]]);
  // the first edit gives its lines ids and, when a section is added, a first section called "Changes"; nothing else moves
  await edit(a, ins.insertId, 'settings', { description: 'Old style, edited' });
  v = await proposals.readChangeOrder(a.scope, ins.insertId);
  assert.equal(v.delta_cents, 42400); assert.deepEqual(v.lines.map(l => l.id), ['l1', 'l2']);
  const sent = await proposals.sendChangeOrder(a.scope, { id: ins.insertId });
  const pub = await visitor().get(sent.public_path); assert.equal(pub.statusCode, 200);
  assert.match(pub.body, /Replace decking sheet/); assert.match(pub.body, /\$9,482\.05/); assert.match(pub.body, /-\$26\.00/);
  assert.doesNotMatch(pub.body, /Subtotal,/); assert.doesNotMatch(pub.body, /Sales tax/);
  const json = (await visitor().get(`${sent.public_path}?format=json`)).json();
  assert.equal(json.sections, undefined, 'an older change order answers without sections'); assert.equal(json.delta_cents, 42400);
  const bytes = fs.readFileSync(path.join(config.fileStorageDir, (await proposals.readChangeOrder(a.scope, ins.insertId)).pdf_path)); assert.equal(bytes.subarray(0, 4).toString(), '%PDF');
});

test('sections on the public page and in the stored PDF; signing records the whole change (tax included) and the contract value follows', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a); const s = await signedProposal(a, f);
  const co = await proposals.createChangeOrder(a.scope, { proposal_id: s.id, description: 'Tear-off findings', sections: ['Added work', 'Removed work'], tax_pct: '6', lines: [typed('Decking sheet', 3, '150.00', { section: 's1', taxable: '1' }), typed('Ridge vent not needed', 1, '-26.00', { section: 's2' })] });
  assert.equal(co.delta_cents, 42400 + 2700);
  const sent = await proposals.sendChangeOrder(a.scope, { id: co.id });
  const html = (await visitor().get(sent.public_path)).body;
  for (const sName of ['Added work', 'Removed work', 'Subtotal, Added work', 'Subtotal, Removed work', 'Sales tax (6.00%)', 'Decking sheet', '-$26.00', '$9,509.05']) assert.ok(html.includes(sName), sName);
  const json = (await visitor().get(`${sent.public_path}?format=json`)).json();
  assert.deepEqual(json.sections.map(x => [x.name, x.subtotal_cents]), [['Added work', 45000], ['Removed work', -2600]]);
  assert.deepEqual([json.subtotal_cents, json.tax_rate_bp, json.tax_cents, json.delta_cents, json.new_total_cents], [42400, 600, 2700, 45100, 950905]);
  const pdf = await proposals.readChangeOrder(a.scope, co.id);
  const bytes = fs.readFileSync(path.join(config.fileStorageDir, pdf.pdf_path)); assert.equal(bytes.subarray(0, 4).toString(), '%PDF');
  assert.equal(pdf.pdf_sha256, sent.pdf_sha256);
  const r = await visitor().post(`${sent.public_path}/sign?format=json`, { ...SIGNER, signature_png: PNG_1PX, hash: sent.pdf_sha256 });
  assert.equal(r.statusCode, 200, r.body); assert.deepEqual(r.json(), { id: co.id, status: 'signed', delta_cents: 45100, new_total_cents: 950905 });
  const log = await q("SELECT said FROM field_log WHERE job_id=? AND kind='change_order' ORDER BY id", [f.job.id]);
  assert.equal(log.at(-1).said, 'Change order #1 signed by Pat Example: +$451.00 (job price unchanged; signed total now $9,509.05)');
  const view = await proposals.readProposal(a.scope, s.id);
  assert.equal(view.contract.after_change_orders_cents, 905805 + 45100, 'the contract value counts the signed change including its tax');
  const job = await one('SELECT price_cents FROM field_jobs WHERE id=?', [f.job.id]); assert.equal(Number(job.price_cents), 905805, 'the job price is never changed by a change order');
});

test('the proposal page shows the builder for a draft change order, with its sections, and none for a shared one', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a); const s = await signedProposal(a, f);
  const co = await proposals.createChangeOrder(a.scope, { proposal_id: s.id, description: 'Scope <b>one</b>', sections: ['Added work'], lines: [typed('Decking', 1, '10', { section: 's1' })] });
  await q('UPDATE field_catalog SET unit_market_cents=1000 WHERE id=?', [f.catalog['Dump fee']]);
  let page = await a.b.get(`/field/proposal?project=${a.projectId}&id=${s.id}&co_pick=${co.id}&pick_q=dump`);
  assert.equal(page.statusCode, 200, page.body);
  assert.match(page.body, /Build a change order/); assert.match(page.body, /name="op" value="section-add"/); assert.match(page.body, /Dump fee/);
  assert.doesNotMatch(page.body, /Scope <b>one<\/b>/); assert.match(page.body, /Scope &lt;b&gt;one&lt;\/b&gt;/);
  const other = await tenant('owner-b@example.com');
  const denied = await other.b.get(`/field/proposal?project=${other.projectId}&id=${s.id}&co_pick=${co.id}`);
  assert.doesNotMatch(denied.body, /Build a change order/, "another workspace's page never shows the builder");
  await proposals.sendChangeOrder(a.scope, { id: co.id });
  page = await a.b.get(`/field/proposal?project=${a.projectId}&id=${s.id}`);
  assert.doesNotMatch(page.body, /Build a change order/, 'a shared change order has no builder');
});

test('standalone page reorders within one section, applies tax overrides, and displays the same order and tax to the customer', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await seedRoofr(a);
  const signed = await signedProposal(a, f);
  const co = await proposals.createChangeOrder(a.scope, { proposal_id: signed.id, description: 'Roof repair',
    sections: ['Material', 'Labor'], tax_pct: '6', lines: [
      typed('First material', 1, '10', { section: 's1', taxable: true }),
      typed('Install', 1, '50', { section: 's2', taxable: true }),
      typed('Second material', 1, '30', { section: 's1', taxable: true }),
    ] });
  const url = '/field/change-order?project=' + a.projectId + '&id=' + co.id;
  const get = () => a.b.get(url);
  const page = await get();
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Move First material down/);
  const editHere = (op, data) => a.act('change-order', { action: 'edit-change-order', id: co.id, op, ...data });
  assert.equal((await editHere('line-move', { line: 'l3', dir: 'up' })).statusCode, 200);
  assert.equal((await editHere('section-tax', { section: 's2', tax_pct: '0' })).statusCode, 200);
  assert.equal((await editHere('section-tax', { section: 's1', tax_pct: '8.25' })).statusCode, 200);
  assert.equal((await editHere('section-tax', { section: 's2', tax_pct: '99' })).statusCode, 400);
  const view = await proposals.readChangeOrder(a.scope, co.id);
  assert.deepEqual(view.groups.map(g => g.lines.map(l => l.description)), [['Second material', 'First material'], ['Install']]);
  assert.equal(view.tax_cents, 330);
  assert.equal(view.delta_cents, 9330);
  await editHere('section-tax', { section: 's1', tax_pct: '' });
  assert.equal((await proposals.readChangeOrder(a.scope, co.id)).tax_cents, 240);
  const sent = await proposals.sendChangeOrder(a.scope, { id: co.id });
  assert.equal((await editHere('line-move', { line: 'l1', dir: 'up' })).statusCode, 409);
  const publicPage = await visitor().get(sent.public_path);
  assert.ok(publicPage.body.indexOf('Second material') < publicPage.body.indexOf('First material'));
  assert.match(publicPage.body, /\+\$2\.40/);
  assert.match((await get()).body, /Second material/);
  const b = await tenant('owner-b@example.com');
  const foreign = await b.b.get('/field/change-order?project=' + b.projectId + '&id=' + co.id);
  assert.equal(foreign.statusCode, 404);
});
