// The measure map opens on the job's address even when the geocoder only knows the area around it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { measureCenter } from '../src/tools/field-roofr.js';

test('measureCenter: a pin wins; the area of the address beats the market; the market is the last resort', () => {
  const project = { location_name: 'Richmond, Kentucky' };
  assert.equal(measureCenter({ lat: 37.75, lng: -84.29, near: { lat: 1, lng: 2 } }, project).from, 'job');
  const area = measureCenter({ lat: null, lng: null, near: { lat: 37.71, lng: -84.31 } }, project);
  assert.deepEqual([area.from, area.lat, area.lng, area.zoom], ['address', 37.71, -84.31, 19]);
  assert.match(area.notice, /Set job location/);
  assert.equal(measureCenter({ lat: null, lng: null }, project).from, 'market');
});

test('the job measure page has an address box, prefilled from the job, and the map script drives it', () => {
  const view = fs.readFileSync(new URL('../views/tools/field-measure.ejs', import.meta.url), 'utf8');
  assert.match(view, /id="measure-find"/);
  assert.match(view, /name="address" value="<%= j\.address \|\| '' %>"/);
  assert.match(fs.readFileSync(new URL('../public/field-measure.js', import.meta.url), 'utf8'), /\$\('measure-find'\)/);
});
