import test from 'node:test';
import assert from 'node:assert/strict';
import { createAiVisionAdapter } from '../src/cam/ai-vision.js';
import { normalize360Hotspot, normalizeVideoChapters, normalizeDualCamMetadata, renderEvidenceWatermarkSvg } from '../src/cam/media-modes.js';
import { clusterPhotosForMap } from '../src/cam/map-cluster.js';
import { buildProposalPhotoPayload, buildEstimateDraftItemsFromWalkthrough, buildNeedsBidHandoff } from '../src/cam/rankhub-bridge.js';

test('ai-vision: Ship Dark local heuristic produces draft-only scope items with null cost_cents', async () => {
  const ai = createAiVisionAdapter({ env: {} });
  const res = await ai.analyzePhoto({ id: 42, filename: 'hail_damage_chimney_flashing.jpg', caption: 'Active leak near chimney' });
  assert.equal(res.live_ai_used, false);
  assert.ok(res.detections.length >= 2);
  for (const item of res.draft_scope_items) assert.equal(item.cost_cents, null);
});

test('media-modes: 360 hotspots, video chapters, dual-cam PiP, and evidence watermark SVG', () => {
  assert.equal(normalize360Hotspot({ yaw: 240, pitch: -110, label: 'Ridge' }).yaw, 180);
  assert.equal(normalizeVideoChapters([{ time_sec: 45, title: 'B' }, { time_sec: 10, title: 'A' }])[0].title, 'A');
  assert.equal(normalizeDualCamMetadata({ pip_corner: 'bottom_left' }).pip_corner, 'bottom_left');
  assert.ok(renderEvidenceWatermarkSvg({ lat: 37.5712, lng: -83.7088, brand_key: 'crr' }).includes('GPS 37.57120'));
});

test('map-cluster: spatial grid clusters nearby pins and filters bounding boxes', () => {
  const photos = [{ id: 1, job_id: 21, lat: 37.5712, lng: -83.7088 }, { id: 2, job_id: 21, lat: 37.5713, lng: -83.7087 }, { id: 3, job_id: 22, lat: 38.0406, lng: -84.5037 }];
  assert.equal(clusterPhotosForMap(photos, { zoom: 10 }).cluster_count, 2);
});

test('rankhub-bridge: proposal gallery, estimate draft (null pricing), and facility needs_bid handoff', () => {
  assert.equal(buildProposalPhotoPayload({ job_id: 22, photos: [{ id: 1 }] }).target_spine, 'field_proposals');
  assert.equal(buildEstimateDraftItemsFromWalkthrough({ job_id: 22, walkthrough: { extracted_items: [{ title: 'Fix boot' }] } }).items[0].cost_cents, null);
  assert.equal(buildNeedsBidHandoff({ workspace_id: 1, project_id: 21, source_job_id: 10, finding: { title: 'Downspout' } }).status, 'needs_bid');
});
