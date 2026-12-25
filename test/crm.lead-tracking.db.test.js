// Lead Tracking DB suite (migration 530): the register (idempotent capture, isolation, status
// moves, the flag gate) and the three capture hooks — estimator submission, booking capture and
// the AI Receptionist's new-caller lead. Run one file at a time with the test DB:
//   TEST_DATABASE_URL=mysql://.../rankhub_test_<name> node --test test/crm.lead-tracking.db.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const store = await import('../src/leads/store.js');
const estimator = await import('../src/field/estimator.js');
const receptionist = await import('../src/field/receptionist.js');

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { config.crm.leadTracking = false; await closePool(); });
beforeEach(async () => { await resetTables(); config.crm.leadTracking = false; });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, userId, projectId: Number(p.insertId), scope: { workspaceId, projectId: Number(p.insertId), userId } };
}
const leadCount = async (t) => Number((await one('SELECT COUNT(*) AS n FROM lead_events WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId])).n);

test('recordLead: stores a normalised lead and returns it', async () => {
  const t = await tenant('rec@example.com');
  const row = await store.recordLead(t.scope, { source: 'google_organic', townText: 'Richmond, KY', channel: 'form', sourceDetail: 'spring campaign' });
  assert.equal(row.source, 'google_organic');
  assert.equal(row.town, 'Richmond');
  assert.equal(row.status, 'new');
  assert.equal(row.source_detail, 'spring campaign');
});

test('recordLead: a ref makes capture idempotent — a replay never double-counts', async () => {
  const t = await tenant('idem@example.com');
  const lead = { source: 'direct', channel: 'form', refType: 'estimator_submission', refId: 42 };
  const first = await store.recordLead(t.scope, lead);
  const again = await store.recordLead(t.scope, lead);
  assert.equal(again.id, first.id);
  assert.equal(await leadCount(t), 1);
  const noRef = await store.recordLead(t.scope, { source: 'direct', channel: 'form' });
  const noRef2 = await store.recordLead(t.scope, { source: 'direct', channel: 'form' });
  assert.notEqual(noRef.id, noRef2.id); // no ref: every record is a lead
  assert.equal(await leadCount(t), 3);
});

test('captureLead: the flag gates capture, and capture never throws', async () => {
  const t = await tenant('gate@example.com');
  assert.equal(store.trackingOn(), false);
  assert.equal(await store.captureLead(t.scope, { source: 'direct', channel: 'form' }), null);
  assert.equal(await leadCount(t), 0);
  config.crm.leadTracking = true;
  const row = await store.captureLead(t.scope, { source: 'direct', channel: 'form' });
  assert.ok(row?.id);
  assert.equal(await leadCount(t), 1);
  // A broken lead (bad channel) is swallowed by capture, thrown by recordLead.
  assert.equal(await store.captureLead(t.scope, { source: 'direct', channel: 'smoke-signal' }), null);
  await assert.rejects(() => store.recordLead(t.scope, { source: 'direct', channel: 'smoke-signal' }), /Unknown lead channel/);
});

test('setLeadStatus: moves are validated and scoped', async () => {
  const a = await tenant('st-a@example.com');
  const b = await tenant('st-b@example.com');
  const row = await store.recordLead(a.scope, { source: 'referral', channel: 'text' });
  assert.equal((await store.setLeadStatus(a.scope, row.id, 'contacted')).status, 'contacted');
  assert.equal((await store.setLeadStatus(a.scope, row.id, 'booked')).status, 'booked');
  await assert.rejects(() => store.setLeadStatus(a.scope, row.id, 'vanished'), /Unknown lead status/);
  await assert.rejects(() => store.setLeadStatus(b.scope, row.id, 'lost'), /Lead not found/);
});

test('isolation: another workspace/project sees none of these leads', async () => {
  const a = await tenant('iso-a@example.com');
  const b = await tenant('iso-b@example.com');
  await store.recordLead(a.scope, { source: 'google_business_profile', channel: 'call', town: 'Lexington' });
  assert.equal((await store.listLeads(b.scope)).length, 0);
  assert.equal((await store.leadsSince(b.scope)).length, 0);
  assert.equal((await store.listLeads(a.scope)).length, 1);
  assert.equal((await store.listLeads(a.scope))[0].town, 'Lexington');
});

test('estimator hook: a submission records one classified lead; flag off records none', async () => {
  const t = await tenant('est@example.com');
  const link = await estimator.createEstimator(t.scope, { name: 'Roof estimate', questions: '' });
  const est = await estimator.estimatorByToken(link.token);
  const input = (email) => ({ request_key: crypto.randomUUID(), name: 'Pat Homeowner', email, phone: '8595550100', address: '12 Elm Street, Richmond, KY 40475' });
  // Flag off: the submission lands as always, but no lead is measured.
  await estimator.submitEstimate(est, input('off@example.com'), { geocode: false });
  assert.equal(await leadCount(t), 0);
  // Flag on: one lead, source from the landing UTM, town from the address, linked to the deal.
  config.crm.leadTracking = true;
  const out = await estimator.submitEstimate(est, input('on@example.com'), { geocode: false, landing: { utmSource: 'gbp' } });
  assert.equal(await leadCount(t), 1);
  const lead = (await store.listLeads(t.scope))[0];
  assert.equal(lead.source, 'google_business_profile');
  assert.equal(lead.town, 'Richmond');
  assert.equal(lead.channel, 'form');
  assert.equal(lead.ref_type, 'estimator_submission');
  assert.ok(lead.contact_id && lead.opportunity_id);
  assert.equal(out.price, null); // no gate/prices in this fixture: the lead is captured regardless
});

test('booking capture: the appointment is the ref, the contact comes off the appointment', async () => {
  const t = await tenant('book@example.com');
  const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, phone, source) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, 'Booker', '8595550101', 'booking']);
  const appt = await q(`INSERT INTO crm_appointments (workspace_id, project_id, calendar_id, contact_id, start_ms, end_ms, reserved_start_ms, reserved_end_ms, request_key, payload_hash, manage_hash)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [t.workspaceId, t.projectId, 1, Number(c.insertId), 1, 2, 1, 2, crypto.randomUUID(), 'h', 'm']);
  const calendarRow = { workspace_id: t.workspaceId, project_id: t.projectId };
  const receipt = { id: Number(appt.insertId) };
  assert.equal(await store.captureBookingLead(calendarRow, receipt, { source: 'google_organic', channel: 'form', town: 'Berea' }), null); // flag off
  config.crm.leadTracking = true;
  const lead = await store.captureBookingLead(calendarRow, receipt, { source: 'google_organic', channel: 'form', town: 'Berea' });
  assert.equal(lead.contact_id, Number(c.insertId));
  assert.equal(lead.ref_type, 'appointment');
  const replay = await store.captureBookingLead(calendarRow, receipt, { source: 'google_organic', channel: 'form', town: 'Berea' });
  assert.equal(replay.id, lead.id); // a replayed booking never double-counts
  assert.equal(await leadCount(t), 1);
});

test('receptionist hook: a new caller becomes a phone_receptionist lead; a returning caller does not', async () => {
  const t = await tenant('recp@example.com');
  config.crm.leadTracking = true;
  await receptionist.saveSettings(t.scope, { business_name: 'Acme Roofing', greeting: 'Hi.', hours: {}, services: [], voice: 'alice', transfer_number: '' });
  const settings = await receptionist.getSettings(t.scope);
  const call = (sid, from) => ({ CallSid: sid, From: from, To: '+18595550199', CallStatus: 'completed' });
  await receptionist.ingestEvent(settings, 'transcription', { CallSid: 'CA_LEAD_1', TranscriptionText: 'My roof leaks, I am in Lexington.' }, { summarize: false });
  await receptionist.ingestEvent(settings, 'status', call('CA_LEAD_1', '+18595550123'), { summarize: false });
  assert.equal(await leadCount(t), 1);
  const lead = (await store.listLeads(t.scope))[0];
  assert.equal(lead.source, 'phone_receptionist');
  assert.equal(lead.channel, 'call');
  assert.equal(lead.town, 'Lexington'); // read from what the caller said
  assert.equal(lead.ref_type, 'receptionist_call');
  assert.ok(lead.contact_id);
  // Same caller again on a new call: matched to the existing contact, no second lead.
  await receptionist.ingestEvent(settings, 'status', call('CA_LEAD_2', '+18595550123'), { summarize: false });
  assert.equal(await leadCount(t), 1);
  // Flag off: a brand-new caller still becomes a CRM lead (existing behaviour) but is not measured.
  config.crm.leadTracking = false;
  await receptionist.ingestEvent(settings, 'status', call('CA_LEAD_3', '+18595550456'), { summarize: false });
  assert.equal(await leadCount(t), 1);
  const calls = await receptionist.listCalls(t.scope);
  assert.ok(calls.find((x) => x.provider_call_sid === 'CA_LEAD_3')?.contact_id, 'the CRM lead still exists with capture off');
});
