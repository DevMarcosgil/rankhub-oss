// test/field.storage-marker.test.js — no database. The boot marker reports NEW once, then "kept" on every later boot,
// and reports (never throws) when the folder cannot be written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkStorageMarker } from '../src/field/storage-marker.js';

test('first boot writes the marker, the next boot reports it kept with the same time', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-marker-'));
  const first = checkStorageMarker(dir, new Date('2026-10-04T21:00:00Z'));
  assert.equal(first.kept, false); assert.match(first.message, /^storage marker NEW/);
  const second = checkStorageMarker(dir, new Date('2026-10-05T09:00:00Z'));
  assert.equal(second.kept, true); assert.equal(second.since, '2026-10-04T21:00:00.000Z');
  assert.equal(second.message, 'storage marker kept since 2026-10-04T21:00:00.000Z');
});

test('a wiped folder shows NEW again (fixture that must fail the "kept" check)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-marker-'));
  checkStorageMarker(dir);
  fs.rmSync(path.join(dir, '.storage-marker'));
  assert.equal(checkStorageMarker(dir).kept, false);
});

test('an unwritable path reports instead of throwing', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rh-marker-')), 'plainfile');
  fs.writeFileSync(file, 'x');
  const out = checkStorageMarker(path.join(file, 'sub'));
  assert.equal(out.kept, false); assert.match(out.message, /^storage marker unavailable/);
});
