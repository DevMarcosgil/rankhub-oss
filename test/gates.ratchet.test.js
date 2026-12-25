// test/gates.ratchet.test.js - the baseline ratchet: only new violations fail, fixes shrink it (no DB).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, accept, prune } from '../scripts/gates/ratchet.mjs';

const v = (key, line = 1) => ({ rule: key.split('|')[0], file: 'src/x.js', line, key, msg: 'm', fix: 'f' });
const base = (entries) => ({ cut: '233', entries });

test('a new key is fresh; a baselined key is not', () => {
  const r = compare([v('scope|a'), v('scope|b')], base({ 'scope|a': { count: 1, reason: 'r', date: 'd' } }));
  assert.deepEqual(r.fresh.map((x) => x.key), ['scope|b']);
});

test('the same SQL on another line keeps its baselined key', () => {
  assert.deepEqual(compare([v('scope|a', 99)], base({ 'scope|a': { count: 1, reason: 'r', date: 'd' } })).fresh, []);
});

test('two copies of a key against a baseline count of 1 give one fresh violation', () => {
  const r = compare([v('scope|a', 1), v('scope|a', 7)], base({ 'scope|a': { count: 1, reason: 'r', date: 'd' } }));
  assert.equal(r.fresh.length, 1);
  assert.equal(r.fresh[0].line, 7);
});

test('a baselined key that no longer occurs is reported as fixed', () => {
  assert.deepEqual(compare([], base({ 'scope|a': { count: 2, reason: 'r', date: 'd' } })).fixed, ['scope|a']);
  assert.deepEqual(compare([v('scope|a')], base({ 'scope|a': { count: 2, reason: 'r', date: 'd' } })).fixed, ['scope|a']);
});

test('accept needs a reason and adds counts; prune lowers counts and drops zeros', () => {
  assert.throws(() => accept(base({}), [v('scope|a')], '  ', '2026-10-12'), /reason/);
  const b = accept(base({ 'scope|a': { count: 1, reason: 'old', date: 'x' } }), [v('scope|a'), v('scope|b')], 'known', '2026-10-12');
  assert.deepEqual(b.entries, { 'scope|a': { count: 2, reason: 'known', date: '2026-10-12' }, 'scope|b': { count: 1, reason: 'known', date: '2026-10-12' } });
  const p = prune(b, [v('scope|a')]);
  assert.deepEqual(Object.keys(p.entries), ['scope|a']);
  assert.equal(p.entries['scope|a'].count, 1);
  assert.equal(p.entries['scope|a'].reason, 'known');
});
