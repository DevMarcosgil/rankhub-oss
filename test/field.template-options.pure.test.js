// test/field.template-options.pure.test.js — Roofr L2 RX-w3-29 / RX-w3-30 / RX-w3-32 (template editor: added options, upgrades,
// per-option Default and Minimum switches). Pure: no database, no server. A template keeps these in option_defaults (migration 512)
// in the proposal's own option_edits shape; seedEditsFromTemplate hands a copy to every new proposal. The tests pin that
// (1) a template without them prices exactly as before, (2) a proposal made from a template with them is priced and shaped the
// same as a proposal that had the same edits applied by hand, (3) the switches mean what the proposal editor's switches mean.
import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultsOf, seedEditsFromTemplate, priceOption, settingsOf, EXTRA_KEY } from '../src/field/templates.js';
import { editsOf, optionSpecs, addOptionEdit, duplicateOptionEdit, removeOptionEdit, addUpgradeEdit, upgradeTotals, buildOption, buildOptions, optionTotals, MAX_OPTIONS, MAX_UPGRADES } from '../src/field/proposals.js';

const cat = (id, o = {}) => ({ id, name: `Item ${id}`, type: 'material', measure_key: 'each', coverage: 1, unit: 'each', cost_cents: 10000, waste_pct: 0, tax_pct: 0, pitch_band: 'any', active: 1, supplier: null, sku: null, ...o });
const byId = (...items) => new Map(items.map(i => [i.id, i]));
const line = (catalogId, option = 'good', o = {}) => ({ id: catalogId, option, catalog_id: catalogId, qty_override: null, sort: catalogId, section: '', ...o });
const items = () => byId(cat(1, { cost_cents: 319200 }), cat(2, { cost_cents: 12000 }), cat(3, { cost_cents: 5000 }));
const base = (extra = {}) => ({
  id: 1, name: 'T', min_margin_bp: null, show_qty: 1, show_unit_price: 1,
  options: { good: { option: 'good', label: 'Good', pricing: 'margin', rate_bp: 3000, description: '' }, better: { option: 'better', label: 'Better', pricing: 'margin', rate_bp: 3500, description: '' }, best: { option: 'best', label: 'Best', pricing: 'markup', rate_bp: 3000, description: '' } },
  items: [line(1), line(2, 'good'), line(1, 'better'), line(2, 'better'), line(3, 'better')],
  ...extra,
});
const strip = (list) => JSON.parse(JSON.stringify(list));

test('migration 512 is one additive nullable column and nothing else', async () => {
  const fs = await import('node:fs');
  const sql = fs.readFileSync('migrations/512_field_template_option_defaults.sql', 'utf8');
  const stmts = sql.split('\n').filter(l => l.trim() && !l.trim().startsWith('--'));
  assert.deepEqual(stmts, ['ALTER TABLE field_templates ADD COLUMN option_defaults JSON NULL;']);
  assert.ok(sql.startsWith('-- resumable'));
});

test('defaultsOf reads NULL, a JSON string (MariaDB) or an object (MySQL 8), and drops anything that is not an option object', () => {
  assert.deepEqual(defaultsOf(null), { options: {} });
  assert.deepEqual(defaultsOf(undefined), { options: {} });
  assert.deepEqual(defaultsOf(''), { options: {} });
  assert.deepEqual(defaultsOf('not json'), { options: {} });
  assert.deepEqual(defaultsOf('[]'), { options: {} });
  assert.deepEqual(defaultsOf('{"options":[]}'), { options: {} });
  assert.deepEqual(defaultsOf('{"options":{"good":{"min_on":false},"x1":7,"x2":null,"better":[1]}}'), { options: { good: { min_on: false } } });
  const o = { options: { x1: { copy_of: 'good', label: 'A' } } };
  assert.deepEqual(defaultsOf(o), o);
  assert.deepEqual(defaultsOf(JSON.stringify(o)), o);
  assert.ok(EXTRA_KEY.test('x1') && EXTRA_KEY.test('x12') && !EXTRA_KEY.test('good') && !EXTRA_KEY.test('x') && !EXTRA_KEY.test('x1a'));
});

test('a template with no option_defaults seeds nothing and its proposals price exactly as before', () => {
  for (const t of [base(), base({ option_defaults: null }), base({ option_defaults: { options: {} } }), base({ option_defaults: '{"options":{}}' })]) assert.equal(seedEditsFromTemplate(t), null);
  const t = base();
  const before = buildOptions(t, {}, items(), null, null, 1);
  const seeded = buildOptions(t, {}, items(), null, seedEditsFromTemplate(t), 1);
  assert.deepEqual(strip(seeded), strip(before));
  const good = seeded.find(o => o.key === 'good');
  assert.equal(good.mode, 'share'); assert.equal(good.subtotal_cents, Math.round(331200 * 10000 / 7000), 'the proportional share of the template price, as before');
  assert.equal(good.default_on, true); assert.equal(good.min_on, true); assert.equal(good.min_rate_bp, null);
  assert.deepEqual(seeded.map(o => o.key), ['good', 'better']);
  // a template whose only entries are "nothing to see" (junk, an extra with no valid source) still seeds nothing
  assert.equal(seedEditsFromTemplate(base({ option_defaults: { options: { good: {}, x1: { copy_of: 'nope', label: 'Bad' }, zzz: { label: 'No' } } } })), null);
});

test('RX-w3-29: added options on a template are the proposal editor\'s own added options (same keys, shape, cap, rename, duplicate, delete)', () => {
  const t = base();
  let d = { options: {} };
  d = addOptionEdit(d, t, { label: 'Metal accent', copy_of: 'better', profit_type: 'margin', rate_pct: '45' });
  d = duplicateOptionEdit(d, t, { option: 'x1', label: 'Metal accent, no ice shield' });
  assert.deepEqual(Object.keys(d.options), ['x1', 'x2']);
  assert.equal(d.options.x1.copy_of, 'better'); assert.equal(d.options.x2.copy_of, 'better', 'a copy of an added option points at the template option it copies');
  assert.equal(d.options.x2.label, 'Metal accent, no ice shield');
  const withDefaults = { ...t, option_defaults: d };
  const specs = optionSpecs(withDefaults, d);
  assert.deepEqual(specs.map(s => [s.key, s.label, s.extra, s.items.length]), [['good', 'Good', false, 2], ['better', 'Better', false, 3], ['x1', 'Metal accent', true, 3], ['x2', 'Metal accent, no ice shield', true, 3]]);
  // rename and rate edits are plain edits of the stored entry (what setTemplateOption's added-option branch writes)
  const renamed = { options: { ...d.options, x1: { ...d.options.x1, label: 'Metal accent v2', rate_bp: 5000 } } };
  const x1 = optionSpecs(withDefaults, renamed).find(s => s.key === 'x1');
  assert.equal(x1.label, 'Metal accent v2'); assert.equal(x1.rate_bp, 5000);
  // delete: only an added option; Good, Better and Best stay
  const gone = removeOptionEdit(d, 'x1');
  assert.deepEqual(Object.keys(gone.options), ['x2']);
  assert.throws(() => removeOptionEdit(d, 'good'), e => e.statusCode === 400);
  // the cap is the proposal's cap
  let many = { options: {} };
  for (let i = 0; i < MAX_OPTIONS - 2; i++) many = addOptionEdit(many, t, { label: `O${i}`, copy_of: 'good' });
  assert.equal(optionSpecs(t, many).length, MAX_OPTIONS);
  assert.throws(() => addOptionEdit(many, t, { label: 'one more', copy_of: 'good' }), e => e.statusCode === 400 && /at most/.test(e.message));
  assert.throws(() => duplicateOptionEdit(many, t, { option: 'good' }), e => e.statusCode === 400 && /at most/.test(e.message));
  assert.equal(MAX_OPTIONS, 12);
  // an option can only copy a template option that has items
  assert.throws(() => addOptionEdit({ options: {} }, t, { label: 'From Best', copy_of: 'best' }), e => e.statusCode === 400);
});

test('RX-w3-29 / RX-w3-30 / RX-w3-32: a proposal made from a template with options, upgrades and profit settings matches the same edits applied by hand', () => {
  const plain = base();
  let d = addOptionEdit({ options: {} }, plain, { label: 'Metal accent', copy_of: 'better', profit_type: 'margin', rate_pct: '45', min_rate_pct: '40' });
  d = addUpgradeEdit(d, 'good', { name: 'Ridge vent upgrade', description: 'Cobra vent', price: '450', cost: '200', default_on: '1' });
  d = addUpgradeEdit(d, 'x1', { name: 'Gutter guards', price: '1200.50' });
  d = { options: { ...d.options, better: { min_rate_bp: 3000 } } };
  const t = base({ option_defaults: d });
  const seed = seedEditsFromTemplate(t);
  assert.deepEqual(seed, strip(d), 'the seed is the template\'s own defaults');
  assert.notEqual(seed.options.x1, d.options.x1, 'a copy, not the template\'s object');
  const fromTemplate = buildOptions(t, {}, items(), null, seed, 1);
  const byHand = buildOptions(plain, {}, items(), null, strip(d), 1);
  assert.deepEqual(strip(fromTemplate), strip(byHand));
  assert.deepEqual(fromTemplate.map(o => o.key), ['good', 'better', 'x1']);
  const [good, better, x1] = fromTemplate;
  assert.equal(good.subtotal_cents, Math.round(331200 * 10000 / 7000), 'Good keeps pricing from the template rate');
  assert.deepEqual(good.upgrades.map(u => [u.name, u.price_cents, u.cost_cents, u.default_on]), [['Ridge vent upgrade', 45000, 20000, true]]);
  assert.equal(better.min_rate_bp, 3000);
  assert.equal(x1.label, 'Metal accent'); assert.equal(x1.extra, true); assert.equal(x1.rate_bp, 4500); assert.equal(x1.min_rate_bp, 4000); assert.equal(x1.mode, 'line');
  assert.equal(x1.cost_cents, 336200); assert.equal(x1.subtotal_cents, Math.round(319200 / 0.55) + Math.round(12000 / 0.55) + Math.round(5000 / 0.55));
  assert.deepEqual(x1.upgrades.map(u => [u.name, u.price_cents]), [['Gutter guards', 120050]]);
  // the customer's selection adds the ticked upgrades (default on for the first one); sales tax at the option's rate
  const priced = optionTotals(good, { tax_rate_bp: 600 });
  const up = upgradeTotals(priced, null);
  assert.equal(up.upgrades_cents, 45000); assert.equal(up.upgrades_tax_cents, 2700); assert.equal(up.total_cents, priced.total_cents + 47700);
  // the template's own copy is never changed by pricing a proposal from it
  assert.deepEqual(t.option_defaults, d);
});

test('RX-w3-30: upgrades are validated by the proposal side, 20 per option, with ids and default on / off', () => {
  let d = { options: {} };
  d = addUpgradeEdit(d, 'better', { name: ' Ice shield upgrade ', price: '99.50', default_on: '0' });
  const u = d.options.better.upgrades[0];
  assert.equal(u.name, 'Ice shield upgrade'); assert.equal(u.price_cents, 9950); assert.equal(u.cost_cents, null); assert.equal(u.default_on, false); assert.match(u.id, /^u[a-z0-9]{6,}$/);
  assert.throws(() => addUpgradeEdit(d, 'better', { name: '', price: '1' }), e => e.statusCode === 400);
  assert.throws(() => addUpgradeEdit(d, 'better', { name: 'Free', price: '0' }), e => e.statusCode === 400);
  for (let i = 1; i < MAX_UPGRADES; i++) d = addUpgradeEdit(d, 'better', { name: `U${i}`, price: '1' });
  assert.equal(d.options.better.upgrades.length, MAX_UPGRADES);
  assert.throws(() => addUpgradeEdit(d, 'better', { name: 'one more', price: '1' }), e => e.statusCode === 400 && /at most/.test(e.message));
  // upgrades on a base option reach the seed without touching how the option prices
  const t = base({ option_defaults: d });
  const seed = seedEditsFromTemplate(t);
  assert.equal(seed.options.better.upgrades.length, MAX_UPGRADES);
  assert.equal(Object.keys(seed.options.better).length, 1, 'upgrades only: no mode, rate or profit type is invented');
  const plain = buildOption(base(), 'better', {}, items(), null, null);
  const withUp = buildOption(t, 'better', {}, items(), null, seed);
  assert.equal(withUp.subtotal_cents, plain.subtotal_cents); assert.equal(withUp.mode, 'share'); assert.equal(withUp.upgrades.length, MAX_UPGRADES);
});

test('RX-w3-32: a template option\'s Default % switched off leaves it without a default rate, like the proposal editor', () => {
  const t = base();
  const on = priceOption(t, 'good', {}, items());
  assert.equal(on.ready, true); assert.equal(on.price_cents, Math.round(331200 * 10000 / 7000));
  const off = priceOption({ ...t, options: { ...t.options, good: { ...t.options.good, default_on: false } } }, 'good', {}, items());
  assert.equal(off.ready, false); assert.equal(off.missing_rate, true); assert.equal(off.price_cents, null);
  const explicitOn = priceOption({ ...t, options: { ...t.options, good: { ...t.options.good, default_on: true } } }, 'good', {}, items());
  assert.deepEqual(strip(explicitOn), strip(on), 'default_on true changes nothing');
  // carried into a proposal: priced per line, no line follows a default rate, so the option waits for rates (the proposal editor's state)
  const withOff = base({ option_defaults: { options: { good: { default_on: false } } } });
  const seed = seedEditsFromTemplate(withOff);
  assert.deepEqual(seed, { options: { good: { default_on: false, mode: 'line', profit_type: 'margin' } } });
  const good = buildOption(withOff, 'good', {}, items(), null, seed);
  assert.equal(good.default_on, false); assert.equal(good.mode, 'line'); assert.equal(good.ready, false);
  assert.ok(good.incomplete.some(s => /no rate of its own/.test(s)));
  const better = buildOption(withOff, 'better', {}, items(), null, seed);
  assert.equal(better.ready, true, 'the other options are untouched');
  // a markup template option keeps its profit type when it goes per line
  const markup = base({ options: { ...base().options, good: { ...base().options.good, pricing: 'markup' } }, option_defaults: { options: { good: { default_on: false } } } });
  assert.equal(seedEditsFromTemplate(markup).options.good.profit_type, 'markup');
});

test('RX-w3-32: Minimum % per option and its switch, in the option\'s profit type; the template-wide minimum still applies when an option sets none', () => {
  const t = base(); // Good: margin 30 % -> effective margin 3000 bp
  const mk = (opt, tpl = {}) => priceOption({ ...t, ...tpl, options: { ...t.options, good: { ...t.options.good, ...opt } } }, 'good', {}, items());
  assert.equal(mk({}).below_min_margin, false);
  assert.equal(mk({ min_rate_bp: 4000 }).below_min_margin, true, 'own minimum 40 % margin, option sits at 30 %');
  assert.equal(mk({ min_rate_bp: 4000, min_on: false }).below_min_margin, false, 'Minimum off never flags');
  assert.equal(mk({ min_rate_bp: 2000 }).below_min_margin, false);
  assert.equal(mk({}, { min_margin_bp: 4000 }).below_min_margin, true, 'the template-wide minimum margin, as before');
  assert.equal(mk({ min_rate_bp: 2000 }, { min_margin_bp: 4000 }).below_min_margin, false, 'an option\'s own minimum replaces the template-wide one');
  assert.equal(mk({ min_on: false }, { min_margin_bp: 4000 }).below_min_margin, false, 'Minimum off ignores the template-wide minimum too');
});
test('RX-w3-32: markup minimum is compared as a markup on cost', () => {
  const t = base();
  const r = priceOption({ ...t, options: { ...t.options, good: { ...t.options.good, pricing: 'markup', rate_bp: 3000, min_rate_bp: 3500 } } }, 'good', {}, items());
  assert.equal(r.ready, true); assert.equal(r.price_cents, Math.round(331200 * 1.3));
  assert.equal(r.below_min_margin, true, '30 % markup is under the 35 % minimum markup');
  const ok = priceOption({ ...t, options: { ...t.options, good: { ...t.options.good, pricing: 'markup', rate_bp: 3000, min_rate_bp: 2500 } } }, 'good', {}, items());
  assert.equal(ok.below_min_margin, false);
});

test('RX-w3-32: the Minimum settings carry into a proposal and behave as the proposal editor\'s own (flag, switch off, own rate beats the template minimum)', () => {
  const t = base({ min_margin_bp: 5000, option_defaults: { options: { good: { min_rate_bp: 4000 }, better: { min_on: false } } } });
  const seed = seedEditsFromTemplate(t);
  assert.deepEqual(seed, { options: { good: { min_rate_bp: 4000 }, better: { min_on: false } } });
  const [good, better] = buildOptions(t, {}, items(), null, seed, 1).map(o => optionTotals(o, { tax_rate_bp: 0 }));
  assert.equal(good.min_rate_bp, 4000); assert.equal(good.below_min_margin, true, 'Good sits at 30 %, its own minimum is 40 %');
  assert.equal(better.min_on, false);
  const noOwn = buildOptions(base({ min_margin_bp: 5000 }), {}, items(), null, null, 1).map(o => optionTotals(o, { tax_rate_bp: 0 }));
  assert.equal(noOwn[1].below_min_margin, true, 'without the switch off, the template-wide 50 % minimum flags Better (35 %)');
  assert.equal(better.below_min_margin, false, 'with the switch off it does not, even under the template-wide 50 % minimum');
});

test('seed copies keep proposals independent: editing a seeded proposal option never edits the template defaults', () => {
  const d = addUpgradeEdit({ options: {} }, 'good', { name: 'Vent', price: '10' });
  const t = base({ option_defaults: d });
  const seed = seedEditsFromTemplate(t);
  seed.options.good.upgrades[0].name = 'Changed on the proposal';
  assert.equal(t.option_defaults.options.good.upgrades[0].name, 'Vent');
});

test('RX-w3-33: the template\'s estimate settings are stored only when they differ from the default, and a proposal inherits them', () => {
  assert.deepEqual(settingsOf(defaultsOf(null)), { show_line_subtotals: true, show_section_subtotals: true, multi_select: false, round_qty: true });
  assert.deepEqual(defaultsOf({ options: {}, settings: { show_line_subtotals: true, multi_select: true, round_qty: 'no', junk: false } }), { options: {}, settings: { multi_select: true } }, 'defaults, non-booleans and unknown names are dropped');
  const t = base({ option_defaults: { options: {}, settings: { show_line_subtotals: false, multi_select: true, round_qty: false } } });
  assert.deepEqual(settingsOf(t.option_defaults), { show_line_subtotals: false, show_section_subtotals: true, multi_select: true, round_qty: false });
  const seed = seedEditsFromTemplate(t);
  assert.deepEqual(seed, { options: {}, settings: { show_line_subtotals: false } }, 'the two proposal-page toggles go to option_edits.settings; multi_select and round_qty are read by createProposal');
  assert.deepEqual(editsOf(seed).settings, { show_line_subtotals: false });
  assert.deepEqual(strip(buildOptions(t, {}, items(), null, seed, 1)), strip(buildOptions(base(), {}, items(), null, null, 1)), 'settings never change a price');
  assert.equal(seedEditsFromTemplate(base({ option_defaults: { options: {}, settings: { show_line_subtotals: true } } })), null, 'a setting at its default seeds nothing');
  // an option edit that passes through the proposal functions keeps the settings only if the caller carries them (template-options.js does)
  const d = { options: {}, settings: { multi_select: true } };
  assert.deepEqual(addOptionEdit(d, base(), { label: 'Metal', copy_of: 'good' }).settings, { multi_select: true });
  assert.equal(removeOptionEdit(addOptionEdit(d, base(), { label: 'Metal', copy_of: 'good' }), 'x1').settings, undefined);
});
