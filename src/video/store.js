// Video Editor — the store (Dec 25, 2026, migration 942): video projects,
// their media bins, one timeline per project, and the render queue rows,
// scoped by workspace_id + project_id like every other RankHub record.
//
// The same functions back all three doors — the apps/video-editor harness
// tool (API + MCP), the Classic page and the ROS page — so an edit an
// agent makes is the edit the owner sees, and vice versa. Media rows never
// hold bytes: they point at the fleet's file pipeline (an upload's storage
// key) or at a field_photos row (job photos / job videos). Renders write
// their MP4 back through the same pipeline and keep the key on the row.
import path from 'node:path';
import { q, one } from '../db.js';
import { enqueue } from '../jobs.js';
import * as files from '../field/files.js';

export const ASPECTS = {
  '16:9': { w: 1280, h: 720 },
  '9:16': { w: 720, h: 1280 },
  '1:1': { w: 1080, h: 1080 },
};
export const SOURCE_TYPES = ['upload', 'drive', 'job-photo', 'ai-generated'];
export const PROJECT_STATUSES = ['draft', 'editing', 'rendering', 'ready', 'archived'];
const TRACK_TYPES = ['video', 'text', 'audio'];

export function invalid(message) {
  const e = new Error(message);
  e.code = 'invalid_args';
  e.statusCode = 400;
  throw e;
}
export function notFound(message) {
  const e = new Error(message);
  e.code = 'not_found';
  e.statusCode = 404;
  throw e;
}

function scopeOf(scope) {
  const workspaceId = Number(scope?.workspaceId);
  const projectId = Number(scope?.projectId);
  if (!Number.isInteger(workspaceId) || workspaceId <= 0 || !Number.isInteger(projectId) || projectId <= 0) {
    invalid('a workspace and project scope is required');
  }
  return { workspaceId, projectId, userId: scope?.userId ?? null };
}

const reqStr = (v, name, max = 255) => {
  const s = String(v ?? '').trim();
  if (!s) invalid(`${name} is required`);
  if (s.length > max) invalid(`${name} is too long (max ${max})`);
  return s;
};
const optId = (v, name) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) invalid(`${name} must be a positive id`);
  return n;
};
const ms = (v, name) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) invalid(`${name} must be a non-negative number of milliseconds`);
  return Math.round(n);
};

// ------------------------------------------------------------------ timeline
// The timeline is one JSON document: three track types, clips addressed in
// milliseconds. Video/audio clips trim a media row (in_ms..out_ms of the
// source, placed at start_ms on the track); text clips are caption / card
// blocks (start_ms..end_ms, burned at render). Validation is pure and runs
// identically in the tool, the pages and the tests; the store additionally
// checks every referenced media id against the project's own bin.
export function validateTimeline(timeline, { mediaIds = new Set() } = {}) {
  if (!timeline || typeof timeline !== 'object' || !Array.isArray(timeline.tracks)) {
    invalid('a timeline needs a tracks array');
  }
  const tracks = [];
  let videoClips = 0;
  for (const track of timeline.tracks) {
    const type = String(track?.type || '');
    if (!TRACK_TYPES.includes(type)) invalid(`unknown track type '${type}' (video, text, audio)`);
    if (!Array.isArray(track?.clips)) invalid(`the ${type} track needs a clips array`);
    const clips = [];
    for (const clip of track.clips) {
      if (type === 'text') {
        const text = String(clip?.text ?? '').trim();
        if (!text) invalid('a text clip needs text');
        const start = ms(clip?.start_ms ?? 0, 'start_ms');
        const end = ms(clip?.end_ms, 'end_ms');
        if (end <= start) invalid('a text clip end_ms must be after start_ms');
        clips.push({ start_ms: start, end_ms: end, text, style: clip?.style === 'card' ? 'card' : 'caption' });
        continue;
      }
      const mediaId = optId(clip?.media_id, 'media_id');
      if (mediaId == null) invalid('a clip needs a media_id');
      if (!mediaIds.has(mediaId)) invalid(`clip references media ${mediaId}, which is not media of this project`);
      const start = ms(clip?.start_ms ?? 0, 'start_ms');
      const inMs = ms(clip?.in_ms ?? 0, 'in_ms');
      const outMs = ms(clip?.out_ms, 'out_ms');
      if (outMs <= inMs) invalid('a clip out_ms must be after in_ms');
      const out = { media_id: mediaId, start_ms: start, in_ms: inMs, out_ms: outMs };
      if (type === 'audio') out.gain_db = Math.max(-60, Math.min(12, Number(clip?.gain_db ?? 0) || 0));
      clips.push(out);
      if (type === 'video') videoClips++;
    }
    clips.sort((a, b) => a.start_ms - b.start_ms);
    tracks.push({ type, clips });
  }
  if (!videoClips) invalid('a timeline needs at least one video clip');
  return { tracks };
}

export function timelineDurationMs(timeline) {
  let end = 0;
  for (const track of timeline?.tracks || []) {
    for ( const clip of track.clips || []) {
      const clipEnd = track.type === 'text' ? clip.end_ms : clip.start_ms + (clip.out_ms - clip.in_ms);
      if (clipEnd > end) end = clipEnd;
    }
  }
  return end;
}

// ------------------------------------------------------------------ projects
const projectOut = (r) => ({
  id: Number(r.id), title: r.title, status: r.status, aspect: r.aspect,
  job_id: r.job_id == null ? null : Number(r.job_id),
  created_at: new Date(r.created_at).toISOString(), updated_at: new Date(r.updated_at).toISOString(),
});

export async function createProject(scope, { title, aspect = '16:9', job_id = null } = {}) {
  const { workspaceId, projectId, userId } = scopeOf(scope);
  const t = reqStr(title, 'title');
  if (!ASPECTS[aspect]) invalid(`aspect must be one of ${Object.keys(ASPECTS).join(', ')}`);
  const jobId = optId(job_id, 'job_id');
  const info = await q('INSERT INTO video_projects (workspace_id, project_id, title, aspect, job_id, created_by) VALUES (?,?,?,?,?,?)',
    [workspaceId, projectId, t, aspect, jobId, userId]);
  return getProjectRow(scope, Number(info.insertId));
}

async function getProjectRow(scope, id) {
  const { workspaceId, projectId } = scopeOf(scope);
  const n = optId(id, 'id');
  if (n == null) invalid('a project id is required');
  const row = await one('SELECT * FROM video_projects WHERE workspace_id = ? AND project_id = ? AND id = ?', [workspaceId, projectId, n]);
  return row ? projectOut(row) : null;
}

export async function updateProject(scope, id, patch = {}) {
  const { workspaceId, projectId } = scopeOf(scope);
  const existing = await getProjectRow(scope, id);
  if (!existing) notFound(`no video project #${id} in this project`);
  const sets = [], vals = [];
  if (patch.title != null) { sets.push('title = ?'); vals.push(reqStr(patch.title, 'title')); }
  if (patch.aspect != null) {
    if (!ASPECTS[patch.aspect]) invalid(`aspect must be one of ${Object.keys(ASPECTS).join(', ')}`);
    sets.push('aspect = ?'); vals.push(patch.aspect);
  }
  if (patch.status != null) {
    if (!PROJECT_STATUSES.includes(patch.status)) invalid(`status must be one of ${PROJECT_STATUSES.join(', ')}`);
    sets.push('status = ?'); vals.push(patch.status);
  }
  if (patch.job_id !== undefined) { sets.push('job_id = ?'); vals.push(optId(patch.job_id, 'job_id')); }
  if (!sets.length) return existing;
  await q(`UPDATE video_projects SET ${sets.join(', ')} WHERE workspace_id = ? AND project_id = ? AND id = ?`,
    [...vals, workspaceId, projectId, existing.id]);
  return getProjectRow(scope, existing.id);
}

export async function listProjects(scope) {
  const { workspaceId, projectId } = scopeOf(scope);
  const rows = await q('SELECT * FROM video_projects WHERE workspace_id = ? AND project_id = ? ORDER BY id DESC', [workspaceId, projectId]);
  return rows.map(projectOut);
}

export async function getProject(scope, id) {
  const project = await getProjectRow(scope, id);
  if (!project) return null;
  const [media, timeline, renders] = await Promise.all([
    listMedia(scope, project.id),
    getTimeline(scope, project.id),
    listRenders(scope, project.id),
  ]);
  return { ...project, media, timeline, renders };
}

// ------------------------------------------------------------------ media
const mediaOut = (r) => ({
  id: Number(r.id), video_project_id: Number(r.video_project_id), source_type: r.source_type,
  ref: r.ref, name: r.name, duration_ms: r.duration_ms == null ? null : Number(r.duration_ms),
  meta: parseMeta(r.meta), created_at: new Date(r.created_at).toISOString(),
});
function parseMeta(v) {
  if (v == null) return {};
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return {}; }
}

export async function listMedia(scope, videoProjectId) {
  const { workspaceId, projectId } = scopeOf(scope);
  const rows = await q('SELECT * FROM video_media WHERE workspace_id = ? AND project_id = ? AND video_project_id = ? ORDER BY sort ASC, id ASC',
    [workspaceId, projectId, Number(videoProjectId)]);
  return rows.map(mediaOut);
}

export async function addMedia(scope, { video_project_id, source_type = 'upload', name = '', storage_key = null, photo_id = null, duration_ms = null } = {}) {
  const { workspaceId, projectId } = scopeOf(scope);
  const project = await getProjectRow(scope, video_project_id);
  if (!project) notFound(`no video project #${video_project_id} in this project`);
  if (!SOURCE_TYPES.includes(source_type)) invalid(`source_type must be one of ${SOURCE_TYPES.join(', ')}`);
  let ref, meta = {};
  if (source_type === 'job-photo') {
    const pid = optId(photo_id, 'photo_id');
    if (pid == null) invalid('a job-photo media row needs a photo_id');
    const photo = await one('SELECT id, job_id, kind, storage_path, original_name FROM field_photos WHERE workspace_id = ? AND project_id = ? AND id = ? AND deleted_at IS NULL',
      [workspaceId, projectId, pid]);
    if (!photo) notFound(`no photo #${pid} in this project`);
    ref = String(photo.id);
    meta = { photo_id: Number(photo.id), storage_path: photo.storage_path || null, kind: photo.kind, job_id: photo.job_id == null ? null : Number(photo.job_id) };
    if (!name) name = photo.original_name || '';
  } else {
    const key = String(storage_key || '').trim();
    if (!key) invalid(`a ${source_type} media row needs a storage_key (bytes live in the file pipeline)`);
    // localPath refuses anything that is not exactly ws/project/xx/sha.
    files.localPath(key);
    ref = key;
    meta = { storage_key: key };
  }
  const dur = duration_ms == null ? null : ms(duration_ms, 'duration_ms');
  const info = await q('INSERT INTO video_media (workspace_id, project_id, video_project_id, source_type, ref, name, duration_ms, meta) VALUES (?,?,?,?,?,?,?,?)',
    [workspaceId, projectId, project.id, source_type, ref, String(name || '').slice(0, 255), dur, JSON.stringify(meta)]);
  const row = await one('SELECT * FROM video_media WHERE workspace_id = ? AND project_id = ? AND id = ?', [workspaceId, projectId, Number(info.insertId)]);
  return mediaOut(row);
}

export async function updateMediaDuration(scope, mediaId, durationMs) {
  const { workspaceId, projectId } = scopeOf(scope);
  await q('UPDATE video_media SET duration_ms = ? WHERE workspace_id = ? AND project_id = ? AND id = ?',
    [ms(durationMs, 'duration_ms'), workspaceId, projectId, Number(mediaId)]);
}

// Where a media row's bytes live on this host, or null when they are not
// resolvable locally (a Drive-only photo whose original never landed here).
export function resolveMediaPath(media) {
  const meta = media?.meta || {};
  if (media?.source_type === 'job-photo') {
    const p = meta.storage_path;
    if (!p) return null;
    return path.isAbsolute(p) ? p : path.join(files.storageDir(), p);
  }
  const key = meta.storage_key || media?.ref;
  if (!key) return null;
  try { return files.localPath(key); } catch { return null; }
}

// ------------------------------------------------------------------ timelines
export async function getTimeline(scope, videoProjectId) {
  const { workspaceId, projectId } = scopeOf(scope);
  const row = await one('SELECT * FROM video_timelines WHERE workspace_id = ? AND project_id = ? AND video_project_id = ?',
    [workspaceId, projectId, Number(videoProjectId)]);
  if (!row) return null;
  let tracks;
  try { tracks = JSON.parse(row.tracks); } catch { tracks = { tracks: [] }; }
  return { tracks: tracks.tracks || [], version: Number(row.version), updated_at: new Date(row.updated_at).toISOString() };
}

export async function setTimeline(scope, videoProjectId, timeline) {
  const { workspaceId, projectId } = scopeOf(scope);
  const project = await getProjectRow(scope, videoProjectId);
  if (!project) notFound(`no video project #${videoProjectId} in this project`);
  const media = await listMedia(scope, project.id);
  const clean = validateTimeline(timeline, { mediaIds: new Set(media.map((m) => m.id)) });
  const existing = await one('SELECT id, version FROM video_timelines WHERE workspace_id = ? AND project_id = ? AND video_project_id = ?',
    [workspaceId, projectId, project.id]);
  if (existing) {
    await q('UPDATE video_timelines SET tracks = ?, version = version + 1 WHERE workspace_id = ? AND project_id = ? AND id = ?', [JSON.stringify(clean), workspaceId, projectId, Number(existing.id)]);
  } else {
    await q('INSERT INTO video_timelines (workspace_id, project_id, video_project_id, tracks, version) VALUES (?,?,?,?,1)',
      [workspaceId, projectId, project.id, JSON.stringify(clean)]);
  }
  if (project.status === 'draft') await updateProject(scope, project.id, { status: 'editing' });
  return getTimeline(scope, project.id);
}

// ------------------------------------------------------------------ renders
const renderOut = (r) => ({
  id: Number(r.id), video_project_id: Number(r.video_project_id), format: r.format, aspect: r.aspect,
  status: r.status, output_key: r.output_key || null, error: r.error || null,
  job_id: r.job_id == null ? null : Number(r.job_id),
  duration_ms: r.duration_ms == null ? null : Number(r.duration_ms),
  created_at: new Date(r.created_at).toISOString(),
  finished_at: r.finished_at ? new Date(r.finished_at).toISOString() : null,
});

export async function listRenders(scope, videoProjectId) {
  const { workspaceId, projectId } = scopeOf(scope);
  const rows = await q('SELECT * FROM video_renders WHERE workspace_id = ? AND project_id = ? AND video_project_id = ? ORDER BY id DESC',
    [workspaceId, projectId, Number(videoProjectId)]);
  return rows.map(renderOut);
}

export async function getRender(scope, renderId) {
  const { workspaceId, projectId } = scopeOf(scope);
  const n = optId(renderId, 'render_id');
  if (n == null) invalid('a render id is required');
  const row = await one('SELECT * FROM video_renders WHERE workspace_id = ? AND project_id = ? AND id = ?', [workspaceId, projectId, n]);
  return row ? renderOut(row) : null;
}

export async function queueRender(scope, videoProjectId, { format = 'mp4' } = {}) {
  const { workspaceId, projectId } = scopeOf(scope);
  const project = await getProjectRow(scope, videoProjectId);
  if (!project) notFound(`no video project #${videoProjectId} in this project`);
  if (format !== 'mp4') invalid('v1 renders mp4 only');
  const timeline = await getTimeline(scope, project.id);
  if (!timeline || !timeline.tracks.length) invalid('save a timeline before queueing a render');
  const info = await q('INSERT INTO video_renders (workspace_id, project_id, video_project_id, format, aspect, status) VALUES (?,?,?,?,?,?)',
    [workspaceId, projectId, project.id, format, project.aspect, 'queued']);
  const renderId = Number(info.insertId);
  const jobId = await enqueue('video/render', { renderId, projectId, key: `video-render-${renderId}` }, { workspaceId, dedupe: true });
  await q('UPDATE video_renders SET job_id = ? WHERE workspace_id = ? AND project_id = ? AND id = ?', [jobId, workspaceId, projectId, renderId]);
  await updateProject(scope, project.id, { status: 'rendering' });
  return getRender(scope, renderId);
}

// The state machine the render worker walks. The worker's scope comes
// from the job itself (jobs.workspace_id + payload.projectId, stamped at
// queue time), so every transition stays workspace+project scoped. claim
// is atomic: only a queued row can be claimed, so two workers never
// render the same row.
export async function claimRender(scope, renderId) {
  const { workspaceId, projectId } = scopeOf(scope);
  const info = await q('UPDATE video_renders SET status = ? WHERE workspace_id = ? AND project_id = ? AND id = ? AND status = ?',
    ['running', workspaceId, projectId, Number(renderId), 'queued']);
  if (!info.affectedRows) return null;
  return getRender(scope, renderId);
}

export async function completeRender(scope, renderId, { output_key, duration_ms = null } = {}) {
  const { workspaceId, projectId } = scopeOf(scope);
  await q('UPDATE video_renders SET status = ?, output_key = ?, duration_ms = ?, error = NULL, finished_at = NOW(3) WHERE workspace_id = ? AND project_id = ? AND id = ?',
    ['done', output_key, duration_ms, workspaceId, projectId, Number(renderId)]);
  const done = await getRender(scope, renderId);
  if (done) {
    await q('UPDATE video_projects SET status = ? WHERE workspace_id = ? AND project_id = ? AND id = ?',
      ['ready', workspaceId, projectId, done.video_project_id]);
  }
  return done;
}

export async function failRender(scope, renderId, error) {
  const { workspaceId, projectId } = scopeOf(scope);
  await q('UPDATE video_renders SET status = ?, error = ?, finished_at = NOW(3) WHERE workspace_id = ? AND project_id = ? AND id = ?',
    ['failed', String(error || 'render failed').slice(0, 2000), workspaceId, projectId, Number(renderId)]);
  const failed = await getRender(scope, renderId);
  if (failed) {
    await q('UPDATE video_projects SET status = ? WHERE workspace_id = ? AND project_id = ? AND id = ? AND status = ?',
      ['editing', workspaceId, projectId, failed.video_project_id, 'rendering']);
  }
  return failed;
}
