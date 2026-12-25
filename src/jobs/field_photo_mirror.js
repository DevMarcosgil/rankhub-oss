// field/photo-mirror: copies a stored photo original (FILE_STORAGE_DIR) to Google Drive <JobID>/Photos/ with a
// resumable upload (streamed from disk), then records the Drive file (upload_status 'mirrored') and removes the
// local copy when no other row uses it. Queued by the upload route, when a stored photo is moved onto a job, and by
// the daily sweep (field/photo-mirror-sweep); every queueing uses dedupe key photo:<id>.
// Clean skips (job done, photo stays 'stored', file stays on disk): no Google connection, no Drive scope on the
// connection (403 insufficientPermissions / insufficientScopes), no job yet, job deleted, file gone.
// A token-refresh or any other Drive error throws, so the queue retries (5 failures -> failed); the last failure
// marks the photo upload_status 'failed'. The daily sweep re-queues stored photos once a scope or job appears.
// Folder: the job's drive_folder_id when set; otherwise the existing folder named exactly the Job ID under
// FIELD_DRIVE_ROOT_ID ("02 Project Bids and Completed Work", a shared drive; Drive root when unset), created only when
// none exists, stored back on field_jobs.drive_folder_id. Then its "Photos" subfolder (find-or-create).
// r10 drive (BUG-001): nothing is copied unless the photo's project opted in (Company settings > Drive; default off,
// src/field/drive-gate.js): skipped 'drive_off' before any Drive call. A missing or generic Job ID (26-01-A, 26-14-Job,
// anything marked test) never searches for or creates a folder by name: skipped 'generic_job_id', unless the job
// already carries a drive_folder_id. Both leave the photo 'stored' with its file on disk; the sweep skips off projects.
import fs from 'node:fs';
import { registerJob, enqueue } from '../jobs.js';
import { one, q } from '../db.js';
import { accessToken } from '../integrations/google.js';
import { setDriveFile, enqueueMirror, PHOTO_RELOCATE_JOB } from '../field/photos.js';
import { driveMirrorOn, driveFolderName } from '../field/drive-gate.js';

export const PHOTO_MIRROR_JOB = 'field/photo-mirror';
export const PHOTO_SWEEP_JOB = 'field/photo-mirror-sweep';
const FOLDER = 'application/vnd.google-apps.folder';
export const mirrorDeps = { http: (...a) => fetch(...a), token: (workspaceId) => accessToken(workspaceId) };

class NeedsScope extends Error {}
async function gjson(res, what) {
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reasons = [json.error?.status, ...(json.error?.errors || []).map(e => e.reason), ...(json.error?.details || []).map(d => d.reason)].filter(Boolean).join(' ');
    if (res.status === 403 && /insufficientPermissions|insufficientScopes|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(`${reasons} ${json.error?.message || ''}`)) throw new NeedsScope(json.error?.message || 'insufficient scope');
    throw new Error(`Drive ${what} ${res.status}: ${json.error?.message || 'error'}`);
  }
  return json;
}
// FIELD_DRIVE_ROOT_ID is Marcos's "02 Project Bids and Completed Work" folder, which lives in a SHARED drive: every
// call sends supportsAllDrives=true, and the folder search also includeItemsFromAllDrives=true + corpora=allDrives
// (without them Drive answers 404 / an empty list for shared-drive items). Same URLSearchParams pattern as
// driveFolder() in src/field/files.js.
const DRIVE_FILES = 'https://www.googleapis.com/drive/v3/files';
export const DRIVE_UPLOAD_START = `https://www.googleapis.com/upload/drive/v3/files?${new URLSearchParams({ uploadType: 'resumable', supportsAllDrives: 'true', fields: 'id,webViewLink' })}`;
// Finds the live folder with exactly this name under parent (the <JobID> folders already exist there), else creates it.
async function findOrCreateFolder(token, name, parent) {
  const http = mirrorDeps.http;
  const esc = s => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const query = `name = '${esc(name)}' and mimeType = '${FOLDER}' and trashed = false and '${esc(parent || 'root')}' in parents`;
  const search = new URLSearchParams({ q: query, fields: 'files(id,name)', pageSize: '10', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true', corpora: 'allDrives' });
  const found = await gjson(await http(`${DRIVE_FILES}?${search}`, { headers: { Authorization: `Bearer ${token}` } }), 'search');
  // Drive's `name =` can match case-insensitively; take the byte-exact name ("JOB-12" never reuses "job-12").
  // A response without names (older stubs) trusts the query.
  const hit = (found.files || []).find(f => f.id && (f.name == null || f.name === String(name)));
  if (hit) return hit.id;
  const made = await gjson(await http(`${DRIVE_FILES}?${new URLSearchParams({ fields: 'id', supportsAllDrives: 'true' })}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: FOLDER, parents: [parent || 'root'] }),
  }), 'create folder');
  return made.id;
}

export async function mirrorPhoto(job) {
  const { photo_id: photoId } = job.payload || {};
  const photo = await one('SELECT id, workspace_id, project_id, job_id, storage_path, upload_status, original_name, sha256, mime FROM field_photos WHERE id=?', [Number(photoId)]);
  if (!photo) return { done: true, result: { skipped: 'no_photo' } };
  if (job.workspace_id != null && photo.workspace_id !== job.workspace_id) return { done: true, result: { skipped: 'wrong_workspace' } };
  const scope = { workspaceId: photo.workspace_id, projectId: photo.project_id };
  if (photo.upload_status === 'mirrored') return { done: true, result: { skipped: 'already_mirrored' } };
  if (!photo.job_id) return { done: true, result: { skipped: 'no_job' } };
  const fj = await one('SELECT id, job_code, drive_folder_id FROM field_jobs WHERE id=? AND workspace_id=?', [photo.job_id, photo.workspace_id]);
  if (!fj) return { done: true, result: { skipped: 'job_deleted' } };
  if (!await driveMirrorOn(photo.workspace_id, photo.project_id)) return { done: true, result: { skipped: 'drive_off' } };
  const folderName = fj.drive_folder_id ? null : driveFolderName(fj.job_code);
  if (!fj.drive_folder_id && !folderName) return { done: true, result: { skipped: 'generic_job_id' } };
  let stat;
  try { stat = photo.storage_path ? await fs.promises.stat(photo.storage_path) : null; } catch { stat = null; }
  if (!stat) return { done: true, result: { skipped: 'no_local_file' } };
  const token = await mirrorDeps.token(photo.workspace_id); // a refresh failure throws: the queue retries
  if (!token) return { done: true, result: { skipped: 'no_google' } };
  try {
    const photosFolder = await jobPhotosFolder(token, fj, folderName);
    const ext = photo.storage_path.split('.').pop();
    const name = photo.original_name || `${photo.sha256 || photo.id}.${ext}`;
    const mime = photo.mime || 'application/octet-stream';
    const start = await mirrorDeps.http(DRIVE_UPLOAD_START, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': mime, 'X-Upload-Content-Length': String(stat.size) },
      body: JSON.stringify({ name, parents: [photosFolder] }),
    });
    if (!start.ok) await gjson(start, 'start upload');
    const session = start.headers.get('location');
    if (!session) throw new Error('Drive did not return an upload session.');
    const file = await gjson(await mirrorDeps.http(session, {
      method: 'PUT', headers: { 'Content-Type': mime, 'Content-Length': String(stat.size) },
      body: fs.createReadStream(photo.storage_path), duplex: 'half',
    }), 'upload');
    await setDriveFile(scope, { id: photo.id, drive_file_id: file.id, drive_url: file.webViewLink || `https://drive.google.com/file/d/${file.id}/view`, upload_status: 'mirrored', storage_path: null });
    const shared = await one('SELECT COUNT(*) AS n FROM field_photos WHERE storage_path=?', [photo.storage_path]);
    if (!Number(shared.n)) await fs.promises.unlink(photo.storage_path).catch(() => {});
    return { done: true, result: { drive_file_id: file.id } };
  } catch (e) {
    if (e instanceof NeedsScope) return { done: true, result: { skipped: 'needs_drive_scope' } };
    if (Number(job.failures || 0) + 1 >= 5) await setDriveFile(scope, { id: photo.id, upload_status: 'failed' }).catch(() => {});
    throw e;
  }
}

// Daily: re-queue every photo still 'stored' on a live job with a local file (one job per photo, deduped), in
// The job's <JobID>/Photos folder id (find-or-create), storing the job folder on field_jobs the first time.
async function jobPhotosFolder(token, fj, folderName) {
  let jobFolder = fj.drive_folder_id;
  if (!jobFolder) {
    jobFolder = await findOrCreateFolder(token, folderName, process.env.FIELD_DRIVE_ROOT_ID || process.env.FILE_DRIVE_PARENT_ID || 'root'); // same shared folder as the documents mirror
    await q('UPDATE field_jobs SET drive_folder_id=? WHERE id=? AND drive_folder_id IS NULL', [jobFolder, fj.id]);
  }
  return findOrCreateFolder(token, 'Photos', jobFolder);
}

// field/photo-relocate (photo-inbox, 2026-10-23): a photo already in Drive was moved to another job, so its Drive file
// moves from the old parent folder(s) into the new job's Photos folder (files.update addParents/removeParents; the file
// id and link stay the same). Same skips as the mirror (no job, Drive off for the project, generic Job ID, no Google,
// no Drive scope); a photo moved to Needs job stays where it is in Drive.
export async function relocatePhoto(job) {
  const photo = await one('SELECT id, workspace_id, project_id, job_id, upload_status, drive_file_id FROM field_photos WHERE id=? AND (workspace_id=? OR ? IS NULL)', [Number(job.payload?.photo_id), job.workspace_id ?? null, job.workspace_id ?? null]);
  if (!photo) return { done: true, result: { skipped: 'no_photo' } };
  if (job.workspace_id != null && photo.workspace_id !== job.workspace_id) return { done: true, result: { skipped: 'wrong_workspace' } };
  if (photo.upload_status !== 'mirrored' || !photo.drive_file_id) return { done: true, result: { skipped: 'not_in_drive' } };
  if (!photo.job_id) return { done: true, result: { skipped: 'no_job' } };
  const fj = await one('SELECT id, job_code, drive_folder_id FROM field_jobs WHERE id=? AND workspace_id=?', [photo.job_id, photo.workspace_id]);
  if (!fj) return { done: true, result: { skipped: 'job_deleted' } };
  if (!await driveMirrorOn(photo.workspace_id, photo.project_id)) return { done: true, result: { skipped: 'drive_off' } };
  const folderName = fj.drive_folder_id ? null : driveFolderName(fj.job_code);
  if (!fj.drive_folder_id && !folderName) return { done: true, result: { skipped: 'generic_job_id' } };
  const token = await mirrorDeps.token(photo.workspace_id);
  if (!token) return { done: true, result: { skipped: 'no_google' } };
  try {
    const target = await jobPhotosFolder(token, fj, folderName);
    const fileUrl = `${DRIVE_FILES}/${encodeURIComponent(photo.drive_file_id)}`;
    const now = await gjson(await mirrorDeps.http(`${fileUrl}?${new URLSearchParams({ fields: 'id,parents', supportsAllDrives: 'true' })}`, { headers: { Authorization: `Bearer ${token}` } }), 'read file');
    const parents = (now.parents || []).filter(x => x !== target);
    if ((now.parents || []).includes(target) && !parents.length) return { done: true, result: { skipped: 'already_there' } };
    const qs = new URLSearchParams({ addParents: target, fields: 'id,webViewLink', supportsAllDrives: 'true' });
    if (parents.length) qs.set('removeParents', parents.join(','));
    const moved = await gjson(await mirrorDeps.http(`${fileUrl}?${qs}`, { method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' }), 'move file');
    return { done: true, result: { drive_file_id: moved.id || photo.drive_file_id, folder: target } };
  } catch (e) {
    if (e instanceof NeedsScope) return { done: true, result: { skipped: 'needs_drive_scope' } };
    throw e;
  }
}

// projects that opted in to Drive copies (r10 drive, BUG-001: an off project is never queued).
export async function sweepStoredPhotos() {
  const rows = await q(`SELECT p.id, p.workspace_id, p.project_id FROM field_photos p JOIN field_jobs j ON j.id=p.job_id
    JOIN field_workspace_kv kv ON kv.workspace_id=p.workspace_id AND kv.k=CONCAT('drive_mirror.project.', p.project_id) AND kv.v='1'
    WHERE p.upload_status='stored' AND p.deleted_at IS NULL AND p.storage_path IS NOT NULL ORDER BY p.id LIMIT 5000`);
  for (const r of rows) await enqueueMirror({ workspaceId: r.workspace_id, projectId: r.project_id }, r.id);
  return { queued: rows.length };
}
// Called from the scheduler (src/worker.js scheduleJobs): one sweep job per UTC day.
export async function ensurePhotoMirrorSweep(date = new Date().toISOString().slice(0, 10)) {
  const key = `photo-sweep:${date}`;
  const done = await one('SELECT id FROM jobs WHERE type = ? AND JSON_EXTRACT(payload, "$.key") = ? LIMIT 1', [PHOTO_SWEEP_JOB, key]);
  if (done) return null;
  return enqueue(PHOTO_SWEEP_JOB, { key }, { dedupe: true });
}

registerJob(PHOTO_MIRROR_JOB, (job) => mirrorPhoto(job));
registerJob(PHOTO_RELOCATE_JOB, (job) => relocatePhoto(job));
registerJob(PHOTO_SWEEP_JOB, async () => ({ done: true, result: await sweepStoredPhotos() }));
