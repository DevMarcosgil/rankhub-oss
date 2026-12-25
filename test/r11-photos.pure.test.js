// test/r11-photos.pure.test.js — no database. r11 photos track (2026-10-05): BQ-13 geofence auto-filing in
// public/camera-core.js (haversine, no dependency), evaluated in a vm sandbox like test/camera.queue.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const src = fs.readFileSync(path.resolve(import.meta.dirname, '../public/camera-core.js'), 'utf8');
const sandbox = { crypto: webcrypto, FormData, Blob, Math, Date, String, Number, Object, Array, isFinite, Uint8Array, Error };
sandbox.self = sandbox;
vm.runInNewContext(src, sandbox);
const C = sandbox.RankHubCameraCore;
const plain = (v) => JSON.parse(JSON.stringify(v));
const match = (...a) => plain(C.geofenceMatch(...a));

// Two fake job sites ~100 m apart (0.0009 deg latitude ~ 100 m) and one far away.
const A = { id: 1, job_code: 'J-1', lat: 37.7400, lng: -84.2900 };
const B = { id: 2, job_code: 'J-2', lat: 37.7409, lng: -84.2900 };
const FAR = { id: 3, job_code: 'J-3', lat: 38.0000, lng: -84.5000 };
const NOPIN = { id: 4, job_code: 'J-4', lat: null, lng: null };

test('BQ-13: geofenceMatch is exported (camera auto-filing)', () => {
  assert.equal(typeof C.geofenceMatch, 'function');
});

test('BQ-13: inside one job circle (default 150 m) picks that job; outside every circle picks none', () => {
  const at = { lat: 37.7401, lng: -84.2900, accuracy: 10 }; // ~11 m from A, ~89 m from B
  const one = match([A, FAR, NOPIN], at);
  assert.equal(one.state, 'one');
  assert.equal(one.job.id, 1);
  assert.ok(one.job.distance_m >= 5 && one.job.distance_m <= 20, `distance ${one.job.distance_m}`);
  assert.equal(match([FAR, NOPIN], at).state, 'none');
  assert.equal(match([A], { lat: 37.7420, lng: -84.29, accuracy: 5 }).state, 'none', '~222 m away is outside 150 m');
});

test('BQ-13: per-job radius: a 300 m radius reaches farther; a 25 m radius does not', () => {
  const at = { lat: 37.7420, lng: -84.29, accuracy: 5 }; // ~222 m north of A
  assert.equal(match([{ ...A, radius_m: 300 }], at).state, 'one');
  assert.equal(match([{ ...A, radius_m: 25 }], { lat: 37.7403, lng: -84.29, accuracy: 5 }).state, 'none', '~33 m is outside a 25 m radius');
  assert.equal(match([{ ...A, radius_m: 25 }], { lat: 37.7401, lng: -84.29, accuracy: 5 }).state, 'one', '~11 m is inside it');
});

test('BQ-13: two overlapping circles = ask (nearest first); a weak fix files nothing; no fix = none', () => {
  const between = { lat: 37.74045, lng: -84.2900, accuracy: 8 }; // ~50 m from both
  const m = match([B, A], between);
  assert.equal(m.state, 'many');
  assert.deepEqual(m.jobs.map(j => j.id).sort(), [1, 2]);
  assert.ok(m.jobs[0].distance_m <= m.jobs[1].distance_m, 'nearest first');
  assert.equal(m.job, null, 'nothing auto-picked when two jobs overlap');
  assert.equal(match([A], { lat: 37.7401, lng: -84.29, accuracy: 250 }).state, 'weak', 'a 250 m fix is too vague');
  assert.equal(match([A], { lat: 37.7401, lng: -84.29, accuracy: 250 }, { maxAccuracy: 300 }).state, 'one');
  assert.equal(match([A], null).state, 'none');
  assert.equal(match([A], { lat: 37.7401, lng: -84.29 }).state, 'one', 'no accuracy reported: trust the fix');
});

test('BQ-13: the camera page script wires geofence auto-filing and the overlap prompt', () => {
  const cam = fs.readFileSync(path.resolve(import.meta.dirname, '../public/camera.js'), 'utf8');
  assert.match(cam, /Core\.geofenceMatch\(jobs, position, geoCfg\)/);
  assert.match(cam, /manualPick/);
  const view = fs.readFileSync(path.resolve(import.meta.dirname, '../views/tools/field-camera.ejs'), 'utf8');
  assert.match(view, /data-cam="geo"/);
  assert.match(view, /data-geofence-m=/);
});
