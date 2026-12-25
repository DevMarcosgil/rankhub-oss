// src/field/photos.js
// Field photos store (CompanyCam parity lane 1, 2026-10-04). The contract every photos lane codes against:
// docs/superpowers/specs/2026-10-04-photos-contract.md. Same rules as src/field/store.js: scope
// { workspaceId, projectId, userId } comes from the session, never from request input; errors are fail(status, msg);
// every change to a photo on a job lands in field_log (kind 'photo').
// Rows returned to callers never carry the thumb blobs: they carry has_thumb / has_annotated and readThumb() serves
// the bytes. A photo's original lives at storage_path (FILE_STORAGE_DIR) until the Drive mirror job moves it.
import fs from 'node:fs';
import { q, one } from '../db.js';
import { tx, fail, str, idOf } from '../crm/store.js';
import { writeLog, BUSINESS_TZ, businessDay } from './store.js';
import { enqueue } from '../jobs.js';
import { requireJobAccess, requirePhotoAccess, photoFilterSql, jobFilterSql } from './job-access.js'; // BUG-002: assigned-only roles
// r6 photoai: outbound field webhooks (photo.created, photo.tagged, comment.created), queued after commit.
import { emitAfter, photoData, commentData } from './webhooks.js';
// r11 photos (BUG-021): every derived image (staff thumb, annotated thumb) is stored and served with its EXIF/XMP/IPTC
// removed. GPS stays in the lat/lng columns only; it never leaves the server inside an image.
import { stripMetadata } from './exif-strip.js';
// Assistant Automations (migration 523): photo_uploaded / photo_tagged rules fire after the write commits.
import { firePhotoAutomations } from './photo-automations.js';

export const STAGES = ['before', 'during', 'after', 'damage', 'materials', 'other'];
export const SEED_TAGS = ['Before', 'During', 'After', 'Damage', 'Materials', 'Roof', 'Gutter', 'Interior'];
export const KINDS = ['photo', 'video'];
// CompanyCam completion part 2 (2026-11-29): 360 photos + dual video. projection names the spherical
// projection of a still ('equirect'); pair_id/pair_role link the two clips of one dual-video recording.
export const PROJECTIONS = ['equirect'];
export const PAIR_ROLES = ['front', 'rear'];
export const CAPTION_SOURCES = ['typed', 'voice', 'ai'];
export const UPLOAD_STATUSES = ['queued', 'stored', 'mirrored', 'failed'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_THUMB = 1024 * 1024; // MEDIUMBLOB holds 16 MB; a thumb is ~400 px. The upload route enforces 150 KB.
// Columns safe to return (everything but the two blobs).
const COLS = ['id', 'workspace_id', 'project_id', 'job_id', 'folder_id', 'client_uuid', 'kind', 'stage', 'taken_at', 'lat', 'lng', 'gps_accuracy_m', 'device', 'width', 'height', 'bytes', 'mime',
  'original_name', 'sha256', 'storage_path', 'preview_path', 'drive_file_id', 'drive_url', 'upload_status', 'caption', 'caption_source', 'annotations', 'checklist_item_id',
  'projection', 'pair_id', 'pair_role', 'distance_m',
  'created_by', 'archived_at', 'deleted_at', 'revision', 'created_at', 'updated_at'];
const SELECT = `${COLS.map(c => `p.${c}`).join(', ')}, (p.thumb IS NOT NULL) AS has_thumb, (p.annotated_thumb IS NOT NULL) AS has_annotated`;

const scoped = scope => [scope.workspaceId, scope.projectId];
const jsonOf = v => { if (v == null) return null; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };
function pick(v, list, label) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!list.includes(s)) fail(400, `${label} must be one of: ${list.join(', ')}`);
  return s;
}
function numOrNull(v, label, { min = -Infinity, max = Infinity, int = false } = {}) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) fail(400, `${label} is invalid`);
  return n;
}
function whenOf(v, label = 'Taken at') {
  if (v == null || String(v).trim() === '') return null;
  const t = v instanceof Date ? v : new Date(/^\d+$/.test(String(v)) ? Number(v) : String(v));
  if (Number.isNaN(t.getTime())) fail(400, `${label} must be a date and time`);
  return t;
}
function dayOf(v, label) {
  if (v == null || String(v).trim() === '') return null;
  const s = String(v).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(new Date(`${s}T00:00:00Z`).getTime())) fail(400, `${label} must be a date like 2026-10-04`);
  return s;
}
// UTC instant of 00:00 America/New_York on day s ('YYYY-MM-DD'), as 'YYYY-MM-DD HH:MM:SS' (DATETIME columns are UTC).
// The offset is the one in force at local midnight (DST switches at 02:00, so midnight keeps the previous offset).
const ET_PARTS = new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
export function etDayStartUtc(s, addDays = 0) {
  const base = new Date(`${s}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + addDays);
  const day = base.toISOString().slice(0, 10);
  for (const offset of [4, 5]) { // EDT, EST
    const at = new Date(base.getTime() + offset * 3600000);
    const p = Object.fromEntries(ET_PARTS.formatToParts(at).map(x => [x.type, x.value]));
    if (`${p.year}-${p.month}-${p.day}` === day && Number(p.hour) === 0) return at.toISOString().slice(0, 19).replace('T', ' ');
  }
  return new Date(base.getTime() + 5 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
}
const likeOf = v => `%${String(v).slice(0, 160).replace(/[\\%_]/g, m => `\\${m}`)}%`;
function blobOf(v, label) {
  if (v == null || v === '') return null;
  let b = v;
  if (typeof v === 'string') b = Buffer.from(v.replace(/^data:[^,]*,/, ''), 'base64');
  if (!Buffer.isBuffer(b)) fail(400, `${label} must be an image`);
  if (!b.length) return null;
  if (b.length > MAX_THUMB) fail(413, `${label} is too large`);
  const clean = stripMetadata(b); // BUG-021: a phone or an API client may send a thumb that still carries EXIF GPS
  if (!clean) fail(400, `${label} must be a JPEG, PNG, WebP or GIF image`);
  return clean;
}
const idList = (v, label = 'Photos') => {
  const list = [].concat(v ?? []).flatMap(x => String(x).split(',')).map(x => x.trim()).filter(Boolean).map(x => idOf(x, label));
  if (!list.length) fail(400, `${label}: send at least one id`);
  if (list.length > 500) fail(400, `${label}: at most 500 at a time`);
  return [...new Set(list)];
};

// Public shape of a photo row: blobs out, JSON parsed, numbers as numbers, the thumb URL for the API.
export function photoOut(row) {
  if (!row) return row;
  const out = { ...row };
  delete out.thumb; delete out.annotated_thumb; delete out.storage_path;
  out.has_thumb = !!Number(row.has_thumb ?? (row.thumb ? 1 : 0));
  out.has_annotated = !!Number(row.has_annotated ?? (row.annotated_thumb ? 1 : 0));
  out.annotations = jsonOf(row.annotations);
  for (const k of ['lat', 'lng']) out[k] = row[k] == null ? null : Number(row[k]);
  for (const k of ['bytes', 'width', 'height', 'gps_accuracy_m', 'distance_m']) out[k] = row[k] == null ? null : Number(row[k]);
  out.thumb_url = `/api/v1/field/photos/${row.id}/thumb?project=${row.project_id}`;
  return out;
}

async function ownedJob(db, scope, jobId) {
  const job = await db.get('SELECT id, job_code, address, status, archived_at, drive_folder_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [idOf(jobId, 'Job'), ...scoped(scope)]);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(scope, job.id); // BUG-002
  return job;
}
async function lockPhoto(db, scope, id) {
  const row = await db.get(`SELECT ${SELECT} FROM field_photos p WHERE p.id=? AND p.workspace_id=? AND p.project_id=? FOR UPDATE`, [idOf(id, 'Photo'), ...scoped(scope)]);
  if (!row) fail(404, 'Photo not found');
  await requirePhotoAccess(scope, row.id); // BUG-002
  return row;
}
async function ownedPhotos(db, scope, ids) {
  const rows = await db.all(`SELECT id, job_id, stage, kind, upload_status, drive_file_id FROM field_photos WHERE workspace_id=? AND project_id=? AND id IN (${ids.map(() => '?').join(',')})`, [...scoped(scope), ...ids]);
  if (rows.length !== ids.length) fail(404, 'Photo not found');
  for (const r of rows) await requirePhotoAccess(scope, r.id); // BUG-002
  return rows;
}
// One queued mirror per photo (dedupe key photo:<id>), so a retry, a move and the daily sweep never stack up.
export const enqueueMirror = (scope, photoId) => enqueue('field/photo-mirror', { key: `photo:${photoId}`, photo_id: photoId, workspaceId: scope.workspaceId, projectId: scope.projectId }, { workspaceId: scope.workspaceId, dedupe: true });
const mirrorLater = (db, scope, photoId) => db.after(() => enqueueMirror(scope, photoId));
// photo-inbox (2026-10-23): a photo already copied to Drive that moves to another job has its Drive copy moved into the
// new job's Photos folder too (src/jobs/field_photo_mirror.js relocatePhoto). One queued move per photo.
export const PHOTO_RELOCATE_JOB = 'field/photo-relocate';
export const enqueueRelocate = (scope, photoId) => enqueue(PHOTO_RELOCATE_JOB, { key: `relocate:${photoId}`, photo_id: photoId }, { workspaceId: scope.workspaceId, dedupe: true });
const afterMove = (db, scope, row) => {
  if (row.upload_status === 'stored') mirrorLater(db, scope, row.id);
  else if (row.upload_status === 'mirrored' && row.drive_file_id) db.after(() => enqueueRelocate(scope, row.id));
};
// photo-inbox: a folder id sent by a client must belong to this project (404 otherwise, like a foreign job).
async function ownedFolder(db, scope, folderId) {
  const f = await db.get('SELECT id FROM field_photo_folders WHERE id=? AND workspace_id=? AND project_id=?', [idOf(folderId, 'Folder'), ...scoped(scope)]);
  if (!f) fail(404, 'Folder not found');
  return f.id;
}

// Every photo event on a job lands in the Job Log via writeLog. extra.photo_stage / photo_count / photo_links fill
// field_log's photo columns on that same row (same connection, so LAST_INSERT_ID() is that row).
export async function logPhotoEvent(db, scope, jobId, kind, said, extra = {}) {
  if (!jobId) return;
  await writeLog(db, scope, jobId, kind || 'photo', said, extra);
  if (extra.photo_stage != null || extra.photo_count != null || extra.photo_links != null) {
    await db.run('UPDATE field_log SET photo_stage=?, photo_count=?, photo_links=? WHERE id=LAST_INSERT_ID()',
      [extra.photo_stage ?? null, extra.photo_count ?? null, extra.photo_links == null ? null : String(extra.photo_links).slice(0, 5000)]);
  }
}

// ---------- photos ----------
// r11 photos (BUG-044): the live photo on this job that holds exactly these bytes (sha256), oldest first, or null.
// Trashed photos do not count (a re-upload after trashing makes a new photo). Uses idx_field_photos_job_sha (123).
export async function sameBytesOnJob(scope, jobId, sha256) {
  if (!jobId || !/^[0-9a-f]{64}$/i.test(String(sha256 || ''))) return null;
  return one(`SELECT ${SELECT} FROM field_photos p WHERE p.project_id=? AND p.job_id=? AND p.sha256=? AND p.workspace_id=? AND p.deleted_at IS NULL ORDER BY p.id LIMIT 1`,
    [scope.projectId, idOf(jobId, 'Job'), String(sha256).toLowerCase(), scope.workspaceId]);
}

// Idempotent on client_uuid: a phone retrying an upload gets the first row back with duplicate: true.
// { dedupeSha: true } (the upload path, BUG-044): the same bytes already filed on the same job also come back as that
// photo (duplicate: true, match 'sha256') instead of a second row. Duplicating a photo on purpose does not pass it.
// 360 / dual-video fields, shared by insertPhoto and updatePhoto. A pair_role without a pair_id is
// meaningless and refused; a pair_id must be a UUID (the recording client mints one per recording).
function pairFields(input) {
  const projection = input.projection == null || input.projection === '' ? null : pick(input.projection, PROJECTIONS, 'Projection');
  let pairId = input.pair_id == null || input.pair_id === '' ? null : String(input.pair_id).trim().toLowerCase();
  if (pairId != null && !UUID.test(pairId)) fail(400, 'pair_id must be a UUID');
  let pairRole = input.pair_role == null || input.pair_role === '' ? null : pick(input.pair_role, PAIR_ROLES, 'Pair role');
  if (pairRole != null && pairId == null) fail(400, 'pair_role needs a pair_id');
  if (pairId == null) pairRole = null;
  return { projection, pair_id: pairId, pair_role: pairRole };
}

export async function insertPhoto(scope, input = {}, { dedupeSha = false } = {}) {
  const uuid = String(input.client_uuid ?? '').trim().toLowerCase();
  if (!UUID.test(uuid)) fail(400, 'client_uuid must be a UUID');
  const existing = await one(`SELECT ${SELECT} FROM field_photos p WHERE p.client_uuid=?`, [uuid]);
  if (existing) {
    if (existing.workspace_id !== scope.workspaceId || existing.project_id !== scope.projectId) fail(409, 'That client_uuid is already used.');
    return { ...photoOut(existing), duplicate: true, match: 'client_uuid' };
  }
  if (dedupeSha && input.job_id && input.sha256) {
    await requireJobAccess(scope, idOf(input.job_id, 'Job'));
    const same = await sameBytesOnJob(scope, input.job_id, input.sha256);
    if (same) return { ...photoOut(same), duplicate: true, match: 'sha256' };
  }
  const kind = input.kind == null || input.kind === '' ? 'photo' : pick(input.kind, KINDS, 'Kind');
  const stage = input.stage == null || input.stage === '' ? 'other' : pick(input.stage, STAGES, 'Stage');
  const status = input.upload_status == null || input.upload_status === '' ? 'stored' : pick(input.upload_status, UPLOAD_STATUSES, 'Upload status');
  const captionSource = input.caption_source == null || input.caption_source === '' ? null : pick(input.caption_source, CAPTION_SOURCES, 'Caption source');
  const row = {
    kind, stage, upload_status: status, caption_source: captionSource, ...pairFields(input),
    taken_at: whenOf(input.taken_at) || new Date(),
    lat: numOrNull(input.lat, 'Latitude', { min: -90, max: 90 }),
    lng: numOrNull(input.lng, 'Longitude', { min: -180, max: 180 }),
    distance_m: numOrNull(input.distance_m, 'LiDAR distance', { min: 0, max: 500 }),
    gps_accuracy_m: numOrNull(input.gps_accuracy_m, 'GPS accuracy', { min: 0, max: 1e7 }),
    device: str(input.device, { max: 2000, label: 'Device' }) || null,
    width: numOrNull(input.width, 'Width', { min: 0, max: 1e6, int: true }),
    height: numOrNull(input.height, 'Height', { min: 0, max: 1e6, int: true }),
    bytes: numOrNull(input.bytes, 'Bytes', { min: 0, max: 1e12, int: true }),
    mime: str(input.mime, { max: 100, label: 'Type' }) || null,
    original_name: str(input.original_name, { max: 255, label: 'File name' }) || null,
    sha256: input.sha256 ? str(input.sha256, { max: 64, label: 'Hash' }) : null,
    storage_path: input.storage_path ? str(input.storage_path, { max: 512, label: 'Storage path' }) : null,
    thumb: blobOf(input.thumb, 'Thumb'),
    caption: str(input.caption, { max: 5000, label: 'Caption' }) || null,
    checklist_item_id: input.checklist_item_id ? idOf(input.checklist_item_id, 'Checklist item') : null,
    created_by: input.created_by == null || input.created_by === '' ? (scope.userId ?? null) : idOf(input.created_by, 'User'),
  };
  if (row.gps_accuracy_m != null) row.gps_accuracy_m = Math.round(row.gps_accuracy_m);
  try {
    const made = await tx(async db => {
      const job = input.job_id ? await ownedJob(db, scope, input.job_id) : null;
      if (input.folder_id != null && input.folder_id !== '') row.folder_id = await ownedFolder(db, scope, input.folder_id);
      if (row.checklist_item_id) {
        const item = await db.get('SELECT i.id FROM field_checklist_items i JOIN field_checklists c ON c.id=i.checklist_id WHERE i.id=? AND c.workspace_id=? AND c.project_id=?', [row.checklist_item_id, ...scoped(scope)]);
        if (!item) fail(404, 'Checklist item not found');
      }
      const cols = Object.keys(row);
      const r = await db.run(`INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, ${cols.join(', ')}) VALUES (?,?,?,?,${cols.map(() => '?').join(',')})`,
        [...scoped(scope), job?.id ?? null, uuid, ...cols.map(c => row[c])]);
      if (job) await logPhotoEvent(db, scope, job.id, 'photo', `${kind === 'video' ? 'Video' : 'Photo'} added (${stage})${row.caption ? `: ${row.caption.slice(0, 200)}` : ''}`, { photo_stage: stage, photo_count: 1, photo_links: `/field/photo?id=${r.insertId}` });
      const out = await db.get(`SELECT ${SELECT} FROM field_photos p WHERE p.id=?`, [r.insertId]);
      emitAfter(db, scope, 'photo.created', photoData(out));
      return { ...photoOut(out), duplicate: false };
    });
    await firePhotoAutomations(scope, 'photo_uploaded', made); // 523: after commit; never throws
    return made;
  } catch (e) {
    if (e.errno === 1062) { // a racing retry of the same upload won: return its row
      const won = await one(`SELECT ${SELECT} FROM field_photos p WHERE p.client_uuid=? AND p.workspace_id=? AND p.project_id=?`, [uuid, ...scoped(scope)]);
      if (won) return { ...photoOut(won), duplicate: true };
      fail(409, 'That client_uuid is already used.'); // another tenant's row holds it
    }
    throw e;
  }
}

// Dual video: rows sharing a pair_id are the two clips of one recording. Attach the partner's id and
// role (never blobs) so the grid can badge the pair and the detail page can build the synced player.
async function attachDual(scope, items) {
  const ids = [...new Set(items.filter(i => i.pair_id).map(i => i.pair_id))];
  if (!ids.length) return items;
  const rows = await q(`SELECT id, pair_id, pair_role, kind FROM field_photos WHERE workspace_id=? AND project_id=? AND pair_id IN (${ids.map(() => '?').join(',')}) AND deleted_at IS NULL`,
    [scope.workspaceId, scope.projectId, ...ids]);
  const byPair = new Map();
  for (const r of rows) { if (!byPair.has(r.pair_id)) byPair.set(r.pair_id, []); byPair.get(r.pair_id).push(r); }
  for (const i of items) {
    if (!i.pair_id) continue;
    const partner = (byPair.get(i.pair_id) || []).find(r => r.id !== i.id);
    i.dual = partner ? { pair_id: i.pair_id, role: i.pair_role || null, partner_id: partner.id, partner_role: partner.pair_role || null } : { pair_id: i.pair_id, role: i.pair_role || null, partner_id: null, partner_role: null };
  }
  return items;
}

async function attachTags(items) {
  if (!items.length) return items;
  const rows = await q(`SELECT pt.photo_id, t.id, t.name, t.color FROM field_photo_tags pt JOIN field_tags t ON t.id=pt.tag_id WHERE pt.photo_id IN (${items.map(() => '?').join(',')}) ORDER BY t.name`, items.map(i => i.id));
  const by = new Map();
  for (const r of rows) { if (!by.has(r.photo_id)) by.set(r.photo_id, []); by.get(r.photo_id).push({ id: r.id, name: r.name, color: r.color }); }
  // tags = names (what lanes match on); tag_list = { id, name, color } for chips and pickers.
  for (const i of items) { i.tag_list = by.get(i.id) || []; i.tags = i.tag_list.map(t => t.name); }
  return items;
}

// Newest first (by id). job_id: an id, or 'none' for the "Needs job" bucket. tag: id or name. include_trash: false
// (default, trash hidden), true (both) or 'only' (the Trash view). cursor = the `next` from the previous page.
export async function listPhotos(scope, { job_id, folder_id, stage, tag, user, from, to, q: search, include_trash = false, limit = 60, cursor, kind } = {}) {
  let where = 'p.workspace_id=? AND p.project_id=?';
  const args = [...scoped(scope)];
  if (include_trash === 'only') where += ' AND p.deleted_at IS NOT NULL';
  else if (!(include_trash === true || include_trash === 'true' || include_trash === '1' || include_trash === 1)) where += ' AND p.deleted_at IS NULL';
  if (job_id === 'none' || job_id === null) where += ' AND p.job_id IS NULL';
  else if (job_id != null && job_id !== '') { where += ' AND p.job_id=?'; args.push(idOf(job_id, 'Job')); }
  if (folder_id != null && folder_id !== '') { where += ' AND p.folder_id=?'; args.push(idOf(folder_id, 'Folder')); } // photo-inbox
  if (stage) { where += ' AND p.stage=?'; args.push(pick(stage, STAGES, 'Stage')); }
  if (kind) { where += ' AND p.kind=?'; args.push(pick(kind, KINDS, 'Kind')); }
  if (user != null && user !== '') { where += ' AND p.created_by=?'; args.push(idOf(user, 'User')); }
  const f = dayOf(from, 'From'); const t = dayOf(to, 'To');
  // Inclusive business days (America/New_York): from 00:00 ET on `from` to the end of `to` in ET.
  if (f) { where += ' AND p.taken_at >= ?'; args.push(etDayStartUtc(f)); }
  if (t) { where += ' AND p.taken_at < ?'; args.push(etDayStartUtc(t, 1)); }
  if (tag != null && tag !== '') {
    if (/^\d+$/.test(String(tag))) { where += ' AND EXISTS (SELECT 1 FROM field_photo_tags x WHERE x.photo_id=p.id AND x.tag_id=?)'; args.push(Number(tag)); }
    else { where += ' AND EXISTS (SELECT 1 FROM field_photo_tags x JOIN field_tags xt ON xt.id=x.tag_id WHERE x.photo_id=p.id AND xt.project_id=p.project_id AND xt.name=?)'; args.push(String(tag).slice(0, 60)); }
  }
  if (search) {
    const s = likeOf(search);
    where += " AND (p.caption LIKE ? ESCAPE '\\\\' OR j.job_code LIKE ? ESCAPE '\\\\' OR j.address LIKE ? ESCAPE '\\\\' OR EXISTS (SELECT 1 FROM field_photo_tags x JOIN field_tags xt ON xt.id=x.tag_id WHERE x.photo_id=p.id AND xt.name LIKE ? ESCAPE '\\\\'))";
    args.push(s, s, s, s);
  }
  if (cursor != null && cursor !== '') { where += ' AND p.id < ?'; args.push(idOf(cursor, 'Cursor')); }
  const only = await photoFilterSql(scope, 'p'); where += only.sql; args.push(...only.args); // BUG-002: assigned-only roles
  const n = Math.max(1, Math.min(200, Number(limit) || 60));
  const rows = await q(`SELECT ${SELECT}, j.job_code, j.address AS job_address FROM field_photos p LEFT JOIN field_jobs j ON j.id=p.job_id WHERE ${where} ORDER BY p.id DESC LIMIT ?`, [...args, n + 1]);
  const more = rows.length > n;
  const items = await attachTags(rows.slice(0, n).map(photoOut));
  await attachDual(scope, items);
  return { items, next: more ? items[items.length - 1].id : null };
}

// Server-side only: the local original's path (photoOut never exposes it). null once Drive holds the only copy.
export async function storagePathOf(scope, id) {
  const row = await one('SELECT storage_path FROM field_photos WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Photo'), ...scoped(scope)]);
  if (!row) fail(404, 'Photo not found');
  await requirePhotoAccess(scope, id); // r11: assigned-only roles
  return row.storage_path || null;
}

export async function readPhoto(scope, id) {
  const row = await one(`SELECT ${SELECT} FROM field_photos p WHERE p.id=? AND p.workspace_id=? AND p.project_id=?`, [idOf(id, 'Photo'), ...scoped(scope)]);
  if (!row) fail(404, 'Photo not found');
  await requirePhotoAccess(scope, row.id); // BUG-002
  const photo = photoOut(row);
  await attachTags([photo]);
  await attachDual(scope, [photo]);
  const [comments, pair, job] = await Promise.all([
    listComments(scope, photo.id),
    one('SELECT * FROM field_photo_pairs WHERE workspace_id=? AND project_id=? AND (before_photo_id=? OR after_photo_id=?) ORDER BY id DESC LIMIT 1', [...scoped(scope), photo.id, photo.id]),
    photo.job_id ? one(`SELECT j.id, j.job_code, j.address, j.status, c.name AS customer_name FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id WHERE j.id=? AND j.workspace_id=?`, [photo.job_id, scope.workspaceId]) : null,
  ]);
  return { ...photo, comments, pair: pair || null, job: job || null };
}

// A field worker files an unassigned capture once. This operation never moves
// a photo already filed by someone else or brings a trashed photo back to life.
export async function filePhotoDraft(scope, { id, job_id }) {
  await requireOwnOrEdit(scope, id);
  return tx(async db => {
    const photo = await lockPhoto(db, scope, id);
    if (photo.deleted_at || photo.archived_at) fail(404, 'Photo not found');
    if (photo.job_id != null) fail(409, 'Photo already attached. Refresh to see the job.');
    const job = await db.get(`SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?
      AND deleted_at IS NULL AND archived_at IS NULL AND status NOT IN ('Canceled','Cancelled') FOR UPDATE`,
    [idOf(job_id, 'Job'), ...scoped(scope)]);
    if (!job) fail(404, 'Job not found');
    await requireJobAccess(scope, job.id);
    await db.run('UPDATE field_photos SET job_id=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?',
      [job.id, photo.id, ...scoped(scope)]);
    await logPhotoEvent(db, scope, job.id, 'photo', `Photo ${photo.id} attached`, {
      photo_stage: photo.stage, photo_count: 1, photo_links: `/field/photo?project=${scope.projectId}&id=${photo.id}`,
    });
    afterMove(db, scope, photo);
    return db.get('SELECT id, job_id, revision FROM field_photos WHERE id=? AND workspace_id=? AND project_id=?', [photo.id, ...scoped(scope)]);
  });
}

// Only the keys sent change. revision must match (409 otherwise), like updateJob.
export async function updatePhoto(scope, input = {}) {
  return tx(async db => {
    const row = await lockPhoto(db, scope, input.id);
    if (row.revision !== Number(input.revision)) fail(409, 'This photo changed. Refresh before saving.');
    const set = {};
    const said = [];
    if (input.caption !== undefined) { set.caption = str(input.caption, { max: 5000, label: 'Caption' }) || null; said.push('caption'); }
    if (input.caption_source !== undefined) set.caption_source = input.caption_source == null || input.caption_source === '' ? null : pick(input.caption_source, CAPTION_SOURCES, 'Caption source');
    else if (input.caption !== undefined) set.caption_source = 'typed';
    if (input.stage !== undefined) { set.stage = pick(input.stage, STAGES, 'Stage'); if (set.stage !== row.stage) said.push(`stage ${row.stage} → ${set.stage}`); }
    let movedTo;
    if (input.job_id !== undefined) {
      const job = input.job_id === null || input.job_id === '' || input.job_id === 'none' ? null : await ownedJob(db, scope, input.job_id);
      set.job_id = job?.id ?? null;
      if (set.job_id !== row.job_id) movedTo = job;
    }
    if (input.annotations !== undefined) {
      const a = typeof input.annotations === 'string' ? jsonOf(input.annotations) : input.annotations;
      if (input.annotations != null && input.annotations !== '' && a == null) fail(400, 'Annotations must be JSON');
      set.annotations = a == null ? null : JSON.stringify(a);
      if (set.annotations && set.annotations.length > 4 * 1024 * 1024) fail(413, 'Annotations are too large');
      said.push('annotations');
    }
    if (input.annotated_thumb !== undefined) set.annotated_thumb = blobOf(input.annotated_thumb, 'Annotated thumb');
    if (input.projection !== undefined || input.pair_id !== undefined || input.pair_role !== undefined) {
      // Pairing (or unpairing) a dual-video clip, or marking a still as 360. The merged view is
      // validated as a whole: sending pair_id alone keeps the stored role, sending pair_id null clears both.
      const merged = pairFields({
        projection: input.projection !== undefined ? input.projection : row.projection,
        pair_id: input.pair_id !== undefined ? input.pair_id : row.pair_id,
        pair_role: input.pair_role !== undefined ? input.pair_role : row.pair_role,
      });
      if (input.projection !== undefined) { set.projection = merged.projection; if (set.projection !== row.projection) said.push(merged.projection ? 'marked 360' : 'unmarked 360'); }
      if (input.pair_id !== undefined || input.pair_role !== undefined) {
        set.pair_id = merged.pair_id; set.pair_role = merged.pair_role;
        if (merged.pair_id !== row.pair_id || merged.pair_role !== row.pair_role) said.push(merged.pair_id ? `dual ${merged.pair_role || ''}`.trim() : 'dual unpaired');
      }
    }
    const cols = Object.keys(set);
    if (!cols.length) return photoOut(row);
    await db.run(`UPDATE field_photos SET ${cols.map(c => `${c}=?`).join(', ')}, revision=revision+1 WHERE id=?`, [...cols.map(c => set[c]), row.id]);
    if (movedTo !== undefined) {
      if (row.job_id) await logPhotoEvent(db, scope, row.job_id, 'photo', `Photo ${row.id} moved ${movedTo ? `to ${movedTo.job_code}` : 'to Needs job'}`);
      if (movedTo) await logPhotoEvent(db, scope, movedTo.id, 'photo', `Photo ${row.id} moved here`, { photo_stage: set.stage || row.stage, photo_count: 1 });
      if (movedTo) afterMove(db, scope, row);
    } else if (said.length && row.job_id) await logPhotoEvent(db, scope, row.job_id, 'photo', `Photo ${row.id} edited: ${said.join(', ')}`);
    return photoOut(await db.get(`SELECT ${SELECT} FROM field_photos p WHERE p.id=?`, [row.id]));
  });
}

// field-permissions-enforce (photos, 2026-10-04): a crew role (jobs.view) changes only photos it created
// (created_by = this login); changing anyone else's photo needs jobs.edit. Missing/foreign photo = 404 as usual.
export async function requireOwnOrEdit(scope, id, what = 'Changing this photo') {
  const team = await import('./team.js');
  if (await team.can(scope, 'jobs.edit')) return;
  await team.requirePerm(scope, 'jobs.view', what);
  const row = await one('SELECT created_by FROM field_photos WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Photo'), scope.workspaceId, scope.projectId]);
  if (!row) throw fail(404, 'Photo not found');
  await requirePhotoAccess(scope, id); // r11: assigned-only roles
  if (row.created_by == null || Number(row.created_by) !== Number(scope.userId)) {
    await team.requirePerm(scope, 'jobs.edit', `${what} (a photo someone else took)`);
  }
}

export async function trashPhoto(scope, { id } = {}) {
  return tx(async db => {
    const row = await lockPhoto(db, scope, id);
    if (row.deleted_at) return photoOut(row);
    await db.run('UPDATE field_photos SET deleted_at=NOW(), revision=revision+1 WHERE id=?', [row.id]);
    await logPhotoEvent(db, scope, row.job_id, 'photo', `Photo ${row.id} moved to trash`);
    return photoOut(await db.get(`SELECT ${SELECT} FROM field_photos p WHERE p.id=?`, [row.id]));
  });
}
export async function restorePhoto(scope, { id } = {}) {
  return tx(async db => {
    const row = await lockPhoto(db, scope, id);
    if (!row.deleted_at) return photoOut(row);
    await db.run('UPDATE field_photos SET deleted_at=NULL, revision=revision+1 WHERE id=?', [row.id]);
    await logPhotoEvent(db, scope, row.job_id, 'photo', `Photo ${row.id} restored from trash`);
    return photoOut(await db.get(`SELECT ${SELECT} FROM field_photos p WHERE p.id=?`, [row.id]));
  });
}
// Hard delete of photos trashed more than olderThanDays ago: the row (thumbs with it), its tags, comments and pairs,
// and the local original when one is still on disk. A Drive copy is left in Drive.
export async function purgeTrash(scope, { olderThanDays = 30 } = {}) {
  const days = numOrNull(olderThanDays, 'Days', { min: 0, max: 3650, int: true }) ?? 30;
  const out = await tx(async db => {
    const rows = await db.all('SELECT id, job_id, storage_path FROM field_photos WHERE workspace_id=? AND project_id=? AND deleted_at IS NOT NULL AND deleted_at <= DATE_SUB(NOW(), INTERVAL ? DAY) FOR UPDATE', [...scoped(scope), days]);
    if (!rows.length) return { purged: 0, ids: [], paths: [] };
    const ids = rows.map(r => r.id);
    const inList = ids.map(() => '?').join(',');
    await db.run(`DELETE FROM field_photo_tags WHERE photo_id IN (${inList})`, ids);
    await db.run(`DELETE FROM field_photo_comments WHERE workspace_id=? AND photo_id IN (${inList})`, [scope.workspaceId, ...ids]);
    await db.run(`DELETE FROM field_photo_pairs WHERE workspace_id=? AND (before_photo_id IN (${inList}) OR after_photo_id IN (${inList}))`, [scope.workspaceId, ...ids, ...ids]);
    await db.run(`DELETE FROM field_photos WHERE id IN (${inList})`, ids);
    const byJob = new Map();
    for (const r of rows) if (r.job_id) byJob.set(r.job_id, (byJob.get(r.job_id) || 0) + 1);
    for (const [jobId, n] of byJob) await logPhotoEvent(db, scope, jobId, 'photo', `${n} photo${n === 1 ? '' : 's'} deleted for good from trash`);
    return { purged: ids.length, ids, paths: rows.map(r => r.storage_path).filter(Boolean) };
  });
  // Originals are content-addressed (<sha256>.<ext>): another row may hold the same file. Unlink only when no row does.
  for (const p of [...new Set(out.paths)]) {
    const used = await one('SELECT COUNT(*) AS n FROM field_photos WHERE storage_path=?', [p]);
    if (Number(used.n)) continue;
    try { await fs.promises.unlink(p); } catch { /* already gone */ }
  }
  return out;
}

// stage (photo-inbox, optional): the stage the moved photos get on the new job (before / during / after ...).
export async function movePhotos(scope, { ids, job_id, stage } = {}) {
  const list = idList(ids);
  const newStage = stage == null || stage === '' ? null : pick(stage, STAGES, 'Stage');
  return tx(async db => {
    const job = job_id === null || job_id === '' || job_id === 'none' || job_id === undefined ? null : await ownedJob(db, scope, job_id);
    const rows = await ownedPhotos(db, scope, list);
    const moving = rows.filter(r => r.job_id !== (job?.id ?? null) || (newStage && r.stage !== newStage));
    if (!moving.length) return { moved: 0, job_id: job?.id ?? null };
    const ids2 = moving.map(r => r.id);
    await db.run(`UPDATE field_photos SET job_id=?${newStage ? ', stage=?' : ''}, revision=revision+1 WHERE id IN (${ids2.map(() => '?').join(',')})`, [job?.id ?? null, ...(newStage ? [newStage] : []), ...ids2]);
    const relocated = moving.filter(r => r.job_id !== (job?.id ?? null)); // the rest only changed stage
    const from = new Map();
    for (const r of relocated) if (r.job_id) from.set(r.job_id, (from.get(r.job_id) || 0) + 1);
    for (const [jobId, n] of from) await logPhotoEvent(db, scope, jobId, 'photo', `${n} photo${n === 1 ? '' : 's'} moved ${job ? `to ${job.job_code}` : 'to Needs job'}`);
    if (job && relocated.length) {
      await logPhotoEvent(db, scope, job.id, 'photo', `${relocated.length} photo${relocated.length === 1 ? '' : 's'} moved here${newStage ? ` (${newStage})` : ''}`, { photo_count: relocated.length });
      for (const r of relocated) afterMove(db, scope, r);
    }
    return { moved: moving.length, job_id: job?.id ?? null };
  });
}

// Written by the Drive mirror job (no revision bump: a background copy must never 409 a person's edit).
// storage_path: pass null once the local original is removed.
export async function setDriveFile(scope, { id, drive_file_id, drive_url, upload_status = 'mirrored', storage_path } = {}) {
  const status = pick(upload_status, UPLOAD_STATUSES, 'Upload status');
  const set = { upload_status: status };
  if (drive_file_id !== undefined) set.drive_file_id = drive_file_id == null ? null : str(drive_file_id, { max: 128, label: 'Drive file' });
  if (drive_url !== undefined) set.drive_url = drive_url == null ? null : str(drive_url, { max: 512, label: 'Drive URL' });
  if (storage_path !== undefined) set.storage_path = storage_path;
  const cols = Object.keys(set);
  const r = await q(`UPDATE field_photos SET ${cols.map(c => `${c}=?`).join(', ')} WHERE id=? AND workspace_id=? AND project_id=?`, [...cols.map(c => set[c]), idOf(id, 'Photo'), ...scoped(scope)]);
  if (!r.affectedRows) fail(404, 'Photo not found');
  return photoOut(await one(`SELECT ${SELECT} FROM field_photos p WHERE p.id=?`, [Number(id)]));
}

// The thumb bytes (phone-made JPEG). annotated: the rendered annotation thumb when there is one, else the plain thumb.
export async function readThumb(scope, id, { annotated = false } = {}) {
  const row = await one('SELECT thumb, annotated_thumb FROM field_photos WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Photo'), ...scoped(scope)]);
  if (!row) fail(404, 'Photo not found');
  await requirePhotoAccess(scope, id); // BUG-002
  let buffer = (annotated && row.annotated_thumb) || row.thumb;
  // r12 BUG-020: a photo uploaded without a thumb (before the server made them) gets one on first view, once.
  if (!buffer) buffer = await (await import('./photo-ingest.js')).ensureServerThumb(id).catch(() => null);
  if (!buffer) fail(404, 'This photo has no thumbnail');
  // BUG-021: rows stored before r11 may hold a thumb with EXIF GPS; clean on the way out too. One that cannot be
  // cleaned (damaged) is never served as is.
  const clean = stripMetadata(Buffer.from(buffer));
  if (!clean) fail(404, 'This photo has no usable thumbnail');
  return { buffer: clean, mime: 'image/jpeg' };
}

// ---------- tags ----------
// The eight seed tags are added the first time a project lists its tags.
export async function listTags(scope) {
  const have = await one('SELECT COUNT(*) AS n FROM field_tags WHERE workspace_id=? AND project_id=?', scoped(scope));
  if (!Number(have.n)) {
    await q(`INSERT IGNORE INTO field_tags (workspace_id, project_id, name) VALUES ${SEED_TAGS.map(() => '(?,?,?)').join(',')}`, SEED_TAGS.flatMap(n => [...scoped(scope), n]));
  }
  const rows = await q(`SELECT t.id, t.name, t.color, (SELECT COUNT(*) FROM field_photo_tags pt JOIN field_photos p ON p.id=pt.photo_id WHERE pt.tag_id=t.id AND p.deleted_at IS NULL) AS photos
    FROM field_tags t WHERE t.workspace_id=? AND t.project_id=? ORDER BY t.name`, scoped(scope));
  return rows.map(r => ({ ...r, photos: Number(r.photos) }));
}
// By name (case as typed; the unique key is per project). Sending an existing name updates its color.
export async function upsertTag(scope, { name, color } = {}) {
  const n = str(name, { max: 60, min: 1, label: 'Tag name' });
  const c = color === undefined ? undefined : str(color, { max: 20, label: 'Color' });
  if (c && !/^(#[0-9a-fA-F]{3,8}|[a-z-]{1,20})$/.test(c)) fail(400, 'Color must be a #hex value or a color name');
  if (c === undefined) await q('INSERT IGNORE INTO field_tags (workspace_id, project_id, name) VALUES (?,?,?)', [...scoped(scope), n]);
  else await q('INSERT INTO field_tags (workspace_id, project_id, name, color) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE color=VALUES(color)', [...scoped(scope), n, c]);
  return one('SELECT id, name, color FROM field_tags WHERE workspace_id=? AND project_id=? AND name=?', [...scoped(scope), n]);
}
export async function tagPhotos(scope, { ids, tag_ids, remove = false } = {}) {
  const photos = idList(ids);
  const tags = idList(tag_ids, 'Tags');
  const off = remove === true || remove === 'true' || remove === '1' || remove === 1;
  const out = await tx(async db => {
    const rows = await ownedPhotos(db, scope, photos);
    const tagRows = await db.all(`SELECT id, name FROM field_tags WHERE workspace_id=? AND project_id=? AND id IN (${tags.map(() => '?').join(',')})`, [...scoped(scope), ...tags]);
    if (tagRows.length !== tags.length) fail(404, 'Tag not found');
    const pairs = photos.flatMap(p => tags.map(t => [p, t]));
    let changed;
    if (off) changed = (await db.run(`DELETE FROM field_photo_tags WHERE photo_id IN (${photos.map(() => '?').join(',')}) AND tag_id IN (${tags.map(() => '?').join(',')})`, [...photos, ...tags])).affectedRows;
    else changed = (await db.run(`INSERT IGNORE INTO field_photo_tags (photo_id, tag_id) VALUES ${pairs.map(() => '(?,?)').join(',')}`, pairs.flat())).affectedRows;
    if (changed) {
      const names = tagRows.map(t => t.name).join(', ');
      const byJob = new Map();
      for (const r of rows) if (r.job_id) byJob.set(r.job_id, (byJob.get(r.job_id) || 0) + 1);
      for (const [jobId, n] of byJob) await logPhotoEvent(db, scope, jobId, 'photo', `${off ? 'Untagged' : 'Tagged'} ${n} photo${n === 1 ? '' : 's'}: ${names}`);
    }
    await db.run(`UPDATE field_photos SET revision=revision+1 WHERE id IN (${photos.map(() => '?').join(',')})`, photos);
    if (changed && !off) emitAfter(db, scope, 'photo.tagged', { photo_ids: photos.map(Number), tags: tagRows.map(t => ({ id: Number(t.id), name: t.name })) });
    return { changed: Number(changed), photos: photos.length, tags: tags.length, removed: off };
  });
  // 523: Assistant Automations fire on a real tag addition, after commit; never throws.
  if (out.changed && !off) {
    for (const pid of photos) {
      const row = await one('SELECT id, job_id, stage FROM field_photos WHERE id=? AND workspace_id=? AND project_id=?', [pid, ...scoped(scope)]);
      if (row) await firePhotoAutomations(scope, 'photo_tagged', row);
    }
  }
  return out;
}

// ---------- comments ----------
// author: a user id or a guest's name (public guest links). Defaults to the signed-in user id.
export async function addComment(scope, { photo_id, author, body, mentions = [] } = {}) {
  const text = str(body, { max: 5000, min: 1, label: 'Comment' });
  const who = author == null || author === '' ? String(scope.userId ?? '') : str(author, { max: 120, label: 'Author' });
  if (!who) fail(400, 'Author is required');
  const m = [].concat(typeof mentions === 'string' ? (jsonOf(mentions) ?? mentions.split(',')) : (mentions ?? [])).map(x => String(x).trim()).filter(Boolean).slice(0, 50).map(x => idOf(x, 'Mention'));
  return tx(async db => {
    const photo = await db.get('SELECT id, job_id FROM field_photos WHERE id=? AND workspace_id=? AND project_id=?', [idOf(photo_id, 'Photo'), ...scoped(scope)]);
    if (!photo) fail(404, 'Photo not found');
    await requirePhotoAccess(scope, photo.id); // BUG-002
    const r = await db.run('INSERT INTO field_photo_comments (workspace_id, project_id, photo_id, job_id, author, body, mentions) VALUES (?,?,?,?,?,?,?)',
      [...scoped(scope), photo.id, photo.job_id, who, text, JSON.stringify(m)]);
    await logPhotoEvent(db, scope, photo.job_id, 'photo', `Comment on photo ${photo.id}: ${text.slice(0, 300)}`);
    const row = await db.get('SELECT * FROM field_photo_comments WHERE id=?', [r.insertId]);
    emitAfter(db, scope, 'comment.created', commentData(row));
    return { ...row, mentions: jsonOf(row.mentions) || [] };
  });
}
export async function listComments(scope, photo_id) {
  await requirePhotoAccess(scope, idOf(photo_id, 'Photo')); // r11: assigned-only roles
  const rows = await q('SELECT * FROM field_photo_comments WHERE workspace_id=? AND project_id=? AND photo_id=? ORDER BY id', [...scoped(scope), idOf(photo_id, 'Photo')]);
  return rows.map(r => ({ ...r, mentions: jsonOf(r.mentions) || [] }));
}
export async function removeComment(scope, { id } = {}) {
  return tx(async db => {
    const row = await db.get('SELECT id, photo_id, job_id FROM field_photo_comments WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Comment'), ...scoped(scope)]);
    if (!row) fail(404, 'Comment not found');
    await requirePhotoAccess(scope, row.photo_id); // r11: assigned-only roles
    await db.run('DELETE FROM field_photo_comments WHERE id=?', [row.id]);
    await logPhotoEvent(db, scope, row.job_id, 'photo', `Comment removed from photo ${row.photo_id}`);
    return { id: row.id };
  });
}

// ---------- before/after pairs ----------
export async function createPair(scope, { job_id, before_photo_id, after_photo_id, title } = {}) {
  const b = idOf(before_photo_id, 'Before photo'); const a = idOf(after_photo_id, 'After photo');
  if (a === b) fail(400, 'Pick two different photos');
  return tx(async db => {
    const rows = await ownedPhotos(db, scope, [b, a]);
    const before = rows.find(r => r.id === b);
    const job = job_id ? await ownedJob(db, scope, job_id) : null;
    const jobId = job?.id ?? before.job_id ?? null;
    const t = str(title, { max: 160, label: 'Title' });
    const r = await db.run('INSERT INTO field_photo_pairs (workspace_id, project_id, job_id, before_photo_id, after_photo_id, title) VALUES (?,?,?,?,?,?)', [...scoped(scope), jobId, b, a, t]);
    await logPhotoEvent(db, scope, jobId, 'photo', `Before/after pair made: photos ${b} and ${a}${t ? ` (${t})` : ''}`);
    return db.get('SELECT * FROM field_photo_pairs WHERE id=?', [r.insertId]);
  });
}
// job_id omitted = every pair in the project.
export async function listPairs(scope, job_id) {
  if (job_id == null || job_id === '') { const only = await jobFilterSql(scope, 'job_id'); return q(`SELECT * FROM field_photo_pairs WHERE workspace_id=? AND project_id=?${only.sql} ORDER BY id DESC LIMIT 500`, [...scoped(scope), ...only.args]); } // BUG-002
  await requireJobAccess(scope, idOf(job_id, 'Job'));
  return q('SELECT * FROM field_photo_pairs WHERE workspace_id=? AND project_id=? AND job_id=? ORDER BY id DESC', [...scoped(scope), idOf(job_id, 'Job')]);
}
export async function removePair(scope, { id } = {}) {
  return tx(async db => {
    const row = await db.get('SELECT * FROM field_photo_pairs WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Pair'), ...scoped(scope)]);
    if (!row) fail(404, 'Pair not found');
    if (row.job_id != null) await requireJobAccess(scope, row.job_id, 'Pair not found'); // r11: assigned-only roles
    await db.run('DELETE FROM field_photo_pairs WHERE id=?', [row.id]);
    await logPhotoEvent(db, scope, row.job_id, 'photo', `Before/after pair removed (photos ${row.before_photo_id} and ${row.after_photo_id})`);
    return { id: row.id };
  });
}

// ---------- feed / dashboard counts ----------
// One row per (Eastern business day, user): photos, videos (trash excluded) and comments made that day. user =
// created_by for photos and author for comments (a user id, or a guest name). from/to are inclusive ET days, like
// listPhotos. Rows are grouped here (MySQL time zone tables are not guaranteed to be loaded for CONVERT_TZ).
export async function photoCounts(scope, { from, to } = {}) {
  const f = dayOf(from, 'From'); const t = dayOf(to, 'To');
  const range = `${f ? ' AND created_at >= ?' : ''}${t ? ' AND created_at < ?' : ''}`;
  const rangeArgs = [...(f ? [etDayStartUtc(f)] : []), ...(t ? [etDayStartUtc(t, 1)] : [])];
  const [photoRows, commentRows] = await Promise.all([
    q(`SELECT created_at, created_by AS user, kind FROM field_photos WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL${range} LIMIT 100000`, [...scoped(scope), ...rangeArgs]),
    q(`SELECT created_at, author AS user FROM field_photo_comments WHERE workspace_id=? AND project_id=?${range} LIMIT 100000`, [...scoped(scope), ...rangeArgs]),
  ]);
  const out = new Map();
  const bucket = (at, user) => {
    const day = businessDay(at instanceof Date ? at : new Date(at)).date;
    const u = user == null ? null : String(user);
    const k = `${day}|${u ?? ''}`;
    if (!out.has(k)) out.set(k, { day, user: u, photos: 0, videos: 0, comments: 0 });
    return out.get(k);
  };
  for (const r of photoRows) bucket(r.created_at, r.user)[r.kind === 'video' ? 'videos' : 'photos'] += 1;
  for (const r of commentRows) bucket(r.created_at, r.user).comments += 1;
  return [...out.values()].sort((a, b) => (a.day === b.day ? String(a.user).localeCompare(String(b.user)) : b.day.localeCompare(a.day)));
}

// Open jobs (not Paid, Canceled or archived) with no photo in the last `days` days, oldest last photo first.
export async function jobsWithoutRecentPhotos(scope, { days = 7 } = {}) {
  const d = numOrNull(days, 'Days', { min: 1, max: 3650, int: true }) ?? 7;
  const only = await jobFilterSql(scope, 'j.id'); // r11: assigned-only roles
  return q(`SELECT j.id, j.id AS job_id, j.job_code, j.job_code AS code, c.name AS customer, j.address, j.status, MAX(p.created_at) AS last_photo_at, COUNT(p.id) AS photos
    FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id LEFT JOIN field_photos p ON p.job_id=j.id AND p.deleted_at IS NULL
    WHERE j.workspace_id=? AND j.project_id=? AND j.archived_at IS NULL AND j.status NOT IN ('Paid','Canceled')${only.sql}
    GROUP BY j.id, j.job_code, c.name, j.address, j.status
    HAVING last_photo_at IS NULL OR last_photo_at < DATE_SUB(NOW(), INTERVAL ? DAY)
    ORDER BY MAX(p.created_at) IS NOT NULL, MAX(p.created_at), j.id LIMIT 500`, [...scoped(scope), ...only.args, d]).then(rows => rows.map(r => ({ ...r, photos: Number(r.photos) })));
}

// ---------- r11 photos (BQ-13): geofence auto-filing radius ----------
// The Camera auto-selects a job when the phone's GPS fix is inside the job's circle: the job's lat/lng and this radius
// (field_job_geofences, migration 123; DEFAULT_GEOFENCE_M when a job has no row). The match itself runs on the phone
// (public/camera-core.js geofenceMatch, haversine); the job list it sees is the login's own (assigned-only roles get
// only their assigned jobs from listJobs), so a crew is never auto-filed onto a job it may not see.
export const DEFAULT_GEOFENCE_M = 150;
export const MIN_GEOFENCE_M = 25;
export const MAX_GEOFENCE_M = 2000;
// Map job_id -> radius_m for the jobs that have a saved radius (others use DEFAULT_GEOFENCE_M).
export async function geofenceRadii(scope, jobIds) {
  const ids = [...new Set([].concat(jobIds || []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!ids.length) return new Map();
  const rows = await q(`SELECT job_id, radius_m FROM field_job_geofences WHERE workspace_id=? AND project_id=? AND job_id IN (${ids.map(() => '?').join(',')})`, [...scoped(scope), ...ids]);
  return new Map(rows.map(r => [Number(r.job_id), Number(r.radius_m)]));
}
export async function readGeofence(scope, jobId) {
  const job = await one('SELECT id, lat, lng FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [idOf(jobId, 'Job'), ...scoped(scope)]);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(scope, job.id);
  const r = (await geofenceRadii(scope, [job.id])).get(Number(job.id));
  return { job_id: Number(job.id), lat: job.lat == null ? null : Number(job.lat), lng: job.lng == null ? null : Number(job.lng), radius_m: r ?? DEFAULT_GEOFENCE_M, default: r == null, default_m: DEFAULT_GEOFENCE_M };
}
// radius_m null/'' = back to the default. Caller checks jobs.edit.
export async function setGeofence(scope, { job_id, radius_m } = {}) {
  const job = await one('SELECT id, job_code FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [idOf(job_id, 'Job'), ...scoped(scope)]);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(scope, job.id);
  const clear = radius_m == null || String(radius_m).trim() === '';
  const m = clear ? null : Math.round(numOrNull(radius_m, `Radius (${MIN_GEOFENCE_M} to ${MAX_GEOFENCE_M} m)`, { min: MIN_GEOFENCE_M, max: MAX_GEOFENCE_M }));
  await tx(async db => {
    if (clear) await db.run('DELETE FROM field_job_geofences WHERE job_id=? AND workspace_id=? AND project_id=?', [job.id, ...scoped(scope)]);
    else {
      await db.run('INSERT INTO field_job_geofences (job_id, workspace_id, project_id, radius_m, updated_by) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE radius_m=VALUES(radius_m), updated_by=VALUES(updated_by)',
        [job.id, ...scoped(scope), m, scope.userId ?? null]);
    }
    await writeLog(db, scope, job.id, 'photo', clear ? `Camera auto-filing radius back to the default ${DEFAULT_GEOFENCE_M} m` : `Camera auto-filing radius set to ${m} m`);
  });
  return readGeofence(scope, job.id);
}
