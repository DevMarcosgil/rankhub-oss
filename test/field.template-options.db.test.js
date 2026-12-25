// test/field.template-options.db.test.js — Roofr L2 RX-w3-29 / RX-w3-30 / RX-w3-32 / RX-w3-33 against the database: added options,
// upgrades, per-option Default / Minimum switches and estimate settings in the proposal TEMPLATE editor, and what a proposal made from
// the template inherits. Needs TEST_DATABASE_URL (the pure and render parts are in test/field.template-options.*.test.js).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-tpl-options-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const tpl = await import('../src/field/templates.js');
const tplOptions = await import('../src/field/template-options.js');
const proposals = await import('../src/field/proposals.js');
const team = await import('../src/field/team.js');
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
  const act = (tool, payload, project = projectId, who = b) => who.post(`/field/${tool}?format=json&project=${project}`, payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const save = (id, payload, project = projectId, who = b) => who.post(`/field/templates/${id}/autosave?project=${project}`, payload);
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, url, act, must, save };
}
const read = (a, id) => tpl.readProposalTemplate(a.scope, id);
const stored = async (id) => (await one('SELECT option_defaults, revision FROM field_templates WHERE id=?', [id]));
const defs = async (id) => tpl.defaultsOf((await stored(id)).option_defaults);
const rev = async (a, id) => (await read(a, id)).revision;
const addOpt = (a, id, revision, o = {}) => a.act('templates', { action: 'option-add', template_id: id, revision, label: 'Metal accent', copy_of: 'better', profit_type: 'margin', rate_pct: '45', ...o });
const upg = (a, id, revision, o = {}) => a.act('templates', { action: 'upgrade-add', template_id: id, revision, option: 'good', name: 'Ridge vent upgrade', price: '450', cost: '200', default_on: '1', ...o });
async function setup(email) {
  const a = await tenant(email);
  const f = await seedRoofr(a);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]); // Best becomes priceable
  return { a, f, id: f.template_id };
}
const newProposal = (a, f) => proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
const row = (id) => one('SELECT option_edits, options, multi_select, round_qty, revision FROM field_proposals WHERE id=?', [id]);
const editsOf = async (id) => proposals.editsOf((await row(id)).option_edits);

test('RX-w3-32: Default and Minimum switches and the minimum rate save through the option form and the autosave, keep when not sent, and clear back to NULL', async () => {
  const { a, id } = await setup('to1@example.com');
  assert.equal((await stored(id)).option_defaults, null, 'a template made before migration 512 reads as nothing set');
  const base = { section: 'option', option: 'better', label: 'Better', pricing: 'markup', rate_pct: '30', description: 'Better description' };
  const r1 = await a.save(id, { ...base, revision: await rev(a, id), min_rate_pct: '25', min_on: ['0'], default_on: ['0', '1'] }); // an unticked box posts 0, a ticked one 0 then 1
  assert.equal(r1.statusCode, 200, r1.body);
  let b = (await read(a, id)).options.better;
  assert.deepEqual([b.min_rate_bp, b.min_on, b.default_on, b.rate_bp], [2500, false, true, 3000]);
  assert.deepEqual((await defs(id)).options, { better: { min_rate_bp: 2500, min_on: false } }, 'only the off state and the typed minimum are stored');
  const r2 = await a.save(id, { ...base, revision: r1.json().revision }); // a save that sends none of the new fields leaves them
  assert.equal(r2.statusCode, 200, r2.body);
  assert.deepEqual((await defs(id)).options, { better: { min_rate_bp: 2500, min_on: false } });
  const r3 = await a.save(id, { ...base, revision: r2.json().revision, min_rate_pct: '', min_on: ['0', '1'], default_on: ['0'] });
  assert.equal(r3.statusCode, 200, r3.body);
  b = (await read(a, id)).options.better;
  assert.deepEqual([b.min_rate_bp, b.min_on, b.default_on], [null, true, false]);
  const r4 = await a.save(id, { ...base, revision: r3.json().revision, default_on: ['0', '1'] });
  assert.equal(r4.statusCode, 200, r4.body);
  assert.equal((await stored(id)).option_defaults, null, 'every switch back on and no minimum: nothing is stored');
  const big = await a.save(id, { ...base, revision: r4.json().revision, min_rate_pct: '99' }); // better is a markup option: 99 % markup is allowed
  assert.equal(big.statusCode, 200, big.body);
  const neg = await a.save(id, { ...base, revision: big.json().revision, min_rate_pct: '-5' });
  assert.equal(neg.statusCode, 400, neg.body); assert.match(neg.json().error, /Minimum/);
  assert.equal((await read(a, id)).options.better.min_rate_bp, 9900, 'a refused value changes nothing');
  const margin = await a.save(id, { ...base, pricing: 'margin', rate_pct: '30', revision: await rev(a, id), min_rate_pct: '99' });
  assert.equal(margin.statusCode, 400, 'a margin minimum is at most 95 %');
  assert.equal((await read(a, id)).options.better.pricing, 'markup', 'the refused save changed nothing');
});

test('RX-w3-32: a proposal made from the template starts with its minimum settings; proposals made before are not touched', async () => {
  const { a, f, id } = await setup('to2@example.com');
  const earlier = await newProposal(a, f);
  assert.equal((await row(earlier.id)).option_edits, null, 'a template with nothing set leaves option_edits empty, as before');
  const snapshot = await row(earlier.id);
  const g = await a.save(id, { section: 'option', revision: await rev(a, id), option: 'good', label: 'Good', pricing: 'markup', rate_pct: '25', min_rate_pct: '40', description: 'good option description' });
  assert.equal(g.statusCode, 200, g.body);
  const bt = await a.save(id, { section: 'option', revision: g.json().revision, option: 'better', label: 'Better', pricing: 'markup', rate_pct: '30', min_on: ['0'], description: 'better option description' });
  assert.equal(bt.statusCode, 200, bt.body);
  const made = await newProposal(a, f);
  const e = await editsOf(made.id);
  assert.equal(e.options.good.min_rate_bp, 4000); assert.equal(e.options.better.min_on, false); assert.equal(e.options.best, undefined);
  const view = await proposals.readProposal(a.scope, made.id);
  const good = view.options.find(o => o.key === 'good'); const better = view.options.find(o => o.key === 'better');
  assert.equal(good.min_rate_bp, 4000); assert.equal(good.below_min_margin, true, 'Good is a 25 % markup, under its own 40 % minimum');
  assert.equal(better.min_on, false); assert.equal(better.below_min_margin, false);
  assert.equal(good.subtotal_cents, (await proposals.readProposal(a.scope, earlier.id)).options.find(o => o.key === 'good').subtotal_cents, 'the minimum changes no price');
  assert.deepEqual(await row(earlier.id), snapshot, 'the proposal made before the change is byte for byte what it was');
  // a duplicated template keeps the settings
  const dup = await tpl.duplicateProposalTemplate(a.scope, { template_id: id });
  const copy = await read(a, dup.id);
  assert.equal(copy.options.good.min_rate_bp, 4000); assert.equal(copy.options.better.min_on, false, 'a duplicated template keeps the settings');
});

test('RX-w3-32: Default % off carries into the proposal as the proposal editor\'s own state (priced per line, no default rate)', async () => {
  const { a, f, id } = await setup('to3@example.com');
  const r = await a.save(id, { section: 'option', revision: await rev(a, id), option: 'good', label: 'Good', pricing: 'markup', rate_pct: '25', default_on: ['0'], description: '' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await read(a, id)).options.good.default_on, false);
  const preview = tpl.priceOption(await read(a, id), 'good', { squares: 24.6, eave_ft: 120, ridge_ft: 40 }, await tpl.itemsByIdFor(a.scope, await read(a, id)));
  assert.equal(preview.ready, false); assert.equal(preview.missing_rate, true, 'the template preview has no default rate either');
  const made = await newProposal(a, f);
  const e = await editsOf(made.id);
  assert.deepEqual(e.options.good, { default_on: false, mode: 'line', profit_type: 'markup' });
  const good = (await proposals.readProposal(a.scope, made.id)).options.find(o => o.key === 'good');
  assert.equal(good.default_on, false); assert.equal(good.ready, false);
  assert.ok(good.incomplete.some(s => /no rate of its own/.test(s)));
});

test('RX-w3-29: add, rename, duplicate and remove an option from the template editor; the cap is 12; a proposal made from it matches an option added on the proposal', async () => {
  const { a, f, id } = await setup('to4@example.com');
  const plain = await newProposal(a, f); // made before the option exists
  const add = await addOpt(a, id, await rev(a, id), { min_rate_pct: '40', description: 'Standing seam accent' });
  assert.equal(add.statusCode, 200, add.body);
  let t = await read(a, id);
  assert.deepEqual(t.extras.map(e => [e.key, e.label, e.copy_of, e.pricing, e.rate_bp, e.min_rate_bp, e.description]), [['x1', 'Metal accent', 'better', 'margin', 4500, 4000, 'Standing seam accent']]);
  // rename and re-rate through the same autosaved option form
  const ren = await a.save(id, { section: 'option', revision: t.revision, option: 'x1', label: 'Metal accent v2', pricing: 'margin', rate_pct: '45', min_rate_pct: '40', description: 'Standing seam accent', default_on: ['0', '1'], min_on: ['0', '1'] });
  assert.equal(ren.statusCode, 200, ren.body);
  t = await read(a, id);
  assert.equal(t.extras[0].label, 'Metal accent v2'); assert.equal(t.extras[0].copy_of, 'better', 'the copied lines never change');
  assert.equal((await a.save(id, { section: 'option', revision: t.revision, option: 'x9', label: 'Ghost', pricing: 'margin' })).statusCode, 404, 'an option that does not exist is not created by a save');
  // a proposal made now carries it; so does the same option added by hand on the earlier proposal: same lines, same prices
  const made = await newProposal(a, f);
  const byHand = await proposals.addOption(a.scope, { id: plain.id, revision: 1, label: 'Metal accent v2', copy_of: 'better', profit_type: 'margin', rate_pct: '45', min_rate_pct: '40', description: 'Standing seam accent' });
  assert.ok(byHand);
  const fromTpl = (await proposals.readProposal(a.scope, made.id)).options.find(o => o.key === 'x1');
  const manual = (await proposals.readProposal(a.scope, plain.id)).options.find(o => o.key === 'x1');
  assert.ok(fromTpl && manual);
  assert.deepEqual([fromTpl.label, fromTpl.extra, fromTpl.copy_of, fromTpl.rate_bp, fromTpl.min_rate_bp, fromTpl.cost_cents, fromTpl.subtotal_cents, fromTpl.lines.map(l => l.line_total_cents)],
    [manual.label, manual.extra, manual.copy_of, manual.rate_bp, manual.min_rate_bp, manual.cost_cents, manual.subtotal_cents, manual.lines.map(l => l.line_total_cents)]);
  // duplicate (an added option too) and remove
  const dup = await a.act('templates', { action: 'option-duplicate', template_id: id, revision: t.revision, option: 'x1', label: 'Metal accent, copy' });
  assert.equal(dup.statusCode, 200, dup.body);
  const dupBase = await a.act('templates', { action: 'option-duplicate', template_id: id, revision: await rev(a, id), option: 'good', label: 'Good, copy' });
  assert.equal(dupBase.statusCode, 200, dupBase.body);
  t = await read(a, id);
  assert.deepEqual(t.extras.map(e => [e.key, e.label, e.copy_of]), [['x1', 'Metal accent v2', 'better'], ['x2', 'Metal accent, copy', 'better'], ['x3', 'Good, copy', 'good']]);
  assert.equal((await a.act('templates', { action: 'option-remove', template_id: id, revision: t.revision, option: 'good' })).statusCode, 400, 'Good, Better and Best stay');
  const gone = await a.act('templates', { action: 'option-remove', template_id: id, revision: t.revision, option: 'x2' });
  assert.equal(gone.statusCode, 200, gone.body);
  assert.deepEqual((await read(a, id)).extras.map(e => e.key), ['x1', 'x3']);
  // the cap: Good, Better and Best + 9 added = 12
  for (let i = 0; i < 7; i++) { const r = await addOpt(a, id, await rev(a, id), { label: `More ${i}` }); assert.equal(r.statusCode, 200, r.body); }
  assert.equal((await read(a, id)).extras.length, 9);
  const over = await addOpt(a, id, await rev(a, id), { label: 'One too many' });
  assert.equal(over.statusCode, 400, over.body); assert.match(over.json().error || over.body, /at most 12/);
  assert.equal((await a.act('templates', { action: 'option-duplicate', template_id: id, revision: await rev(a, id), option: 'good' })).statusCode, 400);
  assert.equal((await read(a, id)).extras.length, 9);
});

test('RX-w3-29: a new option needs a label and a template option with items to copy; a template with no items refuses', async () => {
  const { a, id } = await setup('to5@example.com');
  assert.equal((await addOpt(a, id, await rev(a, id), { label: '' })).statusCode, 400);
  assert.equal((await addOpt(a, id, await rev(a, id), { copy_of: 'nope' })).statusCode, 400);
  assert.equal((await addOpt(a, id, await rev(a, id), { rate_pct: '120' })).statusCode, 400, 'a margin of 120 % is refused');
  assert.equal((await read(a, id)).extras.length, 0);
  const blank = await tpl.upsertProposalTemplate(a.scope, { name: 'Empty', roof_kind: 'flat' });
  const r = await addOpt(a, blank.id, blank.revision);
  assert.equal(r.statusCode, 400, r.body); assert.match(r.json().error || r.body, /Add items/);
  assert.equal((await stored(blank.id)).option_defaults, null);
});

test('RX-w3-30: upgrades per option on the template, validated like the proposal\'s, carried into a proposal made from it', async () => {
  const { a, f, id } = await setup('to6@example.com');
  const r1 = await upg(a, id, await rev(a, id));
  assert.equal(r1.statusCode, 200, r1.body);
  const r2 = await upg(a, id, await rev(a, id), { name: 'Gutter guards', price: '1200.50', cost: '', default_on: '0' });
  assert.equal(r2.statusCode, 200, r2.body);
  const x = await addOpt(a, id, await rev(a, id));
  assert.equal(x.statusCode, 200, x.body);
  const r3 = await upg(a, id, await rev(a, id), { option: 'x1', name: 'Snow guards', price: '300' });
  assert.equal(r3.statusCode, 200, r3.body);
  const t = await read(a, id);
  assert.deepEqual(t.options.good.upgrades.map(u => [u.name, u.price_cents, u.cost_cents, u.default_on]), [['Ridge vent upgrade', 45000, 20000, true], ['Gutter guards', 120050, null, false]]);
  assert.deepEqual(t.extras[0].upgrades.map(u => [u.name, u.price_cents]), [['Snow guards', 30000]]);
  for (const bad of [{ name: '' }, { price: '0' }, { price: '-1' }, { option: 'nope' }, { option: 'x7' }]) assert.equal((await upg(a, id, await rev(a, id), bad)).statusCode, 400, JSON.stringify(bad));
  // a proposal made from the template carries the same upgrades, with the same ids and defaults, and the customer's total adds the ticked ones
  const made = await newProposal(a, f);
  const view = await proposals.readProposal(a.scope, made.id);
  const good = view.options.find(o => o.key === 'good');
  assert.deepEqual(good.upgrades.map(u => [u.id, u.name, u.price_cents, u.default_on]), t.options.good.upgrades.map(u => [u.id, u.name, u.price_cents, u.default_on]));
  assert.deepEqual(view.options.find(o => o.key === 'x1').upgrades.map(u => u.name), ['Snow guards']);
  const totals = proposals.upgradeTotals(good, null);
  assert.equal(totals.upgrades_cents, 45000, 'only the default-on upgrade is ticked until the customer changes it');
  // removing one: the template loses it, the proposal already made keeps it
  const rm = await a.act('templates', { action: 'upgrade-remove', template_id: id, revision: await rev(a, id), option: 'good', upgrade_id: t.options.good.upgrades[0].id });
  assert.equal(rm.statusCode, 200, rm.body);
  assert.deepEqual((await read(a, id)).options.good.upgrades.map(u => u.name), ['Gutter guards']);
  assert.equal((await proposals.readProposal(a.scope, made.id)).options.find(o => o.key === 'good').upgrades.length, 2);
  // 20 per option
  for (let i = 0; i < 19; i++) { const r = await upg(a, id, await rev(a, id), { name: `U${i}`, price: '1' }); assert.equal(r.statusCode, 200, r.body); }
  const over = await upg(a, id, await rev(a, id), { name: 'one more', price: '1' });
  assert.equal(over.statusCode, 400, over.body); assert.match(over.json().error || over.body, /at most 20/);
});

test('RX-w3-33: the estimate settings save with the details form and autosave, and a new proposal starts with them', async () => {
  const { a, f, id } = await setup('to7@example.com');
  const none = await newProposal(a, f);
  const plain = await row(none.id);
  assert.equal(Number(plain.multi_select), 0); assert.equal(Number(plain.round_qty), 1);
  assert.deepEqual((await read(a, id)).settings, { show_line_subtotals: true, show_section_subtotals: true, multi_select: false, round_qty: true });
  const s = await a.save(id, { section: 'details', revision: await rev(a, id), roof_kind: 'shingle', 'setting__show_line_subtotals': ['0'], 'setting__show_section_subtotals': ['0', '1'], 'setting__multi_select': ['0', '1'], 'setting__round_qty': ['0'] });
  assert.equal(s.statusCode, 200, s.body);
  assert.deepEqual((await read(a, id)).settings, { show_line_subtotals: false, show_section_subtotals: true, multi_select: true, round_qty: false });
  assert.deepEqual((await defs(id)).settings, { show_line_subtotals: false, multi_select: true, round_qty: false }, 'only what differs from the default is stored');
  const keep = await a.save(id, { section: 'details', revision: s.json().revision, roof_kind: 'shingle', intro: 'A details save that sends no settings' });
  assert.equal(keep.statusCode, 200, keep.body);
  assert.equal((await read(a, id)).settings.multi_select, true, 'a form that sends none leaves them');
  const made = await newProposal(a, f);
  const m = await row(made.id);
  assert.equal(Number(m.multi_select), 1); assert.equal(Number(m.round_qty), 0, 'rounding follows the template (off here)');
  const e = await editsOf(made.id);
  assert.equal(e.settings.show_line_subtotals, false); assert.equal(e.settings.show_section_subtotals, undefined);
  const v = await proposals.readProposal(a.scope, made.id);
  assert.equal(v.multi_select, true); assert.equal(v.show_line_subtotals, false);
  assert.deepEqual(await row(none.id), plain, 'the proposal made before is unchanged');
  // adding an option keeps the settings
  const add = await addOpt(a, id, await rev(a, id));
  assert.equal(add.statusCode, 200, add.body);
  assert.equal((await read(a, id)).settings.multi_select, true);
  assert.equal((await read(a, id)).settings.round_qty, false);
});

test('autosave never adds or removes an option or an upgrade, and the stale-revision rule covers every new write', async () => {
  const { a, id } = await setup('to8@example.com');
  const r0 = await rev(a, id);
  for (const section of ['option-add', 'option-duplicate', 'option-remove', 'upgrade-add', 'upgrade-remove']) {
    const r = await a.save(id, { section, revision: r0, option: 'good', label: 'Nope', copy_of: 'good', name: 'Nope', price: '1' });
    assert.equal(r.statusCode, 400, section);
  }
  assert.equal((await stored(id)).option_defaults, null);
  const first = await addOpt(a, id, r0);
  assert.equal(first.statusCode, 200, first.body);
  const snap = await stored(id);
  for (const stale of [addOpt(a, id, r0, { label: 'Stale' }), upg(a, id, r0), a.act('templates', { action: 'option-duplicate', template_id: id, revision: r0, option: 'x1' }), a.act('templates', { action: 'option-remove', template_id: id, revision: r0, option: 'x1' }), a.act('templates', { action: 'upgrade-remove', template_id: id, revision: r0, option: 'good', upgrade_id: 'uabcdef12' })]) {
    const r = await stale; assert.equal(r.statusCode, 409, r.body);
  }
  assert.equal((await addOpt(a, id, '', { label: 'No revision' })).statusCode, 409, 'a blank revision never skips the check');
  assert.deepEqual(await stored(id), snap, 'nothing was written');
});

test('tenant isolation: another workspace, and another project of the same workspace, cannot add, duplicate, remove or save an option or upgrade (404, nothing written)', async () => {
  const { a, id } = await setup('to9a@example.com');
  const b = await tenant('to9b@example.com');
  const first = await addOpt(a, id, await rev(a, id));
  await upg(a, id, await rev(a, id));
  const snap = await stored(id);
  const second = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second brand', 'second.example'])).insertId;
  const revision = (await stored(id)).revision;
  const ups = (await read(a, id)).options.good.upgrades;
  const tries = [
    [{ action: 'option-add', template_id: id, revision, label: 'Stolen', copy_of: 'good' }],
    [{ action: 'option-duplicate', template_id: id, revision, option: 'x1' }],
    [{ action: 'option-remove', template_id: id, revision, option: 'x1' }],
    [{ action: 'upgrade-add', template_id: id, revision, option: 'good', name: 'Stolen', price: '1' }],
    [{ action: 'upgrade-remove', template_id: id, revision, option: 'good', upgrade_id: ups[0].id }],
  ];
  for (const [payload] of tries) {
    assert.equal((await b.act('templates', payload)).statusCode, 404, `other workspace: ${payload.action}`);
    assert.equal((await a.act('templates', payload, second)).statusCode, 404, `other project: ${payload.action}`);
  }
  assert.equal((await b.save(id, { section: 'option', revision, option: 'x1', label: 'Stolen', pricing: 'margin' })).statusCode, 404);
  assert.equal((await a.save(id, { section: 'option', revision, option: 'good', label: 'Stolen', pricing: 'margin' }, second)).statusCode, 404);
  await assert.rejects(() => tplOptions.addTemplateOption(b.scope, { template_id: id, revision, label: 'Stolen', copy_of: 'good' }), e => e.statusCode === 404);
  await assert.rejects(() => tplOptions.addTemplateUpgrade({ ...a.scope, projectId: second }, { template_id: id, revision, option: 'good', name: 'Stolen', price: '1' }), e => e.statusCode === 404);
  assert.equal(first.statusCode, 200);
  assert.deepEqual(await stored(id), snap, 'nothing written by either');
});

test('permission: a Crew role (no money.edit) gets 403 on every new write and nothing is written; an archived template is refused (409); a view-only page shows the forms only for a live template', async () => {
  const { a, id } = await setup('to10@example.com');
  await addOpt(a, id, await rev(a, id));
  const snap = await stored(id);
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, 'to10-crew@example.com', hashPassword('longenough123'), 'Pat Pine', 'member']);
  await team.seedDefaultRoles(a.scope);
  const crewRole = (await team.listRoles(a.scope)).find(r => r.name === 'Crew');
  await team.setUserRole(a.scope, { user_id: u.insertId, role_id: crewRole.id });
  const crew = createBrowser(app, { cookie: `rh_session=${session(u.insertId, a.workspaceId)}` });
  const revision = snap.revision;
  for (const payload of [
    { action: 'option-add', template_id: id, revision, label: 'Crew', copy_of: 'good' }, { action: 'option-duplicate', template_id: id, revision, option: 'x1' }, { action: 'option-remove', template_id: id, revision, option: 'x1' },
    { action: 'upgrade-add', template_id: id, revision, option: 'good', name: 'Crew', price: '1' }, { action: 'upgrade-remove', template_id: id, revision, option: 'good', upgrade_id: 'uabcdef12' },
  ]) assert.equal((await a.act('templates', payload, a.projectId, crew)).statusCode, 403, payload.action);
  assert.equal((await a.save(id, { section: 'option', revision, option: 'good', label: 'Crew', pricing: 'margin', min_rate_pct: '10' }, a.projectId, crew)).statusCode, 403);
  assert.deepEqual(await stored(id), snap);
  const page = (await a.b.get(`/field/templates?project=${a.projectId}&template=${id}`)).body;
  assert.ok(page.includes('data-tpl-options') && page.includes('name="min_rate_pct"') && page.includes('name="setting__multi_select"') && page.includes('Metal accent'));
  assert.deepEqual([...new Set([...page.matchAll(/data-tpl-autosave="([a-z]+)"/g)].map(m => m[1]))].sort(), ['details', 'items', 'option'], 'still only details, option and items are autosaved (added options share the option form)');
  await tpl.archiveProposalTemplate(a.scope, { template_id: id });
  const arch = await stored(id);
  assert.equal((await addOpt(a, id, arch.revision)).statusCode, 409);
  assert.equal((await upg(a, id, arch.revision)).statusCode, 409);
  const html = (await a.b.get(`/field/templates?project=${a.projectId}&template=${id}`)).body;
  assert.ok(!html.includes('data-tpl-options'), 'an archived template is read-only: no option or upgrade forms');
  assert.deepEqual((await stored(id)).option_defaults, arch.option_defaults);
});

test('a template with nothing set prices and renders exactly as before: same options, same totals, no option_edits, no new markup beyond the switches', async () => {
  const { a, f, id } = await setup('to11@example.com');
  const made = await newProposal(a, f);
  const r = await row(made.id);
  assert.equal(r.option_edits, null);
  const v = await proposals.readProposal(a.scope, made.id);
  assert.deepEqual(v.options.map(o => o.key), ['good', 'better', 'best']);
  assert.ok(v.options.every(o => o.mode === 'share' && o.default_on === true && o.min_on === true && o.min_rate_bp == null && (o.upgrades || []).length === 0));
  const t = await read(a, id);
  assert.deepEqual(t.extras, []); assert.deepEqual(t.settings, { show_line_subtotals: true, show_section_subtotals: true, multi_select: false, round_qty: true });
  const page = (await a.b.get(`/field/templates?project=${a.projectId}&template=${id}`)).body;
  assert.ok(page.includes('name="default_on"') && page.includes('name="min_on"'));
});
