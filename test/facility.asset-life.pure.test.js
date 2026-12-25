import test from 'node:test';
import assert from 'node:assert/strict';
import { assetLife, SERVICE_KINDS } from '../src/field/maintenance.js';

const NOW = new Date('2026-12-09T00:00:00Z');

test('assetLife: no install date is unknown, lifespan passes through unset', () => {
  const life = assetLife({ installed_on: null, lifespan_years: 15 }, NOW);
  assert.equal(life.status, 'unknown');
  assert.equal(life.age_years, null);
  assert.equal(life.remaining_years, null);
});

test('assetLife: install date without a lifespan gives age only, never an invented lifespan', () => {
  const life = assetLife({ installed_on: '2016-12-09', lifespan_years: null }, NOW);
  assert.equal(life.age_years, 10);
  assert.equal(life.lifespan_years, null);
  assert.equal(life.remaining_years, null);
  assert.equal(life.status, 'unknown');
});

test('assetLife: under 75% of life used is ok with remaining years', () => {
  const life = assetLife({ installed_on: '2020-12-09', lifespan_years: 20 }, NOW);
  assert.equal(life.age_years, 6);
  assert.equal(life.remaining_years, 14);
  assert.equal(life.pct_used, 30);
  assert.equal(life.status, 'ok');
});

test('assetLife: 75-99% of life used is due (plan replacement)', () => {
  const life = assetLife({ installed_on: '2010-12-09', lifespan_years: 20 }, NOW);
  assert.equal(life.pct_used, 80);
  assert.equal(life.status, 'due');
  assert.equal(life.remaining_years, 4);
});

test('assetLife: at or past the lifespan is past, remaining goes to zero or negative', () => {
  const life = assetLife({ installed_on: '2000-12-09', lifespan_years: 20 }, NOW);
  assert.equal(life.status, 'past');
  assert.ok(life.remaining_years <= 0);
});

test('assetLife: a zero or blank lifespan is treated as unset', () => {
  assert.equal(assetLife({ installed_on: '2020-01-01', lifespan_years: 0 }, NOW).status, 'unknown');
  assert.equal(assetLife({ installed_on: '2020-01-01', lifespan_years: '' }, NOW).lifespan_years, null);
});

test('assetLife: a JS Date install date (the mysql2 DATE shape) computes the same age', () => {
  const life = assetLife({ installed_on: new Date('2020-12-09T00:00:00Z'), lifespan_years: '20.0' }, NOW);
  assert.equal(life.age_years, 6);
  assert.equal(life.lifespan_years, 20);
  assert.equal(life.status, 'ok');
});

test('service kinds are the four record types the form offers', () => {
  assert.deepEqual(SERVICE_KINDS, ['service', 'repair', 'inspection', 'replacement']);
});
