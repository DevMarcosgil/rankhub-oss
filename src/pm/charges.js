// src/pm/charges.js — realty field RF5: the lease charge schedule (spec docs/superpowers/specs/2026-10-07-realty-field-
// property-management-design.md, Data model "214_pm_charges" shipped as migration 232, Decisions 5 and 11, Flow 5).
// The vocabulary, then the store.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import { writeLog, dateOf, fmtDate, businessDay, retryTx } from '../field/store.js';
import * as pay from '../crm/payments.js';
import { appsFor } from '../entitlements.js';
import { registerJob, enqueue } from '../jobs.js';
import { requirePropertyAccess, propertyFilterSql } from './access.js';
import { SINGLE_UNIT } from './properties.js';
import {generateFees} from './fee-plans.js';
import {feeUnheld,requireFreeFee} from './fee-plans-waivers.js';
import { LIVE_LEASE, LEASE_LABELS, periodOf, rentInForce, rentPeriods, bigCents, tenantsOf, runEndDates, runRenewals, pmGate } from './leases.js';
export const CHARGE_KINDS = ['rent', 'fee', 'utility', 'late', 'chargeback', 'deposit'];
export const KIND_LABELS = { rent: 'Rent', fee: 'Fee', utility: 'Utility', late: 'Late fee', chargeback: 'Charge-back', deposit: 'Deposit' };
// Typed by staff. Rent and late fees come from the generator; a charge-back from its work order (one per work order).
// Rent is typed by hand only to replace a month whose rent was voided (addCharge).
export const HAND_KINDS = ['fee', 'utility', 'deposit'];
export const CHARGE_STATUSES = ['draft', 'posted', 'void'];
export const STATUS_LABELS = { draft: 'Draft', posted: 'Posted', void: 'Void' };

// Non-negative BigInt cents as the CRM's dollar text ('1250.00'), with no float in between.
export function dollarsText(cents) {
  const v = BigInt(String(cents));
  return `${v / 100n}.${String(v % 100n).padStart(2, '0')}`;
}

// ---------- the store ----------
// Decision 5: the schedule is ours, the invoice and the payment are the CRM's. A posted charge is an ordinary CRM invoice
// to the lease's first tenant (createDocument + addLine + finalize, src/crm/payments.js), its id kept in document_id;
// Books posts it through its own finalize/recordPayment hooks, so nothing here touches the ledger. Posting is claimed on
// posting_at (one poster at a time; a claim older than CLAIM_MINUTES is abandoned), and the invoice id is written onto
// the charge the moment the draft invoice exists, so a crash resumes that invoice instead of making a second. The daily
// run makes rent drafts with INSERT IGNORE on (lease_id, kind, period, seq) and posts them; late fees are drafted only
// (Decision 11) and wait for a staff post; a charge-back is drafted from its done work order with no amount (staff type
// it). Money is BigInt cents; no amount is written into the Job Log. Nothing is sent.
export const CHARGE_JOB = 'pm_charges_daily';
const CLAIM_MINUTES = 10;
const LOG = 'lease';
const reader = { all: q, get: one };
const big = (v) => BigInt(String(v ?? 0).split('.')[0]);
const titleOf = (c) => `${KIND_LABELS[c.kind] || c.kind} ${c.period} - ${c.property_name}${c.unit_label && c.unit_label !== SINGLE_UNIT ? ` unit ${c.unit_label}` : ''}`.slice(0, 160);

// ---------- the generator ----------
export async function generateRent(scope, leaseId, { today = businessDay().date } = {}) {
  const l = await one('SELECT * FROM pm_leases WHERE id=? AND workspace_id=? AND project_id=?', [Number(leaseId), scope.workspaceId, scope.projectId]);
  if (!l || !LIVE_LEASE.includes(l.status)) return [];
  const steps = await q('SELECT effective_on, rent_cents FROM pm_rent_steps WHERE lease_id=?', [l.id]);
  const made = [];
  for (const p of rentPeriods(l, today)) {
    const r = await q("INSERT IGNORE INTO pm_charges (workspace_id, project_id, lease_id, kind, period, seq, due_on, amount_cents, status, memo) VALUES (?,?,?,'rent',?,0,?,?,'draft',?)",
      [l.workspace_id, l.project_id, l.id, p.period, p.due_on, rentInForce(l, steps, p.due_on).toString(), `Rent ${p.period}`]);
    if (r.affectedRows) made.push(Number(r.insertId));
  }
  return made;
}

// ---------- one charge ----------
async function chargeRow(scope, id) {
  const c = await one(`SELECT c.*, l.unit_id, l.property_id, u.label AS unit_label, p.name AS property_name,
      EXISTS(SELECT 1 FROM pm_fee_waivers w WHERE w.workspace_id=c.workspace_id AND w.project_id=c.project_id
        AND w.charge_id=c.id AND w.state='pending') waiver_pending,
      (SELECT f.tenant_id FROM pm_fee_dates f WHERE f.workspace_id=c.workspace_id AND f.project_id=c.project_id
        AND f.lease_id=c.lease_id AND f.charge_id=c.id LIMIT 1) scheduled_tenant
    FROM pm_charges c JOIN pm_leases l ON l.id=c.lease_id AND l.workspace_id=c.workspace_id AND l.project_id=c.project_id
    JOIN pm_units u ON u.id=l.unit_id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id
    JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id
    WHERE c.id=? AND c.workspace_id=? AND c.project_id=?`, [idOf(id, 'Charge'), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Charge not found');
  await requirePropertyAccess(scope, c.property_id, 'Charge not found');
  if (c.waiver_pending) fail(409,'Resolve the pending waiver in Recurring fees first.');
  return c;
}
export async function postCharge(scope, input) {
  const c = await chargeRow(scope, input.charge_id);
  if (c.status === 'posted') return { id: Number(c.id), status: 'posted', document_id: Number(c.document_id), replay: true };
  if (c.status !== 'draft') fail(409, 'This charge is void.');
  if (big(c.amount_cents) <= 0n) fail(409, 'Type the amount of this charge before posting it.');
  if (!(await appsFor(scope.workspaceId)).has('crm')) fail(409, 'Posting a charge makes a CRM invoice. Switch on the CRM app first.');
  const tenant = (await tenantsOf(reader, c.lease_id))[0];
  if (!tenant) fail(409, 'Add a tenant to the lease first: the invoice is made out to the first tenant.');
  if (c.scheduled_tenant && Number(c.scheduled_tenant)!==Number(tenant.contact_id))
    fail(409,'The primary resident changed. Review this scheduled draft before creating a replacement.');
  if (input.revision!==undefined && input.revision!=='' && Number(input.revision)!==Number(c.revision))
    fail(409,'This charge changed. Review the current draft before posting.');
  const today = dateOf(input.today, 'Date') || businessDay().date;
  const claim = await q(`UPDATE pm_charges SET posting_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=?
    AND revision=? AND status='draft' AND ${feeUnheld}
    AND (posting_at IS NULL OR posting_at < NOW(3) - INTERVAL ${CLAIM_MINUTES} MINUTE)`,
    [c.id,scope.workspaceId,scope.projectId,c.revision]);
  if (!claim.affectedRows) {
    const now = await chargeRow(scope,c.id);
    if (now?.status === 'posted') return { id: Number(c.id), status: 'posted', document_id: Number(now.document_id), replay: true };
    if (now?.status === 'void') fail(409, 'This charge is void.');
    if (now.revision!==c.revision) fail(409,'This charge changed. Review the current draft before posting.');
    fail(409, 'This charge is being posted right now. Reload in a minute.');
  }
  try {
    let docId = Number(c.document_id) || 0;
    if (!docId) {
      const d = await pay.createDocument(scope, { kind: 'invoice', contact_id: tenant.contact_id, title: titleOf(c), issue_date: today, due_date: fmtDate(c.due_on), tax_rate: '0' });
      docId = Number(d.id);
      await q('UPDATE pm_charges SET document_id=? WHERE id=? AND document_id=0', [docId, c.id]);
    }
    const doc = await one('SELECT d.status, (SELECT COUNT(*) FROM crm_document_lines x WHERE x.document_id=d.id) AS n FROM crm_documents d WHERE d.id=? AND d.workspace_id=? AND d.project_id=?', [docId, scope.workspaceId, scope.projectId]);
    if (!doc) fail(409, 'The invoice of this charge was deleted. Void the charge and add it again.');
    if (doc.status === 'void') fail(409, 'The invoice of this charge is void. Void the charge and add it again.');
    if (doc.status === 'draft') {
      if (!Number(doc.n)) await pay.addLine(scope, { document_id: docId, description: (c.memo || titleOf(c)).slice(0, 500), quantity: '1', unit_price: dollarsText(c.amount_cents), taxable: '0' });
      await pay.finalize(scope, { document_id: docId });
    }
    return await tx(async (db) => {
      await db.run("UPDATE pm_charges SET status='posted', posted_at=NOW(3), posted_by=?, posting_at=NULL, revision=revision+1 WHERE id=? AND status='draft'", [scope.userId ?? null, c.id]);
      await writeLog(db, scope, null, LOG, `${KIND_LABELS[c.kind]} ${c.period} on lease #${c.lease_id} posted as a CRM invoice (not sent)`);
      await activity(db, scope, 'pm.charge.posted', c.id, `lease ${c.lease_id} ${c.kind} ${c.period}`);
      return { id: Number(c.id), status: 'posted', document_id: docId };
    });
  } catch (e) {
    await q("UPDATE pm_charges SET posting_at=NULL WHERE id=? AND status='draft'", [c.id]).catch(() => {});
    throw e;
  }
}
export async function addCharge(scope, input) {
  const kind = String(input.kind ?? '').trim().toLowerCase();
  if (!HAND_KINDS.includes(kind) && kind !== 'rent') fail(400, `A charge typed by hand is one of: ${HAND_KINDS.join(', ')} (or rent for a month whose rent was voided)`);
  const amount = bigCents(input.amount, 'Amount');
  if (amount == null) fail(400, 'Amount is required');
  if (amount <= 0n) fail(400, 'Amount must be more than zero');
  const due = dateOf(input.due_on, 'Due date');
  if (!due) fail(400, 'Due date is required');
  const memo = str(input.memo, { max: 300, label: 'Memo' });
  return retryTx(async (db) => {
    const l = await db.get('SELECT id, property_id, status FROM pm_leases WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.lease_id, 'Lease'), scope.workspaceId, scope.projectId]);
    if (!l) fail(404, 'Lease not found');
    await requirePropertyAccess(scope, l.property_id, 'Lease not found');
    const period = periodOf(due);
    if (kind === 'rent') {
      // Rent by hand only replaces a month whose rent was voided (the run's seq 0 row stays and blocks the generator).
      const r = await db.get("SELECT COUNT(*) AS n, COALESCE(SUM(status<>'void'), 0) AS live FROM pm_charges WHERE lease_id=? AND kind='rent' AND period=?", [l.id, period]);
      if (Number(r.live)) fail(409, `Rent for ${period} is already charged. Void it first to charge it again.`);
      if (!Number(r.n)) fail(409, `Rent for ${period} is made by the daily run. By hand, rent only replaces a month whose rent was voided.`);
    }
    const s = await db.get('SELECT COALESCE(MAX(seq), 0) AS n FROM pm_charges WHERE lease_id=? AND kind=? AND period=?', [l.id, kind, period]);
    const seq = Number(s.n) + 1;
    const r = await db.run("INSERT INTO pm_charges (workspace_id, project_id, lease_id, kind, period, seq, due_on, amount_cents, status, memo, created_by) VALUES (?,?,?,?,?,?,?,?,'draft',?,?)",
      [scope.workspaceId, scope.projectId, l.id, kind, period, seq, due, amount.toString(), memo || KIND_LABELS[kind], scope.userId ?? null]);
    await writeLog(db, scope, null, LOG, `${KIND_LABELS[kind]} charge added to lease #${l.id}, due ${due} (draft)`);
    return { id: Number(r.insertId), kind, period, seq, status: 'draft' };
  });
}
// A draft with no invoice yet: its amount (a charge-back's first), due day and memo change.
export async function updateCharge(scope, input) {
  const amount = input.amount !== undefined ? bigCents(input.amount, 'Amount') : undefined;
  if (amount !== undefined && (amount == null || amount <= 0n)) fail(400, 'Amount must be more than zero');
  const due = input.due_on !== undefined ? dateOf(input.due_on, 'Due date') : undefined;
  if (due === null) fail(400, 'Due date is required');
  const memo = input.memo !== undefined ? str(input.memo, { max: 300, label: 'Memo' }) : undefined;
  return retryTx(async (db) => {
    const c = await db.get('SELECT c.*, l.property_id FROM pm_charges c JOIN pm_leases l ON l.id=c.lease_id WHERE c.id=? AND c.workspace_id=? AND c.project_id=? FOR UPDATE', [idOf(input.charge_id, 'Charge'), scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Charge not found');
    await requirePropertyAccess(scope, c.property_id, 'Charge not found');
    await requireFreeFee(db,scope,c);
    if (input.revision !== undefined && input.revision !== '' && Number(input.revision) !== Number(c.revision)) fail(409, 'This charge changed. Reload the page.');
    if (c.status !== 'draft' || Number(c.document_id) || c.posting_at) fail(409, 'Only a draft that is not being posted can change. Void a posted charge instead.');
    await db.run('UPDATE pm_charges SET amount_cents=?, due_on=?, memo=?, revision=revision+1 WHERE id=?',
      [amount === undefined ? String(c.amount_cents) : amount.toString(), due === undefined ? fmtDate(c.due_on) : due, memo === undefined ? c.memo : memo, c.id]);
    await writeLog(db, scope, null, LOG, `${KIND_LABELS[c.kind]} ${c.period} on lease #${c.lease_id} changed (draft)`);
    return { id: Number(c.id), revision: Number(c.revision) + 1 };
  });
}
// Test-only seams (never set in production): afterVoidRead runs between Void's read and its write.
export const testHooks = { afterVoidRead: null };
// A draft goes void; a posted charge voids its CRM invoice first (refused while payments or credits sit on it). The write
// only lands on the row as it was read (same status and invoice, no fresh posting claim), so a Post that claims or
// finishes in between makes this Void a 409 instead of leaving an issued invoice behind a void charge.
export async function voidCharge(scope, input) {
  const c = await chargeRow(scope, input.charge_id);
  if (c.status === 'void') return { id: Number(c.id), status: 'void' };
  if (c.status === 'draft' && c.posting_at && Date.now() - new Date(c.posting_at).getTime() < CLAIM_MINUTES * 60000) fail(409, 'This charge is being posted right now. Reload in a minute.');
  if (testHooks.afterVoidRead) await testHooks.afterVoidRead(c);
  if (Number(c.document_id)) await pay.voidDocument(scope, { document_id: c.document_id });
  return tx(async (db) => {
    const r = await db.run(`UPDATE pm_charges SET status='void', posting_at=NULL, revision=revision+1 WHERE id=? AND status=? AND document_id=?
      AND workspace_id=? AND project_id=? AND revision=? AND ${feeUnheld}
      AND (posting_at IS NULL OR posting_at < NOW(3) - INTERVAL ${CLAIM_MINUTES} MINUTE)`,
      [c.id,c.status,Number(c.document_id)||0,scope.workspaceId,scope.projectId,c.revision]);
    if (!r.affectedRows) {
      const now = await db.get('SELECT status FROM pm_charges WHERE id=?', [c.id]);
      if (now?.status === 'void') return { id: Number(c.id), status: 'void' };
      fail(409, 'This charge changed while it was being voided (it may have just been posted). Reload the page and void it again.');
    }
    await writeLog(db, scope, null, LOG, `${KIND_LABELS[c.kind]} ${c.period} on lease #${c.lease_id} voided${Number(c.document_id) ? ' with its invoice' : ''}`);
    await activity(db, scope, 'pm.charge.voided', c.id, `lease ${c.lease_id} ${c.kind} ${c.period}`);
    return { id: Number(c.id), status: 'void' };
  });
}
// Recorded by staff on the charge's CRM invoice (idempotent on request_key there); no card, no ACH (Decision 5).
export async function recordChargePayment(scope, input) {
  const c = await chargeRow(scope, input.charge_id);
  if (c.status !== 'posted') fail(409, 'Post the charge first: a payment is recorded on its invoice.');
  return pay.recordPayment(scope, { document_id: c.document_id, amount: input.amount, method: input.method, received_on: input.received_on, reference: input.reference, request_key: input.request_key });
}

// ---------- late fees (Decision 11) and charge-backs (Flow 1 step 7) ----------
// A posted rent charge whose invoice is still issued or partly paid grace_days after its due day, on a lease with both a
// late fee and a grace typed, gets one draft late charge for its period. Never posted here.
export async function draftLateFees(scope, { today = businessDay().date } = {}) {
  const rows = await q(`SELECT c.lease_id, c.period, c.due_on, l.late_fee_cents, l.grace_days FROM pm_charges c JOIN pm_leases l ON l.id=c.lease_id JOIN crm_documents d ON d.id=c.document_id
    WHERE c.workspace_id=? AND c.project_id=? AND c.kind='rent' AND c.status='posted' AND d.status IN ('issued','partial')
      AND l.status<>'draft' AND l.late_fee_cents IS NOT NULL AND l.grace_days IS NOT NULL AND DATE_ADD(c.due_on, INTERVAL l.grace_days DAY) < ? ORDER BY c.id LIMIT 2000`,
  [scope.workspaceId, scope.projectId, today]);
  let made = 0;
  for (const r of rows) {
    const x = await q("INSERT IGNORE INTO pm_charges (workspace_id, project_id, lease_id, kind, period, seq, due_on, amount_cents, status, memo) VALUES (?,?,?,'late',?,0,?,?,'draft',?)",
      [scope.workspaceId, scope.projectId, r.lease_id, r.period, today, String(r.late_fee_cents), `Late fee: rent ${r.period} still open ${r.grace_days} days after ${fmtDate(r.due_on)}`]);
    if (x.affectedRows) made++;
  }
  return made;
}
// Called by src/pm/requests.js afterWorkOrder inside setWorkOrderStatus's transaction when a work order is done, on the
// reporting tenant's lease (the request's lease_id) or else the unit's live lease. One
// draft per work order (looked up by source_work_order_id, so a work order finished again in a later month charges
// once); seq = the work order id; the amount starts at 0 and staff type it (RankHub invents no figure).
export async function chargebackFromWorkOrder(db, scope, wo) {
  if (Number(wo.chargeback) !== 1 || wo.unit_id == null) return null;
  if (await db.get("SELECT id FROM pm_charges WHERE project_id=? AND kind='chargeback' AND source_work_order_id=? LIMIT 1", [scope.projectId, wo.id])) return null;
  // The lease the request was filed on (the tenant portal sets it) when it is not a draft, even if it has ended since;
  // else the unit's live lease.
  const filed = await db.get(`SELECT l.id FROM pm_requests r JOIN pm_leases l ON l.id=r.lease_id AND l.workspace_id=r.workspace_id AND l.project_id=r.project_id
    WHERE r.work_order_id=? AND r.workspace_id=? AND r.project_id=? AND r.lease_id<>0 AND l.status<>'draft' ORDER BY r.id LIMIT 1`, [wo.id, scope.workspaceId, scope.projectId]);
  const l = filed || await db.get('SELECT id FROM pm_leases WHERE workspace_id=? AND project_id=? AND unit_id=? AND status IN (?) ORDER BY id DESC LIMIT 1', [scope.workspaceId, scope.projectId, wo.unit_id, LIVE_LEASE]);
  if (!l) {
    await writeLog(db, scope, wo.job_id, 'maintenance', `Work order #${wo.id} is done with charge-back on, but its unit has no live lease: nothing is charged`);
    return null;
  }
  const today = businessDay().date;
  const r = await db.run("INSERT IGNORE INTO pm_charges (workspace_id, project_id, lease_id, kind, period, seq, due_on, amount_cents, status, source_work_order_id, memo) VALUES (?,?,?,'chargeback',?,?,?,0,'draft',?,?)",
    [scope.workspaceId, scope.projectId, l.id, periodOf(today), Number(wo.id), today, Number(wo.id), `Charge-back: work order #${wo.id} "${String(wo.title || '').slice(0, 200)}"`.slice(0, 300)]);
  if (!r.affectedRows) return null;
  await writeLog(db, scope, wo.job_id, 'maintenance', `Work order #${wo.id}: charge-back drafted on lease #${l.id}; type its amount and post it on the lease page`);
  return { id: Number(r.insertId), lease_id: Number(l.id) };
}

// ---------- lists ----------
export async function listCharges(scope, leaseId) {
  const rows = await q(`SELECT c.*, d.number AS doc_number, d.status AS doc_status, d.total_cents AS doc_total, d.paid_cents AS doc_paid, d.credited_cents AS doc_credited
    FROM pm_charges c LEFT JOIN crm_documents d ON d.id=c.document_id AND c.document_id<>0 WHERE c.lease_id=? AND c.workspace_id=? AND c.project_id=?
    ORDER BY c.due_on DESC, c.id DESC LIMIT 500`, [Number(leaseId), scope.workspaceId, scope.projectId]);
  return rows.map((c) => {
    const open = c.doc_status === 'issued' || c.doc_status === 'partial';
    return {
      id: Number(c.id), kind: c.kind, kind_label: KIND_LABELS[c.kind] || c.kind, period: c.period, seq: Number(c.seq), due_on: fmtDate(c.due_on), amount_cents: Number(c.amount_cents),
      status: c.status, status_label: STATUS_LABELS[c.status] || c.status, memo: c.memo || '', document_id: Number(c.document_id) || null, doc_number: c.doc_number || null,
      doc_status: c.doc_status || null, public_path: null, // hashed customer links are shown once (migration 253); open the invoice on Payments to make one
      balance_cents: open ? Number(big(c.doc_total) - big(c.doc_paid) - big(c.doc_credited)) : 0, posting: c.status === 'draft' && !!c.posting_at,
      source_work_order_id: Number(c.source_work_order_id) || null, revision: Number(c.revision),
    };
  });
}

// ---------- the daily run ----------
// Scheduled renewals whose start day has come go live first (src/pm/leases.js runRenewals). Every live lease (or one project's): make the rent drafts due by today and post every waiting rent draft; draft late
// fees per project; give notice on leases past their end date (src/pm/leases.js runEndDates). A refused post (CRM app
// off, no tenant) is listed and retried on the next run. scope.userId is null: the output is the system's. A workspace
// without the pm app (canceled) is skipped whole: no renewal, rent, late fee or notice (pmGate, src/pm/leases.js).
export async function runCharges({ today = businessDay().date, projectId = null } = {}) {
  const pmOn = pmGate();
  const renewals = await runRenewals({ today, projectId, pmOn });
  const leases = await q(`SELECT id, workspace_id, project_id FROM pm_leases WHERE status IN ('active','notice')${projectId ? ' AND project_id=?' : ''} ORDER BY id LIMIT 5000`, projectId ? [projectId] : []);
  const out = { leases: leases.length, rent: 0, posted: 0, late: 0, noticed: 0, renewed: renewals.renewed, errors: [...renewals.errors] };
  const projects = new Map();
  for (const l of leases) {
    if (!(await pmOn(l.workspace_id))) { out.leases--; continue; }
    const sys = { workspaceId: l.workspace_id, projectId: l.project_id, userId: null };
    projects.set(`${l.workspace_id}:${l.project_id}`, sys);
    out.rent += (await generateRent(sys, l.id, { today })).length;
    const waiting = await q("SELECT id FROM pm_charges WHERE lease_id=? AND kind='rent' AND status='draft' ORDER BY period, id", [l.id]);
    for (const w of waiting) {
      try { await postCharge(sys, { charge_id: w.id, today }); out.posted++; } catch (e) { if (!e.crm) throw e; out.errors.push(`charge ${w.id}: ${e.message}`); }
    }
  }
  for (const sys of projects.values()) {
    out.late += await draftLateFees(sys, { today });
    // Only schedules explicitly confirmed by staff can create these drafts.
    try {
      const fees=await generateFees(sys,{today});
      if(fees) out.fees=(out.fees||0)+fees;
    } catch(e) {
      if(!e.crm) throw e;
      out.errors.push('Fee schedules for business '+sys.projectId+': '+e.message);
    }
  }
  const ends = await runEndDates({ today, projectId, pmOn });
  out.noticed = ends.noticed; out.errors.push(...ends.errors);
  return out;
}
// Called from the worker's scheduler (src/worker.js scheduleJobs, under the scheduler lock): one run per Eastern day.
export async function enqueueChargeRun({ now = new Date() } = {}) {
  const key = `pmc:${businessDay(now).date}`;
  const dedupe = crypto.createHash('sha256').update(JSON.stringify([CHARGE_JOB, null, key])).digest('hex');
  if (await one('SELECT id FROM jobs WHERE dedupe_key=? LIMIT 1', [dedupe])) return null;
  return enqueue(CHARGE_JOB, { key }, { dedupe: true });
}
registerJob(CHARGE_JOB, async () => ({ done: true, result: await runCharges() }));

// ---------- the rent roll (route 5) ----------
// Live leases with their tenants, the rent in force today, the deposit, the end date and the balance: the open total of
// the lease's posted CRM invoices (issued or partly paid: total - paid - credited). It reads crm_documents only, so it is
// the same with Books off or on. The page needs leases.view and money.view (src/tools/field-pm-leases.js).
export async function rentRoll(scope, { today = businessDay().date } = {}) {
  const vis = await propertyFilterSql(scope, 'l.property_id');
  const open = `FROM pm_charges ch JOIN crm_documents d ON d.id=ch.document_id WHERE ch.lease_id=l.id AND ch.status='posted' AND d.kind='invoice' AND d.status IN ('issued','partial')`;
  const rows = await q(`SELECT l.*, u.label AS unit_label, p.name AS property_name,
      (SELECT GROUP_CONCAT(c.name ORDER BY x.id SEPARATOR ', ') FROM pm_lease_parties x JOIN crm_contacts c ON c.id=x.contact_id WHERE x.lease_id=l.id AND x.role='tenant') AS tenant_names,
      (SELECT COALESCE(SUM(d.total_cents - d.paid_cents - d.credited_cents), 0) ${open}) AS balance,
      (SELECT COUNT(*) ${open}) AS open_invoices
    FROM pm_leases l JOIN pm_units u ON u.id=l.unit_id JOIN pm_properties p ON p.id=l.property_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.status IN (?)${vis.sql} ORDER BY p.name, u.label, l.id LIMIT 1000`, [scope.workspaceId, scope.projectId, LIVE_LEASE, ...vis.args]);
  const steps = rows.length ? await q('SELECT lease_id, effective_on, rent_cents FROM pm_rent_steps WHERE lease_id IN (?)', [rows.map((r) => r.id)]) : [];
  let total = 0n;
  const out = rows.map((r) => {
    const balance = big(r.balance);
    total += balance;
    return {
      lease_id: Number(r.id), unit_id: Number(r.unit_id), unit_label: r.unit_label, property_id: Number(r.property_id), property_name: r.property_name, tenants: r.tenant_names || '',
      rent_cents: Number(rentInForce(r, steps.filter((s) => Number(s.lease_id) === Number(r.id)), today)), deposit_cents: Number(r.deposit_cents),
      start_on: fmtDate(r.start_on), end_on: fmtDate(r.end_on), status: r.status, status_label: LEASE_LABELS[r.status] || r.status,
      balance_cents: Number(balance), open_invoices: Number(r.open_invoices || 0),
    };
  });
  return { rows: out, total_balance_cents: Number(total) };
}
