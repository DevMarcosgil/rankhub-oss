// test/runtime.node22.test.js — no database. RankHub runs on Node 22 LTS (Node 20 reached end of life 2026-04-30):
// every place that names the runtime must agree, and no module may import the unmaintained upstream pdf-lib.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('package.json engines, .nvmrc, the Hostinger deploy and the Dockerfile all name Node 22', () => {
  assert.equal(JSON.parse(read('package.json')).engines.node, '>=22 <23');
  assert.equal(read('.nvmrc').trim(), '22');
  const deploy = read('scripts/deploy.py');
  assert.match(deploy, /'node_version': 22,/, 'start_build sends node_version 22');
  assert.doesNotMatch(deploy, /'node_version': (18|20|24)\b/);
  const docker = read('Dockerfile');
  const froms = docker.match(/^FROM\s+\S+/gm) || [];
  assert.ok(froms.length > 0);
  for (const f of froms) assert.match(f, /^FROM node:22-/, `${f} must use a node:22 image`);
});

test('no source or test file imports the upstream pdf-lib package', () => {
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  const files = ['src', 'test', 'scripts', 'bin'].filter(d => fs.existsSync(path.join(root, d))).flatMap(d => walk(path.join(root, d))).filter(f => /\.(c|m)?js$/.test(f));
  const offenders = files.filter(f => /(from\s+|import\(\s*|require\(\s*)['"]pdf-lib['"]/.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(offenders, []);
});

test('the vendored MapLibre is at or above the 6.4.1 security floor', () => {
  const head = read('public/vendor/maplibre-gl.mjs').slice(0, 400);
  const m = head.match(/v(\d+)\.(\d+)\.(\d+)\/LICENSE/);
  assert.ok(m, 'maplibre header names its version');
  const [maj, min, pat] = m.slice(1).map(Number);
  assert.ok(maj > 6 || (maj === 6 && (min > 4 || (min === 4 && pat >= 1))), `maplibre ${m[0]} is below 6.4.1`);
});
