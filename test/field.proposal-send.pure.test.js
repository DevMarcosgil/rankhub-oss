// test/field.proposal-send.pure.test.js — RF-12 (Roofr re-audit 2026-10-30): send a proposal by email or text from the
// proposal page. Pure: the message texts (src/crm/doc-email.js), which channels are possible for a customer and what is
// missing, and the draft → sent → viewed → signed state machine with its timeline. No database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { composeDocEmail, composeDocText } from '../src/crm/doc-email.js';
import { sendChannels, nextStatus, FLOW, deliveryTimeline, SEND_CHANNELS } from '../src/field/proposals.js';

const doc = { id: 5, number: 'P-0007', total_cents: 456000 };
const contact = { name: 'Dana Ross', email: 'dana@example.com', phone: '(859) 555-0100' };

test('composeDocEmail send_proposal: subject carries the number and the business, the text greets by first name and links the proposal page', () => {
  const m = composeDocEmail({ kind: 'send_proposal', doc, contact, business: 'Acme Roofing', link: 'https://app.example/p/abc' });
  assert.equal(m.subject, 'Proposal P-0007 from Acme Roofing');
  assert.match(m.text, /^Hello Dana,/);
  assert.match(m.text, /proposal P-0007/);
  assert.match(m.text, /https:\/\/app\.example\/p\/abc/);
  assert.match(m.text, /choose|pick/i, 'tells the customer to choose an option');
  assert.match(m.text, /Acme Roofing$/);
  assert.doesNotMatch(m.text, /\$/, 'no amount in the email: the page shows every option');
  const noBiz = composeDocEmail({ kind: 'send_proposal', doc: { id: 9 }, contact: { name: '' }, link: 'L' });
  assert.equal(noBiz.subject, 'Proposal #9'); assert.match(noBiz.text, /^Hello there,/); assert.match(noBiz.text, /Our team$/);
});

test('composeDocText send_proposal: one short text, under 320 characters, with the link last', () => {
  const t = composeDocText({ kind: 'send_proposal', doc, contact, business: 'Acme Roofing', link: 'https://app.example/p/abc' });
  assert.match(t, /^Dana, your proposal P-0007 from Acme Roofing is ready/);
  assert.ok(t.endsWith('https://app.example/p/abc'));
  assert.ok(t.length < 320);
  assert.doesNotMatch(t, /\n/);
  assert.throws(() => composeDocText({ kind: 'send_receipt', doc, contact, link: 'L' }), e => e.statusCode === 400);
});

test('sendChannels: email needs a valid customer email, text needs a mobile number; each missing one is named', () => {
  const both = sendChannels({ job: { customer_email: 'Dana@Example.com', customer_phone: '859-555-0100' } });
  assert.deepEqual(both.email, { ok: true, to: 'dana@example.com', why: null });
  assert.deepEqual(both.sms, { ok: true, to: '+18595550100', why: null });
  const none = sendChannels({ job: { customer_email: '', customer_phone: '' } });
  assert.equal(none.email.ok, false); assert.match(none.email.why, /no email/i); assert.match(none.email.why, /Job page/);
  assert.equal(none.sms.ok, false); assert.match(none.sms.why, /no mobile number/i);
  const bad = sendChannels({ job: { customer_email: 'not-an-email', customer_phone: '12' } });
  assert.equal(bad.email.ok, false); assert.equal(bad.sms.ok, false);
  assert.deepEqual(SEND_CHANNELS, ['email', 'sms']);
});

test('state machine: draft → sent → viewed → signed; viewed and sent may also decline or expire; signed is final; sends never move the status backwards', () => {
  assert.equal(nextStatus('draft', 'ready'), 'sent');
  assert.equal(nextStatus('sent', 'viewed'), 'viewed');
  assert.equal(nextStatus('viewed', 'signed'), 'signed');
  assert.equal(nextStatus('sent', 'signed'), 'signed');
  assert.equal(nextStatus('viewed', 'declined'), 'declined');
  assert.equal(nextStatus('sent', 'expired'), 'expired');
  assert.equal(nextStatus('sent', 'cosigned'), 'partially_signed');
  assert.equal(nextStatus('partially_signed', 'signed'), 'signed');
  assert.equal(nextStatus('viewed', 'viewed'), 'viewed', 'a second open changes nothing');
  assert.equal(nextStatus('signed', 'viewed'), 'signed', 'an open after signing never moves back');
  assert.equal(nextStatus('viewed', 'ready'), 'viewed', 'sending again does not reset to sent');
  assert.throws(() => nextStatus('draft', 'signed'), e => e.statusCode === 409, 'a draft cannot be signed');
  assert.throws(() => nextStatus('declined', 'signed'), e => e.statusCode === 409);
  assert.throws(() => nextStatus('sent', 'nope'), e => e.statusCode === 400);
  assert.deepEqual(Object.keys(FLOW), ['draft', 'sent', 'viewed', 'partially_signed', 'signed', 'declined', 'expired']);
});

test('deliveryTimeline: one row per state with its timestamp, plus one per email or text sent (channel, destination, delivery status)', () => {
  const view = { status: 'viewed', created_at: '2026-10-30T10:00:00Z', sent_at: '2026-10-30T11:00:00Z', viewed_at: '2026-10-30T12:00:00Z', signed_at: null, declined_at: null, expires_at: null };
  const sends = [
    { id: 1, channel: 'email', destination: 'dana@example.com', created_at: '2026-10-30T11:01:00Z', status: 'sent', blocked_reason: '' },
    { id: 2, channel: 'sms', destination: '+18595550100', created_at: '2026-10-30T11:02:00Z', status: 'blocked', blocked_reason: 'Texting is off' },
  ];
  const rows = deliveryTimeline(view, sends);
  assert.deepEqual(rows.map(r => [r.state, r.done, !!r.at]), [['draft', true, true], ['sent', true, true], ['viewed', true, true], ['signed', false, false]]);
  assert.deepEqual(rows[1].sends.map(s => [s.channel, s.destination, s.status, s.blocked_reason]), [['email', 'dana@example.com', 'sent', ''], ['sms', '+18595550100', 'blocked', 'Texting is off']]);
  const declined = deliveryTimeline({ ...view, status: 'declined', declined_at: '2026-10-30T13:00:00Z' }, []);
  assert.deepEqual(declined.at(-1), { state: 'declined', done: true, at: '2026-10-30T13:00:00Z', sends: [] });
  const draft = deliveryTimeline({ status: 'draft', created_at: 'x' }, []);
  assert.deepEqual(draft.map(r => [r.state, r.done]), [['draft', true], ['sent', false], ['viewed', false], ['signed', false]]);
});
