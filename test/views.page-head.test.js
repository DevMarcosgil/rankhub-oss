// test/views.page-head.test.js — file test, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const views = path.join(root, 'views');

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

test('no view includes the retired tool-head or crm-head partials', () => {
  const offenders = walk(views).filter((f) => f.endsWith('.ejs')).filter((f) => /partials\/(tool-head|crm-head)\.ejs/.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(offenders.map((f) => path.relative(root, f)), []);
});

test('the retired partials are gone and page-head exists', () => {
  assert.ok(!fs.existsSync(path.join(views, 'partials/tool-head.ejs')));
  assert.ok(!fs.existsSync(path.join(views, 'partials/crm-head.ejs')));
  assert.ok(fs.existsSync(path.join(views, 'partials/page-head.ejs')));
});

test('page-head keeps both header shapes', () => {
  const src = fs.readFileSync(path.join(views, 'partials/page-head.ejs'), 'utf8');
  assert.ok(src.includes('class="crm-head"'), 'GHL-style row');
  assert.ok(src.includes('class="page-head"'), 'Semrush-style head');
  assert.ok(src.includes('vm.head'), 'branches on vm.head');
});
