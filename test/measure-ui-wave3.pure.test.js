// test/measure-ui-wave3.pure.test.js — Roofr side-by-side wave 3 (2026-10-31, gap row G6 of the private LOG): Roofr's Facets
// panel lists every pitch in use with the number of facets on it, their area, and one "apply to all" control per pitch.
// No database, no browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pitchSummary, applyPitchToAll } from '../public/field-geometry.js';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const facets = [
  { id: 'a', pitch: 4, area_sqft: 668.6 },
  { id: 'b', pitch: 4, area_sqft: 231.6 },
  { id: 'c', pitch: 6, area_sqft: 300, pitch_locked: true },
  { id: 'd', pitch: 4, area_sqft: 665.5 },
];

test('G6 pitch list: one row per pitch in use, steepest last, with facet count and area', () => {
  assert.deepEqual(pitchSummary(facets), [
    { pitch: 4, count: 3, area_sqft: 1565.7 },
    { pitch: 6, count: 1, area_sqft: 300 },
  ]);
  assert.deepEqual(pitchSummary([]), []);
  assert.deepEqual(pitchSummary([{ pitch: 9, area_sqft: null }]), [{ pitch: 9, count: 1, area_sqft: 0 }]);
});

test('G6 pitch list: applying a row to all leaves one row (locked facets keep theirs)', () => {
  const after = applyPitchToAll(facets, 4);
  assert.deepEqual(pitchSummary(after).map((r) => [r.pitch, r.count]), [[4, 3], [6, 1]], 'the locked 6/12 facet stays');
  const unlocked = facets.map((f) => ({ ...f, pitch_locked: false }));
  assert.deepEqual(pitchSummary(applyPitchToAll(unlocked, 4)).map((r) => [r.pitch, r.count]), [[4, 4]]);
});

test('G6 pitch list: the page renders the list and wires a per-pitch apply-to-all button', () => {
  const view = read('../views/tools/field-measure.ejs');
  assert.ok(view.includes('id="measure-pitches"'), 'pitch list container');
  const page = read('../public/field-measure.js');
  assert.match(page, /pitchSummary\(/, 'the editor builds the list from pitchSummary');
  assert.match(page, /data-pitch-all/, 'each row carries a data-pitch-all button');
  assert.match(page, /dataset\.pitchAll/, 'the click handler applies that pitch to every unlocked facet');
});
