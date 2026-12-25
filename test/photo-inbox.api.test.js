// test/photo-inbox.api.test.js — Photo Inbox (2026-10-23, migration 320) through the real app and store: folders,
// unfiled uploads into a folder, filing a selection to a job (with a stage), the photo page "Move to job", GPS
// auto-file, the Drive copy following a moved photo, and the Google Photos Picker import with Google stubbed out.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-inbox-'));
process.env.FILE_STORAGE_DIR = STORE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const photos = await import('../src/field/photos.js');
const inbox = await import('../src/field/photo-inbox.js');
const gp = await import('../src/field/gphotos.js');
const { relocatePhoto, mirrorDeps } = await import('../src/jobs/field_photo_mirror.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
async function tenant(email = 'a@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  return { scope, b, pid: p.insertId };
}
function multipart(fields, files) {
  const boundary = `----rh${crypto.randomBytes(8).toString('hex')}`;
  const chunks = [];
  for (const [k, v] of Object.entries(fields)) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) { chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`)); chunks.push(f.data, Buffer.from('\r\n')); }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const upload = (t, fields) => {
  const m = multipart({ client_uuid: crypto.randomUUID(), ...fields }, [{ name: 'original', filename: 'IMG_1.jpg', type: 'image/jpeg', data: Buffer.concat([JPEG, crypto.randomBytes(8)]) }, { name: 'thumb', filename: 't.jpg', type: 'image/jpeg', data: JPEG }]);
  return t.b.request({ method: 'POST', url: `/api/v1/field/photos/upload?project=${t.pid}`, payload: m.payload, headers: m.headers });
};
const add = (scope, o = {}) => photos.insertPhoto(scope, { client_uuid: crypto.randomUUID(), thumb: JPEG, ...o });

test('upload into a folder lands unfiled, queues no Drive copy, and the folder counts it', async () => {
  const t = await tenant();
  const f = await t.b.post(`/api/v1/field/photo-folders?project=${t.pid}`, { name: 'Phone dump Oct 23' });
  assert.equal(f.statusCode, 200, f.body);
  const folder = f.json();
  assert.equal(folder.name, 'Phone dump Oct 23');
  const r = await upload(t, { folder_id: folder.id, taken_at: '2026-10-22T18:30:05Z', lat: '37.74', lng: '-84.29' });
  assert.equal(r.statusCode, 200, r.body);
  const photo = r.json().photo;
  assert.equal(photo.job_id, null);
  assert.equal(Number(photo.folder_id), folder.id);
  const mirror = await q("SELECT id FROM jobs WHERE type='field/photo-mirror'");
  assert.equal(mirror.length, 0, 'an unfiled photo is copied to Drive only once it is filed');
  const list = (await t.b.get(`/api/v1/field/photo-folders?project=${t.pid}`)).json().items;
  assert.deepEqual(list.map(x => [x.name, x.unfiled, x.total]), [['Phone dump Oct 23', 1, 1]]);
  const view = (await t.b.get(`/api/v1/field/photo-inbox?project=${t.pid}&folder=${folder.id}`)).json();
  assert.equal(view.unfiled, 1);
  assert.deepEqual(view.items.map(i => i.id), [photo.id]);
  assert.equal(view.days[0].day, '2026-10-22');
});

test('a folder from another project is refused (404) and nothing is stored', async () => {
  const t = await tenant('a@example.com');
  const other = await tenant('b@example.com');
  const theirs = await inbox.createFolder(other.scope, { name: 'Theirs' });
  const r = await upload(t, { folder_id: theirs.id });
  assert.equal(r.statusCode, 404, r.body);
  assert.equal((await one('SELECT COUNT(*) AS n FROM field_photos')).n, 0);
});

test('filing a selection to a job sets the stage, logs both sides, and queues the Drive copy; undo puts them back', async () => {
  const t = await tenant();
  const job = await field.createJobTx(t.scope, { customer_name: 'Russ Smith' });
  const folder = await inbox.createFolder(t.scope, {});
  const a = await add(t.scope, { folder_id: folder.id });
  const b = await add(t.scope, { folder_id: folder.id });
  const r = await t.b.post(`/api/v1/field/photos/move?project=${t.pid}`, { ids: [a.id, b.id], job_id: job.id, stage: 'before' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().moved, 2);
  const rows = await q('SELECT job_id, stage, folder_id FROM field_photos ORDER BY id');
  assert.deepEqual(rows.map(x => [Number(x.job_id), x.stage, Number(x.folder_id)]), [[job.id, 'before', folder.id], [job.id, 'before', folder.id]]);
  assert.match((await one("SELECT said FROM field_log WHERE job_id=? AND kind='photo' ORDER BY id DESC LIMIT 1", [job.id])).said, /2 photos moved here \(before\)/);
  assert.equal((await q("SELECT id FROM jobs WHERE type='field/photo-mirror'")).length, 2);
  const counts = await inbox.listFolders(t.scope);
  assert.deepEqual(counts.map(x => [x.unfiled, x.total]), [[0, 2]]);
  const undo = await t.b.post(`/api/v1/field/photos/move?project=${t.pid}`, { ids: [a.id, b.id], job_id: 'none' });
  assert.equal(undo.json().moved, 2);
  assert.equal(await inbox.unfiledCount(t.scope), 2);
  const bad = await t.b.post(`/api/v1/field/photos/move?project=${t.pid}`, { ids: [a.id], job_id: job.id, stage: 'sideways' });
  assert.equal(bad.statusCode, 400);
});

test('photo page: Move to job, then back to Needs job', async () => {
  const t = await tenant();
  const j1 = await field.createJobTx(t.scope, { customer_name: 'Wrong Job' });
  const j2 = await field.createJobTx(t.scope, { customer_name: 'Right Job' });
  const p = await add(t.scope, { job_id: j1.id });
  const page = await t.b.get(`/field/photo?project=${t.pid}&id=${p.id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /name="job_id"/);
  const r = await t.b.post(`/field/photo?project=${t.pid}`, { action: 'move', id: p.id, job_id: j2.id, from: 'inbox' });
  assert.equal(r.statusCode, 302, r.body);
  assert.match(r.headers.location, /saved=move/);
  assert.match(r.headers.location, /from=inbox/);
  assert.equal(Number((await one('SELECT job_id FROM field_photos WHERE id=?', [p.id])).job_id), j2.id);
  const back = await t.b.post(`/field/photo?project=${t.pid}`, { action: 'move', id: p.id, job_id: '' });
  assert.equal(back.statusCode, 302);
  assert.equal((await one('SELECT job_id FROM field_photos WHERE id=?', [p.id])).job_id, null);
  const after = await t.b.get(`/field/photo?project=${t.pid}&id=${p.id}&saved=move`);
  assert.match(after.body, /to the inbox \(Needs job\)/);
});

test('inbox page renders folders, day groups and tiles; Auto-file by GPS shows the plan, then files only on apply', async () => {
  const t = await tenant();
  const job = await field.createJobTx(t.scope, { customer_name: 'Gorge Cabin', address: '1 Main St, Slade, KY' });
  await q('UPDATE field_jobs SET lat=?, lng=? WHERE id=?', [37.74, -84.29, job.id]);
  const folder = await inbox.createFolder(t.scope, { name: 'Roof walk' });
  const near = await add(t.scope, { folder_id: folder.id, lat: 37.7401, lng: -84.29, taken_at: '2026-10-21T15:00:00Z' });
  const far = await add(t.scope, { folder_id: folder.id, lat: 38.2, lng: -84.6, taken_at: '2026-10-21T16:00:00Z' });
  const none = await add(t.scope, { folder_id: folder.id, taken_at: '2026-10-20T16:00:00Z' });
  const page = await t.b.get(`/field/photo-inbox?project=${t.pid}&folder=${folder.id}`);
  assert.equal(page.statusCode, 200, page.body);
  assert.match(page.body, /id="pi-root"/);
  assert.match(page.body, /Roof walk/);
  for (const p of [near, far, none]) assert.match(page.body, new RegExp(`data-id="${p.id}"`));
  assert.match(page.body, new RegExp(`data-lat="37.7401"`));
  const plan = await t.b.post(`/api/v1/field/photo-inbox/autofile?project=${t.pid}`, { folder_id: folder.id, apply: false });
  assert.equal(plan.statusCode, 200, plan.body);
  const pj = plan.json();
  assert.deepEqual(pj.groups.map(g => [g.job_id, g.ids]), [[job.id, [near.id]]]);
  assert.deepEqual([pj.no_match, pj.no_gps], [[far.id], [none.id]]);
  assert.equal(await inbox.unfiledCount(t.scope), 3, 'the plan alone files nothing');
  const done = await t.b.post(`/api/v1/field/photo-inbox/autofile?project=${t.pid}`, { folder_id: folder.id, apply: true });
  assert.equal(done.json().filed, 1);
  assert.equal(Number((await one('SELECT job_id FROM field_photos WHERE id=?', [near.id])).job_id), job.id);
  assert.equal(await inbox.unfiledCount(t.scope), 2);
});

test('folders: default name, rename, hide; an empty folder older than an hour drops out of the list', async () => {
  const t = await tenant();
  const f = await inbox.createFolder(t.scope, {});
  assert.match(f.name, /^Upload [A-Z][a-z]{2} \d{1,2}, \d{4}$/);
  const r = await t.b.request({ method: 'PATCH', url: `/api/v1/field/photo-folders/${f.id}?project=${t.pid}`, payload: { name: 'Smith roof' } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().name, 'Smith roof');
  const h = await t.b.request({ method: 'PATCH', url: `/api/v1/field/photo-folders/${f.id}?project=${t.pid}`, payload: { archived: true } });
  assert.equal(h.statusCode, 200);
  assert.equal((await inbox.listFolders(t.scope)).length, 0);
  const stale = await inbox.createFolder(t.scope, { name: 'Closed picker' });
  assert.equal((await inbox.listFolders(t.scope)).length, 1, 'a new empty folder shows');
  await q('UPDATE field_photo_folders SET created_at = NOW() - INTERVAL 2 HOUR WHERE id=?', [stale.id]);
  assert.equal((await inbox.listFolders(t.scope)).length, 0);
});

test('a photo already in Drive that moves to another job has its Drive file moved into the new job folder', async () => {
  const t = await tenant();
  await q('INSERT INTO field_workspace_kv (workspace_id, k, v) VALUES (?,?,?)', [t.scope.workspaceId, `drive_mirror.project.${t.pid}`, '1']);
  const j1 = await field.createJobTx(t.scope, { customer_name: 'Old' });
  const j2 = await field.createJobTx(t.scope, { customer_name: 'New' });
  await q('UPDATE field_jobs SET drive_folder_id=? WHERE id=?', ['JOB2', j2.id]);
  const p = await add(t.scope, { job_id: j1.id });
  await q("UPDATE field_photos SET upload_status='mirrored', drive_file_id='F1', storage_path=NULL WHERE id=?", [p.id]);
  await photos.movePhotos(t.scope, { ids: [p.id], job_id: j2.id });
  const queued = await q("SELECT payload FROM jobs WHERE type='field/photo-relocate'");
  assert.equal(queued.length, 1);
  const calls = [];
  const saved = { ...mirrorDeps };
  mirrorDeps.token = async () => 'tok';
  mirrorDeps.http = async (url, opts = {}) => {
    calls.push([opts.method || 'GET', String(url)]);
    if (String(url).includes('/files?') && String(url).includes('q=')) return new Response(JSON.stringify({ files: [{ id: 'PHOTOS2', name: 'Photos' }] }), { status: 200 });
    if ((opts.method || 'GET') === 'GET') return new Response(JSON.stringify({ id: 'F1', parents: ['PHOTOS1'] }), { status: 200 });
    return new Response(JSON.stringify({ id: 'F1', webViewLink: 'https://drive/F1' }), { status: 200 });
  };
  try {
    const out = await relocatePhoto({ payload: { photo_id: p.id }, workspace_id: t.scope.workspaceId });
    assert.equal(out.result.folder, 'PHOTOS2');
    const patch = calls.find(c => c[0] === 'PATCH');
    assert.ok(patch, JSON.stringify(calls));
    assert.match(patch[1], /addParents=PHOTOS2/);
    assert.match(patch[1], /removeParents=PHOTOS1/);
  } finally { Object.assign(mirrorDeps, saved); }
});

test('Google Photos: not connected asks to connect; a picked session imports into a new folder, unsupported types fail cleanly', async () => {
  const t = await tenant();
  const prev = { ...config.google };
  config.google.clientId = 'cid'; config.google.clientSecret = 'secret';
  const savedHttp = gp.deps.http;
  try {
    const first = await t.b.post(`/api/v1/field/gphotos/sessions?project=${t.pid}`, { next: `/field/photo-inbox?project=${t.pid}` });
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().state, 'needs_connect');
    assert.match(first.json().connect_url, /^\/connect\/google\?gphotos=1&next=/);
    const consent = await t.b.get(first.json().connect_url);
    assert.equal(consent.statusCode, 302);
    assert.match(consent.headers.location, /photospicker\.mediaitems\.readonly/);
    assert.doesNotMatch(consent.headers.location, /analytics|drive/);

    await gp.saveTokens(t.scope.workspaceId, t.scope.userId, { refresh_token: 'r', access_token: 'tok', expires_at: Date.now() + 3600000, scope: gp.PICKER_SCOPE });
    let picked = false;
    gp.deps.http = async (url, opts = {}) => {
      const u = String(url); const m = opts.method || 'GET';
      assert.equal(opts.headers?.Authorization, 'Bearer tok');
      if (m === 'POST' && u.endsWith('/v1/sessions')) return new Response(JSON.stringify({ id: 'gs1', pickerUri: 'https://photos.google.com/picker/gs1', pollingConfig: { pollInterval: '3s' }, expireTime: new Date(Date.now() + 3600000).toISOString() }), { status: 200 });
      if (m === 'GET' && u.endsWith('/v1/sessions/gs1')) return new Response(JSON.stringify({ id: 'gs1', mediaItemsSet: picked }), { status: 200 });
      if (m === 'DELETE') return new Response('{}', { status: 200 });
      if (u.includes('/v1/mediaItems?')) return new Response(JSON.stringify({ mediaItems: [
        { id: 'm1', createTime: '2026-10-20T15:00:00Z', type: 'PHOTO', mediaFile: { baseUrl: 'https://lh3.test/m1', mimeType: 'image/jpeg', filename: 'IMG_1.jpg', mediaFileMetadata: { width: 4032, height: 3024 } } },
        { id: 'm2', createTime: '2026-10-20T15:01:00Z', type: 'PHOTO', mediaFile: { baseUrl: 'https://lh3.test/m2', mimeType: 'image/svg+xml', filename: 'logo.svg' } },
      ] }), { status: 200 });
      if (u === 'https://lh3.test/m1=d') return new Response(Buffer.concat([JPEG, Buffer.from('m1')]), { status: 200 });
      if (u === 'https://lh3.test/m1=w400-h400-no') return new Response(JPEG, { status: 200 });
      return new Response('{}', { status: 404 });
    };
    const start = await t.b.post(`/api/v1/field/gphotos/sessions?project=${t.pid}`, {});
    assert.equal(start.statusCode, 200, start.body);
    const s = start.json();
    assert.equal(s.picker_uri, 'https://photos.google.com/picker/gs1/autoclose');
    assert.equal(s.poll_ms, 3000);
    const waiting = await t.b.get(`/api/v1/field/gphotos/sessions/${s.session.id}?project=${t.pid}`);
    assert.equal(waiting.json().session.status, 'picking');
    picked = true;
    const queued = [];
    const polled = await gp.pollSession(t.scope, { id: s.session.id }, { enqueueJob: async (row) => queued.push(row.id) });
    assert.equal(polled.session.status, 'importing');
    assert.equal(polled.session.total, 2);
    assert.deepEqual(queued, [s.session.id]);
    const job = { payload: { session_id: s.session.id, run: 0 }, workspace_id: t.scope.workspaceId };
    const r1 = await gp.runImport(job);
    assert.equal(r1.done, false);
    const r2 = await gp.runImport({ ...job, payload: r1.payload });
    assert.equal(r2.done, true);
    const sess = (await gp.readSession(t.scope, { id: s.session.id })).session;
    assert.deepEqual([sess.status, sess.done, sess.failed], ['done', 1, 1]);
    const item = await one("SELECT error FROM field_gphotos_items WHERE media_id='m2'");
    assert.match(item.error, /image\/svg\+xml is not supported/);
    const ph = await one('SELECT job_id, folder_id, device, taken_at, thumb IS NOT NULL AS has_thumb FROM field_photos');
    assert.equal(ph.job_id, null);
    assert.equal(Number(ph.folder_id), sess.folder_id);
    assert.equal(ph.device, 'Google Photos');
    assert.equal(new Date(ph.taken_at).toISOString(), '2026-10-20T15:00:00.000Z');
    assert.equal(Number(ph.has_thumb), 1);
    const again = await gp.runImport({ ...job, payload: { session_id: s.session.id, run: 2 } });
    assert.equal(again.result.skipped, 'done', 'a finished import never runs twice');
    const other = await tenant('b@example.com');
    const peek = await other.b.get(`/api/v1/field/gphotos/sessions/${s.session.id}?project=${other.pid}`);
    assert.equal(peek.statusCode, 404, 'another login never sees this import');
  } finally { gp.deps.http = savedHttp; Object.assign(config.google, prev); }
});
