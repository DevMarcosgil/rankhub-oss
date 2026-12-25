// src/memberships/push.js - web push for member portal notices (GHL parity W8.4 GHL-230, Batch P).
// Off unless CRM_MEMBERS_PUSH=1. A member subscribes a browser from their portal page; the subscription is stored per
// member (endpoint hashed for the unique key, the full endpoint kept to send to). When members.notify() writes a notice
// it also queues ONE 'member-push/deliver' job with the member id and the notice words; the job sends to every device
// the member enabled, with the notice href as the deep link (the member's service worker resolves it against its own
// scope, which carries the member's link - no token is ever stored here). VAPID keys are the install's own, from
// src/crm/push.js (generated once, sealed). A 404/410 from the push service deletes the subscription. Tests swap the
// transport with setMemberPushTransport() so no push service is ever called.
import crypto from 'node:crypto';
import { q } from '../db.js';
import { config } from '../config.js';
import { registerJob, enqueue } from '../jobs.js';
import { vapidKeys } from '../crm/push.js';
import { bad, clip } from './util.js';

export const MEMBER_PUSH_JOB = 'member-push/deliver';
export const pushOn = () => config.crm.membersPush === true;
const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

let transport = null;
export function setMemberPushTransport(fn) { transport = fn || null; }
async function webPushTransport(subscription, payload, keys) {
  const webpush = (await import('web-push')).default;
  try {
    const r = await webpush.sendNotification(subscription, payload, { vapidDetails: { subject: config.appUrl, publicKey: keys.publicKey, privateKey: keys.privateKey }, TTL: 86400, urgency: 'normal', timeout: 10000 });
    return { statusCode: r.statusCode };
  } catch (e) { return { statusCode: e.statusCode || 0, error: String(e.message || e).slice(0, 120) }; }
}

export async function subscribePush(scope, member, input = {}) {
  if (!pushOn()) bad('Member push is not turned on for this install.', 403);
  const endpoint = String(input.endpoint || '');
  let u; try { u = new URL(endpoint); } catch { bad('That push address is not valid'); }
  if (u.protocol !== 'https:' || endpoint.length > 1000) bad('That push address is not valid');
  const p256dh = clip(input.p256dh, 200, 'Push key', { min: 1 });
  const auth = clip(input.auth, 100, 'Push key', { min: 1 });
  await q(`INSERT INTO mem_push_subscriptions (workspace_id, project_id, member_id, endpoint_hash, endpoint, p256dh, auth, user_agent) VALUES (?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE endpoint=VALUES(endpoint), p256dh=VALUES(p256dh), auth=VALUES(auth), user_agent=VALUES(user_agent)`,
  [scope.workspaceId, scope.projectId, member.id, hash(endpoint), endpoint, p256dh, auth, clip(input.user_agent, 200, 'Browser') || null]);
  return { subscribed: true };
}
export async function unsubscribePush(scope, member, input = {}) {
  if (!pushOn()) bad('Member push is not turned on for this install.', 403);
  const r = await q('DELETE FROM mem_push_subscriptions WHERE member_id=? AND workspace_id=? AND project_id=? AND endpoint_hash=?', [member.id, scope.workspaceId, scope.projectId, hash(String(input.endpoint || ''))]);
  return { removed: Number(r.affectedRows || 0) };
}
export const pushDevices = (scope, memberId) => q('SELECT id, endpoint, p256dh, auth FROM mem_push_subscriptions WHERE member_id=? AND workspace_id=? AND project_id=?', [memberId, scope.workspaceId, scope.projectId]);

// Called by members.notify() inside its transaction when the flag is on: one job per notice, best effort.
export async function queueMemberPush(scope, memberId, { title, body = '', href = '' }) {
  if (!pushOn()) return false;
  const devices = await pushDevices(scope, memberId);
  if (!devices.length) return false;
  await enqueue(MEMBER_PUSH_JOB, { workspaceId: scope.workspaceId, projectId: scope.projectId, member_id: Number(memberId), title: String(title).slice(0, 160), body: String(body || '').slice(0, 300), href: String(href || '').slice(0, 200) }, { workspaceId: scope.workspaceId });
  return true;
}

export async function deliverMemberPush(payload) {
  const scope = { workspaceId: Number(payload.workspaceId), projectId: Number(payload.projectId) };
  const devices = await pushDevices(scope, Number(payload.member_id));
  if (!devices.length) return { sent: 0, gone: 0 };
  const keys = await vapidKeys();
  const send = transport || webPushTransport;
  const body = JSON.stringify({ title: String(payload.title || 'Notice'), body: String(payload.body || ''), href: String(payload.href || '') });
  let sent = 0; let gone = 0;
  for (const d of devices) {
    const r = await send({ endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } }, body, keys);
    if (r.statusCode === 404 || r.statusCode === 410) { await q('DELETE FROM mem_push_subscriptions WHERE id=? AND workspace_id=?', [d.id, scope.workspaceId]); gone++; }
    else if (r.statusCode >= 200 && r.statusCode < 300) sent++;
  }
  return { sent, gone };
}
registerJob(MEMBER_PUSH_JOB, async (job) => ({ done: true, result: await deliverMemberPush(job.payload || {}) }));

// The service worker the member page registers (scope: the member's own portal path). A push shows a notification; a
// click opens the notice href resolved against the worker's scope, which is the member's own portal address.
export const serviceWorkerJs = () => `self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch { d = {}; }
  event.waitUntil(self.registration.showNotification(String(d.title || 'Notice').slice(0, 120), { body: String(d.body || '').slice(0, 240), data: { href: String(d.href || '') } }));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const href = (event.notification.data || {}).href || '';
  const url = href ? new URL(href.replace(/^\\//, ''), self.registration.scope).href : self.registration.scope;
  event.waitUntil(clients.openWindow(url));
});
`;
// The small page script: asks, subscribes this browser, and registers the worker. Served only with the flag on.
export const pushPageJs = (base) => `(async () => {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !window.isSecureContext) return;
  const panel = document.getElementById('rh-push'); if (!panel) return;
  panel.hidden = false;
  const reg = await navigator.serviceWorker.register('${base}/sw.js');
  const btn = document.getElementById('rh-push-btn');
  const show = async () => { const sub = await reg.pushManager.getSubscription(); btn.textContent = sub ? 'Turn off notices on this device' : 'Get notices on this device'; btn.dataset.on = sub ? '1' : ''; };
  btn.addEventListener('click', async () => {
    const csrf = document.querySelector('input[name=_csrf]')?.value || '';
    if (btn.dataset.on) {
      const sub = await reg.pushManager.getSubscription();
      if (sub) { await fetch('${base}/push/unsubscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ _csrf: csrf, endpoint: sub.endpoint }) }); await sub.unsubscribe(); }
    } else {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') return;
      const key = await (await fetch('${base}/push/key')).json();
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(atob(key.key.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (key.key.length % 4)) % 4)), (c) => c.charCodeAt(0)) });
      const j = sub.toJSON();
      await fetch('${base}/push/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ _csrf: csrf, endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, user_agent: navigator.userAgent }) });
    }
    show();
  });
  show();
})();
`;
export const pushPublicKey = async () => (await vapidKeys()).publicKey;
