// Job photo and document folders: the file stays on this job, trashed photos stay out, documents follow their permissions.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-job-files-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { toRestCall } from '../src/api/mcp-tools.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

async function photo(t, jobId, { deleted = false, name = 'north.jpg' } = {}) {
  const r = await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, original_name, deleted_at) VALUES (?,?,?,?,?,?)', [t.workspaceId, t.projectId, jobId, crypto.randomUUID(), name, deleted ? new Date() : null]);
  return Number(r.insertId);
}
async function doc(t, jobId, { access = 'team', name = 'contract.pdf' } = {}) {
  const r = await q('INSERT INTO field_documents (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key, access) VALUES (?,?,?,?,?,?,?,?,?)', [t.workspaceId, t.projectId, jobId, name, 'application/pdf', 12, crypto.randomBytes(32).toString('hex'), `k-${crypto.randomUUID()}`, access]);
  return Number(r.insertId);
}

test('a folder files a photo onto this job only, and a trashed photo and another company are left out', async () => {
  const a = await H.tenant('files-a@example.com');
  const b = await H.tenant('files-b@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Ada', address: '1 Oak St' });
  const other = await a.must('board', { action: 'create', customer_name: 'Bea', address: '2 Oak St' });
  const live = await photo(a, job.id, { name: 'live.jpg' });
  const trash = await photo(a, job.id, { name: 'trash.jpg', deleted: true });
  const teamDoc = await doc(a, job.id, { name: 'scope.pdf' });
  const ownerDoc = await doc(a, job.id, { name: 'private.pdf', access: 'owner' });
  const made = await a.must('estimates', { action: 'create', job_id: job.id, name: 'Hail', kind: 'structure' });
  const room = await a.must('estimate', { action: 'area-save', id: made.id, revision: made.revision, area: { kind: 'room', name: 'Kitchen', geometry: { length_ft: 8, width_ft: 8, height_ft: 8 } } });
  const foreignEst = await a.must('estimates', { action: 'create', job_id: other.id, name: 'Other', kind: 'structure' });
  const foreignRoom = await a.must('estimate', { action: 'area-save', id: foreignEst.id, revision: foreignEst.revision, area: { kind: 'room', name: 'Other room', geometry: { length_ft: 4, width_ft: 4, height_ft: 8 } } });

  const html = await a.html(`/field/job-files?project=${a.projectId}&job=${job.id}`);
  assert.match(html, /Job files/);
  assert.match(html, /live.jpg/);
  assert.equal(html.includes('trash.jpg'), false);
  assert.match(html, /scope.pdf/);
  assert.match(html, /private.pdf/);

  const folder = await a.must('job-files', { action: 'folder-save', job_id: job.id, job: job.id, name: 'Roof' });
  const filed = await a.must('job-files', { action: 'file-items', job_id: job.id, job: job.id, pick: `photo:${live}`, folder_id: folder.id, area_id: room.area.id });
  assert.equal(filed.filed, 1);
  const row = (await q('SELECT job_folder_id, group_area_id FROM field_photos WHERE id=?', [live]))[0];
  assert.equal(Number(row.job_folder_id), folder.id);
  assert.equal(Number(row.group_area_id), room.area.id);

  const wrongRoom = await a.act('job-files', { action: 'file-items', job_id: job.id, job: job.id, pick: `photo:${live}`, area_id: foreignRoom.area.id });
  assert.equal(wrongRoom.statusCode, 404);
  assert.equal(Number((await q('SELECT group_area_id FROM field_photos WHERE id=?', [live]))[0].group_area_id), room.area.id);

  const trashed = await a.act('job-files', { action: 'file-items', job_id: job.id, job: job.id, pick: `photo:${trash}`, folder_id: folder.id });
  assert.equal(trashed.statusCode, 404);
  assert.equal((await q('SELECT job_folder_id FROM field_photos WHERE id=?', [trash]))[0].job_folder_id, null);

  const page = await a.read('job-files', `&job=${job.id}`);
  assert.deepEqual(page.extra.items.map((i) => i.name).sort(), ['live.jpg', 'private.pdf', 'scope.pdf']);

  const crew = await H.withRole(a, 'files-crew@example.com', ['jobs.view', 'jobs.edit', 'documents.view', 'documents.edit'], 'Staff');
  const hidden = await crew.read('job-files', `&job=${job.id}`);
  assert.deepEqual(hidden.extra.items.map((i) => i.name).sort(), ['live.jpg', 'scope.pdf']);
  const ownerFile = await crew.act('job-files', { action: 'file-items', job_id: job.id, job: job.id, pick: `document:${ownerDoc}`, folder_id: folder.id });
  assert.equal(ownerFile.statusCode, 404);

  const noDocs = await H.withRole(a, 'files-nodoc@example.com', ['jobs.view', 'jobs.edit'], 'Photos only');
  const photosOnly = await noDocs.read('job-files', `&job=${job.id}`);
  assert.deepEqual(photosOnly.extra.items.map((i) => i.name), ['live.jpg']);
  const deniedDoc = await noDocs.act('job-files', { action: 'file-items', job_id: job.id, job: job.id, pick: `document:${teamDoc}`, folder_id: folder.id });
  assert.equal(deniedDoc.statusCode, 404);

  const stranger = await b.act('job-files', { job: job.id });
  assert.equal(stranger.statusCode, 404);
  const steal = await b.act('job-files', { action: 'file-items', job_id: job.id, job: job.id, pick: `photo:${live}`, folder_id: folder.id });
  assert.equal(steal.statusCode, 404);

  const assigned = await H.withRole(a, 'files-assigned@example.com', ['jobs.view', 'jobs.edit', 'jobs.assigned_only'], 'Crew');
  const blocked = await assigned.act('job-files', { job: job.id });
  assert.equal(blocked.statusCode, 404);
});

function unzip(buf) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-job-zip-'));
  const file = path.join(dir, 'in.zip');
  fs.writeFileSync(file, buf);
  const r = spawnSync('python3', ['-c', `
import json, sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
print(json.dumps([{"name": i.filename, "method": i.compress_type, "data": z.read(i).hex()} for i in z.infolist()]))
`, file], { encoding: 'utf8' });
  fs.rmSync(dir, { recursive: true, force: true });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout || 'unzip failed');
  return JSON.parse(r.stdout).map((e) => ({ name: e.name, method: e.method, data: Buffer.from(e.data, 'hex') }));
}

test('selected job files download as a zip, and another company is refused', async () => {
  const files = await import('../src/field/files.js');
  const a = await H.tenant('files-zip@example.com');
  const b = await H.tenant('files-zip-other@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Ada', address: '1 Oak St' });
  const photoPath = path.join(process.env.FILE_STORAGE_DIR, 'live.jpg');
  fs.writeFileSync(photoPath, Buffer.from('jpeg-bytes'));
  await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, original_name, mime, storage_path, bytes) VALUES (?,?,?,?,?,?,?,?)', [a.workspaceId, a.projectId, job.id, crypto.randomUUID(), 'live.jpg', 'image/jpeg', photoPath, 10]);
  const stored = await files.putBytes(a.scope, Buffer.from('%PDF-1.4 hello'));
  await q('INSERT INTO field_documents (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key, access) VALUES (?,?,?,?,?,?,?,?,?)', [a.workspaceId, a.projectId, job.id, 'scope.pdf', 'application/pdf', stored.size_bytes, stored.sha256, stored.storage_key, 'team']);

  const html = await a.html(`/field/job-files?project=${a.projectId}&job=${job.id}`);
  assert.match(html, /Download zip/);

  const posted = await a.act('job-files', { action: 'zip-download', job_id: job.id, job: job.id, all: '1' });
  assert.equal(posted.statusCode, 200, String(posted.body).slice(0, 400));
  const body = posted.json();
  const zipped = body.result;
  assert.equal(zipped.files, 2);
  assert.equal(zipped.filename, `job-${job.id}-files.zip`);
  assert.equal(zipped.base64, undefined);
  assert.equal('sha256' in zipped, false);
  assert.match(zipped.url, new RegExp(`/api/v1/field/job-files\\.zip\\?project=${a.projectId}&job_id=${job.id}&all=1`));
  assert.deepEqual(body.extra.zip, zipped);
  assert.ok(JSON.stringify(zipped).length < 500, 'the tool reply is the link, not the archive');

  const readFile = fs.promises.readFile;
  const buffered = [];
  fs.promises.readFile = async (p, ...rest) => {
    const s = String(p);
    if (s.endsWith('live.jpg') || s.endsWith(stored.storage_key)) buffered.push(s);
    return readFile(p, ...rest);
  };
  let get;
  try {
    get = await a.b.get(`/api/v1/field/job-files.zip?project=${a.projectId}&job=${job.id}&all=1`);
  } finally {
    fs.promises.readFile = readFile;
  }
  assert.deepEqual(buffered, [], 'the route does not read a selected file into a buffer');
  assert.equal(get.statusCode, 200, String(get.body).slice(0, 300));
  assert.match(String(get.headers['content-disposition'] || ''), /job-\d+-files\.zip/);
  assert.match(String(get.headers['content-type'] || ''), /zip/);
  const entries = unzip(get.rawPayload);
  assert.deepEqual(entries.map((e) => [e.name, e.method, e.data.toString()]), [['live.jpg', 0, 'jpeg-bytes'], ['scope.pdf', 0, '%PDF-1.4 hello']]);

  const fromTool = await a.b.get(zipped.url);
  assert.equal(fromTool.statusCode, 200, String(fromTool.body).slice(0, 300));
  assert.deepEqual(unzip(fromTool.rawPayload).map((e) => e.name), ['live.jpg', 'scope.pdf']);

  const denied = await b.b.get(`/api/v1/field/job-files.zip?project=${b.projectId}&job=${job.id}&all=1`);
  assert.equal(denied.statusCode, 404);
  assert.ok(toRestCall('field_job_files_zip', { job_id: job.id, all: true }).local?.isError);
});

test('the zip keeps the file cap, hides owner documents, and refuses a login that cannot see the job', async () => {
  const files = await import('../src/field/files.js');
  const a = await H.tenant('files-cap@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Ada', address: '1 Oak St' });
  const photoPath = path.join(process.env.FILE_STORAGE_DIR, 'north.jpg');
  fs.writeFileSync(photoPath, Buffer.from('north-bytes'));
  const messy = path.join(process.env.FILE_STORAGE_DIR, 'messy.jpg');
  fs.writeFileSync(messy, Buffer.from('messy-bytes'));
  const again = path.join(process.env.FILE_STORAGE_DIR, 'again.jpg');
  fs.writeFileSync(again, Buffer.from('north-bytes'));
  await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, original_name, mime, storage_path, bytes) VALUES (?,?,?,?,?,?,?,?)', [a.workspaceId, a.projectId, job.id, crypto.randomUUID(), '../a/b.jpg', 'image/jpeg', messy, 11]);
  await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, original_name, mime, storage_path, bytes) VALUES (?,?,?,?,?,?,?,?)', [a.workspaceId, a.projectId, job.id, crypto.randomUUID(), 'north.jpg', 'image/jpeg', photoPath, 11]);
  await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, original_name, mime, storage_path, bytes) VALUES (?,?,?,?,?,?,?,?)', [a.workspaceId, a.projectId, job.id, crypto.randomUUID(), 'north.jpg', 'image/jpeg', again, 11]);
  const trashed = await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, original_name, deleted_at) VALUES (?,?,?,?,?,?)', [a.workspaceId, a.projectId, job.id, crypto.randomUUID(), 'trash.jpg', new Date()]);
  const ownerBytes = Buffer.from('owner-only');
  const ownerStored = await files.putBytes(a.scope, ownerBytes);
  const ownerDoc = await q('INSERT INTO field_documents (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key, access) VALUES (?,?,?,?,?,?,?,?,?)', [a.workspaceId, a.projectId, job.id, 'private.pdf', 'application/pdf', ownerStored.size_bytes, ownerStored.sha256, ownerStored.storage_key, 'owner']);
  const ownerId = Number(ownerDoc.insertId);

  const named = unzip((await a.b.get(`/api/v1/field/job-files.zip?project=${a.projectId}&job_id=${job.id}&all=1`)).rawPayload);
  assert.deepEqual(named.map((e) => e.name), ['_a_b.jpg', 'north.jpg', 'north-2.jpg', 'private.pdf']);
  assert.ok(named[3].data.equals(ownerBytes));
  assert.equal((await a.b.get(`/api/v1/field/job-files.zip?project=${a.projectId}&job_id=${job.id}&pick=photo:${trashed.insertId}`)).statusCode, 404);

  const crew = await H.withRole(a, 'files-zip-crew@example.com', ['jobs.view', 'documents.view'], 'Crew');
  const hidden = await crew.b.get(`/api/v1/field/job-files.zip?project=${a.projectId}&job_id=${job.id}&pick=document:${ownerId}`);
  assert.equal(hidden.statusCode, 404);
  const noDocs = await H.withRole(a, 'files-zip-nodoc@example.com', ['jobs.view'], 'Photos only');
  assert.equal((await noDocs.b.get(`/api/v1/field/job-files.zip?project=${a.projectId}&job_id=${job.id}&pick=document:${ownerId}`)).statusCode, 404);
  const none = await H.withRole(a, 'files-zip-none@example.com', [], 'No jobs');
  assert.equal((await none.b.get(`/api/v1/field/job-files.zip?project=${a.projectId}&job_id=${job.id}&all=1`)).statusCode, 403);
  const assigned = await H.withRole(a, 'files-zip-assigned@example.com', ['jobs.view', 'jobs.assigned_only'], 'Assigned');
  assert.equal((await assigned.b.get(`/api/v1/field/job-files.zip?project=${a.projectId}&job_id=${job.id}&all=1`)).statusCode, 404);

  for (let i = 0; i < 501; i++) await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, original_name) VALUES (?,?,?,?,?)', [a.workspaceId, a.projectId, job.id, crypto.randomUUID(), `extra-${i}.jpg`]);
  const many = await a.b.get(`/api/v1/field/job-files.zip?project=${a.projectId}&job_id=${job.id}&all=1`);
  assert.equal(many.statusCode, 413, String(many.body).slice(0, 300));
  assert.match(many.json().message, /At most 500 files/);

  const other = await a.must('board', { action: 'create', customer_name: 'Bea', address: '2 Oak St' });
  const big = path.join(process.env.FILE_STORAGE_DIR, 'big.bin');
  const fd = fs.openSync(big, 'w');
  fs.ftruncateSync(fd, 1024 * 1024 * 1024 + 1);
  fs.closeSync(fd);
  const bigId = Number((await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, original_name, mime, storage_path, bytes) VALUES (?,?,?,?,?,?,?,?)', [a.workspaceId, a.projectId, other.id, crypto.randomUUID(), 'big.bin', 'application/octet-stream', big, 1024 * 1024 * 1024 + 1])).insertId);
  const over = await a.b.get(`/api/v1/field/job-files.zip?project=${a.projectId}&job_id=${other.id}&pick=photo:${bigId}`);
  assert.equal(over.statusCode, 413, String(over.body).slice(0, 300));
  assert.match(over.json().message, /more than 1024 MB/);
  assert.equal(String(over.body).startsWith('PK'), false);
});
