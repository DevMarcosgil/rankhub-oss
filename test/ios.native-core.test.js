// test/ios.native-core.test.js — the bridge's decisions, without a phone: when to ask for a device token, when to hand a
// lost cookie back to a session, which pages are kept for offline, where a push tap goes.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const core = await import('../public/native-core.js');

test('planOnPage', () => {
  assert.deepEqual(core.planOnPage({ path: '/field/board', signedIn: true, hasToken: false, online: true }), ['issue-token', 'register-push', 'snapshot']);
  assert.deepEqual(core.planOnPage({ path: '/field/board', signedIn: true, hasToken: true, online: true }), ['register-push', 'snapshot']);
  assert.deepEqual(core.planOnPage({ path: '/login', signedIn: false, hasToken: true, online: true }), ['handoff']);
  assert.deepEqual(core.planOnPage({ path: '/login', signedIn: false, hasToken: true, online: false }), []);
  assert.deepEqual(core.planOnPage({ path: '/login', signedIn: false, hasToken: false, online: true }), []);
  assert.deepEqual(core.planOnPage({ path: '/crm/contacts', signedIn: true, hasToken: true, online: true }), ['register-push']);
});

test('notificationTarget accepts only a local path', () => {
  assert.equal(core.notificationTarget({ url: '/crm/notifications/5/open' }), '/crm/notifications/5/open');
  assert.equal(core.notificationTarget({ url: 'https://evil.example/x' }), null);
  assert.equal(core.notificationTarget({ url: '//evil.example' }), null);
  assert.equal(core.notificationTarget({ url: '/\\evil.example' }), null);
  assert.equal(core.notificationTarget({}), null);
  assert.equal(core.notificationTarget(null), null);
});

test('snapshots: file names, record, last-updated line', () => {
  assert.equal(core.snapshotFile('/field/today'), 'snap-field-today.html');
  assert.equal(core.snapshotFile('/field/board'), 'snap-field-board.html');
  assert.equal(core.snapshotFile('/crm/contacts'), null);
  const r = core.snapshotRecord('/field/today', '<main>x</main>', Date.UTC(2026, 9, 6, 12, 12), '12');
  assert.deepEqual(r, { path: '/field/today', html: '<main>x</main>', savedAt: Date.UTC(2026, 9, 6, 12, 12), projectId: '12' });
  assert.equal(core.snapshotRecord('/field/today', '', 0).projectId, '');
  assert.equal(core.lastUpdatedLine(Date.UTC(2026, 9, 6, 12, 12)), 'Last updated 8:12 AM');
});

test('device name and plugin names are set', () => {
  assert.equal(core.deviceNameFrom({ model: 'iPhone16,2', name: '' }), 'iPhone (iPhone16,2)');
  assert.equal(core.deviceNameFrom({}), 'iPhone');
  for (const k of ['secure', 'bio', 'push', 'camera', 'fs', 'transfer', 'app', 'network', 'geo', 'share']) assert.ok(core.PLUGIN_NAMES[k], k);
});

test('bridge uses the pinned native Keychain and biometric plugin selectors and only device-local storage', async () => {
  const items = new Map();
  const plugins = {
    SecureStorage: {
      internalSetItem: async ({ prefixedKey, data, sync, access }) => {
        assert.equal(sync, false); assert.equal(access, 1);
        items.set(prefixedKey, data);
      },
      internalGetItem: async ({ prefixedKey }) => ({ data: items.get(prefixedKey) }),
      internalRemoveItem: async ({ prefixedKey }) => items.delete(prefixedKey),
    },
    BiometricAuthNative: { internalAuthenticate: async ({ allowDeviceCredential }) => assert.equal(allowDeviceCredential, true) },
  };
  const device = core.deviceAccess(plugins);
  await device.set(core.TOKEN_KEY, 'test');
  assert.equal(await device.get(core.TOKEN_KEY), 'test');
  assert.equal(await device.get(core.FACEID_KEY), null);
  await device.unlock();
  await device.remove(core.TOKEN_KEY);
  assert.equal(await device.get(core.TOKEN_KEY), null);
});
