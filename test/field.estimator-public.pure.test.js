// test/field.estimator-public.pure.test.js — the pure rules of the public Instant Estimator results and the owner settings
// (migration 328, Roofr parity lane G, rows RX-w7-09..21). No database. Fixture prices are made-up numbers used only to test
// arithmetic: no price exists anywhere in the code. Fixtures that must fail are marked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ejs from 'ejs';
import {
  pitchFactor, roofFromFootprint, roofNumbers, widenRange, stepRound, monthlyPaymentCents, buildCards, parseMaterialsForm,
  QUESTIONS, parseQuestionSet, cleanQuestionSet, readAnswers, checkContact, safeUrl, funnelOf, shareKit, BAND_KEYS,
} from '../src/field/estimator-pages.js';
import { centsOfDollars } from '../src/field/estimator-core.js';

const MAT = { name: 'Architectural shingle', description: 'Laminated shingle.', low_low_cents: 40000, low_high_cents: 50000, medium_low_cents: 45000, medium_high_cents: 55000, steep_low_cents: null, steep_high_cents: null, flat_low_cents: null, flat_high_cents: null, story_cents_per_sq: 5000 };

test('RX-w7-15 pitch factor is the slope hypotenuse; a footprint becomes roof area for the picked slope', () => {
  assert.equal(pitchFactor(0), 1);
  assert.equal(Math.round(pitchFactor(9) * 1000) / 1000, 1.25);
  assert.deepEqual(roofFromFootprint(1000, 'flat'), { area_sqft: 1000, factor: 1, footprint_sqft: 1000 });
  assert.equal(roofFromFootprint(1000, 'medium').area_sqft, Math.round(1000 * Math.sqrt(1.25)));
  assert.throws(() => pitchFactor(-1), /pitch/);
  assert.throws(() => roofFromFootprint(50, 'low'), /square feet/);          // must fail: below the floor
  assert.throws(() => roofFromFootprint(1500, ''), /steep/);                 // must fail: no slope picked
});

test('RX-w7-19 roof by the numbers states area, squares, slope and where the area came from', () => {
  const r = roofNumbers({ area_sqft: 2150.4, band: 'medium', source: 'typed' });
  assert.equal(r.sqft, 2150); assert.equal(r.squares, 21.5); assert.match(r.slope, /Medium/); assert.match(r.source, /floor area you typed/);
  assert.match(roofNumbers({ area_sqft: 2000, band: 'low', source: 'measure' }).source, /measured/);
  assert.equal(roofNumbers({ area_sqft: 0, band: 'low' }), null);
});

test('RX-w7-10 the range widens by the owner percents and rounds outward to $500 / $1,000 steps', () => {
  assert.deepEqual(widenRange(1000000, 1200000, 0, 0), { low_cents: 1000000, high_cents: 1200000 });
  assert.deepEqual(widenRange(1000000, 1200000, 10, 5), { low_cents: 900000, high_cents: 1260000 });
  assert.deepEqual(stepRound({ low_cents: 1348200, high_cents: 1611100 }, 'step'), { low_cents: 1300000, high_cents: 1650000 });   // $13,482 -> 13,000 ; $16,111 -> 16,500
  assert.deepEqual(stepRound({ low_cents: 3012300, high_cents: 3299900 }, 'step'), { low_cents: 3000000, high_cents: 3300000 });   // $1,000 steps from $25,000
  const exact = { low_cents: 1348200, high_cents: 1611100 };
  assert.equal(stepRound(exact, 'exact'), exact);
  const s = stepRound(exact, 'step');
  assert.ok(s.low_cents <= exact.low_cents && s.high_cents >= exact.high_cents, 'a rounded range always holds the arithmetic one');
  assert.throws(() => widenRange(1200000, 1000000), /whole cents/);        // must fail: high below low
  assert.throws(() => widenRange(1000000, 1200000, 60, 0), /percent/);     // must fail: too wide
});

test('RX-w7-11 monthly payment: level-payment formula in whole cents, zero rate divides evenly', () => {
  assert.equal(monthlyPaymentCents(1200000, 12, 0), 100000);
  const m = monthlyPaymentCents(1000000, 120, 600); // 6.00 % for 120 months: the standard 111.0205 per 1,000
  assert.ok(Math.abs(m - 11102) <= 1, `got ${m}`);
  assert.ok(Number.isInteger(m));
  assert.throws(() => monthlyPaymentCents(0, 12, 500), /above 0/);          // must fail
  assert.throws(() => monthlyPaymentCents(1000000, 0, 500), /months/);      // must fail
  assert.throws(() => monthlyPaymentCents(1000000, 12, 9000), /rate/);      // must fail
});

test('RX-w7-09 / 16 cards: one per material priced for the slope; multi-story surcharge; unpriced slope left out; financing added', () => {
  const one = buildCards({ materials: [MAT], areaSqft: 2000, band: 'medium', stories: '1' });
  assert.equal(one.length, 1);
  assert.deepEqual([one[0].low_cents, one[0].high_cents], [20 * 45000, 20 * 55000]);
  const two = buildCards({ materials: [MAT], areaSqft: 2000, band: 'medium', stories: '2' });
  assert.deepEqual([two[0].low_cents, two[0].high_cents], [20 * 50000, 20 * 60000]);     // +$50.00 a square each end
  assert.deepEqual(buildCards({ materials: [MAT], areaSqft: 2000, band: 'steep', stories: '1' }), []); // must fail: steep is not offered, so no card and no guess
  assert.deepEqual(buildCards({ materials: [MAT], areaSqft: 0, band: 'low' }), []);                     // must fail: no area, no card
  assert.deepEqual(buildCards({ materials: [{ ...MAT, low_low_cents: 50000, low_high_cents: 40000 }], areaSqft: 2000, band: 'low' }), []); // must fail: high below low
  const fin = buildCards({ materials: [MAT], areaSqft: 2000, band: 'low', rangeLowerPct: 10, rangeUpperPct: 10, rounding: 'step', financing: { on: true, months: 60, apr_bp: 700 } });
  assert.ok(fin[0].monthly_low_cents > 0 && fin[0].monthly_high_cents > fin[0].monthly_low_cents);
  assert.equal(fin[0].low_cents % 50000, 0);
  assert.equal(BAND_KEYS.includes('flat'), true);
});

test('RX-w7-09 materials form: dollars to cents, half-typed prices refused, blank rows skipped', () => {
  const ok = parseMaterialsForm({ m0_name: 'Metal', m0_description: 'Standing seam', m0_low_low: '700', m0_low_high: '900.50', m0_story: '25', m1_name: '', m2_name: 'Flat membrane', m2_flat_low: '600', m2_flat_high: '800', m2_active: '0' }, centsOfDollars);
  assert.equal(ok.length, 2);
  assert.deepEqual([ok[0].low_low_cents, ok[0].low_high_cents, ok[0].story_cents_per_sq, ok[0].medium_low_cents], [70000, 90050, 2500, null]);
  assert.equal(ok[1].active, false);
  assert.throws(() => parseMaterialsForm({ m0_name: 'Metal', m0_low_low: '700' }, centsOfDollars), /both a low and a high/);   // must fail
  assert.throws(() => parseMaterialsForm({ m0_name: 'Metal', m0_low_low: '900', m0_low_high: '700' }, centsOfDollars), /cannot be below/); // must fail
  assert.throws(() => parseMaterialsForm({ m0_name: 'Metal' }, centsOfDollars), /at least one slope/);                          // must fail
  assert.throws(() => parseMaterialsForm({ m0_low_low: '5', m0_low_high: '6' }, centsOfDollars), /name/);                       // must fail
});

test('RX-w7-12 typed questions: the owner picks and marks required; the homeowner answers are checked against the list', () => {
  assert.ok(QUESTIONS.length >= 10 && new Set(QUESTIONS.map((q) => q.key)).size === QUESTIONS.length);
  const set = parseQuestionSet({ qs_timeline: 'required', qs_roof_age: 'ask', qs_solar: '', qs_unknown: 'ask' });
  assert.deepEqual(set, [{ key: 'timeline', required: true }, { key: 'roof_age', required: false }]);
  assert.deepEqual(cleanQuestionSet(JSON.stringify([...set, { key: 'bogus' }, { key: 'timeline' }])), set);
  assert.deepEqual(cleanQuestionSet('not json'), []);
  const a = readAnswers(set, { qa_timeline: 'Within a month' });
  assert.deepEqual(a.map((x) => [x.key, x.answer]), [['timeline', 'Within a month']]);
  assert.throws(() => readAnswers(set, {}), /Please answer/);                          // must fail: required and blank
  assert.throws(() => readAnswers(set, { qa_timeline: 'Whenever' }), /pick one/);      // must fail: not in the list
});

test('RX-w7-17 contact step: phone-required, terms tick, optional text consent', () => {
  assert.deepEqual(checkContact({ phone: '' }), { terms_at: null, sms_consent: 0 });
  assert.throws(() => checkContact({ phone: '12', requirePhone: true }), /phone/);                                   // must fail
  assert.throws(() => checkContact({ phone: '8595550100', termsUrl: 'https://x.example/t', terms: undefined }), /terms/); // must fail
  const ok = checkContact({ phone: '8595550100', requirePhone: true, termsUrl: 'https://x.example/t', terms: '1', smsOn: true, sms: 'on' });
  assert.ok(ok.terms_at instanceof Date); assert.equal(ok.sms_consent, 1);
  assert.equal(checkContact({ phone: '', smsOn: false, sms: '1' }).sms_consent, 0, 'consent is kept only when the box was offered');
  assert.equal(safeUrl('https://pay.example/apply'), 'https://pay.example/apply');
  assert.equal(safeUrl('javascript:alert(1)'), '');                                                                   // must fail
  assert.equal(safeUrl('not a url'), '');
});

test('RX-w7-20 funnel: distinct visitors per step and the share that moved on; question answer counts', () => {
  const f = funnelOf([{ step: 'opened', n: 40 }, { step: 'results', n: 10 }, { step: 'proposal', n: 2 }, { step: 'q:timeline', n: 7 }, { step: 'q:roof_age', n: 9 }]);
  assert.deepEqual([f.opened, f.results, f.proposal, f.results_pct, f.proposal_pct], [40, 10, 2, 25, 20]);
  assert.deepEqual(f.questions.map((q) => q.key), ['roof_age', 'timeline']);
  assert.equal(funnelOf([]).results_pct, null);
});

test('RX-w7-21 share kit: three pieces of wording with the link in each, no price and no promise', () => {
  const kit = shareKit({ business: 'Acme Roofing', url: 'https://x.example/estimate/abc' });
  assert.equal(kit.length, 3);
  for (const k of kit) { assert.ok(k.text.includes('https://x.example/estimate/abc')); assert.doesNotMatch(k.text, /\$\d/); }
});

test('the public page and owner page templates compile and carry the new controls', () => {
  const pub = fs.readFileSync(new URL('../views/public/estimate.ejs', import.meta.url), 'utf8');
  const own = fs.readFileSync(new URL('../views/tools/field-estimator.ejs', import.meta.url), 'utf8');
  assert.doesNotThrow(() => ejs.compile(pub));
  assert.doesNotThrow(() => ejs.compile(own));
  for (const needle of ['name="terms"', 'name="sms"', 'est-blur', 'Request a free proposal', 'Your roof by the numbers', 'name="footprint"']) assert.ok(pub.includes(needle), needle);
  for (const needle of ["hidden('save-flow')", "hidden('save-materials')", 'Ready-to-use wording']) assert.ok(own.includes(needle), needle);
});

test('migration 328 is the only new migration, replay-safe and declares no charset or collation', () => {
  const dir = new URL('../migrations/', import.meta.url);
  const sql = fs.readFileSync(new URL('328_roofr_g_estimator_measure_pages.sql', dir), 'utf8');
  assert.doesNotMatch(sql, /charset|collat|utf8/i);
  assert.match(sql, /^-- resumable/);
  assert.ok(!fs.existsSync(new URL('327_roofr_g_estimator_measure_pages.sql', dir)));
});

test('no default price or dollar figure lives in the new estimator code, views or migration', () => {
  for (const f of ['src/field/estimator-pages.js', 'src/field/estimator.js', 'src/routes/estimator.js', 'src/tools/field-estimator.js', 'views/public/estimate.ejs', 'views/tools/field-estimator.ejs', 'migrations/328_roofr_g_estimator_measure_pages.sql']) {
    const text = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /\$\s?\d/, `${f} holds a dollar amount`);
    assert.doesNotMatch(text, /INSERT\s+INTO\s+field_estimator_(materials|prices)\s*\([^)]*\)\s*VALUES\s*\(\s*\d/is, `${f} seeds a price`);
  }
  assert.doesNotMatch(fs.readFileSync(new URL('../migrations/328_roofr_g_estimator_measure_pages.sql', import.meta.url), 'utf8'), /INSERT/i, 'the migration inserts nothing');
});
