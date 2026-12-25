// views/mobile/boot.js — first page the iPhone app opens (copied into mobile/www by scripts/mobile-shell.mjs).
// Online: the web app (its pages carry the bridge). Offline: the last saved Today/Jobs snapshot (server HTML, scripts and
// inline handlers removed) and the native camera queue. Never an outside request while offline.
import { deviceAccess, CACHE_KEY, FACEID_KEY, PLUGIN_NAMES as N, SNAPSHOT_PATHS, snapshotFile, lastUpdatedLine, TOKEN_KEY } from './native-core.js';
import { createQueue, capacitorDeps, queueStatus } from './photo-queue.js';

const ORIGIN = '__ORIGIN__'; const START = '__START__';
const P = window.Capacitor?.Plugins || {};
const safe = async (fn, d = null) => { try { return await fn(); } catch { return d; } };
const connected = async () => safe(async () => (await P[N.network].getStatus()).connected, navigator.onLine);

function clean(html) {
  // Template content stays inert even while parsing. Keep layout and text only.
  const template = document.createElement('template');
  template.innerHTML = html;
  const doc = template.content;
  doc.querySelectorAll('script, iframe, object, embed, link, meta, base, style, input, button, select, textarea, svg, math, template').forEach(el => el.remove());
  for (const el of doc.querySelectorAll('*')) {
    for (const a of [...el.attributes]) if (!/^(class|hidden|role|aria-label|colspan|rowspan)$/.test(a.name)) el.removeAttribute(a.name);
  }
  return doc;
}

const device = deviceAccess(P);
const token = () => safe(() => device.get(TOKEN_KEY));
async function offline() {
  const main = document.querySelector('[data-shell]'); main.hidden = false;
  const retry = document.querySelector('[data-shell-retry]');
  const capture = document.querySelector('[data-shell-photo]');
  const status = document.querySelector('[data-shell-queue]');
  capture.hidden = true;
  const scope = await safe(() => device.get(CACHE_KEY));
  const locked = await safe(async () => await device.get(FACEID_KEY) === '1', true);
  if (!scope || !(await token()) || (locked && !await safe(async () => { await device.unlock(); return true; }, false))) {
    const canUnlock = scope && locked && await token();
    status.textContent = canUnlock ? 'Unlock to see saved jobs.' : 'Sign in with a connection to save jobs on this phone.';
    retry.textContent = canUnlock ? 'Unlock' : 'Try again';
    retry.onclick = () => location.reload();
    P[N.network]?.addListener?.('networkStatusChange', state => { if (state.connected) location.replace(ORIGIN + START); });
    return;
  }
  capture.hidden = false;
  let newest = null;
  for (const p of SNAPSHOT_PATHS) {
    const rec = await safe(async () => JSON.parse((await P[N.fs].readFile({ path: snapshotFile(p), directory: 'DATA', encoding: 'utf8' })).data));
    if (rec?.scope === scope && rec.path === p && typeof rec.html === 'string' && Number.isFinite(new Date(rec.savedAt).getTime()) && (!newest || rec.savedAt > newest.savedAt)) newest = rec;
  }
  if (newest) { document.querySelector('[data-snapshot]').replaceChildren(clean(newest.html)); document.querySelector('[data-updated]').textContent = lastUpdatedLine(newest.savedAt); }
  else document.querySelector('[data-shell-empty]').hidden = false;
  const queue = createQueue(capacitorDeps(P, N, { token, origin: ORIGIN }));
  let capturing = false;
  let reconnectPending = false;
  const show = async () => {
    try { status.textContent = queueStatus(await queue.items(), ''); }
    catch { status.textContent = 'The saved photo queue could not be read on this device.'; }
  };
  function reconnect() {
    if (capturing) reconnectPending = true;
    else location.replace(ORIGIN + START);
  }
  capture.addEventListener('click', async () => {
    if (capturing) return;
    capturing = true; capture.disabled = true;
    try {
      const shot = await safe(() => P[N.camera].getPhoto({ source: 'CAMERA', resultType: 'base64', quality: 92, correctOrientation: true, saveToGallery: false }));
      if (shot?.base64String) { await queue.add({ base64: shot.base64String, mime: 'image/jpeg', projectId: newest?.projectId || '', jobId: '' }); await show(); }
    } catch {
      reconnectPending = false;
      status.textContent = 'Could not save this photo. Check device storage and try again.';
    } finally {
      capturing = false; capture.disabled = false;
      if (reconnectPending && await connected()) reconnect();
    }
  });
  document.querySelector('[data-shell-retry]').addEventListener('click', async () => { if (await connected()) reconnect(); });
  P[N.network]?.addListener?.('networkStatusChange', state => { reconnectPending = state.connected; if (state.connected) reconnect(); });
  show();
}

(async () => { if (await connected()) location.replace(ORIGIN + START); else offline(); })();
