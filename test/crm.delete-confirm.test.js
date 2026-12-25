// A form with a hidden input named "confirm" shadows window.confirm inside its inline handlers: the call throws, the
// handler stops and the form submits with no prompt. Handlers must name window.confirm. Found by the GHL docs backtest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const files = fs.readdirSync('views', { recursive: true }).map(String).filter((f) => f.endsWith('.ejs'));
const bare = (s) => s.match(/\bon[a-z]+="[^"]*(?<![.\w])confirm\(/g) || [];

test('the scan catches a bare confirm in a handler (fixture that must fail)', () => {
  assert.equal(bare('<form onsubmit="return confirm(\'x\')">').length, 1);
  assert.equal(bare('<form onsubmit="return window.confirm(\'x\')">').length, 0);
});

test('no inline handler in any view calls a bare confirm()', () => {
  assert.ok(files.length > 100, `only ${files.length} views scanned`);
  const hits = files.filter((f) => bare(fs.readFileSync(path.join('views', f), 'utf8')).length);
  assert.deepEqual(hits, []);
});
