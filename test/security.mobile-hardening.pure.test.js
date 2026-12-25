// test/security.mobile-hardening.pure.test.js — Mobile (iOS Capacitor + shared-phone browser) security hardening contracts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const core = await import('../public/native-core.js');
const acting = await import('../src/acting-as.js');

test('native-core: shouldPurgeSnapshots and purgeSnapshots wipe offline PII snapshots on 401 or signed-out /login', async () => {
  assert.equal(typeof core.shouldPurgeSnapshots, 'function');
  assert.equal(typeof core.purgeSnapshots, 'function');

  assert.equal(core.shouldPurgeSnapshots({ handoffStatus: 401 }), true);
  assert.equal(core.shouldPurgeSnapshots({ path: '/login', signedIn: false, hasToken: false }), true);
  assert.equal(core.shouldPurgeSnapshots({ path: '/login', signedIn: false, hasToken: true }), false);
  assert.equal(core.shouldPurgeSnapshots({ path: '/field/board', signedIn: true, hasToken: true }), false);

  const deleted = [];
  const removedKeys = [];
  const fsPlugin = {
    deleteFile: async ({ path: p, directory }) => {
      assert.equal(directory, 'DATA');
      deleted.push(p);
    },
  };
  const device = {
    remove: async (k) => { removedKeys.push(k); },
  };
  await core.purgeSnapshots(fsPlugin, device);
  assert.deepEqual(deleted.sort(), ['snap-field-board.html', 'snap-field-jobs.html', 'snap-field-today.html']);
  assert.deepEqual(removedKeys, [core.CACHE_KEY]);
});

test('native-bridge & mobile boot: Face ID re-locks on resume, biometric-gates toggle, wipes snapshots, and disables gallery leak', () => {
  const bridge = read('public/native-bridge.js');
  const boot = read('views/mobile/boot.js');

  // Resume listener must clear rh_unlocked AND re-run faceIdGate() when signed in
  assert.match(bridge, /addListener\?\.\(\s*'resume'\s*,[\s\S]*?removeItem\('rh_unlocked'\)[\s\S]*?faceIdGate\(\)/);
  // lockScreen must guard against duplicate overlays on repeated resumes
  assert.match(bridge, /querySelector\('\[data-native-lock\]'\)/);
  // Face ID toggle must verify device.unlock() before allowing state change
  assert.match(bridge, /faceToggle\.addEventListener\('change'[\s\S]*?device\.unlock\(\)/);
  // handoff 401 and signed-out /login must purge offline HTML snapshots
  assert.match(bridge, /purgeSnapshots\(/);
  // Offline shell camera capture must never leak job photos to personal gallery/iCloud
  assert.match(boot, /getPhoto\(\{[^}]*saveToGallery:\s*false/);
});

test('iOS native Swift hardening: App Switcher privacy blur shield and cancelled-recording temp file protection/deletion', () => {
  const scene = read('mobile/ios/App/App/SceneDelegate.swift');
  assert.match(scene, /func sceneWillResignActive\(/);
  assert.match(scene, /func sceneDidBecomeActive\(/);
  assert.match(scene, /UIVisualEffectView|UIBlurEffect/);

  const cam = read('mobile/plugins/rankhub-camera/ios/Sources/RankHubCameraPlugin/RankHubCameraPlugin.swift');
  // Cancelled dual-camera recordings must delete partial/completed .mov files on disk
  assert.match(cam, /expectedOutputs\s*>\s*0\s*else\s*\{[\s\S]*?removeItem\(at:\s*outputFileURL\)/);
  // Temporary media files must use iOS Data Protection and exclude iCloud backup
  assert.match(cam, /completeUntilFirstUserAuthentication/);
  assert.match(cam, /isExcludedFromBackup\s*=\s*true/);
});

test('signin-clear.js: purges shared-phone sensitive drafts, queues, sessionStorage, and rankhub-offline on sign-out while preserving rankhub-camera', async () => {
  const code = read('public/signin-clear.js');
  function makeEnv(search) {
    const ls = new Map([
      ['ros_offline_photo_queue_v1', '[{"photo":"pii"}]'],
      ['ros_draft_v1:22:lead', '{"name":"Jane"}'],
      ['va_offline_outbox_v1', '[{"op":"move"}]'],
      ['rankhub_sketch_pro_backup_22_5', '{"rooms":[]}'],
      ['rankhub.walkthrough.1.99', 'back door code 1234'],
      ['rankhub.measure-image.42', '{"facets":[]}'],
      ['rankhub.pixel.v1/1/1/22/5/abc', '{"rooms":[]}'],
      ['rh.photo-inbox.recent', '["99"]'],
      ['rh_guest_name', 'Marcos'],
      ['rh.zoom', '100'],
    ]);
    const ss = new Map([['rh_unlocked', '1'], ['rh_push_registered', '1']]);
    const deletedDbs = [];
    const deletedCacheUrls = [];

    const storageObj = (map) => ({
      get length() { return map.size; },
      key(i) { return [...map.keys()][i] ?? null; },
      getItem(k) { return map.has(k) ? map.get(k) : null; },
      setItem(k, v) { map.set(k, String(v)); },
      removeItem(k) { map.delete(k); },
      clear() { map.clear(); },
    });

    const sandbox = {
      URL,
      location: { search, origin: 'https://ops.example.com', href: 'https://ops.example.com/login' + search },
      localStorage: storageObj(ls),
      sessionStorage: storageObj(ss),
      indexedDB: {
        deleteDatabase(name) { deletedDbs.push(name); return {}; },
      },
      caches: {
        keys: async () => ['rh-field-shell-v4-abc', 'other-cache'],
        open: async () => ({
          keys: async () => [
            { url: 'https://ops.example.com/field/camera' },
            { url: 'https://ops.example.com/field/camera?project=22&job_id=5' },
            { url: 'https://ops.example.com/static/app.css' },
          ],
          delete: async (req) => { deletedCacheUrls.push(req.url); return true; },
        }),
      },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox);
    return { ls, ss, deletedDbs, deletedCacheUrls, api: sandbox.RankHubSignInClear };
  }

  // 1. Explicit sign-out (/login with no ?expired=1 and no ?next=)
  const out = makeEnv('');
  assert.ok(out.api && typeof out.api.clearClientState === 'function');
  await out.api.done;
  assert.equal(out.ss.size, 0, 'sessionStorage must be cleared');
  assert.equal(out.ls.has('ros_offline_photo_queue_v1'), false);
  assert.equal(out.ls.has('ros_draft_v1:22:lead'), false);
  assert.equal(out.ls.has('va_offline_outbox_v1'), false);
  assert.equal(out.ls.has('rankhub_sketch_pro_backup_22_5'), false);
  assert.equal(out.ls.has('rankhub.walkthrough.1.99'), false);
  assert.equal(out.ls.has('rankhub.measure-image.42'), false);
  assert.equal(out.ls.has('rankhub.pixel.v1/1/1/22/5/abc'), false);
  assert.equal(out.ls.has('rh.photo-inbox.recent'), false);
  assert.equal(out.ls.has('rh_guest_name'), false);
  assert.equal(out.ls.get('rh.zoom'), '100', 'non-sensitive UI zoom preference stays intact');
  assert.deepEqual(out.deletedDbs, ['rankhub-offline'], 'rankhub-offline cleared; rankhub-camera untouched');
  assert.equal(out.deletedCacheUrls.length, 2);

  // 2. Mid-shift session expiry (/login?expired=1 or ?next=/field/board) keeps offline queues intact for re-auth
  const exp = makeEnv('?expired=1&next=%2Ffield%2Fboard');
  await exp.api.done;
  assert.equal(exp.ss.size, 0, 'sessionStorage unlock flag still cleared on session expiry');
  assert.deepEqual(exp.deletedDbs, [], 'rankhub-offline preserved across session expiry');
  assert.equal(exp.ls.has('ros_draft_v1:22:lead'), true, 'in-progress draft preserved across session expiry');
});

test('ros-offline-photo-queue.js: caps queue size and drops permanent 4xx errors instead of infinite retry', async () => {
  const code = read('public/ros-offline-photo-queue.js');
  const store = new Map();
  const calls = [];
  const statuses = [
    { status: 403, body: { error: 'forbidden' } },     // permanent authz denial -> drop
    { status: 403, body: { error: 'csrf_invalid' } },  // stale CSRF -> retry
    { status: 422, body: { error: 'invalid_photo' } }, // permanent validation error -> drop
    { status: 503, body: { error: 'unavailable' } },   // transient server error -> retry
  ];
  let idx = 0;
  const sandbox = {
    navigator: { onLine: true },
    localStorage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    document: {
      querySelector: (sel) => sel === 'meta[name="csrf-token"]' ? { getAttribute: () => 'csrf_tok' } : null,
    },
    fetch: async (_url, opts) => {
      calls.push(opts);
      const r = statuses[idx++] || { status: 200, body: { ok: true } };
      return {
        ok: r.status >= 200 && r.status < 300,
        status: r.status,
        json: async () => r.body,
      };
    },
    addEventListener: () => {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);

  assert.ok(sandbox.RankHubRosPhotoQueue, 'RankHubRosPhotoQueue helper exported');
  assert.equal(sandbox.RankHubRosPhotoQueue.MAX_QUEUE, 50);

  for (let i = 0; i < 60; i++) sandbox.rosEnqueueOfflinePhoto({ id: i });
  const capped = JSON.parse(store.get('ros_offline_photo_queue_v1'));
  assert.equal(capped.length, 50, 'queue must be capped at 50 entries');

  store.set('ros_offline_photo_queue_v1', JSON.stringify([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]));
  await sandbox.RankHubRosPhotoQueue.flushQueue();
  const left = JSON.parse(store.get('ros_offline_photo_queue_v1'));
  assert.deepEqual(left.map((x) => x.id), ['b', 'd'], 'only csrf_invalid and 503 should remain queued');
});

test('acting-as & support access block /account/devices/*, /settings/sso, /settings/security, and project purge', () => {
  for (const p of ['/account/devices/issue', '/account/devices/apns', '/account/devices/5/revoke', '/settings/sso', '/settings/security', '/settings/projects/22/purge']) {
    assert.equal(acting.blockedDuringSupport('POST', p, p), true, `support must block POST ${p}`);
    assert.equal(acting.blockedWhileActing('POST', p, p), true, `acting-as must block POST ${p}`);
  }
});
