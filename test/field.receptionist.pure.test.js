// RX-w7-01/02/03 (migration 525): the AI Receptionist's pure core — wizard validation, plan/trial state,
// the missing-config list that keeps the page honest, the answer TwiML and the carrier event parsing.
// No database, no network, no provider: nothing here can place or answer a real call.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as r from '../src/field/receptionist.js';

const GOOD = {
  business_name: 'Acme Roofing',
  greeting: 'Thanks for calling Acme Roofing. How can we help?',
  hours: { mon: { open: '08:00', close: '17:00' }, tue: { open: '08:00', close: '17:00' }, sun: { closed: '1' } },
  services: 'Roof repair\nGutter guards\n',
  voice: 'Polly.Matthew',
  transfer_number: '+1 (859) 555-0123',
};
const URLS = { statusUrl: 'https://ops.example.com/hooks/voice/abc123/status', recordingUrl: 'https://ops.example.com/hooks/voice/abc123/recording', transcriptionUrl: 'https://ops.example.com/hooks/voice/abc123/transcription' };

test('validateSettings keeps the wizard shape and normalizes', () => {
  const out = r.validateSettings(GOOD);
  assert.equal(out.business_name, 'Acme Roofing');
  assert.equal(out.voice, 'Polly.Matthew');
  assert.equal(out.transfer_number, '+18595550123');
  assert.deepEqual(out.services, ['Roof repair', 'Gutter guards']);
  assert.equal(out.hours.mon.open, '08:00');
  assert.equal(out.hours.sun.closed, true);
  assert.equal(out.hours.wed.open, ''); // untouched days stay blank
});

test('validateSettings refuses a nameless business, a bad transfer number and backwards hours', () => {
  assert.throws(() => r.validateSettings({ ...GOOD, business_name: ' ' }), /Business name/);
  assert.throws(() => r.validateSettings({ ...GOOD, greeting: '' }), /Greeting/);
  assert.throws(() => r.validateSettings({ ...GOOD, transfer_number: 'call me' }), /Transfer number/);
  assert.throws(() => r.validateSettings({ ...GOOD, hours: { mon: { open: '17:00', close: '08:00' } } }), /closing time/);
  assert.throws(() => r.validateSettings({ ...GOOD, hours: { mon: { open: '8am', close: '17:00' } } }), /24-hour/);
  assert.throws(() => r.validateSettings({ ...GOOD, services: ['x'.repeat(121)] }), /120 characters/);
});

test('an unknown voice falls back to the default instead of breaking the wizard', () => {
  assert.equal(r.validateSettings({ ...GOOD, voice: 'Polly.NotAVoice' }).voice, 'Polly.Joanna');
});

test('planState: a trial past its end date reads expired and answers nothing; the stored row is untouched', () => {
  const now = new Date('2026-11-29T12:00:00Z');
  assert.equal(r.planState(null, now).status, 'not_started');
  assert.equal(r.planState({ plan_status: 'trial', trial_ends_at: '2026-12-20T12:00:00Z' }, now).status, 'trial');
  const expired = r.planState({ plan_status: 'trial', trial_ends_at: '2026-11-01T12:00:00Z' }, now);
  assert.equal(expired.status, 'trial_expired');
  assert.equal(expired.stored, 'trial'); // computed, never written back or extended
  assert.equal(r.planState({ plan_status: 'active' }, now).status, 'active');
  assert.equal(r.planState({ plan_status: 'off' }, now).status, 'off');
  assert.equal(r.planAnswers(r.planState({ plan_status: 'trial', trial_ends_at: '2026-12-20T12:00:00Z' }, now)), true);
  assert.equal(r.planAnswers(expired), false);
});

test('missingConfig names exactly what is missing, and nothing when ready', () => {
  const none = r.missingConfig({ settings: null, plan: r.planState(null), providerReady: false, twilioEnabled: false });
  assert.ok(none.some((m) => /setup wizard/i.test(m)));
  assert.ok(none.some((m) => /trial/i.test(m)));
  const saved = { business_name: 'X', greeting: 'Hi', phone_number: '', port_number: '', port_status: '' };
  const some = r.missingConfig({ settings: saved, plan: r.planState({ plan_status: 'active' }), providerReady: false, twilioEnabled: false });
  assert.ok(some.some((m) => /CRM_TWILIO_ENABLED/.test(m)));
  assert.ok(some.some((m) => /phone number/i.test(m)));
  const unconnected = r.missingConfig({ settings: { ...saved, phone_number: '+18595550123' }, plan: r.planState({ plan_status: 'active' }), providerReady: false, twilioEnabled: true });
  assert.ok(unconnected.some((m) => /Connect Twilio/.test(m)));
  const ready = r.missingConfig({ settings: { ...saved, phone_number: '+18595550123' }, plan: r.planState({ plan_status: 'active' }), providerReady: true, twilioEnabled: true });
  assert.deepEqual(ready, []);
  const porting = r.missingConfig({ settings: { ...saved, port_number: '+18595550123', port_status: 'requested' }, plan: r.planState({ plan_status: 'active' }), providerReady: true, twilioEnabled: true });
  assert.ok(porting.some((m) => /port/i.test(m)));
});

test('answerTwiml greets, dials the transfer number and records the call', () => {
  const xml = r.answerTwiml({ greeting: 'Hello & welcome', voice: 'Polly.Joanna', transfer_number: '+18595550123' }, URLS);
  assert.match(xml, /Hello &amp; welcome/);
  assert.match(xml, /voice="Polly\.Joanna"/);
  assert.match(xml, /<Dial[^>]*record="record-from-answer-dual"/);
  assert.match(xml, /<Number>\+18595550123<\/Number>/);
  assert.match(xml, /recordingStatusCallback="https:\/\/centraltree\.pro\/hooks\/voice\/abc123\/recording"/);
  assert.match(xml, /action="https:\/\/centraltree\.pro\/hooks\/voice\/abc123\/status"/);
});

test('answerTwiml without a transfer number takes a transcribed recorded message', () => {
  const xml = r.answerTwiml({ greeting: 'Hi there', voice: 'alice', transfer_number: '' }, URLS);
  assert.doesNotMatch(xml, /<Dial/);
  assert.match(xml, /<Record[^>]*transcribe="true"/);
  assert.match(xml, /transcribeCallback="https:\/\/centraltree\.pro\/hooks\/voice\/abc123\/transcription"/);
});

test('parseCallEvent reads the three carrier event kinds and refuses a missing call id', () => {
  assert.deepEqual(r.parseCallEvent('status', { CallSid: 'CA1', CallStatus: 'completed', CallDuration: '95', From: '+1', To: '+2' }),
    { sid: 'CA1', from: '+1', to: '+2', status: 'completed', duration_sec: 95 });
  assert.equal(r.parseCallEvent('recording', { CallSid: 'CA1', RecordingSid: 'RE1', RecordingUrl: 'https://api.twilio.com/x' }).recording_sid, 'RE1');
  assert.equal(r.parseCallEvent('transcription', { CallSid: 'CA1', TranscriptionText: 'I need a roof repair' }).transcript, 'I need a roof repair');
  assert.equal(r.parseCallEvent('status', { CallStatus: 'completed' }), null);
  const unknown = r.parseCallEvent('bogus', { CallSid: 'CA1' });
  assert.equal(unknown.sid, 'CA1');
  assert.equal(unknown.status, undefined); // an unknown kind carries nothing an ingest could act on
});

test('summaryPrompt carries the transcript and the business, and forbids inventing facts', () => {
  const p = r.summaryPrompt('My roof leaks near the chimney.', 'Acme Roofing');
  assert.match(p.user, /chimney/);
  assert.match(p.system, /Acme Roofing/);
  assert.match(p.system, /only what the transcript says/i);
});
