// src/crm/workflow-pauses.js - GHL parity W4.6, row D-A3-017: pause chosen workflows on set dates (a holiday closure, or the same
// days every year). While a pause covers today, the paused workflows enroll nobody: an event that arrives in that window is not
// enrolled later (it is not queued or replayed), and a run that is already going keeps going. Dates are compared in UTC (the
// server's date), and the Admin tab says so. Behind config.crm.workflowDatePauses (CRM_WORKFLOW_DATE_PAUSES, default off).
// Owner or admin only in the app (never an API key). Nothing here sends anything.
import { q } from '../db.js';
import { config } from '../config.js';
import { fail, str, idOf, activity, tx } from './store.js';
import { hiddenFolders, rightsIn, foldKey } from './workflow-folders.js';

// Folder rights, the same rule the other workflow changes use (rightsIn). A workflow the person may not edit is "not found",
// as a missing one is, so a pause never reveals or changes a workflow in a folder the person cannot edit.
async function canEditWorkflow(db, scope, id, { live = true } = {}) {
  const w = await db.get(`SELECT id, folder FROM crm_workflows WHERE id=? AND workspace_id=? AND project_id=?${live ? ' AND deleted_at IS NULL' : ''}`, [id, scope.workspaceId, scope.projectId]);
  if (!w) return false;
  return (await rightsIn(db, scope, w.folder)).edit;
}

export const datePausesOn = () => config.crm?.workflowDatePauses === true;
export const MAX_PAUSES = 100;
const MAX_WORKFLOWS_PER_PAUSE = 200;
const MAX_SPAN_DAYS = 366;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const bool = (v) => ['1', 'true', 'on', 'yes', true, 1].includes(v);

export const dayOf = (d = new Date()) => d.toISOString().slice(0, 10); // UTC, as the rest of the server

// Pure: does this pause cover the day (YYYY-MM-DD)?
export function pauseCovers(p, day) {
  const s = String(p.starts_on).slice(0, 10);
  const e = String(p.ends_on).slice(0, 10);
  if (!Number(p.repeat_yearly)) return day >= s && day <= e;
  return day.slice(5) >= s.slice(5) && day.slice(5) <= e.slice(5);
}
// Pure: the window as saved. Dates must be real calendar days, end on or after the start, span at most a year, and a yearly
// window must stay inside one calendar year (so it never wraps over New Year).
export function checkWindow(startsOn, endsOn, repeat) {
  for (const d of [startsOn, endsOn]) {
    if (!DAY.test(d) || new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) !== d) fail(400, 'Dates are YYYY-MM-DD, real days');
  }
  if (endsOn < startsOn) fail(400, 'The end date is before the start date');
  if ((Date.parse(`${endsOn}T00:00:00Z`) - Date.parse(`${startsOn}T00:00:00Z`)) / 86400000 > MAX_SPAN_DAYS) fail(400, 'A pause can last up to a year');
  if (repeat && startsOn.slice(0, 4) !== endsOn.slice(0, 4)) fail(400, 'A yearly pause must start and end in the same calendar year');
  return { starts_on: startsOn, ends_on: endsOn, repeat: repeat ? 1 : 0 };
}
const parseIds = (v) => { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a.map(Number) : []; } catch { return []; } };

// Enrollment gate: the pause (if any) that stops this workflow enrolling today. Flag off: no query at all.
// Fails open: if the pause check cannot be read, the workflow enrolls as if no pause were set, and the error code is logged. A
// failure here must never stall every enrolment in the workspace (dispatch would roll back and retry).
export async function pausedFor(db, scope, workflowId) {
  if (!datePausesOn()) return null;
  try {
    const rows = await db.all('SELECT id, name, CAST(starts_on AS CHAR) AS starts_on, CAST(ends_on AS CHAR) AS ends_on, repeat_yearly, workflow_ids FROM crm_workflow_pauses WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
    const day = dayOf();
    for (const p of rows) if (pauseCovers(p, day) && parseIds(p.workflow_ids).includes(Number(workflowId))) return { id: Number(p.id), name: p.name };
    return null;
  } catch (e) {
    console.error(`[workflow-pauses] pause check failed, enrolling workflow ${Number(workflowId)} anyway: ${e?.code || e?.name || 'error'}`);
    return null;
  }
}

export async function savePause(scope, input) {
  if (!datePausesOn()) fail(404, 'Date pauses are not available on this server');
  const name = str(input.name, { max: 80, min: 1, label: 'Pause name' });
  const win = checkWindow(String(input.starts_on ?? '').trim(), String(input.ends_on ?? '').trim(), bool(input.repeat));
  const raw = [].concat(input.workflow_ids ?? []).map((v) => String(v).trim()).filter(Boolean);
  if (!raw.length) fail(400, 'Pick at least one workflow');
  if (raw.length > MAX_WORKFLOWS_PER_PAUSE) fail(400, `A pause covers up to ${MAX_WORKFLOWS_PER_PAUSE} workflows`);
  const ids = [...new Set(raw.map((v) => idOf(v, 'Workflow')))];
  return tx(async (db) => {
    for (const id of ids) {
      if (!await canEditWorkflow(db, scope, id)) fail(404, 'Workflow not found');
    }
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_workflow_pauses WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
    if (n >= MAX_PAUSES) fail(400, `Use up to ${MAX_PAUSES} pauses per project`);
    const r = await db.run('INSERT INTO crm_workflow_pauses (workspace_id, project_id, name, starts_on, ends_on, repeat_yearly, workflow_ids, created_by) VALUES (?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, name, win.starts_on, win.ends_on, win.repeat, JSON.stringify(ids), scope.userId ?? null]);
    await activity(db, scope, 'workflow_pause.created', r.insertId, `${name}: ${win.starts_on} to ${win.ends_on}${win.repeat ? ' every year' : ''}, ${ids.length} workflow(s)`);
    return { id: r.insertId };
  });
}

// Deleting a pause never touches a workflow. The page asks for a tick first (the two-step confirm).
export async function deletePause(scope, input) {
  if (!datePausesOn()) fail(404, 'Date pauses are not available on this server');
  if (!bool(input.confirm)) fail(400, 'Tick the box to confirm the delete');
  const id = idOf(input.pause_id, 'Pause');
  return tx(async (db) => {
    const p = await db.get('SELECT id, name, workflow_ids FROM crm_workflow_pauses WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    if (!p) fail(404, 'Pause not found');
    // a pause that covers any workflow the person may not edit is not theirs to delete (same answer as a missing pause)
    for (const wid of parseIds(p.workflow_ids)) {
      const exists = await db.get('SELECT id FROM crm_workflows WHERE id=? AND workspace_id=? AND project_id=?', [wid, scope.workspaceId, scope.projectId]);
      if (exists && !await canEditWorkflow(db, scope, wid, { live: false })) fail(404, 'Pause not found');
    }
    await db.run('DELETE FROM crm_workflow_pauses WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'workflow_pause.deleted', id, p.name);
    return { deleted: true };
  });
}

// The pauses of this project, with the names of the workflows the person may open and a count of the rest.
export async function listPauses(scope) {
  const rows = await q('SELECT id, name, CAST(starts_on AS CHAR) AS starts_on, CAST(ends_on AS CHAR) AS ends_on, repeat_yearly, workflow_ids FROM crm_workflow_pauses WHERE workspace_id=? AND project_id=? ORDER BY starts_on, id LIMIT ?', [scope.workspaceId, scope.projectId, MAX_PAUSES]);
  const wfs = await q('SELECT id, name, folder FROM crm_workflows WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL', [scope.workspaceId, scope.projectId]);
  const hidden = new Set(await hiddenFolders(scope));
  const day = dayOf();
  return rows.map((p) => {
    const ids = parseIds(p.workflow_ids);
    const named = wfs.filter((w) => ids.includes(Number(w.id)));
    const visible = named.filter((w) => !hidden.has(foldKey(w.folder)));
    return {
      id: Number(p.id), name: p.name, starts_on: String(p.starts_on).slice(0, 10), ends_on: String(p.ends_on).slice(0, 10), repeat_yearly: Number(p.repeat_yearly) ? 1 : 0,
      active_now: pauseCovers(p, day), workflows: visible.map((w) => ({ id: Number(w.id), name: w.name })), hidden_count: named.length - visible.length,
    };
  });
}
// The live workflows a pause can cover (the ones the person may open).
export async function pauseOptions(scope) {
  const hidden = new Set(await hiddenFolders(scope));
  return (await q('SELECT id, name, folder FROM crm_workflows WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL ORDER BY folder, name LIMIT 500', [scope.workspaceId, scope.projectId]))
    .filter((w) => !hidden.has(foldKey(w.folder))).map((w) => ({ id: Number(w.id), name: w.name, folder: w.folder || '' }));
}
