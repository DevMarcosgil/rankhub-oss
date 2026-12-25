// test/field.cc-annotations-studio.pure.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAnnotationDocument,
  addAnnotationLayer,
  updateAnnotationLayer,
  removeAnnotationLayer,
  applyPhotoTransforms,
  undoAnnotation,
  redoAnnotation,
  renderAnnotationSvgOverlay,
  summarizeAnnotations,
  redactSensitiveText,
} from '../src/field/cc-annotations-studio.js';

test('redacts door/gate/lockbox codes automatically from callouts and labels', () => {
  const r = redactSensitiveText('Gate code: 4829# — check flashing near chimney');
  assert.equal(r.redacted, true);
  assert.ok(!r.text.includes('4829'));
  assert.ok(r.text.includes('[REDACTED]'));
});

test('non-destructive annotation lifecycle: add, update, transform, undo, redo preserves original', () => {
  let doc = createAnnotationDocument('photo_101', { brandKey: 'crr', actorId: 'u1' });
  assert.equal(doc.originalPreserved, true);
  assert.equal(doc.version, 1);

  const a1 = addAnnotationLayer(doc, {
    kind: 'arrow',
    x1: 0.1,
    y1: 0.2,
    x2: 0.5,
    y2: 0.6,
  });
  doc = a1.doc;
  assert.equal(doc.version, 2);
  assert.equal(doc.layers.length, 1);

  const a2 = addAnnotationLayer(doc, {
    kind: 'measurement_line',
    x1: 0.2,
    y1: 0.8,
    x2: 0.7,
    y2: 0.8,
    measurementValue: 14.5,
    unit: 'ft',
  });
  doc = a2.doc;
  assert.equal(a2.layer.text, '14.5 ft');

  const a3 = addAnnotationLayer(doc, {
    kind: 'blur_redact',
    x: 0.7,
    y: 0.7,
    w: 0.2,
    h: 0.1,
    reason: 'license_plate',
  });
  doc = a3.doc;

  const upd = updateAnnotationLayer(doc, a1.layer.id, { color: '#22C55E', strokeWidth: 5 });
  doc = upd.doc;
  assert.equal(upd.layer.color, '#22C55E');

  doc = applyPhotoTransforms(doc, { rotateDeg: 90, brightness: 0.15, crop: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 } });
  assert.equal(doc.transforms.rotateDeg, 90);
  assert.equal(doc.transforms.crop.w, 0.8);

  const u = undoAnnotation(doc);
  assert.equal(u.undone, true);
  assert.equal(u.doc.transforms.rotateDeg, 0);

  const rd = redoAnnotation(u.doc);
  assert.equal(rd.redone, true);
  assert.equal(rd.doc.transforms.rotateDeg, 90);

  const sum = summarizeAnnotations(rd.doc);
  assert.equal(sum.totalLayers, 3);
  assert.equal(sum.hasRedactions, true);
  assert.equal(sum.hasMeasurements, true);
  assert.equal(sum.hasTransforms, true);
  assert.equal(sum.originalPreserved, true);

  const svg = renderAnnotationSvgOverlay(rd.doc, { width: 800, height: 600 });
  assert.ok(svg.startsWith('<svg '));
  assert.ok(svg.includes('14.5 ft'));
  assert.ok(!svg.includes('<script'));
  assert.ok(!svg.includes('onclick='));

  doc = removeAnnotationLayer(rd.doc, a1.layer.id);
  assert.equal(doc.layers.length, 2);
});

test('locked annotation layers cannot be modified or deleted without forceUnlock', () => {
  let doc = createAnnotationDocument('photo_102');
  const { doc: d1, layer } = addAnnotationLayer(doc, {
    kind: 'callout',
    x: 0.4,
    y: 0.4,
    text: 'Lockbox code: 9912 — damaged ridge cap',
    locked: true,
  });
  assert.equal(layer.redacted, true);
  assert.ok(!layer.text.includes('9912'));
  assert.throws(() => removeAnnotationLayer(d1, layer.id), /locked/);
  const d2 = removeAnnotationLayer(d1, layer.id, { forceUnlock: true });
  assert.equal(d2.layers.length, 0);
});
