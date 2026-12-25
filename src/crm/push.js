// Phone/browser push notifications (Web Push, RFC 8030/8291/8292), migration 127.
//
// Every in-app notification (crm_notifications row, written by notify() in ./notifications.js or by the Field report
// alerts in src/field/reports.js) also queues ONE job 'push/deliver' with the new row ids. The job sends a short
// title/body and a link (/crm/notifications/<id>/open, which marks it read and follows the in-app link) to every
// device the recipient enabled push on, unless that user switched push to quiet.
//
// Rules checked again at send time, as the recipient:
//  - money: a user without money.view gets every $ amount masked (team.maskMoneyText), the same as the in-app row.
//  - assigned-only: a notification whose link names a field job the user may not see (jobs.assigned_only roles,
//    src/field/job-access.js) is not pushed.
//  - quiet (push_prefs.quiet=1): nothing is pushed; the in-app row is untouched.
// A 404/410 from the push service means the subscription is gone: the row is deleted. Other failures are recorded on
// the row (failures, last_error) and the job does not retry (a push is best effort; the in-app row is the record).
//
// VAPID keys: generated on first use and stored in push_vapid (one row), the private key sealed with
// CONNECTOR_ENCRYPTION_KEY (src/vault.js). No environment variable. subject = config.appUrl.
//
// Transport: the unmodified npm package web-push (MPL-2.0, see THIRD_PARTY_NOTICES.md). Tests swap it with
// setPushTransport() so no push service is ever called.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { seal, unseal } from '../vault.js';
import { registerJob, enqueue } from '../jobs.js';
import { can as teamCan, maskMoneyText } from '../field/team.js';
import { canSeeJob } from '../field/job-access.js';
import { sendApns, buildPayload, validDeviceToken } from '../integrations/apns.js';
import { getApnsConfig } from '../integrations/apns-config.js';
import { sendFcm, validFcmToken } from '../integrations/fcm.js';
import { getFcmConfig } from '../integrations/fcm-config.js';
import { offByDefault } from './comm-rules.js';

export const PUSH_JOB = 'push/deliver';
const BINDING = 'push_vapid:1';

// ---------- transport ----------
async function webPushTransport(subscription, payload, { publicKey, privateKey, subject, ttl = 86400, topic } = {}) {
  const webpush = (await import('web-push')).default;
  try {
    const r = await webpush.sendNotification(subscription, payload, { vapidDetails: { subject, publicKey, privateKey }, TTL: ttl, urgency: 'normal', ...(topic ? { topic } : {}), timeout: 10000 });
    return { statusCode: r.statusCode };
  } catch (e) {
    if (e && typeof e.statusCode === 'number') return { statusCode: e.statusCode, error: String(e.body || e.message || '').slice(0, 200) };
    return { statusCode: 0, error: String(e?.message || e).slice(0, 200) };
  }
}
let transport = webPushTransport;
export function setPushTransport(fn) { transport = fn || webPushTransport; }

// ---------- VAPID keys ----------
let keyCache = null;
export function resetPushKeyCache() { keyCache = null; }
function generateKeys() {
  // P-256 key pair, encoded the way the Push API and web-push expect: public = uncompressed point (65 bytes),
  // private = the 32-byte scalar, both base64url.
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: ecdh.getPublicKey().toString('base64url'), privateKey: ecdh.getPrivateKey().toString('base64url') };
}
export async function vapidKeys() {
  if (keyCache) return keyCache;
  let row = await one('SELECT public_key, private_sealed FROM push_vapid WHERE id=1');
  if (!row) {
    const k = generateKeys();
    // INSERT IGNORE: two processes racing on the first use keep exactly one pair; both then read the winner.
    await q('INSERT IGNORE INTO push_vapid (id, public_key, private_sealed) VALUES (1, ?, ?)', [k.publicKey, JSON.stringify(seal({ privateKey: k.privateKey }, BINDING))]);
    row = await one('SELECT public_key, private_sealed FROM push_vapid WHERE id=1');
  }
  const { privateKey } = unseal(row.private_sealed, BINDING);
  keyCache = { publicKey: row.public_key, privateKey, subject: config.appUrl };
  return keyCache;
}
export async function publicKey() { return (await vapidKeys()).publicKey; }

// ---------- subscriptions ----------
// Only the browser push services: the server POSTs to the endpoint, so an arbitrary URL would be a server-side
// request to anywhere. https only, no port, host on one of these suffixes.
const PUSH_HOSTS = ['fcm.googleapis.com', 'android.googleapis.com', 'push.services.mozilla.com', 'notify.windows.com', 'push.apple.com'];
export function validEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 1024) return false;
  let u; try { u = new URL(endpoint); } catch { return false; }
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return false;
  const h = u.hostname.toLowerCase();
  return PUSH_HOSTS.some((s) => h === s || h.endsWith(`.${s}`));
}
const B64URL = /^[A-Za-z0-9_-]+={0,2}$/;
const hashOf = (endpoint) => crypto.createHash('sha256').update(endpoint).digest('hex');
const scopeOf = (user) => ({ workspaceId: Number(user.workspaceId), userId: Number(user.userId) });
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

export class PushError extends Error { constructor(status, message) { super(message); this.statusCode = status; this.push = true; } }

export async function subscribe(user, input = {}) {
  const s = scopeOf(user);
  const sub = input.subscription && typeof input.subscription === 'object' ? input.subscription : input;
  const endpoint = sub?.endpoint; const p256dh = sub?.keys?.p256dh; const auth = sub?.keys?.auth;
  if (!validEndpoint(endpoint)) throw new PushError(400, 'That push endpoint is not a browser push service.');
  if (typeof p256dh !== 'string' || !B64URL.test(p256dh) || p256dh.length < 80 || p256dh.length > 120) throw new PushError(400, 'Missing or invalid p256dh key.');
  if (typeof auth !== 'string' || !B64URL.test(auth) || auth.length < 16 || auth.length > 64) throw new PushError(400, 'Missing or invalid auth key.');
  const label = clean(input.label, 120) || null;
  const h = hashOf(endpoint);
  const count = Number((await one('SELECT COUNT(*) AS n FROM push_subscriptions WHERE workspace_id=? AND user_id=? AND endpoint_hash<>?', [s.workspaceId, s.userId, h])).n);
  if (count >= 20) throw new PushError(409, 'Twenty devices already get push for you. Remove one first.');
  // Same browser, other login (or other workspace): the row moves to this user; a browser has one subscription.
  await q(`INSERT INTO push_subscriptions (workspace_id, user_id, endpoint, endpoint_hash, p256dh, auth, label, last_seen_at) VALUES (?,?,?,?,?,?,?,NOW())
    ON DUPLICATE KEY UPDATE workspace_id=VALUES(workspace_id), user_id=VALUES(user_id), endpoint=VALUES(endpoint), p256dh=VALUES(p256dh), auth=VALUES(auth), label=COALESCE(VALUES(label), label), last_seen_at=NOW(), failures=0, last_error=NULL`,
  [s.workspaceId, s.userId, endpoint, h, p256dh, auth, label]);
  const row = await one('SELECT id FROM push_subscriptions WHERE endpoint_hash=?', [h]);
  return { id: Number(row.id), subscribed: true };
}
export async function unsubscribe(user, { endpoint, id } = {}) {
  const s = scopeOf(user);
  if (typeof endpoint === 'string' && endpoint) return { removed: (await q('DELETE FROM push_subscriptions WHERE endpoint_hash=? AND workspace_id=? AND user_id=?', [hashOf(endpoint), s.workspaceId, s.userId])).affectedRows };
  const n = Number(id);
  if (!Number.isSafeInteger(n) || n <= 0) return { removed: 0 };
  return { removed: (await q('DELETE FROM push_subscriptions WHERE id=? AND workspace_id=? AND user_id=?', [n, s.workspaceId, s.userId])).affectedRows };
}
// Device list for /account: label and dates only (never the endpoint or keys).
export async function listDevices(user) {
  const s = scopeOf(user);
  return (await q('SELECT id, label, created_at, last_seen_at, last_sent_at, last_error, endpoint FROM push_subscriptions WHERE workspace_id=? AND user_id=? ORDER BY id', [s.workspaceId, s.userId]))
    .map((r) => ({ id: Number(r.id), label: r.label || 'Browser', service: serviceName(r.endpoint), created_at: r.created_at, last_seen_at: r.last_seen_at, last_sent_at: r.last_sent_at, last_error: r.last_error, endpoint_hash: hashOf(r.endpoint) }));
}
function serviceName(endpoint) {
  try {
    const h = new URL(endpoint).hostname;
    if (/googleapis\.com$/.test(h)) return 'Chrome / Android';
    if (/mozilla\.com$/.test(h)) return 'Firefox';
    if (/apple\.com$/.test(h)) return 'Safari / iPhone';
    if (/windows\.com$/.test(h)) return 'Edge / Windows';
  } catch { /* fall through */ }
  return 'Browser';
}
export async function isQuiet(user) {
  const s = scopeOf(user);
  return !!(await one('SELECT quiet FROM push_prefs WHERE user_id=? AND workspace_id=?', [s.userId, s.workspaceId]))?.quiet;
}
export async function setQuiet(user, quiet) {
  const s = scopeOf(user);
  const last = Array.isArray(quiet) ? quiet[quiet.length - 1] : quiet; // form: hidden 0 then the checkbox's 1
  const v = ['1', 'on', 'true', true, 1].includes(last) ? 1 : 0;
  await q('INSERT INTO push_prefs (user_id, workspace_id, quiet) VALUES (?,?,?) ON DUPLICATE KEY UPDATE quiet=VALUES(quiet)', [s.userId, s.workspaceId, v]);
  return { quiet: !!v };
}

// ---------- app devices (iPhone APNs, migration 262; Android FCM, migration 920) ----------
// The app registers its push token after the user allows notifications (public/native-bridge.js) and says which
// platform it is: the bridge is shared, and an Android token sent through the iOS rules would be refused (it is not
// hex) — or worse, lowercased (FCM tokens are case-sensitive; APNs hex is not). token is unique: the same phone
// signed in as someone else moves to that person (Review Focus 4). Never listed back.
const APP_ENVS = new Set(['production', 'sandbox']);
export async function registerAppDevice(user, input = {}, { deviceTokenId = null } = {}) {
  const s = scopeOf(user);
  const platform = input.platform === 'android' ? 'android' : 'ios';
  const raw = String(input.token || '').trim();
  const token = platform === 'android' ? raw : raw.toLowerCase();
  if (platform === 'android' ? !validFcmToken(token) : !validDeviceToken(token)) throw new PushError(400, platform === 'android' ? 'That is not an Android push token.' : 'That is not an iPhone push token.');
  const env = APP_ENVS.has(input.environment) ? input.environment : 'production';
  const version = clean(input.app_version, 20) || null;
  const count = Number((await one('SELECT COUNT(*) AS n FROM push_devices WHERE workspace_id=? AND user_id=? AND token<>?', [s.workspaceId, s.userId, token])).n);
  if (count >= 20) throw new PushError(409, 'Twenty phones already get push for you. Remove one first.');
  await q(`INSERT INTO push_devices (workspace_id, user_id, platform, token, environment, app_version, device_token_id, last_seen_at) VALUES (?,?,?,?,?,?,?,NOW())
    ON DUPLICATE KEY UPDATE workspace_id=VALUES(workspace_id), user_id=VALUES(user_id), platform=VALUES(platform), environment=VALUES(environment), app_version=VALUES(app_version), device_token_id=VALUES(device_token_id), last_seen_at=NOW(), failures=0, last_error=NULL`,
  [s.workspaceId, s.userId, platform, token, env, version, deviceTokenId ? Number(deviceTokenId) : null]);
  return { id: Number((await one('SELECT id FROM push_devices WHERE token=? AND workspace_id=?', [token, s.workspaceId])).id), registered: true };
}
export async function removeAppDevice(user, { token, id } = {}) {
  const s = scopeOf(user);
  // FCM tokens are case-sensitive, APNs tokens are stored lowercased: match the token as sent, or lowercased.
  if (typeof token === 'string' && token) return { removed: (await q('DELETE FROM push_devices WHERE (token=? OR token=?) AND workspace_id=? AND user_id=?', [token.trim(), token.trim().toLowerCase(), s.workspaceId, s.userId])).affectedRows };
  const n = Number(id);
  if (!Number.isSafeInteger(n) || n <= 0) return { removed: 0 };
  return { removed: (await q('DELETE FROM push_devices WHERE id=? AND workspace_id=? AND user_id=?', [n, s.workspaceId, s.userId])).affectedRows };
}
export async function listAppDevices(user) {
  const s = scopeOf(user);
  return (await q('SELECT id, platform, app_version, environment, created_at, last_seen_at, last_sent_at, last_error FROM push_devices WHERE workspace_id=? AND user_id=? ORDER BY id', [s.workspaceId, s.userId]))
    .map((r) => ({ ...r, id: Number(r.id) }));
}

// ---------- queueing (called by notify() and the report alerts) ----------
// Only when one of the recipients has a device, so a workspace without push adds no jobs. Never throws: a push
// problem must not break the notification that was just written.
export async function queuePush(workspaceId, notificationIds) {
  try {
    const ids = [...new Set((notificationIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
    if (!ids.length) return null;
    const has = await one(`SELECT 1 AS y FROM crm_notifications n WHERE n.id IN (${ids.map(() => '?').join(',')}) AND (
      EXISTS (SELECT 1 FROM push_subscriptions s WHERE s.user_id=n.user_id AND s.workspace_id=n.workspace_id)
      OR EXISTS (SELECT 1 FROM push_devices d WHERE d.user_id=n.user_id AND d.workspace_id=n.workspace_id)) LIMIT 1`, ids);
    if (!has) return null;
    return await enqueue(PUSH_JOB, { notification_ids: ids }, { workspaceId: Number(workspaceId) || null });
  } catch (e) { console.error('push queue failed:', e.message); return null; }
}

// ---------- delivery ----------
// The field job a notification links to, if any (/field/job?...&job=<id>, or any /field/ link with job=<id>).
export function linkedJobId(url) {
  if (typeof url !== 'string' || !url.startsWith('/field/')) return null;
  try { const v = new URL(url, 'https://x.invalid').searchParams.get('job'); const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; } catch { return null; }
}
// The payload one user sees: short, masked for a role without money.view.
export async function payloadFor(n) {
  const scope = { workspaceId: Number(n.workspace_id), projectId: n.project_id == null ? null : Number(n.project_id), userId: Number(n.user_id) };
  const jobId = linkedJobId(n.url);
  if (jobId && !(await canSeeJob(scope, jobId).catch(() => false))) return null;
  const moneyOk = await teamCan(scope, 'money.view').catch(() => false);
  const m = (s) => (moneyOk ? String(s ?? '') : maskMoneyText(s));
  return {
    title: clean(m(n.title), 120) || 'RankHub',
    body: clean(m(n.body), 240),
    url: `/crm/notifications/${Number(n.id)}/open`,
    tag: `rh-n-${Number(n.id)}`,
  };
}
async function sendTo(subs, payload, keys) {
  const out = { sent: 0, removed: 0, failed: 0 };
  const data = JSON.stringify(payload);
  for (const s of subs) {
    const r = await transport({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, data, { ...keys, topic: payload.tag?.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) }).catch((e) => ({ statusCode: 0, error: String(e?.message || e) }));
    const code = Number(r?.statusCode) || 0;
    if (code >= 200 && code < 300) { out.sent++; await q('UPDATE push_subscriptions SET last_sent_at=NOW(), failures=0, last_error=NULL WHERE id=?', [s.id]); }
    else if (code === 404 || code === 410) { out.removed++; await q('DELETE FROM push_subscriptions WHERE id=?', [s.id]); }
    else { out.failed++; await q('UPDATE push_subscriptions SET failures=failures+1, last_error=? WHERE id=?', [clean(`HTTP ${code || 'error'} ${r?.error || ''}`, 255), s.id]); }
  }
  return out;
}
// App devices (migration 262 + 920). Same masked payload as Web Push, split by platform: iOS rows go through
// APNs, Android rows through FCM, each behind its own operator config. No key yet: each phone records why,
// nothing is sent.
async function sendToApps(devices, payload) {
  const out = { sent: 0, removed: 0, failed: 0 };
  const add = (r) => { out.sent += r.sent; out.removed += r.removed; out.failed += r.failed; };
  const ios = devices.filter((d) => d.platform !== 'android');
  const android = devices.filter((d) => d.platform === 'android');
  if (ios.length) add(await sendToIos(ios, payload));
  if (android.length) add(await sendToAndroid(android, payload));
  return out;
}
async function sendToIos(devices, payload) {
  const out = { sent: 0, removed: 0, failed: 0 };
  const cfg = await getApnsConfig().catch(() => null);
  if (!cfg) {
    for (const d of devices) await q("UPDATE push_devices SET failures=failures+1, last_error='APNs key not set (Account > Devices)' WHERE id=? AND workspace_id=?", [d.id, d.workspace_id]);
    out.failed += devices.length;
    return out;
  }
  const body = buildPayload(payload);
  for (const d of devices) {
    const r = await sendApns(d, body, cfg, { collapseId: payload.tag });
    if (r.status >= 200 && r.status < 300) { out.sent++; await q('UPDATE push_devices SET last_sent_at=NOW(), failures=0, last_error=NULL WHERE id=? AND workspace_id=?', [d.id, d.workspace_id]); }
    else if (r.remove) { out.removed++; await q('DELETE FROM push_devices WHERE id=? AND workspace_id=?', [d.id, d.workspace_id]); }
    else { out.failed++; await q('UPDATE push_devices SET failures=failures+1, last_error=? WHERE id=? AND workspace_id=?', [clean(`APNs ${r.status || 'error'} ${r.reason}`, 255), d.id, d.workspace_id]); }
  }
  return out;
}
async function sendToAndroid(devices, payload) {
  const out = { sent: 0, removed: 0, failed: 0 };
  const cfg = await getFcmConfig().catch(() => null);
  if (!cfg) {
    for (const d of devices) await q("UPDATE push_devices SET failures=failures+1, last_error='FCM service account not set (Account > Devices)' WHERE id=? AND workspace_id=?", [d.id, d.workspace_id]);
    out.failed += devices.length;
    return out;
  }
  for (const d of devices) {
    const r = await sendFcm(d, payload, cfg, { collapseKey: payload.tag });
    if (r.status >= 200 && r.status < 300) { out.sent++; await q('UPDATE push_devices SET last_sent_at=NOW(), failures=0, last_error=NULL WHERE id=? AND workspace_id=?', [d.id, d.workspace_id]); }
    else if (r.remove) { out.removed++; await q('DELETE FROM push_devices WHERE id=? AND workspace_id=?', [d.id, d.workspace_id]); }
    else { out.failed++; await q('UPDATE push_devices SET failures=failures+1, last_error=? WHERE id=? AND workspace_id=?', [clean(`FCM ${r.status || 'error'} ${r.reason}`, 255), d.id, d.workspace_id]); }
  }
  return out;
}
const appDevicesOf = (workspaceId, userId) => q('SELECT id, workspace_id, platform, token, environment FROM push_devices WHERE workspace_id=? AND user_id=? ORDER BY id LIMIT 20', [workspaceId, userId]);
export async function deliver(notificationIds) {
  const ids = [...new Set((notificationIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 500);
  const out = { notifications: ids.length, sent: 0, removed: 0, failed: 0, skipped: 0 };
  if (!ids.length) return out;
  const rows = await q(`SELECT id, workspace_id, project_id, user_id, kind, title, body, url, read_at FROM crm_notifications WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, ids);
  let keys = null;
  for (const n of rows) {
    if (n.user_id == null || n.read_at) { out.skipped++; continue; }
    const user = { workspaceId: n.workspace_id, userId: n.user_id };
    const active = await one('SELECT deactivated_at FROM users WHERE id=? AND workspace_id=?', [n.user_id, n.workspace_id]);
    if (!active || active.deactivated_at) { out.skipped++; continue; }
    if (await isQuiet(user)) { out.skipped++; continue; }
    // 262: the Phone switch for this kind. An explicit choice wins; with none, the kind's default (off for the five iPhone-app kinds).
    const pref = await one('SELECT push FROM crm_notification_prefs WHERE workspace_id=? AND user_id=? AND kind=?', [n.workspace_id, n.user_id, n.kind]).catch(() => null);
    if (pref && pref.push != null ? !Number(pref.push) : offByDefault(n.kind)) { out.skipped++; continue; }
    const subs = await q('SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE workspace_id=? AND user_id=? ORDER BY id LIMIT 20', [n.workspace_id, n.user_id]);
    const apps = await appDevicesOf(n.workspace_id, n.user_id);
    if (!subs.length && !apps.length) { out.skipped++; continue; }
    const payload = await payloadFor(n);
    if (!payload) { out.skipped++; continue; }
    const add = (r) => { out.sent += r.sent; out.removed += r.removed; out.failed += r.failed; };
    if (subs.length) { keys = keys || await vapidKeys(); add(await sendTo(subs, payload, keys)); }
    if (apps.length) add(await sendToApps(apps, payload));
  }
  return out;
}
// "Send a test" on /account: straight to this user's devices (quiet does not apply to a test the user asked for).
export async function sendTest(user) {
  const s = scopeOf(user);
  const subs = await q('SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE workspace_id=? AND user_id=? ORDER BY id LIMIT 20', [s.workspaceId, s.userId]);
  const apps = await appDevicesOf(s.workspaceId, s.userId);
  if (!subs.length && !apps.length) return { devices: 0, sent: 0, removed: 0, failed: 0 };
  const payload = { title: 'RankHub test notification', body: 'Push notifications work on this device.', url: '/account#push', tag: 'rh-test' };
  const out = { devices: subs.length + apps.length, sent: 0, removed: 0, failed: 0 };
  const add = (r) => { out.sent += r.sent; out.removed += r.removed; out.failed += r.failed; };
  if (subs.length) add(await sendTo(subs, payload, await vapidKeys()));
  if (apps.length) add(await sendToApps(apps, payload));
  return out;
}

registerJob(PUSH_JOB, async (job) => ({ done: true, result: await deliver(job.payload?.notification_ids) }));
