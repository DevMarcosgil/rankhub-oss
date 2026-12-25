// test/crm.forms-logic.pure.test.js — no database, no network. GHL lane 7: skip rules for multi-step surveys, quiz result
// ranges and the embed snippets. These are the same functions the server and the public page use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activeSteps, answerMatches, validateRules, validateBuckets, bucketOf } from '../src/crm/form-logic.js';
import { formIframeSnippet, formScriptSnippet, formLoaderJs, FORM_TOKEN_RE } from '../src/crm/form-embed.js';

const failer = (status, message) => { const e = new Error(message); e.status = status; throw e; };
const fields = [
  { key: 'roof', label: 'Roof', type: 'select', options: ['Shingle', 'Metal'] },
  { key: 'leak', label: 'Leak', type: 'checkbox', step: 2 },
  { key: 'where', label: 'Where', type: 'text', step: 3 },
  { key: 'notes', label: 'Notes', type: 'text', step: 4 },
];
const token = 'a'.repeat(64);

test('no rules: every step is reached', () => {
  assert.deepEqual([...activeSteps(fields, [], {})], [1, 2, 3, 4]);
});

test('a rule jumps forward over steps and the skipped steps are not active', () => {
  const rules = [{ from: 1, key: 'roof', op: 'is', value: 'Metal', goto: 4 }];
  assert.deepEqual([...activeSteps(fields, rules, { roof: 'Metal' })], [1, 4]);
  assert.deepEqual([...activeSteps(fields, rules, { roof: 'Shingle' })], [1, 2, 3, 4]);
});

test('goto end stops the survey; is_not inverts; the first matching rule wins', () => {
  const rules = [{ from: 2, key: 'leak', op: 'is', value: 'no', goto: 'end' }, { from: 2, key: 'leak', op: 'is', value: 'no', goto: 4 }];
  assert.deepEqual([...activeSteps(fields, rules, { leak: false })], [1, 2]);
  assert.deepEqual([...activeSteps(fields, rules, { leak: true })], [1, 2, 3, 4]);
  const inv = [{ from: 1, key: 'roof', op: 'is_not', value: 'Metal', goto: 3 }];
  assert.deepEqual([...activeSteps(fields, inv, { roof: 'Shingle' })], [1, 3, 4]);
  assert.deepEqual([...activeSteps(fields, inv, {})], [1, 3, 4], 'an unanswered question is "not Metal"');
});

test('a rule can never loop backward', () => {
  const evil = [{ from: 3, key: 'roof', op: 'is', value: 'Metal', goto: 1 }];
  assert.deepEqual([...activeSteps(fields, evil, { roof: 'Metal' })], [1, 2, 3, 4]);
});

test('answerMatches treats a checkbox as yes or no', () => {
  assert.equal(answerMatches(true, 'yes'), true); assert.equal(answerMatches(false, 'Yes'), false);
  assert.equal(answerMatches(5, '5'), true); assert.equal(answerMatches(undefined, ''), true);
});

test('validateRules refuses backward jumps, unknown steps, unknown questions and a question from a later step', () => {
  const ok = validateRules([{ from: 1, key: 'roof', op: 'is', value: 'Metal', goto: 3 }], fields, failer);
  assert.deepEqual(ok, [{ from: 1, key: 'roof', op: 'is', value: 'Metal', goto: 3 }]);
  assert.throws(() => validateRules([{ from: 3, key: 'roof', goto: 2 }], fields, failer), /forward/);
  assert.throws(() => validateRules([{ from: 1, key: 'roof', goto: 9 }], fields, failer), /forward/);
  assert.throws(() => validateRules([{ from: 1, key: 'nope', goto: 2 }], fields, failer), /own step or an earlier/);
  assert.throws(() => validateRules([{ from: 1, key: 'where', goto: 2 }], fields, failer), /own step or an earlier/);
  assert.throws(() => validateRules([{ from: 7, key: 'roof', goto: 'end' }], fields, failer), /has questions/);
  assert.throws(() => validateRules('{bad json', fields, failer), /valid JSON/);
  assert.throws(() => validateRules(Array.from({ length: 31 }, () => ({ from: 1, key: 'roof', goto: 2 })), fields, failer), /up to 30/);
  assert.deepEqual(validateRules(undefined, fields, failer), []);
});

test('quiz buckets: sorted, whole numbers, no overlap, score lookup', () => {
  const b = validateBuckets([{ title: 'Ready', min: 8, max: 20, message: 'Looks good' }, { title: 'Needs work', min: 0, max: 7 }], failer);
  assert.deepEqual(b.map(x => x.title), ['Needs work', 'Ready']);
  assert.equal(bucketOf(b, 0).title, 'Needs work'); assert.equal(bucketOf(b, 7).title, 'Needs work');
  assert.equal(bucketOf(b, 8).title, 'Ready'); assert.equal(bucketOf(b, 21), null); assert.equal(bucketOf(b, null), null);
  assert.throws(() => validateBuckets([{ title: 'A', min: 0, max: 5 }, { title: 'B', min: 5, max: 9 }], failer), /overlap/);
  assert.throws(() => validateBuckets([{ title: 'A', min: 5, max: 1 }], failer), /lowest first/);
  assert.throws(() => validateBuckets([{ title: 'A', min: 0.5, max: 1 }], failer), /whole-number/);
  assert.throws(() => validateBuckets([{ title: '', min: 0, max: 1 }], failer), /title/);
  assert.throws(() => validateBuckets(Array.from({ length: 11 }, (_, i) => ({ title: 'x' + i, min: i * 2, max: i * 2 + 1 })), failer), /up to 10/);
});

test('embed snippets: valid token only, escaped attributes, loader is bound to its own token', () => {
  assert.ok(FORM_TOKEN_RE.test(token));
  const i = formIframeSnippet('https://ops.example.com', token, 'Roof "quote" <b>');
  assert.ok(i.startsWith(`<iframe src="https://ops.example.com/f/${token}?embed=1"`));
  assert.ok(!i.includes('<b>') && i.includes('&quot;quote&quot;'));
  assert.match(i, /sandbox="allow-forms allow-scripts allow-same-origin allow-popups"/);
  assert.equal(formScriptSnippet('https://ops.example.com', token), `<script src="https://ops.example.com/f/${token}/embed.js" async></script>`);
  assert.throws(() => formIframeSnippet('https://x.test', 'short'), /valid form token/);
  assert.throws(() => formLoaderJs('../../etc'), /valid form token/);
  const js = formLoaderJs(token);
  assert.ok(js.includes(`/f/${token}?embed=1`) && js.includes('rhFormHeight') && js.includes('e.origin!==o'));
  assert.doesNotThrow(() => new Function(js));
});
