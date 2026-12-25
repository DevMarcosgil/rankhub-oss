import test from 'node:test';
import assert from 'node:assert/strict';
import { aiAuthority } from '../src/tools/pr.js';

test('aiAuthority: High for 2+ engines or a quarter of answers, Medium for 2+ answers, else Low', () => {
  assert.equal(aiAuthority({ citations: 2, engines: 2, answers: 6 }), 'High');
  assert.equal(aiAuthority({ citations: 3, engines: 1, answers: 6 }), 'High');
  assert.equal(aiAuthority({ citations: 2, engines: 1, answers: 20 }), 'Medium');
  assert.equal(aiAuthority({ citations: 1, engines: 1, answers: 6 }), 'Low');
  assert.equal(aiAuthority({ citations: 1, engines: 1, answers: 0 }), 'Low');
});
