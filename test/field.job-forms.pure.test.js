import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STARTERS, cleanAnswer } from '../src/field/job-forms.js';

test('a blank answer stays blank, and a yes/no only keeps yes or no', () => {
  assert.equal(cleanAnswer('text', ''), '');
  assert.equal(cleanAnswer('text', '  hello '), 'hello');
  assert.equal(cleanAnswer('yesno', ''), '');
  assert.equal(cleanAnswer('yesno', 'maybe'), '');
  assert.equal(cleanAnswer('yesno', 'yes'), 'yes');
  assert.equal(cleanAnswer('date', '2026-11-13'), '2026-11-13');
  assert.equal(cleanAnswer('date', 'tomorrow'), '');
});

test('starter forms are distinct, usable blank definitions across the job workflows', () => {
  assert.ok(STARTERS.length >= 30);
  assert.equal(new Set(STARTERS.map(s => s.key)).size, STARTERS.length);
  assert.equal(new Set(STARTERS.map(s => s.name)).size, STARTERS.length);
  assert.equal(new Set(STARTERS.map(s => s.category)).size, 8);
  for (const s of STARTERS) {
    assert.match(s.key, /^[a-z][a-z0-9-]+$/);
    assert.ok(s.description && s.name.length <= 120);
    assert.ok(s.fields.length >= 4 && s.fields.length <= 40);
    assert.equal(new Set(s.fields.map(f => f.label)).size, s.fields.length);
    for (const field of s.fields) {
      assert.ok(field.label.trim() && field.label.length <= 120);
      assert.ok(['text', 'note', 'date', 'yesno'].includes(field.kind));
      assert.equal(field.value, undefined);
    }
  }
});
