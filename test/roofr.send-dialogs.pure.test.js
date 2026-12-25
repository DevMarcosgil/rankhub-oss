// test/roofr.send-dialogs.pure.test.js - Roofr L5 send dialogs, no database: the Cc list rules, the one-line subject, the typed message and
// its HTML button, and the Cc / Bcc screen's list helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanCopies, cleanSubject, composeTyped, htmlOf, fillFields, MAX_COPIES, KINDS } from '../src/field/send-dialog.js';
import { splitList, skippedNote } from '../src/crm/send-copies.js';

test('copies: lower case, no repeats, at most ten, a typo or a second header is refused', () => {
  assert.equal(MAX_COPIES, 10);
  assert.deepEqual(cleanCopies('A@Example.com, b@example.com;a@example.com', 'Cc'), ['a@example.com', 'b@example.com']);
  assert.deepEqual(cleanCopies('', 'Cc'), []); assert.deepEqual(cleanCopies(undefined, 'Cc'), []);
  assert.throws(() => cleanCopies('good@example.com, nope', 'Cc'), /Cc: "nope" is not an email address/);
  assert.throws(() => cleanCopies('a@example.com\nBcc: evil@example.com', 'Cc'), /not an email/);
  assert.throws(() => cleanCopies(Array.from({ length: 11 }, (_, i) => `p${i}@example.com`), 'Bcc'), /At most 10 Bcc/);
  assert.equal(cleanCopies(Array.from({ length: 10 }, (_, i) => `p${i}@example.com`), 'Cc').length, 10);
});
test('subject: one line, never empty, at most 200 characters', () => {
  assert.equal(cleanSubject('Hello\r\nBcc: x@example.com'), 'Hello Bcc: x@example.com');
  assert.throws(() => cleanSubject('  '), /Subject/);
  assert.throws(() => cleanSubject('x'.repeat(201)), /too long/);
});
test('typed message: fields filled, the link goes last under the button label, an HTML button copy, customer text escaped', () => {
  const v = { customer_name: '<b>Gil</b>', number: 'P-1', link: 'https://example.test/p/abc?a=1&b=2' };
  const m = composeTyped({ subject: 'Proposal @number', body: 'Hi @customer_name', buttonLabel: 'View it', values: v });
  assert.equal(m.subject, 'Proposal P-1'); assert.equal(m.text, 'Hi <b>Gil</b>\n\nView it:\nhttps://example.test/p/abc?a=1&b=2');
  assert.match(m.html, /Hi &lt;b&gt;Gil&lt;\/b&gt;/); assert.match(m.html, /href="https:\/\/example\.test\/p\/abc\?a=1&amp;b=2"/); assert.match(m.html, /data-cta>View it<\/a>/);
  const own = composeTyped({ subject: 's', body: 'Here: @link', values: v });
  assert.equal(own.html, ''); assert.equal(own.text, 'Here: https://example.test/p/abc?a=1&b=2');
  assert.equal(htmlOf('x', 'Go', 'javascript:alert(1)'), '', 'only an https address is ever a button address');
  assert.equal(fillFields('mail office@example.com @home @number', { number: '7' }), 'mail office@example.com @home 7');
});
test('kinds and the copy list helpers', () => {
  assert.deepEqual(Object.keys(KINDS).sort(), ['change_order', 'invoice', 'pdf_signer', 'proposal', 'work_order']);
  assert.equal(KINDS.change_order.system, 'doc_change_order'); assert.equal(KINDS.pdf_signer.system, 'doc_pdf_signer');
  assert.deepEqual(splitList('A@x.com, b@x.com;  c@x.com'), ['a@x.com', 'b@x.com', 'c@x.com']);
  assert.equal(skippedNote([]), ''); assert.match(skippedNote([{ address: 'a@x.com', why: 'opted out or unsubscribed' }]), /^Not copied: a@x\.com \(opted out/);
});
