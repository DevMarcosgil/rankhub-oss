// G-25 Payments Agent (2026-12-27, flag PAYMENTS_AGENT, default off).
//
// An agent on the Books surfaces that PROPOSES payment work into an owner approval queue
// (books_payments_agent_proposals, migration 953) — and does nothing else:
//
//   1. invoice_draft — installed-but-unbilled work: unbilled Books charges
//      (books_billable_charges) and unbilled job costs on Completed/Paid field jobs,
//      grouped per customer into one draft-invoice proposal with its lines.
//   2. chase_draft — overdue open A/R (the shared open-items list the dunning queue
//      already reads), one chase proposal per open item at/over the age floor, with the
//      exact draft wording attached. The wording is a DRAFT: nothing is sent.
//   3. bill_po_match — an open supplier bill (field A/P or a company expense) that
//      likely belongs to an open purchase order, scored deterministically.
//
// HARD RULE (house Tier C): this module has NO send path. It never sends an invoice,
// never sends a chase message, never records a payment and never posts to the ledger.
// Owner approval only materializes DRAFT-side records through existing flows:
//   - invoice_draft approval creates a CRM invoice document left in 'draft' status
//     (pay.createDocument + pay.addLine; finalize/issue is the owner's own later tap)
//     and marks the source charges/costs billed onto that draft;
//   - chase_draft approval inserts the existing books_dunning row in 'draft' status
//     (the same row buildDunningQueue makes; sending stays a human act outside here);
//   - bill_po_match approval records the accepted suggestion on the proposal only —
//     converting a PO to a bill stays the owner's existing Books action.
// Dismissal changes only the proposal row.
//
// Event spine (G-09): appends go through a LAZY best-effort seam — the spine module is
// dynamically imported and used only when it exists AND HARNESS_SPINE is on; any failure
// (module not merged yet, flag off, table absent) is a silent no-op, exactly the G-09
// appendEventQuiet contract. This lane's base does not contain the spine, so the seam
// is inert here and activates when the G-09 train lands, with no code change.
import { q, one } from '../db.js';
import { fail, str, idOf, activity } from '../crm/store.js';
import { config } from '../config.js';
import * as ledger from './ledger.js';
import { openTotals } from './qbo.js';

const W = (s) => [s.workspaceId, s.projectId];
const n = (v) => Number(v == null || v === '' ? 0 : v);
export const CHASE_MIN_AGE_DAYS = 7;
export const MATCH_THRESHOLD = 60;
export const PROPOSAL_KINDS = ['invoice_draft', 'chase_draft', 'bill_po_match'];

export const paymentsAgentOn = () => !!config.books?.paymentsAgent;
function requireOn() { if (!paymentsAgentOn()) fail(404, 'Payments Agent is not enabled on this install'); }

// ---------- pure ----------
export const normalizeParty = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const money = (cents) => `$${(n(cents) / 100).toFixed(2)}`;

// Deterministic bill<->PO score. Exact amount is the strongest signal; a shared supplier
// confirms it; a near amount (within 2%) with the same supplier is suggestive, never proof.
export function scoreBillPoMatch(bill, po) {
  const reasons = [];
  let score = 0;
  const sameParty = !!normalizeParty(bill?.party) && normalizeParty(bill?.party) === normalizeParty(po?.supplier);
  const billAmt = Math.abs(n(bill?.balance_cents ?? bill?.amount_cents));
  const poAmt = Math.abs(n(po?.total_cents));
  const exactAmount = billAmt > 0 && billAmt === poAmt;
  const nearAmount = billAmt > 0 && poAmt > 0 && Math.abs(billAmt - poAmt) <= Math.max(100, Math.round(billAmt * 0.02));
  if (exactAmount) { score += 60; reasons.push('amount matches the PO total exactly'); }
  else if (nearAmount && sameParty) { score += 40; reasons.push('amount is within 2% of the PO total'); }
  if (sameParty) { score += 30; reasons.push('supplier name matches the PO supplier'); }
  if (bill?.job_id && po?.job_id && Number(bill.job_id) === Number(po.job_id)) { score += 10; reasons.push('same job'); }
  return { score, reasons, exactAmount, sameParty };
}

// The exact draft wording a chase proposal carries. A draft only — the owner reviews,
// edits and sends through their normal channel, then marks the dunning row sent there.
export function chaseDraftText({ party, balance_cents, age_days, number } = {}) {
  const who = String(party || 'there').trim() || 'there';
  const inv = number ? ` ${number}` : '';
  return `Hi ${who} — a friendly reminder that invoice${inv} for ${money(balance_cents)} is ${Number(age_days) || 0} days past due. If it has already been paid, please disregard this note. Otherwise, could you let us know when payment is on its way? Thank you.`;
}

export const dedupeKeyFor = {
  charges: (contactId, jobId) => `invoice:charges:${contactId || 0}:${jobId || 0}`,
  jobCosts: (jobId) => `invoice:jobcosts:${jobId}`,
  chase: (kind, id) => `chase:${kind}:${id}`,
  match: (kind, id, poId) => `match:${kind}:${id}:po:${poId}`,
};

// ---------- spine seam (G-09, lazy / best-effort) ----------
export async function spineAppendQuiet(input) {
  try {
    if (!config.harness?.spine) return null;
    const spine = await import('../harness/event-spine.js');
    if (typeof spine.appendEventQuiet !== 'function') return null;
    return await spine.appendEventQuiet(input);
  } catch { return null; /* spine not merged / flag off / table absent: silent no-op */ }
}

// ---------- proposal queue ----------
const parseJson = (v) => { if (v == null) return null; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };
const rowOut = (r) => ({
  id: Number(r.id), kind: r.kind, status: r.status, party: r.party || '',
  amount_cents: n(r.amount_cents), dedupe_key: r.dedupe_key,
  payload: parseJson(r.payload_json), result: parseJson(r.result_json),
  decided_by: r.decided_by == null ? null : Number(r.decided_by), decided_at: r.decided_at || null,
  created_at: r.created_at,
});

export async function listProposals(scope, { status = 'proposed' } = {}) {
  requireOn();
  const rows = await q(`SELECT * FROM books_payments_agent_proposals WHERE workspace_id=? AND project_id=?${status ? ' AND status=?' : ''} ORDER BY id DESC LIMIT 200`,
    status ? [...W(scope), status] : W(scope));
  return rows.map(rowOut);
}

async function propose(scope, { kind, party, amount_cents, dedupe_key, payload }) {
  const r = await q(`INSERT IGNORE INTO books_payments_agent_proposals (workspace_id, project_id, kind, party, amount_cents, dedupe_key, payload_json)
    VALUES (?,?,?,?,?,?,?)`, [...W(scope), kind, str(party || '', { max: 160, label: 'Party' }), String(Math.trunc(n(amount_cents))), dedupe_key, JSON.stringify(payload || {})]);
  return r.affectedRows ? 1 : 0;
}

// ---------- the pass ----------
async function proposeInvoices(scope) {
  let made = 0;
  // (a) Unbilled Books charges, grouped per customer (+job when the charge carries one).
  const charges = await q("SELECT * FROM books_billable_charges WHERE workspace_id=? AND project_id=? AND status='unbilled' ORDER BY id", W(scope));
  const groups = new Map();
  for (const c of charges) {
    const key = dedupeKeyFor.charges(c.contact_id, c.job_id);
    if (!groups.has(key)) groups.set(key, { contact_id: c.contact_id ? Number(c.contact_id) : null, job_id: c.job_id ? Number(c.job_id) : null, party: c.party || '', lines: [], total: 0 });
    const g = groups.get(key);
    g.lines.push({ source: 'charge', id: Number(c.id), description: c.description || 'Billable charge', amount_cents: n(c.amount_cents) });
    g.total += n(c.amount_cents);
  }
  for (const [key, g] of groups) {
    if (!g.contact_id || g.total <= 0) continue; // a draft invoice needs a customer record; chargeless-party rows stay on the Unbilled page
    made += await propose(scope, { kind: 'invoice_draft', party: g.party, amount_cents: g.total, dedupe_key: key,
      payload: { source: 'charges', contact_id: g.contact_id, job_id: g.job_id, lines: g.lines, note: 'Installed-but-unbilled charges grouped by the Payments Agent. Approval creates a DRAFT invoice only — review and send it yourself from Sales.' } });
  }
  // (b) Unbilled job costs on finished jobs (the ServiceTitan "installed but unbilled" case):
  // costs recorded against a Completed/Paid job that no invoice document has claimed yet.
  const costs = await q(`SELECT c.id, c.job_id, c.cost_date, c.materials_cents, c.sub_labor_cents, c.employee_labor_cents, c.materials_text,
      j.contact_id, j.job_code, ct.name AS party
    FROM field_costs c JOIN field_jobs j ON j.id=c.job_id AND j.workspace_id=c.workspace_id AND j.deleted_at IS NULL AND j.archived_at IS NULL
    LEFT JOIN crm_contacts ct ON ct.id=j.contact_id
    WHERE c.workspace_id=? AND c.project_id=? AND c.billed_document_id IS NULL AND j.status IN ('Completed','Paid') AND j.contact_id IS NOT NULL
    ORDER BY c.job_id, c.id`, W(scope));
  const byJob = new Map();
  for (const c of costs) {
    const amount = n(c.materials_cents) + n(c.sub_labor_cents) + n(c.employee_labor_cents);
    if (amount <= 0) continue;
    const key = dedupeKeyFor.jobCosts(c.job_id);
    if (!byJob.has(key)) byJob.set(key, { contact_id: Number(c.contact_id), job_id: Number(c.job_id), party: c.party || '', job_code: c.job_code || '', lines: [], total: 0 });
    const g = byJob.get(key);
    g.lines.push({ source: 'job_cost', id: Number(c.id), description: c.materials_text || `Job cost ${c.cost_date ? String(c.cost_date).slice(0, 10) : ''}`.trim(), amount_cents: amount });
    g.total += amount;
  }
  for (const [key, g] of byJob) {
    if (g.total <= 0) continue;
    made += await propose(scope, { kind: 'invoice_draft', party: g.party, amount_cents: g.total, dedupe_key: key,
      payload: { source: 'job_costs', contact_id: g.contact_id, job_id: g.job_id, job_code: g.job_code, lines: g.lines, note: 'Unbilled costs on a finished job, at recorded cost (no markup added by the agent). Approval creates a DRAFT invoice only — set your price, review and send it yourself.' } });
  }
  return made;
}

async function proposeChases(scope, { minAge = CHASE_MIN_AGE_DAYS } = {}) {
  const t = await openTotals(scope, 'ar');
  let made = 0;
  for (const r of t.rows) {
    if ((r.age ?? 0) < Number(minAge) || r.balance_cents <= 0) continue;
    // Skip items that already carry a draft dunning row — the chase is already queued there.
    const dun = await one("SELECT id FROM books_dunning WHERE workspace_id=? AND project_id=? AND item_kind=? AND item_id=? AND status='draft' LIMIT 1", [...W(scope), r.kind, r.id]);
    if (dun) continue;
    made += await propose(scope, { kind: 'chase_draft', party: r.party || '', amount_cents: r.balance_cents, dedupe_key: dedupeKeyFor.chase(r.kind, r.id),
      payload: { item_kind: r.kind, item_id: r.id, job_id: r.job_id, number: r.number || '', age_days: r.age ?? 0, draft_text: chaseDraftText({ party: r.party, balance_cents: r.balance_cents, age_days: r.age, number: r.number }) } });
  }
  return made;
}

async function proposeMatches(scope) {
  const ap = await openTotals(scope, 'ap');
  const pos = await q("SELECT * FROM books_purchase_orders WHERE workspace_id=? AND project_id=? AND status='open' ORDER BY id", W(scope));
  let made = 0;
  for (const bill of ap.rows) {
    if (bill.balance_cents === 0) continue;
    let best = null;
    for (const po of pos) {
      const s = scoreBillPoMatch(bill, po);
      if (s.score >= MATCH_THRESHOLD && (!best || s.score > best.score)) best = { po, ...s };
    }
    if (!best) continue;
    made += await propose(scope, { kind: 'bill_po_match', party: bill.party || '', amount_cents: bill.balance_cents, dedupe_key: dedupeKeyFor.match(bill.kind, bill.id, best.po.id),
      payload: { bill_kind: bill.kind, bill_id: bill.id, bill_number: bill.number || '', po_id: Number(best.po.id), po_supplier: best.po.supplier, po_total_cents: n(best.po.total_cents), score: best.score, reasons: best.reasons, note: 'Suggestion only. Approval records that this bill belongs to this PO; converting or paying stays your action in Books.' } });
  }
  return made;
}

// One agent pass: read the existing Books surfaces, write proposals only. Idempotent —
// the dedupe key makes a re-run a no-op for anything already proposed/decided.
export async function runPaymentsAgentPass(scope, opts = {}) {
  requireOn();
  const invoices = await proposeInvoices(scope);
  const chases = await proposeChases(scope, opts);
  const matches = await proposeMatches(scope);
  const made = invoices + chases + matches;
  if (made) {
    await spineAppendQuiet({ workspaceId: scope.workspaceId, projectId: scope.projectId, streamKey: `project:${scope.projectId}`, eventType: 'agent.note',
      actor: { kind: 'payments-agent' }, payload: { proposals_made: made, invoices, chases, matches } });
  }
  return { made, invoices, chases, matches };
}

// ---------- owner decisions (the only writes approval can cause: DRAFT-side only) ----------
async function approveInvoiceDraft(scope, row, payload) {
  const pay = await import('../crm/payments.js');
  const lines = Array.isArray(payload.lines) ? payload.lines : [];
  if (!payload.contact_id || !lines.length) fail(409, 'This proposal has no customer or no lines; dismiss it and re-run the agent');
  const doc = await pay.createDocument(scope, { kind: 'invoice', contact_id: payload.contact_id });
  for (const l of lines) {
    await pay.addLine(scope, { document_id: doc.id, description: l.description || 'Billable charge', quantity: '1', unit_price: (n(l.amount_cents) / 100).toFixed(2), taxable: '0' });
  }
  // The document is deliberately left in 'draft': finalize/issue + send are the owner's
  // own later taps in Sales (Tier C). Mark the sources billed onto THIS draft so the
  // agent never proposes them twice; deleting the draft is the owner's undo.
  for (const l of lines) {
    if (l.source === 'charge') await q("UPDATE books_billable_charges SET status='billed', document_id=? WHERE workspace_id=? AND project_id=? AND id=? AND status='unbilled'", [doc.id, ...W(scope), Number(l.id)]);
    if (l.source === 'job_cost') await q('UPDATE field_costs SET billed_document_id=? WHERE workspace_id=? AND project_id=? AND id=? AND billed_document_id IS NULL', [doc.id, ...W(scope), Number(l.id)]);
  }
  return { document_id: Number(doc.id), document_status: 'draft', lines: lines.length };
}

async function approveChaseDraft(scope, row, payload) {
  const r = await q(`INSERT IGNORE INTO books_dunning (workspace_id, project_id, item_kind, item_id, party, balance_cents, age_days, status, created_by)
    VALUES (?,?,?,?,?,?,?,'draft',?)`, [...W(scope), payload.item_kind, payload.item_id, row.party || '', row.amount_cents, payload.age_days || 0, scope.userId ?? null]);
  const dun = await one("SELECT id FROM books_dunning WHERE workspace_id=? AND project_id=? AND item_kind=? AND item_id=? AND status='draft' LIMIT 1", [...W(scope), payload.item_kind, payload.item_id]);
  return { dunning_id: dun ? Number(dun.id) : null, dunning_status: 'draft', inserted: !!r.affectedRows, note: 'Draft reminder queued in Books > Reminders. Nothing was sent.' };
}

export async function decideProposal(scope, input) {
  requireOn();
  const id = idOf(input.id, 'Proposal');
  const decision = ['approved', 'dismissed'].includes(input.decision) ? input.decision : fail(400, 'Decision is approved or dismissed');
  const row = await one('SELECT * FROM books_payments_agent_proposals WHERE id=? AND workspace_id=? AND project_id=?', [id, ...W(scope)]);
  if (!row) fail(404, 'Proposal not found');
  if (row.status !== 'proposed') fail(409, `That proposal is already ${row.status}`);
  const payload = parseJson(row.payload_json) || {};
  let result = { decision };
  if (decision === 'approved') {
    if (row.kind === 'invoice_draft') result = { ...result, ...(await approveInvoiceDraft(scope, row, payload)) };
    else if (row.kind === 'chase_draft') result = { ...result, ...(await approveChaseDraft(scope, row, payload)) };
    else if (row.kind === 'bill_po_match') result = { ...result, po_id: payload.po_id, bill_kind: payload.bill_kind, bill_id: payload.bill_id, recorded_only: true };
    else fail(400, `Unknown proposal kind ${row.kind}`);
  }
  const upd = await q('UPDATE books_payments_agent_proposals SET status=?, decided_by=?, decided_at=CURRENT_TIMESTAMP(3), result_json=? WHERE id=? AND workspace_id=? AND project_id=? AND status=\'proposed\'',
    [decision, scope.userId ?? null, JSON.stringify(result), id, ...W(scope)]);
  if (!upd.affectedRows) fail(409, 'That proposal was just decided by someone else');
  await spineAppendQuiet({ workspaceId: scope.workspaceId, projectId: scope.projectId, streamKey: payload.job_id ? `job:${payload.job_id}` : `project:${scope.projectId}`, eventType: 'agent.note',
    actor: { kind: 'owner', user_id: scope.userId ?? null }, payload: { payments_agent_proposal: id, kind: row.kind, decision, amount_cents: n(row.amount_cents) } });
  return { id, status: decision, result };
}

export async function agentSummary(scope) {
  requireOn();
  const rows = await q('SELECT kind, status, COUNT(*) AS n, COALESCE(SUM(amount_cents),0) AS cents FROM books_payments_agent_proposals WHERE workspace_id=? AND project_id=? GROUP BY kind, status', W(scope));
  const out = { proposed: 0, proposed_cents: 0, by_kind: {} };
  for (const r of rows) {
    out.by_kind[r.kind] = out.by_kind[r.kind] || {};
    out.by_kind[r.kind][r.status] = Number(r.n);
    if (r.status === 'proposed') { out.proposed += Number(r.n); out.proposed_cents += n(r.cents); }
  }
  return out;
}

// Re-exported for the tool layer's money formatting parity with the other Books pages.
export const dollarsOf = (c) => ledger.cents(BigInt(Math.trunc(n(c))));
