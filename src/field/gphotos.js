// src/field/gphotos.js
// Google Photos -> RankHub (photo-inbox, 2026-10-23). Uses the Google Photos Picker API, the only way a third-party app
// may read a user's Google Photos since 2025-04-01: the user picks photos in Google's own picker window, then we copy
// exactly those items. Scope: photospicker.mediaitems.readonly, nothing else; asked per user (like the Field calendar
// sync), never merged into the workspace Google connector.
// Flow:
//   1. startSession   POST /v1/sessions -> pickerUri. The page opens it (with /autoclose) in a new tab or window.
//   2. pollSession    GET /v1/sessions/{id} until mediaItemsSet; then GET /v1/mediaItems (all pages) records the picked
//                     items (field_gphotos_items) and queues the import job.
//   3. runImport      the job (field/gphotos-import) downloads each item (baseUrl=d photo, =dv video; the bytes are
//                     checked by the same type/size rules as an upload), stores it through photo-ingest.storeOriginal
//                     into the session's folder (unfiled) or straight onto the session's job, a few items per run.
//                     Base URLs live 60 minutes, so each run lists the items again for fresh URLs.
//                     When every item is done or failed, the Google session is deleted.
// Google strips the location from =d downloads, so imported photos carry the time taken (createTime) but no GPS.
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { q, one } from '../db.js';
import { seal, unseal } from '../vault.js';
import { config } from '../config.js';
import { enqueue, registerJob } from '../jobs.js';
import * as google from '../integrations/google.js';
import * as inbox from './photo-inbox.js';
import { SNIFF, saveTemp, storeOriginal, limitFor, MAX_THUMB } from './photo-ingest.js';
import { stripMetadata } from './exif-strip.js';

export const PICKER_SCOPE = 'https://www.googleapis.com/auth/photospicker.mediaitems.readonly';
export const IMPORT_JOB = 'field/gphotos-import';
export const PICKER_API = 'https://photospicker.googleapis.com/v1';
export const MAX_ITEMS = 2000; // the Picker's own per-session cap
export const ITEMS_PER_RUN = 25;
export const MAX_RUNS = 400; // a session that still has queued items after this many runs gives up on them
export const deps = { http: (...a) => fetch(...a) };

const crmFail = (status, message, extra = {}) => { throw Object.assign(new Error(message), { crm: true, statusCode: status, ...extra }); };
const bind = (workspaceId, userId) => `${workspaceId}:gphotos:${userId}`;
export const connectPath = (projectId, next = `/field/photo-inbox?project=${projectId}`) => `/connect/google?gphotos=1&next=${encodeURIComponent(next)}`;
// Only our own inbox or a job's photos page may be the place Google sends the user back to.
export const safeNext = (n) => (typeof n === 'string' && /^\/field\/(photo-inbox|photos)\?project=\d+(&(job|folder)=\d+)*(&gphotos=start)?$/.test(n) ? n : null);

// ---------- account ----------
export async function getAccount(scope) {
  return one('SELECT workspace_id, user_id, tokens, scope, connected_at FROM field_gphotos_accounts WHERE workspace_id=? AND user_id=?', [scope.workspaceId, scope.userId]);
}
export async function saveTokens(workspaceId, userId, t) {
  await q('INSERT INTO field_gphotos_accounts (workspace_id, user_id, tokens, scope) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE tokens=VALUES(tokens), scope=VALUES(scope)',
    [workspaceId, userId, JSON.stringify(seal(t, bind(workspaceId, userId))), String(t.scope || '').slice(0, 500)]);
}
// After the consent screen (src/routes/extra.js callback). A consent without the Picker scope is refused.
export async function completeConnect(workspaceId, userId, tokens, { now = () => Date.now() } = {}) {
  if (!String(tokens.scope || '').split(/\s+/).includes(PICKER_SCOPE)) return { ok: false, error: 'scope' };
  if (!tokens.refresh_token) return { ok: false, error: 'norefresh' };
  await saveTokens(workspaceId, userId, { refresh_token: tokens.refresh_token, access_token: tokens.access_token, expires_at: now() + Number(tokens.expires_in || 3600) * 1000, scope: tokens.scope });
  return { ok: true };
}
export async function disconnect(scope) {
  await q('DELETE FROM field_gphotos_accounts WHERE workspace_id=? AND user_id=?', [scope.workspaceId, scope.userId]);
  return { connected: false };
}
// A valid access token for this user, refreshed (and saved) when it is about to expire; null when not connected.
// A revoked or expired refresh token (400 invalid_grant) removes the account, so the page asks to connect again.
export async function accessToken(scope, { http = deps.http, now = () => Date.now() } = {}) {
  const a = await getAccount(scope);
  if (!a) return null;
  let t;
  try { t = unseal(typeof a.tokens === 'string' ? JSON.parse(a.tokens) : a.tokens, bind(a.workspace_id, a.user_id)); } catch { return null; }
  if (t.access_token && t.expires_at && now() < t.expires_at - 60000) return t.access_token;
  try {
    const fresh = await google.refreshAccessToken(t.refresh_token, { http });
    const next = { ...t, access_token: fresh.access_token, expires_at: now() + Number(fresh.expires_in || 3600) * 1000 };
    await saveTokens(a.workspace_id, a.user_id, next);
    return next.access_token;
  } catch (e) {
    if (e.googleError === 'invalid_grant') { await disconnect(scope); return null; }
    throw e;
  }
}

async function papi(token, path, { method = 'GET', body, http = deps.http } = {}) {
  const res = await http(`${PICKER_API}${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = json.error?.message || `HTTP ${res.status}`;
    if (res.status === 403 && /has not been used|is disabled|SERVICE_DISABLED/i.test(`${msg} ${JSON.stringify(json.error?.details || [])}`)) crmFail(503, 'The Google Photos Picker API is turned off in the Google Cloud project. Enable "Photos Picker API" (APIs & Services -> Library), then try again.', { needs: 'api' });
    throw Object.assign(new Error(`Google Photos ${res.status}: ${msg}`), { statusCode: res.status });
  }
  return json;
}
// "5s" / "3.5s" -> ms, clamped to 2..30 s.
export const durationMs = (v, fallback = 5000) => { const m = /^(\d+(?:\.\d+)?)s$/.exec(String(v || '')); return m ? Math.min(30000, Math.max(2000, Math.round(Number(m[1]) * 1000))) : fallback; };
// Stable UUID per (session, media item): a retried import never makes a second photo (client_uuid is unique).
export function itemUuid(sessionRowId, mediaId) {
  const h = crypto.createHash('sha256').update(`gphotos:${sessionRowId}:${mediaId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// ---------- sessions ----------
const sessionOut = (s) => s && ({
  id: Number(s.id), status: s.status, picker_uri: s.status === 'picking' ? s.picker_uri : null, folder_id: s.folder_id == null ? null : Number(s.folder_id), job_id: s.job_id == null ? null : Number(s.job_id),
  total: Number(s.items_total || 0), done: Number(s.items_done || 0), failed: Number(s.items_failed || 0), error: s.error || null,
});
async function ownSession(scope, id) {
  const s = await one('SELECT * FROM field_gphotos_sessions WHERE id=? AND workspace_id=? AND project_id=? AND user_id=?', [Number(id) || 0, scope.workspaceId, scope.projectId, scope.userId]);
  if (!s) crmFail(404, 'Import not found');
  return s;
}

// job_id (optional): import straight onto that job; otherwise into a new unfiled folder in the inbox.
// Not connected -> { state: 'needs_connect', connect_url } (the page sends the user through Google's consent first).
export async function startSession(scope, { job_id, next } = {}, { http = deps.http } = {}) {
  if (!google.isConfigured()) crmFail(503, 'Google sign-in is not set up on this server (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).');
  const token = await accessToken(scope, { http });
  if (!token) return { state: 'needs_connect', connect_url: connectPath(scope.projectId, safeNext(next) || undefined) };
  let jobId = null;
  if (job_id != null && job_id !== '' && job_id !== 'none') {
    const j = await one('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [Number(job_id) || 0, scope.workspaceId, scope.projectId]);
    if (!j) crmFail(404, 'Job not found');
    const { requireJobAccess } = await import('./job-access.js');
    await requireJobAccess(scope, j.id);
    jobId = Number(j.id);
  }
  const g = await papi(token, '/sessions', { method: 'POST', body: { pickingConfig: { maxItemCount: String(MAX_ITEMS) } }, http });
  if (!g.id || !g.pickerUri) throw new Error('Google Photos did not return a picker session.');
  const folder = await inbox.createFolder(scope, { source: 'gphotos' });
  const expires = g.expireTime ? new Date(g.expireTime) : null;
  const r = await q('INSERT INTO field_gphotos_sessions (workspace_id, project_id, user_id, google_session_id, picker_uri, folder_id, job_id, expires_at) VALUES (?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, scope.userId, String(g.id).slice(0, 128), String(g.pickerUri).slice(0, 512), folder.id, jobId, expires && !Number.isNaN(expires.getTime()) ? expires : null]);
  const s = await ownSession(scope, r.insertId);
  return { state: 'ok', session: sessionOut(s), picker_uri: `${String(g.pickerUri).replace(/\/$/, '')}/autoclose`, poll_ms: durationMs(g.pollingConfig?.pollInterval) };
}

// Lists every picked item (all pages). Returns [{ id, createTime, type, mediaFile: { baseUrl, mimeType, filename, mediaFileMetadata } }].
export async function listPicked(token, googleSessionId, { http = deps.http } = {}) {
  const out = []; let pageToken = '';
  for (let i = 0; i < 40; i++) {
    const qs = new URLSearchParams({ sessionId: googleSessionId, pageSize: '100', ...(pageToken ? { pageToken } : {}) });
    const page = await papi(token, `/mediaItems?${qs}`, { http });
    out.push(...(page.mediaItems || []));
    pageToken = page.nextPageToken || '';
    if (!pageToken) break;
  }
  return out;
}

export async function pollSession(scope, { id } = {}, { http = deps.http, enqueueJob = enqueueImport } = {}) {
  let s = await ownSession(scope, id);
  if (s.status !== 'picking') return { session: sessionOut(s), poll_ms: 3000 };
  const token = await accessToken(scope, { http });
  if (!token) { await q("UPDATE field_gphotos_sessions SET status='failed', error=? WHERE id=? AND workspace_id=?", ['Google Photos was disconnected.', s.id, s.workspace_id]); return { session: sessionOut(await ownSession(scope, id)), poll_ms: 0 }; }
  let g;
  try { g = await papi(token, `/sessions/${encodeURIComponent(s.google_session_id)}`, { http }); }
  catch (e) {
    if (e.statusCode === 404 || e.statusCode === 400) { await q("UPDATE field_gphotos_sessions SET status='expired', error=? WHERE id=? AND workspace_id=?", ['The Google Photos window expired. Start again.', s.id, s.workspace_id]); return { session: sessionOut(await ownSession(scope, id)), poll_ms: 0 }; }
    throw e;
  }
  if (!g.mediaItemsSet) return { session: sessionOut(s), poll_ms: durationMs(g.pollingConfig?.pollInterval) };
  const items = await listPicked(token, s.google_session_id, { http });
  for (const m of items.slice(0, MAX_ITEMS)) {
    const meta = m.mediaFile?.mediaFileMetadata || {};
    const when = m.createTime ? new Date(m.createTime) : null;
    await q('INSERT IGNORE INTO field_gphotos_items (session_id, media_id, kind, mime, filename, create_time, width, height) VALUES (?,?,?,?,?,?,?,?)', [
      s.id, String(m.id).slice(0, 255), m.type === 'VIDEO' ? 'video' : 'photo', String(m.mediaFile?.mimeType || '').toLowerCase().slice(0, 100) || null,
      String(m.mediaFile?.filename || '').slice(0, 255) || null, when && !Number.isNaN(when.getTime()) ? when : null,
      Number.isFinite(Number(meta.width)) ? Number(meta.width) : null, Number.isFinite(Number(meta.height)) ? Number(meta.height) : null,
    ]);
  }
  const n = await one("SELECT COUNT(*) AS n FROM field_gphotos_items WHERE session_id=?", [s.id]);
  await q("UPDATE field_gphotos_sessions SET status=?, items_total=? WHERE id=? AND workspace_id=? AND status='picking'", [Number(n.n) ? 'importing' : 'done', Number(n.n), s.id, s.workspace_id]);
  s = await ownSession(scope, id);
  if (s.status === 'importing') await enqueueJob(s);
  return { session: sessionOut(s), poll_ms: 3000 };
}

export async function readSession(scope, { id } = {}) { return { session: sessionOut(await ownSession(scope, id)) }; }

export const enqueueImport = (s, run = 0) => enqueue(IMPORT_JOB, { key: `gphotos:${s.id}:${run}`, session_id: Number(s.id), run, projectId: Number(s.project_id) }, { workspaceId: s.workspace_id, dedupe: true });

// ---------- import job ----------
// Reads at most `max` bytes of a fetch body into memory (thumbnails only).
async function readCapped(res, max) {
  const chunks = []; let n = 0;
  for await (const c of Readable.fromWeb(res.body)) { n += c.length; if (n > max) return null; chunks.push(c); }
  return Buffer.concat(chunks);
}
async function fetchThumb(token, baseUrl, http) {
  try {
    const res = await http(`${baseUrl}=w400-h400-no`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok || !res.body) return null;
    const buf = await readCapped(res, MAX_THUMB);
    const clean = buf && SNIFF['image/jpeg'](buf) ? stripMetadata(buf) : null;
    return clean && clean.length <= MAX_THUMB && SNIFF['image/jpeg'](clean) ? clean : null;
  } catch { return null; }
}

export async function importItem(s, item, picked, token, { http = deps.http } = {}) {
  const scope = { workspaceId: s.workspace_id, projectId: s.project_id, userId: s.user_id };
  const mime = String(picked.mediaFile?.mimeType || item.mime || '').toLowerCase();
  if (!SNIFF[mime]) return { error: `type ${mime || 'unknown'} is not supported` };
  const baseUrl = picked.mediaFile?.baseUrl;
  if (!baseUrl) return { error: 'Google sent no download link' };
  const video = mime.startsWith('video/');
  const res = await http(`${baseUrl}=${video ? 'dv' : 'd'}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok || !res.body) return { error: `download failed (${res.status})`, retry: res.status === 429 || res.status >= 500 };
  const declared = Number(res.headers?.get?.('content-length') || 0);
  if (declared && declared > limitFor(mime)) return { error: `${video ? 'video' : 'photo'} is over ${limitFor(mime) / 1048576} MB` };
  const stream = Readable.fromWeb(res.body); stream.truncated = false;
  let original;
  try { original = await saveTemp({ file: stream, mimetype: mime, filename: item.filename || picked.mediaFile?.filename || `${item.media_id}` }, undefined, { sniff: SNIFF[mime] }); }
  catch (e) { if (e.crm) return { error: e.message }; throw e; }
  const thumb = await fetchThumb(token, baseUrl, http);
  try {
    const out = await storeOriginal(scope, original, {
      client_uuid: itemUuid(s.id, item.media_id), job_id: s.job_id || null, folder_id: s.folder_id || null, stage: 'other',
      taken_at: item.create_time || picked.createTime || null, width: item.width, height: item.height, device: 'Google Photos', thumb,
    });
    return { photo_id: out.id };
  } catch (e) { if (e.crm) return { error: e.message }; throw e; }
}

export async function runImport(job, { http = deps.http, deadline = Date.now() + 20000, max = ITEMS_PER_RUN } = {}) {
  const s = await one('SELECT * FROM field_gphotos_sessions WHERE id=? AND (workspace_id=? OR ? IS NULL)', [Number(job.payload?.session_id) || 0, job.workspace_id ?? null, job.workspace_id ?? null]);
  if (!s) return { done: true, result: { skipped: 'no_session' } };
  if (job.workspace_id != null && s.workspace_id !== job.workspace_id) return { done: true, result: { skipped: 'wrong_workspace' } };
  if (s.status !== 'importing') return { done: true, result: { skipped: s.status } };
  const scope = { workspaceId: s.workspace_id, projectId: s.project_id, userId: s.user_id };
  const finish = async (status, error = null) => {
    const c = await one("SELECT SUM(status='done') AS d, SUM(status='failed') AS f FROM field_gphotos_items WHERE session_id=?", [s.id]);
    await q('UPDATE field_gphotos_sessions SET status=?, items_done=?, items_failed=?, error=? WHERE id=? AND workspace_id=?', [status, Number(c?.d || 0), Number(c?.f || 0), error, s.id, s.workspace_id]);
  };
  const token = await accessToken(scope, { http });
  if (!token) { await finish('failed', 'Google Photos was disconnected before the import finished.'); return { done: true, result: { failed: 'no_token' } }; }
  const queued = await q("SELECT * FROM field_gphotos_items WHERE session_id=? AND status='queued' ORDER BY id LIMIT ?", [s.id, max]);
  if (!queued.length) {
    await finish('done');
    await papi(token, `/sessions/${encodeURIComponent(s.google_session_id)}`, { method: 'DELETE', http }).catch(() => {});
    return { done: true, result: { session: s.id, finished: true } };
  }
  let byId;
  try { byId = new Map((await listPicked(token, s.google_session_id, { http })).map(m => [String(m.id), m])); }
  catch (e) {
    if (e.statusCode === 404 || e.statusCode === 400) { // the Google session is gone: nothing more can be downloaded
      await q("UPDATE field_gphotos_items SET status='failed', error='Google session expired' WHERE session_id=? AND status='queued'", [s.id]);
      await finish('done', 'The Google Photos session expired before every photo was copied.');
      return { done: true, result: { expired: true } };
    }
    throw e;
  }
  const run = Number(job.payload?.run || 0);
  if (run >= MAX_RUNS) {
    await q("UPDATE field_gphotos_items SET status='failed', error='Google kept refusing the download' WHERE session_id=? AND status='queued'", [s.id]);
    await finish('done', 'Some photos could not be copied from Google Photos.');
    return { done: true, result: { gave_up: true } };
  }
  let n = 0; let backoff = false;
  for (const item of queued) {
    if (n > 0 && Date.now() > deadline) break;
    n++;
    const picked = byId.get(String(item.media_id));
    let r;
    try { r = picked ? await importItem(s, item, picked, token, { http }) : { error: 'no longer in the Google session' }; }
    catch (e) { r = { error: String(e.message || e).slice(0, 200), retry: true }; }
    if (r.retry) { backoff = true; break; } // leave it queued; the next run (30 s later) tries again
    await q('UPDATE field_gphotos_items SET status=?, photo_id=?, error=? WHERE id=? AND session_id=?', [r.photo_id ? 'done' : 'failed', r.photo_id || null, r.error ? String(r.error).slice(0, 255) : null, item.id, s.id]);
  }
  const c = await one("SELECT SUM(status='done') AS d, SUM(status='failed') AS f FROM field_gphotos_items WHERE session_id=?", [s.id]);
  await q('UPDATE field_gphotos_sessions SET items_done=?, items_failed=? WHERE id=? AND workspace_id=?', [Number(c?.d || 0), Number(c?.f || 0), s.id, s.workspace_id]);
  return { done: false, payload: { ...job.payload, run: run + 1 }, ...(backoff ? { next: new Date(Date.now() + 30000) } : {}) };
}

registerJob(IMPORT_JOB, (job, ctx = {}) => runImport(job, { deadline: ctx.deadline || Date.now() + 20000 }));

export const status = async (scope) => ({ configured: google.isConfigured(), connected: !!(await getAccount(scope)), app_url: config.appUrl });
