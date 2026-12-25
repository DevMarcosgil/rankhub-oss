// test/field.photos.test.js — the photos store (src/field/photos.js, share.js, photo-reports.js) against its own DB.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const photos = await import('../src/field/photos.js');
const share = await import('../src/field/share.js');
const reports = await import('../src/field/photo-reports.js');

before(() => assert.ok(ok, 'test database must be available'));
after(async () => { await closePool(); });
beforeEach(resetTables);

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const uuid = () => crypto.randomUUID();
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const job = await field.createJobTx(scope, { customer_name: 'Russ Smith', address: '1 Main St' });
  return { scope, job };
}

test('insertPhoto is idempotent on client_uuid and logs to the job', async () => {
  const { scope, job } = await tenant('a@example.com');
  const id = uuid();
  const a = await photos.insertPhoto(scope, { client_uuid: id, job_id: job.id, stage: 'before', thumb: JPEG, caption: 'Front slope', lat: '37.7', lng: '-84.3' });
  assert.equal(a.duplicate, false);
  assert.equal(a.has_thumb, true);
  assert.equal(a.thumb, undefined, 'blobs never leave the store');
  const b = await photos.insertPhoto(scope, { client_uuid: id, job_id: job.id, stage: 'after' });
  assert.equal(b.duplicate, true);
  assert.equal(b.id, a.id);
  assert.equal(b.stage, 'before');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_photos')).n), 1);
  const log = await q('SELECT * FROM field_log WHERE job_id=? AND kind=?', [job.id, 'photo']);
  assert.equal(log.length, 1);
  assert.equal(log[0].photo_stage, 'before');
  await assert.rejects(photos.insertPhoto(scope, { client_uuid: 'nope' }), e => e.statusCode === 400);
  await assert.rejects(photos.insertPhoto(scope, { client_uuid: uuid(), stage: 'sideways' }), e => e.statusCode === 400);
  const other = await tenant('b@example.com');
  await assert.rejects(photos.insertPhoto(other.scope, { client_uuid: id }), e => e.statusCode === 409, 'another tenant cannot claim the uuid');
  await assert.rejects(photos.insertPhoto(other.scope, { client_uuid: uuid(), job_id: job.id }), e => e.statusCode === 404, 'another tenant\'s job');
  const t = await photos.readThumb(scope, a.id);
  assert.deepEqual(t.buffer, JPEG);
});

test('listPhotos filters by job, stage, tag, user, dates, search and trash; pages with a cursor', async () => {
  const { scope, job } = await tenant('a@example.com');
  const p1 = await photos.insertPhoto(scope, { client_uuid: uuid(), job_id: job.id, stage: 'before', caption: 'old shingles', taken_at: '2026-10-01T03:30:00Z' }); // 9/30 ET
  const p2 = await photos.insertPhoto(scope, { client_uuid: uuid(), job_id: job.id, stage: 'after', taken_at: '2026-10-02T15:00:00Z' });
  const p3 = await photos.insertPhoto(scope, { client_uuid: uuid(), stage: 'damage', kind: 'video', taken_at: '2026-10-03T15:00:00Z' });
  const tags = await photos.listTags(scope);
  assert.equal(tags.length, photos.SEED_TAGS.length, 'seed tags on first list');
  const damage = tags.find(t => t.name === 'Damage');
  await photos.tagPhotos(scope, { ids: [p1.id, p3.id], tag_ids: [damage.id] });
  const ids = r => r.items.map(i => i.id);
  assert.deepEqual(ids(await photos.listPhotos(scope)), [p3.id, p2.id, p1.id]);
  assert.deepEqual(ids(await photos.listPhotos(scope, { job_id: job.id })), [p2.id, p1.id]);
  assert.deepEqual(ids(await photos.listPhotos(scope, { job_id: 'none' })), [p3.id]);
  assert.deepEqual(ids(await photos.listPhotos(scope, { stage: 'after' })), [p2.id]);
  assert.deepEqual(ids(await photos.listPhotos(scope, { tag: 'Damage' })), [p3.id, p1.id]);
  assert.deepEqual(ids(await photos.listPhotos(scope, { tag: damage.id })), [p3.id, p1.id]);
  assert.deepEqual(ids(await photos.listPhotos(scope, { user: scope.userId })).length, 3);
  assert.deepEqual(ids(await photos.listPhotos(scope, { from: '2026-09-30', to: '2026-09-30' })), [p1.id], 'days are Eastern and inclusive');
  assert.deepEqual(ids(await photos.listPhotos(scope, { from: '2026-10-01', to: '2026-10-02' })), [p2.id]);
  assert.deepEqual(ids(await photos.listPhotos(scope, { q: 'shingles' })), [p1.id]);
  assert.deepEqual(ids(await photos.listPhotos(scope, { q: job.job_code })), [p2.id, p1.id]);
  const item = (await photos.listPhotos(scope, { job_id: job.id })).items.find(i => i.id === p1.id);
  assert.deepEqual(item.tags, ['Damage']);
  assert.equal(item.job_code, job.job_code);
  const page1 = await photos.listPhotos(scope, { limit: 2 });
  assert.deepEqual(ids(page1), [p3.id, p2.id]);
  assert.equal(page1.next, p2.id);
  const page2 = await photos.listPhotos(scope, { limit: 2, cursor: page1.next });
  assert.deepEqual(ids(page2), [p1.id]);
  assert.equal(page2.next, null);
  await photos.trashPhoto(scope, { id: p2.id });
  assert.deepEqual(ids(await photos.listPhotos(scope)), [p3.id, p1.id]);
  assert.deepEqual(ids(await photos.listPhotos(scope, { include_trash: true })), [p3.id, p2.id, p1.id]);
  assert.deepEqual(ids(await photos.listPhotos(scope, { include_trash: 'only' })), [p2.id]);
  await photos.tagPhotos(scope, { ids: [p1.id], tag_ids: [damage.id], remove: true });
  assert.deepEqual(ids(await photos.listPhotos(scope, { tag: 'Damage' })), [p3.id]);
  const other = await tenant('b@example.com');
  assert.equal((await photos.listPhotos(other.scope)).items.length, 0, 'tenants never see each other');
});

test('updatePhoto checks the revision (409), moves jobs and logs', async () => {
  const { scope, job } = await tenant('a@example.com');
  const p = await photos.insertPhoto(scope, { client_uuid: uuid(), thumb: JPEG });
  const saved = await photos.updatePhoto(scope, { id: p.id, revision: p.revision, caption: 'Valley flashing', stage: 'damage', job_id: job.id, annotations: [{ op: 'arrow', x: 1 }], annotated_thumb: JPEG.toString('base64') });
  assert.equal(saved.revision, p.revision + 1);
  assert.equal(saved.caption, 'Valley flashing');
  assert.equal(saved.caption_source, 'typed');
  assert.equal(saved.job_id, job.id);
  assert.deepEqual(saved.annotations, [{ op: 'arrow', x: 1 }]);
  assert.equal(saved.has_annotated, true);
  await assert.rejects(photos.updatePhoto(scope, { id: p.id, revision: p.revision, caption: 'stale' }), e => e.statusCode === 409);
  assert.equal((await photos.readPhoto(scope, p.id)).caption, 'Valley flashing');
  assert.ok((await q('SELECT said FROM field_log WHERE job_id=? AND kind=\'photo\'', [job.id])).some(l => /moved here/.test(l.said)));
  const queued = await q('SELECT * FROM jobs WHERE type=?', ['field/photo-mirror']);
  assert.equal(queued.length, 1, 'a stored photo moved onto a job is queued for the Drive mirror');
  const job2 = await field.createJobTx(scope, { customer_name: 'Dana Ross' });
  const m = await photos.movePhotos(scope, { ids: [p.id], job_id: job2.id });
  assert.equal(m.moved, 1);
  assert.equal((await photos.readPhoto(scope, p.id)).job_id, job2.id);
  const back = await photos.movePhotos(scope, { ids: [p.id], job_id: null });
  assert.equal(back.moved, 1);
  assert.equal((await photos.readPhoto(scope, p.id)).job_id, null);
  const ann = await photos.readThumb(scope, p.id, { annotated: true });
  assert.deepEqual(ann.buffer, JPEG);
});

test('trash, restore and purge after N days', async () => {
  const { scope, job } = await tenant('a@example.com');
  const p = await photos.insertPhoto(scope, { client_uuid: uuid(), job_id: job.id, thumb: JPEG });
  const keep = await photos.insertPhoto(scope, { client_uuid: uuid(), job_id: job.id });
  const t = await photos.trashPhoto(scope, { id: p.id });
  assert.ok(t.deleted_at);
  const r = await photos.restorePhoto(scope, { id: p.id });
  assert.equal(r.deleted_at, null);
  await photos.trashPhoto(scope, { id: p.id });
  await photos.addComment(scope, { photo_id: p.id, body: 'gone soon' });
  assert.equal((await photos.purgeTrash(scope, { olderThanDays: 30 })).purged, 0, 'too new to purge');
  await q('UPDATE field_photos SET deleted_at=DATE_SUB(NOW(), INTERVAL 31 DAY) WHERE id=?', [p.id]);
  const out = await photos.purgeTrash(scope, { olderThanDays: 30 });
  assert.equal(out.purged, 1);
  assert.equal(await one('SELECT id FROM field_photos WHERE id=?', [p.id]), null);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_photo_comments')).n), 0);
  assert.ok(await one('SELECT id FROM field_photos WHERE id=?', [keep.id]));
});

test('purge keeps a content-addressed original another row still uses', async () => {
  const { scope, job } = await tenant('a@example.com');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-purge-'));
  const file = path.join(dir, 'abc.jpg');
  fs.writeFileSync(file, JPEG);
  const a = await photos.insertPhoto(scope, { client_uuid: uuid(), job_id: job.id, storage_path: file });
  const b = await photos.insertPhoto(scope, { client_uuid: uuid(), job_id: job.id, storage_path: file });
  await photos.trashPhoto(scope, { id: a.id });
  await q('UPDATE field_photos SET deleted_at=DATE_SUB(NOW(), INTERVAL 31 DAY) WHERE id=?', [a.id]);
  assert.equal((await photos.purgeTrash(scope, { olderThanDays: 30 })).purged, 1);
  assert.ok(fs.existsSync(file), 'still used by photo b');
  await photos.trashPhoto(scope, { id: b.id });
  await q('UPDATE field_photos SET deleted_at=DATE_SUB(NOW(), INTERVAL 31 DAY) WHERE id=?', [b.id]);
  assert.equal((await photos.purgeTrash(scope, { olderThanDays: 30 })).purged, 1);
  assert.equal(fs.existsSync(file), false, 'last reference gone: file removed');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('search escapes LIKE wildcards; counts use the Eastern day; DST day bounds', async () => {
  const { scope } = await tenant('a@example.com');
  const pct = await photos.insertPhoto(scope, { client_uuid: uuid(), caption: '100% done' });
  await photos.insertPhoto(scope, { client_uuid: uuid(), caption: '100 done' });
  assert.deepEqual((await photos.listPhotos(scope, { q: '100%' })).items.map(i => i.id), [pct.id]);
  assert.equal((await photos.listPhotos(scope, { q: '_' })).items.length, 0);
  await q('UPDATE field_photos SET created_at=? WHERE id=?', ['2026-10-02 02:00:00', pct.id]); // 10/1 22:00 ET
  const c = await photos.photoCounts(scope, { from: '2026-10-01', to: '2026-10-01' });
  assert.deepEqual(c.map(r => [r.day, r.photos]), [['2026-10-01', 1]]);
  assert.equal(photos.etDayStartUtc('2026-03-08'), '2026-03-08 05:00:00', 'midnight before spring-forward is EST');
  assert.equal(photos.etDayStartUtc('2026-11-01'), '2026-11-01 04:00:00', 'midnight before fall-back is EDT');
});

test('tags, comments, pairs, counts and jobs without recent photos', async () => {
  const { scope, job } = await tenant('a@example.com');
  const quiet = await field.createJobTx(scope, { customer_name: 'Quiet Customer' });
  const a = await photos.insertPhoto(scope, { client_uuid: uuid(), job_id: job.id, stage: 'before' });
  const b = await photos.insertPhoto(scope, { client_uuid: uuid(), job_id: job.id, stage: 'after', kind: 'video' });
  const tag = await photos.upsertTag(scope, { name: 'Chimney', color: '#aa3300' });
  assert.equal(tag.color, '#aa3300');
  const again = await photos.upsertTag(scope, { name: 'Chimney', color: '#000' });
  assert.equal(again.id, tag.id);
  assert.equal(again.color, '#000');
  const res = await photos.tagPhotos(scope, { ids: [a.id, b.id], tag_ids: [tag.id] });
  assert.equal(res.changed, 2);
  assert.equal((await photos.tagPhotos(scope, { ids: [a.id], tag_ids: [tag.id] })).changed, 0, 'tagging twice is a no-op');
  const c = await photos.addComment(scope, { photo_id: a.id, body: 'Check this @2', mentions: [scope.userId] });
  assert.deepEqual(c.mentions, [scope.userId]);
  assert.equal(c.author, String(scope.userId));
  assert.equal((await photos.listComments(scope, a.id)).length, 1);
  const pair = await photos.createPair(scope, { before_photo_id: a.id, after_photo_id: b.id, title: 'Front' });
  assert.equal(pair.job_id, job.id);
  assert.equal((await photos.listPairs(scope, job.id)).length, 1);
  const read = await photos.readPhoto(scope, a.id);
  assert.deepEqual(read.tags, ['Chimney']);
  assert.equal(read.comments.length, 1);
  assert.equal(read.pair.id, pair.id);
  assert.equal(read.job.job_code, job.job_code);
  await photos.removePair(scope, { id: pair.id });
  await photos.removeComment(scope, { id: c.id });
  assert.equal((await photos.listPairs(scope, job.id)).length, 0);
  await photos.addComment(scope, { photo_id: a.id, body: 'again' });
  const counts = await photos.photoCounts(scope, {});
  const mine = counts.find(r => r.user === String(scope.userId));
  assert.equal(mine.photos, 1);
  assert.equal(mine.videos, 1);
  assert.equal(mine.comments, 1);
  const idle = await photos.jobsWithoutRecentPhotos(scope, { days: 7 });
  assert.deepEqual(idle.map(j => j.job_id), [quiet.id]);
  assert.equal(idle[0].code, quiet.job_code);
  assert.equal(idle[0].customer, 'Quiet Customer');
});

test('share links: create, read, expire, revoke, views; reports and snippets', async () => {
  const { scope, job } = await tenant('a@example.com');
  const p = await photos.insertPhoto(scope, { client_uuid: uuid(), job_id: job.id });
  const g = await share.createShareLink(scope, { kind: 'gallery', photo_ids: [p.id], title: 'Roof' });
  assert.match(g.token, /^[a-f0-9]{32}$/);
  assert.equal((await share.readShareLink(g.token)).id, g.id);
  await share.bumpViews(g.token);
  assert.equal((await share.readShareLink(g.token)).views, 1);
  assert.deepEqual((await share.photosForLink(g)).map(x => x.id), [p.id]);
  const old = await share.createShareLink(scope, { kind: 'timeline', job_id: job.id, expires_at: '2020-01-01T00:00:00Z' });
  assert.equal(await share.readShareLink(old.token), null, 'expired');
  await share.revokeShareLink(scope, { id: g.id });
  assert.equal(await share.readShareLink(g.token), null, 'revoked');
  await assert.rejects(share.createShareLink(scope, { kind: 'gallery' }), e => e.statusCode === 400);

  const r = await reports.createReport(scope, { job_id: job.id, kind: 'daily_log', title: 'Day 1', for_date: '2026-10-04', body_md: '# Done', photo_ids: [p.id], ai_model: 'm', ai_input_tokens: 10, ai_output_tokens: 5 });
  assert.ok(r.id);
  assert.deepEqual(r.photo_ids, [p.id]);
  assert.equal(r.status, 'draft');
  assert.equal(r.public_token, null);
  const u = await reports.updateReport(scope, { id: r.id, revision: r.revision, title: 'Day one' });
  assert.equal(u.title, 'Day one');
  await assert.rejects(reports.updateReport(scope, { id: r.id, revision: r.revision, title: 'x' }), e => e.statusCode === 409);
  const f = await reports.finalizeReport(scope, { id: r.id, pdf_drive_id: 'drive123' });
  assert.equal(f.status, 'final');
  assert.equal((await reports.readReportPublic(f.public_token)).id, r.id);
  assert.equal(await reports.readReportPublic('0'.repeat(32)), null);

  const s = await reports.upsertSnippet(scope, { name: 'Tarp', body: 'Tarped the roof.' });
  await reports.upsertSnippet(scope, { id: s.id, name: 'Tarp', body: 'Tarped the whole roof.' });
  assert.equal((await reports.listSnippets(scope))[0].body, 'Tarped the whole roof.');
  await reports.removeSnippet(scope, { id: s.id });
  assert.equal((await reports.listSnippets(scope)).length, 0);
});
