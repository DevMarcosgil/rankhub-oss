// G-08 Voice Intake GA (migration 944): the pure core of the gap-close — mandatory AI disclosure in the
// answer TwiML, bilingual EN/ES settings + voices, intake classification (emergency escalation,
// payment/complaint human-gating), and the callback-slot picker. No database, no network, no provider:
// nothing here can place or answer a real call.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as r from '../src/field/receptionist.js';

const GOOD = {
  business_name: 'Central Roof Repair',
  greeting: 'Thanks for calling Central Roof Repair. How can we help?',
  greeting_es: 'Gracias por llamar a Central Roof Repair. ¿En qué podemos ayudarle?',
  hours: { mon: { open: '08:00', close: '17:00' }, tue: { open: '08:00', close: '17:00' }, wed: { open: '08:00', close: '17:00' }, thu: { open: '08:00', close: '17:00' }, fri: { open: '08:00', close: '17:00' } },
  services: 'Roof repair',
  voice: 'Polly.Matthew',
  transfer_number: '',
};
const URLS = { statusUrl: 'https://x.example/hooks/voice/t/status', recordingUrl: 'https://x.example/hooks/voice/t/recording', transcriptionUrl: 'https://x.example/hooks/voice/t/transcription' };

test('validateSettings keeps the GA fields and normalizes them', () => {
  const out = r.validateSettings({ ...GOOD, language_mode: 'bilingual', voice_es: 'Polly.Lupe', callback_booking: 'on', callback_within_hours: '48', escalation_number: '+1 (859) 555-9999' });
  assert.equal(out.language_mode, 'bilingual');
  assert.equal(out.voice_es, 'Polly.Lupe');
  assert.equal(out.greeting_es, GOOD.greeting_es);
  assert.equal(out.callback_booking, true);
  assert.equal(out.callback_within_hours, 48);
  assert.equal(out.escalation_number, '+18595559999');
});

test('validateSettings defaults the GA fields safely and refuses bad ones', () => {
  const out = r.validateSettings(GOOD);
  assert.equal(out.language_mode, 'en');
  assert.equal(out.voice_es, 'Polly.Lupe'); // a Spanish voice always exists, even before the owner picks one
  assert.equal(out.callback_booking, true); // callbacks are the product promise: on unless switched off
  assert.equal(out.callback_within_hours, 24);
  assert.equal(out.escalation_number, '');
  assert.equal(r.validateSettings({ ...GOOD, language_mode: 'fr' }).language_mode, 'en');
  assert.equal(r.validateSettings({ ...GOOD, voice_es: 'Polly.Joanna' }).voice_es, 'Polly.Lupe'); // an EN voice never serves Spanish
  assert.equal(r.validateSettings({ ...GOOD, callback_within_hours: '9999' }).callback_within_hours, 168);
  assert.throws(() => r.validateSettings({ ...GOOD, escalation_number: 'call me' }), /Escalation number/);
});

test('the disclosure line is fixed copy in both languages and names the business', () => {
  assert.match(r.disclosureLine('en', 'Central Roof Repair'), /automated assistant/i);
  assert.match(r.disclosureLine('en', 'Central Roof Repair'), /Central Roof Repair/);
  assert.match(r.disclosureLine('en', 'Central Roof Repair'), /recorded/i);
  assert.match(r.disclosureLine('es', 'Central Roof Repair'), /asistente automatizado/i);
  assert.match(r.disclosureLine('es', 'Central Roof Repair'), /grabada/i);
});

test('answerTwiml speaks the disclosure BEFORE the owner greeting, in English mode', () => {
  const xml = r.answerTwiml({ ...GOOD, language_mode: 'en' }, URLS);
  const d = xml.indexOf('automated assistant');
  const g = xml.indexOf('Thanks for calling');
  assert.ok(d >= 0 && g > d, 'disclosure must come first');
  assert.match(xml, /language="en-US"/);
});

test('answerTwiml in Spanish mode discloses and greets in Spanish with a Spanish voice', () => {
  const xml = r.answerTwiml({ ...GOOD, language_mode: 'es', voice: 'Polly.Joanna' }, URLS);
  assert.match(xml, /asistente automatizado/);
  assert.match(xml, /Gracias por llamar/);
  assert.match(xml, /voice="Polly\.Lupe"/); // the stored EN voice must not read Spanish text
  assert.match(xml, /language="es-US"/);
  assert.doesNotMatch(xml, /Thanks for calling/);
});

test('answerTwiml in bilingual mode discloses and greets in both languages, English first', () => {
  const xml = r.answerTwiml({ ...GOOD, language_mode: 'bilingual' }, URLS);
  const en = xml.indexOf('automated assistant');
  const es = xml.indexOf('asistente automatizado');
  assert.ok(en >= 0 && es > en);
  assert.match(xml, /Thanks for calling/);
  assert.match(xml, /Gracias por llamar/);
  assert.match(xml, /Para español/); // the caller is told how the second language works
});

test('answerTwiml falls back to a stock Spanish greeting when the owner wrote none', () => {
  const xml = r.answerTwiml({ ...GOOD, language_mode: 'es', greeting_es: '' }, URLS);
  assert.match(xml, /Gracias por llamar a Central Roof Repair/);
});

test('classifyIntake escalates emergencies in both languages', () => {
  assert.deepEqual(r.classifyIntake('There is water pouring through my ceiling, it is an emergency'), { intent: 'emergency', human_gate: true, escalate: true });
  assert.equal(r.classifyIntake('Tengo una fuga de gas en mi casa, es una emergencia').intent, 'emergency');
  assert.equal(r.classifyIntake('My basement is flooding from a burst pipe').escalate, true);
  assert.equal(r.classifyIntake('Se cayó un árbol sobre mi techo').intent, 'emergency');
});

test('classifyIntake human-gates payments and complaints but never auto-answers them', () => {
  assert.deepEqual(r.classifyIntake('I want to pay my invoice with a credit card'), { intent: 'payment', human_gate: true, escalate: false });
  assert.deepEqual(r.classifyIntake('Quiero hacer un pago de mi factura'), { intent: 'payment', human_gate: true, escalate: false });
  assert.equal(r.classifyIntake('I have a complaint, your crew damaged my gutters and I am unhappy').intent, 'complaint');
  assert.equal(r.classifyIntake('Tengo una queja, quiero hablar con un abogado').intent, 'complaint');
  assert.equal(r.classifyIntake('I have a complaint, your crew damaged my gutters and I am unhappy').human_gate, true);
});

test('classifyIntake leaves an ordinary service request ungated, and emergency wins over payment', () => {
  assert.deepEqual(r.classifyIntake('I need a roof repair, a few shingles blew off'), { intent: 'general', human_gate: false, escalate: false });
  assert.deepEqual(r.classifyIntake('Necesito reparar mi techo, faltan tejas'), { intent: 'general', human_gate: false, escalate: false });
  assert.equal(r.classifyIntake('My house is on fire and I also need to pay my invoice').intent, 'emergency');
  assert.deepEqual(r.classifyIntake(''), { intent: 'general', human_gate: false, escalate: false });
});

test('detectLanguage reads the caller, not the settings', () => {
  assert.equal(r.detectLanguage('Hola, necesito reparar mi techo porque tengo una gotera en mi casa'), 'es');
  assert.equal(r.detectLanguage('Hi, I need my roof repaired, there is a leak over my kitchen'), 'en');
  assert.equal(r.detectLanguage(''), 'en');
});

test('nextCallbackSlot lands inside open hours and inside the promised window', () => {
  const hours = r.cleanHours({ mon: { open: '08:00', close: '17:00' }, tue: { open: '08:00', close: '17:00' }, wed: { open: '08:00', close: '17:00' }, thu: { open: '08:00', close: '17:00' }, fri: { open: '08:00', close: '17:00' } });
  // Monday 2026-12-28 06:30 ET: before opening -> the slot is Monday 08:00 ET, within hours.
  const slot = r.nextCallbackSlot(hours, 24, new Date('2026-12-28T11:30:00Z'));
  assert.equal(slot.date, '2026-12-28');
  assert.equal(slot.time, '08:00');
  assert.equal(slot.within_open_hours, true);
  // Friday 2026-12-25 18:00 ET, closed weekend, 24h promise -> no open slot exists; the deadline itself is booked.
  const late = r.nextCallbackSlot(hours, 24, new Date('2026-12-25T23:00:00Z'));
  assert.equal(late.within_open_hours, false);
  assert.equal(late.date, '2026-12-26');
});

test('summaryPrompt still forbids inventing facts and asks for an English summary of a Spanish call', () => {
  const p = r.summaryPrompt('Tengo una gotera', 'Central Roof Repair');
  assert.match(p.system, /only what the transcript says/i);
  assert.match(p.system, /in English/i);
});
