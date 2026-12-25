// test/field.measure.eagleview.pure.test.js — EagleView EAGLEVIEW_EXPORT. Pure, no database.
// Fixture: the file posted on sketchucation topic 142890 (2013-09-11). The forum auto-linker
// glued the schema-location attribute; the reader ignores that attribute. Nothing else was edited.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const { parseGaf, buildGafMeasure } = await import('../src/field/measure-import.js');

const xml = fs.readFileSync(new URL('./fixtures/eagleview-kennan-2013.xml', import.meta.url));

test('the public EagleView export is read as EagleView, with the file\'s own sizes', () => {
  const parsed = parseGaf(xml);
  assert.equal(parsed.vendor, 'eagleview');
  assert.equal(parsed.counts.points, 28);
  assert.equal(parsed.counts.lines, 32);
  assert.equal(parsed.counts.faces, 9);
  assert.equal(parsed.location.lat, 36.9821);
  assert.equal(parsed.location.lng, -122.0241);
  const built = buildGafMeasure(parsed, { filename: 'eagleview-kennan-2013.xml' });
  assert.equal(built.meta.vendor, 'eagleview');
  assert.equal(built.meta.format, 'EagleView EAGLEVIEW_EXPORT (XML)');
  assert.equal(built.facets.length, 9);
  assert.equal(built.meta.vendor_area_sqft, 2802);
  assert.equal(built.totals.area_sqft, 2802);
  assert.equal(built.totals.predominant_pitch, '8/12');
  assert.deepEqual(built.meta.skipped_lines, { OTHER: 1 });
  assert.equal(built.edges.length, 31);
});
