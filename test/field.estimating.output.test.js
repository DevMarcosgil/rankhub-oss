// Part 5 against the test database: a revision under a locked estimate, audit rules, the PDF and spreadsheet downloads, claim totals.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-out-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const post = (t, tool, fields) => t.b.post(`/field/${tool}?project=${t.projectId}`, fields);
async function start(t, jobId) {
  const r = await post(t, 'estimates', { project: t.projectId, action: 'create', job_id: jobId, name: 'Hail claim', kind: 'structure' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  return Number((String(r.headers.location).match(/[?&]id=(\d+)/) || [])[1]);
}

test('a locked estimate copies into a draft revision; merged is the leaf; files download', async () => {
  const t = await H.tenant('est-out@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  let rev = 1;
  let r = await post(t, 'estimate', { project: t.projectId, action: 'item-save', id, revision: rev, i_form: '1', i_description: 'Shingles', i_action: 'replace', i_unit: 'SQ', i_quantity: '10', i_unit_materials: '50.00', i_waste_pct: '8' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 400));
  rev = Number((await q('SELECT revision FROM field_estimates WHERE id=?', [id]))[0].revision);
  r = await post(t, 'estimate', { project: t.projectId, action: 'revision-create', id, revision: rev });
  assert.equal(r.statusCode, 409, r.body.slice(0, 300));
  r = await post(t, 'estimate', { project: t.projectId, action: 'lock', id, revision: rev });
  assert.equal(r.statusCode, 302);
  rev = Number((await q('SELECT revision FROM field_estimates WHERE id=?', [id]))[0].revision);
  const html = await t.html(`/field/estimate?project=${t.projectId}&id=${id}`);
  assert.ok(html.includes('Make a revision'));
  assert.ok(html.includes('Download PDF'));
  assert.ok(html.includes('Download spreadsheet'));
  r = await post(t, 'estimate', { project: t.projectId, action: 'revision-create', id, revision: rev });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const child = Number((String(r.headers.location).match(/[?&]id=(\d+)/) || [])[1]);
  assert.ok(child && child !== id);
  const parent = (await q('SELECT status, revision FROM field_estimates WHERE id=?', [id]))[0];
  assert.equal(parent.status, 'locked');
  const copy = (await q('SELECT parent_estimate_id, root_estimate_id, status, data FROM field_estimate_items i JOIN field_estimates e ON e.id=i.estimate_id WHERE i.estimate_id=?', [child]))[0];
  assert.equal(Number(copy.parent_estimate_id), id);
  assert.equal(Number(copy.root_estimate_id), id);
  assert.equal(copy.status, 'draft');
  const data = typeof copy.data === 'string' ? JSON.parse(copy.data) : copy.data;
  assert.equal(data.description, 'Shingles');
  assert.ok(data.copied_from);
  const page = await t.html(`/field/estimate?project=${t.projectId}&id=${id}&rev=merged`);
  assert.ok(page.includes('Merged'));
  assert.ok(page.includes('Total RCV'));
  assert.ok(!page.includes('rev=combined'));
  const separate = await t.html(`/field/estimate?project=${t.projectId}&id=${id}&rev=combined`);
  assert.ok(separate.includes('Separate'));
  assert.ok(!separate.includes('>Combined</a>'));
  const pdf = await t.b.get(`/field/estimate/${id}.pdf?project=${t.projectId}`);
  assert.equal(pdf.statusCode, 200, pdf.body.slice(0, 200));
  assert.ok(pdf.body.startsWith('%PDF-'));
  assert.equal(pdf.headers['content-type'], 'application/pdf');
  const xlsx = await t.b.get(`/field/estimate/${id}.xlsx?project=${t.projectId}`);
  assert.equal(xlsx.statusCode, 200);
  assert.ok(xlsx.body.startsWith('PK'));
  assert.match(xlsx.headers['content-type'], /spreadsheetml/);
});

test('audit rules flag a typed waste percent and the second step writes only that percent', async () => {
  const t = await H.tenant('est-audit@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  let r = await post(t, 'estimate', { project: t.projectId, action: 'item-save', id, revision: 1, i_form: '1', i_description: 'Shingles', i_unit: 'SQ', i_quantity: '10', i_unit_materials: '50.00', i_waste_pct: '8' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 400));
  let rev = Number((await q('SELECT revision FROM field_estimates WHERE id=?', [id]))[0].revision);
  r = await post(t, 'estimate', { project: t.projectId, action: 'audit-save', id, revision: rev, ar_on: ['room_no_entry', 'room_no_size', 'area_no_items', 'items_without_coverage', 'coverage_over_limit', 'item_no_description', 'item_zero_quantity', 'item_no_price', 'item_fully_depreciated', 'item_unknown_coverage'], ar_waste: '10' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 400));
  const page = await t.html(`/field/estimate?project=${t.projectId}&id=${id}&tab=audit`);
  assert.ok(page.includes('waste is 8'));
  assert.ok(page.includes('10 %'));
  rev = Number((await q('SELECT revision FROM field_estimates WHERE id=?', [id]))[0].revision);
  r = await post(t, 'estimate', { project: t.projectId, action: 'audit-correct', id, revision: rev });
  assert.equal(r.statusCode, 400, r.body.slice(0, 300));
  r = await post(t, 'estimate', { project: t.projectId, action: 'audit-preview', id, revision: rev, tab: 'audit' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 400));
  assert.ok(r.body.includes('Apply these corrections'));
  assert.ok(r.body.includes('8'));
  r = await post(t, 'estimate', { project: t.projectId, action: 'audit-correct', id, revision: rev, apply: '1', tab: 'audit' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 400));
  const item = (await q('SELECT data FROM field_estimate_items WHERE estimate_id=?', [id]))[0];
  const data = typeof item.data === 'string' ? JSON.parse(item.data) : item.data;
  assert.equal(data.waste_pct, 10);
  assert.equal(data.unit_materials_cents, 5000);
});

test('claim totals page sums two estimates and a manual deductible cannot pass ACV', async () => {
  const t = await H.tenant('est-claim@example.com');
  const f = await seedRoofr(t);
  const a = await start(t, f.job.id);
  await post(t, 'estimates', { project: t.projectId, action: 'create', job_id: f.job.id, name: 'Contents', kind: 'contents' });
  const html = await t.html(`/field/claim-totals?project=${t.projectId}&job=${f.job.id}`);
  assert.ok(html.includes('Hail claim'));
  assert.ok(html.includes('Contents'));
  assert.ok(html.includes('Automatically apply'));
  assert.equal(html.includes('$NaN'), false);
  const one = await t.html(`/field/claim-totals?project=${t.projectId}&job=${f.job.id}&picked=1&pick=${a}&deductible_mode=manual&manual_id=${a}&manual_amount=999999`);
  assert.match(one, /name="manual_amount"[^>]*value="0\.00"/);
  assert.equal(one.includes('$999,999.00'), false);
});

test('claim totals with no ids leaves out an older copy', async () => {
  const t = await H.tenant('est-leaves@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  let rev = 1;
  await post(t, 'estimate', { project: t.projectId, action: 'item-save', id, revision: rev, i_form: '1', i_description: 'Shingles', i_unit: 'SQ', i_quantity: '10', i_unit_materials: '50.00' });
  rev = Number((await q('SELECT revision FROM field_estimates WHERE id=?', [id]))[0].revision);
  await post(t, 'estimate', { project: t.projectId, action: 'lock', id, revision: rev });
  rev = Number((await q('SELECT revision FROM field_estimates WHERE id=?', [id]))[0].revision);
  const made = await post(t, 'estimate', { project: t.projectId, action: 'revision-create', id, revision: rev });
  const child = Number((String(made.headers.location).match(/[?&]id=(\d+)/) || [])[1]);
  const html = await t.html(`/field/claim-totals?project=${t.projectId}&job=${f.job.id}`);
  assert.match(html, new RegExp(`name="pick" value="${child}" checked`));
  assert.match(html, new RegExp(`name="pick" value="${id}"(?! checked)`));
  const json = await t.read('claim-totals', `&job=${f.job.id}`);
  assert.equal(json.extra.claim.rows.find((r) => r.id === id).included, false);
  assert.equal(json.extra.claim.rows.find((r) => r.id === child).included, true);
  assert.equal(json.extra.claim.included, 1);
});

test('unlock and delete are refused while a revision is still under the estimate', async () => {
  const t = await H.tenant('est-live@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  let rev = 1;
  await post(t, 'estimate', { project: t.projectId, action: 'item-save', id, revision: rev, i_form: '1', i_description: 'Shingles', i_unit: 'SQ', i_quantity: '1', i_unit_materials: '10.00' });
  rev = Number((await q('SELECT revision FROM field_estimates WHERE id=?', [id]))[0].revision);
  await post(t, 'estimate', { project: t.projectId, action: 'lock', id, revision: rev });
  rev = Number((await q('SELECT revision FROM field_estimates WHERE id=?', [id]))[0].revision);
  const made = await post(t, 'estimate', { project: t.projectId, action: 'revision-create', id, revision: rev });
  const child = Number((String(made.headers.location).match(/[?&]id=(\d+)/) || [])[1]);
  let r = await post(t, 'estimate', { project: t.projectId, action: 'unlock', id, revision: rev });
  assert.equal(r.statusCode, 409, r.body.slice(0, 300));
  assert.match(r.body, /revision of this estimate is still here/);
  assert.equal((await q('SELECT status FROM field_estimates WHERE id=?', [id]))[0].status, 'locked');
  r = await post(t, 'estimate', { project: t.projectId, action: 'delete', id, revision: rev });
  assert.equal(r.statusCode, 409, r.body.slice(0, 300));
  assert.match(r.body, /revision of this estimate is still here/);
  assert.equal((await q('SELECT deleted_at FROM field_estimates WHERE id=?', [id]))[0].deleted_at, null);
  const childRev = Number((await q('SELECT revision FROM field_estimates WHERE id=?', [child]))[0].revision);
  r = await post(t, 'estimate', { project: t.projectId, action: 'delete', id: child, revision: childRev });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  r = await post(t, 'estimate', { project: t.projectId, action: 'unlock', id, revision: rev });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  assert.equal((await q('SELECT status FROM field_estimates WHERE id=?', [id]))[0].status, 'draft');
});

test('a revision copies a plan name and plan id, and does not keep a paid-when-incurred pointer at the parent line', async () => {
  const t = await H.tenant('est-copy@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  let rev = 1;
  await post(t, 'estimate', { project: t.projectId, action: 'item-save', id, revision: rev, i_form: '1', i_description: 'Shingles', i_unit: 'SQ', i_quantity: '1', i_unit_materials: '10.00' });
  rev = Number((await q('SELECT revision FROM field_estimates WHERE id=?', [id]))[0].revision);
  await post(t, 'estimate', { project: t.projectId, action: 'item-save', id, revision: rev, i_form: '1', i_description: 'Felt', i_unit: 'SQ', i_quantity: '1', i_unit_materials: '4.00' });
  const lines = await q('SELECT id, data FROM field_estimate_items WHERE estimate_id=? ORDER BY id', [id]);
  const parentLine = Number(lines[0].id);
  const felt = typeof lines[1].data === 'string' ? JSON.parse(lines[1].data) : lines[1].data;
  felt.pwi_item_id = parentLine;
  felt.pwi_relation = 'overlaps';
  felt.paid_when_incurred = true;
  await q('UPDATE field_estimate_items SET data=? WHERE id=?', [JSON.stringify(felt), lines[1].id]);
  const named = await q("SHOW COLUMNS FROM field_estimate_sketches LIKE 'name'");
  if (!named.length) await q("ALTER TABLE field_estimate_sketches ADD COLUMN name VARCHAR(120) NOT NULL DEFAULT ''");
  const sk = await q('INSERT INTO field_estimate_sketches (workspace_id, project_id, estimate_id, kind, name, data, revision) VALUES (?,?,?,?,?,?,1)', [t.workspaceId, t.projectId, id, 'floor', 'Main floor', JSON.stringify({ markups: [], units: 'ftin' })]);
  const planId = Number(sk.insertId);
  await q('UPDATE field_estimate_sketches SET data=? WHERE id=?', [JSON.stringify({ markups: [], units: 'ftin', plan_id: planId }), planId]);
  rev = Number((await q('SELECT revision FROM field_estimates WHERE id=?', [id]))[0].revision);
  await post(t, 'estimate', { project: t.projectId, action: 'lock', id, revision: rev });
  rev = Number((await q('SELECT revision FROM field_estimates WHERE id=?', [id]))[0].revision);
  const made = await post(t, 'estimate', { project: t.projectId, action: 'revision-create', id, revision: rev });
  assert.equal(made.statusCode, 302, made.body.slice(0, 300));
  const child = Number((String(made.headers.location).match(/[?&]id=(\d+)/) || [])[1]);
  const copyLines = await q('SELECT id, data FROM field_estimate_items WHERE estimate_id=? ORDER BY id', [child]);
  const copyFelt = typeof copyLines[1].data === 'string' ? JSON.parse(copyLines[1].data) : copyLines[1].data;
  assert.equal(copyFelt.pwi_item_id, Number(copyLines[0].id));
  assert.notEqual(copyFelt.pwi_item_id, parentLine);
  assert.equal(copyFelt.pwi_relation, 'overlaps');
  const plans = await q('SELECT id, name, data FROM field_estimate_sketches WHERE estimate_id=?', [child]);
  assert.equal(plans.length, 1);
  assert.equal(plans[0].name, 'Main floor');
  assert.notEqual(Number(plans[0].id), planId);
  const planData = typeof plans[0].data === 'string' ? JSON.parse(plans[0].data) : plans[0].data;
  assert.equal(Number(planData.plan_id), Number(plans[0].id));
});

test('a role without money.view does not see claim money and cannot download the PDF or spreadsheet', async () => {
  const t = await H.tenant('est-hide@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  await q('UPDATE field_estimates SET totals=? WHERE id=?', [JSON.stringify({
    materials_cents: 1000, labor_cents: 0, equipment_cents: 0, market_cents: 0, subtotal_cents: 1000,
    overhead_cents: 100, profit_cents: 100, tax_cents: 50, rcv_cents: 1250, acv_cents: 1250, deductible_cents: 100, net_claim_cents: 1150,
    taxes: [{ name: 'State', amount_cents: 50 }],
    coverages: [{ name: 'Dwelling', coverage_key: 'A', rcv_cents: 1250, acv_cents: 1250, deductible_cents: 100, net_cents: 1150 }],
  }), id]);
  const blind = await H.withRole(t, 'est-hide-role@example.com', ['jobs.view'], 'No Money');
  const html = await blind.html(`/field/claim-totals?project=${t.projectId}&job=${f.job.id}&include_tax_op=1`);
  assert.ok(html.includes('Hail claim'));
  assert.ok(!html.includes('Coverage summary'));
  assert.ok(!html.includes('Deductibles used'));
  assert.ok(!html.includes('Dwelling'));
  assert.ok(!html.includes('State'));
  assert.ok(!/\$\d/.test(html), 'no dollar amount on the page');
  const json = await blind.read('claim-totals', `&job=${f.job.id}&include_tax_op=1`);
  assert.equal(json.extra.claim.total.rcv_cents, null);
  assert.equal(json.extra.claim.coverages[0].deductible_cents, null);
  assert.ok(!json.tables.some((tb) => tb.title === 'Coverage summary' || tb.title === 'Deductibles used'));
  assert.ok(!json.tables.some((tb) => (tb.columns || []).some((c) => String(c.key).startsWith('tax:'))));
  assert.ok(!/\$\d/.test(JSON.stringify(json)), 'no dollar amount in the JSON');
  const page = await blind.html(`/field/estimate?project=${t.projectId}&id=${id}`);
  assert.ok(!page.includes(`${id}.pdf`), 'no estimate PDF link'); // the photo packet (/packet.pdf) carries no money and stays
  assert.ok(!page.includes('.xlsx'));
  const pdf = await blind.b.get(`/field/estimate/${id}.pdf?project=${t.projectId}`);
  assert.equal(pdf.statusCode, 403, pdf.body.slice(0, 200));
  assert.ok(!pdf.body.startsWith('%PDF-'));
  const xlsx = await blind.b.get(`/field/estimate/${id}.xlsx?project=${t.projectId}`);
  assert.equal(xlsx.statusCode, 403, xlsx.body.slice(0, 200));
  assert.ok(!xlsx.body.startsWith('PK'));
  const embedded = await blind.read('estimate', `&id=${id}&pdf=1&xlsx=1`);
  assert.equal(embedded.extra.pdf, undefined);
  assert.equal(embedded.extra.xlsx, undefined);
});

test('a viewer is refused on every new estimate write', async () => {
  const t = await H.tenant('est-viewer@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  const viewer = await H.login(t, 'est-viewer-user@example.com', 'Val Viewer', 'viewer');
  const before = await q('SELECT revision, status, audit_rules FROM field_estimates WHERE id=?', [id]);
  for (const action of ['revision-create', 'audit-save', 'audit-preview', 'audit-correct']) {
    const r = await viewer.b.post(`/field/estimate?project=${t.projectId}`, { project: t.projectId, action, id, revision: 1, apply: '1', ar_waste: '10' });
    assert.equal(r.statusCode, 403, `${action}: ${r.body.slice(0, 200)}`);
    assert.match(r.body, /permission_denied/);
  }
  const after = await q('SELECT revision, status, audit_rules FROM field_estimates WHERE id=?', [id]);
  assert.deepEqual(after, before);
  assert.equal((await q('SELECT COUNT(*) AS n FROM field_estimates WHERE job_id=?', [f.job.id]))[0].n, 1);
});

test('a revision copy keeps the trade link and the labor hours on a line', async () => {
  const t = await H.tenant('est-copy-trade@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  let rev = 1;
  await post(t, 'estimate', { project: t.projectId, action: 'item-save', id, revision: rev, i_form: '1', i_description: 'Shingles', i_unit: 'SQ', i_quantity: '1', i_unit_materials: '10.00' });
  rev = Number((await q('SELECT revision FROM field_estimates WHERE id=?', [id]))[0].revision);
  const tr = await q('INSERT INTO field_trades (workspace_id, project_id, name, hourly_rate_cents) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'Roofer', 4500]);
  const tradeId = Number(tr.insertId);
  const line = (await q('SELECT id, data FROM field_estimate_items WHERE estimate_id=? ORDER BY id', [id]))[0];
  const data = typeof line.data === 'string' ? JSON.parse(line.data) : line.data;
  data.labor_hours_per_unit = 2;
  await q('UPDATE field_estimate_items SET trade_id=?, data=? WHERE id=?', [tradeId, JSON.stringify(data), line.id]);
  await post(t, 'estimate', { project: t.projectId, action: 'lock', id, revision: rev });
  rev = Number((await q('SELECT revision FROM field_estimates WHERE id=?', [id]))[0].revision);
  const made = await post(t, 'estimate', { project: t.projectId, action: 'revision-create', id, revision: rev });
  assert.equal(made.statusCode, 302, made.body.slice(0, 300));
  const child = Number((String(made.headers.location).match(/[?&]id=(\d+)/) || [])[1]);
  const copied = await q('SELECT trade_id, data FROM field_estimate_items WHERE estimate_id=?', [child]);
  assert.equal(copied.length, 1);
  assert.equal(Number(copied[0].trade_id), tradeId);
  const cd = typeof copied[0].data === 'string' ? JSON.parse(copied[0].data) : copied[0].data;
  assert.equal(Number(cd.labor_hours_per_unit), 2);
});
