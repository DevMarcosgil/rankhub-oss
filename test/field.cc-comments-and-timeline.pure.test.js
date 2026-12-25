// test/field.cc-comments-and-timeline.pure.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPhotoComment,
  buildProjectTimeline,
  createGuestUploadLink,
  validateGuestUploadAttempt,
} from '../src/field/cc-comments-and-timeline.js';

test('Comment @mentions respect jobScope=assigned and redact access codes', () => {
  const team = [
    { id: 'u1', handle: 'marcos', jobScope: 'all' },
    { id: 'u2', handle: 'crew_assigned', jobScope: 'assigned', assignedJobIds: ['job_1'] },
    { id: 'u3', handle: 'crew_other', jobScope: 'assigned', assignedJobIds: ['job_99'] },
  ];
  const res = createPhotoComment({
    jobId: 'job_1',
    photoId: 'p1',
    authorId: 'u1',
    body: '@crew_assigned @crew_other @marcos check flashing — door code 8844',
    teamMembers: team,
  });

  assert.equal(res.comment.redacted, true);
  assert.ok(!res.comment.body.includes('8844'));
  const notifiedIds = res.notifications.map((n) => n.recipientUserId).sort();
  assert.deepEqual(notifiedIds, ['u1', 'u2']);
});

test('Project Timeline merges multi-type events chronologically into day buckets', () => {
  const tl = buildProjectTimeline({
    photos: [{ id: 'p1', stage: 'before', capturedAt: '2026-12-10T09:00:00Z' }],
    reports: [{ id: 'r1', template: 'inspection', totalPhotos: 8, createdAt: '2026-12-11T14:00:00Z' }],
    comments: [{ id: 'c1', body: 'Looks good', createdAt: '2026-12-11T15:00:00Z' }],
  });
  assert.equal(tl.totalEvents, 3);
  assert.equal(tl.days.length, 2);
  assert.equal(tl.days[0].date, '2026-12-11');
  assert.equal(tl.days[0].events[0].kind, 'comment');
});

test('Guest upload link validates hashed token and enforces upload quota', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const { oneTimeUploadToken, linkRecord } = createGuestUploadLink({
    jobId: 'job_1',
    maxPhotos: 5,
    ttlHours: 24,
    nowMs: now,
  });
  assert.equal(validateGuestUploadAttempt(oneTimeUploadToken, linkRecord, { batchCount: 3, nowMs: now + 1000 }).allowed, true);
  assert.equal(validateGuestUploadAttempt(oneTimeUploadToken, linkRecord, { batchCount: 6, nowMs: now + 1000 }).reason, 'quota_exceeded');
});
