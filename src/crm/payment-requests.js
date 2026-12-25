// src/crm/payment-requests.js — payment requests on an invoice (Roofr re-audit row RF-11, lane D, migration 325).
// A request is what we ask the customer for: a percent of the total, a fixed amount, or the remainder. It is not a
// payment: recorded payments stay in crm_manual_payments (payments.js postPayment) and the balance due is always
// total - payments - credits. A request has its own status (requested, paid, cancelled) and due date; recording a
// payment for a request settles it and links the payment row. Integer cents and basis points throughout.
// Prerequisites before a payment is recorded for a request, and for any manual payment on an invoice that carries
// requests: a due date and at least one line (the message names what is missing). Invoices with no requests keep the
// older rule (issued, within the balance), so nothing that records payments today changes behaviour.
import { q } from '../db.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { paginate } from './invoice-list.js';

export const KINDS = ['percent', 'fixed', 'remainder'];
export const STATUSES = ['requested', 'paid', 'cancelled'];
const roundDiv = (n, d) => (n * 2n + d) / (2n * d);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const dateOf = (v, label) => {
  if (v == null || v === '') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v)) || new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== String(v)) fail(400, `${label} must be a valid date`);
  return String(v);
};
const day = (v) => (v == null ? null : String(v instanceof Date ? v.toISOString() : v).slice(0, 10));

// ---------- pure ----------
export function percentBp(v) {
  const s = String(v ?? '').trim().replace(/%$/, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) fail(400, 'Percent is a number like 30 or 12.5');
  const bp = Math.round(Number(s) * 100);
  if (bp <= 0 || bp > 10000) fail(400, 'Percent must be more than 0 and at most 100');
  return bp;
}
export function centsText(v, label = 'Amount') {
  const s = String(v ?? '').replace(/[$,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) fail(400, `${label} must be a dollar amount like 1250.00`);
  const [whole, frac = ''] = s.split('.');
  return BigInt(whole) * 100n + BigInt((frac + '00').slice(0, 2));
}
// Each request's amount today. Percent requests follow the invoice total; fixed requests are what was typed; the
// remainder is the total less every other live request (never below zero). Cancelled requests count for nothing.
export function resolveAmounts(rows, totalCents) {
  const total = BigInt(totalCents || 0);
  const live = (r) => r.status !== 'cancelled';
  const fixedOf = (r) => (r.kind === 'percent' ? roundDiv(total * BigInt(r.percent_bp || 0), 10000n) : BigInt(r.amount_cents || 0));
  const others = rows.filter((r) => live(r) && r.kind !== 'remainder').reduce((s, r) => s + fixedOf(r), 0n);
  return rows.map((r) => {
    const amount = r.kind === 'remainder' ? (total > others ? total - others : 0n) : fixedOf(r);
    return { ...r, resolved_cents: Number(amount), due_date: day(r.due_date) };
  });
}
// What a new request may ask for. A request never exceeds what is left to request on the invoice.
export function plannedAmount({ kind, percent_bp = 0, amount_cents = 0 }, rows, totalCents) {
  const total = BigInt(totalCents || 0);
  if (total <= 0n) fail(409, 'Add lines first: the invoice total is zero');
  const live = resolveAmounts(rows.filter((r) => r.status !== 'cancelled'), total);
  if (kind === 'remainder' && live.some((r) => r.kind === 'remainder')) fail(409, 'This invoice already has a remainder request');
  const asked = live.filter((r) => r.kind !== 'remainder').reduce((s, r) => s + BigInt(r.resolved_cents), 0n);
  const left = total > asked ? total - asked : 0n;
  const amount = kind === 'percent' ? roundDiv(total * BigInt(percent_bp), 10000n) : kind === 'fixed' ? BigInt(amount_cents) : left;
  if (kind !== 'remainder' && amount <= 0n) fail(400, 'The request amount must be more than zero');
  if (kind !== 'remainder' && amount > left) fail(400, `Only ${money(left)} is left to request on this invoice`);
  if (kind === 'remainder' && left <= 0n) fail(409, 'Nothing is left to request: the other requests already cover the total');
  return amount;
}
export const money = (c) => `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// The prerequisites a payment needs: an invoice due date and at least one line. Names what is missing.
export function readiness({ due_date, lineCount }) {
  const missing = [];
  if (!due_date) missing.push('an invoice due date');
  if (!Number(lineCount)) missing.push('at least one line item');
  return { ready: missing.length === 0, missing };
}
export function assertReady(state) {
  const r = readiness(state);
  if (!r.ready) fail(409, `This invoice is not ready for a payment yet. It still needs ${r.missing.join(' and ')}. Edit the invoice, then record the payment.`);
  return r;
}
// The request a recorded payment should settle: the oldest open request whose amount matches, else none.
export const matchingRequest = (rows, amountCents) => rows.find((r) => r.status === 'requested' && Number(r.resolved_cents) === Number(amountCents)) || null;
export function requestSummary(rows, doc) {
  const live = rows.filter((r) => r.status !== 'cancelled');
  const requested = live.reduce((s, r) => s + Number(r.resolved_cents), 0);
  const settled = live.filter((r) => r.status === 'paid').reduce((s, r) => s + Number(r.resolved_cents), 0);
  const total = Number(doc.total_cents || 0);
  return { requested_cents: requested, settled_cents: settled, open_cents: requested - settled, unrequested_cents: Math.max(0, total - requested), balance_cents: total - Number(doc.paid_cents || 0) - Number(doc.credited_cents || 0) };
}

// ---------- readers ----------
export async function listRequests(scope, documentId, doc = null) {
  const rows = await q('SELECT * FROM crm_payment_requests WHERE workspace_id=? AND project_id=? AND document_id=? ORDER BY id', [scope.workspaceId, scope.projectId, idOf(documentId, 'Document')]);
  const total = doc ? doc.total_cents : (await q('SELECT total_cents FROM crm_documents WHERE id=? AND workspace_id=?', [documentId, scope.workspaceId]))[0]?.total_cents;
  return resolveAmounts(rows, total || 0);
}
// L4 (RX-w4-21): every request still waiting on the customer, across invoices, soonest due first (no due date last), 25 a page.
// A void, draft or fully paid invoice is not waiting on anything. Amounts are resolved per invoice (percent follows its total).
export const PENDING_PER_PAGE = 25;
export async function listPending(scope, { page = 1 } = {}) {
  const open = await q(`SELECT r.document_id FROM crm_payment_requests r JOIN crm_documents d ON d.id=r.document_id AND d.workspace_id=r.workspace_id
    WHERE r.workspace_id=? AND r.project_id=? AND r.status='requested' AND d.kind='invoice' AND d.status IN ('issued','partial') GROUP BY r.document_id LIMIT 2000`, [scope.workspaceId, scope.projectId]);
  const rows = [];
  for (let i = 0; i < open.length; i += 200) {
    const ids = open.slice(i, i + 200).map((r) => Number(r.document_id));
    const marks = ids.map(() => '?').join(',');
    const docs = await q(`SELECT d.id, d.number, d.title, d.total_cents, d.status, c.name AS customer FROM crm_documents d LEFT JOIN crm_contacts c ON c.id=d.contact_id AND c.workspace_id=d.workspace_id WHERE d.workspace_id=? AND d.id IN (${marks})`, [scope.workspaceId, ...ids]);
    const reqs = await q(`SELECT * FROM crm_payment_requests WHERE workspace_id=? AND project_id=? AND document_id IN (${marks}) ORDER BY id`, [scope.workspaceId, scope.projectId, ...ids]);
    for (const d of docs) {
      for (const r of resolveAmounts(reqs.filter((x) => Number(x.document_id) === Number(d.id)), d.total_cents)) {
        if (r.status !== 'requested') continue;
        rows.push({ id: Number(r.id), document_id: Number(d.id), number: d.number || `#${d.id}`, customer: d.customer || '', label: r.label || '', amount_cents: r.resolved_cents, due_date: r.due_date || '' });
      }
    }
  }
  rows.sort((a, b) => (a.due_date || '9999-12-31').localeCompare(b.due_date || '9999-12-31') || a.id - b.id);
  return { ...paginate(rows, page, PENDING_PER_PAGE), open_cents: rows.reduce((s, r) => s + r.amount_cents, 0) };
}
// Read-side prerequisites for one document (the editor shows them before the form).
export async function readinessOf(scope, doc) {
  const n = (await q('SELECT COUNT(*) AS n FROM crm_document_lines WHERE document_id=? AND workspace_id=?', [doc.id, scope.workspaceId]))[0];
  return readiness({ due_date: doc.due_date, lineCount: Number(n?.n || 0) });
}
async function lockedRows(db, scope, documentId) {
  return db.all('SELECT * FROM crm_payment_requests WHERE workspace_id=? AND project_id=? AND document_id=? ORDER BY id FOR UPDATE', [scope.workspaceId, scope.projectId, documentId]);
}
// Enforced from payments.js postPayment: an invoice that carries payment requests needs its prerequisites before any
// manual payment lands. Invoices without requests are not touched here.
export async function assertInvoiceReady(db, scope, doc) {
  const has = await db.get('SELECT id FROM crm_payment_requests WHERE workspace_id=? AND document_id=? LIMIT 1', [scope.workspaceId, doc.id]);
  if (!has) return { ready: true, missing: [], checked: false };
  const n = await db.get('SELECT COUNT(*) AS n FROM crm_document_lines WHERE document_id=? AND workspace_id=?', [doc.id, scope.workspaceId]);
  return { ...assertReady({ due_date: doc.due_date, lineCount: Number(n?.n || 0) }), checked: true };
}

// Roofr (RX-w4-13): a manual "Record payment" on any invoice is refused while it has no line item or no due date, whether or not it carries
// payment requests. An invoice that already has a payment is left alone. The message is the one Roofr shows.
export function incompleteMessage(missing) {
  const parts = [];
  if (missing.includes('at least one line item')) parts.push('a line item');
  if (missing.includes('an invoice due date')) parts.push('a due date');
  return `Incomplete invoice: add ${parts.join(' and ')}`;
}
export async function assertManualPaymentReady(db, scope, doc) {
  if (doc.kind !== 'invoice' || BigInt(doc.paid_cents ?? 0) > 0n) return { ready: true, missing: [], checked: false };
  const n = await db.get('SELECT COUNT(*) AS n FROM crm_document_lines WHERE document_id=? AND workspace_id=?', [doc.id, scope.workspaceId]);
  const r = readiness({ due_date: doc.due_date, lineCount: Number(n?.n || 0) });
  if (!r.ready) fail(409, incompleteMessage(r.missing));
  return { ...r, checked: true };
}

// ---------- writers ----------
export async function createRequest(scope, input) {
  const pay = await import('./payments.js');
  const kind = KINDS.includes(String(input.kind)) ? String(input.kind) : fail(400, 'Choose percent, fixed amount or remainder');
  const percent = kind === 'percent' ? percentBp(input.percent) : 0;
  const fixed = kind === 'fixed' ? centsText(input.amount, 'Amount') : 0n;
  const due = dateOf(input.due_date, 'Due date');
  const label = str(input.label, { max: 120, label: 'Label' });
  return tx(async (db) => {
    const d = await pay.ownedDoc(db, scope, input.document_id, true);
    if (d.kind !== 'invoice') fail(400, 'Payment requests belong to invoices');
    if (['void', 'paid'].includes(d.status)) fail(409, `This invoice is ${d.status}; no more requests`);
    const rows = await lockedRows(db, scope, d.id);
    const amount = plannedAmount({ kind, percent_bp: percent, amount_cents: fixed }, rows, d.total_cents);
    const text = label || (kind === 'percent' ? `${(percent / 100).toFixed(percent % 100 ? 2 : 0)}% of the total` : kind === 'fixed' ? `${money(amount)} due` : 'Remaining balance');
    const r = await db.run('INSERT INTO crm_payment_requests (workspace_id, project_id, document_id, kind, percent_bp, amount_cents, label, status, due_date, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, d.id, kind, percent, kind === 'fixed' ? fixed.toString() : '0', text, 'requested', due, scope.userId ?? null]);
    await activity(db, scope, 'invoice.request_added', d.id, `${text}: ${money(amount)}${due ? ` due ${due}` : ''}`);
    return { id: Number(r.insertId), document_id: Number(d.id), kind, amount_cents: Number(amount), due_date: due, label: text };
  });
}
export async function cancelRequest(scope, input) {
  const pay = await import('./payments.js');
  return tx(async (db) => {
    const d = await pay.ownedDoc(db, scope, input.document_id, true);
    const r = await db.get('SELECT * FROM crm_payment_requests WHERE id=? AND workspace_id=? AND project_id=? AND document_id=? FOR UPDATE', [idOf(input.request_id, 'Request'), scope.workspaceId, scope.projectId, d.id]);
    if (!r) fail(404, 'Payment request not found');
    if (r.status === 'paid') fail(409, 'A paid request stays on file');
    if (r.status === 'cancelled') return { id: Number(r.id), status: 'cancelled' };
    await db.run("UPDATE crm_payment_requests SET status='cancelled', updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [r.id, scope.workspaceId]);
    await activity(db, scope, 'invoice.request_cancelled', d.id, r.label);
    return { id: Number(r.id), status: 'cancelled' };
  });
}
export async function updateRequest(scope, input) {
  const pay = await import('./payments.js');
  const due = dateOf(input.due_date, 'Due date');
  const label = str(input.label, { max: 120, label: 'Label' });
  return tx(async (db) => {
    const d = await pay.ownedDoc(db, scope, input.document_id, true);
    const r = await db.get('SELECT * FROM crm_payment_requests WHERE id=? AND workspace_id=? AND project_id=? AND document_id=? FOR UPDATE', [idOf(input.request_id, 'Request'), scope.workspaceId, scope.projectId, d.id]);
    if (!r) fail(404, 'Payment request not found');
    if (r.status !== 'requested') fail(409, `A ${r.status} request keeps its date and label`);
    await db.run('UPDATE crm_payment_requests SET due_date=?, label=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [due, label || r.label, r.id, scope.workspaceId]);
    return { id: Number(r.id), due_date: due, label: label || r.label };
  });
}
// Record a manual payment for one request: the request's amount, through payments.js postPayment (idempotent on the
// request key, never past the balance), then the request is marked paid and linked to the payment row.
export async function recordRequestPayment(scope, input) {
  const pay = await import('./payments.js');
  if (!UUID.test(String(input.request_key || ''))) fail(400, 'Missing payment key');
  const method = pay.METHODS.includes(input.method) ? input.method : fail(400, 'Choose cash, check, card, ACH or other');
  const on = dateOf(input.received_on, 'Received on') || new Date().toISOString().slice(0, 10);
  const reference = str(input.reference, { max: 120, label: 'Reference' });
  return tx(async (db) => {
    const d = await pay.ownedDoc(db, scope, input.document_id, true);
    if (d.kind !== 'invoice') fail(400, 'Payments are recorded on invoices');
    const rows = resolveAmounts(await lockedRows(db, scope, d.id), d.total_cents);
    const r = rows.find((x) => Number(x.id) === idOf(input.request_id, 'Request'));
    if (!r) fail(404, 'Payment request not found');
    // The same key again (a double click, a retry) is the payment already made, not a second one and not an error.
    if (r.status === 'paid' && r.payment_id) {
      const prior = await db.get('SELECT id FROM crm_manual_payments WHERE id=? AND document_id=? AND request_key=? AND workspace_id=?', [r.payment_id, d.id, input.request_key, scope.workspaceId]);
      if (prior) return { id: Number(r.id), document_id: Number(d.id), status: 'paid', payment_id: Number(r.payment_id), invoice_status: d.status, paid_cents: Number(d.paid_cents), replay: true };
    }
    if (r.status !== 'requested') fail(409, `This request is ${r.status}`);
    const n = await db.get('SELECT COUNT(*) AS n FROM crm_document_lines WHERE document_id=? AND workspace_id=?', [d.id, scope.workspaceId]);
    assertReady({ due_date: d.due_date, lineCount: Number(n?.n || 0) });
    if (d.status === 'draft') fail(409, 'Issue the invoice first; a draft cannot take a payment');
    const amount = BigInt(r.resolved_cents);
    if (amount <= 0n) fail(409, 'This request amounts to nothing; cancel it instead');
    const posted = await pay.postPayment(db, scope, d, { amount, method, reference, on, requestKey: input.request_key });
    await db.run("UPDATE crm_payment_requests SET status='paid', payment_id=?, amount_cents=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [posted.payment_id, amount.toString(), r.id, scope.workspaceId]);
    await activity(db, scope, 'invoice.request_paid', d.id, `${r.label}: ${money(amount)} by ${method}`);
    return { id: Number(r.id), document_id: Number(d.id), status: 'paid', payment_id: posted.payment_id, invoice_status: posted.status, paid_cents: posted.paid_cents, replay: !!posted.replay };
  });
}
