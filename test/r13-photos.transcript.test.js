// test/r13-photos.transcript.test.js — round 13, track 6 (BQ-38, CC #40): video transcripts through a separate,
// self-hosted faster-whisper service at TRANSCRIBE_URL. Absent = the "not configured" card and zero network calls;
// a fake service = the transcript stored in field_photos.transcript* (migration 131); the address comes from the
// environment only (a URL in the request is ignored: SSRF guard); redirects are not followed; GET never calls out.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-r13-tr-'));
process.env.FILE_STORAGE_DIR = STORE;
delete process.env.TRANSCRIBE_URL;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');
const photos = await import('../src/field/photos.js');
const tr = await import('../src/field/transcribe.js');

const outbound = [];
let answer = { status: 200, body: { text: 'Gutter on the north side pulls away near the downspout.', language: 'en' } };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/(?!stt)/.test(u)) return realFetch(url, init);
  outbound.push({ url: u, method: init.method, type: init.headers?.['Content-Type'], bytes: init.body?.length, redirect: init.redirect });
  return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'content-type': 'application/json' } });
};

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { globalThis.fetch = realFetch; delete process.env.TRANSCRIBE_URL; await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(async () => { await resetTables(); outbound.length = 0; delete process.env.TRANSCRIBE_URL; answer = { status: 200, body: { text: 'Gutter on the north side pulls away near the downspout.', language: 'en' } }; });

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const browser = (userId, workspaceId) => createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS transcript' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'tr.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const job = await field.createJobTx(scope, { customer_name: 'Ada Alder' });
  const file = path.join(STORE, `${crypto.randomUUID()}.webm`);
  fs.writeFileSync(file, Buffer.from('1a45dfa3fake-webm-bytes', 'latin1'));
  const video = await photos.insertPhoto(scope, { client_uuid: crypto.randomUUID(), job_id: job.id, kind: 'video', stage: 'during', thumb: JPEG, mime: 'video/webm', storage_path: file, bytes: 23 });
  const still = await photos.insertPhoto(scope, { client_uuid: crypto.randomUUID(), job_id: job.id, stage: 'during', thumb: JPEG });
  return { scope, pid: p.insertId, job, video, still, b: browser(userId, workspaceId) };
}
const transcribe = (u, pid, id, extra = {}) => u.b.post('/field/photo', { project: String(pid), action: 'transcribe', id: String(id), ...extra });

test('no TRANSCRIBE_URL: the page says not configured, a Run makes zero calls and stores nothing', async () => {
  const t = await tenant();
  const page = await t.b.get(`/field/photo?project=${t.pid}&id=${t.video.id}`);
  assert.equal(page.statusCode, 200, page.body);
  assert.ok(page.body.includes('Not configured') && page.body.includes('TRANSCRIBE_URL'));
  const r = await transcribe(t, t.pid, t.video.id, { url: 'http://evil.example/stt' });
  assert.equal(r.statusCode, 200, r.body);
  assert.match(r.body, /Video transcripts are not configured/);
  assert.deepEqual(outbound, [], 'zero network calls');
  const row = await one('SELECT transcript, transcript_status FROM field_photos WHERE id=?', [t.video.id]);
  assert.equal(row.transcript, null); assert.equal(row.transcript_status, null);
});

test('fake service: the transcript is stored (status, provider, cost 0); the URL comes from the environment only', async () => {
  const t = await tenant();
  process.env.TRANSCRIBE_URL = 'http://127.0.0.1:9/stt/transcribe';
  const page = await t.b.get(`/field/photo?project=${t.pid}&id=${t.video.id}`);
  assert.ok(page.body.includes('>Transcribe</button>'));
  assert.deepEqual(outbound, [], 'GET never calls out');
  const r = await transcribe(t, t.pid, t.video.id, { url: 'http://169.254.169.254/latest', transcribe_url: 'http://evil.example' });
  assert.equal(r.statusCode, 200, r.body);
  assert.match(r.body, /Transcript saved\./);
  assert.ok(r.body.includes('Gutter on the north side pulls away'));
  assert.equal(outbound.length, 1);
  assert.equal(outbound[0].url, 'http://127.0.0.1:9/stt/transcribe', 'only the env address is called (request URLs ignored)');
  assert.equal(outbound[0].method, 'POST'); assert.equal(outbound[0].type, 'video/webm'); assert.equal(outbound[0].bytes, 23);
  assert.equal(outbound[0].redirect, 'manual', 'redirects are not followed');
  const row = await one('SELECT transcript, transcript_status, transcript_provider, transcript_cost_usd, transcript_at FROM field_photos WHERE id=?', [t.video.id]);
  assert.equal(row.transcript, 'Gutter on the north side pulls away near the downspout.');
  assert.equal(row.transcript_status, 'done'); assert.equal(row.transcript_provider, 'faster-whisper');
  assert.equal(Number(row.transcript_cost_usd), 0); assert.ok(row.transcript_at);
});

test('service errors are stored as failed; a photo (not a video) is refused; a bad env URL counts as not configured', async () => {
  const t = await tenant();
  process.env.TRANSCRIBE_URL = 'http://127.0.0.1:9/stt';
  answer = { status: 500, body: { error: 'boom' } };
  const r = await transcribe(t, t.pid, t.video.id);
  assert.equal(r.statusCode, 502);
  const row = await one('SELECT transcript_status, transcript_error FROM field_photos WHERE id=?', [t.video.id]);
  assert.equal(row.transcript_status, 'failed'); assert.match(row.transcript_error, /HTTP 500/);
  assert.equal((await transcribe(t, t.pid, t.still.id)).statusCode, 400);
  for (const bad of ['file:///etc/passwd', 'ftp://x.example/a', 'http://user:pw@127.0.0.1/stt', 'not a url']) {
    assert.equal(tr.transcribeUrl({ TRANSCRIBE_URL: bad }), null, bad);
  }
  assert.equal(tr.transcribeUrl({ TRANSCRIBE_URL: 'https://stt.internal.example/transcribe' }), 'https://stt.internal.example/transcribe');
});

test('assigned-only crew cannot transcribe a video on another job (404) and nothing is sent', async () => {
  const t = await tenant();
  process.env.TRANSCRIBE_URL = 'http://127.0.0.1:9/stt';
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.scope.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Pat Pine', 'member']);
  const role = await team.createRole(t.scope, { name: 'Crew', permissions: ['jobs.view', 'jobs.assigned_only'] });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  const crew = { b: browser(r.insertId, t.scope.workspaceId) };
  assert.equal((await transcribe(crew, t.pid, t.video.id)).statusCode, 404);
  assert.deepEqual(outbound, []);
});
