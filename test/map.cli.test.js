// test/map.cli.test.js - scripts/map.mjs writes a map and --check detects a stale one (no DB).
// Uses --out with a temp file so running the suite never modifies docs/MAP.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('map --check passes right after generating, fails after tampering, never touches docs/MAP.md', () => {
  const before = statSync('docs/MAP.md').mtimeMs;
  const out = join(mkdtempSync(join(tmpdir(), 'map-')), 'MAP.md');
  execFileSync(process.execPath, ['scripts/map.mjs', '--out', out]);
  assert.equal(spawnSync(process.execPath, ['scripts/map.mjs', '--check', '--out', out]).status, 0);
  writeFileSync(out, readFileSync(out, 'utf8') + 'tampered\n');
  const r = spawnSync(process.execPath, ['scripts/map.mjs', '--check', '--out', out], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /stale/);
  assert.equal(statSync('docs/MAP.md').mtimeMs, before);
});
