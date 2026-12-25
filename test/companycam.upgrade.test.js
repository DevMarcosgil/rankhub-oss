import test from 'node:test';
import assert from 'node:assert/strict';
import { suggestBeforeAfterPairs, buildComparisonCardModel } from '../src/field/companycam-before-after.js';
import { getStarterChecklistTemplate, evaluateChecklistCompletion } from '../src/field/companycam-checklists.js';
import { buildEvidenceStampData, renderEvidenceStampSvg, sanitizePhotoMetadataForPublicShare } from '../src/field/companycam-evidence-stamp.js';
import { validateBulkPhotoAction, filterPhotoFeed } from '../src/field/companycam-bulk-and-search.js';
import { validateGuestPhotoUpload, sanitizeGuestComment, serializeSafeWidgetJson } from '../src/field/companycam-share-hardening.js';

test('CompanyCam Wave 1: auto-pairs Before/After photos by GPS proximity, tags, and chronology', () => {
  const photos = [
    { id: 1, workspace_id: 10, job_id: 22, stage: 'before', lat: 37.5712, lng: -83.7088, tags: ['drain', 'north'], taken_at: '2026-12-10T10:00:00Z' },
    { id: 2, workspace_id: 10, job_id: 22, stage: 'after', lat: 37.57125, lng: -83.70882, tags: ['drain'], taken_at: '2026-12-10T15:00:00Z' },
    { id: 3, workspace_id: 10, job_id: 22, stage: 'after', lat: 38.0000, lng: -84.0000, tags: ['drain'], taken_at: '2026-12-10T16:00:00Z' },
  ];
  const pairs = suggestBeforeAfterPairs(photos, { maxDistanceMeters: 35 });
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].before_photo_id, 1);
  assert.equal(pairs[0].after_photo_id, 2);

  const crossWs = buildComparisonCardModel({
    beforePhoto: { id: 1, workspace_id: 10 },
    afterPhoto: { id: 2, workspace_id: 99 },
  });
  assert.equal(crossWs.ok, false);
});

test('CompanyCam Wave 2: evaluates Commercial Roof Inspection photo checklist completion and closeout blockers', () => {
  const tpl = getStarterChecklistTemplate('commercial-roof-inspection');
  assert.ok(tpl);
  const partial = evaluateChecklistCompletion(tpl.items, {
    'front-elevation': [101],
    'roof-access': [102],
    'field-overview': [103, 104],
  });
  assert.equal(partial.readyForCloseout, false);
  assert.ok(partial.missingRequired.some((m) => m.key === 'field-overview' && m.missing_count === 2));

  const complete = evaluateChecklistCompletion(tpl.items, {
    'front-elevation': [101],
    'roof-access': [102],
    'field-overview': [103, 104, 105, 106],
    'drains-scuppers': [107, 108],
    'penetrations-curbs': [109, 110, 111],
    'perimeter-coping': [112, 113],
  });
  assert.equal(complete.readyForCloseout, true);
  assert.equal(complete.percentComplete, 100);
});

test('CompanyCam Wave 3: generates XML-safe evidence stamp SVG and strips GPS/address/customer PII for public share', () => {
  const internal = buildEvidenceStampData({
    photoId: 55, workspaceId: 10, jobCode: 'JOB-22', companyName: 'Central Roof & <Repair>',
    stage: 'before', takenAtIso: '2026-12-11T09:00:00Z', crewName: 'Alex', lat: 37.5712, lng: -83.7088, audience: 'internal',
  });
  const svg = renderEvidenceStampSvg(internal);
  assert.ok(svg.includes('&lt;Repair&gt;'));
  assert.ok(svg.includes('37.57120'));

  const pub = buildEvidenceStampData({
    photoId: 55, workspaceId: 10, jobCode: 'JOB-22', companyName: 'Central Roof',
    stage: 'before', takenAtIso: '2026-12-11T09:00:00Z', crewName: 'Alex', lat: 37.5712, lng: -83.7088, audience: 'public',
  });
  assert.equal(pub.lines.some((l) => l.includes('37.57120') || l.includes('Alex')), false);

  const pubMeta = sanitizePhotoMetadataForPublicShare({
    id: 55, stage: 'after', caption: 'Completed seam', customer_name: 'Jane Doe', address: '123 Main St', lat: 37.57, lng: -83.70,
  });
  assert.equal('customer_name' in pubMeta, false);
  assert.equal('address' in pubMeta, false);
  assert.equal('lat' in pubMeta, false);
});

test('CompanyCam Wave 4: validates bulk triage batches and runs multi-facet photo feed search', () => {
  assert.equal(validateBulkPhotoAction({ action: 'drop_table', photoIds: [1], workspaceId: 10, projectId: 22 }).ok, false);
  const okBulk = validateBulkPhotoAction({ action: 'tag', photoIds: [1, 2, 2], workspaceId: 10, projectId: 22, payload: { tags: ['Leak!', 'Flashing'] } });
  assert.equal(okBulk.ok, true);
  assert.deepEqual(okBulk.photoIds, [1, 2]);
  assert.deepEqual(okBulk.payload.tags, ['leak', 'flashing']);

  const feed = [
    { id: 1, stage: 'before', job_id: 22, job_code: 'J-22', caption: 'TPO seam tear', tags: ['leak'], lat: 37.5, lng: -83.7, has_annotated: true, taken_at: '2026-12-10T10:00:00Z' },
    { id: 2, stage: 'after', job_id: null, caption: 'Unfiled truck photo', tags: [], has_annotated: false, taken_at: '2026-12-11T10:00:00Z' },
  ];
  assert.equal(filterPhotoFeed(feed, { q: 'seam', stage: 'before', has_gps: true, annotated: true }).length, 1);
  assert.equal(filterPhotoFeed(feed, { unfiled: true }).length, 1);
});

test('CompanyCam Wave 5: blocks SVG/spoofed guest uploads, sanitizes guest comments, and escapes widget JSON', () => {
  const svgBuf = Buffer.from('<svg onload="alert(1)"></svg>');
  assert.equal(validateGuestPhotoUpload({ buffer: svgBuf, filename: 'x.jpg', linkAllowsUpload: true }).status, 415);

  const jpgBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  assert.equal(validateGuestPhotoUpload({ buffer: jpgBuf, filename: '../roof.jpg', linkAllowsUpload: true }).ok, true);
  assert.equal(validateGuestPhotoUpload({ buffer: jpgBuf, filename: 'roof.jpg', linkAllowsUpload: false }).status, 403);

  const cmt = sanitizeGuestComment({ authorName: 'Bob<script>', body: 'Looks great!', linkAllowsComments: true });
  assert.equal(cmt.ok, true);
  assert.equal(cmt.authorName.includes('<'), false);

  const safeJson = serializeSafeWidgetJson({ caption: '</script><script>alert(1)</script>' });
  assert.equal(safeJson.includes('</script>'), false);
  assert.ok(safeJson.includes('\\u003c/script\\u003e'));
});
