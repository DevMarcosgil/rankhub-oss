// Video Editor — DB half (migration 942 + src/video/store.js): project /
// media / timeline CRUD scoped by workspace + project, timeline validation
// against the project's own media, and the render queue state machine.
// Run with an own database per repo rule 12:
//   TEST_DATABASE_URL=mysql://.../rankhub_test_videoeditor \
//     node scripts/quiet.mjs -- node --test test/video-editor.db.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const store = await import('../src/video/store.js');

const WS = 9701, P = 9702, P2 = 9703, WS2 = 9704;
const S = { workspaceId: WS, projectId: P, userId: 7 };
const S_OTHER_PROJECT = { workspaceId: WS, projectId: P2, userId: 7 };
const S_OTHER_WS = { workspaceId: WS2, projectId: P, userId: 7 };

before(async () => {
  assert.ok(ok, 'test DB unavailable');
  await resetTables();
});
after(async () => { await closePool(); });

const throws = async (fn, status, pattern) => {
  try { await fn(); } catch (e) {
    assert.equal(e.statusCode, status, `expected ${status}, got ${e.statusCode}: ${e.message}`);
    if (pattern) assert.match(e.message, pattern);
    return;
  }
  assert.fail(`expected a ${status} error`);
};

test('migration 942: the video editor tables exist', async () => {
  const names = (await q('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()')).map((r) => r.t);
  for (const t of ['video_projects', 'video_media', 'video_timelines', 'video_renders']) assert.ok(names.includes(t), `${t} missing`);
});

let projectId;
test('createProject + listProjects are scoped to the workspace and project', async () => {
  const p = await store.createProject(S, { title: 'TPO trailer project', aspect: '9:16' });
  projectId = p.id;
  assert.equal(p.status, 'draft');
  assert.equal(p.aspect, '9:16');
  assert.equal((await store.listProjects(S)).length, 1);
  assert.equal((await store.listProjects(S_OTHER_PROJECT)).length, 0);
  assert.equal((await store.listProjects(S_OTHER_WS)).length, 0);
  assert.equal(await store.getProject(S_OTHER_WS, projectId), null);
});

test('createProject refuses a bad aspect and an empty title', async () => {
  await throws(() => store.createProject(S, { title: 'x', aspect: '4:3' }), 400, /aspect/);
  await throws(() => store.createProject(S, { title: ' ' }), 400, /title/);
});

let mediaA, mediaB;
test('addMedia: an upload storage key lands in the bin; a foreign job photo is refused', async () => {
  mediaA = await store.addMedia(S, { video_project_id: projectId, source_type: 'upload', name: 'tearoff.mp4', storage_key: '9701/9702/ab/' + 'a'.repeat(64) });
  assert.equal(mediaA.source_type, 'upload');
  // A field_photos row owned by the same scope resolves as job-photo media…
  await q(`INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, kind, storage_path, original_name)
           VALUES (?, ?, NULL, UUID(), 'video', '/tmp/jobvid.mp4', 'jobvid.mp4')`, [WS, P]);
  const photo = await one('SELECT id FROM field_photos WHERE workspace_id = ? AND project_id = ?', [WS, P]);
  mediaB = await store.addMedia(S, { video_project_id: projectId, source_type: 'job-photo', name: 'jobvid.mp4', photo_id: photo.id });
  assert.equal(mediaB.source_type, 'job-photo');
  assert.equal(Number(mediaB.meta.photo_id), Number(photo.id));
  // …but a photo from another project is not this project's media.
  await q(`INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, kind, storage_path, original_name)
           VALUES (?, ?, NULL, UUID(), 'video', '/tmp/other.mp4', 'other.mp4')`, [WS, P2]);
  const foreign = await one('SELECT id FROM field_photos WHERE workspace_id = ? AND project_id = ?', [WS, P2]);
  await throws(() => store.addMedia(S, { video_project_id: projectId, source_type: 'job-photo', photo_id: foreign.id }), 404, /photo/);
  assert.equal((await store.listMedia(S, projectId)).length, 2);
});

const TIMELINE = () => ({
  tracks: [
    { type: 'video', clips: [
      { media_id: mediaA.id, start_ms: 0, in_ms: 0, out_ms: 5000 },
      { media_id: mediaB.id, start_ms: 5000, in_ms: 1000, out_ms: 4000 },
    ] },
    { type: 'text', clips: [{ start_ms: 0, end_ms: 2500, text: 'Down to the deck', style: 'caption' }] },
    { type: 'audio', clips: [] },
  ],
});

test('setTimeline validates against the project media and versions the save', async () => {
  const t1 = await store.setTimeline(S, projectId, TIMELINE());
  assert.equal(t1.version, 1);
  assert.equal(store.timelineDurationMs(t1), 8000);
  const t2 = await store.setTimeline(S, projectId, TIMELINE());
  assert.equal(t2.version, 2);
  const bad = TIMELINE();
  bad.tracks[0].clips[0].media_id = 424242;
  await throws(() => store.setTimeline(S, projectId, bad), 400, /not media of this project/);
  await throws(() => store.setTimeline(S_OTHER_PROJECT, projectId, TIMELINE()), 404, /project/);
});

let renderId;
test('queueRender creates a queued render row and a video/render job', async () => {
  const r = await store.queueRender(S, projectId, {});
  renderId = r.id;
  assert.equal(r.status, 'queued');
  const job = await one('SELECT * FROM jobs WHERE id = ?', [r.job_id]);
  assert.ok(job, 'the render job exists');
  assert.equal(job.type, 'video/render');
  const payload = typeof job.payload === 'string' ? JSON.parse(job.payload) : job.payload;
  assert.equal(payload.renderId, renderId);
  const got = await store.getRender(S, renderId);
  assert.equal(got.status, 'queued');
  assert.equal(await store.getRender(S_OTHER_WS, renderId), null);
});

test('the render state machine: claim once, then complete with the output key', async () => {
  const claimed = await store.claimRender(S, renderId);
  assert.equal(claimed.status, 'running');
  assert.equal(await store.claimRender(S, renderId), null, 'a running render cannot be claimed twice');
  const done = await store.completeRender(S, renderId, { output_key: '9701/9702/cd/' + 'b'.repeat(64), duration_ms: 8000 });
  assert.equal(done.status, 'done');
  assert.ok(done.finished_at);
  const p = await store.getProject(S, projectId);
  assert.equal(p.status, 'ready');
  assert.equal(p.renders.length, 1);
});

test('failRender records the reason and frees the project back to editing', async () => {
  const r2 = await store.queueRender(S, projectId, {});
  await store.claimRender(S, r2.id);
  const failed = await store.failRender(S, r2.id, 'ffmpeg exited 1: no audio stream');
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /no audio stream/);
  const p = await store.getProject(S, projectId);
  assert.equal(p.status, 'editing');
});
