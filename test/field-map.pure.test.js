// test/field-map.pure.test.js — the Job Map's tile layer (2026-10-31), no database, no browser.
// Marcos 10/31: "job map doesn't work": every tile was OpenStreetMap's "Access blocked" image. The site answers
// Referrer-Policy: same-origin (src/security.js, needed for our own form POSTs), so the browser sent no Referer to
// tile.openstreetmap.org, and OSM's tile usage policy requires one (wiki.openstreetmap.org/wiki/Blocked §2.1).
// Verified live: the same tile fetched with no referrer = the 6,725-byte block image, with an origin-only referrer = the map.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const view = fs.readFileSync(new URL('../views/tools/field-map.ejs', import.meta.url), 'utf8');

test('job map: the OSM tile layer sends an origin-only referrer (OSM blocks tiles requested without one)', () => {
  const i = view.indexOf('L.tileLayer(');
  assert.ok(i >= 0, 'tile layer');
  const call = view.slice(i, view.indexOf(').addTo(map)', i));
  assert.match(call, /tile\.openstreetmap\.org/);
  assert.match(call, /referrerPolicy: 'strict-origin-when-cross-origin'/, 'referrerPolicy option on the tile layer');
  assert.match(call, /attribution:/);
});

test('job map: the page does not relax the site-wide referrer policy (that would leak page URLs to third parties)', () => {
  assert.doesNotMatch(view, /name="referrer"/);
});
