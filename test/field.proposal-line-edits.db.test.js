// test/field.proposal-line-edits.db.test.js — Roofr lane L2 (2026-11-01) against the database: per-line edits saved through the
// editor's own form fields, the adjusted subtotal and the typed tax, the show toggles, duplicate option, a sent proposal staying
// frozen, a proposal with no edits pricing as before, the customer's note, and the workspace default for a new option.
// Needs TEST_DATABASE_URL (CI has MySQL); the pure numbers are in test/field.proposal-line-edits.pure.test.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-prop-l2-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr, PNG_1PX, SIGNER } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
const si = await import('../src/field/settings-i.js');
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
  const url = (tool) => `/field/${tool}?format=json&project=${projectId}`;
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, act, must };
}
async function draft(a, f) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  return proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
}
const opt = (p, key = 'good') => p.options.find(o => o.key === key);

test('a proposal with no edits prices exactly as before; the editor form with nothing typed changes nothing', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const before = await proposals.readProposal(a.scope, made.id);
  await a.must('proposal', { action: 'update-proposal', id: made.id, revision: made.revision ?? 1, intro: before.intro });
  const after = await proposals.readProposal(a.scope, made.id);
  for (const k of ['good', 'better', 'best']) { assert.equal(opt(after, k).subtotal_cents, opt(before, k).subtotal_cents, k); assert.equal(opt(after, k).cost_cents, opt(before, k).cost_cents, k); }
  assert.equal(opt(after).adjustment_cents, 0);
  assert.equal(after.show_line_subtotals, true); assert.equal(after.show_section_subtotals, true); assert.equal(after.expires, true); assert.equal(after.expires_days, 30);
});

test('RC-F + RX-w8-20 + RX-w8-22: line fields typed in the editor reprice the option; the adjusted subtotal and a typed tax are saved; blank puts it back', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const p0 = await proposals.readProposal(a.scope, made.id);
  const first = opt(p0).lines.find(l => l.catalog_id != null && l.cost_cents != null && l.qty > 0);
  const cid = first.catalog_id;
  await a.must('proposal', { action: 'update-proposal', id: made.id, revision: p0.revision, [`oe__good__line__${cid}__unit_cost`]: '99.00', [`oe__good__line__${cid}__qty`]: '2', [`oe__good__line__${cid}__tax_pct`]: '0' });
  const p1 = await proposals.readProposal(a.scope, made.id);
  const l1 = opt(p1).lines.find(l => l.catalog_id === cid);
  assert.equal(l1.unit_cost_cents, 9900); assert.equal(l1.qty, 2); assert.equal(l1.cost_cents, 20988, '2 x $99 plus the catalog 6% purchase tax; the line tax is sales tax to the customer, not COGS'); assert.equal(l1.tax_bp, 0);
  assert.notEqual(opt(p1).cost_cents, opt(p0).cost_cents);
  // adjusted subtotal: COGS stays, gross profit follows the typed price
  await a.must('proposal', { action: 'update-proposal', id: made.id, revision: p1.revision, oe__good__subtotal_override: '9,999.00', oe__good__tax_override: '12.34' });
  const p2 = await proposals.readProposal(a.scope, made.id);
  assert.equal(opt(p2).subtotal_cents, 999900); assert.equal(opt(p2).gross_profit_cents, 999900 - opt(p2).cost_cents); assert.equal(opt(p2).tax_cents, 1234); assert.equal(opt(p2).tax_overridden, true);
  assert.equal(opt(p2).total_cents, 999900 + 1234);
  // blank clears the line values and the overrides
  await a.must('proposal', { action: 'update-proposal', id: made.id, revision: p2.revision, [`oe__good__line__${cid}__unit_cost`]: '', [`oe__good__line__${cid}__qty`]: '', [`oe__good__line__${cid}__tax_pct`]: '', oe__good__subtotal_override: '', oe__good__tax_override: '' });
  const p3 = await proposals.readProposal(a.scope, made.id);
  assert.equal(opt(p3).subtotal_cents, opt(p0).subtotal_cents); assert.equal(opt(p3).cost_cents, opt(p0).cost_cents); assert.equal(opt(p3).adjustment_cents, 0);
  const html = (await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`)).body;
  assert.match(html, new RegExp(`name="oe__good__line__${cid}__coverage"`)); assert.match(html, /name="oe__good__subtotal_override"/);
});

test('a material line rounds its measured or typed quantity, reprices and freezes on send', async () => {
  const a = await tenant('rounding@example.com');
  const f = await seedRoofr(a);
  const made = await draft(a, f);
  const read = () => proposals.readProposal(a.scope, made.id);
  const cid = f.catalog['Architectural shingles'];
  const field = name => `oe__good__line__${cid}__${name}`;
  const shingle = p => opt(p).lines.find(l => l.catalog_id === cid);
  let p = await read();
  const original = opt(p, 'better');
  const edit = async fields => {
    await a.must('proposal', { action: 'update-proposal', id: made.id, revision: p.revision, ...fields });
    p = await read();
    return shingle(p);
  };
  assert.equal(shingle(p).qty, 28);
  assert.equal(shingle(p).rounding_mode, undefined);
  let l = await edit({ [field('rounding_mode')]: 'exact' });
  assert.equal(l.qty, 27.06);  // 24.6 squares with 10% waste
  assert.ok(Math.abs(l.source_qty - 27.06) < 1e-8);
  assert.equal(l.cost_cents, Math.round(27.06 * 9000 * 1.06));
  assert.equal(opt(p).lines.reduce((sum, row) => sum + row.line_total_cents, 0), opt(p).subtotal_cents);
  assert.equal(opt(p, 'better').subtotal_cents, original.subtotal_cents);
  const html = (await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`)).body;
  assert.match(html, new RegExp(`name="${field('rounding_mode')}"[^>]*>[\\s\\S]*?<option value="exact" selected`));
  assert.ok(!html.includes(`name="oe__good__line__${f.catalog['Install labor']}__rounding_mode"`));
  const invalid = await a.act('proposal', { action: 'update-proposal', id: made.id, revision: p.revision, [field('rounding_mode')]: 'unknown' });
  assert.equal(invalid.statusCode, 400);
  assert.equal((await read()).revision, p.revision);

  l = await edit({ [field('qty')]: '2.4', [field('unit_cost')]: '99.00', [field('rounding_mode')]: 'round_up_whole' });
  assert.equal(l.source_qty, 2.4);
  assert.equal(l.qty, 3);
  assert.equal(l.cost_cents, 31482);
  l = await edit({ [field('rounding_mode')]: '' });
  assert.equal(l.qty, 2.4, 'clearing the line mode restores the proposal’s normal typed quantity behavior');
  assert.equal(l.unit_cost_cents, 9900);
  assert.equal(l.rounding_mode, undefined);
  l = await edit({ [field('rounding_mode')]: 'round_nearest_whole', oe__good__subtotal_override: '7500.00' });
  assert.equal(l.qty, 2);
  assert.equal(l.cost_cents, 20988);
  assert.equal(opt(p).subtotal_cents, 750000, 'manual selling price still takes precedence');
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: p.revision });
  const publicView = (await createBrowser(app).get(`${sent.public_path}?format=json`)).json();
  assert.equal(opt(publicView).lines.find(row => row.name === 'Architectural shingles').qty, 2);
  assert.equal(opt(publicView).subtotal_cents, 750000);
  const frozen = await a.act('proposal', { action: 'update-proposal', id: made.id, revision: p.revision + 1, [field('rounding_mode')]: 'exact' });
  assert.equal(frozen.statusCode, 409);
  assert.equal(shingle(await read()).qty, 2);
});

test('RX-w8-23 / RX-w8-25: the show toggles and the expiry settings save, survive other edits, and reach the customer page and PDF; sending honors them', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const p0 = await proposals.readProposal(a.scope, made.id);
  await a.must('proposal', { action: 'update-proposal', id: made.id, revision: p0.revision, setting__show_line_subtotals: '0', setting__show_section_subtotals: '0', show_qty: '0', show_unit_price: '1', setting__expires_days: '14' });
  let p = await proposals.readProposal(a.scope, made.id);
  assert.equal(p.show_line_subtotals, false); assert.equal(p.show_section_subtotals, false); assert.equal(p.show_qty, false); assert.equal(p.show_unit_price, true); assert.equal(p.expires_days, 14);
  const dup = await a.must('proposal', { action: 'duplicate-option', id: made.id, revision: p.revision, option: 'better', label: 'Better, second try' });
  assert.equal(dup.options.length, 4);
  p = await proposals.readProposal(a.scope, made.id);
  assert.equal(p.show_line_subtotals, false, 'settings survive a duplicate');
  assert.equal(opt(p, 'x1').label, 'Better, second try'); assert.equal(opt(p, 'x1').subtotal_cents, opt(p, 'better').subtotal_cents);
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: p.revision });
  const days = Math.round((new Date(sent.expires_at ?? (await one('SELECT expires_at FROM field_proposals WHERE id=?', [made.id])).expires_at).getTime() - Date.now()) / 86400000);
  assert.ok(days >= 13 && days <= 15, `14 days, got ${days}`);
  const v = createBrowser(app);
  const j = (await v.get(`${sent.public_path}?format=json`)).json();
  assert.equal(j.show_line_subtotals, false); assert.ok(j.options[0].lines.every(l => l.line_total_cents == null), 'line totals withheld over JSON too');
  assert.equal((await v.get(`${sent.public_path}/proposal.pdf`)).statusCode, 200);
  // frozen once sent
  const r = await a.act('proposal', { action: 'update-proposal', id: made.id, revision: p.revision + 1, [`oe__good__subtotal_override`]: '1.00' });
  assert.equal(r.statusCode, 409);
  const r2 = await a.act('proposal', { action: 'duplicate-option', id: made.id, revision: p.revision + 1, option: 'good' });
  assert.equal(r2.statusCode, 409);
});

test('RX-w8-25: expiry off sets no expiry date when it is sent', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const p0 = await proposals.readProposal(a.scope, made.id);
  await a.must('proposal', { action: 'update-proposal', id: made.id, revision: p0.revision, setting__expires: '0' });
  const p = await proposals.readProposal(a.scope, made.id);
  assert.equal(p.expires, false);
  await proposals.sendProposal(a.scope, { id: made.id, revision: p.revision });
  assert.equal((await one('SELECT expires_at FROM field_proposals WHERE id=?', [made.id])).expires_at, null);
});

test('RX-w8-37: the customer picks an option and an upgrade, adds a note, signs; the note is on the proposal for the estimator', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const p0 = await proposals.readProposal(a.scope, made.id);
  await a.must('proposal', { action: 'add-upgrade', id: made.id, revision: p0.revision, option: 'good', name: 'Ridge vent', price: '450.00', default_on: '0' });
  let p = await proposals.readProposal(a.scope, made.id);
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: p.revision });
  const v = createBrowser(app);
  const page = (await v.get(sent.public_path)).body;
  assert.match(page, /id="selection"/); assert.match(page, /id="note"/); assert.match(page, /data-price="45000"/);
  const up = (await proposals.readProposal(a.scope, made.id)).options[0].upgrades[0].id;
  const r = await v.post(`${sent.public_path}/sign?format=json`, { ...SIGNER, option: 'good', upgrades: [`good:${up}`], note: 'Please start after the 15th. Dog in the yard.', signature_png: PNG_1PX, hash: sent.pdf_sha256 });
  assert.equal(r.statusCode, 200, r.body);
  p = await proposals.readProposal(a.scope, made.id);
  assert.equal(p.status, 'signed'); assert.equal(p.customer_note, 'Please start after the 15th. Dog in the yard.');
  assert.deepEqual(p.chosen_upgrades, { good: [up] });
  const html = (await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`)).body;
  assert.match(html, /Please start after the 15th/);
  assert.doesNotMatch(JSON.stringify((await v.get(`${sent.public_path}?format=json`)).json()), /Dog in the yard/, 'the note is not echoed to the public JSON');
});

test('RX-w6-10: the workspace default (markup, 35%, minimum 20%) fills a new option left blank, and a blank-rate Add option uses it', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  await si.savePreferences(a.scope, { proposal_profit_type: 'markup', proposal_default_pct: '35', proposal_min_pct: '20' });
  const prof = await one('SELECT proposal_profit_type, proposal_default_rate_bp, proposal_min_rate_bp FROM workspace_profile WHERE workspace_id=?', [a.workspaceId]);
  assert.deepEqual([prof.proposal_profit_type, Number(prof.proposal_default_rate_bp), Number(prof.proposal_min_rate_bp)], ['markup', 3500, 2000]);
  const made = await draft(a, f);
  const p0 = await proposals.readProposal(a.scope, made.id);
  await a.must('proposal', { action: 'add-option', id: made.id, revision: p0.revision, label: 'Metal accent', copy_of: 'better', profit_type: 'markup', rate_pct: '' });
  const p = await proposals.readProposal(a.scope, made.id);
  const x = opt(p, 'x1');
  assert.equal(x.pricing, 'markup'); assert.equal(x.rate_bp, 3500); assert.equal(x.min_rate_bp, 2000);
  const html = (await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`)).body;
  assert.match(html, /35\.00 \(workspace default\)/);
});

test('RX-w8-37: a typed option minimum names that minimum on the proposal page, not the template one', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const p0 = await proposals.readProposal(a.scope, made.id);
  await a.must('proposal', { action: 'update-proposal', id: made.id, revision: p0.revision, oe__good__min_rate_pct: '99' });
  const html = (await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`)).body;
  assert.match(html, /Below its minimum (margin|markup) \(99\.00%\)/);
  assert.doesNotMatch(html, /is under 0\.00%/);
});

test('2026-11-13 trip fee credit and priority scheduling: saved from the editor form, on the customer page and PDF, totals and the signed option unchanged, carried by a copy, blank turns them off', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const p0 = await proposals.readProposal(a.scope, made.id);
  await a.must('proposal', { action: 'update-proposal', id: made.id, revision: p0.revision, setting__trip_credit: '125', setting__priority_pct: '15' });
  const p = await proposals.readProposal(a.scope, made.id);
  assert.equal(p.trip_credit_cents, 12500); assert.equal(p.priority_pct, 15);
  for (const o of p0.options) assert.equal(opt(p, o.key).total_cents, o.total_cents, `${o.key} total unchanged`);
  const ready = p.options.filter(o => o.ready);
  assert.ok(ready.length >= 1, 'the seed prices at least one option');
  assert.equal(p.offer_notes[0], 'Trip fee: $125.00 for the visit and inspection, credited in full toward the option you approve.');
  const usd = c => '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  for (const o of ready) assert.ok(p.offer_notes[1].includes(`${o.label} ${usd(Math.round(o.total_cents * 1.15))}`), `${o.label} priority price`);
  const { copyProposal } = await import('../src/field/proposal-lists.js');
  const copy = await copyProposal(a.scope, { id: made.id });
  const c = await proposals.readProposal(a.scope, copy.id);
  assert.equal(c.trip_credit_cents, 12500, 'a copy carries the settings'); assert.equal(c.priority_pct, 15);
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: p.revision });
  const v = createBrowser(app);
  const html = (await v.get(sent.public_path)).body;
  assert.ok(html.includes('Trip fee: $125.00 for the visit and inspection, credited in full toward the option you approve.'), 'trip line on the customer page');
  assert.ok(html.includes('Priority scheduling: add 15% to any option ('), 'priority line on the customer page');
  assert.equal((await v.get(`${sent.public_path}/proposal.pdf`)).statusCode, 200);
  const pick = ready[0];
  const r = await v.post(`${sent.public_path}/sign?format=json`, { ...SIGNER, option: pick.key, signature_png: PNG_1PX, hash: sent.pdf_sha256 });
  assert.equal(r.statusCode, 200, r.body);
  const done = await proposals.readProposal(a.scope, made.id);
  assert.equal(done.status, 'signed'); assert.equal(opt(done, pick.key).total_cents, pick.total_cents, 'the signed option keeps its own total');
  await a.must('proposal', { action: 'update-proposal', id: copy.id, revision: c.revision, setting__trip_credit: '', setting__priority_pct: '' });
  const off = await proposals.readProposal(a.scope, copy.id);
  assert.equal(off.trip_credit_cents, null); assert.equal(off.priority_pct, null); assert.deepEqual(off.offer_notes, []);
  const bad = await a.act('proposal', { action: 'update-proposal', id: copy.id, revision: off.revision, setting__priority_pct: '0' });
  assert.equal(bad.statusCode, 400);
});
