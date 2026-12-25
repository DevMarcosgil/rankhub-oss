// test/pwa.installable.pure.test.js — no database. CompanyCam completion (2026-11-29): the recheck
// register carried "Mobile home screen" as a partial because "a PWA install manifest was not
// verified". The pieces all exist; this pins them so the claim stays true: a complete installable
// manifest (name, start_url, standalone display, 192 + 512 icons that exist on disk), the manifest
// linked from the member layout, and the service worker registered by public/sw-register.js.
// Serving of /manifest.webmanifest itself is covered by test/r11-platform.app.test.js (BUG-072).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('the web app manifest is complete and installable', () => {
  const m = JSON.parse(read('public/manifest.webmanifest'));
  assert.ok(m.name && m.short_name, 'name + short_name');
  assert.equal(m.display, 'standalone');
  assert.ok(m.start_url && m.scope, 'start_url + scope');
  const sizes = new Set();
  for (const icon of m.icons) {
    assert.ok(icon.src.startsWith('/static/'), `icon ${icon.src} is served from /static`);
    const file = path.join(root, 'public', icon.src.replace('/static/', ''));
    assert.ok(fs.existsSync(file), `icon file exists: ${icon.src}`);
    for (const s of String(icon.sizes || '').split(' ')) sizes.add(s);
  }
  assert.ok(sizes.has('192x192') && sizes.has('512x512'), '192 and 512 icons declared');
  assert.ok(m.icons.some(i => i.purpose === 'maskable'), 'a maskable icon is declared');
});

test('the member layout links the manifest and the service worker is registered', () => {
  assert.ok(read('views/layout.ejs').includes('rel="manifest"'), 'layout links the manifest');
  const reg = read('public/sw-register.js');
  assert.ok(reg.includes('serviceWorker.register') && reg.includes('/static/sw.js'), 'sw-register registers sw.js');
  assert.ok(fs.existsSync(path.join(root, 'public/sw.js')), 'sw.js exists');
});
