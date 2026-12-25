// src/field/log-privacy.js — per-rep commission amounts in the Job Log (r12 track 1, migration 128, 2026-10-06).
// PR #122 residual: the Job Log lines written when a commission is computed, changes status or is removed carry the
// amount ("Commission for Ava Aster on plan "Standard": $1,000.00 (Revenue $10,000.00 x 10.00%), pending"). Anyone
// with money.view and access to the job read every rep's commission there.
//
// Rule (approved by Marcos): a kind='commission' line shows its amount only to
//   - owner/admin and roles with money.edit (seesAllCommissions, the same rule as the Commissions page, BUG-014), and
//   - the rep it is about: field_log.subject_worker_id is a field_workers row whose user_id is the viewer's login.
// Everyone else reads "Commission for <rep>: amount hidden" (rep name kept; no $, no basis, no rate). A free-text rep
// with no worker, and a legacy line the migration could not match (subject_worker_id NULL), is hidden from everyone
// except owner/admin/money.edit: fail closed. A scope without a userId (system jobs, the worker) sees every line.
//
// Applied at the source, not per view: store.readJob (job page Log + Timeline tabs, ?format=json, REST/MCP runTool,
// field-roofr), the contact activity feed, Field chat context (the model never receives an amount it may not show),
// the Report Builder's Job Log record type (the `said` column is a SQL CASE built here, so rows, filters, sort, group,
// CSV, xlsx, scheduled exports under their creator, dashboard widgets and alerts all read the redacted text) and the
// full data export. Roles without money.view still get team.maskMoneyText on top (unchanged).
import { q } from '../db.js';
import * as team from './team.js';

export const KIND = 'commission';
export const HIDDEN = 'amount hidden';
const PREFIX = 'Commission for ';
// The rep name sits between the prefix and the first of these (computeForJob / setCommissionStatus / removeCommission
// in src/field/budget-commissions.js). The SQL in redactSql cuts at the same markers in the same order.
const CUTS = [' on plan "', ' (-$', ' ($'];

export function repOf(said) {
  const s = String(said ?? '');
  if (!s.startsWith(PREFIX)) return '';
  let rep = s.slice(PREFIX.length);
  for (const c of CUTS) { const i = rep.indexOf(c); if (i >= 0) rep = rep.slice(0, i); }
  return rep;
}
export function redactedText(said) {
  const rep = repOf(said);
  return rep ? `${PREFIX}${rep}: ${HIDDEN}` : `Commission: ${HIDDEN}`;
}

// owner/admin, money.edit, or no login at all (system). Same rule as budget-commissions.seesAllCommissions (kept here
// so store.js does not import budget-commissions.js, which imports store.js).
export async function seesAllCommissionLines(scope) {
  if (!scope || !scope.userId) return true;
  return (await team.can(scope, 'money.edit')) || (await team.can(scope, 'admin'));
}
// { all: true } or { all: false, workerIds: Set } (the viewer's own field_workers rows in this workspace). Memoised per
// scope object, like job-access.js: scopes are built per request.
const memo = new WeakMap();
export async function viewerOf(scope) {
  if (scope && typeof scope === 'object' && memo.has(scope)) return memo.get(scope);
  const p = (async () => {
    if (await seesAllCommissionLines(scope)) return { all: true, workerIds: new Set() };
    const rows = await q('SELECT id FROM field_workers WHERE workspace_id=? AND user_id=?', [scope.workspaceId, Number(scope.userId)]);
    return { all: false, workerIds: new Set(rows.map(r => Number(r.id))) };
  })();
  if (scope && typeof scope === 'object') memo.set(scope, p);
  try { return await p; } catch (e) { if (scope && typeof scope === 'object') memo.delete(scope); throw e; }
}

export function canSeeCommissionLine(viewer, row) {
  if (!row || row.kind !== KIND) return true;
  if (!viewer || viewer.all) return !!viewer;
  return row.subject_worker_id != null && viewer.workerIds.has(Number(row.subject_worker_id));
}
// Replaces the text of a commission line the viewer may not see (in place; returns the row). A row read without its
// kind cannot be judged, so the caller must select kind (and subject_worker_id).
export function redactLogRow(row, viewer) {
  if (row && row.kind === KIND && !canSeeCommissionLine(viewer, row)) { row.said = redactedText(row.said); row.amount_hidden = true; }
  return row;
}
export async function redactLogRows(scope, rows) {
  if (!Array.isArray(rows) || !rows.some(r => r && r.kind === KIND)) return rows;
  const viewer = await viewerOf(scope);
  for (const r of rows) redactLogRow(r, viewer);
  return rows;
}

// SQL for the Job Log's text as a limited viewer (userId) may read it. alias = the field_log alias. userId is a
// validated integer inlined as a literal (like the custom-field ids in report-builder.js), so the expression can sit
// in a SELECT list, a WHERE, an ORDER BY and a GROUP BY without its own bound parameters.
export function redactSql(alias = 'l', userId) {
  const uid = Number(userId);
  if (!Number.isSafeInteger(uid) || uid <= 0) throw new Error('log-privacy: a viewer id is required');
  const said = `${alias}.said`;
  let rep = `SUBSTRING(${said}, ${PREFIX.length + 1})`;
  for (const c of CUTS) rep = `SUBSTRING_INDEX(${rep}, '${c.replace(/'/g, "''")}', 1)`;
  const own = `${alias}.subject_worker_id IN (SELECT pw.id FROM field_workers pw WHERE pw.workspace_id=${alias}.workspace_id AND pw.user_id=${uid})`;
  const hidden = `CASE WHEN ${said} LIKE '${PREFIX}%' AND ${rep} <> '' THEN CONCAT('${PREFIX}', ${rep}, ': ${HIDDEN}') ELSE 'Commission: ${HIDDEN}' END`;
  return `(CASE WHEN ${alias}.kind='${KIND}' AND (${alias}.subject_worker_id IS NULL OR NOT (${own})) THEN ${hidden} ELSE ${said} END)`;
}
