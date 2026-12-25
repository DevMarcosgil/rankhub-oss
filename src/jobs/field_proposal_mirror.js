// field/proposal-mirror (r6 photoai lane, 2026-10-05): copies a signed proposal's PDF (Proposal-<id>-signed.pdf in
// FILE_STORAGE_DIR) to Google Drive as <JobID>/Proposal-<id>-signed.pdf, in the shared "02 Project Bids and Completed
// Work" folder (FIELD_DRIVE_ROOT_ID, else FILE_DRIVE_PARENT_ID, else My Drive root), and records the Drive file id on
// field_proposals.drive_file_id. Queued after the signed PDF is written (src/field/proposals.js renderSignedPdf), one
// job per proposal (dedupe key proposal-signed:<id>). Uses the Drive helpers in src/field/files.js (driveFolder,
// driveUpload; every call sends supportsAllDrives=true, the folder search also searches all drives).
// The job folder: field_jobs.drive_folder_id when set, else the folder named exactly the Job ID under the root
// (found or created), stored back on the job so photos, documents and proposals share it.
// Clean skips (done, nothing changes): no proposal, wrong workspace, not signed, no signed PDF yet, already mirrored,
// local file gone, no Google connection, no Drive scope (403 insufficient permissions/scopes). Any other Drive
// error throws, so the queue retries (5 failures -> failed); the proposal keeps its local signed PDF either way.
// r10 drive (BUG-001): skipped 'drive_off' unless the project opted in (Company settings > Drive; default off,
// src/field/drive-gate.js), and skipped 'generic_job_id' when a job without a drive_folder_id has a missing or
// generic Job ID (never a job-<id> fallback folder). Both before any Drive call; the signed PDF stays local.
import { registerJob } from '../jobs.js';
import { one, q } from '../db.js';
import { accessToken } from '../integrations/google.js';
import * as files from '../field/files.js';
import { readStored, PROPOSAL_MIRROR_JOB } from '../field/proposals.js';
import { driveMirrorOn, driveFolderName } from '../field/drive-gate.js';

export { PROPOSAL_MIRROR_JOB };
export const proposalMirrorDeps = { http: (...a) => fetch(...a), token: (workspaceId) => accessToken(workspaceId) };
export const signedName = id => `Proposal-${Number(id)}-signed.pdf`;
const rootFolder = () => process.env.FIELD_DRIVE_ROOT_ID || process.env.FILE_DRIVE_PARENT_ID || '';
const scopeMissing = e => Number(e.status) === 403 && /insufficient|scope/i.test(String(e.message || ''));

export async function mirrorSignedProposal(job) {
  const id = Number(job.payload?.proposal_id || 0);
  const p = id ? await one('SELECT id, workspace_id, project_id, job_id, status, signed_pdf_path, drive_file_id FROM field_proposals WHERE id=?', [id]) : null;
  if (!p) return { done: true, result: { skipped: 'no_proposal' } };
  if (job.workspace_id != null && Number(p.workspace_id) !== Number(job.workspace_id)) return { done: true, result: { skipped: 'wrong_workspace' } };
  if (p.status !== 'signed') return { done: true, result: { skipped: 'not_signed' } };
  if (p.drive_file_id) return { done: true, result: { skipped: 'already_mirrored', drive_file_id: p.drive_file_id } };
  if (!p.signed_pdf_path) return { done: true, result: { skipped: 'no_signed_pdf' } };
  const bytes = await readStored(p.signed_pdf_path);
  if (!bytes) return { done: true, result: { skipped: 'no_local_file' } };
  const fj = await one('SELECT id, job_code, drive_folder_id FROM field_jobs WHERE id=? AND workspace_id=?', [p.job_id, p.workspace_id]);
  if (!fj) return { done: true, result: { skipped: 'job_deleted' } };
  if (!await driveMirrorOn(p.workspace_id, p.project_id)) return { done: true, result: { skipped: 'drive_off' } };
  const folderName = fj.drive_folder_id ? null : driveFolderName(fj.job_code);
  if (!fj.drive_folder_id && !folderName) return { done: true, result: { skipped: 'generic_job_id' } };
  const token = await proposalMirrorDeps.token(p.workspace_id); // a refresh failure throws: the queue retries
  if (!token) return { done: true, result: { skipped: 'no_google' } };
  const http = proposalMirrorDeps.http;
  try {
    let folder = fj.drive_folder_id;
    if (!folder) {
      folder = await files.driveFolder({ http, token, name: folderName, parentId: rootFolder() });
      await q('UPDATE field_jobs SET drive_folder_id=? WHERE id=? AND drive_folder_id IS NULL', [folder, fj.id]);
    }
    const fileId = await files.driveUpload({ http, token, name: signedName(p.id), mime: 'application/pdf', buffer: Buffer.from(bytes), parentId: folder });
    await q('UPDATE field_proposals SET drive_file_id=? WHERE id=? AND drive_file_id IS NULL', [fileId, p.id]);
    return { done: true, result: { drive_file_id: fileId, folder } };
  } catch (e) {
    if (scopeMissing(e)) return { done: true, result: { skipped: 'needs_drive_scope' } };
    throw e;
  }
}

registerJob(PROPOSAL_MIRROR_JOB, (job) => mirrorSignedProposal(job));
