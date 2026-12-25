// test/ios.photo-queue.test.js — the iPhone camera queue: photos are written to disk first, uploaded with the device
// token and a client_uuid, survive failures, never upload twice, and a refused job (assigned-only) is not retried forever.
// Real server, real upload endpoint, fake files. Fixture data is fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-ios-queue-'));
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, hashPassword } = await import('../src/auth.js');
const devices = await import('../src/devices.js');
const team = await import('../src/field/team.js');
const { createQueue, capacitorDeps, queueStatus } = await import('../public/photo-queue.js');

// Smallest JPEG the sniffer accepts (SOI + APP0 JFIF + EOI).
const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex').toString('base64');
let app; let base;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); await app.listen({ port: 0, host: '127.0.0.1' }); base = `http://127.0.0.1:${app.server.address().port}`; });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

function memoryDeps(token, { failFirst = 0 } = {}) {
  const disk = new Map(); let saved = []; let fails = failFirst;
  return {
    disk,
    store: { load: async () => saved.map((x) => ({ ...x })), save: async (items) => { saved = items.map((x) => ({ ...x })); } },
    files: { write: async (name, b64) => { disk.set(name, Buffer.from(b64, 'base64')); return name; }, remove: async (p) => { disk.delete(p); } },
    uuid: () => crypto.randomUUID(),
    upload: async (item) => {
      if (fails > 0) { fails--; return { status: 0 }; }
      const fd = new FormData();
      for (const [k, v] of Object.entries({ project: item.projectId, client_uuid: item.client_uuid, job_id: item.jobId || '', taken_at: item.takenAt, device: 'iPhone app' })) fd.append(k, String(v ?? ''));
      fd.append('original', new Blob([disk.get(item.path)], { type: item.mime }), 'photo.jpg');
      const r = await fetch(`${base}/api/v1/field/photos/upload?project=${item.projectId}`, { method: 'POST', body: fd, headers: { authorization: `Bearer ${token}` } });
      return { status: r.status, message: (await r.text()).slice(0, 200) };
    },
  };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS queue' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'queue.example'])).insertId;
  const jobId = (await q("INSERT INTO field_jobs (workspace_id, project_id, job_code, address, status) VALUES (?,?,?,?, 'Sold')", [workspaceId, projectId, '26-90-A', '90 Fake St'])).insertId;
  return { workspaceId, userId, projectId, jobId, scope: { workspaceId, projectId, userId } };
}

test('offline then online: queued on disk, uploaded once with the device token, file removed', async () => {
  const t = await tenant();
  const { token } = await devices.issueDeviceToken({ user: { id: t.userId, session_version: 0 }, workspaceId: t.workspaceId });
  const d = memoryDeps(token, { failFirst: 1 });
  const qq = createQueue(d);
  const item = await qq.add({ base64: JPEG, mime: 'image/jpeg', projectId: t.projectId, jobId: t.jobId });
  assert.equal(d.disk.size, 1);
  assert.deepEqual(await qq.flush(), { sent: 0, kept: 1, rejected: 0, stopped: false });
  assert.equal(await qq.pending(), 1);
  assert.deepEqual(await qq.flush(), { sent: 1, kept: 0, rejected: 0, stopped: false });
  assert.equal(d.disk.size, 0);
  const rows = await q('SELECT client_uuid, job_id FROM field_photos WHERE workspace_id = ?', [t.workspaceId]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].client_uuid, item.client_uuid);
  assert.equal(Number(rows[0].job_id), t.jobId);
});

test('a retried upload after a lost response is not a second photo (client_uuid)', async () => {
  const t = await tenant();
  const { token } = await devices.issueDeviceToken({ user: { id: t.userId, session_version: 0 }, workspaceId: t.workspaceId });
  const d = memoryDeps(token);
  const realUpload = d.upload;
  let lose = true;
  d.upload = async (item) => { const r = await realUpload(item); if (lose) { lose = false; return { status: 0 }; } return r; };
  const qq = createQueue(d);
  await qq.add({ base64: JPEG, mime: 'image/jpeg', projectId: t.projectId, jobId: t.jobId });
  await qq.flush(); await qq.flush();
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_photos WHERE workspace_id = ?', [t.workspaceId])).n), 1);
  assert.equal(await qq.pending(), 0);
});

test('assigned-only crew uploading to a job outside its assignments: rejected once, kept visible, never retried', async () => {
  const t = await tenant();
  await team.seedDefaultRoles(t.scope);
  const crewRole = (await team.listRoles(t.scope)).find((r) => r.name === 'Crew');
  const crewId = (await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Casey Crew', 'member'])).insertId;
  await team.setUserRole(t.scope, { user_id: crewId, role_id: crewRole.id });
  const { token } = await devices.issueDeviceToken({ user: { id: crewId, session_version: 0 }, workspaceId: t.workspaceId });
  const d = memoryDeps(token);
  let calls = 0; const real = d.upload; d.upload = async (i) => { calls++; return real(i); };
  const qq = createQueue(d);
  await qq.add({ base64: JPEG, mime: 'image/jpeg', projectId: t.projectId, jobId: t.jobId });
  const r = await qq.flush();
  assert.equal(r.rejected, 1);
  await qq.flush();
  assert.equal(calls, 1);
  const [it] = await qq.items();
  assert.equal(it.state, 'rejected'); assert.ok(it.error);
});

test('a revoked token stops the flush and keeps everything', async () => {
  const t = await tenant();
  const tok = await devices.issueDeviceToken({ user: { id: t.userId, session_version: 0 }, workspaceId: t.workspaceId });
  await devices.revokeDeviceToken(t.userId, tok.id);
  const qq = createQueue(memoryDeps(tok.token));
  await qq.add({ base64: JPEG, mime: 'image/jpeg', projectId: t.projectId, jobId: t.jobId });
  await qq.add({ base64: JPEG, mime: 'image/jpeg', projectId: t.projectId, jobId: t.jobId });
  assert.deepEqual(await qq.flush(), { sent: 0, kept: 2, rejected: 0, stopped: true });
});

test('capacitorDeps maps the FileTransfer plugin to { status, message }: success string code, rejection with httpStatus, bare failure', async () => {
  const N = { fs: 'Filesystem', transfer: 'FileTransfer' };
  const calls = [];
  const mk = (behaviour) => capacitorDeps({ Filesystem: {}, FileTransfer: { uploadFile: async (o) => { calls.push(o); return behaviour(o); } } }, N, { token: async () => 'rhd_x', origin: 'https://ops.example.com' });
  const it = { projectId: '7', client_uuid: 'u1', jobId: '3', checklistItemId: '', takenAt: 't', path: 'file:///x.jpg', mime: 'image/jpeg', lat: 38.1, lng: -84.2, accuracy: 5 };
  assert.deepEqual(await mk(async () => ({ bytesSent: 1, responseCode: '201', response: 'ok' })).upload(it), { status: 201, message: 'ok' });
  assert.deepEqual(await mk(async () => { throw Object.assign(new Error('x'), { code: 'HTTP', httpStatus: 403, body: 'no' }); }).upload(it), { status: 403, message: 'no' });
  assert.equal((await mk(async () => { throw new Error('offline'); }).upload(it)).status, 0);
  assert.deepEqual(await capacitorDeps({ Filesystem: {}, FileTransfer: {} }, N, { token: async () => null, origin: 'x' }).upload(it), { status: 401 });
  assert.equal(calls[0].url, 'https://ops.example.com/api/v1/field/photos/upload?project=7');
  assert.equal(calls[0].fileKey, 'original');
  assert.equal(calls[0].headers.Authorization, 'Bearer rhd_x');
  assert.equal(calls[0].params.lat, '38.1');
  await mk(async () => ({ responseCode: '201' })).upload({ ...it, stage: 'damage', caption: 'Lifted flashing', captionSource: 'voice' });
  assert.equal(calls.at(-1).params.stage, 'damage');
  assert.equal(calls.at(-1).params.caption, 'Lifted flashing');
  assert.equal(calls.at(-1).params.caption_source, 'voice');
});


test('two captures queued during an upload survive a restart and reach the job once each', async () => {
  const t = await tenant();
  const { token } = await devices.issueDeviceToken({ user: { id: t.userId, session_version: 0 }, workspaceId: t.workspaceId });
  const deps = memoryDeps(token);
  const realUpload = deps.upload;
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let resumed = false;
  let first;
  deps.upload = async item => {
    started.resolve();
    await resume.promise;
    return item.client_uuid === first.client_uuid || resumed ? realUpload(item) : { status: 0 };
  };
  const queue = createQueue(deps);
  const photo = { base64: JPEG, projectId: t.projectId, jobId: t.jobId };
  first = await queue.add(photo);
  const inFlight = queue.flush();
  await started.promise;
  // Separate photos get distinct JPEG comment segments; the server deduplicates identical bytes.
  const extra = await Promise.all([1, 2].map(marker => {
    const image = Buffer.from(JPEG, 'base64');
    const bytes = Buffer.concat([image.subarray(0, -2), Buffer.from([255, 254, 0, 3, marker]), image.subarray(-2)]);
    return queue.add({ ...photo, base64: bytes.toString('base64') });
  }));
  resume.resolve();
  await inFlight;
  const reopened = createQueue(deps);
  assert.equal(await reopened.pending(), 2);
  resumed = true;
  await reopened.flush();
  const rows = await q('SELECT client_uuid FROM field_photos WHERE job_id=?', [t.jobId]);
  assert.deepEqual(rows.map(row => row.client_uuid).sort(), [first, ...extra].map(item => item.client_uuid).sort());
  assert.equal(deps.disk.size, 0);
});

test('an unreadable iPhone index stays intact and refused files remain visible', async () => {
  const N = { fs: 'Filesystem', transfer: 'FileTransfer' };
  const missing = Object.assign(Error('missing'), { code: 'OS-PLUG-FILE-0008' });
  const broken = Object.assign(Error('temporarily unavailable'), { code: 'OS-PLUG-FILE-0013' });
  let contents = missing;
  let writes = 0;
  const fs = { readFile: async () => { if (contents instanceof Error) throw contents; return { data: contents }; }, writeFile: async () => { writes++; return { uri: 'saved-photo' }; } };
  const deps = capacitorDeps({ Filesystem: fs }, N, { origin: 'https://example.invalid' });
  assert.deepEqual(await deps.store.load(), []);
  contents = broken;
  await assert.rejects(deps.store.load(), /temporarily unavailable/);
  contents = 'invalid json';
  await assert.rejects(createQueue(deps).flush(), SyntaxError);
  assert.equal(writes, 0);
  assert.match(queueStatus([{ state: 'rejected' }]), /refused.*kept on this device/);
});
