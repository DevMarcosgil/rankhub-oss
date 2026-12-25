// test/field.measure.vendor.test.js — no database. The measure page runs on vendored libraries only (contracts §3): the
// files must exist under public/vendor, VERSIONS.md must pin each one, no view may load them from a CDN, and the server
// dependencies must be present at the pinned versions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const vendor = path.join(root, 'public/vendor');
const FILES = ['maplibre-gl.mjs', 'maplibre-gl-shared.mjs', 'maplibre-gl-worker.mjs', 'maplibre-gl.css', 'terra-draw.module.js', 'terra-draw-maplibre-gl-adapter.module.js'];
const PINS = { 'maplibre-gl': '6.12.0', 'terra-draw': '1.36.0', 'terra-draw-maplibre-gl-adapter': '1.4.1' };
const SERVER = { '@cantoo/pdf-lib': '2.11.1', copc: '0.0.9', 'laz-perf': '0.0.7' };

test('every vendored browser file exists and is non-trivial', () => {
  for (const f of FILES) {
    const p = path.join(vendor, f);
    assert.ok(fs.existsSync(p), `${f} missing`);
    assert.ok(fs.statSync(p).size > 1000, `${f} is too small to be real`);
  }
  assert.match(fs.readFileSync(path.join(vendor, 'maplibre-gl.mjs'), 'utf8').slice(0, 400), /v6\.12\.0\/LICENSE/, 'maplibre header names the pinned version');
});

test('VERSIONS.md lists every file with its version and licence', () => {
  const md = fs.readFileSync(path.join(vendor, 'VERSIONS.md'), 'utf8');
  for (const f of FILES) assert.ok(md.includes(f), `VERSIONS.md does not list ${f}`);
  for (const [name, v] of Object.entries(PINS)) assert.ok(md.includes(`${name}@${v}`) || md.includes(`${name} | ${v}`), `VERSIONS.md does not pin ${name} ${v}`);
  for (const lic of ['BSD-3-Clause', 'MIT']) assert.ok(md.includes(lic), `VERSIONS.md does not name licence ${lic}`);
});

test('no view loads maplibre or terra-draw from a CDN', () => {
  const dir = path.join(root, 'views');
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  const offenders = walk(dir).filter(f => /maplibre|terra-draw/i.test(fs.readFileSync(f, 'utf8')) && /(unpkg\.com|cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com)[^"']*(maplibre|terra-draw)/i.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(offenders, []);
});

test('package.json pins the three server dependencies and nothing browser-side', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  for (const [name, v] of Object.entries(SERVER)) assert.equal(pkg.dependencies[name], v, `${name} must be pinned to ${v}`);
  for (const name of Object.keys(PINS)) { assert.equal(pkg.dependencies[name], undefined, `${name} is vendored, not a dependency`); assert.equal(pkg.devDependencies?.[name], undefined); }
  for (const name of Object.keys(SERVER)) assert.ok(fs.existsSync(path.join(root, 'node_modules', name, 'package.json')), `${name} not installed`);
  assert.equal(pkg.dependencies['pdf-lib'], undefined, 'unmaintained upstream pdf-lib is replaced by the @cantoo/pdf-lib fork');
});

test('config exposes the storage dir and the imagery cache cap with the documented defaults', async () => {
  delete process.env.FILE_STORAGE_DIR; delete process.env.IMAGERY_CACHE_MB;
  const { config } = await import('../src/config.js');
  assert.equal(config.fileStorageDir, path.join(root, 'storage'));
  assert.equal(config.fileStorageDir, config.files.dir, 'one storage root shared with the documents lane');
  assert.equal(config.imageryCacheMb, 500);
});
