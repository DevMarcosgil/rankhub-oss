// Exercise the public host, real MariaDB thumbnail lookup and actual PDF, offline.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { PDFDocument, PDFName } from '@cantoo/pdf-lib';
import { ensureTestDb, resetTables } from './helpers.js';
import { encodeJpeg } from '../src/field/exif-strip.js';

const { BEATTYVILLE_FACILITY: pilot } = await import('../src/facility/beattyville-pilot-pack.js');
const { installBeattyvilleHostRouting, signSessionToken } = await import('../src/routes/facility-public.js');
const { config } = await import('../src/config.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { createJobTx } = await import('../src/field/store.js');
const { insertPhoto, trashPhoto } = await import('../src/field/photos.js');
let job, other, live, loose, deleted, scope;
const app = Fastify();
const thumb = encodeJpeg({ width: 8, height: 8, rgb: Buffer.alloc(192, 91) });

before(async () => {
  await ensureTestDb();
  await resetTables();
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email: 'crew@example.com', password: 'fixture-only-123', workspaceName: 'Facility',
  });
  scope = { workspaceId, userId, role: 'owner', projectId: pilot.project_id };
  await q('INSERT INTO projects (id,workspace_id,name,domain) VALUES (?,?,?,?)', [scope.projectId, workspaceId, 'Facility', 'facility.example']);
  job = (await createJobTx(scope, { customer_name: 'Alex', description: 'Lobby', status: 'Needs Bid' })).id;
  other = (await createJobTx(scope, { customer_name: 'Sid', description: 'Hall', status: 'Needs Bid' })).id;
  const photo = async (job_id, caption) => (await insertPhoto(scope, {
    client_uuid: crypto.randomUUID(), job_id, caption, thumb, mime: 'image/heic',
  })).id;
  live = await photo(job, 'Lobby door');
  loose = await photo(null, 'Private');
  deleted = await photo(job, 'Removed');
  await trashPhoto(scope, { id: deleted });
  await photo(other, 'Other door');
  await photo(other, 'Other window');
  installBeattyvilleHostRouting(app);
});
after(async () => { await app.close(); await closePool(); });

function get(url, role = 'elder') {
  const token = role && signSessionToken({ role, name: 'Sam' }, config.sessionSecret);
  return app.inject({ url, headers: { host: pilot.public_domain, cookie: token ? 'bvf_auth=' + encodeURIComponent(token) : '' } });
}

async function imageCount(id) {
  const response = await get('/pdf?job=' + id);
  assert.equal(response.statusCode, 200);
  const pdf = await PDFDocument.load(response.rawPayload);
  return pdf.context.enumerateIndirectObjects().filter(([, object]) =>
    object.dict?.get(PDFName.of('Subtype'))?.toString() === '/Image').length;
}

test('project sheets embed only the selected job’s live gallery thumbnails', async () => {
  assert.equal(await imageCount(job), 1);
  assert.equal(await imageCount(other), 2);
  assert.equal((await get('/pdf?job=' + job, 'volunteer')).statusCode, 404);
});

test('direct thumbnail links respect gallery access and use the preview type', async () => {
  for (const id of [deleted, loose]) assert.equal((await get('/photo/' + id)).statusCode, 404);
  for (const role of ['', 'volunteer']) assert.equal((await get('/photo/' + live, role)).statusCode, 404);
  const response = await get('/photo/' + live);
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['content-type'], 'image/jpeg');
  assert.deepEqual(response.rawPayload, thumb);
});

test('invalid annotations fall back to the real thumb, archived jobs lose access', async () => {
  await q('UPDATE field_photos SET annotated_thumb=? WHERE workspace_id=? AND project_id=? AND id=?', [Buffer.from('invalid'), scope.workspaceId, scope.projectId, live]);
  assert.equal(await imageCount(job), 1);
  assert.deepEqual((await get('/photo/' + live)).rawPayload, thumb);
  await q('UPDATE field_jobs SET archived_at=NOW() WHERE workspace_id=? AND project_id=? AND id=?', [scope.workspaceId, scope.projectId, job]);
  assert.equal((await get('/photo/' + live)).statusCode, 404);
  assert.equal((await get('/pdf?job=' + job)).statusCode, 404);
});

test('volunteers see their assigned work only, including linked previews and PDFs', async () => {
  await q('INSERT INTO field_maintenance_rules (workspace_id,project_id,job_template_id,last_job_id,assignee_name) VALUES (?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, 1, other, 'Sam']);
  const { id } = (await q('SELECT id FROM field_photos WHERE workspace_id=? AND project_id=? AND job_id=? LIMIT 1', [scope.workspaceId, scope.projectId, other]))[0];
  assert.equal((await get('/photo/' + id, 'volunteer')).statusCode, 200);
  assert.equal((await get('/pdf?job=' + other, 'volunteer')).statusCode, 200);
  assert.equal((await get('/pdf?card=SF1-01', 'volunteer')).statusCode, 404);
  await q('UPDATE field_maintenance_rules SET active=0 WHERE workspace_id=? AND project_id=? AND last_job_id=?', [scope.workspaceId, scope.projectId, other]);
  assert.equal((await get('/photo/' + id, 'volunteer')).statusCode, 404);
});
