// test/crm.forms-w51.pure.test.js - no database, no network. GHL parity W5.1: the safe formula parser, scoped custom CSS, settings, availability,
// one-question-per-slide, richer conditions, new question types, calculations, category (personality) results, disqualify routing, builder copy/reorder
// helpers, the prefill token and the new templates. These are the same functions the server and the public page run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, evaluate, run, refsOf, ExprError, MAX_LEN } from '../src/crm/form-expr.js';
import { sanitizeCss, SCOPE } from '../src/crm/form-css.js';
import * as R from '../src/crm/form-rules-w51.js';
import { validateRules, routeOf } from '../src/crm/form-logic.js';
import { validateFieldDefs, validateAnswers, scoreOf, quizResult, answerRoute, flatAnswer } from '../src/crm/store.js';
import { TEMPLATES } from '../src/crm/form-templates-w16.js';
import { termsFlag } from '../src/crm/workflow-filters.js';

const failer = (status, message) => { const e = new Error(message); e.status = status; throw e; };
const throwsMsg = (fn, rx) => assert.throws(fn, (e) => rx.test(e.message));
const form = (fields, extra = {}) => ({ fields: JSON.stringify(validateFieldDefs(fields)), logic: '[]', result_buckets: '[]', form_type: 'form', ...extra });

// ---------- GHL-701: the formula language ----------
test('formula: arithmetic, references, comparisons, functions', () => {
  assert.equal(run('2 + 3 * 4'), 14);
  assert.equal(run('(2 + 3) * 4'), 20);
  assert.equal(run('{rooms} * 150 + extras', { rooms: 3, extras: 25 }), 475);
  assert.equal(run('a >= 18 && b < 5', { a: 18, b: 4 }), 1);
  assert.equal(run('a >= 18 && b < 5', { a: 17, b: 4 }), 0);
  assert.equal(run('if(a > 2, 10, 20)', { a: 3 }), 10);
  assert.equal(run('round(10 / 3, 2)'), 3.33);
  assert.equal(run('min(4, 9, 2) + max(1, 7)'), 9);
  assert.equal(run('abs(-5) + floor(2.9) + ceil(2.1)'), 10);
  assert.equal(run('-(-3) + !0'), 4);
  assert.equal(run('10 % 4'), 2);
});
test('formula: division by zero is 0, missing and blank references read as 0, results are finite', () => {
  assert.equal(run('5 / 0'), 0);
  assert.equal(run('5 % 0'), 0);
  assert.equal(run('nothing + 1', {}), 1);
  assert.equal(run('x', { x: 'abc' }), 0);
  assert.equal(run(Array(20).fill('99999999999').join(' * ')), 0, 'an overflowing product is clamped to 0, never Infinity or NaN');
});
test('formula: no code can run - every host-reaching form is a parse error', () => {
  for (const evil of ['process.exit()', 'constructor', 'constructor.constructor("return 1")()', '__proto__', 'this', '[].map', 'a.b', 'eval("1")', 'Function("return 1")()', '`${1}`', '"x"', "'x'", 'a;b', 'a\nb', '1 ? 2 : 3', 'fetch(1)', 'a = 1', 'x => x', '${1}', 'window', '/* */ 1', '1e9', '0x10', '1..2', '{}', '{a.b}', '{A}', '()', 'a b', '1 +', 'if(1,2)', 'min()', 'round(1,2,3)']) {
    assert.equal(run(evil, {}), ['constructor', 'this', 'window'].includes(evil) ? 0 : null, `${evil}`);
  }
  // identifiers that look like host names are plain variables that read 0, never the host object
  assert.equal(run('constructor + 1', {}), 1);
  assert.equal(run('__proto__ + 1', {}), null, 'double underscore is not a name');
  assert.equal(run('hasOwnProperty + 1', {}), null, 'capital letters are not names');
  const vars = Object.create({ polluted: 9 });
  assert.equal(run('polluted', vars), 0, 'inherited properties are never read');
});
test('formula: length, token, depth and node caps', () => {
  assert.throws(() => parse('1+'.repeat(200) + '1'), ExprError);
  assert.throws(() => parse('a'.repeat(MAX_LEN + 1)), ExprError);
  assert.throws(() => parse('('.repeat(40) + '1' + ')'.repeat(40)), /nested too deeply/);
  assert.throws(() => parse('-'.repeat(40) + '1'), /nested too deeply/);
  assert.ok(parse('(((((1)))))'));
  assert.deepEqual([...refsOf(parse('a + {b} * min(c, 2)'))].sort(), ['a', 'b', 'c']);
  assert.equal(evaluate(parse('1'), undefined), 1);
});
test('formula: validateFormula only allows earlier questions', () => {
  assert.equal(R.validateFormula('a * 2', new Set(['a']), failer), 'a * 2');
  throwsMsg(() => R.validateFormula('b * 2', new Set(['a']), failer), /not an earlier question/);
  throwsMsg(() => R.validateFormula('', new Set(['a']), failer), /needs a formula/);
  throwsMsg(() => R.validateFormula('a +', new Set(['a']), failer), /ends too soon/);
});

// ---------- D-A4-076: custom CSS ----------
test('css: valid rules are rebuilt and scoped under the form card', () => {
  const r = sanitizeCss('/* c */ h1 { color: #112233; font-size: 22px } .btn, button { border-radius: 12px; }');
  assert.equal(r.error, undefined);
  assert.equal(r.css, `${SCOPE} h1{color:#112233;font-size:22px}\n${SCOPE} .btn,${SCOPE} button{border-radius:12px}`);
  assert.equal(sanitizeCss('body { background: #fff }').css, `${SCOPE}{background:#fff}`);
  assert.equal(sanitizeCss('').css, '');
  assert.equal(sanitizeCss('p{color:red}', { mobile: true }).css, `@media (max-width:600px){${SCOPE} p{color:red}}`);
});
test('css: a saved (already scoped) rule posted back is not scoped twice', () => {
  const once = sanitizeCss('h1{color:red} .btn,button{border-radius:4px}').css;
  assert.equal(sanitizeCss(once).css, once);
  assert.equal(sanitizeCss(sanitizeCss(once).css).css, once);
});
test('css: everything that could break out or load something is refused', () => {
  for (const evil of ['</style><script>alert(1)</script>', 'a{color:red}</style>', '@import "https://evil.example/x.css";', '@font-face{font-family:x}', 'a{background:url(https://evil.example/x.png)}', 'a{background:URL( "x" )}', 'a{width:expression(alert(1))}', 'a{background:javascript:alert(1)}', 'a{background:data:text/html,x}', 'a{behavior:url(x)}', 'a{-moz-binding:x}', 'a{position:fixed;top:0}', 'a{position : sticky}', 'a{content:"\\3c script"}', 'a{b:c} {d:e}', 'a{color:red', 'a{b{c:d}}', 'a{color}', 'a{1x:red}', 'a{color:red;;;}x', 'x'.repeat(7000), 'a>{color:red}b', 'a{background:image-set(x)}']) {
    const r = sanitizeCss(evil);
    assert.ok(r.error, `should refuse: ${evil.slice(0, 40)}`);
  }
  assert.ok(sanitizeCss('a{color:red;;}').css, 'empty declarations are harmless');
  assert.ok(!/[<>]/.test(sanitizeCss('a > b { color: red }').css.replace(/ > /g, '')), 'output never carries a tag opener');
});

// ---------- settings, availability, slides ----------
test('settings: validated, merged, unknown keys dropped, CSS goes through the sanitiser', () => {
  const s = R.validateSettings({ theme: 'dark', primary: '#1f6feb', progress_bar: '1', one_per_slide: true, css: 'h1{color:red}', image_url: 'https://example.com/a.png', image_layout: 'left', evil: 1 }, {}, failer);
  assert.deepEqual(Object.keys(s).sort(), ['css', 'image_layout', 'image_url', 'one_per_slide', 'primary', 'progress_bar', 'theme']);
  assert.equal(s.progress_bar, true);
  assert.match(s.css, /^\.rh-form-custom h1\{color:red\}$/);
  const merged = R.validateSettings({ save_progress: true }, s, failer);
  assert.equal(merged.theme, 'dark'); assert.equal(merged.save_progress, true);
  throwsMsg(() => R.validateSettings({ theme: 'neon' }, {}, failer), /Theme must be/);
  throwsMsg(() => R.validateSettings({ primary: 'red' }, {}, failer), /hex colour/);
  throwsMsg(() => R.validateSettings({ image_url: 'http://example.com/a.png' }, {}, failer), /https/);
  throwsMsg(() => R.validateSettings({ image_url: 'javascript:alert(1)' }, {}, failer), /https/);
  throwsMsg(() => R.validateSettings({ css: 'a{background:url(x)}' }, {}, failer), /url\(\)/);
  throwsMsg(() => R.validateSettings({ result_mode: 'median' }, {}, failer), /Result mode/);
  throwsMsg(() => R.validateSettings({ categories: [{ key: 'A b', title: 'x' }] }, {}, failer), /own key/);
  throwsMsg(() => R.validateSettings({ result_map: { score: 'Not A Key' } }, {}, failer), /custom field key/);
  assert.deepEqual(R.validateSettings({ result_map: { score: 'cf:quiz_score', result: 'quiz_result' } }, {}, failer).result_map, { score: 'quiz_score', result: 'quiz_result' });
  assert.deepEqual(R.parseSettings('not json'), {}); assert.deepEqual(R.parseSettings(null), {}); assert.deepEqual(R.parseSettings('[1]'), {});
});
test('availability: before opens, after closes, boundaries, custom messages (D-A4-075)', () => {
  const f = { opens_at: '2026-12-01T09:00:00Z', closes_at: '2026-12-10T09:00:00Z', settings: { message_before: 'Opens Dec 1', message_after: 'Closed, thanks' } };
  assert.deepEqual(R.availability(f, new Date('2026-11-30T23:59:59Z')), { open: false, phase: 'before', message: 'Opens Dec 1' });
  assert.deepEqual(R.availability(f, new Date('2026-12-01T09:00:00Z')), { open: true });
  assert.deepEqual(R.availability(f, new Date('2026-12-09T23:00:00Z')), { open: true });
  assert.deepEqual(R.availability(f, new Date('2026-12-10T09:00:00Z')), { open: false, phase: 'after', message: 'Closed, thanks' });
  assert.equal(R.availability({ opens_at: null, closes_at: null }).open, true);
  assert.equal(R.availability({ closes_at: '2020-01-01T00:00:00Z' }).message, 'This form is closed.');
  assert.equal(R.whenOf('2026-12-01T09:00', failer, 'x').toISOString(), '2026-12-01T09:00:00.000Z');
  assert.equal(R.whenOf('', failer, 'x'), null);
  throwsMsg(() => R.whenOf('tomorrow', failer, 'Opens at'), /Opens at must be/);
  throwsMsg(() => R.whenOf('2026-02-31T10:00', failer, 'Opens at'), /Opens at/);
});
test('one question per slide: each question its own step; a calculation rides the last slide (GHL-708)', () => {
  const fields = validateFieldDefs([{ key: 'a', label: 'A', type: 'text' }, { key: 'h', label: 'H', type: 'hidden' }, { key: 'c', label: 'C', type: 'calculation', formula: 'a' }, { key: 'b', label: 'B', type: 'text' }]);
  assert.deepEqual(R.effectiveFields(fields, { one_per_slide: true }).map((f) => [f.key, f.step]), [['a', 1], ['h', 1], ['c', 2], ['b', 2]]);
  assert.equal(R.effectiveFields(fields, {}), fields);
  const twelve = validateFieldDefs(Array.from({ length: 12 }, (_, i) => ({ key: `q${i}`, label: `Q${i}`, type: 'text' })));
  assert.equal(R.effectiveFields(twelve, { one_per_slide: true }).at(-1).step, 12, 'slides run past the 10 manual steps');
});

// ---------- questions: types, bounds, conditions ----------
test('new question types validate their definition', () => {
  const f = validateFieldDefs([
    { key: 'stars', label: 'Rate us', type: 'rating', max: 7, score: true },
    { key: 'when', label: 'When', type: 'time', min: '08:00', max: '17:30' },
    { key: 'dt', label: 'Date and time', type: 'datetime', min: '2026-01-01T08:00' },
    { key: 'pick', label: 'Pick', type: 'radio', options: ['A', 'B'], allow_other: true, messages: { A: 'Good choice', Z: 'dropped' } },
    { key: 'many', label: 'Many', type: 'multiselect', options: ['x|2', 'y|3'] },
    { key: 'qty', label: 'Qty', type: 'number', min: 1, max: '10' },
    { key: 'total', label: 'Total', type: 'calculation', formula: 'qty * 2', required: true },
    { key: 'ok', label: 'I agree to the terms', type: 'consent', required: true },
    { key: 'home', label: 'Address', type: 'address' }, { key: 'zone', label: 'Zone', type: 'timezone' }, { key: 'sig', label: 'Sign', type: 'signature' },
  ]);
  assert.equal(f[0].max, 7); assert.equal(f[0].score, true);
  assert.deepEqual([f[1].min, f[1].max], ['08:00', '17:30']);
  assert.deepEqual(f[3].messages, { A: 'Good choice' }); assert.equal(f[3].allow_other, true);
  assert.deepEqual(f[4].points, { x: 2, y: 3 }); assert.deepEqual(f[4].options, ['x', 'y']);
  assert.deepEqual([f[5].min, f[5].max], [1, 10]);
  assert.equal(f[6].required, false, 'a calculation is never asked'); assert.equal(f[6].formula, 'qty * 2');
  throwsMsg(() => validateFieldDefs([{ key: 'r', label: 'R', type: 'rating', max: 2 }]), /3 to 10/);
  throwsMsg(() => validateFieldDefs([{ key: 't', label: 'T', type: 'time', min: '25:00' }]), /not valid for a time/);
  throwsMsg(() => validateFieldDefs([{ key: 'n', label: 'N', type: 'number', min: 5, max: 1 }]), /minimum is after/);
  throwsMsg(() => validateFieldDefs([{ key: 'c', label: 'C', type: 'calculation', formula: 'later * 2' }, { key: 'later', label: 'L', type: 'number' }]), /not an earlier question/);
  throwsMsg(() => validateFieldDefs([{ key: 'c', label: 'C', type: 'calculation', formula: 'process.exit()' }]), /./);
  throwsMsg(() => validateFieldDefs([{ key: 'm', label: 'M', type: 'radio', options: [] }]), /1-30 choices/);
});
test('conditions: operators, expressions, and only earlier questions (GHL-700)', () => {
  const f = validateFieldDefs([
    { key: 'age', label: 'Age', type: 'number' },
    { key: 'kind', label: 'Kind', type: 'multiselect', options: ['a', 'b'] },
    { key: 'adult', label: 'Adult only', type: 'text', show_if: { key: 'age', op: 'gt', value: '17' } },
    { key: 'pick', label: 'Has b', type: 'text', show_if: { key: 'kind', value: 'b' } },
    { key: 'fx', label: 'Expr', type: 'text', show_if: { expr: 'age >= 18 && age < 65' } },
  ]);
  assert.deepEqual(f[2].show_if, { key: 'age', op: 'gt', value: '17' });
  assert.deepEqual(f[4].show_if, { expr: 'age >= 18 && age < 65' });
  assert.equal(R.conditionHolds(f[2].show_if, f, { age: 30 }), true);
  assert.equal(R.conditionHolds(f[2].show_if, f, { age: 10 }), false);
  assert.equal(R.conditionHolds(f[2].show_if, f, {}), false);
  assert.equal(R.conditionHolds(f[3].show_if, f, { kind: ['a', 'b'] }), true);
  assert.equal(R.conditionHolds(f[3].show_if, f, { kind: ['a'] }), false);
  assert.equal(R.conditionHolds(f[4].show_if, f, { age: 70 }), false);
  assert.equal(R.conditionHolds({ key: 'age', op: 'filled' }, f, { age: 3 }), true);
  assert.equal(R.conditionHolds({ key: 'age', op: 'empty' }, f, {}), true);
  assert.equal(R.conditionHolds({ key: 'kind', op: 'contains', value: 'A' }, f, { kind: ['abc'] }), true);
  assert.equal(R.conditionHolds(undefined, f, {}), true);
  throwsMsg(() => validateFieldDefs([{ key: 'a', label: 'A', type: 'text', show_if: { key: 'b', value: 'x' } }, { key: 'b', label: 'B', type: 'text' }]), /earlier question/);
  throwsMsg(() => validateFieldDefs([{ key: 'a', label: 'A', type: 'text' }, { key: 'b', label: 'B', type: 'text', show_if: { key: 'a', op: 'matches', value: 'x' } }]), /operator/);
  throwsMsg(() => validateFieldDefs([{ key: 'a', label: 'A', type: 'text' }, { key: 'b', label: 'B', type: 'text', show_if: { expr: 'later > 1' } }]), /not an earlier question/);
});

// ---------- answers: the server is authoritative ----------
test('answers: other option, multiselect, rating, bounds, date and time, timezone, signature, address', () => {
  const fm = form([
    { key: 'pick', label: 'Pick', type: 'select', options: ['A', 'B'], allow_other: true },
    { key: 'many', label: 'Many', type: 'multiselect', options: ['x', 'y'], allow_other: true },
    { key: 'stars', label: 'Stars', type: 'rating', max: 5 },
    { key: 'qty', label: 'Qty', type: 'number', min: 1, max: 10 },
    { key: 'dt', label: 'When', type: 'datetime', min: '2026-01-01T08:00', max: '2026-12-31T20:00' },
    { key: 'at', label: 'At', type: 'time', min: '08:00', max: '17:00' },
    { key: 'zone', label: 'Zone', type: 'timezone' }, { key: 'sig', label: 'Sign', type: 'signature' }, { key: 'home', label: 'Home', type: 'address' }, { key: 'ok', label: 'Consent', type: 'consent' },
  ]);
  const good = { pick: 'Other: Slate', many: ['x', 'Other: Tile'], stars: 4, qty: 3, dt: '2026-06-01T10:30', at: '09:15', zone: 'America/New_York', sig: 'Ann Lee', home: { street: '1 Main', city: 'Richmond', state: 'KY', zip: '40475' }, ok: true };
  assert.deepEqual(validateAnswers(fm, good), good);
  const bad = (patch, rx) => throwsMsg(() => validateAnswers(fm, { ...good, ...patch }), rx);
  bad({ pick: 'Slate' }, /Choose an available/);
  bad({ pick: 'Other: ' }, /Choose an available/);
  bad({ pick: `Other: ${'x'.repeat(121)}` }, /Choose an available/);
  bad({ many: ['x', 'x'] }, /Choose from/);
  bad({ many: ['z'] }, /Choose an available/);
  bad({ many: 'x' }, /Choose from/);
  bad({ stars: 6 }, /rating from 1 to 5/); bad({ stars: 0 }, /rating/); bad({ stars: 2.5 }, /rating/); bad({ stars: '4' }, /rating/);
  bad({ qty: 0 }, /at least 1/); bad({ qty: 11 }, /at most 10/); bad({ qty: '3' }, /must be a number/);
  bad({ dt: '2025-12-31T10:00' }, /on or after/); bad({ dt: '2027-01-01T10:00' }, /on or before/); bad({ dt: '2026-02-30T10:00' }, /valid date and time/);
  bad({ at: '07:59' }, /on or after/); bad({ at: '17:01' }, /on or before/); bad({ at: '9:15' }, /valid time/);
  bad({ zone: 'Mars/Olympus' }, /time zone/); bad({ zone: '../etc' }, /time zone/);
  bad({ sig: 'A' }, /typed as a signature/);
  bad({ home: { street: 'x', evil: 'y' } }, /must be an address/); bad({ home: 'a street' }, /must be an address/); bad({ home: { street: 'x'.repeat(121) } }, /must be an address/);
  bad({ ok: 'yes' }, /yes or no/);
  assert.throws(() => validateAnswers(fm, { nope: 1 }), /form changed/);
  const req = form([{ key: 'ok', label: 'Consent', type: 'consent', required: true }, { key: 'home', label: 'Address', type: 'address', required: true }]);
  throwsMsg(() => validateAnswers(req, { ok: false, home: { street: 'a', city: 'b', zip: '1' } }), /Consent is required/);
  throwsMsg(() => validateAnswers(req, { ok: true, home: { street: 'a' } }), /street, city and zip/);
  assert.deepEqual(validateAnswers(req, { ok: true, home: { street: 'a', city: 'b', zip: '1' } }), { ok: true, home: { street: 'a', city: 'b', zip: '1' } });
});
test('calculations are worked out by the server; a value from the visitor is ignored (GHL-701)', () => {
  const fm = form([
    { key: 'rooms', label: 'Rooms', type: 'number' },
    { key: 'extras', label: 'Extras', type: 'select', options: ['None|0', 'Gutters|40', 'Skylight|90'] },
    { key: 'total', label: 'Total', type: 'calculation', formula: '{rooms} * 100 + extras', score: true },
    { key: 'twice', label: 'Twice', type: 'calculation', formula: 'total * 2' },
  ], { form_type: 'quiz' });
  const a = validateAnswers(fm, { rooms: 3, extras: 'Gutters', total: 1, twice: 2 });
  assert.equal(a.total, 340); assert.equal(a.twice, 680);
  assert.equal(scoreOf(fm, a), 340 + 40, 'a scored calculation counts toward the quiz score, on top of the points of the choice');
  assert.equal(validateAnswers(fm, {}).total, 0);
  // hidden by a skip rule or condition, a question does not count toward a calculation as a stored answer, but the formula only reads what was given
  const cond = form([{ key: 'n', label: 'N', type: 'number' }, { key: 'big', label: 'Big', type: 'text', show_if: { expr: 'n > 5' } }]);
  assert.deepEqual(validateAnswers(cond, { n: 2, big: 'dropped' }), { n: 2 });
  assert.deepEqual(validateAnswers(cond, { n: 9, big: 'kept' }), { n: 9, big: 'kept' });
  // an expression condition can read a calculation
  const viaCalc = form([{ key: 'n', label: 'N', type: 'number' }, { key: 'dbl', label: 'D', type: 'calculation', formula: 'n * 2' }, { key: 'x', label: 'X', type: 'text', show_if: { expr: 'dbl >= 10' } }]);
  assert.equal('x' in validateAnswers(viaCalc, { n: 5, x: 'a' }), true);
  assert.equal('x' in validateAnswers(viaCalc, { n: 4, x: 'a' }), false);
});
test('scoring: radio, multi-choice and rating points all count (GHL-713)', () => {
  const fm = form([
    { key: 'a', label: 'A', type: 'radio', options: ['p|1', 'q|4'] }, { key: 'm', label: 'M', type: 'multiselect', options: ['x|2', 'y|3', 'z|5'] }, { key: 'r', label: 'R', type: 'rating', max: 5, score: true }, { key: 'plain', label: 'Plain', type: 'rating', max: 5 },
  ], { form_type: 'quiz', result_buckets: JSON.stringify([{ title: 'Low', min: 0, max: 9, message: '' }, { title: 'High', min: 10, max: 99, message: 'Nice' }]) });
  const a = validateAnswers(fm, { a: 'q', m: ['x', 'z'], r: 4, plain: 5 });
  assert.equal(scoreOf(fm, a), 4 + 2 + 5 + 4);
  assert.deepEqual(quizResult(fm, a), { score: 15, title: 'High', message: 'Nice' });
  assert.equal(quizResult({ ...fm, form_type: 'form' }, a), null);
});

// ---------- D-A4-082: categories and personality results ----------
test('quiz categories: highest and lowest category, tie goes to the first listed, total mode unchanged', () => {
  const cats = [{ key: 'classic', title: 'Classic', message: 'c' }, { key: 'metal', title: 'Metal', message: 'm' }];
  const fm = form([
    { key: 'a', label: 'A', type: 'radio', options: ['one', 'two'], cats: { one: { classic: 2 }, two: { metal: 3, classic: 1 }, ghost: { classic: 9 } } },
    { key: 'b', label: 'B', type: 'multiselect', options: ['x', 'y'], cats: { x: { metal: 1 }, y: { metal: 1, nope: 5 } } },
  ], { form_type: 'quiz', settings: { result_mode: 'highest', categories: cats }, result_buckets: JSON.stringify([{ title: 'Total', min: 0, max: 99, message: '' }]) });
  const r = quizResult(fm, validateAnswers(fm, { a: 'two', b: ['x', 'y'] }));
  assert.equal(r.title, 'Metal'); assert.equal(r.category, 'metal'); assert.deepEqual(r.category_scores, { classic: 1, metal: 5 });
  assert.equal(quizResult({ ...fm, settings: { result_mode: 'lowest', categories: cats } }, { a: 'two', b: ['x', 'y'] }).title, 'Classic');
  assert.equal(quizResult(fm, {}).title, 'Classic', 'a tie (0 to 0) goes to the first category');
  const tot = quizResult({ ...fm, settings: { result_mode: 'total', categories: cats } }, { a: 'one' });
  assert.equal(tot.title, 'Total'); assert.deepEqual(tot.category_scores, { classic: 2, metal: 0 });
  assert.equal(R.winningCategory([], {}, 'highest'), null);
  // a category key that is not a plain key is dropped, not stored
  assert.equal(validateFieldDefs([{ key: 'a', label: 'A', type: 'radio', options: ['one'], cats: { one: { 'Bad Key': 1, ok_key: 2 } } }])[0].cats.one['Bad Key'], undefined);
});

// ---------- GHL-700: disqualify ----------
test('skip rules can disqualify with a message; the walk stops there (GHL-700)', () => {
  const fm = form([{ key: 'own', label: 'Owner', type: 'radio', options: ['Yes', 'No'] }, { key: 'more', label: 'More', type: 'text', step: 2 }]);
  const rules = validateRules([{ from: 1, key: 'own', op: 'is', value: 'No', goto: 'disqualify', message: '  We only serve owners.  ' }], JSON.parse(fm.fields), failer);
  assert.deepEqual(rules, [{ from: 1, key: 'own', op: 'is', value: 'No', goto: 'disqualify', message: 'We only serve owners.' }]);
  const fields = JSON.parse(fm.fields);
  const no = routeOf(fields, rules, { own: 'No' });
  assert.deepEqual([...no.active], [1]); assert.equal(no.disqualified.message, 'We only serve owners.');
  const yes = routeOf(fields, rules, { own: 'Yes' });
  assert.deepEqual([...yes.active], [1, 2]); assert.equal(yes.disqualified, null);
  assert.equal(answerRoute({ ...fm, logic: JSON.stringify(rules) }, { own: 'No' }).disqualified.goto, 'disqualify');
  // a disqualified visitor is not asked step 2, so a required question there does not block them
  const req = form([{ key: 'own', label: 'Owner', type: 'radio', options: ['Yes', 'No'] }, { key: 'more', label: 'More', type: 'text', step: 2, required: true }], { logic: JSON.stringify(rules) });
  assert.deepEqual(validateAnswers(req, { own: 'No' }), { own: 'No' });
  throwsMsg(() => validateAnswers(req, { own: 'Yes' }), /More is required/);
});

// ---------- builder helpers ----------
test('builder: copy a question, copy a step (rules shift), reorder, question from a contact field', () => {
  const fields = validateFieldDefs([{ key: 'a', label: 'A', type: 'text', maps_to: 'contact.phone' }, { key: 'b', label: 'B', type: 'text', step: 2, show_if: { key: 'a', value: 'x' } }, { key: 'c', label: 'C', type: 'text', step: 3 }]);
  const q = R.cloneQuestionIn(fields, 'a', failer);
  assert.deepEqual(q.map((f) => f.key), ['a', 'a_copy', 'b', 'c']); assert.equal(q[1].label, 'A (copy)'); assert.equal(q[1].maps_to, undefined, 'a copy never writes the same contact field');
  assert.deepEqual(R.cloneQuestionIn(q, 'a', failer).map((f) => f.key), ['a', 'a_copy2', 'a_copy', 'b', 'c']);
  throwsMsg(() => R.cloneQuestionIn(fields, 'zzz', failer), /not found/);
  const rules = [{ from: 1, key: 'a', op: 'is', value: 'x', goto: 3 }, { from: 2, key: 'a', op: 'is', value: 'y', goto: 'end' }, { from: 3, key: 'c', op: 'is', value: 'z', goto: 'disqualify', message: 'm' }];
  const s = R.cloneStepIn(fields, rules, 2, failer);
  assert.deepEqual(s.fields.map((f) => [f.key, f.step || 1]), [['a', 1], ['b', 2], ['b_copy', 3], ['c', 4]]);
  assert.deepEqual(s.fields[2].show_if, { key: 'a', value: 'x' });
  assert.deepEqual(s.rules.map((r) => [r.from, r.goto]), [[1, 4], [2, 'end'], [4, 'disqualify']]);
  throwsMsg(() => R.cloneStepIn(fields, rules, 9, failer), /Step not found/);
  assert.deepEqual(R.reorderIn(fields, 'c,a,b', failer).map((f) => f.key), ['c', 'a', 'b']);
  assert.deepEqual(R.reorderIn(fields, ['b', 'c', 'a'], failer).map((f) => f.key), ['b', 'c', 'a']);
  for (const bad of ['a,b', 'a,b,b', 'a,b,x', '', 'a,b,c,c']) throwsMsg(() => R.reorderIn(fields, bad, failer), /every question once/);
  const taken = new Set(['email']);
  assert.deepEqual(R.questionFromCustomField({ field_key: 'roof_age', label: 'Roof age', field_type: 'number' }, taken), { key: 'roof_age', label: 'Roof age', type: 'number', required: false, maps_to: 'cf:roof_age' });
  assert.equal(R.questionFromCustomField({ field_key: 'email', label: 'E', field_type: 'text' }, taken).key, 'q_email', 'a reserved or taken key gets a prefix');
  assert.deepEqual(R.questionFromCustomField({ field_key: 'type', label: 'Type', field_type: 'select', options: ['A', 'B'] }, taken).options, ['A', 'B']);
  assert.equal(R.questionFromCustomField({ field_key: 'f', label: 'F', field_type: 'file' }, taken), null);
  // a made question passes the real validator
  assert.ok(validateFieldDefs([R.questionFromCustomField({ field_key: 'roof_age', label: 'Roof age', field_type: 'number' }, taken)]));
});

// ---------- misc ----------
test('a list or address answer reads as one line when it fills a single contact field', () => {
  assert.equal(flatAnswer(['a', 'b']), 'a, b');
  assert.equal(flatAnswer({ street: '1 Main', city: 'Richmond', state: '', zip: '40475' }), '1 Main, Richmond, 40475');
  assert.equal(flatAnswer('plain'), 'plain'); assert.equal(flatAnswer(7), 7);
});
test('terms flag: a consent question counts whatever its label says', () => {
  assert.equal(termsFlag([{ type: 'consent', label: 'Yes please', key: 'c' }], { c: true }), '1');
  assert.equal(termsFlag([{ type: 'consent', label: 'Yes please', key: 'c' }], { c: false }), '0');
  assert.equal(termsFlag([{ type: 'checkbox', label: 'I agree to the terms', key: 'c' }], { c: true }), '1');
  assert.equal(termsFlag([{ type: 'checkbox', label: 'Newsletter', key: 'c' }], { c: true }), '');
});
test('time zones: real IANA names only (D-A4-073)', () => {
  for (const ok of ['America/New_York', 'Europe/London', 'UTC', 'America/Argentina/Buenos_Aires']) assert.equal(R.validTimeZone(ok), true, ok);
  for (const no of ['', 'Mars/Olympus', 'America/', '../x', 'a'.repeat(80), 'GMT+9; drop', null, 7, 'America/New_York\n']) assert.equal(R.validTimeZone(no), false, String(no));
});
test('templates: every W5.1 lead quiz template passes the real validators', () => {
  for (const key of ['roof-style-personality-quiz', 'storm-damage-qualifier-quiz', 'roof-urgency-calculator-quiz']) {
    const t = TEMPLATES[key];
    assert.ok(t, key); assert.equal(t.kind, 'quiz');
    const fields = validateFieldDefs(t.fields);
    const settings = R.validateSettings(t.settings || {}, {}, failer);
    if (t.rules) validateRules(t.rules, R.effectiveFields(fields, settings), failer);
    // the whole text of a template carries no price, phone or URL
    assert.ok(!/\$\s?\d|https?:|\d{3}[-.\s]\d{4}/.test(JSON.stringify(t)), `${key} has no price, phone or URL`);
  }
  // the personality quiz has an answer path to every result
  const t = TEMPLATES['roof-style-personality-quiz'];
  const fm = { fields: JSON.stringify(validateFieldDefs(t.fields)), form_type: 'quiz', settings: R.validateSettings(t.settings, {}, failer), logic: '[]', result_buckets: '[]' };
  const titles = new Set([
    quizResult(fm, validateAnswers(fm, { style: 'Traditional house', years: 'Under 10 years', care: 'A yearly check is fine' })).title,
    quizResult(fm, validateAnswers(fm, { style: 'Modern or farmhouse', years: 'More than 20 years', care: 'As little as possible' })).title,
    quizResult(fm, validateAnswers(fm, { style: 'Flat or low roof, or an addition', years: '10 to 20 years', weather: ['Heavy rain or snow'] })).title,
  ]);
  assert.equal(titles.size, 3);
  // the calculator template: urgency = min(100, age*2 + leaks*10) scores into the bucket
  const u = TEMPLATES['roof-urgency-calculator-quiz'];
  const um = { fields: JSON.stringify(validateFieldDefs(u.fields)), form_type: 'quiz', settings: u.settings, logic: '[]', result_buckets: JSON.stringify(u.buckets) };
  assert.equal(quizResult(um, validateAnswers(um, { age: 5, leaks: 1 })).title, 'Low urgency');
  assert.equal(quizResult(um, validateAnswers(um, { age: 10, leaks: 2 })).title, 'Plan a visit');
  assert.equal(quizResult(um, validateAnswers(um, { age: 60, leaks: 5 })).title, 'Act soon');
  assert.equal(quizResult(um, validateAnswers(um, { age: 90, leaks: 9 })).score, 100, 'capped at 100');
  // the storm template disqualifies a renter before the other questions
  const sm = TEMPLATES['storm-damage-qualifier-quiz'];
  const smf = { fields: JSON.stringify(validateFieldDefs(sm.fields)), form_type: 'quiz', settings: sm.settings, logic: JSON.stringify(sm.rules), result_buckets: JSON.stringify(sm.buckets) };
  assert.equal(answerRoute(smf, { owner: 'No, I rent it' }).disqualified.message.length > 10, true);
  assert.equal(answerRoute(smf, { owner: 'Yes, I own it' }).disqualified, null);
});
