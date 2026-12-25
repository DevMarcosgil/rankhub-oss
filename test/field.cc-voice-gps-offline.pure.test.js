// test/field.cc-voice-gps-offline.pure.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseVoiceCaptionAndTags,
  matchNearestAssignedJob,
  buildWalkthroughFramePlan,
  createOfflineCaptureQueue,
  enqueueOfflineCapture,
  getReadyOfflineItems,
  markOfflineAttemptFailed,
  markOfflineUploaded,
  summarizeOfflineQueue,
} from '../src/field/cc-voice-gps-offline.js';

test('parses EN & ES voice captions, redacts codes, detects damage tags, and builds null-cost needs_bid draft', () => {
  const en = parseVoiceCaptionAndTags('Active leak by chimney flashing, gate code 5511, needs bid to replace decking', {
    jobId: 'j1',
    photoId: 'p9',
    actorId: 'crew_1',
  });
  assert.equal(en.language, 'en');
  assert.equal(en.redacted, true);
  assert.ok(!en.caption.includes('5511'));
  assert.ok(en.tags.includes('active_leak'));
  assert.ok(en.tags.includes('flashing_issue'));
  assert.ok(en.tags.includes('decking_rot'));
  assert.equal(en.needsBidDraft.status, 'needs_bid');
  assert.equal(en.needsBidDraft.cost_cents, null);

  const es = parseVoiceCaptionAndTags('Daño por granizo y gotera en el techo, necesita presupuesto');
  assert.equal(es.language, 'es');
  assert.ok(es.tags.includes('hail_damage'));
  assert.ok(es.tags.includes('active_leak'));
  assert.equal(es.needsBidDraft.cost_cents, null);
});

test('GPS nearest-assigned-job matcher enforces assigned scope fail-closed and strips cost fields', () => {
  const jobs = [
    { id: 'j_other', title: 'Unassigned Closest', lat: 37.5712, lng: -83.7089, assignedUserIds: ['u_other'], cost_cents: 500000 },
    { id: 'j_mine', title: 'Beattyville Hall', lat: 37.5715, lng: -83.7091, assignedUserIds: ['u_crew'], cost_cents: 120000 },
  ];

  const denied = matchNearestAssignedJob({ lat: 37.5712, lng: -83.7089, jobs, actorId: null, jobScope: 'assigned' });
  assert.equal(denied.matched, false);

  const res = matchNearestAssignedJob({ lat: 37.5712, lng: -83.7089, jobs, actorId: 'u_crew', jobScope: 'assigned' });
  assert.equal(res.matched, true);
  assert.equal(res.bestMatch.jobId, 'j_mine');
  assert.equal(res.bestMatch.cost_cents, undefined);
});

test('walkthrough video frame plan includes bookmarks and interval frames', () => {
  const plan = buildWalkthroughFramePlan({
    videoId: 'vid_1',
    jobId: 'j1',
    durationSeconds: 35,
    intervalSeconds: 10,
    bookmarkSeconds: [14],
  });
  assert.ok(plan.frames.some((f) => f.timestampSeconds === 14 && f.isBookmark));
  assert.ok(plan.frames.some((f) => f.timestampSeconds === 0));
  assert.ok(plan.frames.some((f) => f.timestampSeconds === 30));
});

test('offline capture queue deduplicates, backs off on failure, and marks uploaded', () => {
  const q = createOfflineCaptureQueue();
  const t0 = 1_700_000_000_000;
  const first = enqueueOfflineCapture(q, { jobId: 'j1', localBlobKey: 'blob_1', byteSize: 42000 }, t0);
  assert.equal(first.enqueued, true);
  const dup = enqueueOfflineCapture(q, { jobId: 'j1', localBlobKey: 'blob_1', byteSize: 42000 }, t0 + 100);
  assert.equal(dup.duplicate, true);

  assert.equal(getReadyOfflineItems(q, t0).length, 1);
  markOfflineAttemptFailed(q, first.record.queueId, 'network_offline', t0 + 500);
  assert.equal(getReadyOfflineItems(q, t0 + 1000).length, 0);
  assert.equal(getReadyOfflineItems(q, t0 + 6000).length, 1);

  markOfflineUploaded(q, first.record.queueId, 'remote_p_99', t0 + 7000);
  const sum = summarizeOfflineQueue(q);
  assert.equal(sum.uploaded, 1);
  assert.equal(sum.pending, 0);
});
