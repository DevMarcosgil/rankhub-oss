// test/api.openapi-photos.test.js — no database. CompanyCam completion (2026-11-29): the field/photos
// REST API (src/routes/field-photos.js) was live but absent from the OpenAPI document. This pins the
// documented surface to the served one: every route in the routes file has a documented operation,
// and the Photo schema carries the 360 / dual-video fields (migration 520, PR #611).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openapi } from '../src/api/openapi.js';

const spec = openapi({ tools: [], actions: [], jobs: {}, version: 'test', server: 'https://example.invalid' });
const routesSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/routes/field-photos.js'), 'utf8');

test('the OpenAPI document is 3.1 and carries a Photo schema with the 360/dual fields', () => {
  assert.equal(spec.openapi, '3.1.0');
  const photo = spec.components.schemas.Photo;
  assert.ok(photo, 'Photo schema exists');
  for (const k of ['projection', 'pair_id', 'pair_role', 'dual', 'thumb_url']) assert.ok(k in photo.properties, `Photo.${k} documented`);
});

test('every field/photos route in the routes file is documented', () => {
  const served = new Set();
  for (const m of routesSrc.matchAll(/route\('([A-Z]+)', '(\/api\/v1\/[^']+)'/g)) served.add(`${m[1]} ${m[2]}`);
  for (const m of routesSrc.matchAll(/app\.post\('(\/api\/v1\/[^']+)'/g)) served.add(`POST ${m[1]}`);
  assert.ok(served.size >= 20, `routes file surface found (${served.size})`);
  const docPath = (p) => p.replace(/:([A-Za-z]+)/g, '{$1}');
  for (const key of served) {
    const [method, p] = key.split(' ');
    const entry = spec.paths[docPath(p)];
    assert.ok(entry, `documented path ${docPath(p)}`);
    assert.ok(entry[method.toLowerCase()], `documented operation ${method} ${docPath(p)}`);
  }
});

test('the upload operation documents the ingest fields, including 360/dual', () => {
  const up = spec.paths['/api/v1/field/photos/upload'].post;
  const props = up.requestBody.content['multipart/form-data'].schema.properties;
  for (const k of ['client_uuid', 'original', 'thumb', 'job_id', 'stage', 'taken_at', 'lat', 'lng', 'projection', 'pair_id', 'pair_role']) {
    assert.ok(k in props, `upload field ${k} documented`);
  }
});
