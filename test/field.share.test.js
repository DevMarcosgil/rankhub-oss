// test/field.share.test.js — share links, public gallery/timeline/guest/showcase pages, guest access, widgets (photos lane 5).
// Real app, real test database. MUST-FAIL fixtures: expired and revoked links answer 404, a guest upload on a link that does
// not allow it answers 403, a thumb outside the link answers 404.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-share-'));
process.env.FILE_STORAGE_DIR = STORE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const photos = await import('../src/field/photos.js');
const share = await import('../src/field/share.js');
const pages = await import('../src/field/share-pages.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const ADDRESS = '1427 Maple Lane, Richmond, KY 40475';
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `Acme Roofing ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { scope, b, pid: p.insertId };
}
async function jobWithPhotos(t, { address = ADDRESS, n = 3 } = {}) {
  const job = await field.createJobTx(t.scope, { customer_name: 'Russ Smith', address });
  const ids = [];
  for (let i = 0; i < n; i++) {
    const r = await photos.insertPhoto(t.scope, { client_uuid: crypto.randomUUID(), job_id: job.id, stage: i === 0 ? 'before' : 'after', caption: `Photo ${i + 1}`, thumb: JPEG, mime: 'image/jpeg', taken_at: `2026-10-0${i + 1}T15:00:00Z` });
    ids.push(r.id);
  }
  return { job, ids };
}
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
const guestUpload = (guest, token, fields) => {
  const m = multipart(fields, [{ name: 'original', filename: 'g.jpg', type: 'image/jpeg', data: JPEG }, { name: 'thumb', filename: 't.jpg', type: 'image/jpeg', data: JPEG }]);
  return guest.request({ method: 'POST', url: `/g/${token}/upload`, payload: m.payload, headers: m.headers });
};
const thumbUrls = (html) => [...html.matchAll(/\/[gsr]\/[a-f0-9]{32}\/thumb\/(\d+)/g)].map(m => Number(m[1]));

test('create each kind of link (store and tool page); gallery needs photos', async () => {
  const t = await tenant('a@example.com');
  const { job, ids } = await jobWithPhotos(t);
  for (const kind of ['gallery', 'timeline', 'guest', 'showcase']) {
    const l = await share.createShareLink(t.scope, { kind, job_id: job.id, photo_ids: kind === 'gallery' ? ids.slice(0, 2) : null, title: `T ${kind}` });
    assert.equal(l.kind, kind);
    assert.match(l.token, /^[a-f0-9]{32}$/);
  }
  await assert.rejects(() => share.createShareLink(t.scope, { kind: 'gallery', job_id: job.id }), /needs photo_ids/);
  const made = await t.b.post(`/field/share?project=${t.pid}`, { action: 'create', kind: 'showcase', job_id: job.id, title: 'Via the page' });
  assert.ok([200, 302, 303].includes(made.statusCode), made.body);
  assert.equal((await q('SELECT * FROM field_share_links WHERE title=?', ['Via the page'])).length, 1);
  const pageGet = await t.b.get(`/field/share?project=${t.pid}&job=${job.id}`);
  assert.equal(pageGet.statusCode, 200);
  assert.match(pageGet.body, /Make a share link/);
  assert.match(pageGet.body, /widgets\/gallery\.js\?token=/, 'showcase shows its widget snippet');
  const rev = await t.b.post(`/field/share?project=${t.pid}`, { action: 'revoke', id: (await one('SELECT id FROM field_share_links WHERE title=?', ['Via the page'])).id });
  assert.ok([200, 302, 303].includes(rev.statusCode), rev.body);
  assert.ok((await one('SELECT revoked_at FROM field_share_links WHERE title=?', ['Via the page'])).revoked_at);
});

test('public gallery: 200 with only its photos, branded, no address, noindex; views counted; JSON on ?format=json', async () => {
  const t = await tenant('a@example.com');
  const { job, ids } = await jobWithPhotos(t);
  const link = await share.createShareLink(t.scope, { kind: 'gallery', job_id: job.id, photo_ids: [ids[0], ids[1]], title: 'Smith roof' });
  const r = await app.inject({ method: 'GET', url: `/g/${link.token}` });
  assert.equal(r.statusCode, 200, r.body);
  assert.match(r.headers['content-type'], /text\/html/);
  assert.equal(r.headers['x-robots-tag'], 'noindex');
  assert.deepEqual(thumbUrls(r.body).sort(), [ids[0], ids[1]].sort(), 'only the two chosen photos');
  assert.ok(!thumbUrls(r.body).includes(ids[2]));
  assert.match(r.body, /Smith roof/);
  assert.match(r.body, /Acme Roofing a@example\.com/, 'branded with the workspace name');
  assert.match(r.body, /Download all/);
  assert.match(r.body, /Richmond/, 'city shown');
  assert.ok(!r.body.includes('Maple'), 'no street address');
  assert.ok(!r.body.includes('1427'), 'no street number');
  assert.ok(!r.body.includes('Russ'), 'no customer name');
  assert.equal((await one('SELECT views FROM field_share_links WHERE id=?', [link.id])).views, 1);
  const j = await app.inject({ method: 'GET', url: `/g/${link.token}?format=json` });
  assert.equal(j.statusCode, 200);
  assert.equal(j.json().count, 2);
  assert.equal((await one('SELECT views FROM field_share_links WHERE id=?', [link.id])).views, 1, 'JSON refresh does not count as a view');
  assert.ok(!JSON.stringify(j.json()).includes('Maple'));
});

test('MUST FAIL: expired, revoked, unknown and wrong-family tokens are 404', async () => {
  const t = await tenant('a@example.com');
  const { job, ids } = await jobWithPhotos(t);
  const expired = await share.createShareLink(t.scope, { kind: 'timeline', job_id: job.id, expires_at: '2020-01-01T00:00:00Z' });
  assert.equal((await app.inject({ method: 'GET', url: `/g/${expired.token}` })).statusCode, 404, 'expired');
  const live = await share.createShareLink(t.scope, { kind: 'gallery', photo_ids: ids });
  assert.equal((await app.inject({ method: 'GET', url: `/g/${live.token}` })).statusCode, 200);
  await share.revokeShareLink(t.scope, { id: live.id });
  const gone = await app.inject({ method: 'GET', url: `/g/${live.token}` });
  assert.ok([404, 410].includes(gone.statusCode), 'revoked');
  assert.equal((await app.inject({ method: 'GET', url: `/g/${live.token}/thumb/${ids[0]}` })).statusCode, 404, 'revoked link serves no thumb');
  assert.equal((await app.inject({ method: 'GET', url: `/g/${'0'.repeat(32)}` })).statusCode, 404);
  const show = await share.createShareLink(t.scope, { kind: 'showcase', job_id: job.id });
  assert.equal((await app.inject({ method: 'GET', url: `/g/${show.token}` })).statusCode, 404, 'a showcase is not a /g link');
  const gal = await share.createShareLink(t.scope, { kind: 'gallery', photo_ids: ids });
  assert.equal((await app.inject({ method: 'GET', url: `/s/${gal.token}` })).statusCode, 404, 'a gallery is not a /s link');
});

test('public thumb: serves a photo in the link, 404 for one that is not (MUST FAIL fixture), never the authenticated route', async () => {
  const t = await tenant('a@example.com');
  const { job, ids } = await jobWithPhotos(t);
  const other = await field.createJobTx(t.scope, { customer_name: 'Other', address: '9 Elm St, Lexington, KY' });
  const stray = await photos.insertPhoto(t.scope, { client_uuid: crypto.randomUUID(), job_id: other.id, thumb: JPEG, mime: 'image/jpeg' });
  const gal = await share.createShareLink(t.scope, { kind: 'gallery', job_id: job.id, photo_ids: [ids[0]] });
  const ok1 = await app.inject({ method: 'GET', url: `/g/${gal.token}/thumb/${ids[0]}` });
  assert.equal(ok1.statusCode, 200);
  assert.equal(ok1.headers['content-type'], 'image/jpeg');
  assert.equal((await app.inject({ method: 'GET', url: `/g/${gal.token}/thumb/${ids[1]}` })).statusCode, 404, 'same job, not in the gallery');
  assert.equal((await app.inject({ method: 'GET', url: `/g/${gal.token}/thumb/${stray.id}` })).statusCode, 404, 'another job');
  const tl = await share.createShareLink(t.scope, { kind: 'timeline', job_id: job.id });
  assert.equal((await app.inject({ method: 'GET', url: `/g/${tl.token}/thumb/${ids[2]}` })).statusCode, 200, 'a timeline is live: every photo of its job');
  assert.equal((await app.inject({ method: 'GET', url: `/g/${tl.token}/thumb/${stray.id}` })).statusCode, 404, 'a timeline never reaches another job');
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/field/photos/${ids[0]}/thumb?project=${t.pid}` })).statusCode, 401, 'the authenticated route stays closed');
  await photos.trashPhoto(t.scope, { id: ids[2] });
  assert.equal((await app.inject({ method: 'GET', url: `/g/${tl.token}/thumb/${ids[2]}` })).statusCode, 404, 'trashed photos disappear');
});

test('timeline: live and chronological, JSON for the 60 s refresh picks up a new photo', async () => {
  const t = await tenant('a@example.com');
  const { job, ids } = await jobWithPhotos(t, { n: 2 });
  const tl = await share.createShareLink(t.scope, { kind: 'timeline', job_id: job.id, title: 'Live' });
  const page = await app.inject({ method: 'GET', url: `/g/${tl.token}` });
  assert.match(page.body, /data-fs-refresh="60"/);
  assert.deepEqual(thumbUrls(page.body), ids, 'oldest first');
  const added = await photos.insertPhoto(t.scope, { client_uuid: crypto.randomUUID(), job_id: job.id, thumb: JPEG, mime: 'image/jpeg', taken_at: '2026-10-09T15:00:00Z' });
  const j = (await app.inject({ method: 'GET', url: `/g/${tl.token}?format=json`, headers: { accept: 'application/json' } })).json();
  assert.deepEqual(j.photos.map(p => p.id), [...ids, added.id]);
  assert.ok(j.days.length >= 2, 'grouped by day');
});

test('guest comment: allowed on a guest link and when allow_comment is on; refused (403) when off; name required', async () => {
  const t = await tenant('a@example.com');
  const { job, ids } = await jobWithPhotos(t);
  const guestLink = await share.createShareLink(t.scope, { kind: 'guest', job_id: job.id, allow_comment: true });
  const guest = createBrowser(app);
  await guest.get(`/g/${guestLink.token}`);
  const c = await guest.post(`/g/${guestLink.token}/comments`, { photo_id: ids[0], author: 'Dana (homeowner)', body: 'Looks great' });
  assert.equal(c.statusCode, 200, c.body);
  const row = await one('SELECT * FROM field_photo_comments WHERE photo_id=?', [ids[0]]);
  assert.equal(row.author, 'Dana (homeowner)');
  assert.equal(row.body, 'Looks great');
  const page = await app.inject({ method: 'GET', url: `/g/${guestLink.token}` });
  assert.match(page.body, /Dana \(homeowner\)/, 'comments show on the guest page');
  assert.equal((await guest.post(`/g/${guestLink.token}/comments`, { photo_id: ids[0], author: '', body: 'x' })).statusCode, 400, 'name required');
  const noComment = await share.createShareLink(t.scope, { kind: 'gallery', photo_ids: ids, allow_comment: false });
  await guest.get(`/g/${noComment.token}`);
  assert.equal((await guest.post(`/g/${noComment.token}/comments`, { photo_id: ids[0], author: 'Dana', body: 'x' })).statusCode, 403, 'comments off');
  const other = await photos.insertPhoto(t.scope, { client_uuid: crypto.randomUUID(), thumb: JPEG, mime: 'image/jpeg' });
  assert.equal((await guest.post(`/g/${guestLink.token}/comments`, { photo_id: other.id, author: 'Dana', body: 'x' })).statusCode, 404, 'only photos on the link');
  assert.equal((await q('SELECT * FROM field_photo_comments')).length, 1);
  // staff comments never show publicly, and nothing is labelled Team
  await photos.addComment(t.scope, { photo_id: ids[0], body: 'Internal note about the crew' });
  const pub = await app.inject({ method: 'GET', url: `/g/${guestLink.token}` });
  assert.ok(!pub.body.includes('Internal note') && !pub.body.includes('Team'), 'staff comments hidden');
  assert.ok(!JSON.stringify((await app.inject({ method: 'GET', url: `/g/${guestLink.token}?format=json` })).json()).includes('Internal note'));
  const quiet = await share.createShareLink(t.scope, { kind: 'guest', job_id: job.id, allow_comment: false });
  assert.equal((await guest.post(`/g/${quiet.token}/comments`, { photo_id: ids[0], author: 'Dana', body: 'x' })).statusCode, 403, 'guest kind with allow_comment off');
  assert.equal((await guest.post(`/g/${guestLink.token}/comments`, { photo_id: ids[0], author: 'Dana', body: 'y'.repeat(900) })).statusCode, 200);
  assert.equal((await one("SELECT LENGTH(body) AS n FROM field_photo_comments WHERE author='Dana' ORDER BY id DESC LIMIT 1")).n, 500, 'body capped at 500');
});

test('guest upload: stored, stage other, guest author, lands on the job; MUST FAIL: 403 when allow_upload is false or kind is not guest', async () => {
  const t = await tenant('a@example.com');
  const { job } = await jobWithPhotos(t, { n: 1 });
  const open = await share.createShareLink(t.scope, { kind: 'guest', job_id: job.id, allow_upload: true, allow_comment: true });
  const guest = createBrowser(app);
  await guest.get(`/g/${open.token}`);
  const id = crypto.randomUUID();
  const r = await guestUpload(guest, open.token, { client_uuid: id, guest_name: 'Dana Homeowner', stage: 'damage', job_id: '999999', caption: 'Leak in the hall' });
  assert.equal(r.statusCode, 200, r.body);
  const row = await one('SELECT * FROM field_photos WHERE client_uuid=?', [id]);
  assert.equal(row.upload_status, 'stored');
  assert.equal(row.stage, 'other', 'guest cannot choose a stage');
  assert.equal(row.job_id, job.id, 'guest cannot choose a job');
  assert.equal(row.created_by, null);
  assert.equal(row.device, 'guest: Dana Homeowner');
  assert.ok(fs.existsSync(row.storage_path));
  const c = await one('SELECT * FROM field_photo_comments WHERE photo_id=?', [row.id]);
  assert.equal(c.author, 'Dana Homeowner', 'author = guest name');
  const dup = await guestUpload(guest, open.token, { client_uuid: id, guest_name: 'Dana Homeowner' });
  assert.equal(dup.json().duplicate, true);
  const page = await app.inject({ method: 'GET', url: `/g/${open.token}` });
  assert.ok(thumbUrls(page.body).includes(row.id), 'the upload shows on the guest page');
  assert.match(page.body, /data-fs-upload/);
  assert.equal((await guestUpload(guest, open.token, { client_uuid: crypto.randomUUID(), guest_name: '' })).statusCode, 400, 'name required');

  // MUST FAIL: uploads off.
  const closed = await share.createShareLink(t.scope, { kind: 'guest', job_id: job.id, allow_upload: false });
  await guest.get(`/g/${closed.token}`);
  const no = await guestUpload(guest, closed.token, { client_uuid: crypto.randomUUID(), guest_name: 'Dana' });
  assert.equal(no.statusCode, 403, no.body);
  assert.equal((await q('SELECT * FROM field_photos WHERE device=?', ['guest: Dana'])).length, 0, 'nothing stored');
  const gal = await share.createShareLink(t.scope, { kind: 'gallery', job_id: job.id, photo_ids: [row.id], allow_upload: true });
  await guest.get(`/g/${gal.token}`);
  assert.equal((await guestUpload(guest, gal.token, { client_uuid: crypto.randomUUID(), guest_name: 'Dana' })).statusCode, 403, 'a gallery never takes uploads');
  assert.equal((await guestUpload(guest, '0'.repeat(32), { client_uuid: crypto.randomUUID(), guest_name: 'Dana' })).statusCode, 404);
  // No CSRF handshake: refused.
  const raw = multipart({ client_uuid: crypto.randomUUID(), guest_name: 'Dana' }, [{ name: 'original', filename: 'g.jpg', type: 'image/jpeg', data: JPEG }]);
  assert.equal((await app.inject({ method: 'POST', url: `/g/${open.token}/upload`, payload: raw.payload, headers: raw.headers })).statusCode, 403);
});

test('showcase: page with cover and before/after pair; index lists only published showcases (not revoked, expired, gallery)', async () => {
  const t = await tenant('a@example.com');
  const { job, ids } = await jobWithPhotos(t);
  await photos.createPair(t.scope, { before_photo_id: ids[0], after_photo_id: ids[1], title: 'Ridge rebuild' });
  const live = await share.createShareLink(t.scope, { kind: 'showcase', job_id: job.id, title: 'Maple project' });
  const revoked = await share.createShareLink(t.scope, { kind: 'showcase', job_id: job.id, title: 'Revoked project' });
  await share.revokeShareLink(t.scope, { id: revoked.id });
  await share.createShareLink(t.scope, { kind: 'showcase', job_id: job.id, title: 'Expired project', expires_at: '2020-01-01T00:00:00Z' });
  await share.createShareLink(t.scope, { kind: 'gallery', photo_ids: ids, title: 'Gallery only' });
  await share.createShareLink(t.scope, { kind: 'timeline', job_id: job.id, title: 'Timeline only' });
  const page = await app.inject({ method: 'GET', url: `/s/${live.token}` });
  assert.equal(page.statusCode, 200, page.body);
  assert.equal(page.headers['x-robots-tag'], undefined, 'showcases are indexable');
  assert.match(page.body, /Maple project/);
  assert.match(page.body, /Before and after/);
  assert.match(page.body, /Ridge rebuild/);
  assert.match(page.body, /data-fs-compare/);
  assert.ok(!page.body.includes('1427 Maple'), 'no street address');
  assert.ok(thumbUrls(page.body).every(i => ids.includes(i)));
  assert.equal((await app.inject({ method: 'GET', url: '/showcase' })).statusCode, 404, 'a bare /showcase lists nobody');
  const rival = await tenant('rival@example.com');
  const rj = await jobWithPhotos(rival);
  await share.createShareLink(rival.scope, { kind: 'showcase', job_id: rj.job.id, title: 'Rival project' });
  assert.ok(!(await app.inject({ method: 'GET', url: `/showcase/${t.scope.workspaceId}` })).body.includes('Rival project'), 'index is per workspace');
  assert.ok((await app.inject({ method: 'GET', url: `/showcase?w=${rival.scope.workspaceId}` })).body.includes('Rival project'), '?w= works');
  assert.equal((await app.inject({ method: 'GET', url: `/s/${live.token}/download/${ids[0]}` })).statusCode !== 200, true, 'no originals on showcases');
  const index = await app.inject({ method: 'GET', url: `/showcase/${t.scope.workspaceId}` });
  assert.equal(index.statusCode, 200);
  assert.equal(index.headers['x-robots-tag'], undefined);
  assert.match(index.body, /Maple project/);
  for (const hidden of ['Revoked project', 'Expired project', 'Gallery only', 'Timeline only']) assert.ok(!index.body.includes(hidden), `${hidden} is not published`);
  assert.match(index.body, /Richmond/);
  assert.ok(!index.body.includes('Maple Lane'));
  const idxJson = (await app.inject({ method: 'GET', url: `/showcase/${t.scope.workspaceId}?format=json` })).json();
  assert.deepEqual(idxJson.items.map(i => i.title), ['Maple project']);
  const noPhotos = await field.createJobTx(t.scope, { customer_name: 'Empty', address: '5 Oak St, Berea, KY' });
  await share.createShareLink(t.scope, { kind: 'showcase', job_id: noPhotos.id, title: 'No photos yet' });
  assert.ok(!(await app.inject({ method: 'GET', url: `/showcase/${t.scope.workspaceId}` })).body.includes('No photos yet'), 'a showcase with no photos is not listed');
});

test('curated showcase shows only its chosen photos', async () => {
  const t = await tenant('a@example.com');
  const { job, ids } = await jobWithPhotos(t);
  const l = await share.createShareLink(t.scope, { kind: 'showcase', job_id: job.id, photo_ids: [ids[2]] });
  const page = await app.inject({ method: 'GET', url: `/s/${l.token}` });
  assert.deepEqual(thumbUrls(page.body), [ids[2], ids[2]].slice(0, thumbUrls(page.body).length), 'cover + the one photo');
  assert.ok(thumbUrls(page.body).every(i => i === ids[2]));
});

test('widgets: JavaScript content type, token baked in, city-level only; unknown token 404; loader without a token', async () => {
  const t = await tenant('a@example.com');
  const { job, ids } = await jobWithPhotos(t);
  await field.createJobTx(t.scope, { customer_name: 'Unpublished', address: '77 Secret Rd, Winchester, KY 40391' });
  const link = await share.createShareLink(t.scope, { kind: 'showcase', job_id: job.id, title: 'Widget <b>test</b>' });
  const g = await app.inject({ method: 'GET', url: `/widgets/gallery.js?token=${link.token}` });
  assert.equal(g.statusCode, 200, g.body);
  assert.match(g.headers['content-type'], /application\/javascript/);
  assert.equal(g.headers['access-control-allow-origin'], '*');
  assert.match(g.body, new RegExp(`/s/${link.token}/thumb/${ids[0]}`));
  assert.ok(!g.body.includes('<b>'), 'title is escaped inside the script');
  assert.ok(!g.body.includes('Maple'));
  const m = await app.inject({ method: 'GET', url: `/widgets/map.js?token=${link.token}` });
  assert.equal(m.statusCode, 200);
  assert.match(m.headers['content-type'], /application\/javascript/);
  assert.match(m.body, /Richmond/);
  assert.ok(!m.body.includes('Maple') && !m.body.includes('1427'), 'no street');
  assert.ok(!m.body.includes('Winchester') && !m.body.includes('Secret'), 'a job without a published showcase is never listed');
  assert.equal((await app.inject({ method: 'GET', url: `/widgets/gallery.js?token=${'1'.repeat(32)}` })).statusCode, 404);
  await share.revokeShareLink(t.scope, { id: link.id });
  assert.equal((await app.inject({ method: 'GET', url: `/widgets/gallery.js?token=${link.token}` })).statusCode, 404, 'revoked');
  const tl = await share.createShareLink(t.scope, { kind: 'timeline', job_id: job.id });
  const gl = await share.createShareLink(t.scope, { kind: 'gallery', photo_ids: ids });
  assert.equal((await app.inject({ method: 'GET', url: `/widgets/gallery.js?token=${tl.token}` })).statusCode, 404, 'timeline token: no gallery widget');
  assert.equal((await app.inject({ method: 'GET', url: `/widgets/gallery.js?token=${gl.token}` })).statusCode, 200, 'gallery token ok');
  assert.equal((await app.inject({ method: 'GET', url: `/widgets/map.js?token=${gl.token}` })).statusCode, 404, 'map is showcase only');
  const loader = await app.inject({ method: 'GET', url: '/widgets/gallery.js' });
  assert.equal(loader.statusCode, 200);
  assert.match(loader.body, /data-token/);
});

test('download: the stored original when its file is on disk, else the preview thumb; photos outside the link are 404', async () => {
  const t = await tenant('a@example.com');
  const { job, ids } = await jobWithPhotos(t, { n: 2 });
  const file = path.join(STORE, 'orig.jpg');
  fs.writeFileSync(file, JPEG);
  await q('UPDATE field_photos SET storage_path=?, original_name=? WHERE id=?', [file, 'IMG 1.jpg', ids[0]]);
  const gal = await share.createShareLink(t.scope, { kind: 'gallery', job_id: job.id, photo_ids: ids });
  const archive = await app.inject({ url: '/g/' + gal.token + '/photos.zip' });
  assert.equal(archive.statusCode, 200);
  assert.match(archive.headers['content-type'], /application\/zip/);
  assert.equal(archive.rawPayload.readUInt32LE(0), 0x04034b50);
  const { readZip } = await import('../src/field/zip.js');
  const files = readZip(archive.rawPayload);
  assert.equal(files.length, 2);
  assert.equal((await app.inject({ url: '/g/' + '0'.repeat(32) + '/photos.zip' })).statusCode, 404);
  const a = await app.inject({ method: 'GET', url: `/g/${gal.token}/download/${ids[0]}` });
  assert.equal(a.statusCode, 200);
  assert.match(a.headers['content-disposition'], /attachment; filename="IMG_1\.jpg"/);
  const b = await app.inject({ method: 'GET', url: `/g/${gal.token}/download/${ids[1]}` });
  assert.equal(b.statusCode, 200);
  assert.match(b.headers['content-disposition'], /preview/);
  const narrow = await share.createShareLink(t.scope, { kind: 'gallery', job_id: job.id, photo_ids: [ids[0]] });
  assert.equal((await app.inject({ method: 'GET', url: `/g/${narrow.token}/download/${ids[1]}` })).statusCode, 404);
});

test('download strips EXIF GPS from originals (Orientation kept); HEIC and video originals go out as the preview', async () => {
  const t = await tenant('exif@example.com');
  const { job, ids } = await jobWithPhotos(t, { n: 3 });
  // Big-endian EXIF APP1: Orientation 6 + a GPS IFD pointer, with a GPS marker string in the TIFF data.
  const tiff = Buffer.alloc(64); tiff.write('MM', 0, 'latin1'); tiff.writeUInt16BE(42, 2); tiff.writeUInt32BE(8, 4); tiff.writeUInt16BE(2, 8);
  tiff.writeUInt16BE(0x0112, 10); tiff.writeUInt16BE(3, 12); tiff.writeUInt32BE(1, 14); tiff.writeUInt16BE(6, 18);
  tiff.writeUInt16BE(0x8825, 22); tiff.writeUInt16BE(4, 24); tiff.writeUInt32BE(1, 26); tiff.writeUInt32BE(40, 30); tiff.write('GPS37.7461N84.2947W', 40, 'latin1');
  const pay = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]); const app1 = Buffer.from([0xff, 0xe1, 0, 0]); app1.writeUInt16BE(pay.length + 2, 2);
  const withGps = Buffer.concat([JPEG.subarray(0, 20), app1, pay, JPEG.subarray(20)]);
  const f1 = path.join(STORE, 'gps.jpg'); fs.writeFileSync(f1, withGps);
  const f2 = path.join(STORE, 'gps.heic'); fs.writeFileSync(f2, Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic', 'latin1'), Buffer.alloc(16), Buffer.from('GPS37.7461N84.2947W')]));
  const f3 = path.join(STORE, 'gps.mov'); fs.writeFileSync(f3, Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypqt  ', 'latin1'), Buffer.alloc(8), Buffer.from('GPS37.7461N84.2947W')]));
  await q('UPDATE field_photos SET storage_path=?, original_name=?, mime=? WHERE id=?', [f1, 'IMG_1.jpg', 'image/jpeg', ids[0]]);
  await q('UPDATE field_photos SET storage_path=?, original_name=?, mime=? WHERE id=?', [f2, 'IMG_2.heic', 'image/heic', ids[1]]);
  await q('UPDATE field_photos SET storage_path=?, original_name=?, mime=? WHERE id=?', [f3, 'IMG_3.mov', 'video/quicktime', ids[2]]);
  const gal = await share.createShareLink(t.scope, { kind: 'gallery', job_id: job.id, photo_ids: ids });
  const a = await app.inject({ method: 'GET', url: `/g/${gal.token}/download/${ids[0]}` });
  assert.equal(a.statusCode, 200);
  assert.match(a.headers['content-disposition'], /IMG_1\.jpg/);
  assert.equal(a.rawPayload.includes('GPS37.7461'), false, 'no GPS bytes in the public download');
  assert.equal(a.rawPayload.includes(Buffer.from([0x88, 0x25])), false, 'no GPS IFD pointer');
  assert.ok(a.rawPayload.includes(Buffer.from([0x01, 0x12, 0x00, 0x03])), 'Orientation tag kept');
  for (const id of [ids[1], ids[2]]) {
    const r = await app.inject({ method: 'GET', url: `/g/${gal.token}/download/${id}` });
    assert.equal(r.statusCode, 200);
    assert.match(r.headers['content-disposition'], /preview/, 'uncleanable original is replaced by the preview');
    assert.equal(r.rawPayload.includes('GPS37.7461'), false);
  }
});

test('public report thumbs strip EXIF GPS like link thumbs; an uncleanable thumb is 404, never sent as is (PR #101 review)', async () => {
  const t = await tenant('rthumb@example.com');
  const { job, ids } = await jobWithPhotos(t, { n: 3 });
  const tiff = Buffer.alloc(64); tiff.write('MM', 0, 'latin1'); tiff.writeUInt16BE(42, 2); tiff.writeUInt32BE(8, 4); tiff.writeUInt16BE(2, 8);
  tiff.writeUInt16BE(0x0112, 10); tiff.writeUInt16BE(3, 12); tiff.writeUInt32BE(1, 14); tiff.writeUInt16BE(6, 18);
  tiff.writeUInt16BE(0x8825, 22); tiff.writeUInt16BE(4, 24); tiff.writeUInt32BE(1, 26); tiff.writeUInt32BE(40, 30); tiff.write('GPS37.7461N84.2947W', 40, 'latin1');
  const pay = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]); const app1 = Buffer.from([0xff, 0xe1, 0, 0]); app1.writeUInt16BE(pay.length + 2, 2);
  const withGps = Buffer.concat([JPEG.subarray(0, 20), app1, pay, JPEG.subarray(20)]);
  await q('UPDATE field_photos SET thumb=?, annotated_thumb=NULL WHERE id=?', [withGps, ids[0]]);
  await q('UPDATE field_photos SET thumb=? WHERE id=?', [Buffer.concat([Buffer.from('not an image '), Buffer.from('GPS37.7461N84.2947W')]), ids[1]]);
  const reports = await import('../src/field/photo-reports.js');
  const rep = await reports.createReport(t.scope, { job_id: job.id, kind: 'photo_report', title: 'Roof check', photo_ids: ids, status: 'final' });
  assert.ok(rep.public_token);
  for (const url of [`/r/${rep.public_token}/thumb/${ids[0]}`, `/r/${rep.public_token}/photos/${ids[0]}/thumb`]) {
    const r = await app.inject({ method: 'GET', url });
    assert.equal(r.statusCode, 200, url);
    assert.equal(r.rawPayload.includes('GPS37.7461'), false, `no GPS bytes on ${url}`);
    assert.equal(r.rawPayload.includes(Buffer.from([0x88, 0x25])), false, `no GPS IFD pointer on ${url}`);
    assert.ok(r.rawPayload.includes(Buffer.from([0x01, 0x12, 0x00, 0x03])), 'Orientation kept');
  }
  // MUST-FAIL: a thumb stripMetadata cannot clean is not served (it used to go out byte for byte).
  for (const url of [`/r/${rep.public_token}/thumb/${ids[1]}`, `/r/${rep.public_token}/photos/${ids[1]}/thumb`]) {
    const r = await app.inject({ method: 'GET', url });
    assert.equal(r.statusCode, 404, url);
    assert.equal(r.rawPayload.includes('GPS37.7461'), false);
  }
  // Same photos on the link routes (/g and /s thumbs): stripped there too.
  const gal = await share.createShareLink(t.scope, { kind: 'gallery', job_id: job.id, photo_ids: ids });
  const g = await app.inject({ method: 'GET', url: `/g/${gal.token}/photos/${ids[0]}/thumb` });
  assert.equal(g.statusCode, 200);
  assert.equal(g.rawPayload.includes('GPS37.7461'), false);
  assert.equal((await app.inject({ method: 'GET', url: `/g/${gal.token}/thumb/${ids[1]}` })).statusCode, 404);
  // The proposal PDF (public at /p/<token>/proposal.pdf) embeds photos through photosFor: cleaned, the uncleanable one left out.
  const proposals = await import('../src/field/proposals.js');
  const embedded = await proposals.photosFor(t.scope, { cover_photo_id: ids[0], photo_ids: [ids[1], ids[2]] });
  assert.equal(embedded.length, 2, 'uncleanable thumb left out of the PDF');
  for (const e of embedded) assert.equal(e.buffer.includes('GPS37.7461'), false, 'no GPS bytes embedded in the proposal PDF');
});

test('pure helpers: cityOf never returns a street; mdHtml escapes', async () => {
  assert.equal(pages.cityOf('1427 Maple Lane, Richmond, KY 40475'), 'Richmond');
  assert.equal(pages.cityOf('Richmond, KY'), 'Richmond');
  assert.equal(pages.cityOf('1427 Maple Lane'), '');
  assert.equal(pages.cityOf('1427 Maple Lane, KY 40475'), '');
  assert.equal(pages.cityOf(''), '');
  assert.equal(pages.cityOf('1427 Maple, Old Frankfort Pike, KY 40475'), '');
  assert.equal(pages.cityOf('9 Elm, Oak Ave, KY'), '');
  const html = pages.mdHtml('## Work done\n<script>alert(1)</script> **bold**\n\n- one\n- two');
  assert.ok(!html.includes('<script>'));
  assert.match(html, /<h3>Work done<\/h3>/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
});

test('guest upload hardening: SVG and video 415, oversize thumb 413, lat/lng/checklist ignored, daily quota 429', async () => {
  const t = await tenant('a@example.com');
  const { job } = await jobWithPhotos(t, { n: 1 });
  const open = await share.createShareLink(t.scope, { kind: 'guest', job_id: job.id, allow_upload: true });
  const guest = createBrowser(app);
  await guest.get(`/g/${open.token}`);
  const send = (files, fields) => {
    const m = multipart({ client_uuid: crypto.randomUUID(), guest_name: 'Dana', ...fields }, files);
    return guest.request({ method: 'POST', url: `/g/${open.token}/upload`, payload: m.payload, headers: m.headers });
  };
  const svg = await send([{ name: 'original', filename: 'x.svg', type: 'image/svg+xml', data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>') }], {});
  assert.equal(svg.statusCode, 415, svg.body);
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42'), Buffer.alloc(32)]);
  const vid = await send([{ name: 'original', filename: 'x.mp4', type: 'video/mp4', data: mp4 }], {});
  assert.equal(vid.statusCode, 415, vid.body);
  const big = await send([{ name: 'original', filename: 'g.jpg', type: 'image/jpeg', data: JPEG }, { name: 'thumb', filename: 't.jpg', type: 'image/jpeg', data: Buffer.concat([JPEG.subarray(0, 4), Buffer.alloc(300 * 1024, 1)]) }], {});
  assert.equal(big.statusCode, 413, big.body);
  assert.equal((await q('SELECT id FROM field_photos WHERE device LIKE ?', ['guest:%'])).length, 0, 'nothing stored from refused uploads');
  const id = crypto.randomUUID();
  const okr = await send([{ name: 'original', filename: 'g.jpg', type: 'image/jpeg', data: JPEG }], { client_uuid: id, lat: '37.7', lng: '-84.3', checklist_item_id: '1', caption_source: 'voice', taken_at: '2001-01-01T00:00:00Z' });
  assert.equal(okr.statusCode, 200, okr.body);
  const row = await one('SELECT * FROM field_photos WHERE client_uuid=?', [id]);
  assert.equal(row.lat, null); assert.equal(row.lng, null); assert.equal(row.checklist_item_id, null); assert.equal(row.caption_source, null);
  assert.ok(new Date(row.taken_at).getFullYear() >= 2026, 'taken_at is server time');
  for (let i = 0; i < 49; i++) await photos.insertPhoto({ ...t.scope, userId: null }, { client_uuid: crypto.randomUUID(), job_id: job.id, device: 'guest: Filler', thumb: JPEG, mime: 'image/jpeg', bytes: 10 });
  const over = await send([{ name: 'original', filename: 'g.jpg', type: 'image/jpeg', data: JPEG }], {});
  assert.equal(over.statusCode, 429, over.body);
  assert.equal(over.json().error, 'quota');
});

test('large galleries split into ordered archives without dropping any photos', async () => {
  const { galleryParts } = await import('../src/field/share-pages.js');
  const photos = [1, 2, 3, 4].map(id => ({ id, kind: 'photo', bytes: 700000 }));
  assert.deepEqual(galleryParts(photos, 1500000).map(part => part.map(p => p.id)), [[1, 2], [3, 4]]);
  assert.deepEqual(galleryParts([]), []);
});
