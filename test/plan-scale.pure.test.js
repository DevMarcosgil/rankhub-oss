// test/plan-scale.pure.test.js - scale parsing, calibration, length/area and per-subject totals for plan takeoff (pure, no DOM).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calibratePoints, parseRatio, lengthFt, areaSqft, totalsBySubject, ratioText } from '../src/field/plan-scale.js';

const close = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) < tol, `${a} is not within ${tol} of ${b}`);

test('parseRatio "1 in = 20 ft" -> 20/72 ft per pt', () => {
  const r = parseRatio('1 in = 20 ft');
  assert.equal(r.ft_per_pt, 20 / 72);
  assert.equal(r.normalized_text, '1 in = 20 ft');
});
test('parseRatio "1/8 in = 1 ft" -> 8/72', () => {
  assert.equal(parseRatio('1/8 in = 1 ft').ft_per_pt, 8 / 72);
});
test('parseRatio 1/4" = 1\' -> 4/72', () => {
  assert.equal(parseRatio('1/4" = 1\'').ft_per_pt, 4 / 72);
});
test('parseRatio "1:100" -> (100/12)/72', () => {
  assert.equal(parseRatio('1:100').ft_per_pt, (100 / 12) / 72);
});
test('parseRatio "1 cm = 1 m" is the same 1:100 scale (stated m constant 3.28084)', () => {
  const r = parseRatio('1 cm = 1 m');
  // cm and m derive from the same 3.28084, so the constant cancels and this is exactly the 1:100 scale
  close(r.ft_per_pt, (100 / 12) / 72);
  // the brief printed (100/30.48)/72, which drops the cm->in step (x2.54); the physically true value is below
  close(r.ft_per_pt, (100 / 30.48) * 2.54 / 72, 1e-8);
});
test('parseRatio is case-insensitive and tolerates extra spaces and ":" between sides', () => {
  assert.equal(parseRatio('  1   IN  :  20   FT ').ft_per_pt, 20 / 72);
  assert.equal(parseRatio('1 In=20 Ft').ft_per_pt, 20 / 72);
});
test('parseRatio table: title-block feet-inches sides and the plain forms', () => {
  const table = [
    ['1/8" = 1\'-0"', 8 / 72],
    ['1" = 20\'-0"', 20 / 72],
    ['3/32" = 1\'-0"', (32 / 3) / 72],
    ['1/4" = 1\' 0"', 4 / 72],
    ['1/8" = 1\'', 8 / 72],
    ['1" = 10\'-6"', 10.5 / 72],
    ['1 in = 20 ft', 20 / 72],
    ['1:100', (100 / 12) / 72],
  ];
  for (const [text, want] of table) close(parseRatio(text).ft_per_pt, want, 1e-12);
  assert.throws(() => parseRatio('1" = 1\'-x"'), /scale/i);
});
test('parseRatio "banana" throws a scale sentence', () => {
  assert.throws(() => parseRatio('banana'), /scale/i);
  assert.throws(() => parseRatio(''), /scale/i);
  assert.throws(() => parseRatio('1 in = 0 ft'), /scale/i);
});

test('calibratePoints 72 pt = 20 ft -> 20/72', () => {
  const c = calibratePoints([0, 0], [72, 0], 20, 'ft');
  assert.equal(c.ft_per_pt, 20 / 72);
  assert.equal(c.ref_ft, 20);
});
test('calibratePoints points under 2 pt apart throw "apart"', () => {
  assert.throws(() => calibratePoints([0, 0], [1, 0], 20, 'ft'), /apart/);
});
test('calibratePoints 240 in equals 20 ft', () => {
  const c = calibratePoints([0, 0], [72, 0], 240, 'in');
  assert.equal(c.ft_per_pt, 20 / 72);
  assert.equal(c.ref_ft, 20);
});
test('calibratePoints rejects a non-positive length or unknown unit', () => {
  assert.throws(() => calibratePoints([0, 0], [72, 0], 0, 'ft'), /length/i);
  assert.throws(() => calibratePoints([0, 0], [72, 0], 5, 'yd'), /unit/i);
});
test('calibratePoints m, cm and mm convert through 3.28084 ft per m', () => {
  close(calibratePoints([0, 0], [72, 0], 1, 'm').ref_ft, 3.28084);
  close(calibratePoints([0, 0], [72, 0], 100, 'cm').ref_ft, 3.28084);
  close(calibratePoints([0, 0], [72, 0], 1000, 'mm').ref_ft, 3.28084);
});

test('lengthFt of an L path 72 + 72 pt at 20/72 -> 40', () => {
  close(lengthFt([[0, 0], [72, 0], [72, 72]], 20 / 72), 40);
});
test('lengthFt of fewer than two vertices is 0', () => {
  assert.equal(lengthFt([[5, 5]], 1), 0);
  assert.equal(lengthFt([], 1), 0);
});
test('areaSqft of a 72 pt square at 20/72 -> 400', () => {
  close(areaSqft([[0, 0], [72, 0], [72, 72], [0, 72]], 20 / 72), 400);
});
test('areaSqft of an unclosed ring equals the closed ring', () => {
  const open = [[0, 0], [72, 0], [72, 72], [0, 72]];
  const closed = [...open, [0, 0]];
  close(areaSqft(open, 20 / 72), areaSqft(closed, 20 / 72));
});
test('areaSqft is absolute (clockwise and counter-clockwise agree)', () => {
  const ccw = [[0, 0], [72, 0], [72, 72], [0, 72]];
  close(areaSqft([...ccw].reverse(), 20 / 72), 400);
});

test('totalsBySubject sums per subject, sorted, with document totals 15 / 400 / 3', () => {
  const t = totalsBySubject([
    { type: 'length', subject: 'Fascia', value_ft: 10, value_sqft: null, count_n: null },
    { type: 'length', subject: 'Fascia', value_ft: 5, value_sqft: null, count_n: null },
    { type: 'area', subject: 'Flat roof', value_ft: null, value_sqft: 400, count_n: null },
    { type: 'count', subject: 'Drains', value_ft: null, value_sqft: null, count_n: 3 },
  ]);
  assert.deepEqual(t.by_subject.map((s) => s.subject), ['Drains', 'Fascia', 'Flat roof']);
  assert.deepEqual(t.by_subject, [
    { subject: 'Drains', length_ft: 0, area_sqft: 0, count: 3 },
    { subject: 'Fascia', length_ft: 15, area_sqft: 0, count: 0 },
    { subject: 'Flat roof', length_ft: 0, area_sqft: 400, count: 0 },
  ]);
  assert.equal(t.length_ft, 15);
  assert.equal(t.area_sqft, 400);
  assert.equal(t.count, 3);
});
test('totalsBySubject of nothing is all zeros', () => {
  assert.deepEqual(totalsBySubject([]), { by_subject: [], length_ft: 0, area_sqft: 0, count: 0 });
});

test('ratioText clean ft-per-inch (20) -> "1 in = 20 ft"', () => {
  assert.equal(ratioText(20 / 72), '1 in = 20 ft');
});
test('ratioText small clean ft-per-inch (8) -> "1/8 in = 1 ft"', () => {
  assert.equal(ratioText(8 / 72), '1/8 in = 1 ft');
});
test('ratioText unclean (12.5) -> "1 in = 12.5 ft", at most 2 decimals', () => {
  assert.equal(ratioText(12.5 / 72), '1 in = 12.5 ft');
  assert.equal(ratioText(12.3456 / 72), '1 in = 12.35 ft');
});
test('ratioText round-trips through parseRatio', () => {
  for (const s of ['1 in = 20 ft', '1/8 in = 1 ft', '1 in = 12.5 ft']) assert.equal(ratioText(parseRatio(s).ft_per_pt), s);
});

test('polygon takeoff subtracts disjoint interior holes and uses the net area centroid', async () => {
  const { areaSqft, areaCentroid, cutoutError } = await import('../public/field-plan-math.js');
  const box = (x,y,w,h) => [[x,y],[x+w,y],[x+w,y+h],[x,y+h]];
  const outer = box(0,0,10,10), hole = box(1,1,2,2);
  assert.equal(areaSqft(outer, 2, [hole]), 384);
  assert.deepEqual(areaCentroid(outer, [hole.slice().reverse()]), [5.125, 5.125]);
  assert.equal(cutoutError(outer, [hole]), '');
  for (const bad of [[hole, hole], [box(0,0,3,3)], [box(9,9,2,2)], [[[1,1],[8,8],[8,1],[1,8]]]]) {
    assert.ok(cutoutError(outer, bad));
  }
});
