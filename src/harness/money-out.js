// Harness Stage 7 — money-out instructions (ladder V74).
// An instruction is the record of an intended payment OUT of the business:
// payee, amount, method, due date, job. Creation is money authority — the
// policy classifier puts harness/payouts create at Tier 3, so an agent's
// create queues for the owner; only an owner decision (approval execution)
// or the owner's own session lands an instruction as approved_ready. Any
// other path lands a draft, never ready.
// v1 connects NO payment rail, deliberately: rail_state is 'not_connected'
// and executeInstruction refuses with that code. An approved instruction
// waits at approved_ready until a real rail is wired under a separate owner
// order — no code path in this module moves money.
// The duplicate-bill blocker: creating an instruction whose payee (trimmed,
// case-insensitive) and amount match an OPEN instruction in the same
// workspace+project is refused, naming the existing instruction.

import { q, one } from '../db.js';
import { config } from '../config.js';

export const moneyOutEnabled = () => !!config.harness?.moneyOut;

const err = (code, message) => Object.assign(new Error(message), { code });
const OPEN_STATUSES = ['draft', 'approved_ready'];
const METHODS = ['ach', 'check', 'card', 'wire', 'other'];
const MAX_AMOUNT_CENTS = 1000000000; // $10M sanity ceiling on a single instruction

const rowOut = (r) => (r ? {
  id: Number(r.id), workspace_id: Number(r.workspace_id), project_id: Number(r.project_id),
  payee: r.payee, amount_cents: Number(r.amount_cents), method: r.method,
  due_date: r.due_date == null ? null : (r.due_date instanceof Date ? r.due_date.toISOString().slice(0, 10) : String(r.due_date).slice(0, 10)), job_id: r.job_id == null ? null : Number(r.job_id),
  memo: r.memo || '', status: r.status, rail_state: r.rail_state,
  approval_id: r.approval_id == null ? null : Number(r.approval_id),
  created_by: r.created_by == null ? null : Number(r.created_by),
  created_at: r.created_at, updated_at: r.updated_at,
} : null);

export async function createInstruction(workspaceId, projectId, input = {}, { ownerAuthority = false, approvalId = null } = {}) {
  if (!moneyOutEnabled()) throw err('money_out_disabled', 'Money-out instructions ride HARNESS_MONEY_OUT, which is off.');
  const ws = Number(workspaceId); const pid = Number(projectId);
  const payee = String(input.payee || '').trim().slice(0, 200);
  if (!payee) throw err('payee_required', 'A payout instruction needs a payee.');
  const amount = Number(input.amount_cents || 0);
  if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_AMOUNT_CENTS) throw err('amount_invalid', 'amount_cents must be a positive integer no larger than the $10M instruction ceiling.');
  const method = METHODS.includes(String(input.method || 'ach')) ? String(input.method || 'ach') : 'ach';
  const due = input.due_date ? String(input.due_date).slice(0, 10) : null;
  if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) throw err('due_date_invalid', 'due_date must be YYYY-MM-DD.');
  let jobId = null;
  if (input.job_id) {
    const job = await one('SELECT id FROM field_jobs WHERE id = ? AND workspace_id = ? AND project_id = ?', [Number(input.job_id), ws, pid]);
    if (!job) throw err('not_found', 'Job not found in this project.');
    jobId = Number(job.id);
  }
  const dupe = await one(`SELECT id FROM harness_payout_instructions
    WHERE workspace_id = ? AND project_id = ? AND LOWER(TRIM(payee)) = ? AND amount_cents = ? AND status IN ('draft','approved_ready')
    ORDER BY id LIMIT 1`, [ws, pid, payee.toLowerCase(), amount]);
  if (dupe) throw err('duplicate_payout', `An open payout instruction (#${dupe.id}) already exists for ${payee} at the same amount — the duplicate-bill blocker stopped a second one. Cancel or execute the first instead.`);
  const status = ownerAuthority ? 'approved_ready' : 'draft';
  const r = await q(`INSERT INTO harness_payout_instructions
    (workspace_id, project_id, payee, amount_cents, method, due_date, job_id, memo, status, rail_state, approval_id, created_by)
    VALUES (?,?,?,?,?,?,?,?,?,'not_connected',?,?)`,
    [ws, pid, payee, amount, method, due, jobId, String(input.memo || '').slice(0, 500), status, approvalId, input.userId ?? null]);
  return rowOut(await one('SELECT * FROM harness_payout_instructions WHERE id = ? AND workspace_id = ?', [Number(r.insertId), ws]));
}

export async function getInstruction(workspaceId, id) {
  const row = await one('SELECT * FROM harness_payout_instructions WHERE id = ? AND workspace_id = ?', [Number(id), Number(workspaceId)]);
  return rowOut(row);
}

export async function listInstructions(workspaceId, projectId, { status = null, limit = 100 } = {}) {
  const args = [Number(workspaceId), Number(projectId)];
  let where = 'workspace_id = ? AND project_id = ?';
  if (status) { where += ' AND status = ?'; args.push(String(status)); }
  const rows = await q(`SELECT * FROM harness_payout_instructions WHERE ${where} ORDER BY id DESC LIMIT ?`,
    [...args, Math.min(200, Math.max(1, Number(limit) || 100))]);
  return rows.map(rowOut);
}

export async function cancelInstruction(workspaceId, projectId, id, { userId = null } = {}) {
  const row = await one('SELECT * FROM harness_payout_instructions WHERE id = ? AND workspace_id = ? AND project_id = ?',
    [Number(id), Number(workspaceId), Number(projectId)]);
  if (!row) throw err('not_found', 'Payout instruction not found.');
  if (!OPEN_STATUSES.includes(row.status)) throw err('not_open', `Instruction #${id} is ${row.status} and cannot be canceled.`);
  await q("UPDATE harness_payout_instructions SET status = 'canceled' WHERE id = ? AND workspace_id = ?", [Number(id), Number(workspaceId)]);
  return rowOut(await one('SELECT * FROM harness_payout_instructions WHERE id = ? AND workspace_id = ?', [Number(id), Number(workspaceId)]));
}

// NO RAIL IN V1: execution always refuses. This is the deliberate state, not
// a stub awaiting a quiet flip — wiring a rail is a separate owner-ordered
// build (Stripe Connect / bank), and until then approved money-out waits.
export async function executeInstruction(workspaceId, id) {
  const row = await one('SELECT * FROM harness_payout_instructions WHERE id = ? AND workspace_id = ?', [Number(id), Number(workspaceId)]);
  if (!row) throw err('not_found', 'Payout instruction not found.');
  if (row.status !== 'approved_ready') throw err('not_ready', `Instruction #${id} is ${row.status}; only an approved_ready instruction can execute.`);
  throw err('rail_not_connected', 'No payment rail is connected for money-out. The instruction stays approved_ready and no money moved; wiring a rail is a separate owner-ordered build.');
}

// The payables calendar / cash-out forecast (V74): open instructions grouped
// by due week with totals, plus the unscheduled bucket — what will go out,
// and when, if every approved instruction executes on its due date.
export async function moneyOutCalendar(workspaceId, projectId, { days = 56 } = {}) {
  const rows = await q(`SELECT * FROM harness_payout_instructions
    WHERE workspace_id = ? AND project_id = ? AND status IN ('draft','approved_ready') ORDER BY due_date, id`,
    [Number(workspaceId), Number(projectId)]);
  const byWeek = new Map();
  let unscheduled = { count: 0, total_cents: 0, ready_cents: 0 };
  let total = 0; let readyTotal = 0;
  for (const r of rows.map(rowOut)) {
    total += r.amount_cents;
    if (r.status === 'approved_ready') readyTotal += r.amount_cents;
    if (!r.due_date) {
      unscheduled.count += 1; unscheduled.total_cents += r.amount_cents;
      if (r.status === 'approved_ready') unscheduled.ready_cents += r.amount_cents;
      continue;
    }
    const d = new Date(`${String(r.due_date).slice(0, 10)}T00:00:00Z`);
    const monday = new Date(d); monday.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    const key = monday.toISOString().slice(0, 10);
    const wk = byWeek.get(key) || { week_of: key, count: 0, total_cents: 0, ready_cents: 0, ids: [] };
    wk.count += 1; wk.total_cents += r.amount_cents; wk.ids.push(r.id);
    if (r.status === 'approved_ready') wk.ready_cents += r.amount_cents;
    byWeek.set(key, wk);
  }
  return {
    horizon_days: Number(days) || 56,
    total_open_cents: total,
    approved_ready_cents: readyTotal,
    weeks: [...byWeek.values()].sort((a, b) => a.week_of.localeCompare(b.week_of)),
    unscheduled,
    rail_state: 'not_connected',
    note: 'Forecast only: no rail is connected, so nothing here executes until a rail is wired under a separate owner order.',
  };
}
