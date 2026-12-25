// Per-project Drive opt-in for the Jobs mirrors (BUG-001, r10 drive track, 2026-10-05).
// The photo, document and signed-proposal mirror jobs copy files into Marcos's real shared Drive folder
// ("02 Project Bids and Completed Work", FIELD_DRIVE_ROOT_ID). Before this gate they did it for EVERY project, so a
// test project's Job ID could land in, or create, a real job folder. Now:
//   1. A project copies to Drive only when an owner or admin turned it on (Company settings > Drive). Default OFF.
//      Stored in field_workspace_kv as k='drive_mirror.project.<projectId>' v='1'|'0' (no row = off). Migration 118
//      turns it on for acmeroofing.example so live CRR keeps copying as before.
//   2. A job whose Job ID is missing or generic (26-01-A, 26-14-Job, anything marked test) never finds or creates a
//      folder by name. A job that already carries field_jobs.drive_folder_id (linked on purpose) still uses it.
// Reads fail closed: a missing table or row means off.
import { one } from '../db.js';
import { fail } from '../crm/store.js';
import { getSetting, setSetting } from './settings.js';

export const driveKey = projectId => `drive_mirror.project.${Number(projectId)}`;

export async function driveMirrorOn(workspaceId, projectId) {
  if (!Number(workspaceId) || !Number(projectId)) return false;
  return String(await getSetting(Number(workspaceId), driveKey(projectId), '0')) === '1';
}

// scope = { workspaceId, projectId }. The caller checks owner/admin.
export async function setDriveMirror(scope, on) {
  const p = await one('SELECT id FROM projects WHERE id=? AND workspace_id=?', [Number(scope.projectId) || 0, scope.workspaceId]);
  if (!p) fail(404, 'Project not found');
  await setSetting(scope.workspaceId, driveKey(p.id), on ? '1' : '0');
  return { project_id: p.id, on: !!on };
}

// Words that name no one: a Job ID made only of these (plus numbers and single letters) is generic.
const GENERIC = new Set(['job', 'jobs', 'customer', 'customers', 'client', 'clients', 'lead', 'leads', 'new', 'tbd', 'tba', 'unknown',
  'none', 'na', 'null', 'undefined', 'untitled', 'misc', 'other', 'default', 'copy', 'temp', 'tmp', 'xx', 'xxx', 'jobid', 'id']);
// Words that mark a fixture: any of these anywhere in the Job ID blocks the folder.
const FIXTURE = new Set(['test', 'tests', 'testing', 'demo', 'sample', 'dummy', 'fake', 'example', 'qa', 'sandbox']);

// The Drive folder name for a Job ID, or null when the Job ID is missing or generic and must never match or create
// a folder by name. Real IDs look like 26-92-Smith: at least one word of two or more letters that names someone.
export function driveFolderName(code) {
  const s = String(code ?? '').replace(/[\x00-\x1f"\\/]/g, '').replace(/[^\x20-\x7e]/g, '_').trim().slice(0, 200);
  if (!s) return null;
  const words = (s.match(/[A-Za-z]{2,}/g) || []).map(w => w.toLowerCase());
  if (!words.length) return null;
  if (words.some(w => FIXTURE.has(w))) return null;
  if (words.every(w => GENERIC.has(w))) return null;
  return s;
}

export const OFF_MESSAGE = 'Not copied to Drive: Drive copies are off for this project (an owner or admin can turn them on in Company settings > Drive).';
export const GENERIC_MESSAGE = code => `Not copied to Drive: the Job ID "${String(code ?? '').slice(0, 40)}" is too generic for a Drive folder. Give the job a real Job ID (like 26-92-Smith), then Retry.`;
export const NO_JOB_MESSAGE = 'Not copied to Drive: only documents on a job are copied (to <JobID>/Documents). Move it onto a job, then Retry.';
