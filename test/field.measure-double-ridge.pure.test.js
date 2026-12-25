// Two facets drawn side by side share one ridge. The rings are measure 46 as saved on 2026-11-02: one end of the shared side
// landed 0.57 ft from the first facet's corner, just past the old half-foot snap, so the ridge counted twice (176 ft, not 88).
import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveEdges } from '../public/field-geometry.js';
import { snapRingToFacets } from '../public/field-topology.js';

const FIRST = [[-84.06602090610406, 37.487815150792684], [-84.06594797390632, 37.48777452197713], [-84.06576952579937, 37.48796982596724], [-84.06584007032608, 37.48801151128639]];
const SECOND = [[-84.065767917, 37.487968911], [-84.065947129, 37.487773926], [-84.065874755, 37.487727239], [-84.065692097, 37.487927717]];
const facet = (id, ring) => ({ id, ring, pitch: 6 });
const ridges = facets => deriveEdges(facets).filter(e => e.type === 'ridge');

test('the saved rings show the bug: two ridges, each on one facet', () => {
  const r = ridges([facet('a', FIRST), facet('b', SECOND)]);
  assert.equal(r.length, 0, 'unshared sides default to eave, so neither is typed ridge');
  assert.equal(deriveEdges([facet('a', FIRST), facet('b', SECOND)]).length, 8);
});

test('a facet drawn next to another joins its corners, so the shared side is one ridge', () => {
  const joined = snapRingToFacets(SECOND, [FIRST]);
  const edges = deriveEdges([facet('a', FIRST), facet('b', joined)]);
  assert.equal(edges.length, 7);
  const r = ridges([facet('a', FIRST), facet('b', joined)]);
  assert.equal(r.length, 1);
  assert.deepEqual(r[0].facet_ids, ['a', 'b']);
  assert.ok(Math.abs(r[0].length_ft - 88) < 1, `one ridge of about 88 ft, got ${r[0].length_ft}`);
});

test('corners farther than the join distance stay where they were drawn', () => {
  const far = [[-84.0650, 37.4870], [-84.0649, 37.4870], [-84.0649, 37.4871]];
  assert.deepEqual(snapRingToFacets(far, [FIRST]), far);
});

test('a ring that would collapse onto one corner is left as drawn', () => {
  const c = FIRST[0];
  const tiny = [[c[0] + 0.000001, c[1]], [c[0], c[1] + 0.000001], [c[0] - 0.000001, c[1]]];
  assert.deepEqual(snapRingToFacets(tiny, [FIRST]), tiny);
});
