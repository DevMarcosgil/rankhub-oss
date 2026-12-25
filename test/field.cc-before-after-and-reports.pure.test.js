// test/field.cc-before-after-and-reports.pure.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createBeforeAfterPair,
  promoteBeforeAfterToShowcaseDraft,
  createHashedShareToken,
  verifyHashedShareToken,
  revokeShareToken,
  buildStageGroupedPhotoReport,
} from '../src/field/cc-before-after-and-reports.js';

test('Before/After strips EXIF/PII and blocks frozen acmeroofing.example on showcase promotion', () => {
  const pair = createBeforeAfterPair({
    jobId: 'job_42',
    brandKey: 'crr',
    layout: 'split_slider',
    title: 'Standing Seam Replacement — Gate code 1234',
    beforePhoto: { id: 'p1', url: '/static/p1.jpg', gpsLatitude: 37.57, customerPhone: '859-555-0100', caption: 'Before' },
    afterPhoto: { id: 'p2', url: '/static/p2.jpg', gpsLongitude: -83.71, caption: 'After' },
  });

  assert.equal(pair.exifStripped, true);
  assert.equal(pair.beforePhoto.gpsLatitude, undefined);
  assert.equal(pair.beforePhoto.customerPhone, undefined);
  assert.ok(!pair.title.includes('1234'));
  assert.equal(pair.footerText, 'Acme Roofing · Insured · (555) 010-0100');
  assert.ok(!pair.footerText.includes('Licensed'));

  const blocked = promoteBeforeAfterToShowcaseDraft(pair, { targetDomain: 'https://acmeroofing.example/' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked, true);

  const allowed = promoteBeforeAfterToShowcaseDraft(pair, {
    targetDomain: 'centralkyroofing.com',
    city: 'Lexington, KY',
    serviceType: 'Standing Seam Metal',
  });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.draft.auto_publish, false);
  assert.equal(allowed.draft.status, 'draft_pending_review');
});

test('Mig-253 hashed share token verifies, expires, and revokes cleanly', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const { rawToken, record } = createHashedShareToken({ ttlHours: 24, nowMs: now });
  assert.notEqual(rawToken, record.tokenHash);
  assert.equal(verifyHashedShareToken(rawToken, record, now + 1000).valid, true);
  assert.equal(verifyHashedShareToken('wrong-token', record, now + 1000).reason, 'mismatch');
  assert.equal(verifyHashedShareToken(rawToken, record, now + 25 * 3600 * 1000).reason, 'expired');

  const revoked = revokeShareToken(record);
  assert.equal(verifyHashedShareToken(rawToken, revoked, now + 1000).reason, 'revoked');
});

test('Stage-grouped Photo Report sorts stages, strips cost/PII, and issues hashed share token', () => {
  const report = buildStageGroupedPhotoReport({
    jobId: 'job_88',
    jobTitle: 'Beattyville Roof Inspection',
    brandKey: 'facility',
    template: 'inspection',
    publicShare: true,
    photos: [
      { id: 'p3', stage: 'closeout', caption: 'Done', cost_cents: 99000, gpsLatitude: 37.57 },
      { id: 'p1', stage: 'before', caption: 'Arrival lockbox code: 7788', margin_pct: 42 },
      { id: 'p2', stage: 'damage', caption: 'Hail bruise on west slope' },
    ],
  });

  assert.equal(report.totalPhotos, 3);
  assert.deepEqual(
    report.sections.map((s) => s.stage),
    ['before', 'damage', 'closeout']
  );
  assert.equal(report.sections[2].photos[0].cost_cents, undefined);
  assert.equal(report.sections[2].photos[0].gpsLatitude, undefined);
  assert.ok(!report.sections[0].photos[0].caption.includes('7788'));
  assert.ok(report.oneTimeShareToken);
  assert.equal(verifyHashedShareToken(report.oneTimeShareToken, report.shareTokenRecord).valid, true);
});
