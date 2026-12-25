// src/pm/turnovers.js — realty field RF4: unit turnovers (spec docs/superpowers/specs/2026-10-07-realty-field-property-
// management-design.md, Data model "218_pm_turnovers" shipped as migration 228, Flow 2, route 8). Staff open a turnover
// by hand from the unit page (a lease moved to notice opens one too: src/pm/leases.js giveNotice): one Turn job per turnover, in the largest live contact
// owner's name, on the Turn board (src/pm/seeds.js; a project without it is told to set up property management). The
// card's status is the turnover's: a move here goes through src/field/store.js moveJobIn, so the board's allowed roles
// (statusAllowed) decide who may move it to Ready, and a move on the Jobs board reaches followTurnJob below. The unit
// status follows the turnover (UNIT_STATUS_OF). Deductions are the deposit evidence, each with a photo on the unit or the
// first photo of a move-out item; the posting is Books' (Decision 7), so nothing is posted or sent here. Money is BIGINT
// cents parsed by centsOf; no amount is written into the Job Log. Job Log kind 'turn'.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import { writeLog, dateOf, fmtDate, businessDay, retryTx, centsOf, moveJobIn } from '../field/store.js';
import { daysInStatus } from '../field/boards.js';
import { requirePropertyAccess, propertyFilterSql } from './access.js';
import { lockUnitRow, newJobOnUnit } from './inspections.js';
import { SINGLE_UNIT } from './properties.js';
import {requireRentalUnit} from './beds-access.js';

export const TURN_STATUSES = ['notice', 'vacant', 'make_ready', 'ready', 'leased'];
// The Turn board's status labels (src/pm/seeds.js PM_BOARDS), in board order.
export const TURN_LABELS = { notice: 'Notice', vacant: 'Vacant', make_ready: 'Make-ready', ready: 'Ready', leased: 'Leased' };
// Flow 2: "The unit status follows the card" (unit statuses: src/pm/properties.js UNIT_STATUSES).
export const UNIT_STATUS_OF = { notice: 'notice', vacant: 'turn', make_ready: 'turn', ready: 'vacant', leased: 'occupied' };
// A turnover is open until Leased; a unit holds at most one open turnover.
export const OPEN_TURN = ['notice', 'vacant', 'make_ready', 'ready'];
const LOG = 'turn';
const blank = (v) => v == null || String(v).trim() === '';
const unitText = (u) => (u.label && u.label !== SINGLE_UNIT ? `, unit ${u.label}` : '');
const thumbUrl = (scope, id) => `/api/v1/field/photos/${id}/thumb?project=${scope.projectId}`;

export function turnStatusOfLabel(label) {
  const s = String(label ?? '').trim().toLowerCase();
  if (!s) return null;
  return TURN_STATUSES.find((k) => TURN_LABELS[k].toLowerCase() === s) || null;
}
function statusOf(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!TURN_STATUSES.includes(s)) fail(400, `Turnover status must be one of: ${TURN_STATUSES.join(', ')}`);
  return s;
}

// ---------- open, dates ----------
export async function openTurnover(scope, input) {
  const moveOut = dateOf(input.move_out_on, 'Move-out date');
  if (!moveOut) fail(400, 'Move-out date is required');
  const target = dateOf(input.target_ready_on, 'Target ready date');
  if (target && target < moveOut) fail(400, 'The target ready date is before the move-out date');
  // the unit row is the lock that keeps one open turnover per unit
  return retryTx(async (db) => openTurnoverIn(db, scope, await lockUnitRow(db, scope, input.unit_id), { move_out_on: moveOut, target_ready_on: target }));
}
// The open itself, inside the caller's transaction with the unit row already locked (lockUnitRow): openTurnover above
// and the RF5 notice hook (src/pm/leases.js giveNotice), which passes the lease that ends.
export async function openTurnoverIn(db, scope, u, { move_out_on: moveOut, target_ready_on: target = null, lease_id: leaseId = 0 }) {
  await requireRentalUnit(db,scope,u);
  const open = await db.get('SELECT id FROM pm_turnovers WHERE workspace_id=? AND project_id=? AND unit_id=? AND status IN (?) LIMIT 1', [scope.workspaceId, scope.projectId, u.id, OPEN_TURN]);
  if (open) fail(409, `Unit ${u.label} already has an open turnover (#${open.id}). Move it to Leased first.`);
  const board = await db.get("SELECT id FROM field_workflows WHERE workspace_id=? AND project_id=? AND job_type='Turn' AND archived_at IS NULL LIMIT 1", [scope.workspaceId, scope.projectId]);
  if (!board) fail(409, 'There is no Turn board yet. Set up property management on Properties first.');
  const job = await newJobOnUnit(db, scope, u, { type: 'Turn', description: `Turnover of "${u.property_name}"${unitText(u)}: move-out ${moveOut}` });
  const status = turnStatusOfLabel(job.status) || 'notice'; // the board's first status (Notice as seeded)
  const lease = Number(leaseId) || 0;
  const r = await db.run('INSERT INTO pm_turnovers (workspace_id, project_id, unit_id, lease_id, move_out_on, target_ready_on, job_id, status, created_by) VALUES (?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, u.id, lease, moveOut, target, job.id, status, scope.userId ?? null]);
  await db.run('UPDATE pm_units SET status=?, revision=revision+1 WHERE id=?', [UNIT_STATUS_OF[status], u.id]);
  await writeLog(db, scope, job.id, LOG, `Turnover #${r.insertId} opened on "${u.property_name}"${unitText(u)}: move-out ${moveOut}${target ? `, ready by ${target}` : ''}${lease ? `, for lease #${lease}` : ''}; unit status ${UNIT_STATUS_OF[status]}`);
  await activity(db, scope, 'pm.turnover.opened', r.insertId, `${u.property_name}: ${u.label}`);
  return { id: Number(r.insertId), job_id: Number(job.id), job_code: job.job_code, status, unit_status: UNIT_STATUS_OF[status], move_out_on: moveOut, target_ready_on: target, lease_id: lease };
}
async function lockTurnover(db, scope, id) {
  const t = await db.get(`SELECT t.*, u.property_id, u.label AS unit_label,
      p.status AS property_status, p.archived_at AS property_archived
    FROM pm_turnovers t
    JOIN pm_units u ON u.workspace_id=t.workspace_id AND u.project_id=t.project_id AND u.id=t.unit_id
    JOIN pm_properties p ON p.workspace_id=t.workspace_id AND p.project_id=t.project_id AND p.id=u.property_id
    WHERE t.id=? AND t.workspace_id=? AND t.project_id=? FOR UPDATE`,
    [idOf(id, 'Turnover'), scope.workspaceId, scope.projectId]);
  if (!t) fail(404, 'Turnover not found');
  await requirePropertyAccess(scope, t.property_id, 'Turnover not found');
  return t;
}
export async function updateTurnover(scope, input, { expectedProperty } = {}) {
  return retryTx(async (db) => {
    const t = await lockTurnover(db, scope, input.turnover_id);
    // Automation selects the target from a redacted worklist. Check its building
    // again under lock before testing revision or disclosing a date conflict.
    if (expectedProperty !== undefined && (Number(t.property_id) !== expectedProperty ||
        t.property_archived || t.property_status === 'inactive')) fail(404, 'Turnover not found');
    if (expectedProperty !== undefined && !OPEN_TURN.includes(t.status)) fail(409, 'This turnover is closed.');
    if (input.revision !== undefined && input.revision !== '' && Number(input.revision) !== Number(t.revision)) fail(409, 'This turnover changed. Reload the page.');
    const moveOut = input.move_out_on !== undefined ? (dateOf(input.move_out_on, 'Move-out date') || fail(400, 'Move-out date is required')) : fmtDate(t.move_out_on);
    const target = input.target_ready_on !== undefined ? dateOf(input.target_ready_on, 'Target ready date') : fmtDate(t.target_ready_on);
    if (target && target < moveOut) fail(400, 'The target ready date is before the move-out date');
    await db.run('UPDATE pm_turnovers SET move_out_on=?, target_ready_on=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?',
      [moveOut, target, t.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, t.job_id, LOG, `Turnover #${t.id}: move-out ${moveOut}, ${target ? `ready by ${target}` : 'no target ready date'}`);
    if (target !== fmtDate(t.target_ready_on)) await activity(db, scope, 'pm.turnover.rescheduled', t.id, 'Turnover target date changed.');
    return { id: Number(t.id), move_out_on: moveOut, target_ready_on: target, revision: Number(t.revision) + 1 };
  });
}

// ---------- the card carries the turnover ----------
// A status move on this page is a move of the Turn job (moveJobIn): the board's allowed roles apply, and the job hook
// below moves the turnover and the unit. Lock order everywhere: the job, then the turnover, then the unit.
export async function setTurnoverStatus(scope, input) {
  const next = statusOf(input.status);
  const t = await one('SELECT t.id, t.job_id, t.status, u.property_id FROM pm_turnovers t JOIN pm_units u ON u.id=t.unit_id WHERE t.id=? AND t.workspace_id=? AND t.project_id=?',
    [idOf(input.turnover_id, 'Turnover'), scope.workspaceId, scope.projectId]);
  if (!t) fail(404, 'Turnover not found');
  await requirePropertyAccess(scope, t.property_id, 'Turnover not found');
  if (input.expected_status !== undefined && input.expected_status !== '' && String(input.expected_status) !== t.status) fail(409, 'This turnover moved. Reload the page.');
  if (t.status === 'leased') fail(409, 'This turnover is leased and closed. Open a new turnover for the unit.');
  return retryTx(async (db) => {
    const job = await db.get('SELECT status FROM field_jobs WHERE id=?', [t.job_id]);
    await moveJobIn(db, scope, { job_id: t.job_id, status: TURN_LABELS[next], expected_status: job?.status ?? '' });
    const after = await db.get('SELECT status FROM pm_turnovers WHERE id=?', [t.id]);
    return { id: Number(t.id), status: after.status, job_id: Number(t.job_id) };
  });
}
// Called by src/field/store.js (moveJobIn and updateJob) inside their transaction after a job's status changed. A job
// with no turnover, a job that is not on a Turn board (only that board's allowed roles gate Ready), a label that is not
// one of the five (a hidden built-in such as Canceled), or a turnover already Leased changes nothing.
export async function followTurnJob(db, scope, jobId, label) {
  const hit = await db.get(`SELECT t.id FROM pm_turnovers t JOIN field_jobs j ON j.id=t.job_id JOIN field_workflows w ON w.id=j.workflow_id
    WHERE t.job_id=? AND t.workspace_id=? AND t.project_id=? AND w.job_type='Turn' LIMIT 1`, [jobId, scope.workspaceId, scope.projectId]);
  if (!hit) return null;
  const next = turnStatusOfLabel(label);
  if (!next) return null;
  const t = await db.get('SELECT * FROM pm_turnovers WHERE id=? FOR UPDATE', [hit.id]);
  // Leased is the end: the unit may already have a newer open turnover, so an old card moved off Leased reopens nothing.
  if (t.status === next || t.status === 'leased') return null;
  const readyAt = next === 'ready' ? 'NOW(3)' : next === 'leased' ? 'ready_at' : 'NULL';
  await db.run(`UPDATE pm_turnovers SET status=?, ready_at=${readyAt}, revision=revision+1 WHERE id=?`, [next, t.id]);
  await db.run('UPDATE pm_units SET status=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [UNIT_STATUS_OF[next], t.unit_id, scope.workspaceId, scope.projectId]);
  await writeLog(db, scope, jobId, LOG, `Turnover #${t.id}: ${TURN_LABELS[t.status] || t.status} → ${TURN_LABELS[next]}; unit status ${UNIT_STATUS_OF[next]}`);
  await activity(db, scope, 'pm.turnover.moved', t.id, `${t.status} -> ${next}`);
  return { id: Number(t.id), status: next };
}

// Called by src/field/store.js archiveJob and src/field/jobs-org.js trashJob and mergeJobs (the merged side) inside their
// transaction. An archived, trashed or merged Turn job can no longer move (lockJob refuses it), so its turnover could never
// reach Leased and the unit could never open another one: the job goes only once its turnover is Leased.
export async function refuseOpenTurnover(db, scope, jobId, what = 'archived') {
  const open = await db.get('SELECT id FROM pm_turnovers WHERE job_id=? AND workspace_id=? AND project_id=? AND status IN (?) LIMIT 1', [jobId, scope.workspaceId, scope.projectId, OPEN_TURN]);
  if (open) fail(409, `This job carries open turnover #${open.id}. Move it to Leased on Turns before it is ${what}.`);
}

// A turnover's own move-out inspections: kind move_out on its unit, nearer by date to this turnover's move-out than to
// any other turnover of the unit (a tie goes to the newer turnover). So a new turnover never offers or accepts the
// previous tenancy's move-out as evidence, and a move-in or periodic item is never a deduction's item. `n` is
// pm_inspections; the args follow the SQL.
function ownMoveOut(t) {
  const mo = fmtDate(t.move_out_on);
  return {
    sql: `n.workspace_id=? AND n.project_id=? AND n.unit_id=? AND n.kind='move_out' AND NOT EXISTS (SELECT 1 FROM pm_turnovers o
      WHERE o.workspace_id=n.workspace_id AND o.project_id=n.project_id AND o.unit_id=n.unit_id AND o.id<>?
      AND (ABS(DATEDIFF(o.move_out_on, n.performed_on)) < ABS(DATEDIFF(?, n.performed_on))
        OR (ABS(DATEDIFF(o.move_out_on, n.performed_on)) = ABS(DATEDIFF(?, n.performed_on)) AND o.id > ?)))`,
    args: [t.workspace_id, t.project_id, t.unit_id, t.id, mo, mo, t.id],
  };
}

// ---------- reads ----------
const SELECT = `SELECT t.*, u.label AS unit_label, u.property_id, p.name AS property_name, j.job_code, j.status AS job_status, j.status_changed_at,
  (SELECT COUNT(*) FROM pm_deposit_deductions d WHERE d.turnover_id=t.id) AS deductions,
  (SELECT COALESCE(SUM(d.amount_cents), 0) FROM pm_deposit_deductions d WHERE d.turnover_id=t.id) AS deductions_total
  FROM pm_turnovers t JOIN pm_units u ON u.id=t.unit_id JOIN pm_properties p ON p.id=u.property_id JOIN field_jobs j ON j.id=t.job_id`;
function shape(r, today) {
  const target = fmtDate(r.target_ready_on);
  return {
    id: Number(r.id), unit_id: Number(r.unit_id), unit_label: r.unit_label, property_id: Number(r.property_id), property_name: r.property_name, lease_id: Number(r.lease_id || 0),
    move_out_on: fmtDate(r.move_out_on), target_ready_on: target, job_id: Number(r.job_id), job_code: r.job_code, job_status: r.job_status,
    status: r.status, status_label: TURN_LABELS[r.status] || r.status, ready_at: r.ready_at || null, days_in_status: daysInStatus(r.status_changed_at),
    late: !!target && target < today && !['ready', 'leased'].includes(r.status),
    deductions: Number(r.deductions || 0), deductions_total_cents: Number(BigInt(String(r.deductions_total ?? 0).split('.')[0])), revision: Number(r.revision),
  };
}
export async function listTurnovers(scope, input = {}) {
  const vis = await propertyFilterSql(scope, 'u.property_id');
  let where = 't.workspace_id=? AND t.project_id=?'; const args = [scope.workspaceId, scope.projectId];
  const st = String(input.status ?? 'open').trim().toLowerCase() || 'open';
  if (st === 'open') { where += ' AND t.status IN (?)'; args.push(OPEN_TURN); }
  else if (st !== 'all') { where += ' AND t.status=?'; args.push(statusOf(st)); }
  if (!blank(input.property_id)) { where += ' AND u.property_id=?'; args.push(idOf(input.property_id, 'Property')); }
  if (!blank(input.unit_id)) { where += ' AND t.unit_id=?'; args.push(idOf(input.unit_id, 'Unit')); }
  const rows = await q(`${SELECT} WHERE ${where}${vis.sql} ORDER BY t.move_out_on, t.id LIMIT 500`, [...args, ...vis.args]);
  const today = businessDay().date;
  return rows.map((r) => shape(r, today));
}
export async function readTurnover(scope, id) {
  const r = await one(`${SELECT} WHERE t.id=? AND t.workspace_id=? AND t.project_id=?`, [idOf(id, 'Turnover'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Turnover not found');
  await requirePropertyAccess(scope, r.property_id, 'Turnover not found');
  const ds = await q(`SELECT d.*, f.id AS photo_found, f.deleted_at AS photo_deleted_at, ci.text AS item_text FROM pm_deposit_deductions d
    LEFT JOIN field_photos f ON f.id=d.photo_id LEFT JOIN field_checklist_items ci ON ci.id=d.inspection_item_id
    WHERE d.turnover_id=? AND d.workspace_id=? AND d.project_id=? ORDER BY d.id`, [r.id, scope.workspaceId, scope.projectId]);
  const total = ds.reduce((a, d) => a + BigInt(String(d.amount_cents)), 0n);
  const own = ownMoveOut(r);
  const mo = await one(`SELECT n.id, n.checklist_id FROM pm_inspections n WHERE ${own.sql} ORDER BY n.performed_on DESC, n.id DESC LIMIT 1`, own.args);
  const moItems = mo ? await q('SELECT id, position, text FROM field_checklist_items WHERE checklist_id=? ORDER BY position, id', [mo.checklist_id]) : [];
  const pics = await q(`SELECT f.id, f.caption, f.stage FROM field_photos f JOIN field_jobs j ON j.id=f.job_id
    WHERE f.workspace_id=? AND f.project_id=? AND f.deleted_at IS NULL AND j.unit_id=? ORDER BY f.taken_at DESC, f.id DESC LIMIT 60`, [scope.workspaceId, scope.projectId, r.unit_id]);
  return {
    ...shape(r, businessDay().date),
    deductions: ds.map((d) => ({
      id: Number(d.id), text: d.text, amount_cents: Number(d.amount_cents), photo_id: d.photo_id == null ? null : Number(d.photo_id),
      photo_trashed: d.photo_id != null && (d.photo_found == null || d.photo_deleted_at != null), thumb_url: d.photo_id == null ? null : thumbUrl(scope, d.photo_id),
      inspection_item_id: d.inspection_item_id == null ? null : Number(d.inspection_item_id), item_text: d.item_text || null, created_at: d.created_at,
    })),
    deductions_total_cents: Number(total),
    move_out_inspection_id: mo ? Number(mo.id) : null,
    move_out_items: moItems.map((i) => ({ id: Number(i.id), position: Number(i.position), text: i.text })),
    photos: pics.map((p) => ({ id: Number(p.id), caption: p.caption || '', stage: p.stage, thumb_url: thumbUrl(scope, p.id) })),
  };
}

// ---------- deductions ----------
export async function addDeduction(scope, input) {
  const text = str(input.text, { max: 300, min: 1, label: 'Deduction' });
  const amount = centsOf(input.amount, 'Amount');
  if (amount == null) fail(400, 'Amount is required');
  if (amount <= 0) fail(400, 'Amount must be more than zero');
  return tx(async (db) => {
    const t = await lockTurnover(db, scope, input.turnover_id);
    let itemId = null; let photoId = null;
    if (!blank(input.inspection_item_id)) {
      const own = ownMoveOut(t);
      const it = await db.get(`SELECT i.id FROM field_checklist_items i JOIN pm_inspections n ON n.checklist_id=i.checklist_id
        WHERE i.id=? AND ${own.sql}`, [idOf(input.inspection_item_id, 'Inspection item'), ...own.args]);
      if (!it) fail(404, "Move-out item not found on this unit for this turnover's move-out inspection");
      itemId = Number(it.id);
    }
    if (!blank(input.photo_id)) {
      const p = await db.get(`SELECT f.id FROM field_photos f JOIN field_jobs j ON j.id=f.job_id
        WHERE f.id=? AND f.workspace_id=? AND f.project_id=? AND f.deleted_at IS NULL AND j.unit_id=?`, [idOf(input.photo_id, 'Photo'), scope.workspaceId, scope.projectId, t.unit_id]);
      if (!p) fail(404, 'Photo not found on this unit');
      photoId = Number(p.id);
    } else if (itemId) {
      const p = await db.get('SELECT id FROM field_photos WHERE checklist_item_id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL ORDER BY taken_at, id LIMIT 1', [itemId, scope.workspaceId, scope.projectId]);
      photoId = p ? Number(p.id) : null;
    }
    const r = await db.run('INSERT INTO pm_deposit_deductions (workspace_id, project_id, turnover_id, text, amount_cents, photo_id, inspection_item_id, created_by) VALUES (?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, t.id, text, amount, photoId, itemId, scope.userId ?? null]);
    await writeLog(db, scope, t.job_id, LOG, `Deduction added on turnover #${t.id}: "${text}"${photoId ? ` with photo #${photoId}` : ''}`);
    await activity(db, scope, 'pm.deduction.added', r.insertId, `turnover ${t.id}`);
    return { id: Number(r.insertId), turnover_id: Number(t.id), amount_cents: amount, photo_id: photoId, inspection_item_id: itemId };
  });
}
export async function removeDeduction(scope, input) {
  const d = await one('SELECT id, turnover_id FROM pm_deposit_deductions WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.deduction_id, 'Deduction'), scope.workspaceId, scope.projectId]);
  if (!d) fail(404, 'Deduction not found');
  return tx(async (db) => {
    const t = await lockTurnover(db, scope, d.turnover_id);
    const row = await db.get('SELECT id, text FROM pm_deposit_deductions WHERE id=? AND turnover_id=? FOR UPDATE', [d.id, t.id]);
    if (!row) fail(404, 'Deduction not found');
    await db.run('DELETE FROM pm_deposit_deductions WHERE id=?', [row.id]);
    await writeLog(db, scope, t.job_id, LOG, `Deduction removed from turnover #${t.id}: "${row.text}"`);
    await activity(db, scope, 'pm.deduction.removed', row.id, `turnover ${t.id}`);
    return { id: Number(row.id), turnover_id: Number(t.id) };
  });
}
