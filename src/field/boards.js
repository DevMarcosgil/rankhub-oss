// src/field/boards.js
// JobNimbus batch 1 (migration 104): custom statuses and workflows, board extras (card fields, filters, presets,
// column totals, days in status) and the job's estimates/invoices. Merging jobs lives in jobs-org.js (095). Same rules as store.js:
// every function takes a scope { workspaceId, projectId, userId }; money is cents; every change lands in field_log.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import { requireJobAccess } from './job-access.js'; // r11: assigned-only roles
import { canHideStage, stageCategory } from './board-view.js'; // lane E (RX-w1-08): never hide the last visible stage of a category

// The nine sheet statuses with the kind each one plays: open = lead or quote, won = sold and in production,
// done = finished and paid, lost = dead. Seeded into a "Default" workflow per project on first read.
// The fourth value is the customer-journey step (JOURNEY_STEPS) the UX lane keys its CRM-stage sync on. These nine
// are builtin: the UI never renames or removes them; custom statuses are additive.
export const DEFAULT_STATUSES = [
  ['Needs Bid', 'open', '#9aa5b1', 'visit_scheduled'], ['Bid Submitted', 'open', '#6c8cd5', 'bid_sent'], ['Sold', 'won', '#3b9c5a', 'won'], ['Scheduled', 'won', '#2f8f9d', 'scheduled'],
  ['In Progress', 'won', '#d59a2f', 'in_progress'], ['Completed', 'won', '#5aa05a', 'done'], ['Invoiced', 'won', '#8a63d2', 'invoiced'], ['Paid', 'done', '#2e7d32', 'paid'], ['Canceled', 'lost', '#b04a4a', 'lost'],
];
// RX-w1-08: six more stages so a roofing workflow holds the 15 canonical stages across the six categories.
// Labels stay within field_statuses.label (20 characters). They are not builtin, so a workflow can rename them.
// "Incoming" is the new-lead stage. The name "New lead" is left free: a speed-to-lead test creates that label itself.
// Qualified: Appt scheduled, Follow-up (with Needs Bid and Bid Submitted).
// Won: Pre-production, Post-production (with Sold, Scheduled, In Progress). Completed and lost stay the sheet stages.
// Unqualified is its own category because the label matches the unqualified rule in stageCategory.
export const CANONICAL_EXTRAS = [
  ['Incoming', 'open', '#7d8b99', 'new_lead'],
  ['Appt scheduled', 'open', '#8aa0c4', 'visit_scheduled'],
  ['Follow-up', 'open', '#5c7ab8', 'bid_sent'],
  ['Pre-production', 'won', '#3d8f7a', 'scheduled'],
  ['Post-production', 'won', '#c4a15a', 'in_progress'],
  ['Unqualified', 'lost', '#8c5a5a', 'lost'],
];
export const CANONICAL_STAGES = [...DEFAULT_STATUSES, ...CANONICAL_EXTRAS];
export const JOURNEY_STEPS = ['new_lead', 'visit_scheduled', 'bid_sent', 'won', 'scheduled', 'in_progress', 'done', 'invoiced', 'paid', 'lost'];
export const STATUS_KINDS = ['open', 'won', 'lost', 'done'];
export const DEFAULT_WORKFLOW = 'Default';
// What a board card can show. Price, checklist and hours chips still obey the money gate (team.hideMoney).
export const CARD_FIELDS = ['customer', 'address', 'price', 'days', 'type', 'sales_rep', 'crew', 'checklist', 'hours', 'assignees'];
export const DEFAULT_CARD_FIELDS = ['customer', 'address', 'price', 'days', 'checklist', 'hours', 'assignees'];
export const CARD_FIELD_LABELS = { customer: 'Customer', address: 'Address', price: 'Repair Price', days: 'Days in status', type: 'Type', sales_rep: 'Sales Rep', crew: 'Crew', checklist: 'Checklist', hours: 'Hours tracked', assignees: 'People' };
// Sales / Production / Billing: a column subset (by kind) plus a default filter. Billing columns are computed from
// A/R (not invoiced, invoiced, partly paid, paid) over sold jobs, so a card cannot be dragged there.
export const BOARD_PRESETS = {
  sales: { label: 'Sales', kinds: ['open', 'lost'], filter: {} },
  production: { label: 'Production', kinds: ['won'], filter: {} },
  billing: { label: 'Billing', kinds: ['won', 'done'], filter: {}, computed: 'ar' },
};
export const BILLING_COLUMNS = [['not_invoiced', 'Not invoiced'], ['invoiced', 'Invoiced'], ['partial', 'Partly paid'], ['paid', 'Paid']];
export const BOARD_FILTERS = ['search', 'status', 'type', 'sales_rep', 'crew', 'from', 'to'];
const HEX = /^#[0-9a-fA-F]{6}$/;

// Peer migration 095 adds field_jobs.deleted_at (trash). Until it lands the column is absent, so every job query here
// asks once whether it exists and adds the guard only then. `alias` is the field_jobs alias in the caller's SQL.
let trashCol = null;
export async function notTrashed(alias = 'j') {
  if (trashCol === null) {
    const r = await one("SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='field_jobs' AND column_name='deleted_at'");
    trashCol = Number(r?.n) > 0;
  }
  return trashCol ? ` AND ${alias ? `${alias}.` : ''}deleted_at IS NULL` : '';
}

// ---------- pure helpers ----------
export function slugOf(label) {
  return String(label || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'status';
}
export function colorOf(v, label = 'Color') {
  if (v == null || String(v).trim() === '') return '';
  const s = String(v).trim();
  if (!HEX.test(s)) fail(400, `${label} must be a hex color like #3b9c5a`);
  return s.toLowerCase();
}
export function journeyOf(v, { required = true } = {}) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) { if (required) fail(400, `Journey step is required: one of ${JOURNEY_STEPS.join(', ')}`); return null; }
  if (!JOURNEY_STEPS.includes(s)) fail(400, `Journey step must be one of: ${JOURNEY_STEPS.join(', ')}`);
  return s;
}
export function kindOf(v) {
  const s = String(v ?? 'open').trim().toLowerCase();
  if (!STATUS_KINDS.includes(s)) fail(400, `Kind must be one of: ${STATUS_KINDS.join(', ')}`);
  return s;
}
// Whole days a job has sat in its status (floor, never negative). NULL stamp = unknown = null.
export function daysInStatus(changedAt, now = new Date()) {
  if (!changedAt) return null;
  const t = changedAt instanceof Date ? changedAt.getTime() : new Date(changedAt).getTime();
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.floor((now.getTime() - t) / 86400000));
}
// Per column: how many cards, the sum of their Repair Price and what is still owed on them (A/R billed minus paid).
// Jobs without a price count toward count only. outstanding is a map job_id -> cents from arOutstandingByJob.
export function columnTotals(columns, jobs, outstanding = {}) {
  return columns.map(col => {
    const mine = jobs.filter(j => j.status === col.status);
    return {
      ...col, count: mine.length,
      price_cents: mine.reduce((a, j) => a + (j.price_cents == null ? 0 : Number(j.price_cents)), 0),
      outstanding_cents: mine.reduce((a, j) => a + Number(outstanding[j.id] || 0), 0),
    };
  });
}
// Billing board: which computed column a sold job sits in, from its A/R lines.
export function billingColumnOf(ar) {
  const billed = Number(ar?.billed_cents || 0); const paid = Number(ar?.paid_cents || 0);
  if (!billed) return 'not_invoiced';
  if (paid <= 0) return 'invoiced';
  return paid < billed ? 'partial' : 'paid';
}
// The card fields a user asked for, in CARD_FIELDS order; unknown names are dropped, an empty list means the default.
export function cardFieldsOf(input) {
  const raw = Array.isArray(input) ? input : String(input ?? '').split(/[\s,]+/);
  const set = new Set(raw.map(s => String(s).trim()).filter(Boolean));
  const out = CARD_FIELDS.filter(f => set.has(f));
  return out.length ? out : DEFAULT_CARD_FIELDS.slice();
}
// A saved filter is a name plus the subset of BOARD_FILTERS it carries (strings only, 160 chars each).
export function filterOf(input) {
  const out = {};
  for (const k of BOARD_FILTERS) { const v = input[k]; if (v != null && String(v).trim() !== '') out[k] = String(v).trim().slice(0, 160); }
  if (input.preset && BOARD_PRESETS[input.preset]) out.preset = input.preset;
  if (input.workflow) out.workflow = String(input.workflow).slice(0, 20);
  return out;
}

// ---------- workflows + statuses ----------
function shapeWorkflow(w) {
  return { ...w, is_default: Number(w.is_default), hidden: Number(w.hidden), statuses: w.statuses || [] };
}
function shapeStatus(s) {
  let roles = null;
  if (s.allowed_roles != null) { try { roles = typeof s.allowed_roles === 'string' ? JSON.parse(s.allowed_roles) : s.allowed_roles; } catch { roles = null; } }
  const shaped = { ...s, sort: Number(s.sort), builtin: Number(s.builtin || 0), hidden: Number(s.hidden || 0), allowed_roles: Array.isArray(roles) ? roles : null };
  return { ...shaped, category: stageCategory(shaped) };
}
// Adds any missing canonical stage to each live workflow. Idempotent. The nine sheet statuses stay as they were seeded;
// these six are extra rows, so jobs already sitting on Needs Bid are not moved. Called from the board and the manage page.
export async function ensureCanonicalStages(scope) {
  await ensureWorkflows(scope);
  // Only roofing workflows (they already contain Needs Bid). Property boards such as Maintenance and Turn keep their own stages.
  const flows = await q(`SELECT w.id FROM field_workflows w WHERE w.workspace_id=? AND w.project_id=? AND w.archived_at IS NULL
    AND EXISTS (SELECT 1 FROM field_statuses s WHERE s.workflow_id=w.id AND s.workspace_id=w.workspace_id AND s.project_id=w.project_id AND s.label='Needs Bid' AND s.archived_at IS NULL)`, [scope.workspaceId, scope.projectId]);
  for (const w of flows) {
    await tx(async (db) => {
      await db.get('SELECT id FROM field_workflows WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [w.id, scope.workspaceId, scope.projectId]);
      // Keys survive renaming and archiving. Both are deliberate board customizations.
      const have = await db.all('SELECT label, sort, `key` FROM field_statuses WHERE workflow_id=? AND workspace_id=? AND project_id=?', [w.id, scope.workspaceId, scope.projectId]);
      const labels = new Set(have.map((r) => r.label.toLowerCase()));
      const keys = new Set(have.map((r) => r.key));
      let sort = have.reduce((m, r) => Math.max(m, Number(r.sort) || 0), 0);
      for (const [label, kind, color, journey] of CANONICAL_EXTRAS) {
        const key = slugOf(label);
        if (keys.has(key) || labels.has(label.toLowerCase())) continue;
        await db.run('INSERT INTO field_statuses (workspace_id, project_id, workflow_id, `key`, label, color, kind, sort, journey_step, builtin) VALUES (?,?,?,?,?,?,?,?,?,0)', [scope.workspaceId, scope.projectId, w.id, key, label, color, kind, ++sort, journey]);
      }
    });
  }
}
// Seeds the Default workflow with the nine sheet statuses for a project that has none yet. Safe to call on every
// read: INSERT IGNORE on the unique name means two first readers never seed twice. Jobs without a workflow are
// pointed at the default so later per-workflow reads find them.
export async function ensureWorkflows(scope) {
  const have = await one('SELECT id FROM field_workflows WHERE workspace_id=? AND project_id=? LIMIT 1', [scope.workspaceId, scope.projectId]);
  if (have) return false;
  return tx(async db => {
    const r = await db.run('INSERT IGNORE INTO field_workflows (workspace_id, project_id, name, is_default) VALUES (?,?,?,1)', [scope.workspaceId, scope.projectId, DEFAULT_WORKFLOW]);
    if (!r.affectedRows) return false;
    let sort = 0;
    for (const [label, kind, color, journey] of DEFAULT_STATUSES) {
      await db.run('INSERT INTO field_statuses (workspace_id, project_id, workflow_id, `key`, label, color, kind, sort, journey_step, builtin) VALUES (?,?,?,?,?,?,?,?,?,1)', [scope.workspaceId, scope.projectId, r.insertId, slugOf(label), label, color, kind, ++sort, journey]);
    }
    await db.run('UPDATE field_jobs SET workflow_id=? WHERE workspace_id=? AND project_id=? AND workflow_id IS NULL', [r.insertId, scope.workspaceId, scope.projectId]);
    return true;
  });
}
async function attachStatuses(exec, flows, { archived = false } = {}) {
  const rows = flows.length ? await exec(`SELECT * FROM field_statuses WHERE workflow_id IN (?) ${archived ? '' : 'AND archived_at IS NULL'} ORDER BY workflow_id, sort, id`, [flows.map(f => f.id)]) : [];
  for (const f of flows) f.statuses = rows.filter(s => Number(s.workflow_id) === Number(f.id)).map(shapeStatus);
  return flows.map(shapeWorkflow);
}
// Every workflow of the project (archived ones only with input.archived), each with its live statuses in order.
export async function listWorkflows(scope, input = {}) {
  if (input.archived) await ensureWorkflows(scope);
  else await ensureCanonicalStages(scope);
  const rows = await q(`SELECT w.*, (SELECT COUNT(*) FROM field_jobs j WHERE j.project_id=w.project_id AND (j.workflow_id=w.id OR (j.workflow_id IS NULL AND w.is_default=1)) AND j.archived_at IS NULL${await notTrashed('j')}) AS jobs
    FROM field_workflows w WHERE w.workspace_id=? AND w.project_id=? AND w.archived_at ${input.archived ? 'IS NOT NULL' : 'IS NULL'} ORDER BY w.is_default DESC, w.name, w.id LIMIT 100`, [scope.workspaceId, scope.projectId]);
  for (const r of rows) r.jobs = Number(r.jobs);
  return attachStatuses(q, rows);
}
async function lockWorkflow(db, scope, id) {
  const row = await db.get('SELECT * FROM field_workflows WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Workflow'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Workflow not found');
  return row;
}
// The workflow a job belongs to: its own, else the type-matched one, else the default; null when none exist yet.
export async function workflowFor(exec, scope, { workflow_id, type } = {}) {
  if (workflow_id) {
    const w = await exec.get('SELECT * FROM field_workflows WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(workflow_id, 'Workflow'), scope.workspaceId, scope.projectId]);
    if (!w) fail(404, 'Workflow not found');
    return w;
  }
  if (type) {
    const w = await exec.get('SELECT * FROM field_workflows WHERE workspace_id=? AND project_id=? AND job_type=? AND archived_at IS NULL ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId, type]);
    if (w) return w;
  }
  return exec.get('SELECT * FROM field_workflows WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY is_default DESC, id LIMIT 1', [scope.workspaceId, scope.projectId]);
}
// Live statuses of one workflow (or, with no workflow, every live status of the project), in board order.
export async function statusesOf(exec, scope, workflowId = null) {
  const args = [scope.workspaceId, scope.projectId];
  let where = 'workspace_id=? AND project_id=? AND archived_at IS NULL';
  if (workflowId) { where += ' AND workflow_id=?'; args.push(workflowId); }
  const rows = await exec.all(`SELECT * FROM field_statuses WHERE ${where} ORDER BY workflow_id, sort, id`, args);
  return rows.map(shapeStatus);
}
export async function createWorkflow(scope, input) {
  const name = str(input.name, { max: 60, min: 1, label: 'Workflow name' });
  const jobType = str(input.job_type, { max: 20, label: 'Job type' });
  return tx(async db => {
    if (await db.get('SELECT id FROM field_workflows WHERE project_id=? AND name=?', [scope.projectId, name])) fail(409, `A workflow named "${name}" already exists`);
    const r = await db.run('INSERT INTO field_workflows (workspace_id, project_id, name, job_type) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, name, jobType]);
    // Copy the statuses of another workflow when asked, else start from the nine defaults.
    let seed = DEFAULT_STATUSES.map(([label, kind, color, journey_step]) => ({ label, kind, color, journey_step, builtin: 1 }));
    if (input.copy_from) {
      const src = await lockWorkflow(db, scope, input.copy_from);
      seed = (await db.all('SELECT label, kind, color, journey_step, builtin, allowed_roles FROM field_statuses WHERE workflow_id=? AND archived_at IS NULL ORDER BY sort, id', [src.id]));
    }
    let sort = 0;
    for (const s of seed) await db.run('INSERT INTO field_statuses (workspace_id, project_id, workflow_id, `key`, label, color, kind, sort, journey_step, builtin, allowed_roles) VALUES (?,?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, r.insertId, slugOf(s.label), s.label, s.color || '', s.kind, ++sort, s.journey_step ?? null, Number(s.builtin || 0), s.allowed_roles ?? null]);
    await activity(db, scope, 'field.workflow.created', r.insertId, name);
    return { id: r.insertId, name, statuses: sort };
  });
}
export async function updateWorkflow(scope, input) {
  return tx(async db => {
    const w = await lockWorkflow(db, scope, input.workflow_id);
    const name = input.name === undefined ? w.name : str(input.name, { max: 60, min: 1, label: 'Workflow name' });
    const jobType = input.job_type === undefined ? w.job_type : str(input.job_type, { max: 20, label: 'Job type' });
    const hidden = input.hidden === undefined ? Number(w.hidden) : (/^(1|true|on|yes)$/i.test(String(input.hidden)) ? 1 : 0);
    if (name !== w.name && await db.get('SELECT id FROM field_workflows WHERE project_id=? AND name=? AND id<>?', [scope.projectId, name, w.id])) fail(409, `A workflow named "${name}" already exists`);
    if (input.is_default !== undefined && /^(1|true|on|yes)$/i.test(String(input.is_default))) {
      await db.run('UPDATE field_workflows SET is_default=0 WHERE project_id=?', [scope.projectId]);
      await db.run('UPDATE field_workflows SET is_default=1 WHERE id=?', [w.id]);
    }
    await db.run('UPDATE field_workflows SET name=?, job_type=?, hidden=? WHERE id=?', [name, jobType, hidden, w.id]);
    await activity(db, scope, 'field.workflow.updated', w.id, name);
    return { id: w.id, name, job_type: jobType, hidden };
  });
}
export const hideWorkflow = (scope, input) => updateWorkflow(scope, { workflow_id: input.workflow_id, hidden: input.restore ? 0 : 1 });
// Archiving keeps the rows; jobs on it stay readable and keep their status. The default workflow cannot go.
export async function archiveWorkflow(scope, input) {
  return tx(async db => {
    const w = await lockWorkflow(db, scope, input.workflow_id);
    if (input.restore) { await db.run('UPDATE field_workflows SET archived_at=NULL WHERE id=?', [w.id]); return { id: w.id, archived: false }; }
    if (Number(w.is_default)) fail(409, 'The default workflow cannot be archived. Make another one the default first.');
    await db.run('UPDATE field_workflows SET archived_at=NOW(), hidden=1 WHERE id=?', [w.id]);
    await activity(db, scope, 'field.workflow.archived', w.id, w.name);
    return { id: w.id, archived: true };
  });
}
async function lockStatus(db, scope, id) {
  const row = await db.get('SELECT * FROM field_statuses WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Status'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Status not found');
  return row;
}
// JN-042: allowed_roles input = an array or a comma/space list of field_roles.id values (migration 096) from this
// workspace; empty = anyone (stored NULL). An unknown id is refused rather than silently dropped.
export async function allowedRolesOf(db, scope, v) {
  if (v === undefined) return undefined;
  const list = (Array.isArray(v) ? v : String(v ?? '').split(/[\s,]+/)).map(x => String(x).trim()).filter(Boolean);
  if (!list.length) return null;
  const ids = [...new Set(list.map(x => idOf(x, 'Role')))];
  const rows = await db.all(`SELECT id FROM field_roles WHERE workspace_id=? AND id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, ...ids]);
  if (rows.length !== ids.length) fail(400, 'Unknown role in "who may move a job into this status"');
  return JSON.stringify(ids.sort((a, b) => a - b));
}
// Realty field RF4: on the Turn board (job_type 'Turn') the five turnover statuses are matched by name
// (src/pm/turnovers.js TURN_LABELS), so a rename or removal would stop the turnover and the unit status following the card.
async function refuseTurnLabel(db, s, what) {
  const { TURN_LABELS } = await import('../pm/turnovers.js'); // lazy: that module imports src/field/store.js
  if (!Object.values(TURN_LABELS).includes(s.label)) return;
  const w = await db.get('SELECT job_type FROM field_workflows WHERE id=?', [s.workflow_id]);
  if (w?.job_type === 'Turn') fail(409, `${s.label} carries the turnover on the Turn board; it cannot be ${what}. Recolor it or set who may move into it instead.`);
}
async function labelFree(db, workflowId, label, exceptId = 0) {
  if (await db.get('SELECT id FROM field_statuses WHERE workflow_id=? AND label=? AND archived_at IS NULL AND id<>?', [workflowId, label, exceptId])) fail(409, `A status named "${label}" is already on this workflow`);
}
export async function addStatus(scope, input) {
  const label = str(input.label, { max: 20, min: 1, label: 'Status name' });
  const kind = kindOf(input.kind); const color = colorOf(input.color); const journey = journeyOf(input.journey_step);
  return tx(async db => {
    const w = await lockWorkflow(db, scope, input.workflow_id);
    await labelFree(db, w.id, label);
    const { n } = await db.get('SELECT COALESCE(MAX(sort), 0) AS n FROM field_statuses WHERE workflow_id=?', [w.id]);
    let key = slugOf(label);
    if (await db.get('SELECT id FROM field_statuses WHERE workflow_id=? AND `key`=?', [w.id, key])) key = `${key}_${Date.now() % 100000}`.slice(0, 40);
    const roles = (await allowedRolesOf(db, scope, input.allowed_roles)) ?? null;
    const r = await db.run('INSERT INTO field_statuses (workspace_id, project_id, workflow_id, `key`, label, color, kind, sort, journey_step, allowed_roles) VALUES (?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, w.id, key, label, color, kind, Number(n) + 1, journey, roles]);
    await activity(db, scope, 'field.status.created', r.insertId, `${w.name}: ${label}`);
    return { id: r.insertId, workflow_id: w.id, key, label, kind, color, sort: Number(n) + 1, journey_step: journey, allowed_roles: roles ? JSON.parse(roles) : null };
  });
}
// Rename, recolor, rekind, re-step or hide. A rename moves every job carrying the old label (field_jobs.status holds
// the label). A builtin status takes a color and hidden only: its name, kind and journey step never change.
export async function updateStatus(scope, input) {
  return tx(async db => {
    const s = await lockStatus(db, scope, input.status_id);
    const builtin = Number(s.builtin);
    const label = input.label === undefined ? s.label : str(input.label, { max: 20, min: 1, label: 'Status name' });
    if (builtin && label !== s.label) fail(409, `${s.label} is a built-in status; it keeps its name. Add a custom status instead.`);
    if (label !== s.label) await refuseTurnLabel(db, s, 'renamed');
    const kind = input.kind === undefined || builtin ? s.kind : kindOf(input.kind);
    const color = input.color === undefined ? s.color : colorOf(input.color);
    const journey = builtin ? s.journey_step : input.journey_step === undefined ? journeyOf(s.journey_step, { required: false }) : journeyOf(input.journey_step);
    const hidden = input.hidden === undefined ? Number(s.hidden) : (/^(1|true|on|yes)$/i.test(String(input.hidden)) ? 1 : 0);
    if (hidden && !Number(s.hidden) && /^(1|true|on|yes)$/i.test(String(input.guard_categories ?? ''))) { // lane E (RX-w1-08): only when the Workflows page asks; setup code that builds boards is never refused
      const guard = canHideStage(await statusesOf(db, scope, s.workflow_id), s.id);
      if (!guard.ok) fail(409, guard.reason);
    }
    if (label !== s.label) await labelFree(db, s.workflow_id, label, s.id);
    // allowed_roles applies to built-in statuses too (it gates moves, it does not rename anything).
    const parsed = await allowedRolesOf(db, scope, input.allowed_roles);
    const roles = parsed === undefined ? (s.allowed_roles == null ? null : (typeof s.allowed_roles === 'string' ? s.allowed_roles : JSON.stringify(s.allowed_roles))) : parsed;
    await db.run('UPDATE field_statuses SET label=?, kind=?, color=?, journey_step=?, hidden=?, allowed_roles=? WHERE id=?', [label, kind, color, journey, hidden, roles, s.id]);
    let moved = 0;
    if (label !== s.label) {
      const r = await db.run('UPDATE field_jobs SET status=? WHERE workspace_id=? AND project_id=? AND status=? AND (workflow_id=? OR workflow_id IS NULL)', [label, scope.workspaceId, scope.projectId, s.label, s.workflow_id]);
      moved = r.affectedRows;
    }
    await activity(db, scope, 'field.status.updated', s.id, `${s.label} → ${label}${moved ? ` (${moved} jobs)` : ''}`);
    return { id: s.id, label, kind, color, journey_step: journey, hidden, moved, allowed_roles: roles ? JSON.parse(roles) : null };
  });
}
export const hideStatus = (scope, input) => updateStatus(scope, { status_id: input.status_id, hidden: input.restore ? 0 : 1, guard_categories: input.guard_categories });
// A custom status with jobs in it cannot go: move them first. Archiving keeps the row for history. A builtin status
// is never removed; hide it instead.
export async function removeStatus(scope, input) {
  return tx(async db => {
    const s = await lockStatus(db, scope, input.status_id);
    if (Number(s.builtin)) fail(409, `${s.label} is a built-in status and cannot be removed. Hide it instead.`);
    await refuseTurnLabel(db, s, 'removed');
    const { n } = await db.get('SELECT COUNT(*) AS n FROM field_jobs WHERE workspace_id=? AND project_id=? AND status=? AND archived_at IS NULL AND (workflow_id=? OR workflow_id IS NULL)', [scope.workspaceId, scope.projectId, s.label, s.workflow_id]);
    if (Number(n)) fail(409, `${n} job${Number(n) === 1 ? ' is' : 's are'} in ${s.label}. Move them first.`);
    const { live } = await db.get('SELECT COUNT(*) AS live FROM field_statuses WHERE workflow_id=? AND archived_at IS NULL', [s.workflow_id]);
    if (Number(live) <= 1) fail(409, 'A workflow keeps at least one status');
    await db.run('UPDATE field_statuses SET archived_at=NOW() WHERE id=?', [s.id]);
    await activity(db, scope, 'field.status.removed', s.id, s.label);
    return { id: s.id, archived: true };
  });
}
// Reorder: input.order = comma list of status ids in the wanted order, or input.dir up|down for one status.
export async function moveStatus(scope, input) {
  return tx(async db => {
    const s = await lockStatus(db, scope, input.status_id);
    const rows = await db.all('SELECT id FROM field_statuses WHERE workflow_id=? AND archived_at IS NULL ORDER BY sort, id FOR UPDATE', [s.workflow_id]);
    let ids = rows.map(r => Number(r.id));
    if (input.order !== undefined) {
      const wanted = String(input.order).split(',').map(Number).filter(n => ids.includes(n));
      ids = [...wanted, ...ids.filter(i => !wanted.includes(i))];
    } else {
      const i = ids.indexOf(Number(s.id)); const j = input.dir === 'up' ? i - 1 : i + 1;
      if (j < 0 || j >= ids.length) return { id: s.id, order: ids };
      [ids[i], ids[j]] = [ids[j], ids[i]];
    }
    for (let k = 0; k < ids.length; k++) await db.run('UPDATE field_statuses SET sort=? WHERE id=?', [k + 1, ids[k]]);
    return { id: s.id, order: ids };
  });
}
// Status gating (JN-042): allowed_roles on a status is a list of field_roles.id values (migration 096) that may move
// a job INTO it; NULL or empty = anyone. The workspace owner/admin and any field role holding the "admin" permission
// (#83) always may. A user with no field role is refused once a list is set. Edited on /field/workflows (admin only).
export async function statusAllowed(db, scope, status) {
  const roles = status?.allowed_roles;
  if (!Array.isArray(roles) || !roles.length || !scope.userId) return true;
  const me = await db.get('SELECT role FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]);
  if (!me || me.role === 'owner' || me.role === 'admin') return true;
  const held = await db.get('SELECT ur.role_id, r.permissions FROM field_user_roles ur JOIN field_roles r ON r.id=ur.role_id WHERE ur.workspace_id=? AND ur.user_id=?', [scope.workspaceId, scope.userId]);
  if (!held) return false;
  let perms = held.permissions;
  if (typeof perms === 'string') { try { perms = JSON.parse(perms); } catch { perms = []; } }
  if (Array.isArray(perms) && perms.includes('admin')) return true;
  return roles.map(Number).includes(Number(held.role_id));
}

// ---------- board preferences: card fields + saved filters, per user per project ----------
export async function boardPrefs(scope) {
  const row = scope.userId ? await one('SELECT * FROM field_board_prefs WHERE project_id=? AND user_id=?', [scope.projectId, scope.userId]) : null;
  const parse = (v, dflt) => { if (v == null) return dflt; try { const x = typeof v === 'string' ? JSON.parse(v) : v; return Array.isArray(x) ? x : dflt; } catch { return dflt; } };
  return { card_fields: cardFieldsOf(parse(row?.card_fields, DEFAULT_CARD_FIELDS)), filters: parse(row?.filters, []).filter(f => f && typeof f === 'object' && f.name) };
}
async function savePrefs(scope, patch) {
  if (!scope.userId) fail(400, 'Preferences need a signed-in user');
  const cur = await boardPrefs(scope);
  const next = { ...cur, ...patch };
  await q(`INSERT INTO field_board_prefs (workspace_id, project_id, user_id, card_fields, filters) VALUES (?,?,?,?,?)
    ON DUPLICATE KEY UPDATE card_fields=VALUES(card_fields), filters=VALUES(filters)`, [scope.workspaceId, scope.projectId, scope.userId, JSON.stringify(next.card_fields), JSON.stringify(next.filters)]);
  return next;
}
export async function saveCardFields(scope, input) {
  return savePrefs(scope, { card_fields: cardFieldsOf(input.card_fields ?? input.fields ?? []) });
}
export async function saveFilter(scope, input) {
  const name = str(input.name, { max: 40, min: 1, label: 'Filter name' });
  const query = filterOf(input);
  const cur = await boardPrefs(scope);
  const filters = cur.filters.filter(f => f.name.toLowerCase() !== name.toLowerCase());
  if (filters.length >= 20) fail(400, 'Keep up to 20 saved filters');
  filters.push({ name, query });
  return savePrefs(scope, { filters });
}
export async function removeFilter(scope, input) {
  const name = str(input.name, { max: 40, min: 1, label: 'Filter name' });
  const cur = await boardPrefs(scope);
  return savePrefs(scope, { filters: cur.filters.filter(f => f.name.toLowerCase() !== name.toLowerCase()) });
}

// A/R per live job: billed and paid cents, for column totals (outstanding) and the Billing board.
export async function arByJob(scope) {
  const rows = await q(`SELECT a.job_id, SUM(a.amount_cents) AS billed_cents, SUM(a.paid_cents) AS paid_cents FROM field_ar a JOIN field_jobs j ON j.id=a.job_id
    WHERE a.workspace_id=? AND a.project_id=?${await notTrashed('j')} GROUP BY a.job_id`, [scope.workspaceId, scope.projectId]);
  const out = {};
  for (const r of rows) out[r.job_id] = { billed_cents: Number(r.billed_cents), paid_cents: Number(r.paid_cents) };
  // Roofr click walk 11/01: CRM invoices on the job count too, the same union as the A/R page.
  const inv = await q(`SELECT d.field_job_id AS job_id, SUM(d.total_cents) AS billed_cents, SUM(d.paid_cents) AS paid_cents FROM crm_documents d JOIN field_jobs j ON j.id=d.field_job_id
    WHERE d.workspace_id=? AND d.project_id=? AND d.kind='invoice' AND d.status NOT IN ('draft','void')${await notTrashed('j')} GROUP BY d.field_job_id`, [scope.workspaceId, scope.projectId]);
  for (const r of inv) { const o = out[r.job_id] || (out[r.job_id] = { billed_cents: 0, paid_cents: 0 }); o.billed_cents += Number(r.billed_cents); o.paid_cents += Number(r.paid_cents); }
  return out;
}
export function outstandingOf(arMap) {
  const out = {};
  for (const [id, a] of Object.entries(arMap)) out[id] = Math.max(0, a.billed_cents - a.paid_cents);
  return out;
}

// ---------- documents (crm_documents.field_job_id) ----------
export async function documentsForJob(scope, jobId) {
  await requireJobAccess(scope, idOf(jobId, 'Job')); // r11: assigned-only roles
  // Roofr plan 3 (098): a proposal's document carries field_job_id too; it opens on /field/proposal and shares /p/<token>.
  const rows = await q(`SELECT d.id, d.kind, d.number, d.status, d.title, d.total_cents, d.paid_cents, d.credited_cents, d.issue_date, d.due_date, d.created_at, fp.id AS proposal_id, fp.status AS proposal_status FROM crm_documents d
    JOIN field_jobs j ON j.id=d.field_job_id AND j.workspace_id=d.workspace_id
    LEFT JOIN field_proposals fp ON fp.document_id=d.id AND fp.workspace_id=d.workspace_id
    WHERE d.field_job_id=? AND d.workspace_id=? AND d.project_id=?${await notTrashed('j')} ORDER BY d.id DESC LIMIT 200`, [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  return rows.map(({ proposal_id, proposal_status, ...d }) => {
    const proposal = d.kind === 'proposal' && proposal_id != null;
    const status = proposal ? proposal_status : d.status;
    return { ...d, status, total_cents: Number(d.total_cents), paid_cents: Number(d.paid_cents), balance_cents: d.kind === 'invoice' ? Number(d.total_cents) - Number(d.paid_cents) - Number(d.credited_cents || 0) : null /* 109: credit memos applied */,
      public_path: null, /* customer links are hashed and shown once (migration 253); staff make one from the document page */ open_path: proposal ? `/field/proposal?project=${scope.projectId}&id=${Number(proposal_id)}` : null, public_token: undefined };
  });
}
