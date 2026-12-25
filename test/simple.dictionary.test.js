// test/simple.dictionary.test.js — no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { words, coverage } from '../src/simple/dictionary.js';
import { RULES } from '../src/engines/rules.js';
import { CHECKS } from '../src/harvest/gbp-audit.js';

test('every crawl rule and every GBP check has words, effort, impact and doer', () => {
  const missing = coverage();
  assert.deepEqual(missing, [], `no words for: ${missing.join(', ')}`);
  for (const r of RULES) {
    const w = words(r.id);
    assert.ok(w.what && w.why && w.fix, r.id);
    assert.ok(['10 min', '1 hour', 'ask a pro'].includes(w.effort), r.id);
    assert.ok(['high', 'medium', 'low'].includes(w.impact), r.id);
    assert.ok(['owner', 'web', 'rankhub'].includes(w.doer), r.id);
  }
  for (const k of Object.keys(CHECKS)) {
    const w = words(k);
    assert.ok(w.what && w.why && w.fix, k);
    assert.ok(['10 min', '1 hour', 'ask a pro'].includes(w.effort), k);
    assert.ok(['high', 'medium', 'low'].includes(w.impact), k);
    assert.ok(['owner', 'web', 'rankhub'].includes(w.doer), k);
    assert.notEqual(w.why, 'Google ranks complete, active profiles higher in the map results.', k);
  }
});

test('plain words override the engine title where they exist, and an unknown key falls back to the key', () => {
  assert.equal(words('slow_ttfb').what, 'Pages are slow to start loading');
  assert.equal(words('slow_ttfb').doer, 'web');
  assert.equal(words('gbp.posts_30d').doer, 'rankhub');
  const w = words('made_up_rule');
  assert.equal(w.what, 'made_up_rule');
  assert.equal(w.impact, 'low');
});
