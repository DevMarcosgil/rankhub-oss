import test from 'node:test';
import assert from 'node:assert/strict';
import { haversineMeters, exifDmsToDecimal, normalizeGps, matchJobsByGeofence } from '../src/cam/geo.js';
import { normalizeLayer, createAnnotationHistory, renderAnnotationsSvg } from '../src/cam/annotations.js';
import { resolveBrandPalette, normalizeBeforeAfterConfig, renderBeforeAfterSvg } from '../src/cam/before-after.js';

test('geo: Haversine distance and EXIF DMS conversion', () => {
  const dist = haversineMeters(37.5712, -83.7088, 37.5722, -83.7088);
  assert.ok(dist > 105 && dist < 118);
  const lat = exifDmsToDecimal([37, 34, 16.32], 'N');
  const lng = exifDmsToDecimal([83, 42, 31.68], 'W');
  assert.ok(Math.abs(lat - 37.5712) < 0.0002);
  assert.ok(Math.abs(lng - -83.7088) < 0.0002);
  const norm = normalizeGps({ GPSLatitude: [37, 34, 16.32], GPSLatitudeRef: 'N', GPSLongitude: [83, 42, 31.68], GPSLongitudeRef: 'W' });
  assert.ok(norm && norm.lat > 37 && norm.lng < -83);
});

test('geo: matchJobsByGeofence auto-matches single nearby job and flags ambiguity', () => {
  const jobs = [
    { id: 21, name: 'Beattyville Hall', address: '100 Facility Way, Sampletown, KY 40001', lat: 37.5712, lng: -83.7088, radius_m: 150 },
    { id: 22, name: 'Bluegrass Test Site', address: '100 Main St', lat: 38.0406, lng: -84.5037, radius_m: 150 },
  ];
  const res = matchJobsByGeofence({ lat: 37.5714, lng: -83.7087, accuracy_m: 12 }, jobs);
  assert.equal(res.matched, true);
  assert.equal(res.auto_job.job_id, 21);
  const closeJobs = [
    { id: 101, name: 'Unit A', lat: 37.5712, lng: -83.7088, radius_m: 150 },
    { id: 102, name: 'Unit B', lat: 37.5713, lng: -83.7088, radius_m: 150 },
  ];
  const amb = matchJobsByGeofence({ lat: 37.57125, lng: -83.7088 }, closeJobs);
  assert.equal(amb.ambiguous, true);
});

test('annotations: normalize, undo/redo history, and SVG burn-in rendering', () => {
  const arrow = normalizeLayer({ type: 'arrow', x1: -0.5, y1: 0.2, x2: 1.5, y2: 0.8, color: '#ef4444' });
  assert.equal(arrow.x1, 0);
  assert.equal(arrow.x2, 1);
  const hist = createAnnotationHistory([]);
  hist.push([arrow]);
  hist.push([arrow, { type: 'callout', x: 0.4, y: 0.4, anchorX: 0.2, anchorY: 0.2, text: 'Hail bruise on ridge cap' }, { type: 'ruler', x1: 0.1, y1: 0.9, x2: 0.5, y2: 0.9, label: '14 ft' }, { type: 'blur', x: 0.7, y: 0.7, w: 0.2, h: 0.1 }]);
  assert.equal(hist.current().length, 4);
  hist.undo();
  assert.equal(hist.current().length, 1);
  hist.redo();
  const svg = renderAnnotationsSvg(hist.current(), 1200, 900);
  assert.ok(svg.includes('Hail bruise on ridge cap'));
});

test('before-after: brand palettes, config normalization, and SVG composite', () => {
  const crr = resolveBrandPalette('crr');
  assert.equal(crr.badge, 'Insured · (555) 010-0100');
  const cfg = normalizeBeforeAfterConfig({ title: 'North Slope Replacement', before_photo_id: 10, after_photo_id: 11, layout_mode: 'split_slider', split_pct: 55, brand_key: 'crr' });
  const svg = renderBeforeAfterSvg(cfg, { beforeUrl: '/static/b.jpg', afterUrl: '/static/a.jpg' });
  assert.ok(svg.includes('North Slope Replacement'));
});
