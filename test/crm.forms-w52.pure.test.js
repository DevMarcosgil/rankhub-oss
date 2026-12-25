// GHL parity W5.2: pure rules for form analytics, notifications, the consent audit and the submissions export. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eventOf, summarize, periodDays, hasConsent, consentQuestion, parseNotifyList, fillTemplate, mailDrafts, submissionsCsv, csvCell, dayOf, MAX_NOTIFY } from '../src/crm/form-rules-w52.js';
import { validateSettings, SETTING_KEYS, BULK_KEYS } from '../src/crm/form-rules-w51.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const SID = 'a'.repeat(32);

test('eventOf takes only a page id, a known kind and a sane step', () => {
  assert.deepEqual(eventOf({ sid: SID, kind: 'view' }), { sid: SID, kind: 'view', step: 0 });
  assert.deepEqual(eventOf({ sid: SID, kind: 'step', step: 3 }), { sid: SID, kind: 'step', step: 3 });
  assert.equal(eventOf({ sid: SID, kind: 'step' }), null, 'a step event needs a step');
  assert.equal(eventOf({ sid: SID, kind: 'step', step: 0 }), null);
  assert.equal(eventOf({ sid: SID, kind: 'step', step: 31 }), null);
  assert.equal(eventOf({ sid: SID, kind: 'step', step: 1.5 }), null);
  assert.equal(eventOf({ sid: 'short', kind: 'view' }), null);
  assert.equal(eventOf({ sid: SID.toUpperCase(), kind: 'view' }), null);
  assert.equal(eventOf({ sid: SID, kind: 'submit' }), null, 'the page cannot claim a submit; only the server records that');
  assert.deepEqual(eventOf({ sid: SID, kind: 'submit' }, { serverSide: true }), { sid: SID, kind: 'submit', step: 0 }, 'the server itself may record a submit');
  assert.equal(eventOf({ sid: SID, kind: 'view; DROP TABLE x' }, { serverSide: true }), null);
  assert.equal(eventOf({ sid: SID, kind: 'view; DROP TABLE x' }), null);
  assert.equal(eventOf(null), null);
  assert.equal(eventOf('x'), null);
  // extra keys (a name, an email) are never carried
  assert.deepEqual(Object.keys(eventOf({ sid: SID, kind: 'view', email: 'a@example.com', name: 'A' })).sort(), ['kind', 'sid', 'step']);
});

test('summarize: rates, per-step reach and drop-off', () => {
  const r = summarize({ views: 200, starts: 120, submissions: 50, stepReach: { 2: 90, 3: 60 }, stepNumbers: [1, 2, 3], seconds: [30, 60, 90] });
  assert.equal(r.start_rate, 60); assert.equal(r.completion_rate, 25); assert.equal(r.finish_rate, 41.7);
  assert.equal(r.avg_seconds, 60); assert.equal(r.median_seconds, 60);
  assert.deepEqual(r.steps.map((s) => [s.step, s.reached, s.dropped]), [[1, 200, 0], [2, 90, 110], [3, 60, 30]]);
  assert.equal(r.steps[1].pct_of_views, 45); assert.equal(r.steps[1].drop_pct, 55);
});
test('summarize: no views gives n/a rates, never NaN or a divide by zero', () => {
  const r = summarize({});
  assert.equal(r.completion_rate, null); assert.equal(r.start_rate, null); assert.equal(r.avg_seconds, null); assert.deepEqual(r.steps, []);
  const one = summarize({ views: 0, stepNumbers: [1, 2] });
  assert.equal(one.steps[0].pct_of_views, null);
});
test('summarize: a later step can never beat the one before it, and absurd durations are dropped', () => {
  const r = summarize({ views: 10, stepReach: { 2: 50, 3: 70 }, stepNumbers: [1, 2, 3], seconds: [10, -5, 999999, NaN, 20] });
  assert.deepEqual(r.steps.map((s) => s.reached), [10, 10, 10]);
  assert.equal(r.avg_seconds, 15);
});
test('periodDays accepts 1 to 365 and falls back to 30', () => {
  assert.equal(periodDays('7'), 7); assert.equal(periodDays(365), 365);
  for (const bad of [0, 366, 'x', 2.5, undefined, null, -3]) assert.equal(periodDays(bad), 30, String(bad));
});

test('consent audit: a consent question or a tick box about consent counts; plain boxes do not', () => {
  assert.equal(hasConsent([{ key: 'a', label: 'A', type: 'text' }]), false);
  assert.equal(hasConsent([{ key: 'c', label: 'OK', type: 'consent' }]), true);
  assert.equal(hasConsent([{ key: 'c', label: 'I agree to the terms', type: 'checkbox' }]), true);
  assert.equal(hasConsent([{ key: 'c', label: 'Text me updates', type: 'checkbox' }]), true);
  assert.equal(hasConsent([{ key: 'c', label: 'Roof is leaking', type: 'checkbox' }]), false);
  assert.equal(hasConsent([{ key: 'c', label: 'I agree', type: 'text' }]), false, 'only a tick box or a consent question counts');
  assert.equal(hasConsent([]), false); assert.equal(hasConsent(null), false);
});
test('consentQuestion picks a free key and trims the wording', () => {
  assert.deepEqual(consentQuestion('  Contact me  ', ['name']), { key: 'consent', label: 'Contact me', type: 'consent', required: true });
  assert.equal(consentQuestion('', ['consent', 'consent_2']).key, 'consent_3');
  assert.ok(consentQuestion('', []).label.length > 10 && consentQuestion('', []).label.length <= 120);
  assert.equal(consentQuestion('x'.repeat(500), []).label.length, 120);
});

test('parseNotifyList: up to five valid addresses, no duplicates, strings or arrays', () => {
  assert.deepEqual(parseNotifyList('A@Example.com, b@example.com; a@example.com', fail), ['a@example.com', 'b@example.com']);
  assert.deepEqual(parseNotifyList(['x@example.com', ''], fail), ['x@example.com']);
  assert.deepEqual(parseNotifyList('   ', fail), []); assert.deepEqual(parseNotifyList(null, fail), []);
  assert.throws(() => parseNotifyList('not-an-email', fail), /not an email/);
  assert.throws(() => parseNotifyList('a@example.com, b@b', fail), /not an email/);
  assert.throws(() => parseNotifyList('x\r\nBcc: y@example.com', fail), /not an email/, 'a header-injection attempt is not an address');
  assert.throws(() => parseNotifyList(Array.from({ length: MAX_NOTIFY + 1 }, (_, i) => `u${i}@example.com`), fail), /up to 5/);
  assert.throws(() => parseNotifyList({ a: 1 }, fail), /list of addresses/);
});
test('fillTemplate fills only name, email and form', () => {
  assert.equal(fillTemplate('Hi {{name}} ({{ email }}) about {{form}} {{secret}}', { name: 'Ann', email: 'a@example.com', form: 'Quote', secret: 'x' }), 'Hi Ann (a@example.com) about Quote {{secret}}');
});
test('mailDrafts: notices for listed addresses, an auto-reply only when on, plain text, no header injection', () => {
  const fields = [{ key: 'msg', label: 'Message', type: 'textarea' }, { key: 'h', label: 'Hidden', type: 'hidden' }];
  assert.deepEqual(mailDrafts({}, { formTitle: 'F', name: 'A', email: 'a@example.com', answers: {}, fields }), []);
  const d = mailDrafts({ notify_emails: ['o@example.com', 'p@example.com'], autoreply_on: true, autoreply_subject: 'Thanks {{name}}', autoreply_body: 'Hi {{name}}' },
    { formTitle: 'Roof\r\nBcc: x@example.com', name: 'Ann\nB', email: 'Ann@Example.com', answers: { msg: 'Leak', h: 'secret' }, fields });
  assert.equal(d.length, 3);
  assert.deepEqual(d.map((x) => x.kind), ['notify', 'notify', 'autoreply']);
  assert.ok(d.every((x) => !/[\r\n]/.test(x.subject)), 'no line break in any subject');
  assert.match(d[0].body, /Message: Leak/); assert.doesNotMatch(d[0].body, /secret/, 'hidden questions are not mailed');
  assert.equal(d[2].to_email, 'ann@example.com'); assert.equal(d[2].subject, 'Thanks Ann B');
  const off = mailDrafts({ autoreply_on: false, autoreply_body: 'x' }, { formTitle: 'F', name: 'A', email: 'a@example.com' });
  assert.deepEqual(off, []);
});

test('submissions CSV guards formulas and quotes, with one column per question', () => {
  assert.equal(csvCell('=1+1'), "'=1+1"); assert.equal(csvCell('@SUM(A1)'), "'@SUM(A1)"); assert.equal(csvCell('-5'), "'-5"); assert.equal(csvCell('+1'), "'+1");
  assert.equal(csvCell('a,b'), '"a,b"'); assert.equal(csvCell('say "hi"'), '"say ""hi"""'); assert.equal(csvCell(null), '');
  const csv = submissionsCsv([
    { created_at: new Date('2026-11-01T10:00:00Z'), title: 'Quote', name: '=cmd|x', email: 'a@example.com', score: 7, result_title: 'Replace', outcome: null, answers: { roof: 'Shingle', extras: ['Gutters', 'Vents'], addr: { street: '1 Main', city: 'Richmond' } } },
    { created_at: new Date('2026-11-02T10:00:00Z'), title: 'Quote', name: 'B', email: 'b@example.com', score: null, answers: { roof: 'Metal', note: 'x, y' } },
  ], { roof: 'Roof type' });
  const lines = csv.split('\r\n');
  assert.equal(lines[0], 'submitted_at,form,name,email,score,result,outcome,Roof type,extras,addr,note');
  assert.match(lines[1], /^2026-11-01T10:00:00\.000Z,Quote,'=cmd\|x,a@example\.com,7,Replace,,Shingle,Gutters; Vents,street: 1 Main; city: Richmond,$/);
  assert.match(lines[2], /,Metal,,,"x, y"$/);
});
test('dayOf reads dates and Unix times, rejects junk', () => {
  assert.equal(dayOf('2026-11-30').toISOString(), '2026-11-30T00:00:00.000Z');
  assert.equal(dayOf('2026-11-30', true).toISOString(), '2026-11-30T23:59:59.999Z');
  assert.equal(dayOf('2026-11-30T10:00:00Z').toISOString(), '2026-11-30T10:00:00.000Z');
  assert.equal(dayOf('1790000000').getUTCFullYear(), 2026); assert.equal(dayOf('1790000000000').getUTCFullYear(), 2026);
  assert.equal(dayOf(''), null); assert.equal(dayOf(null), null);
  for (const bad of ['yesterday', '2026-13-45', '11/30/2026', "2026-11-30'; DROP"]) assert.equal(dayOf(bad), undefined, bad);
});

test('settings: notification addresses and the auto-reply validate and persist; they are per form, never bulk', () => {
  assert.ok(SETTING_KEYS.includes('notify_emails') && SETTING_KEYS.includes('autoreply_body'));
  for (const k of ['notify_emails', 'autoreply_on', 'autoreply_subject', 'autoreply_body']) assert.ok(!BULK_KEYS.includes(k), `${k} is not a bulk key`);
  const s = validateSettings({ notify_emails: 'o@example.com, p@example.com', autoreply_on: '1', autoreply_subject: 'Hi\r\nthere', autoreply_body: 'Body' }, null, fail);
  assert.deepEqual(s.notify_emails, ['o@example.com', 'p@example.com']); assert.equal(s.autoreply_on, true); assert.equal(s.autoreply_subject, 'Hi there');
  assert.throws(() => validateSettings({ notify_emails: 'nope' }, null, fail), /not an email/);
  // kept when not sent, cleared when blank
  const again = validateSettings({ theme: 'dark' }, s, fail); assert.deepEqual(again.notify_emails, s.notify_emails);
  assert.deepEqual(validateSettings({ notify_emails: ' ' }, s, fail).notify_emails, []);
});
