// public/native-bridge.js — runs inside the RankHub iPhone app on ops.example.com pages (the server includes it only for the
// RankHubApp user agent, src/native.js). Capacitor injects window.Capacitor into app-bound pages. Every plugin call is
// guarded: a missing plugin or a refusal never breaks the page. Decisions live in native-core.js.
import { deviceAccess, CACHE_KEY, TOKEN_KEY, FACEID_KEY, PLUGIN_NAMES as N, planOnPage, notificationTarget, snapshotFile, snapshotRecord, deviceNameFrom, shouldPurgeSnapshots, purgeSnapshots } from './native-core.js';
const queueModule = new URL('./photo-queue.js', import.meta.url);
queueModule.search = new URL(import.meta.url).search;
const { createQueue, capacitorDeps, queueStatus } = await import(queueModule.href);

const P = window.Capacitor?.Plugins || {};
const device = deviceAccess(P);
const csrf = () => document.querySelector('meta[name="csrf-token"]')?.content || '';
const path = location.pathname;
const signedIn = !!document.querySelector('[data-notifications]');
const safe = async (fn, fallback = null) => { try { return await fn(); } catch { return fallback; } };

async function token() { return safe(() => device.get(TOKEN_KEY)); }
async function online() { return safe(async () => (await P[N.network].getStatus()).connected, navigator.onLine); }

async function issueToken() {
  const info = await safe(() => P[N.app]?.getInfo?.(), {});
  const r = await fetch('/account/devices/issue', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', accept: 'application/json', 'x-csrf-token': csrf() }, body: JSON.stringify({ device_name: deviceNameFrom(info || {}) }) });
  if (!r.ok) return;
  const { token: t } = await r.json();
  // Bind saved job pages to this issuance without writing the credential to disk.
  await device.set(CACHE_KEY, crypto.randomUUID());
  await device.set(TOKEN_KEY, t);
}

async function handoff(t) {
  const r = await fetch('/api/v1/devices/session', { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ next: new URLSearchParams(location.search).get('next') || '' }) });
  if (r.status === 401) {
    await purgeSnapshots(P[N.fs], device);
    await safe(() => device.remove(TOKEN_KEY));
    return;
  } // revoked or expired: wipe offline snapshots and sign in normally
  if (r.ok) location.replace((await r.json()).url);
}

async function registerPush() {
  const push = P[N.push];
  if (!push) return;
  // Register once per app run (sessionStorage clears on relaunch), not on every page load; the tap listener below is
  // still added on every page because each page is a new document.
  const already = sessionStorage.getItem('rh_push_registered') === '1';
  push.addListener('registration', async ({ value }) => {
    const t = await token();
    const headers = { 'content-type': 'application/json', accept: 'application/json', ...(t ? { authorization: `Bearer ${t}` } : { 'x-csrf-token': csrf() }) };
    const info = await safe(() => P[N.app]?.getInfo?.(), {});
    await safe(() => fetch('/api/v1/devices/push', { method: 'POST', credentials: 'same-origin', headers, body: JSON.stringify({ token: value, platform: window.Capacitor?.getPlatform?.() || '', environment: /\b(debug|sandbox)\b/i.test(info?.build || '') ? 'sandbox' : 'production', app_version: info?.version || '' }) }));
  });
  push.addListener('pushNotificationActionPerformed', ({ notification }) => { const to = notificationTarget(notification?.data); if (to) location.assign(to); });
  if (already) return;
  const perm = await safe(() => push.checkPermissions(), { receive: 'prompt' });
  const granted = perm.receive === 'granted' || (perm.receive === 'prompt' && (await safe(() => push.requestPermissions(), {})).receive === 'granted');
  if (granted && await safe(async () => { await push.register(); return true; }, false)) sessionStorage.setItem('rh_push_registered', '1');
}

// Ruling R16: the iOS share sheet for every existing share button. WKWebView may lack navigator.share; fill it natively.
function shareSheet() {
  const share = P[N.share];
  if (!share || typeof navigator.share === 'function') return;
  navigator.share = async ({ title = '', text = '', url = '' } = {}) => { await share.share({ title, text, url, dialogTitle: title || 'Share' }); };
  navigator.canShare = () => true;
}

// Face ID failed or was cancelled: cover the page with a lock screen and offer to try again. No sign-out (a sign-out
// would bump session_version and kill the device token, Ruling R13), no navigation.
function lockScreen(retry) {
  if (document.querySelector('[data-native-lock]')) return;
  const d = document.createElement('div');
  d.setAttribute('data-native-lock', '');
  d.setAttribute('role', 'dialog');
  d.setAttribute('aria-modal', 'true');
  d.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;background:var(--paper, Canvas)';
  const b = document.createElement('button');
  b.className = 'btn'; b.type = 'button'; b.textContent = 'Unlock RankHub'; b.style.minHeight = '44px';
  b.addEventListener('click', async () => { if (await retry()) d.remove(); });
  d.append(b);
  document.body.append(d);
}

async function snapshot() {
  const file = snapshotFile(path);
  const main = document.querySelector('main');
  if (!file || !main) return;
  const project = document.querySelector('[data-cam-root]')?.dataset.project || new URLSearchParams(location.search).get('project') || (/(?:^|;\s*)rh_project=(\d+)/.exec(document.cookie) || [])[1] || '';
  const rec = snapshotRecord(path, main.outerHTML, Date.now(), project);
  rec.scope = await device.get(CACHE_KEY);
  if (!rec.scope) return;
  await safe(() => P[N.fs].writeFile({ path: file, data: JSON.stringify(rec), directory: 'DATA', encoding: 'utf8' }));
}

async function faceIdGate() {
  const on = await safe(async () => await device.get(FACEID_KEY) === '1', false);
  if (!on || sessionStorage.getItem('rh_unlocked') === '1') return;
  const tryUnlock = async () => {
    const ok = await safe(async () => { await device.unlock(); return true; }, false);
    if (ok) sessionStorage.setItem('rh_unlocked', '1');
    return ok;
  };
  // A failed unlock shows a lock screen with a retry; it never signs out.
  if (!(await tryUnlock())) lockScreen(tryUnlock);
}

function nativeCamera() {
  const btn = document.querySelector('[data-native-capture]');
  if ((!signedIn && !btn) || !P[N.fs] || !P[N.transfer]) return;
  const queue = createQueue(capacitorDeps(P, N, { token }));
  const status = document.querySelector('[data-native-queue]');
  async function show() {
    if (!status) return;
    status.textContent = queueStatus(await queue.items());
  }
  async function sync() {
    try { await queue.flush(); await show(); }
    catch { if (status) status.textContent = 'Could not read or update the saved photo queue. Try again.'; }
  }
  // Reconnecting the bundled shell often opens the job board instead of the camera.
  window.addEventListener('online', sync);
  P[N.app]?.addListener?.('resume', sync);
  P[N.network]?.addListener?.('networkStatusChange', state => { if (state.connected) sync(); });
  sync();
  if (!btn || !P[N.camera]) return;
  btn.hidden = false;
  btn.addEventListener('click', async () => {
    const meta = window.RankHubCamera?.captureMetadata();
    if (!meta) return;
    btn.disabled = true;
    try {
      const shot = await safe(() => P[N.camera].getPhoto({ source: 'CAMERA', resultType: 'base64', quality: 92, correctOrientation: true, saveToGallery: false }));
      if (!shot?.base64String) return;
      const geo = await safe(() => P[N.geo].getCurrentPosition({ enableHighAccuracy: true, timeout: 8000 }));
      await queue.add({ base64: shot.base64String, mime: `image/${shot.format === 'png' ? 'png' : 'jpeg'}`, projectId: meta.project, jobId: meta.job_id, checklistItemId: meta.checklist_item_id, stage: meta.stage, caption: meta.caption, captionSource: meta.caption_source, lat: geo?.coords?.latitude, lng: geo?.coords?.longitude, accuracy: geo?.coords?.accuracy });
      await show();
      await sync();
    } catch { if (status) status.textContent = 'Could not save this photo to the upload queue. Check device storage and try again.'; }
    finally { btn.disabled = false; }
  });
}

// Settings > Devices on the phone: the Face ID switch is handled entirely here (the server stores nothing).
// Changing Face ID (on or off) requires biometric/passcode confirmation first so an unlocked phone cannot silently disable it.
const faceToggle = document.querySelector('[data-faceid-toggle]');
if (faceToggle) {
  safe(async () => { faceToggle.checked = await device.get(FACEID_KEY) === '1'; });
  faceToggle.addEventListener('change', async () => {
    const desired = faceToggle.checked;
    const verified = await safe(async () => { await device.unlock(); return true; }, false);
    if (!verified) {
      faceToggle.checked = !desired;
      return;
    }
    if (desired) sessionStorage.setItem('rh_unlocked', '1');
    await safe(() => device.set(FACEID_KEY, desired ? '1' : '0'));
  });
}

(async () => {
  if (!window.Capacitor?.isNativePlatform?.()) return;
  const t = await token();
  if (shouldPurgeSnapshots({ path, signedIn, hasToken: !!t })) await purgeSnapshots(P[N.fs], device);
  const plan = planOnPage({ path, signedIn, hasToken: !!t, online: await online() });
  if (plan.includes('handoff')) return handoff(t);
  shareSheet();
  if (signedIn) await faceIdGate();
  if (plan.includes('issue-token')) await safe(issueToken);
  if (plan.includes('register-push')) await safe(registerPush);
  if (plan.includes('snapshot')) await safe(snapshot);
  nativeCamera();
  P[N.app]?.addListener?.('resume', async () => {
    sessionStorage.removeItem('rh_unlocked');
    if (signedIn) await faceIdGate();
  });
})();
