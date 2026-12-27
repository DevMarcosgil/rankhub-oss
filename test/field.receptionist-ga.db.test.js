// G-08 Voice Intake GA (migration 944): the DB half — a completed intake call lands as an explicit
// Needs Bid job, carries its classification (emergency escalation / payment-complaint human gate) and
// its detected language on the call row, and books a real field-calendar callback event linked to the
// job when callback booking is on. Carrier events are fed through ingestEvent directly (the webhook's
// signature check lives in the route and is covered elsewhere); no real call is placed or answered.
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

process.env.CRM_TWILIO_ENABLED = '0';
const available = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const r = await import('../src/field/receptionist.js');

before(async () => { assert.ok(available); });
beforeEach(resetTables);
after(async () => { await closePool(); });

const HOURS = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { open: '00:00', close: '23:59' }]));

async function tenant(overrides = {}) {
  const email = randomUUID() + '@example.com';
  const { workspaceId, userId } = await createWorkspaceWithOwner({ workspaceName: 'Test', email, plan: 'pro', password: randomUUID() });
  const p = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [workspaceId, 'Test', randomUUID() + '.example']);
  const scope = { workspaceId, userId, projectId: p.insertId };
  await r.saveSettings(scope, {
    business_name: 'Test Roofing', greeting: 'Hello from Test Roofing', greeting_es: 'Hola de Test Roofing',
    hours: HOURS, services: ['Roof repair'], language_mode: 'bilingual', callback_booking: true, callback_within_hours: 24,
    escalation_number: '+18595550199', ...overrides,
  });
  const settings = await r.getSettings(scope);
  return { scope, settings };
}

const call = (settings, sid, text, from = '+18595550100') =>
  r.ingestEvent(settings, 'transcription', { CallSid: sid, From: from, To: '+18595550101', TranscriptionText: text }, { summarize: false });

test('an emergency Spanish call escalates, is stored in Spanish, and its job is explicitly Needs Bid', async () => {
  const { scope, settings } = await tenant();
  const row = await call(settings, 'CA-GA-1', 'Hola, es una emergencia, tengo una fuga de gas en mi casa y necesito ayuda');
  assert.equal(row.language, 'es');
  assert.equal(row.intent, 'emergency');
  assert.equal(Number(row.human_gate), 1);
  assert.equal(Number(row.escalated), 1);
  assert.ok(row.contact_id && row.job_id, 'the lead and job exist');
  const job = await one('SELECT status FROM field_jobs WHERE id=? AND workspace_id=?', [row.job_id, scope.workspaceId]);
  assert.equal(job.status, 'Needs Bid'); // set explicitly by the receptionist, not inherited by accident
  const note = await one("SELECT body FROM crm_notes WHERE workspace_id=? AND contact_id=? ORDER BY id DESC LIMIT 1", [scope.workspaceId, row.contact_id]);
  assert.match(note.body, /ESCALATED/);
  assert.match(note.body, /\+18595550199/); // the human is named by number on the lead itself
});

test('a payment call is human-gated on the row and in the lead note, and is not escalated', async () => {
  const { scope, settings } = await tenant();
  const row = await call(settings, 'CA-GA-2', 'I am calling to pay my invoice, can I use a credit card?');
  assert.equal(row.intent, 'payment');
  assert.equal(Number(row.human_gate), 1);
  assert.equal(Number(row.escalated), 0);
  const note = await one("SELECT body FROM crm_notes WHERE workspace_id=? AND contact_id=? ORDER BY id DESC LIMIT 1", [scope.workspaceId, row.contact_id]);
  assert.match(note.body, /HUMAN GATE/);
});

test('callback booking writes a real field-calendar event linked to the job and the call', async () => {
  const { scope, settings } = await tenant();
  const row = await call(settings, 'CA-GA-3', 'I need a roof repair, a few shingles blew off in the storm');
  assert.equal(row.intent, 'general');
  assert.ok(row.appointment_id, 'the call row links its booked callback');
  const ev = await one('SELECT * FROM field_calendar_events WHERE id=? AND workspace_id=? AND project_id=?', [row.appointment_id, scope.workspaceId, scope.projectId]);
  assert.ok(ev, 'the event is on the project field calendar');
  assert.equal(Number(ev.job_id), Number(row.job_id));
  assert.match(ev.title, /Callback/);
});

test('with callback booking off, the lead still lands and no event is written', async () => {
  const { scope, settings } = await tenant({ callback_booking: false });
  const row = await call(settings, 'CA-GA-4', 'I need a roof repair please', '+18595550102');
  assert.ok(row.job_id);
  assert.equal(row.appointment_id, null);
  const n = await one('SELECT COUNT(*) AS n FROM field_calendar_events WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  assert.equal(Number(n.n), 0);
});

test('the GA settings round-trip through saveSettings/getSettings', async () => {
  const { scope } = await tenant({ language_mode: 'es', callback_within_hours: 6 });
  const s = await r.getSettings(scope);
  assert.equal(s.language_mode, 'es');
  assert.equal(s.voice_es, 'Polly.Lupe');
  assert.equal(s.greeting_es, 'Hola de Test Roofing');
  assert.equal(Number(s.callback_booking), 1);
  assert.equal(Number(s.callback_within_hours), 6);
  assert.equal(s.escalation_number, '+18595550199');
});
