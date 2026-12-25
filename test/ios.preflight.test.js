import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildShell } from '../scripts/mobile-shell.mjs';
import { checkBundle, checkConfig, checkContent, checkProject, PLUGIN_CLASSES } from '../scripts/mobile-preflight.mjs';

const read = (name) => fs.readFileSync(path.resolve(import.meta.dirname, '..', name), 'utf8');
const config = () => JSON.parse(read('mobile/capacitor.config.json'));

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-preflight-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await buildShell({ outDir: dir });
  return dir;
}

test('release shell is reproducible and refuses extra files, test fixtures, stale bytes and hidden content', async (t) => {
  const dir = await fixture(t);
  fs.writeFileSync(path.join(dir, '.gitkeep'), '');
  checkBundle(dir);
  for (const name of ['test-shim.js', '.env', 'AuthKey_Example.p8', '.gitkeep']) {
    fs.writeFileSync(path.join(dir, name), 'unexpected');
    assert.throws(() => checkBundle(dir), /unexpected/i);
    fs.unlinkSync(path.join(dir, name));
  }
  fs.appendFileSync(path.join(dir, 'boot.js'), 'alert(1)');
  assert.throws(() => checkBundle(dir), /boot.js/);
});

test('Capacitor may only add empty Cordova compatibility files after sync', async (t) => {
  const dir = await fixture(t);
  for (const file of ['cordova.js', 'cordova_plugins.js']) fs.writeFileSync(path.join(dir, file), '');
  checkBundle(dir, true);
  assert.throws(() => checkBundle(dir), /unexpected/i);
  fs.writeFileSync(path.join(dir, 'cordova.js'), 'alert(1)');
  assert.throws(() => checkBundle(dir, true), /unexpected/i);
});

test('shell generation cannot overwrite a file via a link in the output tree', async (t) => {
  const dir = await fixture(t);
  const index = path.join(dir, 'index.html');
  const boot = path.join(dir, 'boot.js');
  fs.unlinkSync(index);
  fs.symlinkSync(boot, index);
  const before = fs.readFileSync(boot);
  assert.throws(() => checkBundle(dir), /link/i);
  await assert.rejects(buildShell({ outDir: dir }), /link/i);
  assert.deepEqual(fs.readFileSync(boot), before);
});

test('common credentials, test placeholders and foreign origins fail without echoing values', () => {
  for (const value of ['-----BEGIN PRIVATE KEY-----', 'sk_live_' + 'x'.repeat(24), 'API_KEY = "fake-private"', '__START__', 'https://verticalagent.app.evil.test', 'http://verticalagent.app']) {
    assert.throws(() => checkContent(value), (error) => !error.message.includes(value));
  }
});

test('only the release app configuration and full set of synced plugins are accepted', () => {
  checkConfig(config());
  for (const update of [{ server: { ...config().server, url: 'https://example.org' } }, { debug: true }, { appId: 'other' }, { appName: 'RankHub' }, { appName: 'Other' }, { ios: { ...config().ios, limitsNavigationsToAppBoundDomains: false } }]) {
    assert.throws(() => checkConfig({ ...config(), ...update }));
  }
  checkConfig({ ...config(), packageClassList: [...PLUGIN_CLASSES].reverse() }, true);
  assert.throws(() => checkConfig({ ...config(), packageClassList: PLUGIN_CLASSES.filter(p => p !== 'RoomScanPlugin') }, true));
});

test('app privacy declarations are bundled, and verification runs before compile or signing', () => {
  checkProject();
  const yaml = read('codemagic.yaml');
  assert.equal((yaml.match(/mobile-shell\.mjs && node scripts\/mobile-preflight\.mjs/g) || []).length, 2);
  assert.equal((yaml.match(/npx cap sync ios && node \.\.\/scripts\/mobile-preflight\.mjs --synced/g) || []).length, 2);
  assert.match(JSON.parse(read('mobile/package.json')).scripts.sync, /mobile-preflight\.mjs --synced/);
});
