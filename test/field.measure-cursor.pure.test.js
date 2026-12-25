// Draw lines keeps its crosshair: leaving a facet edge must not drop the map back to its grab hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { restCursor } from '../public/field-measure-tools.js';

test('restCursor: crosshair while drawing lines or with the crosshair button on, else the map default', () => {
  assert.equal(restCursor('lines', false), 'crosshair');
  assert.equal(restCursor('edges', true), 'crosshair');
  assert.equal(restCursor('edges', false), '');
  assert.equal(restCursor('select', false), '');
});

test('leaving a facet edge uses restCursor', () => {
  const src = fs.readFileSync(new URL('../public/field-measure.js', import.meta.url), 'utf8');
  const line = src.split(/\r?\n/).find(l => l.includes("map.on('mouseleave', 'measure-edges-hit'"));
  assert.match(line, /restCursor\(state\.tool/);
});
