// src/field/job-extras.js — lane E (Roofr walk 2026-10-30, migration 326): the database side of the board, list and job
// page extras. close date, job name and job owner; the job value suggestion; the per-user saved
// board / list / calendar state; and the one-query loaders the board needs for card chips, list columns and task counts.
// Pure rules live in board-view.js, job-drawer.js and calendar-views.js. Every function takes scope { workspaceId,
// projectId, userId }.
import { q, one } from '../db.js';
import { tx, fail, idOf, activity } from '../crm/store.js';
import { requireJobAccess } from './job-access.js';
import { lockJob, writeLog, releasePickedBid } from './store.js';
import { documentsForJob } from './boards.js';
import { closeDateOf, jobNameOf, valueSuggestion, measurementSummary } from './job-drawer.js';
import { serializeViewState, deserializeViewState, taskSummary } from './board-view.js';
import { serializeCalendarState, deserializeCalendarState } from './calendar-views.js';

const money = c => `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// ---------- close date, name, owner (RX-w1-27, 29, 56) ----------
// input: job_id and any of close_date, job_name, owner_user_id (blank clears). Does not touch the job's revision.
export async function setJobDetails(scope, input = {}, db = null) {
  const sets = []; const args = []; const said = [];
  if (input.close_date !== undefined) { const r = closeDateOf(input.close_date); if (r.error) fail(400, r.error); sets.push('close_date=?'); args.push(r.value); said.push(`Close date: ${r.value || 'cleared'}`); }
  if (input.job_name !== undefined) { const r = jobNameOf(input.job_name); if (r.error) fail(400, r.error); sets.push('job_name=?'); args.push(r.value); said.push(`Job name: ${r.value || 'cleared'}`); }
  let ownerId; // undefined = unchanged
  if (input.owner_user_id !== undefined) {
    const raw = String(input.owner_user_id ?? '').trim();
    if (raw === '') ownerId = null;
    else {
      const member = /^\d+$/.test(raw) ? await (db ? db.get : one)('SELECT id, name, email FROM users WHERE id=? AND workspace_id=?', [Number(raw), scope.workspaceId]) : null;
      if (!member) fail(400, 'Pick a person from your team as the job owner.');
      ownerId = Number(member.id); said.push(`Job owner: ${member.name || member.email}`);
    }
    if (ownerId === null) said.push('Job owner cleared');
    sets.push('owner_user_id=?'); args.push(ownerId);
  }
  if (!sets.length) fail(400, 'Nothing to change.');
  const save = async db => {
    const job = await lockJob(db, scope, input.job_id);
    await db.run(`UPDATE field_jobs SET ${sets.join(', ')}, updated_by='app' WHERE id=? AND workspace_id=? AND project_id=?`, [...args, job.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, job.id, 'update_job', said.join('; '), { source: 'app' });
    return { id: Number(job.id) };
  };
  return db ? save(db) : tx(save);
}

// ---------- apply the proposal's value to the job (RX-w1-30) ----------
export async function suggestionFor(scope, jobId, job) {
  return valueSuggestion(job, await documentsForJob(scope, jobId));
}
export async function applyValueSuggestion(scope, input = {}) {
  const jobId = idOf(input.job_id, 'Job');
  await requireJobAccess(scope, jobId);
  const docs = await documentsForJob(scope, jobId);
  return tx(async db => {
    const job = await lockJob(db, scope, jobId);
    const s = valueSuggestion(job, docs);
    if (!s) fail(409, 'There is no proposal value to apply (the job already matches, or no proposal has a total).');
    await releasePickedBid(db, scope, job.id, s.value_cents);
    await db.run("UPDATE field_jobs SET price_cents=?, revision=revision+1, updated_by='app' WHERE id=? AND workspace_id=? AND project_id=?", [s.value_cents, job.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, job.id, 'update_job', `Job value ${job.price_cents == null ? 'set' : `changed from ${money(job.price_cents)}`} to ${money(s.value_cents)} from proposal #${s.document_id}`, { source: 'app' });
    await activity(db, scope, 'field.job.value_applied', job.id, String(s.value_cents));
    return { id: Number(job.id), value_cents: s.value_cents };
  });
}

// ---------- measurement summary across the job's reports (RX-w1-35) ----------
export async function measurementSummaryFor(scope, jobId) {
  await requireJobAccess(scope, idOf(jobId, 'Job'));
  const rows = await q("SELECT id, status, totals FROM field_measures WHERE job_id=? AND workspace_id=? AND project_id=? AND source<>'plan' ORDER BY id", [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  const parse = v => { try { return typeof v === 'string' ? JSON.parse(v) : v || {}; } catch { return {}; } };
  return measurementSummary(rows.map(r => { const t = parse(r.totals); return { id: Number(r.id), status: r.status, squares: t.squares, pitched_sqft: t.area_sqft, pitch: t.predominant_pitch || null }; }));
}

// ---------- saved state per user (RX-w1-12, 50, 51) ----------
const COLS = { board: 'board_state', list: 'list_state', calendar: 'calendar_state' };
export async function loadSavedState(scope, which) {
  const col = COLS[which]; if (!col || !scope.userId) return null;
  const row = await one(`SELECT ${col} AS v FROM field_board_prefs WHERE project_id=? AND user_id=?`, [scope.projectId, scope.userId]);
  if (!row || row.v == null) return null;
  return which === 'calendar' ? deserializeCalendarState(row.v) : deserializeViewState(row.v);
}
export async function saveState(scope, which, state, columns = null) {
  const col = COLS[which]; if (!col) fail(400, 'Unknown view.');
  if (!scope.userId) fail(400, 'Saving a view needs a signed-in user.');
  const text = which === 'calendar' ? serializeCalendarState(state) : serializeViewState(state, which === 'list' ? columns : null);
  await q(`INSERT INTO field_board_prefs (workspace_id, project_id, user_id, ${col}) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE ${col}=VALUES(${col})`, [scope.workspaceId, scope.projectId, scope.userId, text]);
  return JSON.parse(text);
}

// ---------- loaders for the card chips and list columns ----------
export async function docStatesByJob(scope) {
  const out = {};
  const props = await q(`SELECT fp.job_id, fp.status FROM field_proposals fp WHERE fp.workspace_id=? AND fp.project_id=? AND fp.deleted_at IS NULL ORDER BY fp.id`, [scope.workspaceId, scope.projectId]);
  for (const r of props) (out[r.job_id] = out[r.job_id] || { reports: 0, proposal: null }).proposal = r.status; // the newest proposal wins (ordered by id)
  const reps = await q(`SELECT m.job_id, COUNT(*) AS n FROM field_measures m WHERE m.workspace_id=? AND m.project_id=? GROUP BY m.job_id`, [scope.workspaceId, scope.projectId]);
  for (const r of reps) (out[r.job_id] = out[r.job_id] || { reports: 0, proposal: null }).reports = Number(r.n);
  return out;
}
export async function taskSummariesByJob(scope, today) {
  const rows = await q('SELECT job_id, due_at, completed_at FROM crm_tasks WHERE workspace_id=? AND project_id=? AND job_id IS NOT NULL', [scope.workspaceId, scope.projectId]);
  const by = {};
  for (const r of rows) (by[r.job_id] = by[r.job_id] || []).push(r);
  return Object.fromEntries(Object.entries(by).map(([id, list]) => [id, taskSummary(list, today)]));
}
export async function ownerNames(scope) {
  const rows = await q('SELECT id, name, email FROM users WHERE workspace_id=? LIMIT 500', [scope.workspaceId]);
  return new Map(rows.map(r => [String(r.id), (r.name && String(r.name).trim()) || String(r.email || '').split('@')[0]]));
}
// What a job holds that blocks a quick delete from the list: measurements, proposals, invoices (RX-w1-24).
export async function resourcesByJob(scope) {
  const out = {};
  const bump = (id, k, n) => { (out[id] = out[id] || { reports: 0, proposals: 0, invoices: 0 })[k] += Number(n); };
  for (const r of await q('SELECT job_id, COUNT(*) AS n FROM field_measures WHERE workspace_id=? AND project_id=? GROUP BY job_id', [scope.workspaceId, scope.projectId])) bump(r.job_id, 'reports', r.n);
  for (const r of await q('SELECT job_id, COUNT(*) AS n FROM field_proposals WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL GROUP BY job_id', [scope.workspaceId, scope.projectId])) bump(r.job_id, 'proposals', r.n);
  for (const r of await q("SELECT field_job_id AS job_id, COUNT(*) AS n FROM crm_documents WHERE workspace_id=? AND project_id=? AND kind='invoice' AND status<>'void' AND field_job_id IS NOT NULL GROUP BY field_job_id", [scope.workspaceId, scope.projectId])) bump(r.job_id, 'invoices', r.n);
  // Stress #10: paid flag mirrors assertJobNotPaid (A/R payments received, or a paid invoice) so the board guard can refuse up front.
  const markPaid = id => { (out[id] = out[id] || { reports: 0, proposals: 0, invoices: 0 }).paid = 1; };
  for (const r of await q('SELECT job_id FROM field_ar WHERE workspace_id=? AND project_id=? GROUP BY job_id HAVING COALESCE(SUM(paid_cents),0) > 0', [scope.workspaceId, scope.projectId])) markPaid(r.job_id);
  for (const r of await q("SELECT field_job_id AS job_id FROM crm_documents WHERE workspace_id=? AND project_id=? AND kind='invoice' AND field_job_id IS NOT NULL AND (paid_cents > 0 OR status='paid') GROUP BY field_job_id", [scope.workspaceId, scope.projectId])) markPaid(r.job_id);
  return out;
}
