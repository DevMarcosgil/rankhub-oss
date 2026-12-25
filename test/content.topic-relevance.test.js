import test from 'node:test';
import assert from 'node:assert/strict';
import { relevantIdeas } from '../src/tools/content.js';

const mk = (...k) => k.map((keyword) => ({ keyword, volume: 100 }));

test('relevantIdeas hides ideas that share only one seed word when enough match all', () => {
  const items = mk('roof repair cost', 'roof repairs near me', 'roofing repair', 'flat roof repair', 'roof leak repair', 'emergency roof repair', 'roof repair kentucky', 'best roof repair', 'roof repair companies', 'concrete repair', 'drywall repair', 'metal roofing');
  const r = relevantIdeas('roof repair', items);
  assert.equal(r.items.length, 9);
  assert.equal(r.hidden, 3);
  assert.ok(!r.items.some((i) => /concrete|drywall|metal roofing/.test(i.keyword)));
});

test('relevantIdeas falls back to half-match when fewer than 8 match every word, and ignores one-word seeds', () => {
  const few = mk('roof repair cost', 'how to fix a flat roof leak', 'concrete repair');
  assert.equal(relevantIdeas('roof repair', few).items.length, 3);
  const one = mk('a', 'b');
  assert.equal(relevantIdeas('roof', one).hidden, 0);
});
