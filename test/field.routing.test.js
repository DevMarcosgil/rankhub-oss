import test from 'node:test';
import assert from 'node:assert/strict';
import { optimizeRoute } from '../src/field/routing.js';

test('route planning deduplicates jobs and reports stops without usable coordinates', () => {
  const result = optimizeRoute([
    { job_id: 1, job_code: 'A', title: 'A', lat: 38.2, lng: -85.7 },
    { job_id: 1, job_code: 'A', title: 'A duplicate', lat: 38.2, lng: -85.7 },
    { job_id: 2, job_code: 'B', title: 'B', lat: null, lng: null },
  ]);

  assert.deepEqual(result.stops.map(x => x.job_id), [1]);
  assert.deepEqual(result.unroutable.map(x => x.job_id), [2]);
  assert.equal(result.stops[0].title, 'A');
});

test('route planning reduces the open route distance without changing fixed appointment order', () => {
  const result = optimizeRoute([
    { job_id: 1, job_code: 'A', title: 'A', lat: 38.2, lng: -85.7 },
    { job_id: 2, job_code: 'B', title: 'B', lat: 38, lng: -85.2 },
    { job_id: 3, job_code: 'C', title: 'C', lat: 38.01, lng: -85.7 },
    { job_id: 4, job_code: 'D', title: 'D', lat: 38.1, lng: -85.7, time: '09:00' },
    { job_id: 4, job_code: 'D', title: 'D follow-up', lat: 38.1, lng: -85.7, time: '09:30' },
    { job_id: 5, job_code: 'E', title: 'E', lat: 38.1, lng: -85.6, time: '10:00' },
  ]);

  assert.deepEqual(result.stops.map(x => x.job_id), [3, 1, 2]);
  assert.deepEqual(result.fixed.map(x => x.job_id), [4, 4, 5]);
  assert.ok(result.distanceMeters < result.originalDistanceMeters);
  assert.match(result.directionsUrl, /^https:\/\/www\.google\.com\/maps\/dir\//);
});

test('route planning safely handles an empty route', () => {
  const result = optimizeRoute([]);
  assert.deepEqual(result.stops, []);
  assert.equal(result.distanceMeters, 0);
  assert.equal(result.directionsUrl, null);
});
