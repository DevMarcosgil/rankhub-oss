// src/field/webhooks.js — outbound field webhooks (photos lane, migration 090 field_webhooks + 116 deliveries).
// Spec 2026-10-04-companycam-parity-design.md: events photo.created, photo.tagged, comment.created, report.final;
// HMAC-SHA256 signature header X-RankHub-Signature. Reuses the CRM webhook transport (src/crm/webhooks.js):
//   - signBody: X-RankHub-Signature: sha256=<HMAC-SHA256(webhook secret, raw body) hex>
//   - postSigned: SSRF guard (http(s) only, no credentials in the URL, every DNS answer public: no private, loopback,
//     link-local / cloud metadata 169.254.0.0/16, CGNAT, multicast, ULA or IPv4-mapped private), the socket connects
//     to the address that was checked (no second lookup, no DNS rebinding), no redirects, 10 s timeout.
// Delivery runs on the job queue (field_webhook_deliver): 4 attempts (1 + retries at 1, 5 and 25 minutes), every
// attempt one field_webhook_deliveries row. Emitting never throws into the user's request: an event is queued after
// the change committed (db.after), and a queueing failure is logged and dropped.
// Management (list, add, pause, rotate secret, remove, send test, delivery log) is owner-only.
// r12 log privacy (2026-10-06): no field event carries Job Log text. photoData / commentData / reportData send ids, stage,
// caption, comment body and report title only, so a commission line ("Commission for <rep> ...: $X") never leaves in a
// webhook. Should an event ever carry log text, run it through src/field/log-privacy.js redactLogRows under the
// webhook's creator (send the redacted text unless that creator is owner/admin); test/r12-logpriv.surfaces pins this.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { enqueue, registerJob } from '../jobs.js';
import { config } from '../config.js';
import { fail, str, idOf } from '../crm/store.js';
import { checkUrl, newSecret, postSigned, backoffAfter, signBody, MAX_ATTEMPTS } from '../crm/webhooks.js';

export const FIELD_WEBHOOK_JOB = 'field_webhook_deliver';
export const FIELD_EVENTS = ['photo.created', 'photo.tagged', 'comment.created', 'report.final'];
export const EVENT_LABELS = { 'photo.created': 'Photo added', 'photo.tagged': 'Photo tagged', 'comment.created': 'Comment added', 'report.final': 'Report finalized' };
export const MAX_WEBHOOKS = 20;
export const CARRIES_LOG_TEXT = false; // r12 log privacy: see the header
export { MAX_ATTEMPTS };

const scoped = s => [s.workspaceId, s.projectId];
const jsonOf = v => { if (v == null) return null; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };
// null / [] = every event.
export const eventsOf = row => { const e = jsonOf(row?.events); return Array.isArray(e) && e.length ? e.filter(x => FIELD_EVENTS.includes(x)) : [...FIELD_EVENTS]; };
const listens = (row, event) => event === 'ping' || eventsOf(row).includes(event);

export async function requireOwner(scope, what = 'manages webhooks') {
  const me = await one('SELECT role, deactivated_at FROM users WHERE id=? AND workspace_id=?', [scope.userId ?? 0, scope.workspaceId]);
  if (!me || me.deactivated_at || me.role !== 'owner') fail(403, `Only the workspace owner ${what}.`);
}

function parseEvents(v) {
  const list = [].concat(v ?? []).flatMap(x => String(x).split(',')).map(x => x.trim()).filter(Boolean);
  const bad = list.find(x => !FIELD_EVENTS.includes(x));
  if (bad) fail(400, `Unknown event ${bad}. Use: ${FIELD_EVENTS.join(', ')}`);
  return [...new Set(list)];
}
const shape = r => ({ id: Number(r.id), name: r.name || '', url: r.url, secret: r.secret, events: eventsOf(r), all_events: !(jsonOf(r.events) || []).length, active: !!Number(r.active), created_by: r.created_by ?? null, created_at: r.created_at });

// ---------- management (owner only; the tool page checks too) ----------
export async function listWebhooks(scope) {
  await requireOwner(scope);
  return (await q('SELECT * FROM field_webhooks WHERE workspace_id=? AND project_id=? ORDER BY id LIMIT 50', scoped(scope))).map(shape);
}
export async function createWebhook(scope, input = {}) {
  await requireOwner(scope);
  const u = checkUrl(input.url);
  const name = str(input.name, { max: 80, label: 'Name' }) || u.hostname;
  const events = parseEvents(input.events);
  const n = await one('SELECT COUNT(*) AS n FROM field_webhooks WHERE workspace_id=? AND project_id=?', scoped(scope));
  if (Number(n.n) >= MAX_WEBHOOKS) fail(400, `Use up to ${MAX_WEBHOOKS} webhooks per project`);
  const r = await q('INSERT INTO field_webhooks (workspace_id, project_id, name, url, secret, events, active, created_by) VALUES (?,?,?,?,?,?,1,?)',
    [...scoped(scope), name, u.toString().slice(0, 500), newSecret(), events.length ? JSON.stringify(events) : null, scope.userId ?? null]);
  return shape(await one('SELECT * FROM field_webhooks WHERE id=?', [r.insertId]));
}
async function ownedHook(scope, id) {
  const row = await one('SELECT * FROM field_webhooks WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Webhook'), ...scoped(scope)]);
  if (!row) fail(404, 'Webhook not found');
  return row;
}
// { id, active } pauses/resumes; { id, rotate: 1 } makes a new secret; { id, events } changes the event list.
export async function setWebhook(scope, input = {}) {
  await requireOwner(scope);
  const row = await ownedHook(scope, input.id);
  if (input.rotate) await q('UPDATE field_webhooks SET secret=? WHERE id=?', [newSecret(), row.id]);
  else if (input.events !== undefined) { const ev = parseEvents(input.events); await q('UPDATE field_webhooks SET events=? WHERE id=?', [ev.length ? JSON.stringify(ev) : null, row.id]); }
  else await q('UPDATE field_webhooks SET active=? WHERE id=?', [['1', 'true', 'on', 1, true].includes(input.active) ? 1 : 0, row.id]);
  return shape(await one('SELECT * FROM field_webhooks WHERE id=?', [row.id]));
}
export async function removeWebhook(scope, input = {}) {
  await requireOwner(scope);
  const row = await ownedHook(scope, input.id);
  await q('DELETE FROM field_webhooks WHERE id=?', [row.id]);
  return { id: Number(row.id), removed: true };
}
export async function recentDeliveries(scope, limit = 50) {
  await requireOwner(scope);
  const n = Math.max(1, Math.min(200, Number(limit) || 50));
  const rows = await q(`SELECT d.id, d.webhook_id, w.name AS webhook, d.delivery_key, d.event, d.attempt, d.status, d.status_code, d.ms, d.error, d.request_headers, d.created_at
    FROM field_webhook_deliveries d LEFT JOIN field_webhooks w ON w.id=d.webhook_id WHERE d.workspace_id=? AND d.project_id=? ORDER BY d.id DESC LIMIT ${n}`, scoped(scope));
  return rows.map(r => ({ ...r, request_headers: jsonOf(r.request_headers) })); // BUG-055
}

// r11 photos (BUG-055): the headers a delivery sends, exactly as postSigned (src/crm/webhooks.js) builds them, so the
// delivery log can show them. The signature is an HMAC of the body; the webhook secret itself is never stored here.
export function sentHeaders({ secret, body, deliveryKey = '', event = '' }) {
  const b = String(body ?? '');
  return { 'content-type': 'application/json', 'user-agent': 'RankHub-Webhooks/1', 'x-rankhub-signature': signBody(secret, b), 'x-rankhub-delivery': deliveryKey, 'x-rankhub-event': event, 'content-length': String(Buffer.byteLength(b)) };
}

// ---------- emitting ----------
export const deliveryKey = () => `fw_${crypto.randomBytes(12).toString('hex')}`;
export function eventBody({ event, key, projectId, data, at = new Date() }) {
  return JSON.stringify({ id: key, event, created_at: at.toISOString(), project_id: Number(projectId), data: data ?? {} });
}
async function queue(scope, hook, event, data) {
  const key = deliveryKey();
  const body = eventBody({ event, key, projectId: scope.projectId, data });
  await enqueue(FIELD_WEBHOOK_JOB, { key, webhookId: Number(hook.id), event, body, attempt: 1, projectId: scope.projectId }, { workspaceId: scope.workspaceId });
  return key;
}
// Queues one delivery per active webhook of the project that listens for `event`. Never throws; returns the count.
export async function emitFieldEvent(scope, event, data, { log = (...a) => console.warn(...a) } = {}) {
  try {
    if (!FIELD_EVENTS.includes(event)) return 0;
    const hooks = await q('SELECT id, events FROM field_webhooks WHERE workspace_id=? AND project_id=? AND active=1 LIMIT 50', scoped(scope));
    let n = 0;
    for (const h of hooks) if (listens(h, event)) { await queue(scope, h, event, data); n++; }
    return n;
  } catch (e) {
    log(`field webhook ${event} not queued: ${e.message}`);
    return 0;
  }
}
// After the change commits: inside tx() use db.after (tx awaits it after commit; emitFieldEvent never throws),
// outside a transaction it runs now and the returned promise may be ignored.
export function emitAfter(db, scope, event, data) {
  const run = () => emitFieldEvent(scope, event, data);
  if (db && typeof db.after === 'function') { db.after(run); return null; }
  return run();
}
export async function sendTest(scope, input = {}) {
  await requireOwner(scope);
  const row = await ownedHook(scope, input.id);
  const key = await queue(scope, row, 'ping', { message: 'Test delivery from RankHub. No action needed.' });
  return { id: Number(row.id), delivery_key: key };
}

// The data each event carries: ids, stage, caption and links. No GPS, no money, no customer contact details.
const link = p => `${config.appUrl}${p}`;
export const photoData = p => ({ photo: { id: Number(p.id), job_id: p.job_id == null ? null : Number(p.job_id), kind: p.kind, stage: p.stage, taken_at: p.taken_at, caption: p.caption || '', url: link(`/field/photo?project=${p.project_id}&id=${p.id}`) } });
export const commentData = c => ({ comment: { id: Number(c.id), photo_id: Number(c.photo_id), job_id: c.job_id == null ? null : Number(c.job_id), body: c.body, created_at: c.created_at } });
export const reportData = r => ({ report: { id: Number(r.id), job_id: r.job_id == null ? null : Number(r.job_id), kind: r.kind, title: r.title, for_date: r.for_date, public_url: r.public_token ? link(`/r/${r.public_token}`) : null } });

// ---------- delivery job ----------
// payload: { key, webhookId, event, body (string), attempt, projectId }
export async function deliver(job, { post = postSigned } = {}) {
  const p = job.payload || {};
  const attempt = Math.max(1, Number(p.attempt) || 1);
  const hook = await one('SELECT * FROM field_webhooks WHERE id=? AND workspace_id=?', [Number(p.webhookId) || 0, job.workspace_id]);
  const log = (r, status, headers = null) => q('INSERT IGNORE INTO field_webhook_deliveries (workspace_id, project_id, webhook_id, delivery_key, event, attempt, status, status_code, ms, error, request_headers) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [job.workspace_id, hook?.project_id ?? (Number(p.projectId) || 0), Number(p.webhookId) || 0, String(p.key || '').slice(0, 80), String(p.event || '').slice(0, 48), attempt, status, r.statusCode ?? null, r.ms ?? null, String(r.error || '').slice(0, 500), headers ? JSON.stringify(headers) : null]);
  if (!hook || !Number(hook.active)) { await log({ error: hook ? 'Webhook is paused' : 'Webhook was removed' }, 'skipped'); return { done: true, result: { skipped: true } }; }
  const send = { url: hook.url, secret: hook.secret, body: String(p.body || '{}'), deliveryKey: String(p.key || ''), event: String(p.event || '') };
  const r = await post(send);
  const wait = r.ok ? null : backoffAfter(attempt);
  await log(r, r.ok ? 'ok' : wait ? 'retrying' : 'failed', sentHeaders(send)); // BUG-055: what was sent, secret never stored
  if (r.ok || wait == null) return { done: true, result: { ok: !!r.ok, attempt, statusCode: r.statusCode ?? null } };
  const next = new Date(Date.now() + wait * 1000).toISOString().slice(0, 19).replace('T', ' ');
  return { done: false, next, payload: { ...p, attempt: attempt + 1 } };
}
registerJob(FIELD_WEBHOOK_JOB, (job) => deliver(job));
