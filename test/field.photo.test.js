// test/field.photo.test.js — lane 4: the photo detail page (field/photo), annotations PATCH, edits saved as a new photo,
// duplicate, comments with @mentions → notification rows, trash. Real app + signed-in browsers (test/helpers.js).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-photo-'));
process.env.FILE_STORAGE_DIR = STORE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const JPEG2 = Buffer.from('ffd8ffe000104a46494600010100000100020000ffd9', 'hex');
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email, name) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  await q('UPDATE users SET name=? WHERE id=?', [name, userId]);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  return { scope, pid: p.insertId, userId, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
async function member(t, email, name) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.scope.workspaceId, email, hashPassword('longenough123'), name, 'member']);
  return { userId: r.insertId, b: createBrowser(app, { cookie: `rh_session=${session(r.insertId, t.scope.workspaceId)}` }) };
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
async function upload(t, fields, original = JPEG, thumb = JPEG) {
  const m = multipart({ client_uuid: crypto.randomUUID(), ...fields }, [{ name: 'original', filename: 'IMG.jpg', type: 'image/jpeg', data: original }, { name: 'thumb', filename: 't.jpg', type: 'image/jpeg', data: thumb }]);
  const r = await t.b.request({ method: 'POST', url: `/api/v1/field/photos/upload?project=${t.pid}`, payload: m.payload, headers: m.headers });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
}
const page = (t, b, payload) => b.post(`/field/photo?format=json&project=${t.pid}`, payload);
const api = (t, b, method, url, payload) => b.request({ method, url: `${url}${url.includes('?') ? '&' : '?'}project=${t.pid}`, payload });

test('photo page: 200 with the editor markup, users for @mentions, annotated preview URL; no id = picker', async () => {
  const t = await tenant('ann@example.com', 'Ann Owner');
  await member(t, 'bob@example.com', 'Bob Builder');
  const job = await field.createJobTx(t.scope, { customer_name: 'Russ Smith' });
  const p = await upload(t, { job_id: job.id, stage: 'before', caption: 'Front slope' });
  const r = await t.b.get(`/field/photo?project=${t.pid}&id=${p.id}`);
  assert.equal(r.statusCode, 200, r.body.slice(0, 400));
  for (const marker of ['id="pe-canvas"', 'id="pe-edit-canvas"', '/static/photo-editor.js', 'data-tool="arrow"', 'data-tool="stamp"', 'data-tool="logo"', 'id="pe-undo"', 'id="pe-redo"', 'Save as new photo', 'Download original', 'needs AI setup', 'Front slope', job.job_code]) {
    assert.ok(r.body.includes(marker), `page has ${marker}`);
  }
  const data = JSON.parse(r.body.match(/<script type="application\/json" id="photo-editor-data">([\s\S]*?)<\/script>/)[1]);
  assert.equal(data.id, p.id);
  assert.deepEqual(data.users.map(u => u.name).sort(), ['Ann Owner', 'Bob Builder']);
  assert.ok(!r.body.includes('annotated=1'), 'plain thumb until annotated');
  const pick = await t.b.get(`/field/photo?project=${t.pid}`);
  assert.equal(pick.statusCode, 200);
  assert.match(pick.body, /Pick a photo/);
  const missing = await t.b.get(`/field/photo?project=${t.pid}&id=999999`);
  assert.equal(missing.statusCode, 404);
});

test('comments: add with @mention → notification row for the mentioned user only; list; delete own only', async () => {
  const t = await tenant('ann@example.com', 'Ann Owner');
  const bob = await member(t, 'bob@example.com', 'Bob Builder');
  const other = await tenant('zed@example.com', 'Zed Elsewhere');
  const p = await upload(t, { stage: 'damage' });

  // Page form: picked ids (Bob, Ann herself, and a user of another workspace) — only Bob is notified.
  const c1 = await page(t, t.b, { action: 'comment', id: p.id, body: 'Look at this @Bob Builder', mentions: JSON.stringify([bob.userId, t.userId, other.userId]) });
  assert.equal(c1.statusCode, 200, c1.body);
  const made = c1.json().result;
  assert.deepEqual(made.mentions.sort(), [t.userId, bob.userId].sort(), 'mentions kept only for workspace users');
  assert.deepEqual(made.notified, [bob.userId]);
  const rows = await q('SELECT * FROM customer_actions WHERE workspace_id=?', [t.scope.workspaceId]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].assigned_user_id, bob.userId);
  assert.equal(rows[0].title, `Ann Owner mentioned you on photo ${p.id}`);
  assert.equal(rows[0].source_url, `/field/photo?project=${t.pid}&id=${p.id}`);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM customer_actions WHERE workspace_id=?', [other.scope.workspaceId])).n), 0);
  // The top-bar menu lists it with a link straight to the photo.
  const menu = (await bob.b.get('/x/notifications')).json();
  assert.ok(menu.count >= 1);
  assert.ok(menu.items.some(i => i.href === `/field/photo?project=${t.pid}&id=${p.id}` && /mentioned you on photo/.test(i.text)), JSON.stringify(menu));

  // REST: Bob comments mentioning Ann by typed name only (no ids) → Ann is notified.
  const c2 = await api(t, bob.b, 'POST', `/api/v1/field/photos/${p.id}/comments`, { body: 'Done, @ann owner' });
  assert.equal(c2.statusCode, 200, c2.body);
  assert.deepEqual(c2.json().notified, [t.userId]);
  const list = (await api(t, t.b, 'GET', `/api/v1/field/photos/${p.id}/comments`)).json().items;
  assert.deepEqual(list.map(c => c.body), ['Look at this @Bob Builder', 'Done, @ann owner']);

  // Delete own only: Bob (member) cannot delete Ann's comment; Ann deletes hers from the page.
  const denied = await api(t, bob.b, 'DELETE', `/api/v1/field/photos/${p.id}/comments/${made.id}`);
  assert.equal(denied.statusCode, 403, denied.body);
  const del = await page(t, t.b, { action: 'remove-comment', id: p.id, comment_id: made.id });
  assert.equal(del.statusCode, 200, del.body);
  const own = await api(t, bob.b, 'DELETE', `/api/v1/field/photos/${p.id}/comments/${c2.json().id}`);
  assert.equal(own.statusCode, 200, own.body);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_photo_comments')).n), 0);
});

test('annotations: PATCH saves JSON + annotated thumb; stale revision 409; MUST FAIL: non-array → 400, huge thumb → 413', async () => {
  const t = await tenant('ann@example.com', 'Ann Owner');
  const p = await upload(t, { stage: 'damage' });
  const ops = [{ type: 'arrow', color: '#c00', size: 0.008, points: [[0.1, 0.2], [0.5, 0.6]] }, { type: 'stamp', color: '#c00', size: 0.008, points: [[0.05, 0.9]], text: '2026-10-04 09:05' }];
  const annotated = `data:image/jpeg;base64,${JPEG2.toString('base64')}`;
  const r = await api(t, t.b, 'PATCH', `/api/v1/field/photos/${p.id}`, { revision: p.photo.revision, annotations: ops, annotated_thumb: annotated });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().annotations, ops);
  assert.equal(r.json().has_annotated, true);
  const row = await one('SELECT annotations, annotated_thumb, thumb, storage_path FROM field_photos WHERE id=?', [p.id]);
  assert.deepEqual(typeof row.annotations === 'string' ? JSON.parse(row.annotations) : row.annotations, ops);
  assert.deepEqual(Buffer.from(row.annotated_thumb), JPEG2);
  assert.deepEqual(Buffer.from(row.thumb), JPEG, 'the plain thumb is untouched');
  assert.deepEqual(fs.readFileSync(row.storage_path), JPEG, 'the original file is untouched');
  assert.deepEqual((await api(t, t.b, 'GET', `/api/v1/field/photos/${p.id}/thumb?annotated=1`)).rawPayload, JPEG2);
  assert.deepEqual((await api(t, t.b, 'GET', `/api/v1/field/photos/${p.id}/thumb`)).rawPayload, JPEG);
  const pageHtml = (await t.b.get(`/field/photo?project=${t.pid}&id=${p.id}`)).body;
  assert.ok(pageHtml.includes('annotated=1'), 'preview shows the annotated thumb');

  const stale = await api(t, t.b, 'PATCH', `/api/v1/field/photos/${p.id}`, { revision: p.photo.revision, annotations: [] });
  assert.equal(stale.statusCode, 409, stale.body);

  const rev = r.json().revision;
  for (const bad of [{ type: 'arrow' }, 'not json', '{"a":1}', [{ type: 'laser', points: [] }], [{ type: 'draw', points: [[0.1]] }]]) {
    const x = await api(t, t.b, 'PATCH', `/api/v1/field/photos/${p.id}`, { revision: rev, annotations: bad });
    assert.equal(x.statusCode, 400, `${JSON.stringify(bad)} → ${x.body}`);
  }
  const big = await api(t, t.b, 'PATCH', `/api/v1/field/photos/${p.id}`, { revision: rev, annotations: ops, annotated_thumb: Buffer.concat([JPEG, Buffer.alloc(160 * 1024)]).toString('base64') });
  assert.equal(big.statusCode, 413, big.body);
  const notJpeg = await api(t, t.b, 'PATCH', `/api/v1/field/photos/${p.id}`, { revision: rev, annotated_thumb: Buffer.from('hello').toString('base64') });
  assert.equal(notJpeg.statusCode, 400, notJpeg.body);
  const after = await one('SELECT revision, annotations FROM field_photos WHERE id=?', [p.id]);
  assert.equal(after.revision, rev, 'refused saves change nothing');
});

test('edits: "Save as new photo" makes a second row, original bytes/annotations untouched; Duplicate copies the file', async () => {
  const t = await tenant('ann@example.com', 'Ann Owner');
  const job = await field.createJobTx(t.scope, { customer_name: 'Russ Smith' });
  const p = await upload(t, { job_id: job.id, stage: 'after', caption: 'Ridge' });
  const ops = [{ type: 'rect', color: '#c00', size: 0.004, points: [[0.1, 0.1], [0.3, 0.3]] }];
  await api(t, t.b, 'PATCH', `/api/v1/field/photos/${p.id}`, { revision: p.photo.revision, annotations: ops });
  const before = await one('SELECT * FROM field_photos WHERE id=?', [p.id]);

  // What public/photo-editor.js sends: a new client_uuid, the edited JPEG, caption "Edited copy of #id", same job + stage.
  const edited = await upload(t, { job_id: job.id, stage: 'after', caption: `Edited copy of #${p.id}`, caption_source: 'typed' }, JPEG2, JPEG2);
  assert.notEqual(edited.id, p.id);
  assert.equal(edited.duplicate, false);
  const copy = await one('SELECT * FROM field_photos WHERE id=?', [edited.id]);
  assert.equal(copy.caption, `Edited copy of #${p.id}`);
  assert.equal(copy.job_id, job.id);
  assert.equal(copy.stage, 'after');
  assert.equal(copy.annotations, null);
  const now = await one('SELECT * FROM field_photos WHERE id=?', [p.id]);
  assert.deepEqual(Buffer.from(now.thumb), Buffer.from(before.thumb));
  assert.deepEqual(now.annotations, before.annotations);
  assert.equal(now.revision, before.revision);
  assert.deepEqual(fs.readFileSync(now.storage_path), JPEG, 'original bytes untouched');

  const dup = await page(t, t.b, { action: 'duplicate', id: p.id });
  assert.equal(dup.statusCode, 200, dup.body);
  const d = await one('SELECT * FROM field_photos WHERE id=?', [dup.json().result.id]);
  assert.equal(d.caption, `Duplicate of #${p.id}`);
  assert.equal(d.job_id, job.id);
  assert.notEqual(d.storage_path, now.storage_path, 'a copy, never a shared file');
  assert.deepEqual(fs.readFileSync(d.storage_path), JPEG);
  assert.deepEqual(Buffer.from(d.thumb), JPEG);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_photos')).n), 3);

  const orig = await api(t, t.b, 'GET', `/api/v1/field/photos/${p.id}/original?download=1`);
  assert.equal(orig.statusCode, 200);
  assert.deepEqual(orig.rawPayload, JPEG);
  assert.match(orig.headers['content-disposition'], /^attachment/);
});

test('page actions: caption/stage save (409 when stale), tags, share link, trash and restore', async () => {
  const t = await tenant('ann@example.com', 'Ann Owner');
  const p = await upload(t, { stage: 'other' });
  const save = await page(t, t.b, { action: 'update', id: p.id, revision: p.photo.revision, caption: 'Flashing', stage: 'damage' });
  assert.equal(save.statusCode, 200, save.body);
  assert.equal(save.json().result.caption, 'Flashing');
  const stale = await page(t, t.b, { action: 'update', id: p.id, revision: p.photo.revision, caption: 'x' });
  assert.equal(stale.statusCode, 409);

  const tags = (await api(t, t.b, 'GET', '/api/v1/field/tags')).json().items;
  const roof = tags.find(x => x.name === 'Roof');
  assert.equal((await page(t, t.b, { action: 'tag', id: p.id, tag_id: roof.id })).statusCode, 200);
  assert.equal((await page(t, t.b, { action: 'new-tag', id: p.id, name: 'Chimney' })).statusCode, 200);
  let html = (await t.b.get(`/field/photo?project=${t.pid}&id=${p.id}`)).body;
  assert.ok(html.includes('Remove tag Roof') && html.includes('Remove tag Chimney'));
  assert.equal((await page(t, t.b, { action: 'untag', id: p.id, tag_id: roof.id })).statusCode, 200);
  html = (await t.b.get(`/field/photo?project=${t.pid}&id=${p.id}`)).body;
  assert.ok(!html.includes('Remove tag Roof'));

  const shared = await page(t, t.b, { action: 'share', id: p.id });
  assert.equal(shared.statusCode, 200, shared.body);
  assert.ok(shared.json().result.token);

  // Browser form post: trash redirects back to the photo, which now shows "In trash" and a Restore button.
  const trash = await t.b.post(`/field/photo?project=${t.pid}`, { action: 'trash', id: p.id });
  assert.equal(trash.statusCode, 302, trash.body);
  assert.match(trash.headers.location, new RegExp(`/field/photo\\?project=${t.pid}&id=${p.id}`));
  assert.ok((await one('SELECT deleted_at FROM field_photos WHERE id=?', [p.id])).deleted_at);
  html = (await t.b.get(`/field/photo?project=${t.pid}&id=${p.id}`)).body;
  assert.match(html, /In trash/);
  assert.equal((await page(t, t.b, { action: 'restore', id: p.id })).statusCode, 200);
  assert.equal((await one('SELECT deleted_at FROM field_photos WHERE id=?', [p.id])).deleted_at, null);
  const unknown = await page(t, t.b, { action: 'explode', id: p.id });
  assert.equal(unknown.statusCode, 400);
});

test('security: SVG-mime original is an attachment with CSP; author is forced; notifications are per user; trashed refuses edits', async () => {
  const t = await tenant('ann@example.com', 'Ann Owner');
  const bob = await member(t, 'bob@example.com', 'Bob Builder');
  const p = await upload(t, { stage: 'other' });
  await q('UPDATE field_photos SET mime=? WHERE id=?', ['image/svg+xml', p.id]);
  const svg = await api(t, t.b, 'GET', `/api/v1/field/photos/${p.id}/original`);
  assert.equal(svg.statusCode, 200);
  assert.match(svg.headers['content-disposition'], /^attachment/);
  assert.match(svg.headers['content-security-policy'], /sandbox/);
  assert.equal(svg.headers['x-content-type-options'], 'nosniff');
  await q('UPDATE field_photos SET mime=? WHERE id=?', ['image/jpeg', p.id]);
  assert.match((await api(t, t.b, 'GET', `/api/v1/field/photos/${p.id}/original`)).headers['content-disposition'], /^inline/);

  // Author spoofing: Bob claims to be Ann; the stored author is Bob.
  const c = await api(t, bob.b, 'POST', `/api/v1/field/photos/${p.id}/comments`, { body: 'hi @Ann Owner', author: String(t.userId) });
  assert.equal(c.statusCode, 200, c.body);
  assert.equal(String(c.json().author), String(bob.userId));
  const act = await one('SELECT details FROM customer_actions WHERE workspace_id=?', [t.scope.workspaceId]);
  assert.ok(!act.details.includes('hi @Ann'), 'comment body not copied to the notification');

  // Notifications: Ann sees her mention; Bob does not.
  const annMenu = (await t.b.get('/x/notifications')).json();
  assert.ok(annMenu.items.some(i => /mentioned you/.test(i.text)));
  const bobMenu = (await bob.b.get('/x/notifications')).json();
  assert.ok(!bobMenu.items.some(i => /mentioned you/.test(i.text)));

  // Oversized base64 thumb string → 413; trashed photo refuses update and duplicate with 409.
  const big = await api(t, t.b, 'PATCH', `/api/v1/field/photos/${p.id}`, { revision: p.photo.revision, annotated_thumb: 'A'.repeat(400000) });
  assert.equal(big.statusCode, 413);
  await t.b.post(`/field/photo?format=json&project=${t.pid}`, { action: 'trash', id: p.id });
  assert.equal((await page(t, t.b, { action: 'duplicate', id: p.id })).statusCode, 409);
  assert.equal((await api(t, t.b, 'PATCH', `/api/v1/field/photos/${p.id}`, { annotations: [] })).statusCode, 409);
});
