// test/field.photos.api.test.js — upload + REST + public JSON routes (src/routes/field-photos.js) and the five
// photo tool pages, through the real app with a signed-in browser (CSRF handshake from test/helpers.js).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-photos-'));
process.env.FILE_STORAGE_DIR = STORE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const share = await import('../src/field/share.js');
const { mirrorPhoto, mirrorDeps, sweepStoredPhotos, ensurePhotoMirrorSweep } = await import('../src/jobs/field_photo_mirror.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  // r10 drive (BUG-001): Drive copies are per-project opt-in (default off); these tests exercise the mirror, so opt in.
  await q('INSERT INTO field_workspace_kv (workspace_id, k, v) VALUES (?,?,?)', [workspaceId, `drive_mirror.project.${p.insertId}`, '1']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { scope, b, pid: p.insertId };
}
// Hand-built multipart body (no dev dependency): fields, then files [{ name, filename, type, data }].
function multipart(fields, files) {
  const boundary = `----rh${crypto.randomBytes(8).toString('hex')}`;
  const chunks = [];
  for (const [k, v] of Object.entries(fields)) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`));
    chunks.push(f.data, Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const upload = (t, fields, files = [{ name: 'original', filename: 'IMG_1.jpg', type: 'image/jpeg', data: JPEG }, { name: 'thumb', filename: 't.jpg', type: 'image/jpeg', data: JPEG }]) => {
  const m = multipart(fields, files);
  return t.b.request({ method: 'POST', url: `/api/v1/field/photos/upload?project=${t.pid}`, payload: m.payload, headers: m.headers });
};

test('upload: happy path, duplicate is idempotent, client_uuid required, 30 MB refused (413)', async () => {
  const t = await tenant('a@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'Russ Smith' });
  const id = crypto.randomUUID();
  const r = await upload(t, { client_uuid: id, job_id: job.id, stage: 'before', caption: 'Front', lat: '37.74', lng: '-84.29', taken_at: '2026-10-04T14:00:00Z' });
  assert.equal(r.statusCode, 200, r.body);
  const body = r.json();
  assert.equal(body.duplicate, false);
  assert.equal(body.photo.storage_path, undefined, 'the server path never leaves the store');
  assert.equal(body.upload_status, 'stored');
  const row = await one('SELECT * FROM field_photos WHERE id=?', [body.id]);
  assert.equal(row.original_name, 'IMG_1.jpg');
  assert.equal(row.job_id, job.id);
  assert.equal(Number(row.bytes), JPEG.length);
  assert.deepEqual(Buffer.from(row.thumb), JPEG);
  const sha = crypto.createHash('sha256').update(JPEG).digest('hex');
  assert.equal(row.storage_path, path.join(STORE, String(t.scope.workspaceId), String(t.pid), `${sha}.jpg`));
  assert.ok(fs.existsSync(row.storage_path), 'original stored under FILE_STORAGE_DIR');
  assert.equal((await q('SELECT * FROM jobs WHERE type=?', ['field/photo-mirror'])).length, 1, 'Drive mirror queued');

  const again = await upload(t, { client_uuid: id, job_id: job.id, stage: 'after' });
  assert.equal(again.statusCode, 200, again.body);
  assert.equal(again.json().duplicate, true);
  assert.equal(again.json().id, body.id);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_photos')).n), 1, 'never a second row');
  assert.ok(fs.existsSync(row.storage_path), 'a duplicate never removes the first upload\'s file');

  const missing = await upload(t, { job_id: job.id });
  assert.equal(missing.statusCode, 400, missing.body);
  // MUST FAIL: a 30 MB original is over the 25 MB limit.
  const big = await upload(t, { client_uuid: crypto.randomUUID() }, [{ name: 'original', filename: 'big.jpg', type: 'image/jpeg', data: Buffer.alloc(30 * 1024 * 1024, 1) }]);
  assert.equal(big.statusCode, 413, big.body);
  assert.equal(big.json().error, 'too_large');
  assert.equal(big.json().limit, 25 * 1024 * 1024);
  // A 30 MB video is under the 120 MB video limit.
  const MP4 = Buffer.concat([Buffer.from('000000186674797069736f6d', 'hex'), Buffer.alloc(30 * 1024 * 1024, 2)]);
  const vid = await upload(t, { client_uuid: crypto.randomUUID() }, [{ name: 'original', filename: 'v.mp4', type: 'video/mp4', data: MP4 }]);
  assert.equal(vid.statusCode, 200, vid.body);
  assert.equal((await one('SELECT kind FROM field_photos WHERE id=?', [vid.json().id])).kind, 'video', 'kind comes from the mime');
  await q('DELETE FROM field_photos WHERE id=?', [vid.json().id]);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_photos')).n), 1);
  assert.deepEqual(fs.readdirSync(path.join(STORE, 'tmp')), [], 'no temp file left behind');
  // MUST FAIL: a 300 KB thumb is refused while streaming (never buffered whole) and leaves no temp file.
  const bigThumb = await upload(t, { client_uuid: crypto.randomUUID() }, [{ name: 'original', filename: 'a.jpg', type: 'image/jpeg', data: JPEG }, { name: 'thumb', filename: 't.jpg', type: 'image/jpeg', data: Buffer.alloc(300 * 1024, 1) }]);
  assert.equal(bigThumb.statusCode, 413, bigThumb.body);
  assert.equal(bigThumb.json().error, 'too_large');
  assert.equal(bigThumb.json().limit, 150 * 1024);
  assert.deepEqual(fs.readdirSync(path.join(STORE, 'tmp')), [], 'no temp file left after a refused thumb');
  // MUST FAIL: a thumb declared image/jpeg whose bytes are not a JPEG (thumbs are served on public share links).
  const fakeThumb = await upload(t, { client_uuid: crypto.randomUUID() }, [{ name: 'original', filename: 'a.jpg', type: 'image/jpeg', data: JPEG }, { name: 'thumb', filename: 't.jpg', type: 'image/jpeg', data: Buffer.from('<html><script>alert(1)</script></html>') }]);
  assert.equal(fakeThumb.statusCode, 400, fakeThumb.body);
  assert.deepEqual(fs.readdirSync(path.join(STORE, 'tmp')), [], 'no temp file left after a fake thumb');
  // MUST FAIL: only the allowlisted types, and the bytes must match the declared type.
  const svg = await upload(t, { client_uuid: crypto.randomUUID() }, [{ name: 'original', filename: 'x.svg', type: 'image/svg+xml', data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>') }]);
  assert.equal(svg.statusCode, 415, svg.body);
  assert.equal(svg.json().error, 'unsupported_type');
  const notImage = await upload(t, { client_uuid: crypto.randomUUID() }, [{ name: 'original', filename: 'a.txt', type: 'text/plain', data: Buffer.from('hi') }]);
  assert.equal(notImage.statusCode, 415, notImage.body);
  const spoof = await upload(t, { client_uuid: crypto.randomUUID() }, [{ name: 'original', filename: 'a.jpg', type: 'image/jpeg', data: Buffer.from('<svg></svg>') }]);
  assert.equal(spoof.statusCode, 415, spoof.body);
  assert.deepEqual(fs.readdirSync(path.join(STORE, 'tmp')), [], 'no temp file left after a refused type');
  const badItem = await upload(t, { client_uuid: crypto.randomUUID(), checklist_item_id: '999999' });
  assert.equal(badItem.statusCode, 404, badItem.body);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_photos')).n), 1);

  // No Google connection: the mirror job leaves the photo stored and the file on disk, without an error.
  const queued = await one('SELECT * FROM jobs WHERE type=? ORDER BY id LIMIT 1', ['field/photo-mirror']);
  const out = await mirrorPhoto({ ...queued, payload: typeof queued.payload === 'string' ? JSON.parse(queued.payload) : queued.payload });
  assert.equal(out.done, true);
  assert.equal(out.result.skipped, 'no_google');
  assert.equal((await one('SELECT upload_status FROM field_photos WHERE id=?', [body.id])).upload_status, 'stored');
  assert.ok(fs.existsSync(row.storage_path));
});

test('the Drive mirror uploads to <JobID>/Photos in the shared drive and removes the local copy (stubbed Drive)', async () => {
  const t = await tenant('a@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'Dana Ross' });
  const fresh = await field.createJobTx(t.scope, { customer_name: 'Pat Moore' });
  const r = await upload(t, { client_uuid: crypto.randomUUID(), job_id: job.id });
  const r2 = await upload(t, { client_uuid: crypto.randomUUID(), job_id: fresh.id });
  const photoRow = await one('SELECT * FROM field_photos WHERE id=?', [r.json().id]);
  const jobCode = (await one('SELECT job_code FROM field_jobs WHERE id=?', [job.id])).job_code;
  const ROOT = 'shared-root-02-bids';
  const calls = [];
  const saved = { ...mirrorDeps };
  const savedRoot = process.env.FIELD_DRIVE_ROOT_ID;
  process.env.FIELD_DRIVE_ROOT_ID = ROOT;
  mirrorDeps.token = async () => 'tok';
  let n = 0;
  mirrorDeps.http = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body });
    const json = (o, headers = {}) => ({ ok: true, status: 200, json: async () => o, headers: { get: k => headers[k.toLowerCase()] ?? null } });
    const u = new URL(url);
    if (u.origin + u.pathname === 'https://www.googleapis.com/drive/v3/files' && (opts.method || 'GET') === 'GET') {
      const qy = u.searchParams.get('q');
      // The <JobID> folder for the first job already exists under the shared root (with a case-variant decoy).
      if (qy.includes(`'${ROOT}' in parents`) && qy.includes(`name = '${jobCode}'`)) return json({ files: [{ id: 'decoy', name: jobCode.toLowerCase() }, { id: 'existing-job-folder', name: jobCode }] });
      return json({ files: [] });
    }
    if (u.origin + u.pathname === 'https://www.googleapis.com/drive/v3/files' && opts.method === 'POST') {
      const meta = JSON.parse(opts.body);
      return json({ id: meta.name === 'Photos' ? `photos-folder-${meta.parents[0]}` : `made-${++n}` });
    }
    if (url.includes('uploadType=resumable')) return json({}, { location: 'https://upload.example/session1' });
    if (url === 'https://upload.example/session1') return json({ id: 'file1', webViewLink: 'https://drive.google.com/file/d/file1/view' });
    throw new Error(`unexpected ${url}`);
  };
  try {
    const out = await mirrorPhoto({ workspace_id: t.scope.workspaceId, payload: { photo_id: photoRow.id }, failures: 0 });
    assert.equal(out.result.drive_file_id, 'file1');
    const firstRun = calls.length;
    // A job whose <JobID> folder does not exist yet: created under the shared root, then its Photos subfolder.
    await mirrorPhoto({ workspace_id: t.scope.workspaceId, payload: { photo_id: r2.json().id }, failures: 0 });
    const made = calls.slice(firstRun).filter(c => c.method === 'POST' && !c.url.includes('/upload/'));
    assert.deepEqual(made.map(c => JSON.parse(c.body)), [
      { name: (await one('SELECT job_code FROM field_jobs WHERE id=?', [fresh.id])).job_code, mimeType: 'application/vnd.google-apps.folder', parents: [ROOT] },
      { name: 'Photos', mimeType: 'application/vnd.google-apps.folder', parents: ['made-1'] },
    ]);
  } finally {
    Object.assign(mirrorDeps, saved);
    if (savedRoot === undefined) delete process.env.FIELD_DRIVE_ROOT_ID; else process.env.FIELD_DRIVE_ROOT_ID = savedRoot;
  }
  const after = await one('SELECT * FROM field_photos WHERE id=?', [photoRow.id]);
  assert.equal(after.upload_status, 'mirrored');
  assert.equal(after.drive_file_id, 'file1');
  assert.equal(after.storage_path, null);
  assert.equal(fs.existsSync(photoRow.storage_path), false, 'local copy removed once in Drive');
  assert.equal((await one('SELECT drive_folder_id FROM field_jobs WHERE id=?', [job.id])).drive_folder_id, 'existing-job-folder', 'the existing <JobID> folder is reused, exact name only');
  const firstCalls = calls.slice(0, calls.findIndex(c => c.url === 'https://upload.example/session1') + 1);
  assert.ok(!firstCalls.some(c => c.method === 'POST' && c.body && JSON.parse(c.body).name === jobCode), 'no second <JobID> folder is created');
  const start = calls.find(c => c.url.includes('uploadType=resumable'));
  assert.deepEqual(JSON.parse(start.body).parents, ['photos-folder-existing-job-folder']);
  // Shared drive: every Drive API call says supportsAllDrives=true; every search also spans all drives.
  for (const c of calls.filter(c => c.url.startsWith('https://www.googleapis.com/'))) {
    const p = new URL(c.url).searchParams;
    assert.equal(p.get('supportsAllDrives'), 'true', c.url);
    if (p.has('q')) {
      assert.equal(p.get('includeItemsFromAllDrives'), 'true', c.url);
      assert.equal(p.get('corpora'), 'allDrives', c.url);
    }
  }
  assert.ok(calls.some(c => new URL(c.url).searchParams.get('q')?.includes(`'${ROOT}' in parents`)), 'the job folder is looked up under FIELD_DRIVE_ROOT_ID');
  const put = calls.find(c => c.url === 'https://upload.example/session1');
  assert.equal(typeof put.body.pipe, 'function', 'the original is streamed, not read into memory');
});

test('the Drive mirror skips cleanly without a Drive scope, throws on a token error, and the sweep re-queues', async () => {
  const t = await tenant('a@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'Dana Ross' });
  const r = await upload(t, { client_uuid: crypto.randomUUID(), job_id: job.id });
  const id = r.json().id;
  const saved = { ...mirrorDeps };
  try {
    mirrorDeps.token = async () => 'tok';
    mirrorDeps.http = async () => ({ ok: false, status: 403, json: async () => ({ error: { code: 403, message: 'Request had insufficient authentication scopes.', errors: [{ reason: 'insufficientPermissions' }], status: 'PERMISSION_DENIED' } }), headers: { get: () => null } });
    const out = await mirrorPhoto({ workspace_id: t.scope.workspaceId, payload: { photo_id: id }, failures: 0 });
    assert.deepEqual(out, { done: true, result: { skipped: 'needs_drive_scope' } });
    assert.equal((await one('SELECT upload_status FROM field_photos WHERE id=?', [id])).upload_status, 'stored');
    mirrorDeps.token = async () => { throw new Error('invalid_grant'); };
    await assert.rejects(mirrorPhoto({ workspace_id: t.scope.workspaceId, payload: { photo_id: id }, failures: 0 }), /invalid_grant/, 'a refresh error is retried, not skipped');
  } finally { Object.assign(mirrorDeps, saved); }
  await q('DELETE FROM jobs');
  const sw = await sweepStoredPhotos();
  assert.equal(sw.queued, 1);
  await sweepStoredPhotos();
  assert.equal((await q('SELECT id FROM jobs WHERE type=? AND state=\'queued\'', ['field/photo-mirror'])).length, 1, 'deduped by photo');
  assert.ok(await ensurePhotoMirrorSweep('2026-10-04'));
  await q('UPDATE jobs SET state=\'done\', active_dedupe_key=NULL WHERE type=?', ['field/photo-mirror-sweep']);
  assert.equal(await ensurePhotoMirrorSweep('2026-10-04'), null, 'one sweep per day');
  await q('DELETE FROM field_jobs WHERE id=?', [job.id]);
  assert.equal((await mirrorPhoto({ workspace_id: t.scope.workspaceId, payload: { photo_id: id }, failures: 0 })).result.skipped, 'job_deleted');
});

test('REST: list, read, thumb, patch (409), trash/restore, tags, comments, pairs, share links and public JSON', async () => {
  const t = await tenant('a@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'Russ Smith' });
  const a = (await upload(t, { client_uuid: crypto.randomUUID(), job_id: job.id, stage: 'before' })).json();
  const b = (await upload(t, { client_uuid: crypto.randomUUID(), job_id: job.id, stage: 'after' }, [{ name: 'original', filename: 'b.jpg', type: 'image/jpeg', data: Buffer.concat([JPEG, Buffer.from([1])]) }, { name: 'thumb', filename: 't.jpg', type: 'image/jpeg', data: JPEG }])).json();
  const P = `project=${t.pid}`;
  const list = await t.b.get(`/api/v1/field/photos?${P}&job_id=${job.id}`);
  assert.equal(list.statusCode, 200, list.body);
  assert.deepEqual(list.json().items.map(i => i.id), [b.id, a.id]);
  const one1 = (await t.b.get(`/api/v1/field/photos/${a.id}?${P}`)).json();
  assert.equal(one1.job.job_code, job.job_code);
  const thumb = await t.b.get(`/api/v1/field/photos/${a.id}/thumb?${P}`);
  assert.equal(thumb.statusCode, 200);
  assert.equal(thumb.headers['content-type'], 'image/jpeg');
  assert.deepEqual(thumb.rawPayload, JPEG);

  const patch = await t.b.request({ method: 'PATCH', url: `/api/v1/field/photos/${a.id}?${P}`, payload: { revision: one1.revision, caption: 'Ridge cap' } });
  assert.equal(patch.statusCode, 200, patch.body);
  assert.equal(patch.json().caption, 'Ridge cap');
  const stale = await t.b.request({ method: 'PATCH', url: `/api/v1/field/photos/${a.id}?${P}`, payload: { revision: one1.revision, caption: 'x' } });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().error, 'conflict');

  const del = await t.b.request({ method: 'DELETE', url: `/api/v1/field/photos/${a.id}?${P}` });
  assert.equal(del.statusCode, 200, del.body);
  assert.deepEqual((await t.b.get(`/api/v1/field/photos?${P}`)).json().items.map(i => i.id), [b.id]);
  const res = await t.b.post(`/api/v1/field/photos/${a.id}/restore?${P}`, {});
  assert.equal(res.statusCode, 200, res.body);
  assert.equal((await t.b.get(`/api/v1/field/photos?${P}`)).json().items.length, 2);

  const tags = (await t.b.get(`/api/v1/field/tags?${P}`)).json().items;
  const dmg = tags.find(x => x.name === 'Damage');
  assert.equal((await t.b.post(`/api/v1/field/photos/tag?${P}`, { ids: [a.id], tag_ids: [dmg.id] })).statusCode, 200);
  assert.deepEqual((await t.b.get(`/api/v1/field/photos?${P}&tag=Damage`)).json().items.map(i => i.id), [a.id]);
  const c = await t.b.post(`/api/v1/field/photos/${a.id}/comments?${P}`, { body: 'Looks good' });
  assert.equal(c.statusCode, 200, c.body);
  assert.equal((await t.b.get(`/api/v1/field/photos/${a.id}/comments?${P}`)).json().items.length, 1);
  const pair = await t.b.post(`/api/v1/field/pairs?${P}`, { before_photo_id: a.id, after_photo_id: b.id });
  assert.equal(pair.statusCode, 200, pair.body);
  assert.equal((await t.b.get(`/api/v1/field/pairs?${P}&job_id=${job.id}`)).json().items.length, 1);

  const link = await t.b.post(`/api/v1/field/share-links?${P}`, { kind: 'gallery', photo_ids: [a.id, b.id], title: 'Smith roof' });
  assert.equal(link.statusCode, 200, link.body);
  const token = link.json().token;
  // Lane 5 turned /g /s /r into HTML pages; the JSON stays available on ?format=json (src/routes/field-share.js).
  const page = await app.inject({ method: 'GET', url: `/g/${token}` });
  assert.equal(page.statusCode, 200, page.body);
  assert.match(page.headers['content-type'], /text\/html/);
  const anon = await app.inject({ method: 'GET', url: `/g/${token}?format=json` });
  assert.equal(anon.statusCode, 200, anon.body);
  const pub = anon.json();
  assert.equal(pub.kind, 'gallery');
  assert.equal(pub.title, 'Smith roof');
  assert.deepEqual(pub.photos.map(p => p.id).sort(), [a.id, b.id].sort());
  // Lane 5's public photo shape (share-pages.js shape()): never a path, GPS, author or Drive link.
  assert.deepEqual(Object.keys(pub.photos[0]).sort(), ['caption', 'comments', 'day', 'download_url', 'id', 'kind', 'stage', 'taken_at', 'thumb_url']);
  assert.ok(!JSON.stringify(pub).includes(job.address || '1 Main St'), 'no address on public JSON');
  const pubThumb = await app.inject({ method: 'GET', url: pub.photos[0].thumb_url });
  assert.equal(pubThumb.statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/s/${token}` })).statusCode, 404, 'a gallery is not a showcase');
  // MUST FAIL: an expired token is 404.
  const expired = await share.createShareLink(t.scope, { kind: 'timeline', job_id: job.id, expires_at: '2020-01-01T00:00:00Z' });
  assert.equal((await app.inject({ method: 'GET', url: `/g/${expired.token}` })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/g/${'0'.repeat(32)}` })).statusCode, 404);
  const revoke = await t.b.request({ method: 'DELETE', url: `/api/v1/field/share-links/${link.json().id}?${P}` });
  assert.equal(revoke.statusCode, 200, revoke.body);
  assert.equal((await app.inject({ method: 'GET', url: `/g/${token}` })).statusCode, 404, 'revoked');

  const rep = await t.b.post(`/api/v1/field/photo-reports?${P}`, { job_id: job.id, title: 'Report', photo_ids: [b.id, a.id] });
  assert.equal(rep.statusCode, 200, rep.body);
  const rendered = await t.b.post(`/api/v1/field/photo-reports/${rep.json().id}/render?${P}`, {});
  assert.equal(rendered.statusCode, 200, rendered.body);
  const r = await app.inject({ method: 'GET', url: `/r/${rendered.json().report.public_token}?format=json` });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().photos.map(p => p.id), [b.id, a.id], 'report order kept');
  await t.b.request({ method: 'DELETE', url: `/api/v1/field/photos/${a.id}?${P}` });
  assert.equal((await app.inject({ method: 'GET', url: `/r/${rendered.json().report.public_token}/photos/${a.id}/thumb` })).statusCode, 404, 'a trashed photo is never served publicly');
  assert.equal((await app.inject({ method: 'GET', url: `/r/${rendered.json().report.public_token}/photos/${b.id}/thumb` })).statusCode, 200);
  const purgeShort = await t.b.post(`/api/v1/field/photos/purge?${P}`, { olderThanDays: 5 });
  assert.equal(purgeShort.statusCode, 400, purgeShort.body);
  const purge = await t.b.post(`/api/v1/field/photos/purge?${P}`, { olderThanDays: 30 });
  assert.equal(purge.statusCode, 200, purge.body);
  assert.equal(purge.json().purged, 0);
  const snip = await t.b.post(`/api/v1/field/snippets?${P}`, { name: 'Tarp', body: 'Tarped.' });
  assert.equal(snip.statusCode, 200, snip.body);
  assert.equal((await t.b.get(`/api/v1/field/snippets?${P}`)).json().items.length, 1);

  // Tenancy: another workspace sees nothing and cannot read the photo.
  const other = await tenant('b@example.com');
  assert.equal((await other.b.get(`/api/v1/field/photos/${a.id}?project=${other.pid}`)).statusCode, 404);
  assert.equal((await other.b.get(`/api/v1/field/photos?project=${t.pid}`)).statusCode, 404, 'a project of another workspace');
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/field/photos' })).statusCode, 401);
});

test('ingestUpload guest mode: images only, server time, no GPS, no checklist, no author', async () => {
  const { ingestUpload } = await import('../src/field/photo-ingest.js');
  const { Readable } = await import('node:stream');
  const t = await tenant('a@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'Guest Job' });
  const fakeReq = (fields, files) => ({
    isMultipart: () => true,
    async* parts() {
      for (const [k, v] of Object.entries(fields)) yield { type: 'field', fieldname: k, value: v };
      for (const f of files) yield { type: 'file', fieldname: f.name, filename: f.filename, mimetype: f.type, file: Object.assign(Readable.from([f.data]), { truncated: false }) };
    },
  });
  const files = [{ name: 'original', filename: 'g.jpg', type: 'image/jpeg', data: JPEG }, { name: 'thumb', filename: 't.jpg', type: 'image/jpeg', data: JPEG }];
  const out = await ingestUpload(fakeReq({ client_uuid: crypto.randomUUID(), lat: '37.7', lng: '-84.3', taken_at: '2020-01-01T00:00:00Z', caption_source: 'voice', checklist_item_id: '5' }, files),
    { resolve: async () => t.scope, guest: true, extra: { job_id: job.id } });
  assert.equal(out.duplicate, false);
  const row = await one('SELECT * FROM field_photos WHERE id=?', [out.id]);
  assert.equal(row.job_id, job.id);
  assert.equal(row.lat, null);
  assert.equal(row.caption_source, null);
  assert.equal(row.checklist_item_id, null);
  assert.equal(row.created_by, null);
  assert.ok(new Date(row.taken_at).getUTCFullYear() >= 2026, 'server time, not the form');
  const MP4 = Buffer.from('000000186674797069736f6d00000000', 'hex');
  await assert.rejects(ingestUpload(fakeReq({ client_uuid: crypto.randomUUID() }, [{ name: 'original', filename: 'v.mp4', type: 'video/mp4', data: MP4 }]), { resolve: async () => t.scope, guest: true, extra: { job_id: job.id } }), e => e.statusCode === 415);
  assert.equal(await ingestUpload(fakeReq({ client_uuid: crypto.randomUUID() }, files), { resolve: async () => null }), null, 'resolve null = caller answered');
  // MUST FAIL: a guest call without the link's job is refused; a guest never picks job or project.
  await assert.rejects(ingestUpload(fakeReq({ client_uuid: crypto.randomUUID(), job_id: String(job.id) }, files), { resolve: async () => t.scope, guest: true }), e => e.statusCode === 400);
  let seen;
  const other = await field.createJobTx(t.scope, { customer_name: 'Other Job' });
  const g2 = await ingestUpload(fakeReq({ client_uuid: crypto.randomUUID(), job_id: String(other.id), project: '999' }, files), { resolve: async (f) => { seen = { ...f }; return t.scope; }, guest: true, extra: { job_id: job.id } });
  assert.equal(seen.project, undefined, 'resolve never sees project from a guest');
  assert.equal((await one('SELECT job_id FROM field_photos WHERE id=?', [g2.id])).job_id, job.id, 'job only from extra');
  // MUST FAIL: 5 MB declared PNG whose bytes are SVG: refused on the first bytes, nothing (≤ 64 KB) written.
  const fakeSvg = Buffer.concat([Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">'), Buffer.alloc(5 * 1024 * 1024, 0x20)]);
  const chunks = []; for (let i = 0; i < fakeSvg.length; i += 64 * 1024) chunks.push(fakeSvg.subarray(i, i + 64 * 1024));
  const svgReq = { isMultipart: () => true, async* parts() { yield { type: 'field', fieldname: 'client_uuid', value: crypto.randomUUID() }; yield { type: 'file', fieldname: 'original', filename: 'x.png', mimetype: 'image/png', file: Object.assign(Readable.from(chunks), { truncated: false }) }; } };
  await assert.rejects(ingestUpload(svgReq, { resolve: async () => t.scope }), e => e.statusCode === 415 && e.written <= 64 * 1024);
  assert.deepEqual(fs.readdirSync(path.join(STORE, 'tmp')), [], 'no temp files left');
});

test('the five photo tool pages render for a signed-in user', async () => {
  const t = await tenant('a@example.com');
  for (const tool of ['camera', 'feed', 'photos', 'photo', 'dashboard']) {
    const r = await t.b.get(`/field/${tool}?project=${t.pid}`);
    assert.equal(r.statusCode, 200, `${tool}: ${r.body.slice(0, 300)}`);
    // Every lane shipped its real page: no placeholder left.
    assert.doesNotMatch(r.body, /Coming soon/, tool);
    assert.match(r.body, /<body[^>]*data-app="field"/, tool);
    // Lane 2 replaced the camera placeholder with the real capture page.
    if (tool === 'camera') {
      assert.match(r.body, /id="rh-camera-jobs"/);
      assert.match(r.body, /data-cam="file" multiple accept="image\/\*,video\/\*"/);
      assert.match(r.body, /<video/);
    }
  }
});
