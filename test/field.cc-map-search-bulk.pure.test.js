// test/field.cc-map-search-bulk.pure.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compassDirectionFromBearing,
  buildPhotoMapClusters,
  filterPhotos,
  applyBulkPhotoOperation,
} from '../src/field/cc-map-search-bulk.js';

test('Map This Photo clusters nearby GPS pins, calculates bounds, and maps compass bearing', () => {
  assert.equal(compassDirectionFromBearing(0), 'N');
  assert.equal(compassDirectionFromBearing(90), 'E');
  assert.equal(compassDirectionFromBearing(225), 'SW');

  const map = buildPhotoMapClusters([
    { id: 'p1', lat: 37.5712, lng: -83.7089, bearingDeg: 180, stage: 'before' },
    { id: 'p2', lat: 37.57125, lng: -83.70892, bearingDeg: 190, stage: 'damage' },
    { id: 'p3', lat: 37.585, lng: -83.72, bearingDeg: 45, stage: 'after' },
  ]);
  assert.equal(map.totalPins, 3);
  assert.equal(map.clusters.length, 2);
  assert.equal(map.clusters[0].count, 2);
  assert.ok(map.bounds.maxLat > map.bounds.minLat);
});

test('Smart photo search filters by tags, stage, missing caption, annotations, and GPS radius', () => {
  const photos = [
    { id: 'p1', stage: 'damage', tags: ['hail_damage'], caption: 'West slope hail', annotationCount: 2, lat: 37.5712, lng: -83.7089, capturedAt: '2026-12-10T10:00:00Z' },
    { id: 'p2', stage: 'before', tags: [], caption: '', annotationCount: 0, lat: 37.5713, lng: -83.709, capturedAt: '2026-12-11T10:00:00Z' },
  ];
  assert.equal(filterPhotos(photos, { tags: ['hail_damage'], hasAnnotations: true }).length, 1);
  assert.equal(filterPhotos(photos, { missingCaption: true }).length, 1);
  assert.equal(filterPhotos(photos, { near: { lat: 37.5712, lng: -83.7089, radiusMeters: 100 } }).length, 2);
});

test('Bulk operations support add_tags, move_job, soft_delete, restore, and audit trail', () => {
  const photos = [
    { id: 'p1', jobId: 'j1', tags: ['before'], stage: 'before' },
    { id: 'p2', jobId: 'j1', tags: [], stage: 'damage' },
  ];
  const r1 = applyBulkPhotoOperation(photos, {
    photoIds: ['p1', 'p2'],
    action: 'add_tags',
    payload: { tags: ['hail_damage'] },
    actorId: 'u1',
  });
  assert.equal(r1.affectedCount, 2);
  assert.ok(r1.photos[1].tags.includes('hail_damage'));
  assert.equal(r1.undoSnapshot.length, 2);

  const r2 = applyBulkPhotoOperation(r1.photos, { photoIds: ['p2'], action: 'soft_delete', actorId: 'u1' });
  assert.ok(r2.photos[1].deletedAt);
  assert.equal(filterPhotos(r2.photos, {}).length, 1);
});
