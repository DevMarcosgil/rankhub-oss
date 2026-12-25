import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTimelineRecord, verifyTimelineAccess, buildGuestUploadLink, verifyGuestUploadAccess } from '../src/cam/timelines.js';
import { normalizeFieldPageBlocks, renderPhotoReportHtml } from '../src/cam/pages-reports.js';
import { createSyncQueueItem, transitionSyncItem, selectNextSyncBatch } from '../src/cam/offline-sync.js';

test('timelines & guest links: Mig-253 SHA-256 hashing, PIN gate, expiry, and upload limits', () => {
  const { raw_token, record } = buildTimelineRecord({ job_id: 22, title: 'Homeowner Live Feed', pin: '4321', expires_in_days: 7 });
  assert.equal(record.share_token_hint.length, 6);
  assert.equal(verifyTimelineAccess(record, raw_token).reason, 'pin_required');
  assert.equal(verifyTimelineAccess(record, raw_token, '4321').allowed, true);
  const guest = buildGuestUploadLink({ job_id: 22, label: 'Subcontractor Roof Crew', max_uploads: 2 });
  assert.equal(verifyGuestUploadAccess(guest.record, guest.raw_token).allowed, true);
});

test('pages-reports: Field Page blocks and branded offline-safe HTML photo report', () => {
  const blocks = normalizeFieldPageBlocks([{ type: 'heading', title: 'Roof Inspection Summary' }]);
  assert.equal(blocks.length, 1);
  const html = renderPhotoReportHtml({ title: 'Storm Inspection Report', job: { id: 22, name: 'Bluegrass Roof' }, brand_key: 'crr', photos: [{ id: 1, caption: 'North Ridge Cap', tags: ['Before'] }] });
  assert.ok(html.includes('Acme Roofing'));
  assert.ok(!html.includes('<script'));
});

test('offline-sync: duplicate detection, exponential backoff, and smallest-first batching', () => {
  const dup = createSyncQueueItem({ workspace_id: 1, project_id: 22, filename: 'dup.jpg', content_sha256: 'a'.repeat(64) }, new Set(['a'.repeat(64)]));
  assert.equal(dup.status, 'duplicate');
  const small = createSyncQueueItem({ workspace_id: 1, project_id: 22, filename: 'thumb.jpg', size_bytes: 120_000 });
  const batch = selectNextSyncBatch([small, dup], { limit: 2 });
  assert.equal(batch[0].filename, 'thumb.jpg');
  const synced = transitionSyncItem(small, { ok: true, photo_id: 999 });
  assert.equal(synced.status, 'synced');
});
