// test/field.proposal-options.db.test.js — RF-05 + RF-06 (Roofr re-audit 2026-10-30) against the database: added options,
// upgrades, customer multi-select signing (several options plus ticked upgrades on the signed document and the job price),
// and the confirm step before a measure switch or typed measurements replace every mapped quantity.
// Needs TEST_DATABASE_URL (CI has MySQL); the pure rules are in test/field.proposal-options.pure.test.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-prop-options-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr, PNG_1PX, SIGNER } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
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
async function draft(a, f) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  return proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
}

test('RF-05: an added option copies a template option, prices at its own rate and shows on the page; it can be removed; Good / Better / Best cannot', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const r = await a.must('proposal', { action: 'add-option', id: made.id, revision: 1, label: 'Metal accent', copy_of: 'better', profit_type: 'margin', rate_pct: '45' });
  assert.equal(r.options.length, 4);
  const p = await proposals.readProposal(a.scope, made.id);
  const x = p.options[3];
  assert.equal(x.key, 'x1'); assert.equal(x.label, 'Metal accent'); assert.equal(x.extra, true); assert.equal(x.copy_of, 'better'); assert.equal(x.pricing, 'margin'); assert.equal(x.rate_bp, 4500);
  assert.deepEqual(x.lines.map(l => l.catalog_id), p.options.find(o => o.key === 'better').lines.map(l => l.catalog_id), 'the copied lines');
  for (const l of x.lines) assert.equal(l.line_total_cents, Math.round(l.cost_cents * 10000 / 5500), l.name);
  const html = (await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`)).body;
  assert.match(html, /Metal accent/); assert.match(html, /name="oe__x1__label"/); assert.match(html, /name="copy_of"/);
  assert.equal((await a.act('proposal', { action: 'add-option', id: made.id, revision: 2, label: '', copy_of: 'good' })).statusCode, 400);
  assert.equal((await a.act('proposal', { action: 'remove-option', id: made.id, revision: 2, option: 'good' })).statusCode, 400);
  const rm = await a.must('proposal', { action: 'remove-option', id: made.id, revision: 2, option: 'x1' });
  assert.equal(rm.options.length, 3);
  const log = await q("SELECT said FROM field_log WHERE job_id=? AND kind='proposal' ORDER BY id", [f.job.id]);
  assert.ok(log.some(l => /options edited/.test(l.said)), 'the Job Log records the edit');
});

test('RF-05: upgrades with their own price and default on/off; the customer sees them (no cost); multi-select signing records several options plus the ticked upgrades on the signed document and the job price', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  await a.must('proposal', { action: 'add-upgrade', id: made.id, revision: 1, option: 'good', name: 'Ridge vent upgrade', description: 'Cobra vent along every ridge', price: '450', cost: '200', default_on: '1' });
  await a.must('proposal', { action: 'add-upgrade', id: made.id, revision: 2, option: 'good', name: 'Gutter guards', price: '1200.50', default_on: '0' });
  assert.equal((await a.act('proposal', { action: 'add-upgrade', id: made.id, revision: 3, option: 'nope', name: 'x', price: '1' })).statusCode, 400);
  assert.equal((await a.act('proposal', { action: 'add-upgrade', id: made.id, revision: 3, option: 'good', name: 'x', price: '0' })).statusCode, 400);
  await a.must('proposal', { action: 'update-proposal', id: made.id, revision: 3, multi_select: '1' });
  let p = await proposals.readProposal(a.scope, made.id);
  assert.equal(p.multi_select, true);
  const [ridge, guards] = p.options.find(o => o.key === 'good').upgrades;
  assert.equal(ridge.price_cents, 45000); assert.equal(ridge.cost_cents, 20000); assert.equal(ridge.default_on, true); assert.equal(guards.price_cents, 120050); assert.equal(guards.default_on, false);
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: 4 });
  const v = visitor();
  const j = (await v.get(`${sent.public_path}?format=json`)).json();
  assert.equal(j.multi_select, true);
  assert.deepEqual(j.options[0].upgrades.map(u => [u.name, u.price_cents, u.default_on, u.cost_cents]), [['Ridge vent upgrade', 45000, true, undefined], ['Gutter guards', 120050, false, undefined]]);
  const page = (await v.get(sent.public_path)).body;
  assert.match(page, /type="checkbox" name="options" value="good"/, 'checkboxes when the customer may pick several');
  assert.match(page, new RegExp(`name="upgrades" value="good:${ridge.id}"`));
  // single-select rules do not apply: two options are signed, Good with the gutter guards only (the default ridge vent unticked)
  assert.equal((await v.post(`${sent.public_path}/sign?format=json`, { ...SIGNER, options: ['good', 'better'], upgrades: [`good:${guards.id}`], signature_png: PNG_1PX, hash: sent.pdf_sha256 })).statusCode, 200);
  p = await proposals.readProposal(a.scope, made.id);
  const good = p.options.find(o => o.key === 'good'); const better = p.options.find(o => o.key === 'better');
  const expected = good.total_cents + 120050 + better.total_cents;
  assert.equal(p.status, 'signed'); assert.deepEqual(p.chosen_options, ['good', 'better']); assert.equal(p.chosen_option, 'good'); assert.deepEqual(p.chosen_upgrades, { good: [guards.id], better: [] });
  assert.equal(p.contract.original_cents, expected);
  assert.equal(proposals.signedTotal(p), expected);
  const job = await one('SELECT price_cents, status FROM field_jobs WHERE id=?', [f.job.id]);
  assert.equal(Number(job.price_cents), expected); assert.equal(job.status, 'Sold');
  const doc = await one('SELECT total_cents FROM crm_documents WHERE id=?', [p.document_id]);
  assert.equal(Number(doc.total_cents), expected);
  const lines = await q('SELECT description, line_total_cents FROM crm_document_lines WHERE document_id=? ORDER BY position', [p.document_id]);
  assert.equal(lines.length, good.lines.length + 1 + better.lines.length);
  assert.ok(lines.some(l => l.description === 'Upgrade: Gutter guards' && Number(l.line_total_cents) === 120050));
  assert.ok(!lines.some(l => /Ridge vent upgrade/.test(l.description)), 'the unticked default upgrade is not on the signed document');
  const pub = (await v.get(`${sent.public_path}?format=json`)).json();
  assert.deepEqual(pub.chosen_options, ['good', 'better']); assert.equal(pub.contract.original_cents, expected);
  const ed = await a.read('proposal', `&id=${made.id}`);
  assert.equal(ed.extra.chosen.total_cents, expected); assert.equal(ed.extra.chosen.label, 'Good + Better');
});

test('RF-05: without multi-select the customer signs one option (two → 400); the default-on upgrade is included when the page sends no upgrade list', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  await a.must('proposal', { action: 'add-upgrade', id: made.id, revision: 1, option: 'best', name: 'Skylight flashing kit', price: '300', default_on: '1' });
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: 2 });
  const v = visitor(); await v.get(`${sent.public_path}?format=json`);
  const page = (await v.get(sent.public_path)).body;
  assert.match(page, /type="radio" name="option" value="good"/);
  const two = await v.post(`${sent.public_path}/sign?format=json`, { ...SIGNER, options: ['good', 'best'], signature_png: PNG_1PX, hash: sent.pdf_sha256 });
  assert.equal(two.statusCode, 400); assert.match(two.json().error, /one option/);
  assert.equal((await v.post(`${sent.public_path}/sign?format=json`, { ...SIGNER, option: 'best', signature_png: PNG_1PX, hash: sent.pdf_sha256 })).statusCode, 200);
  const p = await proposals.readProposal(a.scope, made.id);
  const best = p.options.find(o => o.key === 'best');
  assert.equal(p.contract.original_cents, best.total_cents + 30000, 'the default-on upgrade counts');
  assert.deepEqual(p.chosen_options, ['best']);
});

test('RF-06: switching the measure or typing measurements needs the confirm; without it nothing changes (409 with the message); with it the quantities are replaced and logged', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const before = await proposals.readProposal(a.scope, made.id);
  const r1 = await a.act('proposal', { action: 'update-proposal', id: made.id, revision: 1, measure_id: '' });
  assert.equal(r1.statusCode, 409); assert.match(r1.json().error, /replaces every mapped quantity/i); assert.match(r1.json().error, /cannot be undone/i);
  const r2 = await a.act('proposal', { action: 'update-proposal', id: made.id, revision: 1, mt_squares: '30', mt_eave_ft: '150' });
  assert.equal(r2.statusCode, 409);
  let p = await proposals.readProposal(a.scope, made.id);
  assert.equal(p.revision, 1); assert.equal(p.measure_id, f.measure_id); assert.equal(p.options[0].total_cents, before.options[0].total_cents, 'nothing replaced');
  assert.equal((await a.act('proposal', { action: 'update-proposal', id: made.id, revision: 1, intro: 'Just the intro' })).statusCode, 200, 'a save that replaces nothing needs no confirm');
  // typed measurements with the confirm: the measure is detached, the typed totals are frozen, every mapped quantity is repriced
  const r3 = await a.must('proposal', { action: 'update-proposal', id: made.id, revision: 2, mt_squares: '30', mt_eave_ft: '150', confirm_replace: '1' });
  assert.equal(r3.measure_id, null);
  p = await proposals.readProposal(a.scope, made.id);
  assert.equal(p.measure_typed, true); assert.equal(p.measure_totals.squares, 30); assert.equal(p.measure_totals.eave_ft, 150);
  const shingles = p.options[0].lines.find(l => l.name === 'Architectural shingles');
  assert.ok(shingles.qty >= 30 && shingles.qty <= 34, `30 squares (+ 10 % waste) → ${shingles.qty}`);
  const log = await q("SELECT said FROM field_log WHERE job_id=? AND kind='proposal' ORDER BY id", [f.job.id]);
  assert.ok(log.some(l => /typed measurements/.test(l.said) && /every mapped quantity repriced/.test(l.said)));
  // switching back to the measure also needs the confirm
  assert.equal((await a.act('proposal', { action: 'update-proposal', id: made.id, revision: 3, measure_id: String(f.measure_id) })).statusCode, 409);
  const r4 = await a.must('proposal', { action: 'update-proposal', id: made.id, revision: 3, measure_id: String(f.measure_id), confirm_replace: '1' });
  assert.equal(r4.measure_id, f.measure_id);
  assert.equal((await a.act('proposal', { action: 'update-proposal', id: made.id, revision: 4, measure_id: String(f.measure_id), mt_squares: '12', confirm_replace: '1' })).statusCode, 400, 'a measure and typed figures together are refused');
  const html = (await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`)).body;
  assert.match(html, /name="confirm_replace"/); assert.match(html, /name="mt_squares"/); assert.match(html, /cannot be undone/);
});
test('JN-069: product specifications are required at signing and the co-signer sees the first signer’s choice', async () => {
  const a = await tenant('spec-owner@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const fields = { action: 'update-proposal', id: made.id, revision: 1, spec_label: ['Shingle color', 'Metal finish'],
    spec_choices: ['Slate\nCopper', 'Matte\nGloss'], cosigner_name: 'Casey Coowner' };
  await a.must('proposal', fields);
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: 2 });
  const v = visitor();
  const customer = (await v.get(sent.public_path)).body;
  assert.match(customer, /Shingle color/);
  assert.match(customer, /data-product-choice/);
  const payload = { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: sent.pdf_sha256 };
  const sign = body => v.post(`${sent.public_path}/sign?format=json`, { ...payload, ...body });
  assert.equal((await sign({})).statusCode, 400);
  assert.equal((await sign({ product_choices: ['Purple', 'Matte'] })).statusCode, 400);
  const first = await sign({ product_choices: ['Slate', 'Gloss'] });
  assert.equal(first.statusCode, 200, first.body);
  const frozen = await proposals.readProposal(a.scope, made.id);
  assert.deepEqual(frozen.chosen_product_specs, ['Slate', 'Gloss']);
  const changes = await sign({ name: 'Casey Coowner', product_choices: ['Copper', 'Matte'] });
  assert.equal(changes.statusCode, 400);
  const second = await sign({ name: 'Casey Coowner' });
  assert.equal(second.statusCode, 200, second.body);
  const receipt = (await v.get(`${sent.public_path}?format=json`)).json();
  assert.deepEqual(receipt.chosen_product_specs, ['Slate', 'Gloss']);
  assert.equal(receipt.contract.original_cents, receipt.options.find(o => o.key === 'good').total_cents);
  assert.doesNotMatch((await v.get(sent.public_path)).body, /<select data-product-choice/);
});
