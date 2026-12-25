import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toCsv } from '../src/util/csv.js';

test('csv quotes commas, quotes and newlines', () => {
  const out = toCsv([{ key: 'a', label: 'A' }, { key: 'b', label: 'B, b' }], [{ a: 'x,y', b: 'say "hi"' }, { a: null, b: 'line\nbreak' }]);
  assert.equal(out, 'A,"B, b"\r\n"x,y","say ""hi"""\r\n,"line\nbreak"\r\n');
});
