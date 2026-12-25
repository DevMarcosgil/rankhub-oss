// test/field.photos.perms.test.js — Jobs role permissions on the authenticated photo routes and tool pages
// (field-permissions-enforce for photos, 2026-10-04). Roles are made the way test/field.permissions.test.js makes them
// (team.createRole + team.setUserRole on a 'member' login). Fixture names are fake. Roles under test:
//   Crew    = jobs.view only: uploads, tags, comments, edits ITS OWN photos; 403 on anyone else's photo, move, share links
//   No view = documents.view only: 403 on every photo read (list, feed page)
//   Owner   = everything
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-photo-perms-'));
process.env.FILE_STORAGE_DIR = STORE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const browser = (userId, workspaceId) => createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
function multipart(fields, files) {
  const boundary = `----rh${crypto.randomBytes(8).toString('hex')}`;
  const chunks = [];
  for (const [k, v] of Object.entries(fields)) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`), f.data, Buffer.from('\r\n'));
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
// Each upload gets different bytes (a trailing comment varies the sha) so photos never share a stored file.
const upload = (u, pid, fields) => {
  const data = Buffer.concat([JPEG.subarray(0, -2), Buffer.from(crypto.randomBytes(4)), JPEG.subarray(-2)]);
  const m = multipart({ client_uuid: crypto.randomUUID(), ...fields }, [{ name: 'original', filename: 'IMG.jpg', type: 'image/jpeg', data }, { name: 'thumb', filename: 't.jpg', type: 'image/jpeg', data: JPEG }]);
  return u.b.request({ method: 'POST', url: `/api/v1/field/photos/upload?project=${pid}`, payload: m.payload, headers: m.headers });
};
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS photo perms' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'photoperms.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  return { scope, pid: p.insertId, userId, b: browser(userId, workspaceId) };
}
async function member(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.scope.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return { userId: r.insertId, b: browser(r.insertId, t.scope.workspaceId) };
}
const api = (u, method, url, payload) => u.b.request({ method, url, payload, headers: payload ? { 'content-type': 'application/json' } : {} });

test('crew (jobs.view only): uploads, annotates its own photo, tags, comments; 403 on someone else\'s photo, trash, move, share links', async () => {
  const t = await tenant();
  const crew = await member(t, 'crew@example.com', ['jobs.view']);
  const job = await field.createJobTx(t.scope, { customer_name: 'Zinnia Zelda' });
  const job2 = await field.createJobTx(t.scope, { customer_name: 'Yarrow Yates' });
  const P = `?project=${t.pid}`;

  // owner's photo (someone else's, for the crew)
  const theirs = await upload(t, t.pid, { job_id: job.id, stage: 'before' });
  assert.equal(theirs.statusCode, 200, theirs.body);
  const theirId = theirs.json().id;

  // crew uploads its own
  const mine = await upload(crew, t.pid, { job_id: job.id, stage: 'during' });
  assert.equal(mine.statusCode, 200, mine.body);
  const myId = mine.json().id;
  assert.equal(mine.json().photo.created_by, crew.userId);

  // reads
  const list = await api(crew, 'GET', `/api/v1/field/photos${P}`);
  assert.equal(list.statusCode, 200, list.body);
  assert.equal((await crew.b.get(`/field/feed${P}`)).statusCode, 200);

  // own photo: caption + annotations
  const rev = (await api(crew, 'GET', `/api/v1/field/photos/${myId}${P}`)).json().revision;
  const own = await api(crew, 'PATCH', `/api/v1/field/photos/${myId}${P}`, { revision: rev, caption: 'Ridge cap', annotations: [{ type: 'arrow', x1: 0.1, y1: 0.1, x2: 0.5, y2: 0.5, color: '#ff0000' }] });
  assert.equal(own.statusCode, 200, own.body);

  // someone else's photo: 403
  const revT = (await api(crew, 'GET', `/api/v1/field/photos/${theirId}${P}`)).json().revision;
  const other = await api(crew, 'PATCH', `/api/v1/field/photos/${theirId}${P}`, { revision: revT, caption: 'Nope' });
  assert.equal(other.statusCode, 403, other.body);
  assert.match(other.json().message, /jobs\.edit/);

  // tag + comment (crew writes)
  const tag = await api(crew, 'POST', `/api/v1/field/tags${P}`, { name: 'Ridge' });
  assert.equal(tag.statusCode, 200, tag.body);
  const tagged = await api(crew, 'POST', `/api/v1/field/photos/tag${P}`, { ids: [theirId], tag_ids: [tag.json().id] });
  assert.equal(tagged.statusCode, 200, tagged.body);
  const comment = await api(crew, 'POST', `/api/v1/field/photos/${theirId}/comments${P}`, { body: 'Looks good' });
  assert.equal(comment.statusCode, 200, comment.body);

  // office-only writes: 403
  assert.equal((await api(crew, 'DELETE', `/api/v1/field/photos/${theirId}${P}`)).statusCode, 403, 'trash someone else\'s photo');
  assert.equal((await api(crew, 'POST', `/api/v1/field/photos/move${P}`, { ids: [myId], job_id: job2.id })).statusCode, 403, 'move');
  assert.equal((await api(crew, 'POST', `/api/v1/field/share-links${P}`, { kind: 'gallery', photo_ids: [myId], title: 'X' })).statusCode, 403, 'share link create');
  // r11 photos (BUG-022): crews make before/after pairs (photos permission jobs.view + photo/job access), so 200 now.
  assert.equal((await api(crew, 'POST', `/api/v1/field/pairs${P}`, { job_id: job.id, before_photo_id: theirId, after_photo_id: myId })).statusCode, 200, 'pair create (r11 BUG-022)');
  assert.equal((await api(crew, 'POST', `/api/v1/field/photo-reports${P}`, { job_id: job.id, kind: 'photo_report', title: 'R' })).statusCode, 403, 'report create');
  assert.equal((await api(crew, 'POST', `/api/v1/field/snippets${P}`, { name: 'S', body: 'b' })).statusCode, 403, 'snippet write');
  assert.equal((await api(crew, 'POST', `/api/v1/field/recap${P}`, { on: '1' })).statusCode, 403, 'recap opt-in');
  // tool page: share action refused, trash someone else's photo refused, tag allowed
  const sharePage = await crew.b.post(`/field/share?format=json&project=${t.pid}`, { action: 'create', kind: 'gallery', photo_ids: String(myId), title: 'X' });
  assert.equal(sharePage.statusCode, 403, sharePage.body);
  const trashPage = await crew.b.post(`/field/photo?format=json&project=${t.pid}&id=${theirId}`, { action: 'trash' });
  assert.equal(trashPage.statusCode, 403, trashPage.body);
  const ownTrash = await api(crew, 'DELETE', `/api/v1/field/photos/${myId}${P}`);
  assert.equal(ownTrash.statusCode, 200, `own photo trash: ${ownTrash.body}`);
  assert.equal((await q('SELECT COUNT(*) AS n FROM field_photos WHERE id=? AND deleted_at IS NULL', [theirId]))[0].n, 1, 'their photo untouched');
});

test('no jobs.view: 403 on the photo list, the feed page and an upload', async () => {
  const t = await tenant();
  const none = await member(t, 'docs@example.com', ['documents.view']);
  const job = await field.createJobTx(t.scope, { customer_name: 'Zinnia Zelda' });
  const P = `?project=${t.pid}`;
  const list = await api(none, 'GET', `/api/v1/field/photos${P}`);
  assert.equal(list.statusCode, 403, list.body);
  assert.match(list.json().message, /jobs\.view/);
  assert.equal((await none.b.get(`/field/feed${P}`)).statusCode, 403);
  assert.equal((await none.b.get(`/field/feed?format=json&project=${t.pid}`)).statusCode, 403);
  assert.equal((await none.b.get(`/field/photos${P}`)).statusCode, 403);
  assert.equal((await none.b.get(`/field/share${P}`)).statusCode, 403);
  assert.equal((await upload(none, t.pid, { job_id: job.id })).statusCode, 403);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM field_photos'))[0].n), 0);
});

test('owner passes every gate: upload, PATCH, trash, move, share link, report, snippet, recap, pages', async () => {
  const t = await tenant();
  const job = await field.createJobTx(t.scope, { customer_name: 'Zinnia Zelda' });
  const job2 = await field.createJobTx(t.scope, { customer_name: 'Yarrow Yates' });
  const P = `?project=${t.pid}`;
  const up = await upload(t, t.pid, { job_id: job.id });
  assert.equal(up.statusCode, 200, up.body);
  const id = up.json().id;
  const rev = (await api(t, 'GET', `/api/v1/field/photos/${id}${P}`)).json().revision;
  assert.equal((await api(t, 'PATCH', `/api/v1/field/photos/${id}${P}`, { revision: rev, caption: 'Front' })).statusCode, 200);
  assert.equal((await api(t, 'POST', `/api/v1/field/photos/move${P}`, { ids: [id], job_id: job2.id })).statusCode, 200);
  const link = await api(t, 'POST', `/api/v1/field/share-links${P}`, { kind: 'gallery', photo_ids: [id], title: 'Gallery' });
  assert.equal(link.statusCode, 200, link.body);
  assert.equal((await api(t, 'POST', `/api/v1/field/photo-reports${P}`, { job_id: job2.id, kind: 'photo_report', title: 'R' })).statusCode, 200);
  assert.equal((await api(t, 'POST', `/api/v1/field/snippets${P}`, { name: 'S', body: 'b' })).statusCode, 200);
  assert.equal((await api(t, 'POST', `/api/v1/field/recap${P}`, { on: '1' })).statusCode, 200);
  for (const page of ['feed', 'photos', 'dashboard', 'camera', 'share', 'reports', 'snippets']) {
    assert.equal((await t.b.get(`/field/${page}${P}`)).statusCode, 200, page);
  }
  assert.equal((await t.b.get(`/field/photo${P}&id=${id}`)).statusCode, 200);
  // the public link stays outside the permission system: no session, no role, still answers
  const pub = await app.inject({ method: 'GET', url: `/g/${link.json().token}?format=json` });
  assert.equal(pub.statusCode, 200, pub.body);
  assert.equal((await api(t, 'DELETE', `/api/v1/field/photos/${id}${P}`)).statusCode, 200);
});
