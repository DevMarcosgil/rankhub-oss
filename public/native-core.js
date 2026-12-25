// public/native-core.js — pure decisions for the RankHub iPhone app bridge (public/native-bridge.js) and the bundled boot
// page (views/mobile/boot.js). No DOM, no Capacitor: tested in Node (test/ios.native-core.test.js).
export const ORIGIN = 'https://verticalagent.app';
export const TOKEN_KEY = 'rh_device_token';
export const FACEID_KEY = 'rh_faceid';
// Pages kept for offline (Ruling R8): the phone-first Today and Jobs tabs, and today's Field home.
export const SNAPSHOT_PATHS = ['/field/today', '/field/jobs', '/field/board'];
// Names the native side registers on window.Capacitor.Plugins (the two @aparajita plugins read in docs/mobile/SETUP.md).
export const PLUGIN_NAMES = { secure: 'SecureStorage', bio: 'BiometricAuthNative', push: 'PushNotifications', camera: 'Camera', fs: 'Filesystem', transfer: 'FileTransfer', app: 'App', network: 'Network', geo: 'Geolocation', share: 'Share' };

export function planOnPage({ path, signedIn, hasToken, online }) {
  const out = [];
  if (path === '/login') return hasToken && online ? ['handoff'] : [];
  if (!signedIn) return out;
  if (!hasToken) out.push('issue-token');
  out.push('register-push');
  if (snapshotFile(path)) out.push('snapshot');
  return out;
}
export function notificationTarget(data) {
  const u = data && typeof data.url === 'string' ? data.url : '';
  return u.startsWith('/') && !u.startsWith('//') && !/[\\\r\n]/.test(u) ? u : null;
}
export function snapshotFile(path) { return SNAPSHOT_PATHS.includes(path) ? `snap${path.replace(/\//g, '-')}.html` : null; }
export function snapshotRecord(path, html, now = Date.now(), projectId = '') { return { path, html, savedAt: now, projectId: String(projectId || '') }; }
export function lastUpdatedLine(savedAt, timeZone = 'America/New_York') {
  return `Last updated ${new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' }).format(new Date(savedAt))}`;
}
export function deviceNameFrom(info = {}) { return info.name ? String(info.name).slice(0, 80) : info.model ? `iPhone (${String(info.model).slice(0, 60)})` : 'iPhone'; }

// This app uses window.Capacitor.Plugins directly, without the npm JS wrappers.
// The pinned Swift selectors use prefixedKey and data. Access 1 is unlocked, this device only.
export const CACHE_KEY = 'rh_offline_scope';
export function shouldPurgeSnapshots({ path = '', signedIn = false, hasToken = false, handoffStatus = 0 } = {}) {
  return handoffStatus === 401 || (path === '/login' && !signedIn && !hasToken);
}
export async function purgeSnapshots(fsPlugin, device) {
  if (device?.remove) {
    try { await device.remove(CACHE_KEY); } catch { /* already gone */ }
  }
  if (!fsPlugin?.deleteFile) return;
  for (const p of SNAPSHOT_PATHS) {
    const file = snapshotFile(p);
    if (!file) continue;
    try { await fsPlugin.deleteFile({ path: file, directory: 'DATA' }); } catch { /* missing file is fine */ }
  }
}
export function deviceAccess(plugins) {
  const store = plugins[PLUGIN_NAMES.secure];
  return {
    async get(prefixedKey) {
      const { data } = await store.internalGetItem({ prefixedKey, sync: false });
      return typeof data === 'string' && data ? data : null;
    },
    set: (prefixedKey, data) => store.internalSetItem({ prefixedKey, data, sync: false, access: 1 }),
    remove: (prefixedKey) => store.internalRemoveItem({ prefixedKey, sync: false }),
    unlock: () => plugins[PLUGIN_NAMES.bio].internalAuthenticate({ reason: 'Unlock RankHub', allowDeviceCredential: true }),
  };
}
