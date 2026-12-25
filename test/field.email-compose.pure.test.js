// test/field.email-compose.pure.test.js - Roofr walk lane L4 (RX-w4-15, 41), no database: dynamic fields, CC, the built message.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fillFields, ccOf, buildEmail, FIELDS, MAX_CC } from '../src/field/email-compose.js';

test('fields: known @fields are filled, an email address or an unknown @word is left alone', () => {
  const v = { customer_name: 'Gil', number: 'INV-7', amount_due: '$100.00', business: 'Acme Roofing' };
  assert.equal(fillFields('Hello @customer_name, @number is @amount_due from @business.', v), 'Hello Gil, INV-7 is $100.00 from Acme Roofing.');
  assert.equal(fillFields('Write to office@example.com or @home', v), 'Write to office@example.com or @home');
  assert.equal(fillFields('@customer_name', v), 'Gil', 'at the very start');
  assert.equal(fillFields('Due @due_date', {}), 'Due ', 'a known field with no value is blank, never the word undefined');
  assert.ok(FIELDS.includes('link') && FIELDS.includes('crew_lead_name'));
});
test('cc: lower case, no repeats, a typo is a 400, at most ten', () => {
  assert.deepEqual(ccOf('A@Example.com, b@example.com;a@example.com'), ['a@example.com', 'b@example.com']);
  assert.deepEqual(ccOf(''), []); assert.deepEqual(ccOf(undefined), []);
  assert.throws(() => ccOf('good@example.com, nope'), /not an email/);
  assert.equal(MAX_CC, 10);
  assert.throws(() => ccOf(Array.from({ length: 11 }, (_, i) => `p${i}@example.com`)), /At most 10/);
});
test('message: subject and body filled, the link goes last under the button label, once', () => {
  const v = { customer_name: 'Gil', number: 'INV-7', link: 'https://example.test/d/abc' };
  const m = buildEmail({ subject: 'Invoice @number', body: 'Hello @customer_name,', buttonLabel: 'Pay now', values: v });
  assert.equal(m.subject, 'Invoice INV-7');
  assert.equal(m.text, 'Hello Gil,\n\nPay now:\nhttps://example.test/d/abc');
  const own = buildEmail({ subject: 's', body: 'Pay here: @link', values: v });
  assert.equal(own.text, 'Pay here: https://example.test/d/abc', 'the typed @link is not repeated');
  assert.equal(buildEmail({ subject: 's', body: 'x', values: { link: 'https://e.test/x' } }).text, 'x\n\nOpen it here:\nhttps://e.test/x');
  assert.throws(() => buildEmail({ subject: '  ', body: 'x', values: v }), /Subject/);
  assert.equal(buildEmail({ subject: 's', body: 'no link', values: {} }).text, 'no link');
});
