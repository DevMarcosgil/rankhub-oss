// RX-w7-01/02/03 + RX-w7-14 (migration 525): the database half — the wizard round-trip through the tool
// page, the trial, call ingest creating exactly one lead, the webhook's refusal of unknown tokens, and
// the per-property footprint cache. Telephony is never connected here, so the page must say "not ready"
// and the webhook must 404 — nothing in this file can answer a real call.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-voice-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const receptionist = await import('../src/field/receptionist.js');
const footprints = await import('../src/field/footprints.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read, act };
}

test('migration 525: the three tables exist and the migration is recorded', async () => {
  for (const t of ['field_receptionist_settings', 'field_receptionist_calls', 'field_property_footprints']) {
    assert.ok(await one('SELECT table_name AS t FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?', [t]), `${t} exists`);
  }
  assert.ok(await one("SELECT name FROM schema_migrations WHERE name='525_voice_imagery.sql'"));
});

test('wizard round-trip through the tool page, then the trial turns the plan on', async () => {
  const t = await tenant('voice1@example.com');
  const before1 = await t.read('ai-receptionist');
  assert.equal(before1.extra.status.plan.status, 'not_started');
  assert.ok(before1.extra.status.missing.some((m) => /setup wizard/i.test(m)), 'an unsaved wizard is named as missing');
  const saved = await t.act('ai-receptionist', {
    action: 'save-setup', business_name: 'Acme Roofing', greeting: 'Thanks for calling.', voice: 'Polly.Joanna',
    transfer_number: '+18595550123', services: 'Roof repair\nGutters',
    open_mon: '08:00', close_mon: '17:00', open_tue: '08:00', close_tue: '17:00', closed_sun: '1',
  });
  assert.equal(saved.statusCode, 200, saved.body);
  const after1 = await t.read('ai-receptionist', '&tab=setup');
  assert.equal(after1.extra.status.settings.business_name, 'Acme Roofing');
  assert.deepEqual(after1.extra.status.settings.services, ['Roof repair', 'Gutters']);
  assert.equal(after1.extra.status.settings.hours.sun.closed, true);
  assert.match(after1.extra.webhookBase, /\/hooks\/voice\/[a-f0-9]{32}$/);
  const trial = await t.act('ai-receptionist', { action: 'start-trial' });
  assert.equal(trial.statusCode, 200, trial.body);
  const after2 = await t.read('ai-receptionist');
  assert.equal(after2.extra.status.plan.status, 'trial');
  // Still not ready: no number and no Twilio connection in this environment, and the page says so.
  assert.equal(after2.extra.status.ready, false);
  assert.ok(after2.extra.status.missing.some((m) => /phone number/i.test(m)));
});

test('call ingest logs the call once and creates exactly one lead, however often the carrier retries', async () => {
  const t = await tenant('voice2@example.com');
  await receptionist.saveSettings(t.scope, { business_name: 'Acme Roofing', greeting: 'Hi.', hours: {}, services: [], voice: 'alice', transfer_number: '' });
  await receptionist.setPhoneNumber(t.scope, { e164: '+18595550199', sid: 'PN1' });
  await receptionist.setPlanStatus(t.scope, 'active');
  const settings = await receptionist.getSettings(t.scope);
  const params = { CallSid: 'CA_TEST_1', From: '+16065550100', To: '+18595550199', CallStatus: 'completed', CallDuration: '87' };
  await receptionist.ingestEvent(settings, 'status', params, { summarize: false });
  await receptionist.ingestEvent(settings, 'transcription', { CallSid: 'CA_TEST_1', TranscriptionText: 'My roof leaks over the kitchen.' }, { summarize: false });
  await receptionist.ingestEvent(settings, 'status', params, { summarize: false }); // carrier retry
  const calls = await receptionist.listCalls(t.scope);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].duration_sec, 87);
  assert.equal(calls[0].transcript, 'My roof leaks over the kitchen.');
  assert.ok(calls[0].contact_id, 'the call created a contact');
  assert.ok(calls[0].job_id, 'the call created a job on the board');
  const contacts = await q("SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND source='ai receptionist'", [t.workspaceId, t.projectId]);
  assert.equal(contacts.length, 1, 'one lead, not one per retry');
  const job = await one('SELECT creation_source FROM field_jobs WHERE id=?', [calls[0].job_id]);
  assert.equal(job.creation_source, 'voice');
});

test('the voice webhook 404s an unknown token and a project with no provider, and logs nothing', async () => {
  const t = await tenant('voice3@example.com');
  await receptionist.saveSettings(t.scope, { business_name: 'X', greeting: 'Hi.', hours: {}, services: [], voice: 'alice', transfer_number: '' });
  const settings = await receptionist.getSettings(t.scope);
  const anon = createBrowser(app);
  const bad = await anon.post(`/hooks/voice/${'0'.repeat(32)}/voice`, { CallSid: 'CA_X' });
  assert.equal(bad.statusCode, 404);
  const noProvider = await anon.post(`/hooks/voice/${settings.webhook_token}/voice`, { CallSid: 'CA_X' });
  assert.equal(noProvider.statusCode, 404); // no Twilio connection in this env: same plain 404, nothing answered
  assert.equal((await receptionist.listCalls(t.scope)).length, 0);
});

test('footprints are cached per property: the second read spends no fetch', async () => {
  const t = await tenant('voice4@example.com');
  const lat = 38.0406, lng = -84.5037;
  const qk = footprints.quadkeyFor(lat, lng);
  const dLat = 30.48 / 110999, dLng = 30.48 / 87730;
  const ring = [[lng, lat], [lng + dLng, lat], [lng + dLng, lat + dLat], [lng, lat + dLat], [lng, lat]];
  let fetches = 0;
  const real = footprints.footprintDeps.fetch;
  footprints.footprintDeps.fetch = async (url) => {
    fetches += 1;
    if (String(url).includes('dataset-links.csv')) return { ok: true, text: async () => `Location,QuadKey,Url,Size,UploadDate\n"United States",${qk},https://tiles.example/t.gz,` };
    return { ok: true, arrayBuffer: async () => zlib.gzipSync(Buffer.from(JSON.stringify({ geometry: { type: 'Polygon', coordinates: [ring] } }))) };
  };
  try {
    const first = await footprints.footprintsForProperty(t.scope, { address: '1 Test Way', lat, lng });
    assert.equal(first.source, 'microsoft');
    assert.equal(first.structures.length, 1);
    assert.ok(Math.abs(first.structures[0].sqft - 10000) / 10000 < 0.03);
    const spent = fetches;
    const second = await footprints.footprintsForProperty(t.scope, { address: '1 Test Way', lat, lng });
    assert.equal(second.cached, true);
    assert.equal(fetches, spent, 'the cache answered without a fetch');
    assert.equal(second.structures[0].label, 'A');
  } finally { footprints.footprintDeps.fetch = real; }
});
