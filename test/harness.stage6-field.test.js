// Harness Stage 6 — field reality (ladder V67/V118-lineage): offline-first
// field capture sync through the harness. A crew device captures photos,
// notes, and SMS lead threads offline, each stamped with a client_uuid, and
// syncs the batch when it has signal: photos land in field_photos through
// the existing insertPhoto path (Job Log event included), notes land in the
// Job Log, and an SMS thread becomes a real lead job in Needs Bid through
// the existing job-create path. The capture ledger makes every uuid
// exactly-once: a replayed sync returns the stored receipt, never a second
// application. Receipts carry a Spanish summary for crew devices (lang=es).
// Test tenants only.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_stage6
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_FIELD_CAPTURE = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-stage6';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const FC = await import('../src/harness/field-capture.js');
const STORE = await import('../src/field/store.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `s6-${seq}@example.com`, password: 'longenough123', workspaceName: `S6 Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `s6-${seq}.example`]);
  const projectId = Number(p.insertId);
  const job = await STORE.createJobTx({ workspaceId, projectId, userId }, { customer_name: 'Dana Sample', type: 'Repair', said: 'seed job' });
  return { workspaceId, userId, projectId, jobId: Number(job.id) };
}
const uuid = () => crypto.randomUUID();

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('photo capture: applies through insertPhoto onto the job, and a replayed sync returns the stored receipt', async () => {
  const t = await tenant();
  const u = uuid();
  const out = await FC.syncCaptures(t.workspaceId, t.projectId, { userId: t.userId, items: [
    { client_uuid: u, kind: 'photo', job_id: t.jobId, stage: 'before', caption: 'Front elevation', captured_at: '2026-12-20T14:00:00Z', sha256: 'a'.repeat(64), mime: 'image/jpeg', bytes: 12345 },
  ] });
  assert.equal(out.applied, 1);
  assert.equal(out.receipts[0].status, 'applied');
  const photoId = out.receipts[0].photo_id;
  assert.ok(photoId > 0);
  const row = await one('SELECT * FROM field_photos WHERE id=?', [photoId]);
  assert.equal(Number(row.job_id), t.jobId);
  assert.equal(row.caption, 'Front elevation');
  const log = await one("SELECT * FROM field_log WHERE job_id=? AND kind='photo'", [t.jobId]);
  assert.ok(log, 'the photo event is in the Job Log');

  const replay = await FC.syncCaptures(t.workspaceId, t.projectId, { userId: t.userId, items: [
    { client_uuid: u, kind: 'photo', job_id: t.jobId, stage: 'before', caption: 'Front elevation' },
  ] });
  assert.equal(replay.duplicates, 1);
  assert.equal(replay.receipts[0].photo_id, photoId, 'same photo, stored receipt');
  const count = await one('SELECT COUNT(*) AS c FROM field_photos WHERE job_id=?', [t.jobId]);
  assert.equal(Number(count.c), 1, 'no second photo row');
});

test('note capture lands in the Job Log; a note for a foreign job is refused and not ledgered', async () => {
  const t = await tenant();
  const other = await tenant();
  const u = uuid();
  const out = await FC.syncCaptures(t.workspaceId, t.projectId, { userId: t.userId, items: [
    { client_uuid: u, kind: 'note', job_id: t.jobId, text: 'Tarp is on, customer notified.', captured_at: '2026-12-20T15:00:00Z' },
    { client_uuid: uuid(), kind: 'note', job_id: other.jobId, text: 'wrong tenant job' },
  ] });
  assert.equal(out.applied, 1);
  assert.equal(out.refused, 1);
  const log = await one("SELECT * FROM field_log WHERE job_id=? AND kind='note'", [t.jobId]);
  assert.match(log.said, /Tarp is on/);
  const ledger = await FC.listCaptures(t.workspaceId, t.projectId, {});
  assert.equal(ledger.length, 1, 'only the applied capture is ledgered — a refusal can be fixed and retried');
});

test('sms capture: a lead thread becomes a real job in Needs Bid with the thread on its log', async () => {
  const t = await tenant();
  const out = await FC.syncCaptures(t.workspaceId, t.projectId, { userId: t.userId, items: [
    { client_uuid: uuid(), kind: 'sms', from_number: '+18595550142', from_name: 'Pat Lead', thread_text: 'Hi, my roof leaks over the kitchen. Can someone come look?', captured_at: '2026-12-20T16:00:00Z' },
  ] });
  assert.equal(out.applied, 1);
  const jobId = out.receipts[0].job_id;
  assert.ok(jobId > 0);
  const job = await one('SELECT * FROM field_jobs WHERE id=?', [jobId]);
  assert.equal(job.status, 'Needs Bid');
  assert.ok(out.receipts[0].job_code, 'the receipt carries the new job code');
  const logs = await q("SELECT said FROM field_log WHERE job_id=? ORDER BY id", [jobId]);
  assert.ok(logs.some((l) => /roof leaks over the kitchen/.test(l.said)), 'the thread text is on the job log');
});

test('batch summary is bilingual: Spanish for crew devices, and tenant isolation holds', async () => {
  const t = await tenant();
  const other = await tenant();
  const out = await FC.syncCaptures(t.workspaceId, t.projectId, { userId: t.userId, lang: 'es', items: [
    { client_uuid: uuid(), kind: 'note', job_id: t.jobId, text: 'Listo por hoy.' },
  ] });
  assert.match(out.summary, /applied/);
  assert.match(out.summary_es, /aplicadas/);
  assert.equal(out.receipts[0].label_es, 'nota');
  const theirs = await FC.listCaptures(other.workspaceId, other.projectId, {});
  assert.equal(theirs.length, 0);
  const bad = await FC.syncCaptures(t.workspaceId, t.projectId, { userId: t.userId, items: [{ client_uuid: 'not-a-uuid', kind: 'note', job_id: t.jobId, text: 'x' }] });
  assert.equal(bad.refused, 1, 'a malformed uuid is refused per-item — one bad capture never kills the batch');
  assert.equal(bad.receipts[0].code, 'client_uuid_invalid');
  await assert.rejects(
    () => FC.syncCaptures(t.workspaceId, t.projectId, { userId: t.userId, items: [] }),
    /non-empty/, 'an empty batch is refused whole');
});
