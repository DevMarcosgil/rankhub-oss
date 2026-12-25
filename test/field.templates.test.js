// test/field.templates.test.js — Good/Better/Best proposal templates (migration 092, Roofr stage C) through
// src/field/templates.js and the /field/templates tool page. Same harness as test/field.checklists.test.js.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const tpl = await import('../src/field/templates.js');
const catalog = await import('../src/field/catalog.js');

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

// Pure fixtures: a catalog item, a template line, a template, and the id → item map priceOption takes.
const cat = (id, o = {}) => ({ id, name: `Item ${id}`, type: 'material', measure_key: 'each', coverage: 1, unit: 'each', cost_cents: 10000, waste_pct: 0, tax_pct: 0, pitch_band: 'any', active: 1, supplier: null, sku: null, ...o });
const line = (catalogId, option = 'good', o = {}) => ({ id: catalogId, option, catalog_id: catalogId, qty_override: null, sort: catalogId, ...o });
const tplOf = (items, good = {}, extra = {}) => ({
  id: 1, min_margin_bp: null, items,
  options: { good: { label: 'Good', pricing: 'margin', rate_bp: 3000, ...good }, better: { label: 'Better', pricing: 'margin', rate_bp: null }, best: { label: 'Best', pricing: 'markup', rate_bp: 3000 } },
  ...extra,
});
const byId = (...items) => new Map(items.map(i => [i.id, i]));

test('priceOption: margin divides, markup multiplies (cost 10,000 cents at 3000 bp gives 14,286 and 13,000)', () => {
  const items = byId(cat(1));
  const m = tpl.priceOption(tplOf([line(1)]), 'good', {}, items);
  assert.equal(m.cost_cents, 10000);
  assert.equal(m.price_cents, 14286);
  assert.equal(m.ready, true);
  assert.equal(m.effective_margin_bp, 3000);
  const k = tpl.priceOption(tplOf([line(1, 'best')]), 'best', {}, items);
  assert.equal(k.price_cents, 13000);
  assert.equal(k.effective_margin_bp, 2308);
  assert.equal(tpl.priceOf(10000, 'margin', 3000), 14286);
  assert.equal(tpl.priceOf(10000, 'markup', 3000), 13000);
});

test('priceOption: line prices add up to the option price (leftover cents go to the largest fractional remainders)', () => {
  const items = byId(cat(1, { cost_cents: 3333 }), cat(2, { cost_cents: 6667 }));
  const r = tpl.priceOption(tplOf([line(1), line(2)]), 'good', {}, items);
  assert.equal(r.price_cents, 14286);
  assert.equal(r.lines.reduce((a, l) => a + l.price_cents, 0), 14286);
  assert.deepEqual(r.lines.map(l => l.price_cents), [4762, 9524]);
});

test('priceOption: rounding never makes a line negative; ten 1-cent lines at 5000 bp markup price 15 as [2,2,2,2,2,1,1,1,1,1]', () => {
  const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const items = byId(...ids.map(i => cat(i, { cost_cents: 1 })));
  const t = tplOf(ids.map(i => line(i, 'best')), {}, {});
  t.options.best = { label: 'Best', pricing: 'markup', rate_bp: 5000 };
  const r = tpl.priceOption(t, 'best', {}, items);
  assert.equal(r.price_cents, 15);
  assert.deepEqual(r.lines.map(l => l.price_cents), [2, 2, 2, 2, 2, 1, 1, 1, 1, 1]);
  assert.ok(r.lines.every(l => l.price_cents >= 0));
  // tie on remainder: the higher-cost line gets the cent first
  const t2 = tplOf([line(1), line(2)], { pricing: 'markup', rate_bp: 5000 });
  const r2 = tpl.priceOption(t2, 'good', {}, byId(cat(1, { cost_cents: 1 }), cat(2, { cost_cents: 3 })));
  assert.equal(r2.price_cents, 6);
  assert.equal(r2.lines.reduce((a, l) => a + l.price_cents, 0), 6);
  assert.ok(r2.lines.every(l => l.price_cents >= 0));
});

test('priceOption: one item without a cost makes the option incomplete and names it; no partial total (fixture that must fail)', () => {
  const items = byId(cat(1), cat(2, { name: 'Ridge vent', cost_cents: null }));
  const r = tpl.priceOption(tplOf([line(1), line(2)]), 'good', {}, items);
  assert.deepEqual(r.incomplete, ['Ridge vent']);
  assert.equal(r.ready, false);
  assert.equal(r.cost_cents, null);
  assert.equal(r.price_cents, null);
  assert.equal(r.lines.find(l => l.name === 'Ridge vent').cost_cents, null);
});

test('priceOption: labor follows the pitch band of the predominant pitch; band any always counts; unknown pitch is incomplete', () => {
  const items = byId(
    cat(1, { name: 'Tear-off low', type: 'labor', measure_key: 'squares', unit: 'sq', pitch_band: 'low', cost_cents: 100 }),
    cat(2, { name: 'Tear-off medium', type: 'labor', measure_key: 'squares', unit: 'sq', pitch_band: 'medium', cost_cents: 200 }),
    cat(3, { name: 'Tear-off steep', type: 'labor', measure_key: 'squares', unit: 'sq', pitch_band: 'steep', cost_cents: 300 }),
    cat(4, { name: 'Dump fee', type: 'other', cost_cents: 1000 }),
  );
  const t = tplOf([line(1), line(2), line(3), line(4)]);
  const med = tpl.priceOption(t, 'good', { squares: 20, predominant_pitch: '6/12' }, items);
  assert.equal(med.band, 'medium');
  assert.deepEqual(med.lines.map(l => l.name), ['Tear-off medium', 'Dump fee']);
  assert.deepEqual(med.skipped, ['Tear-off low', 'Tear-off steep']);
  assert.equal(med.cost_cents, 20 * 200 + 1000);
  assert.deepEqual(tpl.priceOption(t, 'good', { squares: 20, predominant_pitch: '10/12' }, items).lines.map(l => l.name), ['Tear-off steep', 'Dump fee']);
  assert.deepEqual(tpl.priceOption(t, 'good', { squares: 20, predominant_pitch: '4/12' }, items).lines.map(l => l.name), ['Tear-off low', 'Dump fee']);
  const unknown = tpl.priceOption(t, 'good', { squares: 20 }, items);
  assert.deepEqual(unknown.incomplete, ['Tear-off low (pitch unknown)', 'Tear-off medium (pitch unknown)', 'Tear-off steep (pitch unknown)']);
  assert.equal(unknown.price_cents, null, 'labor is never silently left out of a price');
});

test('priceOption: minimum margin flags an option under it; a missing rate, an archived item and an unmeasured key block the price', () => {
  const items = byId(cat(1));
  const t = tplOf([line(1), line(1, 'best', { id: 9 })], {}, { min_margin_bp: 2500 });
  assert.equal(tpl.priceOption(t, 'good', {}, items).below_min_margin, false);
  const best = tpl.priceOption(t, 'best', {}, items);
  assert.equal(best.below_min_margin, true);
  assert.equal(best.effective_margin_bp, 2308);
  const better = tpl.priceOption(tplOf([line(1, 'better')]), 'better', {}, items);
  assert.equal(better.missing_rate, true);
  assert.equal(better.price_cents, null);
  assert.equal(better.ready, false);
  const gone = tpl.priceOption(tplOf([line(1)]), 'good', {}, byId(cat(1, { name: 'Old boot', active: 0 })));
  assert.deepEqual(gone.incomplete, ['Old boot (archived)']);
  const valley = tpl.priceOption(tplOf([line(1)]), 'good', { squares: 20 }, byId(cat(1, { name: 'Ice and water', measure_key: 'valley_ft' })));
  assert.deepEqual(valley.incomplete, ['Ice and water (no valley_ft measured)']);
  const missing = tpl.priceOption(tplOf([line(7)]), 'good', {}, new Map());
  assert.deepEqual(missing.incomplete, ['Item #7 (not in the catalog)']);
  const empty = tpl.priceOption(tplOf([]), 'good', {}, new Map());
  assert.equal(empty.empty, true);
  assert.equal(empty.ready, false);
  assert.throws(() => tpl.priceOption(tplOf([]), 'premium', {}, new Map()), /Option/);
});

test('priceOption: tax percent folds into the line cost; the 24.6-square shingle line orders 82 bundles', () => {
  const items = byId(cat(1, { name: 'Architectural shingles', measure_key: 'squares', coverage: 0.3333, waste_pct: 10, unit: 'bundle', cost_cents: 4000, tax_pct: 6 }));
  const r = tpl.priceOption(tplOf([line(1)]), 'good', { squares: 24.6, predominant_pitch: '6/12' }, items);
  assert.equal(r.lines[0].qty, 82);
  assert.equal(r.lines[0].cost_cents, 347680);
  assert.equal(r.cost_cents, 347680);
});

test('priceOf refuses a margin of 100% or more, a negative rate and an unknown method (fixtures that must fail)', () => {
  assert.throws(() => tpl.priceOf(10000, 'margin', 10000), (e) => e.statusCode === 400);
  assert.throws(() => tpl.priceOf(10000, 'margin', 12000), (e) => e.statusCode === 400);
  assert.throws(() => tpl.priceOf(10000, 'markup', -1), (e) => e.statusCode === 400);
  assert.throws(() => tpl.priceOf(10000, 'discount', 100), (e) => e.statusCode === 400);
});

test('renderTags fills the twelve merge tags (eight base + four insurance tags, Roofr lane H RX-w3-25), leaves unknown or empty tags as typed, and never re-expands a value', () => {
  assert.deepEqual(tpl.MERGE_TAGS, ['customer', 'first_name', 'last_name', 'address', 'squares', 'job_id', 'company', 'today', 'insurance_carrier', 'policy_number', 'claim_number', 'adjuster_name']);
  const ctx = { customer: 'Dana Ross', first_name: 'Dana', last_name: 'Ross', address: '1 Test Lane', squares: 24.6, job_id: '26-07-Ross', company: 'Acme Roofing', today: '2026-10-04' };
  assert.equal(
    tpl.renderTags('Hi {{first_name}}, {{ squares }} squares at {{address}} for job {{job_id}} ({{company}}, {{today}}). {{customer}} / {{last_name}}', ctx),
    'Hi Dana, 24.6 squares at 1 Test Lane for job 26-07-Ross (Acme Roofing, 2026-10-04). Dana Ross / Ross',
  );
  assert.equal(tpl.renderTags('{{deposit}} and {{customer}}', { customer: '' }), '{{deposit}} and {{customer}}');
  assert.equal(tpl.renderTags('{{customer}}', { customer: '{{address}}', address: 'X' }), '{{address}}');
  assert.equal(tpl.renderTags(null, ctx), '');
});

test('totalsFromInput builds preview totals from typed numbers and refuses a bad pitch or a negative length', () => {
  assert.equal(tpl.totalsFromInput({}), null);
  assert.deepEqual(tpl.totalsFromInput({ squares: '24.6', eave_ft: '120', pitch: '6', unrelated: 'x' }), { squares: 24.6, area_sqft: 2460, eave_ft: 120, predominant_pitch: '6/12', area_pitched_sqft: 2460, area_flat_sqft: 0, squares_pitched: 24.6, squares_flat: 0 }); // RF-01: the area group is linked; the old area_sqft / squares pair counts as pitched
  assert.throws(() => tpl.totalsFromInput({ pitch: '19' }), (e) => e.statusCode === 400 && /Pitch/.test(e.message));
  assert.throws(() => tpl.totalsFromInput({ squares: '-1' }), (e) => e.statusCode === 400);
});

test('a new template gets Good/Better/Best with no rate; update needs the revision (409 stale) and archived templates are read-only', async () => {
  const t = await tenant('tpl1@example.com');
  const made = await tpl.upsertProposalTemplate(t.scope, { name: 'Shingle reroof', roof_kind: 'shingle', intro: 'Hello {{first_name}}', show_qty: '1' });
  assert.equal(made.revision, 1);
  let r = await tpl.readProposalTemplate(t.scope, made.id);
  assert.deepEqual(Object.keys(r.options), ['good', 'better', 'best']);
  assert.deepEqual(Object.values(r.options).map(o => [o.label, o.pricing, o.rate_bp]), [['Good', 'margin', null], ['Better', 'margin', null], ['Best', 'margin', null]]);
  assert.equal(r.show_qty, 1);
  assert.equal(r.show_unit_price, 0);
  assert.equal(r.min_margin_bp, null);
  assert.equal(r.intro, 'Hello {{first_name}}');
  const v2 = await tpl.upsertProposalTemplate(t.scope, { template_id: made.id, revision: 1, name: 'Shingle reroof v2', min_margin_pct: '25' });
  assert.equal(v2.revision, 2);
  r = await tpl.readProposalTemplate(t.scope, made.id);
  assert.equal(r.name, 'Shingle reroof v2');
  assert.equal(r.min_margin_bp, 2500);
  assert.equal(r.show_qty, 1, 'a field not sent keeps its value');
  await assert.rejects(() => tpl.upsertProposalTemplate(t.scope, { template_id: made.id, revision: 1, name: 'Stale' }), (e) => e.statusCode === 409);
  await assert.rejects(() => tpl.upsertProposalTemplate(t.scope, { name: 'Bad kind', roof_kind: 'tile' }), (e) => e.statusCode === 400 && /Roof kind/.test(e.message));
  await assert.rejects(() => tpl.upsertProposalTemplate(t.scope, { name: 'Bad floor', min_margin_pct: '96' }), (e) => e.statusCode === 400 && /Minimum margin/.test(e.message));
  await assert.rejects(() => tpl.upsertProposalTemplate(t.scope, { name: '' }), (e) => e.statusCode === 400);
  await tpl.archiveProposalTemplate(t.scope, { template_id: made.id });
  assert.equal((await tpl.listProposalTemplates(t.scope)).length, 0);
  assert.equal((await tpl.listProposalTemplates(t.scope, { active: false })).length, 1);
  await assert.rejects(() => tpl.upsertProposalTemplate(t.scope, { template_id: made.id, revision: 3, name: 'X' }), (e) => e.statusCode === 409 && /archived/.test(e.message));
  await tpl.archiveProposalTemplate(t.scope, { template_id: made.id, restore: true });
  assert.equal((await tpl.listProposalTemplates(t.scope)).length, 1);
});

test('setTemplateItems replaces the lines and checks options and catalog ownership; setTemplateOption caps the margin (fixtures that must fail)', async () => {
  const a = await tenant('tpl2a@example.com');
  const b = await tenant('tpl2b@example.com');
  await catalog.seedJumpstart(a.scope);
  await catalog.seedJumpstart(b.scope);
  const named = async (s, n) => (await catalog.listCatalog(s, {})).find(i => i.name === n);
  const shingles = await named(a.scope, 'Architectural shingles');
  const dump = await named(a.scope, 'Dump fee');
  const foreign = await named(b.scope, 'Permit');
  const made = await tpl.upsertProposalTemplate(a.scope, { name: 'Reroof' });
  const set = await tpl.setTemplateItems(a.scope, { template_id: made.id, revision: 1, items: [
    { option: 'Good', catalog_id: shingles.id, qty_override: '', sort: 2 },
    { option: 'good', catalog_id: dump.id, sort: 1 },
    { option: 'best', catalog_id: shingles.id, qty_override: '30' },
  ] });
  assert.deepEqual(set, { id: made.id, items: 3, revision: 2 });
  let r = await tpl.readProposalTemplate(a.scope, made.id);
  assert.deepEqual(r.items.map(i => [i.option, i.name, i.qty_override]), [['good', 'Dump fee', null], ['good', 'Architectural shingles', null], ['best', 'Architectural shingles', 30]]);
  assert.deepEqual(tpl.costGaps(r), { good: ['Dump fee', 'Architectural shingles'], better: [], best: ['Architectural shingles'] });
  const must400 = (p, re) => assert.rejects(p, (e) => { assert.equal(e.statusCode, 400); assert.match(e.message, re); return true; });
  await must400(tpl.setTemplateItems(a.scope, { template_id: made.id, revision: 2, items: [{ option: 'premium', catalog_id: shingles.id }] }), /Option/);
  await must400(tpl.setTemplateItems(a.scope, { template_id: made.id, revision: 2, items: [{ option: 'good', catalog_id: shingles.id, qty_override: '0' }] }), /Quantity/);
  await assert.rejects(() => tpl.setTemplateItems(a.scope, { template_id: made.id, revision: 2, items: [{ option: 'good', catalog_id: foreign.id }] }), (e) => e.statusCode === 404);
  await assert.rejects(() => tpl.setTemplateItems(a.scope, { template_id: made.id, revision: 1, items: [] }), (e) => e.statusCode === 409);
  r = await tpl.readProposalTemplate(a.scope, made.id);
  assert.equal(r.items.length, 3, 'a refused save changes nothing');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_template_items WHERE catalog_id=?', [foreign.id])).n), 0);
  await must400(tpl.setTemplateOption(a.scope, { template_id: made.id, revision: 2, option: 'good', pricing: 'margin', rate_pct: '100' }), /Margin/);
  const opt = await tpl.setTemplateOption(a.scope, { template_id: made.id, revision: 2, option: 'best', label: 'Best value', pricing: 'markup', rate_pct: '150', description: 'Upgraded shingles' });
  assert.equal(opt.revision, 3);
  r = await tpl.readProposalTemplate(a.scope, made.id);
  assert.deepEqual(r.options.best, { option: 'best', label: 'Best value', pricing: 'markup', rate_bp: 15000, description: 'Upgraded shingles', default_on: true, min_on: true, min_rate_bp: null, upgrades: [] }); // RX-w3-29/30/32: the option now also reads its switches, minimum and upgrades (defaults when unset)
  await assert.rejects(() => tpl.readProposalTemplate(b.scope, made.id), (e) => e.statusCode === 404);
  await assert.rejects(() => tpl.setTemplateOption(b.scope, { template_id: made.id, revision: 3, option: 'good', pricing: 'margin', rate_pct: '30' }), (e) => e.statusCode === 404);
  assert.equal((await tpl.listProposalTemplates(b.scope)).length, 0);
});

test('a template priced end to end: catalog costs flow into priceOption; the template keeps no copy of costs', async () => {
  const t = await tenant('tpl3@example.com');
  await catalog.seedJumpstart(t.scope);
  const list = await catalog.listCatalog(t.scope, {});
  const find = n => list.find(i => i.name === n);
  const made = await tpl.upsertProposalTemplate(t.scope, { name: 'Reroof' });
  await tpl.setTemplateItems(t.scope, { template_id: made.id, revision: 1, items: ['Architectural shingles', 'Tear-off labor - medium pitch', 'Tear-off labor - steep pitch', 'Dump fee'].map((n, i) => ({ option: 'good', catalog_id: find(n).id, sort: i })) });
  await tpl.setTemplateOption(t.scope, { template_id: made.id, revision: 2, option: 'good', pricing: 'margin', rate_pct: '30' });
  const totals = { squares: 24.6, predominant_pitch: '6/12' };
  let r = await tpl.readProposalTemplate(t.scope, made.id);
  let p = tpl.priceOption(r, 'good', totals, await tpl.itemsByIdFor(t.scope, r));
  assert.deepEqual(p.incomplete, ['Architectural shingles', 'Tear-off labor - medium pitch', 'Dump fee']);
  assert.equal(p.price_cents, null);
  const sh = find('Architectural shingles');
  await catalog.upsertCatalogItem(t.scope, { id: sh.id, revision: sh.revision, unit: 'bundle', coverage: '0.3333', waste_pct: '10', cost: '40.00' });
  const to = find('Tear-off labor - medium pitch');
  await catalog.upsertCatalogItem(t.scope, { id: to.id, revision: to.revision, cost: '50.00' });
  const df = find('Dump fee');
  await catalog.upsertCatalogItem(t.scope, { id: df.id, revision: df.revision, cost: '300.00' });
  r = await tpl.readProposalTemplate(t.scope, made.id);
  p = tpl.priceOption(r, 'good', totals, await tpl.itemsByIdFor(t.scope, r));
  assert.equal(p.ready, true);
  assert.deepEqual(p.lines.map(l => [l.name, l.qty]), [['Architectural shingles', 82], ['Tear-off labor - medium pitch', 25], ['Dump fee', 1]]);
  assert.equal(p.cost_cents, 82 * 4000 + 25 * 5000 + 30000);
  assert.equal(p.price_cents, 690000);
  assert.deepEqual(p.skipped, ['Tear-off labor - steep pitch']);
  assert.deepEqual(tpl.costGaps(r).good, ['Tear-off labor - steep pitch'], 'the steep line still has no cost and stays flagged');
  const listed = (await tpl.listProposalTemplates(t.scope))[0];
  assert.deepEqual([listed.item_count, listed.no_cost_count], [4, 1]);
});

test('setTemplateItems takes the editor form arrays, repeated urlencoded keys and a JSON string; a row with a catalog item but no option is a 400 naming the row (never a silent shift)', async () => {
  const a = await tenant('tpl4@example.com');
  await catalog.seedJumpstart(a.scope);
  const list = await catalog.listCatalog(a.scope, {});
  const id = n => String(list.find(i => i.name === n).id);
  const made = await tpl.upsertProposalTemplate(a.scope, { name: 'Forms' });
  const shape = async () => (await tpl.readProposalTemplate(a.scope, made.id)).items.map(i => [i.option, i.name, i.qty_override, i.sort]);

  // store level: parallel arrays, blank editor rows dropped
  let r = await tpl.setTemplateItems(a.scope, { template_id: made.id, revision: 1,
    item_option: ['good', 'better', 'best', 'good'], item_catalog: [id('Architectural shingles'), '', id('Dump fee'), ''], item_qty: ['', '', '2', ''], item_sort: ['2', '', '1', ''] });
  assert.equal(r.items, 2);
  assert.deepEqual(await shape(), [['good', 'Architectural shingles', null, 2], ['best', 'Dump fee', 2, 1]]);
  // a single editor row arrives as plain strings
  r = await tpl.setTemplateItems(a.scope, { template_id: made.id, revision: r.revision, item_option: 'better', item_catalog: id('Dump fee'), item_qty: '', item_sort: '' });
  assert.deepEqual(await shape(), [['better', 'Dump fee', null, 1]]);
  // bracketed keys (item_catalog[]) are accepted as the same arrays
  r = await tpl.setTemplateItems(a.scope, { template_id: made.id, revision: r.revision, 'item_option[]': ['good'], 'item_catalog[]': [id('Permit')], 'item_qty[]': [''], 'item_sort[]': [''] });
  assert.deepEqual(await shape(), [['good', 'Permit', null, 1]]);
  // JSON string
  r = await tpl.setTemplateItems(a.scope, { template_id: made.id, revision: r.revision, items: JSON.stringify([{ option: 'good', catalog_id: Number(id('Dump fee')), qty_override: '3' }]) });
  assert.deepEqual(await shape(), [['good', 'Dump fee', 3, 1]]);

  // must fail: a catalog id with no option (missing, blank or short array) names the row and changes nothing
  const rev2 = (await tpl.readProposalTemplate(a.scope, made.id)).revision;
  assert.equal(rev2, r.revision);
  const names = async p => assert.rejects(p, (e) => { assert.equal(e.statusCode, 400); assert.match(e.message, /Line 2/); assert.match(e.message, /option/i); return true; });
  await names(tpl.setTemplateItems(a.scope, { template_id: made.id, revision: rev2, item_catalog: [id('Dump fee'), id('Permit')], item_option: ['good'] }));
  await names(tpl.setTemplateItems(a.scope, { template_id: made.id, revision: rev2, item_catalog: [id('Dump fee'), id('Permit')], item_option: ['good', ''] }));
  await names(tpl.setTemplateItems(a.scope, { template_id: made.id, revision: rev2, items: [{ option: 'good', catalog_id: Number(id('Dump fee')) }, { catalog_id: Number(id('Permit')) }] }));
  assert.deepEqual(await shape(), [['good', 'Dump fee', 3, 1]], 'a refused save changes nothing');
  await assert.rejects(() => tpl.setTemplateItems(a.scope, { template_id: made.id, revision: rev2, items: '{not json' }), (e) => e.statusCode === 400);
});

test('Templates page: honest empty state, create, red no-cost marker and "incomplete" until every cost exists, preview prices, stale 409', async () => {
  const a = await tenant('tp1@example.com');
  let page = await a.read('templates');
  assert.equal(page.state, 'empty');
  assert.match(page.message, /Catalog/);
  await catalog.seedJumpstart(a.scope);
  const made = await a.must('templates', { action: 'create', name: 'Shingle reroof', roof_kind: 'shingle' });
  page = await a.read('templates');
  assert.equal(page.state, 'ok');
  assert.deepEqual(page.kpis.map(k => [k.label, k.value]), [['Templates', 1], ['Lines without cost', 0], ['Catalog items', catalog.JUMPSTART.length]]);
  const list = await catalog.listCatalog(a.scope, {});
  const find = n => list.find(i => i.name === n);
  await a.must('templates', { action: 'items', template_id: made.id, revision: 1, item_option: ['good', 'good', 'good'], item_catalog: [String(find('Architectural shingles').id), String(find('Dump fee').id), ''], item_qty: ['', '', ''], item_sort: ['1', '2', ''] });
  await a.must('templates', { action: 'option', template_id: made.id, revision: 2, option: 'good', label: 'Good', pricing: 'margin', rate_pct: '30', description: '' });
  assert.equal((await a.act('templates', { action: 'option', template_id: made.id, revision: 2, option: 'good', pricing: 'margin', rate_pct: '25' })).statusCode, 409);
  assert.equal((await a.read('templates')).kpis[1].value, 2, 'two lines without cost');

  let ed = (await a.read('templates', `&template=${made.id}&squares=24.6&pitch=6`)).extra;
  assert.deepEqual(ed.gaps.good, ['Architectural shingles', 'Dump fee']);
  assert.deepEqual(ed.preview.good.incomplete, ['Architectural shingles', 'Dump fee']);
  assert.equal(ed.preview.good.price_cents, null);
  assert.equal(ed.preview.better.ready, false);
  const html = await a.b.get(`/field/templates?project=${a.projectId}&template=${made.id}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /class="[^"]*roofr-nocost/);
  assert.match(html.body, /incomplete/);
  assert.match(html.body, /\{\{first_name\}\}/, 'merge tags are listed for the editor');

  for (const [n, input] of [['Architectural shingles', { unit: 'bundle', coverage: '0.3333', waste_pct: '10', cost: '40.00' }], ['Dump fee', { cost: '300.00' }]]) {
    const it = find(n);
    await catalog.upsertCatalogItem(a.scope, { id: it.id, revision: it.revision, ...input });
  }
  ed = (await a.read('templates', `&template=${made.id}&squares=24.6&pitch=6`)).extra;
  assert.equal(ed.preview.good.ready, true);
  assert.equal(ed.preview.good.price_cents, Math.round((82 * 4000 + 30000) * 10000 / 7000));
  assert.deepEqual(ed.gaps.good, []);
  const after = await a.b.get(`/field/templates?project=${a.projectId}&template=${made.id}&squares=24.6&pitch=6`);
  assert.doesNotMatch(after.body, /class="[^"]*roofr-nocost/);
  assert.match(after.body, /\$5,114\.29/);

  assert.equal((await a.act('templates', { action: 'option', template_id: made.id, revision: 3, option: 'good', pricing: 'margin', rate_pct: '95.5' })).statusCode, 400);
  assert.match((await a.read('templates', `&template=${made.id}&pitch=40`)).extra.preview_error, /Pitch/);
  await a.must('templates', { action: 'update', template_id: made.id, revision: 3, name: 'Shingle reroof', show_qty: ['0', '1'], min_margin_pct: '35' });
  ed = (await a.read('templates', `&template=${made.id}&squares=24.6&pitch=6`)).extra;
  assert.equal(ed.editing.show_qty, 1);
  assert.equal(ed.preview.good.below_min_margin, true);

  const b = await tenant('tp1b@example.com');
  assert.equal((await b.b.get(`/field/templates?format=json&project=${b.projectId}&template=${made.id}`)).statusCode, 404);
  assert.equal((await b.act('templates', { action: 'items', template_id: made.id, revision: 4, items: [] })).statusCode, 404);

  await a.must('templates', { action: 'archive', template_id: made.id });
  assert.equal((await a.read('templates')).extra.templates.length, 0);
  assert.equal((await a.read('templates', '&archived=1')).extra.templates.length, 1);
  await a.must('templates', { action: 'restore', template_id: made.id });
  assert.equal((await a.read('templates')).extra.templates.length, 1);
});

test('roofr CSS sits under its marker in skin-field.css and uses tokens only', () => {
  const css = fs.readFileSync(new URL('../public/skin-field.css', import.meta.url), 'utf8');
  const at = css.indexOf('/* roofr */');
  assert.ok(at >= 0, 'marker present');
  const block = css.slice(at);
  assert.match(block, /\.roofr-nocost\s*\{[^}]*var\(--bad\)/);
  assert.match(block, /\.roofr-incomplete\s*\{/);
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/, 'no color literal outside :root');
});

test('Templates page: the editor form posts repeated urlencoded keys (and bracketed ones) and a row with a catalog item but no option is a 400 naming the row', async () => {
  const a = await tenant('tp2@example.com');
  await catalog.seedJumpstart(a.scope);
  const list = await catalog.listCatalog(a.scope, {});
  const id = n => String(list.find(i => i.name === n).id);
  const made = await a.must('templates', { action: 'create', name: 'Forms' });
  const shape = async () => (await tpl.readProposalTemplate(a.scope, made.id)).items.map(i => [i.option, i.name, i.qty_override, i.sort]);
  const revision = async () => (await tpl.readProposalTemplate(a.scope, made.id)).revision;
  const formPost = async body => a.b.request({ method: 'POST', url: `/field/templates?format=json&project=${a.projectId}`, payload: body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });

  const form = new URLSearchParams({ action: 'items', template_id: String(made.id), revision: String(await revision()) });
  for (const [o, c, q2, s2] of [['good', id('Architectural shingles'), '', '2'], ['best', id('Dump fee'), '2', '1'], ['good', '', '', '']]) {
    form.append('item_option', o); form.append('item_catalog', c); form.append('item_qty', q2); form.append('item_sort', s2);
  }
  const post = await formPost(form.toString());
  assert.equal(post.statusCode, 200, post.body);
  assert.equal(post.json().result.items, 2);
  assert.deepEqual(await shape(), [['good', 'Architectural shingles', null, 2], ['best', 'Dump fee', 2, 1]]);

  const br = await formPost(`action=items&template_id=${made.id}&revision=${await revision()}&item_option[]=good&item_catalog[]=${id('Dump fee')}&item_qty[]=&item_sort[]=`);
  assert.equal(br.statusCode, 200, br.body);
  assert.deepEqual(await shape(), [['good', 'Dump fee', null, 1]]);

  const rev = await revision();
  const bad = await formPost(`action=items&template_id=${made.id}&revision=${rev}&item_option=good&item_catalog=${id('Dump fee')}&item_qty=&item_sort=&item_option=&item_catalog=${id('Permit')}&item_qty=&item_sort=`);
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /Line 2/);
  const bad2 = await a.act('templates', { action: 'items', template_id: made.id, revision: rev, items: [{ option: 'good', catalog_id: Number(id('Dump fee')) }, { catalog_id: Number(id('Permit')) }] });
  assert.equal(bad2.statusCode, 400);
  assert.match(bad2.json().error, /Line 2/);
  assert.deepEqual(await shape(), [['good', 'Dump fee', null, 1]], 'a refused save changes nothing');
});

test('templates page: a Crew role (no money.view / money.edit) gets 403 on GET and on POST; the owner is unaffected (fixture that must fail)', async () => {
  const a = await tenant('crew-templates@example.com');
  const { hashPassword } = await import('../src/auth.js');
  const team = await import('../src/field/team.js');
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, 'crew-templates-m@example.com', hashPassword('longenough123'), 'Pat Pine', 'member']);
  const roles = await team.seedDefaultRoles(a.scope);
  const crewRole = (await team.listRoles(a.scope)).find(r => r.name === 'Crew');
  await team.setUserRole(a.scope, { user_id: u.insertId, role_id: crewRole.id });
  const crew = createBrowser(app, { cookie: `rh_session=${session(u.insertId, a.workspaceId)}` });
  const url = `/field/templates?format=json&project=${a.projectId}`;
  const read = await crew.get(url);
  assert.equal(read.statusCode, 403, read.body);
  assert.match(read.json().message, /money\.view/);
  assert.doesNotMatch(read.body, /cost_cents/);
  const html = await crew.get(`/field/templates?project=${a.projectId}`);
  assert.equal(html.statusCode, 403);
  for (const payload of [{ action: 'update', item_id: 1, template_id: 1, revision: 1, name: 'x', cost: '1' }, { action: 'create', name: 'X' }]) {
    const w = await crew.post(url, payload);
    assert.equal(w.statusCode, 403, w.body);
  }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_templates')).n), 0, 'a refused write changes nothing');
  assert.equal((await a.read('templates')).state, 'empty', 'the owner still reads the page');
});
