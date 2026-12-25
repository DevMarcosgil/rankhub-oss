import test from 'node:test';
import assert from 'node:assert/strict';
import { toQuery } from '../src/api/tools.js';

// field_measure_save (#312) sends facets as a list of objects; the page handler parses a JSON string (parseList) or a list.
// Before this fix toQuery turned each facet into the string "[object Object]" and the save failed with "Facet 1 is not an object".
test('toQuery: a list of objects reaches the page as one JSON string, a list of scalars stays a list of strings', () => {
  const q = toQuery({ project: 2, params: { measure: 39, facets: [{ id: 'r1', ring: [[-84.1, 37.2], [-84.2, 37.3], [-84.1, 37.3]], pitch: 4 }], edges: [{ id: 'a|b', type: 'hip' }], tags: ['x', 1] } }, true);
  assert.equal(q.project, '2');
  assert.equal(q.measure, '39');
  assert.equal(typeof q.facets, 'string');
  assert.deepEqual(JSON.parse(q.facets), [{ id: 'r1', ring: [[-84.1, 37.2], [-84.2, 37.3], [-84.1, 37.3]], pitch: 4 }]);
  assert.deepEqual(JSON.parse(q.edges), [{ id: 'a|b', type: 'hip' }]);
  assert.deepEqual(q.tags, ['x', '1']);
  assert.equal(q.run, '1');
});

test('toQuery: competitors still join with commas and an empty list is dropped', () => {
  const q = toQuery({ competitors: ['a.com', 'b.com'], empty: [] }, false);
  assert.equal(q.competitors, 'a.com,b.com');
  assert.deepEqual(q.empty, []);
});
