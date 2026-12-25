import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeViewportBox, prepareViewportScales, resolveViewportScale, validateViewportReference,
  VIEWPORT_EDGE_EPS, VIEWPORT_LIMITS,
} from '../public/field-plan-viewports.js';
import { areaSqft, depthQuantities, pathLengthFt } from '../public/field-plan-math.js';
import { ptToPx, pxToPt } from '../public/field-plan-coords.js';

const crop_box = [110, 120, 410, 320];
const globalScale = { ft_per_pt: 0.125, viewport_id: 'old-global-pdf-selection' };
const a = { id: 'A', bbox_pt: [20, 20, 100, 100], ft_per_pt: 0.25 };
const b = { id: 'B', bbox_pt: [140, 20, 220, 100], ft_per_pt: 0.5 };
const page = (regions = [a, b], over = {}) => ({ crop_box, scale: globalScale, viewport_scales: { version: 1, regions }, ...over });
function ready(p = page()) {
  const state = prepareViewportScales(p);
  assert.equal(state.ok, true, JSON.stringify(state));
  return state.context;
}
const measure = (type, vertices_pt, attrs = {}) => ({ type, vertices_pt, attrs });
const line = (...pts) => measure('length', pts);
const rect = (x1, y1, x2, y2) => [[x1, y1], [x2, y1], [x2, y2], [x1, y2]];
const result = (scope, ft_per_pt = null, region_id = null) => ({ scope, ft_per_pt, region_id });
function refuses(context, markup, reason) {
  assert.deepEqual(resolveViewportScale(context, markup), { ...result('unsupported'), reason });
}

test('absolute /VP bounds become relative to effective crop once; preserve transform at four rotations', () => {
  const candidate = normalizeViewportBox([210, 220, 130, 140], crop_box);
  assert.deepEqual(candidate, { ok: true, bbox_pt: [20, 20, 100, 100] });
  assert.deepEqual(normalizeViewportBox([-145,-90,-120,-40], [-150,-100,50,100]), { ok: true, bbox_pt: [5,10,30,60] });
  assert.deepEqual(normalizeViewportBox([109, 140, 210, 220], crop_box), { ok: false, reason: 'outside-crop' });
  assert.deepEqual(normalizeViewportBox([130, 140, 130, 220], crop_box), { ok: false, reason: 'invalid-box' });
  assert.deepEqual(normalizeViewportBox([130, 140, NaN, 220], crop_box), { ok: false, reason: 'invalid-box' });
  assert.deepEqual(normalizeViewportBox(Array(4), crop_box), { ok: false, reason: 'invalid-box' });
  const corner = candidate.bbox_pt.slice(0, 2);
  for (const [rotation, screen] of [[0,[40,360]], [90,[40,40]], [180,[560,40]], [270,[360,560]]]) {
    const p = { crop_box, rotation, raster_px_per_pt: 2 };
    assert.deepEqual(ptToPx(corner, p), screen);
    assert.deepEqual(pxToPt(screen, p), corner);
  }
});

test('explicit opt-in only; legacy no-scale and global PDF scale semantics remain', () => {
  const ordinary = { crop_box, scale: { ...globalScale, ft_per_pt: '0.125' }, pdf_viewports: [{ ...a }] };
  const insideCandidate = line([30, 40], [70, 40]);
  assert.deepEqual(resolveViewportScale(ready(ordinary), insideCandidate), result('default', 0.125));
  assert.deepEqual(resolveViewportScale(ready({ ...ordinary, scale: null }), insideCandidate), result('unscaled'));
  assert.deepEqual(resolveViewportScale(ready(page([])), insideCandidate), result('default', 0.125));
  assert.deepEqual(prepareViewportScales(page([a], { scale: null })), { ok: false, reason: 'missing-or-invalid-default' });
});

test('validated config rejects overlap, containment, edge touch, duplicate ID and bad finite or crop values', () => {
  for (const v of [
    [40, 40, 80, 80], [100, 21, 120, 60], [100 + VIEWPORT_EDGE_EPS / 2, 30, 130, 70], [90, 30, 120, 70],
  ]) assert.deepEqual(prepareViewportScales(page([a, { ...b, bbox_pt: v }])), { ok: false, reason: 'overlapping-regions' });
  for (const v of [
    [a, { ...b, id: 'A' }], [a, { ...b, ft_per_pt: Infinity }], [a, { ...b, ft_per_pt: 0 }],
    [a, { ...b, ft_per_pt: VIEWPORT_LIMITS.factor + 1 }], [a, { ...b, ft_per_pt: '0.5' }],
    [a, { ...b, bbox_pt: [140, 20, 310, 100] }], [a, { ...b, bbox_pt: [180, 40, 160, 100] }],
  ]) assert.deepEqual(prepareViewportScales(page(v)), { ok: false, reason: 'invalid-region' });
  const records = Array(VIEWPORT_LIMITS.regions + 1).fill(a);
  assert.deepEqual(prepareViewportScales(page(records)), { ok: false, reason: 'region-limit' });
  assert.deepEqual(prepareViewportScales(page([a], { crop_box: [0, 0, 0, 100] })), { ok: false, reason: 'invalid-crop' });
  assert.deepEqual(prepareViewportScales(page([a], { viewport_scales: { version: 2, regions: [] } })), { ok: false, reason: 'invalid-config' });
  assert.deepEqual(ready(page([a, { ...b, bbox_pt: [100 + 2 * VIEWPORT_EDGE_EPS, 20, 140, 100] }])).regions.length, 2);
});

test('positions use strict boundary tolerance, not midpoint, raster crop or mutable configuration', () => {
  const original = { ...a, bbox_pt: [...a.bbox_pt] };
  const context = ready(page([original, b]));
  original.bbox_pt[0] = 40;
  assert.deepEqual(resolveViewportScale(context, line([30,40], [70,40])), result('viewport', 0.25, 'A'));
  assert.deepEqual(resolveViewportScale(context, line([150,40], [190,40])), result('viewport', 0.5, 'B'));
  assert.deepEqual(resolveViewportScale(context, line([240,40], [280,40])), result('default', 0.125));
  refuses(context, line([20 + VIEWPORT_EDGE_EPS / 2,40], [70,40]), 'crosses-viewport');
  assert.deepEqual(resolveViewportScale(context, line([20 + 2 * VIEWPORT_EDGE_EPS,40], [70,40])), result('viewport', 0.25, 'A'));
  refuses(context, line([5,20], [120,20]), 'crosses-viewport'); // tangent
  assert.equal(resolveViewportScale(context, line([5,20 - 2 * VIEWPORT_EDGE_EPS], [120,20 - 2 * VIEWPORT_EDGE_EPS])).scope, 'default');
  refuses(context, line([5,50], [120,50]), 'crosses-viewport'); // both endpoints outside
  refuses(context, line([30,40], [190,40]), 'crosses-viewport'); // different scales
  // Bounding boxes overlap, but the two actual segments go around, never through.
  assert.deepEqual(resolveViewportScale(context, line([5,60], [5,110], [120,110])), result('default', 0.125));
  refuses(context, measure('length', [[5,60],[5,110],[120,110]], { path_kind: 'perimeter' }), 'crosses-viewport'); // closing segment counts
});

test('polygon outside vertices can enclose region, valid cutouts use one factor, ambiguous rings fail safely', () => {
  const c = ready();
  refuses(c, measure('area', rect(10,10,110,110)), 'crosses-viewport'); // no edge intersection
  refuses(c, measure('area', rect(10,10,125,125), { cutouts: [rect(15,15,105,105)] }), 'crosses-viewport'); // conservative hole case
  assert.deepEqual(resolveViewportScale(c, measure('area', rect(30, 30, 70, 50), { cutouts: [rect(40,35,50,45)] })), result('viewport', 0.25, 'A'));
  refuses(c, measure('area', rect(30,30,70,50), { cutouts: [rect(40,35,80,45)] }), 'invalid-markup');
  refuses(c, measure('area', [[30,30],[70,50],[70,30],[30,50]]), 'invalid-markup');
  refuses(c, measure('area', rect(-1,10,40,50)), 'outside-crop');
});

test('curved control points do not prove footprint; only wholly contained or disjoint envelopes are supported', () => {
  const context = ready();
  assert.deepEqual(resolveViewportScale(context, measure('length', [[50,55],[50,65]], { path_kind: 'radius' })), result('viewport', 0.25, 'A'));
  refuses(context, measure('length', [[95,55],[95,65]], { path_kind: 'radius' }), 'curve-boundary-unproven');
  refuses(context, measure('length', [[95,55],[95,65],[85,55]], { path_kind: 'sector' }), 'curve-boundary-unproven');
  refuses(context, measure('length', [[23,60],[23,70]], { path_kind: 'diameter' }), 'curve-boundary-unproven');
  assert.deepEqual(resolveViewportScale(context, measure('length', [[260,55],[260,65]], { path_kind: 'radius' })), result('default', 0.125));
  assert.deepEqual(resolveViewportScale(context, measure('length', [[30,40],[70,40],[90,40]], { path_kind: 'angle' })), result('not_dimensional'));
  assert.deepEqual(resolveViewportScale(context, measure('count', [[30,40],[190,40]])), result('not_dimensional'));
  assert.deepEqual(resolveViewportScale(context, measure('area', rect(10,10,110,110), { space_name: 'Lab' })), result('not_dimensional'));
});

test('known reference points must stay inside intended region or entirely on the default', () => {
  const c = ready();
  assert.deepEqual(validateViewportReference(c, [30,40], [70,40], 'A'), { ok: true });
  assert.deepEqual(validateViewportReference(c, [240,40], [280,40]), { ok: true });
  assert.deepEqual(validateViewportReference(c, [30,40], [70,40]), { ok: false, reason: 'reference-outside-target' });
  assert.deepEqual(validateViewportReference(c, [5,50], [120,50]), { ok: false, reason: 'crosses-viewport' });
  assert.deepEqual(validateViewportReference(c, [20,40], [70,40], 'A'), { ok: false, reason: 'crosses-viewport' });
  assert.deepEqual(validateViewportReference(c, [30,40], [70,40], 'B'), { ok: false, reason: 'reference-outside-target' });
  assert.deepEqual(validateViewportReference(c, [30,40], [70,40], 'missing'), { ok: false, reason: 'unknown-region' });
  assert.deepEqual(validateViewportReference(c, [30,40], [30,40], 'A'), { ok: false, reason: 'invalid-reference' });
  assert.deepEqual(validateViewportReference(c, [NaN,40], [30,40], 'A'), { ok: false, reason: 'invalid-reference' });
  assert.deepEqual(validateViewportReference(c, [240,40], [301,40]), { ok: false, reason: 'outside-crop' });
});

test('resolved factors feed existing area/depth/length math; typed rise/drop and depth do not get scaled', () => {
  const c = ready();
  const rulers = [
    line([30,40],[70,40]), line([150,40],[190,40]), line([240,40],[280,40]),
  ];
  const lengths = rulers.map(m => pathLengthFt(m.vertices_pt, resolveViewportScale(c, m).ft_per_pt));
  assert.deepEqual(lengths, [10,20,5]);
  assert.equal(depthQuantities('length', lengths[0], null, { value: 3, unit: 'ft' }).wall_area_sqft, 30);
  const areas = [0,120].map(dx => {
    const vertices = rect(30 + dx, 30, 70 + dx, 50), cutouts = [rect(40 + dx,35,50 + dx,45)];
    const m = measure('area', vertices, { cutouts });
    return areaSqft(vertices, resolveViewportScale(c, m).ft_per_pt, cutouts);
  });
  assert.deepEqual(areas, [43.75,175]);
  assert.deepEqual(areas.map(v => depthQuantities('area', null, v, { value: 2, unit: 'ft' }).volume_cuft), [87.5,350]);
  const poly = { path_kind: 'polylength', rise_drop_ft: 3 };
  assert.deepEqual(rulers.map(m => pathLengthFt(m.vertices_pt, resolveViewportScale(c, m).ft_per_pt, poly)), [13,23,8]);
});

test('finite points, vertex limits and expensive pair checks fail before yielding a scale', () => {
  const c = ready();
  refuses(c, line([10,20],[Infinity,47]), 'invalid-markup');
  refuses(c, line([10,20],[1e16,47]), 'invalid-markup');
  refuses(c, line([10,20],Array(2)), 'invalid-markup');
  refuses(c, measure('area', rect(30,30,70,50), { cutouts: Array(VIEWPORT_LIMITS.holes + 1).fill([]) }), 'work-limit');
  refuses(c, measure('length', Array(VIEWPORT_LIMITS.vertices + 1).fill([30,40])), 'work-limit');
  const ring = Array.from({ length: 750 }, (_, i) => {
    const t = i / 750 * 2 * Math.PI;
    return [60 + 20 * Math.cos(t), 60 + 20 * Math.sin(t)];
  });
  refuses(c, measure('area', ring), 'work-limit');
  refuses({ ...c }, line([30,40],[70,40]), 'invalid-config');
});
