// Insurance claim on a job (JobNimbus parity batch 6, migration 109: JN-287, JN-290). One row per job in
// field_job_insurance: carrier, policy and claim numbers, date and type of loss, adjuster, and the claim money in
// integer cents (deductible, ACV, RCV, depreciation, recoverable depreciation, depreciation released, supplement).
// Saves are revision-checked (409 when the claim changed since the form loaded) and every change is a Job Log line.
// The A/R sheet import adds to the money columns through addFromImport (src/field/import.js).
import { q, one } from '../db.js';
import { tx, fail, str, idOf } from '../crm/store.js';
import { requireJobAccess } from './job-access.js'; // BUG-002
import { centsOf, dateOf, fmtDate, money, writeLog, lockJob, insertAr } from './store.js';
import { queueSync } from './sync-outbox.js'; // r11 BUG-018: a credit line syncs like any A/R line
import * as books from '../books/hooks.js'; // Books P2: the claim credit A/R row posts like any A/R row

export const CLAIM_STATUSES = ['filed', 'inspected', 'approved', 'denied', 'supplement', 'paid', 'closed'];
export const SUPPLEMENT_STATUSES = ['none', 'draft', 'submitted', 'approved', 'denied'];
export const LOSS_TYPES = ['hail', 'wind', 'water', 'fire', 'tree', 'other'];
// Form field (dollars) -> column (cents), in the order the tab shows them.
export const MONEY = [
  ['deductible', 'deductible_cents', 'Deductible'], ['acv', 'acv_cents', 'ACV'], ['rcv', 'rcv_cents', 'RCV'],
  ['depreciation', 'depreciation_cents', 'Depreciation'], ['recoverable_depreciation', 'recoverable_depreciation_cents', 'Recoverable depreciation'],
  ['depreciation_received', 'depreciation_received_cents', 'Depreciation released'], ['supplement', 'supplement_cents', 'Supplement'],
];
const TEXT = [['carrier', 120, 'Carrier'], ['policy_number', 60, 'Policy #'], ['claim_number', 60, 'Claim #'], ['adjuster_name', 120, 'Adjuster'], ['adjuster_phone', 40, 'Adjuster phone'], ['adjuster_email', 254, 'Adjuster email']];

// The figures the tab shows. Blank depreciation is RCV - ACV; blank recoverable depreciation is all of it.
// Nothing here goes below zero: a deductible larger than the RCV means the carrier owes nothing, not a negative.
export function insuranceMath(row) {
  const n = k => (row && row[k] != null && row[k] !== '' ? Number(row[k]) : null);
  const rcv = n('rcv_cents') ?? 0; const acv = n('acv_cents') ?? 0; const deductible = n('deductible_cents') ?? 0;
  const depreciation = n('depreciation_cents') ?? Math.max(0, rcv - acv);
  const recoverable = n('recoverable_depreciation_cents') ?? depreciation;
  const released = n('depreciation_received_cents') ?? 0;
  const supplement = n('supplement_cents') ?? 0;
  const approvedSupplement = row && row.supplement_status === 'approved' ? supplement : 0;
  return {
    rcv, acv, deductible, depreciation, recoverable, released, supplement,
    rcv_less_deductible: Math.max(0, rcv - deductible),
    acv_less_deductible: Math.max(0, acv - deductible),
    depreciation_outstanding: Math.max(0, recoverable - released),
    claim_total: Math.max(0, rcv + approvedSupplement - deductible),
  };
}

// The row as the form and CSV see it: an empty claim when the job has none yet (revision 0 = "not saved").
export function blankClaim(jobId) {
  return { job_id: jobId, carrier: '', policy_number: '', claim_number: '', date_of_loss: null, loss_type: '', adjuster_name: '', adjuster_phone: '', adjuster_email: '', adjuster_contact_id: null, ...Object.fromEntries(MONEY.map(([, c]) => [c, null])), supplement_status: 'none', claim_status: 'filed', notes: '', revision: 0 };
}

export async function readInsurance(scope, jobId) {
  const job = await one('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(scope, job.id); // BUG-002: assigned-only roles
  const row = await one('SELECT * FROM field_job_insurance WHERE job_id=? AND workspace_id=?', [job.id, scope.workspaceId]);
  const claim = row || blankClaim(job.id);
  return { claim, math: insuranceMath(claim) };
}

function fieldsOf(input, base) {
  const out = {};
  for (const [k, max, label] of TEXT) out[k] = input[k] === undefined ? (base[k] ?? '') : str(input[k], { max, label });
  if (out.adjuster_email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(out.adjuster_email)) fail(400, 'Enter a valid adjuster email');
  out.date_of_loss = input.date_of_loss === undefined ? fmtDate(base.date_of_loss) : dateOf(input.date_of_loss, 'Date of loss');
  const pick = (v, list, label, dflt) => (v === undefined ? dflt : v === '' && list.includes('') ? '' : list.includes(String(v)) ? String(v) : fail(400, `${label} must be one of: ${list.filter(Boolean).join(', ')}`));
  out.loss_type = pick(input.loss_type, ['', ...LOSS_TYPES], 'Loss type', base.loss_type ?? '');
  out.claim_status = pick(input.claim_status, CLAIM_STATUSES, 'Claim status', base.claim_status || 'filed');
  out.supplement_status = pick(input.supplement_status, SUPPLEMENT_STATUSES, 'Supplement status', base.supplement_status || 'none');
  for (const [f, c, label] of MONEY) out[c] = input[f] === undefined ? (base[c] == null ? null : Number(base[c])) : centsOf(input[f], label);
  out.notes = input.notes === undefined ? (base.notes ?? '') : str(input.notes, { max: 5000, label: 'Notes' });
  out.adjuster_contact_id = input.adjuster_contact_id === undefined ? (base.adjuster_contact_id ?? null) : input.adjuster_contact_id === '' ? null : idOf(input.adjuster_contact_id, 'Adjuster contact');
  return out;
}
const show = (c, v) => (v == null || v === '' ? '(blank)' : c.endsWith('_cents') ? money(v) : String(v));

// Create or update the job's claim. input.revision is the revision the form loaded (0 or blank for a new claim).
// #83: money.edit for money writes. moneyEdit (the caller's money.edit, checked by the tool) gates any change to a
// claim amount; text fields (carrier, claim number, statuses, adjuster) need only what the caller already checked.
export async function saveInsurance(scope, input, { moneyEdit = false } = {}) {
  return tx(async db => {
    const job = await lockJob(db, scope, input.job_id);
    const row = await db.get('SELECT * FROM field_job_insurance WHERE job_id=? AND workspace_id=? FOR UPDATE', [job.id, scope.workspaceId]);
    const expected = input.revision == null || input.revision === '' ? null : Number(input.revision);
    if (row && expected !== null && expected !== Number(row.revision)) fail(409, 'This claim changed. Refresh before saving.');
    if (!row && expected) fail(409, 'This claim changed. Refresh before saving.');
    const f = fieldsOf(input, row || blankClaim(job.id));
    if (f.adjuster_contact_id && !await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [f.adjuster_contact_id, scope.workspaceId, scope.projectId])) fail(404, 'Adjuster contact not found');
    const cols = Object.keys(f);
    const before = row || blankClaim(job.id);
    const changes = cols.filter(c => String(c === 'date_of_loss' ? fmtDate(before[c]) ?? '' : before[c] ?? '') !== String(f[c] ?? '')).map(c => `${c.replace(/_cents$/, '').replace(/_/g, ' ')}: ${show(c, c === 'date_of_loss' ? fmtDate(before[c]) : before[c])} → ${show(c, f[c])}`);
    if (row && !changes.length) return { job_id: job.id, revision: row.revision, unchanged: true };
    const moneyCols = new Set(MONEY.map(([, c]) => c));
    if (!moneyEdit && cols.some(c => moneyCols.has(c) && String(before[c] ?? '') !== String(f[c] ?? ''))) fail(403, 'Changing claim amounts needs the "money.edit" permission (Edit money lines). Your role does not have it; ask the workspace owner to change your role on Team.');
    if (row) await db.run(`UPDATE field_job_insurance SET ${cols.map(c => `${c}=?`).join(', ')}, revision=revision+1 WHERE id=?`, [...cols.map(c => f[c]), row.id]);
    else await db.run(`INSERT INTO field_job_insurance (workspace_id, project_id, job_id, ${cols.join(', ')}) VALUES (?,?,?,${cols.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, job.id, ...cols.map(c => f[c])]);
    await writeLog(db, scope, job.id, 'update_job', `Insurance: ${changes.join('; ')}`.slice(0, 2000), { source: 'app' });
    const fresh = await db.get('SELECT revision FROM field_job_insurance WHERE job_id=?', [job.id]);
    return { job_id: job.id, revision: fresh.revision };
  });
}

// A/R import (inside the importer's transaction, after the receivable row is written): adds the row's insurance
// money to the job's claim, creating the claim when the job has none. amounts = { acv_cents, deductible_cents,
// depreciation_received_cents, carrier, claim_number }; null money is skipped, text only fills a blank.
export async function addFromImport(db, scope, jobId, amounts) {
  const add = ['acv_cents', 'deductible_cents', 'depreciation_received_cents'].filter(c => amounts[c] != null);
  const text = ['carrier', 'claim_number'].filter(c => amounts[c]);
  if (!add.length && !text.length) return false;
  const row = await db.get('SELECT id FROM field_job_insurance WHERE job_id=? AND workspace_id=? FOR UPDATE', [jobId, scope.workspaceId]);
  if (!row) {
    await db.run(`INSERT INTO field_job_insurance (workspace_id, project_id, job_id, notes${[...add, ...text].map(c => `, ${c}`).join('')}) VALUES (?,?,?,?${[...add, ...text].map(() => ',?').join('')})`,
      [scope.workspaceId, scope.projectId, jobId, 'Started by the Accounts Receivable import.', ...add.map(c => amounts[c]), ...text.map(c => String(amounts[c]).slice(0, c === 'carrier' ? 120 : 60))]);
    return true;
  }
  const sets = [...add.map(c => `${c}=IFNULL(${c},0)+?`), ...text.map(c => `${c}=IF(${c}='', ?, ${c})`)];
  await db.run(`UPDATE field_job_insurance SET ${sets.join(', ')}, revision=revision+1 WHERE id=?`, [...add.map(c => amounts[c]), ...text.map(c => String(amounts[c]).slice(0, c === 'carrier' ? 120 : 60)), row.id]);
  return true;
}

// Job CSV export columns (board ?format=csv&table=0): Job ID, status, location and the claim, no customer data.
export const JOB_CSV_COLUMNS = [
  { key: 'job_code', label: 'Job ID' }, { key: 'status', label: 'Status' }, { key: 'type', label: 'Type' }, { key: 'location', label: 'Location' },
  { key: 'price', label: 'Repair Price' }, { key: 'carrier', label: 'Carrier' }, { key: 'policy_number', label: 'Policy #' }, { key: 'claim_number', label: 'Claim #' },
  { key: 'date_of_loss', label: 'Date of loss' }, { key: 'loss_type', label: 'Loss type' }, { key: 'claim_status', label: 'Claim status' },
  ...MONEY.map(([f, , label]) => ({ key: f, label })), { key: 'supplement_status', label: 'Supplement status' },
  { key: 'rcv_less_deductible', label: 'RCV less deductible' }, { key: 'depreciation_outstanding', label: 'Depreciation outstanding' },
];
const dollars = c => (c == null ? '' : (Number(c) / 100).toFixed(2));
export function jobCsvRows(jobs, claimsByJob, locationsById = new Map()) {
  return jobs.map(j => {
    const c = claimsByJob.get(Number(j.id));
    const m = c ? insuranceMath(c) : null;
    return {
      job_code: j.job_code, status: j.status, type: j.type, location: j.location_id ? (locationsById.get(Number(j.location_id)) || '') : '', price: dollars(j.price_cents),
      carrier: c?.carrier || '', policy_number: c?.policy_number || '', claim_number: c?.claim_number || '', date_of_loss: c ? fmtDate(c.date_of_loss) || '' : '',
      loss_type: c?.loss_type || '', claim_status: c ? c.claim_status : '', ...Object.fromEntries(MONEY.map(([f, col]) => [f, c ? dollars(c[col]) : ''])),
      supplement_status: c ? c.supplement_status : '', rcv_less_deductible: m ? dollars(m.rcv_less_deductible) : '', depreciation_outstanding: m ? dollars(m.depreciation_outstanding) : '',
    };
  });
}
export async function claimsByJob(scope) {
  const rows = await q('SELECT * FROM field_job_insurance WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return new Map(rows.map(r => [Number(r.job_id), r]));
}

// ---- r11 BUG-018 (2026-10-05): claim money into A/R ----
// "Record as payment" turns the claim's ACV payment or the collected deductible into an A/R line on the job: invoiced
// $0, paid = the amount, so the job's A/R paid total (Job Profit "received") goes up by exactly that amount and nothing
// is billed twice. A credit is a negative A/R line (invoiced -amount, paid $0) with its reason in the invoice # and the
// Job Log. Every one of these writes carries an idempotency key (a hidden field minted when the form is drawn, or the
// caller's own key over the API): the same key twice answers with the first line, so a double-click never double-posts.
export const CLAIM_PAYMENTS = {
  acv: { col: 'acv_cents', label: 'ACV payment', invoice: 'Insurance ACV payment' },
  deductible: { col: 'deductible_cents', label: 'Deductible collected', invoice: 'Deductible collected' },
};
const IDEM = /^[A-Za-z0-9_-]{8,64}$/;
export function idemKeyOf(v) {
  const k = String(v ?? '').trim();
  if (!IDEM.test(k)) fail(400, 'This form is missing its one-time key. Reload the page and try again.');
  return k;
}
// Claims the key inside the caller's transaction. null = first use (go ahead); else the earlier result (replay).
async function claimKey(db, scope, key, action, jobId) {
  const r = await db.run('INSERT IGNORE INTO field_idempotency (workspace_id, idem_key, action, job_id) VALUES (?,?,?,?)', [scope.workspaceId, key, action, jobId]);
  if (r.affectedRows) return null;
  const prior = await db.get('SELECT * FROM field_idempotency WHERE workspace_id=? AND idem_key=?', [scope.workspaceId, key]);
  if (prior && (prior.action !== action || Number(prior.job_id) !== Number(jobId))) fail(409, 'This one-time key was already used for something else. Reload the page and try again.');
  return { job_id: Number(jobId), ar_id: prior?.result_id == null ? null : Number(prior.result_id), replayed: true };
}
const dollarsOf = c => (Number(c) / 100).toFixed(2);

export async function recordClaimPayment(scope, input) {
  const kind = CLAIM_PAYMENTS[String(input.kind || '')] ? String(input.kind) : fail(400, `Kind must be one of: ${Object.keys(CLAIM_PAYMENTS).join(', ')}`);
  const key = idemKeyOf(input.idem_key);
  const spec = CLAIM_PAYMENTS[kind];
  return tx(async db => {
    const job = await lockJob(db, scope, input.job_id);
    const replay = await claimKey(db, scope, key, `claim_${kind}`, job.id);
    if (replay) return replay;
    const claim = await db.get('SELECT * FROM field_job_insurance WHERE job_id=? AND workspace_id=? FOR UPDATE', [job.id, scope.workspaceId]);
    const typed = input.amount === undefined || input.amount === '' ? null : centsOf(input.amount, spec.label);
    const amount = typed ?? (claim && claim[spec.col] != null ? Number(claim[spec.col]) : null);
    if (!amount || amount <= 0) fail(400, `Enter the ${spec.label} amount first (on the claim or in the form).`);
    const ar = await insertAr(db, scope, job, { invoice_no: spec.invoice, amount: '0', paid: dollarsOf(amount), said: `Insurance: ${spec.label} ${money(amount)} recorded as a payment received (A/R)` });
    await db.run('UPDATE field_idempotency SET result_id=? WHERE workspace_id=? AND idem_key=?', [ar.id, scope.workspaceId, key]);
    return { job_id: job.id, ar_id: ar.id, kind, paid_cents: amount, replayed: false };
  });
}
export async function creditClaim(scope, input) {
  const key = idemKeyOf(input.idem_key);
  const amount = centsOf(input.amount, 'Credit amount');
  if (!amount || amount <= 0) fail(400, 'Credit amount is required');
  const reason = str(input.reason, { max: 200, min: 3, label: 'Reason' });
  return tx(async db => {
    const job = await lockJob(db, scope, input.job_id);
    const replay = await claimKey(db, scope, key, 'claim_credit', job.id);
    if (replay) return replay;
    const r = await db.run('INSERT INTO field_ar (workspace_id, project_id, job_id, invoice_no, invoice_date, due_date, amount_cents, paid_cents) VALUES (?,?,?,?,CURDATE(),NULL,?,0)',
      [scope.workspaceId, scope.projectId, job.id, `Credit: ${reason}`.slice(0, 60), -amount]);
    await books.arPosted(db, scope, r.insertId);
    await writeLog(db, scope, job.id, 'update_job', `A/R: credit -${money(amount)} (${reason})`, { source: 'app' });
    await queueSync(db, scope, 'ar', r.insertId, { source: 'app' });
    await db.run('UPDATE field_idempotency SET result_id=? WHERE workspace_id=? AND idem_key=?', [r.insertId, scope.workspaceId, key]);
    return { job_id: job.id, ar_id: r.insertId, credit_cents: amount, replayed: false };
  });
}
// The claim's A/R lines (what "Record as payment" and credits wrote), for the tab.
export async function claimArLines(scope, jobId) {
  return q("SELECT id, invoice_no, invoice_date, amount_cents, paid_cents, created_at FROM field_ar WHERE job_id=? AND workspace_id=? AND (invoice_no IN ('Insurance ACV payment','Deductible collected') OR invoice_no LIKE 'Credit: %') ORDER BY id", [jobId, scope.workspaceId]);
}
