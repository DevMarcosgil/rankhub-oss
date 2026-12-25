import test from 'node:test';
import assert from 'node:assert/strict';
import { listSystemCaptureTemplates, normalizeCaptureTemplate, evaluateTemplateProgress } from '../src/cam/capture-templates.js';
import { suggestAutoTags, applyBulkTags, filterPhotos } from '../src/cam/smart-tags.js';
import { createWalkthroughRecord } from '../src/cam/walkthroughs.js';

test('capture-templates: system packs and required-shot enforcement gate', () => {
  const all = listSystemCaptureTemplates();
  const turnover = all.find((t) => t.template_key === 'property_turnover');
  const partial = evaluateTemplateProgress(turnover, [{ id: 1, shot_key: 'exterior_entry' }]);
  assert.equal(partial.can_complete_job, false);
  const custom = normalizeCaptureTemplate({ name: 'Metal Standing Seam Pack', trade: 'roofing', shots: [{ label: 'Panel Clip Check', required: true }] });
  assert.equal(custom.template_key, 'metal_standing_seam_pack');
});

test('smart-tags: auto-tagging, bulk tag ops, and multi-facet filtering', () => {
  const tags = suggestAutoTags({ filename: 'IMG_before_chimney_flashing_leak.jpg', caption: 'Active leak near cracked pipe boot' });
  assert.ok(tags.includes('Before'));
  assert.ok(tags.includes('Flashing'));
  assert.ok(tags.includes('Active Leak'));
  const photos = [{ id: 1, job_id: 22, tags: ['Before', 'Ridge'], annotation_count: 2 }];
  const updated = applyBulkTags(photos, { add: ['Roofing'], remove: ['Before'] });
  assert.ok(updated[0].tags.includes('Roofing'));
  assert.equal(filterPhotos(photos, { job_id: 22, tags: ['Ridge'], has_annotations: true }).length, 1);
});

test('walkthroughs: voice transcript extracts draft punchlist with null cost_cents', () => {
  const rec = createWalkthroughRecord({
    job_id: 22,
    title: 'North Slope Walkthrough',
    segments: [
      { text: 'Active leak found around chimney flashing, needs re-flash immediately.', timestamp_sec: 5, photo_id: 101 },
      { text: 'Loose gutter spike on rear elevation, flag needs_bid for coordinator.', timestamp_sec: 20, photo_id: 103 },
    ],
  });
  assert.equal(rec.extracted_items.length, 2);
  assert.equal(rec.extracted_items[0].cost_cents, null);
  assert.equal(rec.extracted_items[1].needs_bid, true);
});
