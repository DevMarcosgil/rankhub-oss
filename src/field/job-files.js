// Folders for photos and documents on one job, and a group by room, roof face, or line.
// Select all applies the folder or the group to every item currently listed.
// A trashed photo is left out. A document is listed only with documents.view, and an owner-only
// document only for an owner or admin. Filing a document also needs documents.edit.
import fs from 'node:fs';
import { q } from '../db.js';
import { tx, fail, str, idOf } from '../crm/store.js';
import { requireJobAccess } from './job-access.js';
import * as team from './team.js';
import { zipRawStream } from '../util/zip.js';
import { openDocumentStream } from './documents.js';
import { localPath } from './files.js';

const ownerRole = (scope) => scope?.role === 'owner' || scope?.role === 'admin';

async function jobOf(scope, jobId) {
  const id = idOf(jobId, 'Job');
  const job = await q('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!job.length) fail(404, 'Job not found');
  await requireJobAccess(scope, job[0].id, 'Job not found');
  return job[0];
}

async function areaOnJob(db, scope, jobId, areaId) {
  const row = await db.get(`SELECT a.id FROM field_estimate_areas a
    JOIN field_estimates e ON e.id=a.estimate_id AND e.workspace_id=a.workspace_id AND e.project_id=a.project_id
    JOIN field_jobs j ON j.id=e.job_id AND j.workspace_id=e.workspace_id AND j.project_id=e.project_id
    WHERE a.id=? AND e.job_id=? AND j.id=? AND a.workspace_id=? AND a.project_id=? AND e.deleted_at IS NULL`,
    [areaId, jobId, jobId, scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'That room or roof face is not on this job.');
  return Number(row.id);
}

async function lineOnJob(db, scope, jobId, lineId) {
  const row = await db.get(`SELECT i.id FROM field_estimate_items i
    JOIN field_estimates e ON e.id=i.estimate_id AND e.workspace_id=i.workspace_id AND e.project_id=i.project_id
    JOIN field_jobs j ON j.id=e.job_id AND j.workspace_id=e.workspace_id AND j.project_id=e.project_id
    WHERE i.id=? AND e.job_id=? AND j.id=? AND i.workspace_id=? AND i.project_id=? AND e.deleted_at IS NULL`,
    [lineId, jobId, jobId, scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'That line is not on this job.');
  return Number(row.id);
}

export async function listJobFiles(scope, jobId, group = '') {
  const job = await jobOf(scope, jobId);
  const folders = await q('SELECT id, name FROM field_job_folders WHERE job_id=? AND workspace_id=? AND project_id=? ORDER BY name, id', [job.id, scope.workspaceId, scope.projectId]);
  const photos = await q('SELECT id, original_name AS name, job_folder_id, group_area_id, group_item_id FROM field_photos WHERE job_id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL ORDER BY id', [job.id, scope.workspaceId, scope.projectId]);
  let docs = [];
  if (await team.can(scope, 'documents.view')) {
    const ownerSql = ownerRole(scope) ? '' : " AND access <> 'owner'";
    docs = await q(`SELECT id, name, job_folder_id, group_area_id, group_item_id FROM field_documents WHERE job_id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL${ownerSql} ORDER BY id`, [job.id, scope.workspaceId, scope.projectId]);
  }
  const areas = await q(`SELECT a.id, a.name, a.kind FROM field_estimate_areas a
    JOIN field_estimates e ON e.id=a.estimate_id AND e.workspace_id=a.workspace_id AND e.project_id=a.project_id
    JOIN field_jobs j ON j.id=e.job_id AND j.workspace_id=e.workspace_id AND j.project_id=e.project_id
    WHERE e.job_id=? AND j.id=? AND e.workspace_id=? AND e.project_id=? AND e.deleted_at IS NULL AND a.kind IN ('room','roof')
    ORDER BY a.kind, a.name, a.id`, [job.id, job.id, scope.workspaceId, scope.projectId]);
  const lines = await q(`SELECT i.id, i.data FROM field_estimate_items i
    JOIN field_estimates e ON e.id=i.estimate_id AND e.workspace_id=i.workspace_id AND e.project_id=i.project_id
    JOIN field_jobs j ON j.id=e.job_id AND j.workspace_id=e.workspace_id AND j.project_id=e.project_id
    WHERE e.job_id=? AND j.id=? AND e.workspace_id=? AND e.project_id=? AND e.deleted_at IS NULL AND i.kind='item'
    ORDER BY i.id`, [job.id, job.id, scope.workspaceId, scope.projectId]);
  const items = [
    ...photos.map((p) => ({ kind: 'photo', id: Number(p.id), name: p.name || 'Photo', folder_id: p.job_folder_id == null ? null : Number(p.job_folder_id), area_id: p.group_area_id == null ? null : Number(p.group_area_id), item_id: p.group_item_id == null ? null : Number(p.group_item_id) })),
    ...docs.map((d) => ({ kind: 'document', id: Number(d.id), name: d.name, folder_id: d.job_folder_id == null ? null : Number(d.job_folder_id), area_id: d.group_area_id == null ? null : Number(d.group_area_id), item_id: d.group_item_id == null ? null : Number(d.group_item_id) })),
  ];
  const lineNames = lines.map((l) => { let name = ''; try { name = JSON.parse(l.data).description || ''; } catch { name = ''; } return { id: Number(l.id), name: name || `Line ${l.id}` }; });
  return {
    folders: folders.map((f) => ({ id: Number(f.id), name: f.name })),
    areas: areas.map((a) => ({ id: Number(a.id), name: a.name, kind: a.kind })),
    lines: lineNames,
    items: filterGroup(items, group, areas.map((a) => ({ id: Number(a.id), kind: a.kind }))),
  };
}

export function filterGroup(items, group, areas) {
  if (group === 'room') {
    const rooms = new Set(areas.filter((a) => a.kind === 'room').map((a) => a.id));
    return items.filter((i) => i.area_id && rooms.has(i.area_id));
  }
  if (group === 'roof') {
    const roofs = new Set(areas.filter((a) => a.kind === 'roof').map((a) => a.id));
    return items.filter((i) => i.area_id && roofs.has(i.area_id));
  }
  if (group === 'line') return items.filter((i) => i.item_id);
  return items;
}

// Apply to the already-authorized, already-grouped read model only. Filing and ZIP retain
// their existing explicit selection semantics; the filtered UI does not offer "Select all".
export const fileKindOf = value => value === 'photo' || value === 'document' ? value : '';
export function filterFileKind(items, value) {
  const kind = fileKindOf(value);
  return kind ? items.filter(item => item.kind === kind) : items;
}

export async function saveFolder(scope, input = {}) {
  const job = await jobOf(scope, input.job_id);
  const name = str(input.name, { max: 120, min: 1, label: 'Folder name' });
  const r = await q('INSERT INTO field_job_folders (workspace_id, project_id, job_id, name) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, job.id, name]);
  return { id: Number(r.insertId), name, job_id: Number(job.id) };
}

export async function fileItems(scope, input = {}) {
  const job = await jobOf(scope, input.job_id);
  const all = input.all === '1' || input.all === 1 || input.all === true;
  const page = await listJobFiles(scope, job.id, input.group || '');
  const picks = all ? page.items : [].concat(input.pick || []).map((s) => { const [kind, id] = String(s).split(':'); return { kind, id: Number(id) }; }).filter((p) => p.id);
  if (!picks.length) fail(400, 'Select a photo or a document, or select all.');
  if (picks.some((p) => p.kind === 'document')) {
    if (!(await team.can(scope, 'documents.view'))) fail(404, 'Item not found');
    if (!(await team.can(scope, 'documents.edit'))) fail(403, 'Filing a document needs the "documents.edit" permission.');
  }
  const folderId = input.folder_id === '' || input.folder_id == null ? null : idOf(input.folder_id, 'Folder');
  const areaId = input.area_id === '' || input.area_id == null ? null : idOf(input.area_id, 'Room or roof face');
  const itemId = input.line_id === '' || input.line_id == null ? null : idOf(input.line_id, 'Line');
  return tx(async (db) => {
    if (folderId) {
      const folder = await db.get('SELECT id FROM field_job_folders WHERE id=? AND job_id=? AND workspace_id=? AND project_id=?', [folderId, job.id, scope.workspaceId, scope.projectId]);
      if (!folder) fail(404, 'Folder not found');
    }
    const area = areaId ? await areaOnJob(db, scope, job.id, areaId) : null;
    const line = itemId ? await lineOnJob(db, scope, job.id, itemId) : null;
    const sets = [];
    const vals = [];
    if (folderId) { sets.push('job_folder_id=?'); vals.push(folderId); }
    if (area) { sets.push('group_area_id=?'); vals.push(area); }
    if (line) { sets.push('group_item_id=?'); vals.push(line); }
    if (!sets.length) fail(400, 'Choose a folder, a room, a roof face, or a line.');
    for (const p of picks) {
      if (p.kind === 'photo') {
        const row = await db.get('SELECT id FROM field_photos WHERE id=? AND job_id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [p.id, job.id, scope.workspaceId, scope.projectId]);
        if (!row) fail(404, 'Item not found');
        await db.run(`UPDATE field_photos SET ${sets.join(', ')} WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL`, [...vals, p.id, scope.workspaceId, scope.projectId]);
      } else if (p.kind === 'document') {
        const row = await db.get('SELECT id, access FROM field_documents WHERE id=? AND job_id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [p.id, job.id, scope.workspaceId, scope.projectId]);
        if (!row) fail(404, 'Item not found');
        if (row.access === 'owner' && !ownerRole(scope)) fail(404, 'Item not found');
        await db.run(`UPDATE field_documents SET ${sets.join(', ')} WHERE id=? AND workspace_id=? AND project_id=?`, [...vals, p.id, scope.workspaceId, scope.projectId]);
      } else fail(400, 'Unknown item');
    }
    return { filed: picks.length };
  });
}


const ZIP_MAX_FILES = 500;
const ZIP_MAX_BYTES = 1024 * 1024 * 1024;

function safeName(name, fallback) {
  const raw = String(name || fallback || 'file').replace(/[\\/]+/g, '_').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[.]+/, '') || fallback || 'file';
  return raw.slice(0, 120);
}

function uniqueName(used, name) {
  if (!used.has(name)) { used.add(name); return name; }
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let n = 2;
  while (used.has(`${stem}-${n}${ext}`)) n += 1;
  const next = `${stem}-${n}${ext}`;
  used.add(next);
  return next;
}

export async function picksForJob(scope, input = {}) {
  const job = await jobOf(scope, input.job_id);
  const all = input.all === '1' || input.all === 1 || input.all === true;
  const page = await listJobFiles(scope, job.id, input.group || '');
  const picks = all ? page.items : [].concat(input.pick || []).map((s) => { const [kind, id] = String(s).split(':'); return { kind, id: Number(id) }; }).filter((p) => p.id);
  if (!picks.length) fail(400, 'Select a photo or a document, or select all.');
  return { job, picks };
}

const ZIP_TOO_BIG = `These files add up to more than ${Math.round(ZIP_MAX_BYTES / 1048576)} MB; pick fewer.`;

export function zipDownloadUrl(scope, input, jobId) {
  const qy = new URLSearchParams();
  qy.set('project', String(scope.projectId));
  qy.set('job_id', String(jobId));
  if (input.all === '1' || input.all === 1 || input.all === true) qy.set('all', '1');
  else for (const p of [].concat(input.pick || [])) if (p != null && String(p) !== '') qy.append('pick', String(p));
  if (input.group) qy.set('group', String(input.group));
  return `/api/v1/field/job-files.zip?${qy}`;
}

async function fileSize(path) {
  if (!path) return 0;
  try {
    const st = await fs.promises.stat(path);
    return st.isFile() ? Number(st.size) : 0;
  } catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return 0;
    throw e;
  }
}

// Checks access, names and the 500-file / 1 GiB caps before any byte is read. entries[].open() is called later,
// one file at a time, by streamJobZip.
export async function planJobZip(scope, input = {}) {
  const { job, picks } = await picksForJob(scope, input);
  if (picks.length > ZIP_MAX_FILES) fail(413, `At most ${ZIP_MAX_FILES} files per zip (you picked ${picks.length}).`);
  if (picks.some((p) => p.kind === 'document') && !(await team.can(scope, 'documents.view'))) fail(404, 'Item not found');
  const entries = [];
  const used = new Set();
  let total = 0;
  for (const p of picks) {
    let name; let size = 0; let open;
    if (p.kind === 'photo') {
      const row = await q('SELECT id, original_name, mime, storage_path FROM field_photos WHERE id=? AND job_id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [p.id, job.id, scope.workspaceId, scope.projectId]);
      if (!row.length) fail(404, 'Item not found');
      const r = row[0];
      size = await fileSize(r.storage_path);
      const photoPath = r.storage_path;
      open = () => (photoPath ? fs.createReadStream(photoPath) : null);
      name = uniqueName(used, safeName(r.original_name, `photo-${r.id}`));
    } else if (p.kind === 'document') {
      const row = await q('SELECT id, name, mime, size_bytes, storage_key, drive_file_id, access FROM field_documents WHERE id=? AND job_id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [p.id, job.id, scope.workspaceId, scope.projectId]);
      if (!row.length) fail(404, 'Item not found');
      const r = row[0];
      if (r.access === 'owner' && !ownerRole(scope)) fail(404, 'Item not found');
      const key = r.storage_key;
      const local = key ? await fileSize(localPath(key)) : 0;
      if (local > 0) {
        size = local;
        open = () => fs.createReadStream(localPath(key));
      } else if (r.drive_file_id && Number(r.size_bytes) > 0) {
        size = Number(r.size_bytes);
        open = () => openDocumentStream({ drive_file_id: r.drive_file_id, workspace_id: scope.workspaceId });
      }
      name = uniqueName(used, safeName(r.name, `document-${r.id}`));
    } else fail(400, 'Unknown item');
    if (!size) fail(404, 'A selected file could not be read.');
    total += size;
    if (total > ZIP_MAX_BYTES) fail(413, ZIP_TOO_BIG);
    entries.push({ name, open });
  }
  return { filename: `job-${job.id}-files.zip`, files: entries.length, job_id: Number(job.id), url: zipDownloadUrl(scope, input, job.id), entries };
}

// Stored zip (no deflate): photos and documents are already compressed, same as photos.zip. One file is open at a time.
export function streamJobZip(plan) {
  async function* entries() {
    for (const e of plan.entries) {
      const stream = await e.open();
      if (!stream) fail(404, 'A selected file could not be read.');
      yield { name: e.name, stream };
    }
  }
  return zipRawStream(entries(), { maxBytes: ZIP_MAX_BYTES, tooBig: ZIP_TOO_BIG });
}

