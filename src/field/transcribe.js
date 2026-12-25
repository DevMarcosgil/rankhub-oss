// src/field/transcribe.js — r13 photos (BQ-38, CC #40): video transcripts through a separate, self-hosted speech-to-text
// service (faster-whisper, MIT, deployed unmodified on the VPS; deploy parked for Marcos in PENDING-MARCOS). RankHub
// never calls a paid speech-to-text API.
//   TRANSCRIBE_URL   the service endpoint, read from the environment ONLY (never from a request, a project setting or
//                    the database), so the address cannot be pointed anywhere by a user (SSRF guard). Unset = the honest
//                    "not configured" state and zero network calls. Only http(s) URLs with no credentials are accepted.
//   Contract         POST <TRANSCRIBE_URL> with the video bytes as the body (Content-Type = the video's type);
//                    reply 200 JSON { text, language? }. Redirects are not followed; 60 s per minute of video, max 10 min.
// The transcript lands in field_photos.transcript* (migration 131): status queued -> done | failed, provider
// 'faster-whisper', cost 0 (self-hosted), transcript_at. A run is a POST (the photo page's Transcribe button) only.
import fs from 'node:fs';
import { q, one } from '../db.js';
import { fail, idOf } from '../crm/store.js';
import { requirePhotoAccess } from './job-access.js';

export const PROVIDER = 'faster-whisper';
export const MAX_VIDEO_BYTES = 120 * 1024 * 1024;
const TIMEOUT_MS = 10 * 60 * 1000;

// The endpoint, or null when unset or not a plain http(s) URL. Read on every call (env only).
export function transcribeUrl(env = process.env) {
  const raw = String(env.TRANSCRIBE_URL || '').trim();
  if (!raw) return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return null;
  return u.toString();
}
export function readiness(env = process.env) {
  if (transcribeUrl(env)) return null;
  return { state: 'needs', code: 'not_configured', message: 'Video transcripts are not configured.',
    needs: { what: 'A speech-to-text service (faster-whisper, self-hosted)', envVar: 'TRANSCRIBE_URL', how: 'Deploy the faster-whisper service on the VPS and set TRANSCRIBE_URL to its endpoint, then restart. Until then nothing is sent anywhere.' } };
}

export async function transcriptOf(scope, photoId) {
  const row = await one('SELECT id, kind, transcript, transcript_status, transcript_provider, transcript_error, transcript_at FROM field_photos WHERE id=? AND workspace_id=? AND project_id=?', [idOf(photoId, 'Photo'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Photo not found');
  await requirePhotoAccess(scope, row.id);
  return { photo_id: Number(row.id), kind: row.kind, text: row.transcript || '', status: row.transcript_status || null, provider: row.transcript_provider || null, error: row.transcript_error || null, at: row.transcript_at || null };
}

// One transcript run for one video. Returns the saved transcript, or the needs state (and makes no call) when the
// service is not configured. fetchImpl is injectable for tests; the URL is never a parameter.
export async function transcribeVideo(scope, { photo_id } = {}, { fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const row = await one('SELECT id, kind, mime, bytes, storage_path, deleted_at FROM field_photos WHERE id=? AND workspace_id=? AND project_id=?', [idOf(photo_id, 'Photo'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Photo not found');
  await requirePhotoAccess(scope, row.id);
  if (row.kind !== 'video') fail(400, 'Only videos have a transcript.');
  if (row.deleted_at) fail(409, 'This video is in the trash. Restore it first.');
  const url = transcribeUrl(env);
  if (!url) return readiness(env);
  if (!row.storage_path || !fs.existsSync(row.storage_path)) fail(409, 'The video file is not on this server (it may be on Drive only), so it cannot be transcribed here.');
  const st = await fs.promises.stat(row.storage_path);
  if (st.size > MAX_VIDEO_BYTES) fail(413, 'The video is too large to transcribe.');
  await q("UPDATE field_photos SET transcript_status='queued', transcript_error=NULL, transcript_provider=? WHERE id=?", [PROVIDER, row.id]);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { method: 'POST', redirect: 'manual', signal: ctrl.signal, headers: { 'Content-Type': String(row.mime || 'application/octet-stream').slice(0, 100), Accept: 'application/json' }, body: await fs.promises.readFile(row.storage_path) });
    const json = res.status === 200 ? await res.json().catch(() => null) : null;
    const text = json && typeof json.text === 'string' ? json.text.trim().slice(0, 1000000) : null;
    if (text == null) {
      const why = res.status === 200 ? 'The transcript service sent no text.' : `The transcript service answered HTTP ${res.status}.`;
      await q("UPDATE field_photos SET transcript_status='failed', transcript_error=? WHERE id=?", [why, row.id]);
      fail(502, why);
    }
    await q("UPDATE field_photos SET transcript=?, transcript_status='done', transcript_provider=?, transcript_error=NULL, transcript_cost_usd=0, transcript_at=NOW() WHERE id=?", [text, PROVIDER, row.id]);
    return transcriptOf(scope, row.id);
  } catch (e) {
    if (e.crm) throw e;
    const why = e.name === 'AbortError' ? 'The transcript service timed out.' : 'The transcript service could not be reached.';
    await q("UPDATE field_photos SET transcript_status='failed', transcript_error=? WHERE id=?", [why, row.id]);
    fail(502, why);
  } finally { clearTimeout(timer); }
}
