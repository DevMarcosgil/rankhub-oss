// test/simple.keywords.test.js — no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildKeywordSet, townCode, SERVICES } from '../src/simple/keywords.js';

test('service x town x modifiers, mobile, tagged core, known town codes', () => {
  const { rows, unknownTowns, dropped } = buildKeywordSet({ services: ['roof repair'], towns: ['Richmond', 'Lexington'], fallbackCode: 1017874 });
  assert.deepEqual(unknownTowns, []);
  assert.deepEqual(dropped, []);
  assert.equal(rows.length, 6); // 1 service x 2 towns x (plain, near me, cost)
  assert.ok(rows.every((r) => r.device === 'mobile' && r.tags === 'core'));
  const rich = rows.filter((r) => r.location_code === 1017874).map((r) => r.keyword).sort();
  assert.deepEqual(rich, ['roof repair cost', 'roof repair near me', 'roof repair richmond ky']);
  assert.equal(rows.find((r) => r.keyword === 'roof repair lexington ky').location_code, 1017818);
});

test('an unknown town keeps the project code and is reported, never dropped silently', () => {
  const { rows, unknownTowns } = buildKeywordSet({ services: ['gutters'], towns: ['Berea'], fallbackCode: 1017874 });
  assert.deepEqual(unknownTowns, ['Berea']);
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.location_code === 1017874));
  assert.ok(rows.some((r) => r.keyword === 'gutters berea ky'));
});

test('the cap drops whole towns from the end and names them', () => {
  const towns = ['Richmond', 'Lexington', 'Louisville', 'Berea', 'Winchester', 'Nicholasville', 'Georgetown'];
  const { rows, dropped } = buildKeywordSet({ services: SERVICES.roofing, towns, fallbackCode: 1017874, cap: 60 });
  assert.ok(rows.length <= 60);
  assert.ok(dropped.length >= 1);
  assert.equal(dropped[dropped.length - 1], 'Georgetown');
});

test('townCode is case- and whitespace-insensitive', () => {
  assert.equal(townCode(' lexington ', 1), 1017818);
  assert.equal(townCode('Nowhere', 7), 7);
});
