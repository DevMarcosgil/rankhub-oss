// src/field/photo-inbox.js
// Photo Inbox (2026-10-23, Marcos): a big batch of photos lands unfiled in a folder (an upload batch or a Google Photos
// import), then gets sorted onto jobs a selection at a time. "Unfiled" is the existing "Needs job" bucket
// (field_photos.job_id IS NULL); a folder (field_photo_folders, migration 320) only groups how the photos arrived, and a
// photo keeps its folder_id after it is filed, so a folder can show "312 unfiled of 1,204".
// Filing itself is photos.movePhotos (jobs.edit, field_log on both jobs, Drive copy queued or moved).
// Auto-file by GPS: a photo whose location sits inside exactly one job's Camera circle (field_job_geofences, default
// 150 m) is filed to that job; inside two circles or none, it stays for a person. Nothing is filed without a person
// pressing the button: the plan is shown first (apply=false) and only the shown plan's photos are moved.
import { q, one } from '../db.js';
import { fail, str, idOf } from '../crm/store.js';
import * as photos from './photos.js';
import * as field from './store.js';
import { photoFilterSql } from './job-access.js';

export const FOLDER_SOURCES = ['upload', 'gphotos'];
export const INBOX_PAGE = 200;
export const AUTOFILE_MAX = 5000;
const scoped = scope => [scope.workspaceId, scope.projectId];
const dayOfEt = (v) => (v ? field.businessDay(v instanceof Date ? v : new Date(v)).date : 'Undated');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "Upload Oct 23, 2026" / "Google Photos Oct 23, 2026", in business (Eastern) time.
export function defaultFolderName(source = 'upload', at = new Date()) {
  const [y, m, d] = field.businessDay(at).date.split('-').map(Number);
  return `${source === 'gphotos' ? 'Google Photos' : 'Upload'} ${MONTHS[m - 1]} ${d}, ${y}`;
}

export async function createFolder(scope, { name, source = 'upload' } = {}) {
  const src = FOLDER_SOURCES.includes(String(source)) ? String(source) : 'upload';
  const nm = str(name, { max: 120, label: 'Folder name' }) || defaultFolderName(src);
  const r = await q('INSERT INTO field_photo_folders (workspace_id, project_id, name, source, created_by) VALUES (?,?,?,?,?)', [...scoped(scope), nm, src, scope.userId ?? null]);
  return readFolder(scope, r.insertId);
}

export async function readFolder(scope, id) {
  const f = await one('SELECT id, name, source, created_by, archived_at, created_at FROM field_photo_folders WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Folder'), ...scoped(scope)]);
  if (!f) fail(404, 'Folder not found');
  return { ...f, id: Number(f.id) };
}

export async function renameFolder(scope, { id, name } = {}) {
  const f = await readFolder(scope, id);
  const nm = str(name, { max: 120, label: 'Folder name' });
  if (!nm) fail(400, 'Type a folder name.');
  await q('UPDATE field_photo_folders SET name=? WHERE id=? AND workspace_id=?', [nm, f.id, scope.workspaceId]);
  return readFolder(scope, f.id);
}

// Archive hides a folder from the inbox list; its photos are not touched (unfiled ones stay in "All unfiled").
export async function archiveFolder(scope, { id, archived = true } = {}) {
  const f = await readFolder(scope, id);
  await q(`UPDATE field_photo_folders SET archived_at=${archived ? 'NOW()' : 'NULL'} WHERE id=? AND workspace_id=?`, [f.id, scope.workspaceId]);
  return readFolder(scope, f.id);
}

// Live folders, newest first, each with its unfiled / total photo counts (trash excluded). Assigned-only roles count
// only photos they may see, like every other photo list. A folder that stayed empty for an hour (a Google Photos window
// closed without picking, an upload that never started) is left out of the list.
export async function listFolders(scope) {
  const only = await photoFilterSql(scope, 'p');
  const rows = await q(`SELECT f.id, f.name, f.source, f.created_at,
      COUNT(p.id) AS total, COALESCE(SUM(p.job_id IS NULL), 0) AS unfiled
    FROM field_photo_folders f
    LEFT JOIN field_photos p ON p.folder_id=f.id AND p.workspace_id=f.workspace_id AND p.project_id=f.project_id AND p.deleted_at IS NULL${only.sql}
    WHERE f.workspace_id=? AND f.project_id=? AND f.archived_at IS NULL
    GROUP BY f.id, f.name, f.source, f.created_at
    HAVING COUNT(p.id) > 0 OR f.created_at > NOW() - INTERVAL 1 HOUR
    ORDER BY f.id DESC LIMIT 200`, [...only.args, ...scoped(scope)]);
  return rows.map(r => ({ id: Number(r.id), name: r.name, source: r.source, created_at: r.created_at, total: Number(r.total), unfiled: Number(r.unfiled) }));
}

export async function unfiledCount(scope) {
  const only = await photoFilterSql(scope, 'p');
  const r = await one(`SELECT COUNT(*) AS n FROM field_photos p WHERE p.workspace_id=? AND p.project_id=? AND p.job_id IS NULL AND p.deleted_at IS NULL${only.sql}`, [...scoped(scope), ...only.args]);
  return Number(r?.n || 0);
}

// The jobs a person can file to: open jobs (not Paid / Canceled), with the Camera circle for GPS suggestions.
export async function fileableJobs(scope) {
  const all = await field.listJobs(scope, {}); // assigned-only roles: their assigned jobs only (BUG-002)
  const open = all.filter(j => !['Paid', 'Canceled'].includes(j.status));
  const radii = await photos.geofenceRadii(scope, open.map(j => j.id));
  const num = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  return open.map(j => ({
    id: Number(j.id), job_code: j.job_code, customer_name: j.customer_name || '', address: j.address || '', status: j.status || '',
    lat: num(j.lat), lng: num(j.lng), radius_m: radii.get(Number(j.id)) ?? photos.DEFAULT_GEOFENCE_M,
  }));
}

const toRad = d => d * Math.PI / 180;
export function distanceM(a, b) {
  const R = 6371000;
  const dLat = toRad(b.lat - a.lat); const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Pure. photos: [{ id, lat, lng }], jobs: [{ id, job_code, lat, lng, radius_m }]. A photo inside exactly one job's
// circle goes to that job; inside two or more it is 'ambiguous'; outside all 'no_match'; without a location 'no_gps'.
// Returns { groups: [{ job_id, job_code, ids }] (biggest first), ambiguous: ids, no_match: ids, no_gps: ids }.
export function planAutoFile(list, jobs, { defaultRadius = photos.DEFAULT_GEOFENCE_M } = {}) {
  const pinned = (jobs || []).filter(j => Number.isFinite(j.lat) && Number.isFinite(j.lng) && j.lat !== null && j.lng !== null);
  const by = new Map(); const ambiguous = []; const noMatch = []; const noGps = [];
  for (const p of list || []) {
    if (p.lat == null || p.lng == null || !Number.isFinite(Number(p.lat)) || !Number.isFinite(Number(p.lng))) { noGps.push(p.id); continue; }
    const at = { lat: Number(p.lat), lng: Number(p.lng) };
    const inside = pinned.filter(j => distanceM(at, j) <= (Number(j.radius_m) > 0 ? Number(j.radius_m) : defaultRadius));
    if (inside.length === 1) {
      const j = inside[0];
      if (!by.has(j.id)) by.set(j.id, { job_id: j.id, job_code: j.job_code, customer_name: j.customer_name || '', ids: [] });
      by.get(j.id).ids.push(p.id);
    } else if (inside.length > 1) ambiguous.push(p.id);
    else noMatch.push(p.id);
  }
  const groups = [...by.values()].sort((a, b) => b.ids.length - a.ids.length || a.job_id - b.job_id);
  return { groups, ambiguous, no_match: noMatch, no_gps: noGps };
}

// apply=false: the plan only. apply=true: files each group (photos.movePhotos, 500 at a time).
export async function autoFile(scope, { folder_id, apply = false } = {}) {
  const only = await photoFilterSql(scope, 'p');
  let where = 'p.workspace_id=? AND p.project_id=? AND p.job_id IS NULL AND p.deleted_at IS NULL';
  const args = [...scoped(scope)];
  if (folder_id != null && folder_id !== '' && folder_id !== 'all') { where += ' AND p.folder_id=?'; args.push((await readFolder(scope, folder_id)).id); }
  const rows = await q(`SELECT p.id, p.lat, p.lng FROM field_photos p WHERE ${where}${only.sql} ORDER BY p.id LIMIT ?`, [...args, ...only.args, AUTOFILE_MAX]);
  const plan = planAutoFile(rows.map(r => ({ id: Number(r.id), lat: r.lat == null ? null : Number(r.lat), lng: r.lng == null ? null : Number(r.lng) })), await fileableJobs(scope));
  const out = { ...plan, matched: plan.groups.reduce((n, g) => n + g.ids.length, 0), considered: rows.length, applied: false, filed: 0 };
  if (!(apply === true || apply === 'true' || apply === '1' || apply === 1)) return out;
  for (const g of plan.groups) {
    for (let i = 0; i < g.ids.length; i += 500) out.filed += (await photos.movePhotos(scope, { ids: g.ids.slice(i, i + 500), job_id: g.job_id })).moved;
  }
  out.applied = true;
  return out;
}

// The /field/photo-inbox page model. qy: folder (id | 'all'), cursor.
export async function inboxView(scope, qy = {}) {
  const folderParam = /^\d+$/.test(String(qy.folder ?? '')) ? String(qy.folder) : 'all';
  const [folders, unfiled, jobs, tags] = await Promise.all([listFolders(scope), unfiledCount(scope), fileableJobs(scope), photos.listTags(scope)]);
  const folder = folderParam === 'all' ? null : await readFolder(scope, folderParam);
  const cursor = /^\d+$/.test(String(qy.cursor ?? '')) ? String(qy.cursor) : undefined;
  const page = await photos.listPhotos(scope, { job_id: 'none', folder_id: folder?.id, limit: INBOX_PAGE, cursor });
  const items = page.items.map(p => ({ id: p.id, kind: p.kind, thumb_url: p.thumb_url, has_thumb: p.has_thumb, taken_at: p.taken_at, lat: p.lat, lng: p.lng, caption: p.caption || '', original_name: p.original_name || '', day: dayOfEt(p.taken_at), folder_id: p.folder_id == null ? null : Number(p.folder_id) }));
  items.sort((a, b) => (b.day < a.day ? -1 : b.day > a.day ? 1 : (new Date(b.taken_at) - new Date(a.taken_at)) || b.id - a.id));
  const days = [];
  for (const it of items) { const last = days[days.length - 1]; if (last && last.day === it.day) last.items.push(it); else days.push({ day: it.day, items: [it] }); }
  return { folders, folder, folderParam, unfiled, items, days, next: page.next, jobs, tags: tags.map(t => ({ id: t.id, name: t.name })), stages: photos.STAGES, page_size: INBOX_PAGE };
}
