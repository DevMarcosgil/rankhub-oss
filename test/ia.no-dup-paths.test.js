// test/ia.no-dup-paths.test.js — pure module test, no database. Every nav entry has its own path: two T() entries
// with the same slug in one toolkit render the same link twice and the second one is never reachable by name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allTools } from '../src/ia.js';

test('allTools() has no duplicate paths', () => {
  const seen = new Map();
  const dups = [];
  for (const t of allTools()) {
    if (seen.has(t.path)) dups.push(`${t.path} ("${seen.get(t.path)}" and "${t.title || t.name || t.slug}")`);
    else seen.set(t.path, t.title || t.name || t.slug);
  }
  assert.deepEqual(dups, []);
  assert.ok(seen.has('/field/map'), '/field/map is listed');
});
