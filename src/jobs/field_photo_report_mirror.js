import { registerJob } from '../jobs.js';
import { one, q } from '../db.js';
import { accessToken } from '../integrations/google.js';
import { driveFileId, driveFolder, driveUpload } from '../field/files.js';
import { driveMirrorOn, driveFolderName } from '../field/drive-gate.js';
import { REPORT_MIRROR_JOB } from '../field/photo-reports.js';
import { photoReportPdf } from '../field/photo-report-pdf.js';

export async function mirrorPhotoReport(job, { http = fetch, tokenFor = accessToken } = {}) {
  const { reportId, projectId, revision } = job.payload;
  const scope = [reportId, job.workspace_id, projectId, revision];
  const row = await one("SELECT * FROM field_photo_reports WHERE id=? AND workspace_id=? AND project_id=? AND revision=? AND status='final'", scope);
  if (!row || !row.job_id || !await driveMirrorOn(job.workspace_id, projectId)) return { done: true, result: { skipped: 'no_enabled_final_report' } };
  const fj = await one('SELECT id, job_code, drive_folder_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [row.job_id, job.workspace_id, projectId]);
  if (!fj || (!fj.drive_folder_id && !driveFolderName(fj.job_code))) return { done: true, result: { skipped: 'no_job_folder' } };

  const token = await tokenFor(job.workspace_id);
  if (!token) return { done: true, result: { skipped: 'google_not_connected' } };
  const key = 'report.file.' + reportId + '.' + revision;
  const reserved = () => one('SELECT v FROM field_workspace_kv WHERE workspace_id=? AND k=?', [job.workspace_id, key]);
  let id = (await reserved())?.v;
  if (!id) {
    const candidate = await driveFileId({ http, token });
    await q('INSERT IGNORE INTO field_workspace_kv (workspace_id, k, v) VALUES (?,?,?)', [job.workspace_id, key, candidate]);
    id = (await reserved()).v;
  }
  if (row.pdf_drive_id === id) return { done: true, result: { drive_file_id: id } };

  const root = process.env.FIELD_DRIVE_ROOT_ID || process.env.FILE_DRIVE_PARENT_ID || '';
  let jobFolder = fj.drive_folder_id;
  if (!jobFolder) {
    const folder = await driveFolder({ http, token, name: driveFolderName(fj.job_code), parentId: root });
    await q('UPDATE field_jobs SET drive_folder_id=? WHERE id=? AND workspace_id=? AND project_id=? AND drive_folder_id IS NULL', [folder, fj.id, job.workspace_id, projectId]);
    jobFolder = (await one('SELECT drive_folder_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [fj.id, job.workspace_id, projectId]))?.drive_folder_id;
    if (!jobFolder) return { done: true, result: { skipped: 'job_removed' } };
  }
  const parent = await driveFolder({ http, token, name: 'Reports', parentId: jobFolder });
  const report = { ...row, photo_ids: Array.isArray(row.photo_ids) ? row.photo_ids : JSON.parse(row.photo_ids || '[]') };
  const bytes = await photoReportPdf(report);
  try {
    await driveUpload({ http, token, id, name: 'Photo report ' + reportId + ' - revision ' + revision + '.pdf', mime: 'application/pdf', buffer: bytes, parentId: parent });
  } catch (error) {
    // Drive returns 409 if the earlier create with this reserved ID succeeded but the response was lost.
    if (error.status !== 409) throw error;
  }
  await q('UPDATE field_photo_reports SET pdf_drive_id=? WHERE id=? AND workspace_id=? AND project_id=? AND revision=?', [id, ...scope]);
  return { done: true, result: { drive_file_id: id } };
}

registerJob(REPORT_MIRROR_JOB, job => mirrorPhotoReport(job));
