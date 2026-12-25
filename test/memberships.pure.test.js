// GHL parity wave 2, lane 10: the pure rules of the memberships area (no database): drip, levels, quiz grading and validation,
// certificate words and codes, links, settings colours. A rule that cannot fail is not a rule, so each has a failing side.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  availableAt, isOpen, levelFor, LEVEL_POINTS, validateQuestions, gradeQuiz, mergeWords, newCredentialCode, CODE_RE, LINK_RE, linkExpiry,
  httpsUrl, colorOf, optDay, optInt, clip, paragraphs,
} from '../src/memberships/util.js';
import { MEMBERSHIP_TRIGGERS, MEMBERSHIP_FILTERS, MEMBERSHIP_ACTIONS, MEMBERSHIP_FIELDS, MEMBERSHIP_REQUIRED } from '../src/memberships/workflow.js';
import { manifestFor, iconSvg } from '../src/memberships/pwa.js';

const throwsStatus = (fn, status = 400) => assert.throws(fn, (e) => e.crm === true && e.statusCode === status);

test('drip: no rule opens at once; days count from access; the later of several rules wins', () => {
  const at = new Date('2026-03-01T00:00:00Z');
  assert.equal(availableAt([{}, {}], at).getTime(), at.getTime());
  assert.equal(availableAt([{ days: 2 }], at).toISOString(), '2026-03-03T00:00:00.000Z');
  assert.equal(availableAt([{ days: 2 }, { on: '2026-03-10' }], at).toISOString().slice(0, 10), '2026-03-10');
  assert.equal(availableAt([{ days: 20 }, { on: '2026-03-10' }], at).toISOString().slice(0, 10), '2026-03-21');
  assert.equal(isOpen([{ days: 2 }], at, new Date('2026-03-02T23:59:59Z')), false);
  assert.equal(isOpen([{ days: 2 }], at, new Date('2026-03-03T00:00:00Z')), true);
});

test('levels: 1 to 9 from the point table, never below 1 or above 9', () => {
  assert.equal(levelFor(0), 1);
  assert.equal(levelFor(LEVEL_POINTS[1] - 1), 1);
  assert.equal(levelFor(LEVEL_POINTS[1]), 2);
  assert.equal(levelFor(LEVEL_POINTS[8]), 9);
  assert.equal(levelFor(1e9), 9);
});

const QS = [
  { key: 'a', type: 'choice', label: 'one', options: ['x', 'y'], correct: [1], points: 2 },
  { key: 'b', type: 'multi', label: 'two', options: ['x', 'y', 'z'], correct: [0, 2] },
  { key: 'c', type: 'truefalse', label: 'three', correct: [0] },
];
test('quiz grading is right-or-wrong, order-free for multi answers, and a missing answer is wrong', () => {
  const qs = validateQuestions(QS);
  assert.deepEqual(qs[2].options, ['True', 'False']);
  assert.equal(gradeQuiz(qs, { a: 1, b: [2, 0], c: 0 }, 70).score_pct, 100);
  const part = gradeQuiz(qs, { a: 1, b: [0], c: 0 }, 70); // 2 + 0 + 1 of 4
  assert.equal(part.score_pct, 75); assert.equal(part.passed, true);
  assert.equal(gradeQuiz(qs, { a: 1 }, 80).passed, false);
  assert.equal(gradeQuiz(qs, null, 1).score_pct, 0);
  assert.equal(gradeQuiz(qs, { a: '1', b: ['0', '2'], c: '0' }, 70).score_pct, 100, 'form values arrive as strings');
  assert.equal(gradeQuiz(qs, { a: 1, b: [0, 1, 2], c: 0 }, 70).marks[1].right, false, 'an extra pick is wrong');
});

test('quiz questions: every bad shape is refused', () => {
  throwsStatus(() => validateQuestions([]));
  throwsStatus(() => validateQuestions('{'));
  throwsStatus(() => validateQuestions([{ key: 'a', type: 'choice', label: 'x', options: ['x', 'y'] }]));
  throwsStatus(() => validateQuestions([{ key: 'a', type: 'choice', label: 'x', options: ['x'], correct: [0] }]));
  throwsStatus(() => validateQuestions([{ key: 'a', type: 'choice', label: 'x', options: ['x', 'y'], correct: [0, 1] }]));
  throwsStatus(() => validateQuestions([{ key: 'a', type: 'choice', label: 'x', options: ['x', 'y'], correct: [2] }]));
  throwsStatus(() => validateQuestions([{ key: 'a', type: 'essay', label: 'x', options: ['x', 'y'], correct: [0] }]));
  throwsStatus(() => validateQuestions([{ key: 'A!', type: 'choice', label: 'x', options: ['x', 'y'], correct: [0] }]));
  throwsStatus(() => validateQuestions([QS[0], QS[0]]));
  throwsStatus(() => validateQuestions([{ ...QS[0], points: 0 }]));
});

test('certificate words and codes', () => {
  assert.equal(mergeWords('{{member}} did {{ course }} on {{date}} {{other}}', { member: 'Lee', course: 'C', date: 'D' }), 'Lee did C on D {{other}}');
  const codes = new Set(Array.from({ length: 200 }, newCredentialCode));
  assert.equal(codes.size, 200);
  for (const c of codes) assert.match(c, CODE_RE);
  assert.ok(!CODE_RE.test('abcdabcdabcdabcd') && !CODE_RE.test('0000000000000000'));
});

test('login links: shape and life', () => {
  assert.ok(LINK_RE.test('a'.repeat(32)) && !LINK_RE.test('A'.repeat(32)) && !LINK_RE.test('a'.repeat(31)));
  const now = new Date('2026-01-01T00:00:00Z');
  assert.equal(linkExpiry(30, now).toISOString().slice(0, 10), '2026-01-31');
  throwsStatus(() => linkExpiry(0, now)); throwsStatus(() => linkExpiry(181, now)); throwsStatus(() => linkExpiry('x', now));
});

test('input rules: https only, colours, days, whole numbers, text length', () => {
  assert.equal(httpsUrl(''), null);
  assert.equal(httpsUrl('https://example.com/a'), 'https://example.com/a');
  for (const u of ['http://example.com', 'javascript:alert(1)', 'https://u:p@example.com', 'ftp://x.y', 'nonsense']) throwsStatus(() => httpsUrl(u));
  throwsStatus(() => httpsUrl('', 'Link', { optional: false }));
  assert.equal(colorOf('#AABBCC'), '#aabbcc'); assert.equal(colorOf(''), '#1f3a5f');
  throwsStatus(() => colorOf('red')); throwsStatus(() => colorOf('#fff'));
  assert.equal(optDay('2026-02-28'), '2026-02-28'); throwsStatus(() => optDay('2026-02-30')); throwsStatus(() => optDay('x'));
  assert.equal(optInt('', 'n'), null); assert.equal(optInt('5', 'n'), 5); throwsStatus(() => optInt('1.5', 'n')); throwsStatus(() => optInt('-1', 'n'));
  assert.equal(clip('  hi  ', 5), 'hi'); throwsStatus(() => clip('toolong', 3)); throwsStatus(() => clip('', 3, 'X', { min: 1 }));
  assert.deepEqual(paragraphs('a\n\n\nb\n\n'), ['a', 'b']);
});

test('workflow tables: every trigger has a filter list, every action has fields and required fields', () => {
  for (const t of MEMBERSHIP_TRIGGERS) assert.ok(Array.isArray(MEMBERSHIP_FILTERS[t]), t);
  for (const a of MEMBERSHIP_ACTIONS) { assert.ok(MEMBERSHIP_FIELDS[a].length === 1, a); assert.deepEqual(MEMBERSHIP_REQUIRED[a], [MEMBERSHIP_FIELDS[a][0][0]]); }
  assert.equal(MEMBERSHIP_TRIGGERS.length, 18); assert.equal(MEMBERSHIP_ACTIONS.length, 6);
});

test('install manifest and icon use the project name and colour, and escape the initial', () => {
  const m = manifestFor({ portal_name: 'Acme Academy', accent: '#112233' }, '/share/member/x');
  assert.equal(m.name, 'Acme Academy'); assert.equal(m.theme_color, '#112233'); assert.equal(m.scope, '/share/member/x/');
  assert.equal(manifestFor({}, '/b').name, 'Member area');
  assert.ok(iconSvg({ portal_name: '<script>', accent: '#112233' }).includes('&lt;'));
  assert.ok(iconSvg({ portal_name: 'x', accent: 'javascript:' }).includes('#1f3a5f'));
});
