// test/roofr.goodleap-sms.pure.test.js - GoodLeap + SMS (owner order Nov 29 2026): the pure pieces - the Offer
// financing setting's parse and defaults, the financing line's wording, the invoice text, and the text dialog's
// body composer (fields filled, the link last and never duplicated). No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settingsOf, SETTING_DEFAULTS, FINANCING_NOTE, financingNote } from '../src/field/line-edits.js';
import { composeDocText } from '../src/crm/doc-email.js';
import { composeTextBody } from '../src/field/send-dialog.js';

test('offer_financing setting: off by default, on only when stored true', () => {
  assert.equal(SETTING_DEFAULTS.offer_financing, false);
  assert.equal(settingsOf(null).offer_financing, false);
  assert.equal(settingsOf({}).offer_financing, false);
  assert.equal(settingsOf({ settings: { offer_financing: 1 } }).offer_financing, false, 'only a stored boolean true turns it on');
  assert.equal(settingsOf({ settings: { offer_financing: true } }).offer_financing, true);
  assert.equal(settingsOf({ settings: { offer_financing: false } }).offer_financing, false);
});

test('the financing line names GoodLeap and promises no rate, term or approval', () => {
  assert.equal(financingNote(), FINANCING_NOTE);
  assert.match(FINANCING_NOTE, /GoodLeap/);
  assert.doesNotMatch(FINANCING_NOTE, /%|APR|month|approv\w* rate/i);
});

test('composeDocText send_invoice: balance due, due date, the link last', () => {
  const doc = { id: 7, number: 'INV-1042', total_cents: 25000, paid_cents: 5000, credited_cents: 0, due_date: '2030-01-01' };
  const text = composeDocText({ kind: 'send_invoice', doc, contact: { name: 'Ivy Invoice' }, business: 'Brand', link: 'https://x.example/d/abc' });
  assert.match(text, /^Ivy, invoice INV-1042 from Brand has a balance of \$200\.00, due 2030-01-01\. View and pay here: https:\/\/x\.example\/d\/abc$/);
  const paid = composeDocText({ kind: 'send_invoice', doc: { ...doc, paid_cents: 25000, due_date: null }, contact: { name: '' }, business: '', link: 'L' });
  assert.match(paid, /^Hello, invoice INV-1042 has a balance of \$0\.00\. View and pay here: L$/);
});

test('composeDocText: proposals unchanged, other kinds refused', () => {
  const text = composeDocText({ kind: 'send_proposal', doc: { id: 3, number: 'P-0001' }, contact: { name: 'Dana Doe' }, business: 'Brand', link: 'L' });
  assert.equal(text, 'Dana, your proposal P-0001 from Brand is ready. Review the options, choose one and sign here: L');
  assert.throws(() => composeDocText({ kind: 'send_receipt', doc: { id: 1 }, contact: {}, link: 'L' }), /Only proposals and invoices are sent by text/);
});

test('composeTextBody: fields filled, the link appended once on its own line', () => {
  const values = { customer_name: 'Dana', number: 'P-0001', link: 'https://x.example/p/abc' };
  assert.equal(composeTextBody({ body: 'Hi @customer_name, proposal @number is ready', values }), 'Hi Dana, proposal P-0001 is ready\nhttps://x.example/p/abc');
  assert.equal(composeTextBody({ body: 'See it here: https://x.example/p/abc', values }), 'See it here: https://x.example/p/abc', 'a link already in the text is not duplicated');
  assert.equal(composeTextBody({ body: '  Plain text, no fields  ', values: { link: '' } }), 'Plain text, no fields');
  assert.equal(composeTextBody({ body: '', values }), '', 'an empty body stays empty (the caller falls back to the default text)');
  assert.equal(composeTextBody({ body: 'Mail me at dana@example.com about @number', values }), 'Mail me at dana@example.com about P-0001\nhttps://x.example/p/abc', 'an email address is not a field');
});
