// W6.1 invoices, estimates and payments (GoHighLevel parity chunk 6.1). One module for the money rules this chunk adds on top of
// src/crm/payments.js, so the core file only gains a few hook lines. Integer cents everywhere; nothing here sends anything by itself:
// a customer message goes through the one gated door (src/crm/pay-messages.js queueMoneyMessage), so it is a blocked draft while the
// workspace's Outbound email switch is off and a text is always a draft.
//   GHL-135   tip line on an invoice (a plain non-taxable line, so Books posts it like any other income)
//   GHL-143   the invoice-sent message and before / on / after-due reminders, by email or text, once per invoice and rule
//   GHL-145   link or unlink a deal on an invoice or estimate; optional automatic link to the contact's one open deal
//   GHL-147   read one invoice by id; send one by email or text (gated, drafts while sending is off)
//   GHL-149   merge fields ({{contact.first_name}} ...) in line text, notes and terms, filled and frozen when the document is sent
//   D-A6-021  every invoice, estimate, payment and saved card of a contact or a deal, for the contact and deal pages
//   D-A6-023  charge a card while on the phone: a saved card, or the processor's own hosted card page. No card number is ever typed here.
//   D-A6-026  labels, logo place and colour (stored by src/crm/doc-brand.js)
//   D-A6-027  edit an invoice that is part paid, keeping every payment and writing an audit row
//   D-A6-028  the client's tax ID (the business's lives in src/crm/doc-brand.js)
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity, dealVisibilitySql, readContact } from './store.js';
import { emitEvent } from './events.js';
import * as pay from './payments.js';
import * as books from '../books/hooks.js';
import { getSetting, setSetting } from '../field/settings.js';
import { loadMergeContext } from './merge-w15.js';
import { newVault, fillTokens } from './merge-tokens.js';
import { queueMoneyMessage } from './pay-messages.js';
import { docLink } from './doc-email.js';
import { fill } from './pay-prefs.js';
import { taxIdOf } from './doc-brand.js';
import { resolveAmounts } from './payment-requests.js';
import { businessDay } from '../field/store.js';

const flag = (v) => (['1', 'true', 'on', 'yes', true, 1].includes(v) ? 1 : 0);
const big = (v) => BigInt(v ?? 0);
const dayText = (v) => (v == null || v === '' ? '' : String(v instanceof Date ? v.toISOString() : v).slice(0, 10));
const key = (projectId, k) => `docs.p${Number(projectId)}.${k}`;

// ============================================================ tip (GHL-135)
// Pure. The tip in cents from a percent of the base (half up, integer math) or a typed dollar amount.
export function tipCents({ percent, amount }, baseCents) {
  if (percent !== undefined && percent !== null && String(percent).trim() !== '') {
    const s = String(percent).trim().replace(/%$/, '');
    if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) fail(400, 'Tip percent is a number like 15 or 12.5');
    const bp = BigInt(Math.round(Number(s) * 100));
    if (bp <= 0n || bp > 10000n) fail(400, 'Tip percent must be more than 0 and at most 100');
    return pay.roundDiv(big(baseCents) * bp, 10000n);
  }
  return pay.centsOf(amount, 'Tip');
}
export async function setTip(scope, input) {
  return tx(async (db) => {
    const d = await pay.ownedDoc(db, scope, input.document_id, true);
    if (d.kind !== 'invoice') fail(400, 'A tip is added to an invoice');
    if (!pay.editable(d)) fail(409, 'Only drafts can be edited');
    if (input.revision != null && input.revision !== '' && Number(input.revision) !== d.revision) fail(409, 'This document changed. Refresh before saving.');
    await db.run('DELETE FROM crm_document_lines WHERE document_id=? AND workspace_id=? AND is_tip=1', [d.id, scope.workspaceId]);
    const clearing = flag(input.clear) || ((input.tip_percent === undefined || input.tip_percent === '') && (input.tip_amount === undefined || input.tip_amount === ''));
    let cents = 0n;
    if (!clearing) {
      const base = await db.get('SELECT COALESCE(SUM(line_total_cents),0) AS s, COUNT(*) AS n FROM crm_document_lines WHERE document_id=? AND workspace_id=? AND is_tip=0', [d.id, scope.workspaceId]);
      if (Number(base.n) >= 100) fail(400, 'Use up to 100 lines');
      cents = tipCents({ percent: input.tip_percent, amount: input.tip_amount }, base.s);
      if (cents > 0n) {
        await db.run('INSERT INTO crm_document_lines (workspace_id, project_id, document_id, position, description, unit, quantity_milli, unit_price_cents, taxable, line_total_cents, is_tip) VALUES (?,?,?,?,?,?,?,?,?,0,1)',
          [scope.workspaceId, scope.projectId, d.id, 99, 'Tip', 'each', '1000', cents.toString(), 0]);
      }
    }
    const t = await pay.recompute(db, d);
    await activity(db, scope, 'invoice.tip', d.id, cents > 0n ? `${pay.money(cents)} tip` : 'tip removed');
    return { id: Number(d.id), tip_cents: Number(cents), total_cents: Number(t.total) };
  });
}

// ============================================================ deal link (GHL-145)
export async function autoDeal(db, scope, contactId) {
  if (String(await getSetting(scope.workspaceId, key(scope.projectId, 'auto_link_deal'), '0')) !== '1') return null;
  const rows = await db.all("SELECT id FROM crm_opportunities WHERE workspace_id=? AND project_id=? AND contact_id=? AND archived_at IS NULL AND status='open' LIMIT 2", [scope.workspaceId, scope.projectId, contactId]);
  return rows.length === 1 ? { id: rows[0].id } : null;
}
export async function setAutoLink(scope, input) {
  await setSetting(scope.workspaceId, key(scope.projectId, 'auto_link_deal'), flag(input.auto_link_deal) ? '1' : '0');
  return { auto_link_deal: flag(input.auto_link_deal) };
}
export async function autoLinkOn(scope) {
  return String(await getSetting(scope.workspaceId, key(scope.projectId, 'auto_link_deal'), '0')) === '1';
}
// Links (or, with a blank opportunity_id, unlinks) the deal on any document that is not void. The deal must be this customer's, in this
// project, and one the login may see (assigned-only roles).
export async function linkDeal(scope, input) {
  return tx(async (db) => {
    const d = await pay.ownedDoc(db, scope, input.document_id, true);
    if (d.status === 'void') fail(409, 'A voided document keeps its deal');
    if (!['estimate', 'invoice', 'credit'].includes(d.kind)) fail(400, 'Deals link to invoices and estimates');
    if (input.opportunity_id === undefined || input.opportunity_id === null || input.opportunity_id === '') {
      await db.run('UPDATE crm_documents SET opportunity_id=NULL, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [d.id, scope.workspaceId]);
      await activity(db, scope, `${d.kind}.deal_unlinked`, d.id, d.number || `draft #${d.id}`);
      return { id: Number(d.id), opportunity_id: null };
    }
    const vis = await dealVisibilitySql(scope, 'o');
    const o = await db.get(`SELECT o.id, o.title FROM crm_opportunities o WHERE o.id=? AND o.workspace_id=? AND o.project_id=? AND o.contact_id=?${vis.sql}`, [idOf(input.opportunity_id, 'Deal'), scope.workspaceId, scope.projectId, d.contact_id, ...vis.args]);
    if (!o) fail(404, 'Deal not found for this customer');
    await db.run('UPDATE crm_documents SET opportunity_id=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [o.id, d.id, scope.workspaceId]);
    await activity(db, scope, `${d.kind}.deal_linked`, d.id, `${d.number || `draft #${d.id}`} -> ${String(o.title).slice(0, 80)}`);
    return { id: Number(d.id), opportunity_id: Number(o.id) };
  });
}

// ============================================================ tax IDs (D-A6-028)
export async function taxIdsFor(db, scope, contactId) {
  const business = String(await getSetting(scope.workspaceId, key(scope.projectId, 'tax_id'), '') || '');
  const row = contactId ? await db.get('SELECT tax_id FROM crm_contact_tax_ids WHERE contact_id=? AND workspace_id=? AND project_id=?', [contactId, scope.workspaceId, scope.projectId]) : null;
  return { business, client: row?.tax_id || '' };
}
export async function saveContactTaxId(scope, input) {
  const taxId = taxIdOf(input.tax_id, 'Client tax ID');
  return tx(async (db) => {
    const c = await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL', [idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Contact not found');
    if (!taxId) await db.run('DELETE FROM crm_contact_tax_ids WHERE contact_id=? AND workspace_id=? AND project_id=?', [c.id, scope.workspaceId, scope.projectId]);
    else await db.run('INSERT INTO crm_contact_tax_ids (contact_id, workspace_id, project_id, tax_id) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE tax_id=VALUES(tax_id), updated_at=CURRENT_TIMESTAMP(3)', [c.id, scope.workspaceId, scope.projectId, taxId]);
    await activity(db, scope, 'contact.tax_id', c.id, taxId ? 'client tax ID set' : 'client tax ID cleared');
    return { contact_id: Number(c.id), tax_id: taxId };
  });
}

// ============================================================ merge fields (GHL-149)
// Pure. Fills {{contact.first_name}} and the other merge tokens in one text. Values from records are sealed while the text is built
// (src/crm/merge-tokens.js), so a contact called "{{custom.x}}" prints those characters and is never read as a token. Cut to `max`.
export function expandMergeText(text, ctx, max = 2000) {
  const t = String(text ?? '');
  if (!t.includes('{{')) return t;
  const vault = newVault();
  return vault.unseal(fillTokens(vault.strip(t), ctx, vault)).slice(0, max);
}
const MERGE_DOC_FIELDS = [['title', 160], ['notes', 2000], ['terms', 2000], ['memo', 2000], ['footer', 2000], ['exclusions', 20000], ['payment_schedule', 20000]];
// Called by finalize inside its transaction, before the document is frozen. Nothing happens when no text holds a token.
export async function expandOnFinalize(db, scope, d) {
  const lines = await db.all('SELECT id, description FROM crm_document_lines WHERE document_id=? AND workspace_id=?', [d.id, scope.workspaceId]);
  const fields = MERGE_DOC_FIELDS.filter(([k]) => typeof d[k] === 'string' && d[k].includes('{{'));
  const hit = lines.filter((l) => String(l.description).includes('{{'));
  if (!fields.length && !hit.length) return { changed: 0 };
  const ctx = await loadMergeContext(scope, d.contact_id, { userId: scope.userId ?? undefined });
  let changed = 0;
  for (const l of hit) {
    const next = expandMergeText(l.description, ctx, 500).trim() || 'Item';
    if (next !== l.description) { await db.run('UPDATE crm_document_lines SET description=? WHERE id=? AND workspace_id=?', [next, l.id, scope.workspaceId]); changed++; }
  }
  for (const [k, max] of fields) {
    const next = expandMergeText(d[k], ctx, max);
    if (next !== d[k]) { await db.run(`UPDATE crm_documents SET ${k}=? WHERE id=? AND workspace_id=?`, [next, d.id, scope.workspaceId]); changed++; }
  }
  return { changed };
}
// What a draft's line text will print once sent; nothing is saved.
export async function previewMerge(scope, input) {
  const d = await one('SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.document_id, 'Document'), scope.workspaceId, scope.projectId]);
  if (!d) fail(404, 'Document not found');
  const lines = await q('SELECT id, description FROM crm_document_lines WHERE document_id=? AND workspace_id=? ORDER BY position, id', [d.id, scope.workspaceId]);
  const ctx = await loadMergeContext(scope, d.contact_id, { userId: scope.userId ?? undefined });
  return { document_id: Number(d.id), lines: lines.map((l) => ({ id: Number(l.id), description: expandMergeText(l.description, ctx, 500) })), notes: expandMergeText(d.notes, ctx, 2000), terms: expandMergeText(d.terms, ctx, 2000) };
}

// ============================================================ edit an invoice after a part payment (D-A6-027)
// Pure. The status an invoice has once its total changes: paid when payments and credits cover it, partial when something was paid or
// credited, else issued. Never "unpaid" what was paid: the new total may not fall below what was received.
export function statusAfterRevision({ total, paid, credited }) {
  const t = big(total); const p = big(paid); const c = big(credited);
  if (t < p + c) return null;
  if (p + c >= t) return 'paid';
  return p > 0n || c > 0n ? 'partial' : 'issued';
}
export function parseRevisionLines(input) {
  let raw = input.lines;
  if (typeof raw === 'string') { try { raw = JSON.parse(raw || '[]'); } catch { fail(400, 'Lines must be valid JSON'); } }
  if (!Array.isArray(raw)) {
    raw = [];
    for (let i = 0; i < 100; i++) {
      if (input[`line_desc_${i}`] === undefined && input[`line_id_${i}`] === undefined) continue;
      if (flag(input[`line_remove_${i}`])) continue; // ticked Remove: the line is left out, so it is deleted
      if (String(input[`line_id_${i}`] ?? '') === '' && String(input[`line_desc_${i}`] ?? '').trim() === '') continue; // the empty "add a line" row
      raw.push({ id: input[`line_id_${i}`], description: input[`line_desc_${i}`], quantity: input[`line_qty_${i}`], unit_price: input[`line_price_${i}`], unit: input[`line_unit_${i}`], taxable: input[`line_taxable_${i}`] });
    }
  }
  if (!raw.length) fail(400, 'An invoice keeps at least one line');
  if (raw.length > 100) fail(400, 'Use up to 100 lines');
  return raw.map((l, i) => ({
    id: l.id == null || l.id === '' ? null : idOf(l.id, `Line ${i + 1}`),
    description: str(l.description, { max: 500, min: 1, label: `Line ${i + 1} description` }),
    quantity_milli: pay.milliOf(l.quantity ?? '1'),
    unit_price_cents: pay.centsOf(l.unit_price ?? l.price ?? '0', `Line ${i + 1} price`),
    unit: pay.UNITS.includes(l.unit) ? l.unit : 'each',
    taxable: flag(l.taxable) ? 1 : 0,
  }));
}
const snapLine = (l) => ({ id: Number(l.id), description: l.description, unit: l.unit, quantity_milli: Number(l.quantity_milli), unit_price_cents: Number(l.unit_price_cents), taxable: Number(l.taxable), line_total_cents: Number(l.line_total_cents), is_tip: Number(l.is_tip || 0) });
export async function reviseInvoice(scope, input) {
  const reason = str(input.reason, { max: 300, min: 3, label: 'Reason for the change' });
  const wanted = parseRevisionLines(input);
  const rate = input.tax_rate === undefined || input.tax_rate === '' ? null : pay.rateOf(input.tax_rate);
  return tx(async (db) => {
    const d = await pay.ownedDoc(db, scope, input.document_id, true);
    if (d.kind !== 'invoice') fail(400, 'Only an invoice is revised');
    if (!['issued', 'partial'].includes(d.status)) fail(409, d.status === 'draft' ? 'This invoice is a draft: edit it directly' : d.status === 'paid' ? 'This invoice is paid in full. Issue a credit or a new invoice for more.' : `This invoice is ${d.status}`);
    if (input.revision != null && input.revision !== '' && Number(input.revision) !== d.revision) fail(409, 'This document changed. Refresh before saving.');
    const before = await db.all('SELECT * FROM crm_document_lines WHERE document_id=? AND workspace_id=? ORDER BY position, id FOR UPDATE', [d.id, scope.workspaceId]);
    const byId = new Map(before.map((l) => [Number(l.id), l]));
    const keep = new Set();
    for (const w of wanted) {
      if (w.id == null) continue;
      if (!byId.has(w.id)) fail(404, 'A line was not found on this invoice');
      if (keep.has(w.id)) fail(400, 'A line is listed twice');
      keep.add(w.id);
    }
    for (const l of before) {
      if (!keep.has(Number(l.id)) && l.field_source_type) fail(409, 'A line made from Field time or cost cannot be removed from an issued invoice');
    }
    for (const l of before) if (!keep.has(Number(l.id))) await db.run('DELETE FROM crm_document_lines WHERE id=? AND document_id=? AND workspace_id=?', [l.id, d.id, scope.workspaceId]);
    let pos = 0;
    for (const w of wanted) {
      if (w.id != null) {
        const old = byId.get(w.id);
        const repriced = BigInt(old.quantity_milli) !== w.quantity_milli || BigInt(old.unit_price_cents) !== w.unit_price_cents;
        await db.run(`UPDATE crm_document_lines SET position=?, description=?, unit=?, quantity_milli=?, unit_price_cents=?, taxable=?${repriced ? ', sub_total_cents=NULL' : ''} WHERE id=? AND document_id=? AND workspace_id=?`,
          [pos, w.description, w.unit, w.quantity_milli.toString(), w.unit_price_cents.toString(), w.taxable, w.id, d.id, scope.workspaceId]);
      } else {
        await db.run('INSERT INTO crm_document_lines (workspace_id, project_id, document_id, position, description, unit, quantity_milli, unit_price_cents, taxable, line_total_cents) VALUES (?,?,?,?,?,?,?,?,?,0)',
          [scope.workspaceId, scope.projectId, d.id, pos, w.description, w.unit, w.quantity_milli.toString(), w.unit_price_cents.toString(), w.taxable]);
      }
      pos++;
    }
    if (rate != null) await db.run('UPDATE crm_documents SET tax_rate_bp=?, tax_rate_id=NULL WHERE id=? AND workspace_id=?', [rate, d.id, scope.workspaceId]);
    const fresh = await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=?', [d.id, scope.workspaceId]);
    const t = await pay.recompute(db, fresh);
    const paid = big(d.paid_cents); const credited = big(d.credited_cents ?? 0);
    const status = statusAfterRevision({ total: t.total, paid, credited });
    if (!status) fail(409, `The new total ${pay.money(t.total)} is less than the ${pay.money(paid + credited)} already paid and credited. Nothing was changed. Keep the total at or above that, or issue a credit for the difference.`);
    const reqRows = await db.all("SELECT * FROM crm_payment_requests WHERE workspace_id=? AND document_id=? AND status<>'cancelled'", [scope.workspaceId, d.id]);
    if (reqRows.length) {
      const asked = resolveAmounts(reqRows, t.total).filter((r) => r.kind !== 'remainder').reduce((s, r) => s + BigInt(r.resolved_cents), 0n);
      if (asked > t.total) fail(409, `The payment requests on this invoice add up to ${pay.money(asked)}, more than the new total ${pay.money(t.total)}. Change the requests first.`);
    }
    await db.run('UPDATE crm_documents SET status=? WHERE id=? AND workspace_id=?', [status, d.id, scope.workspaceId]); // paid_cents and credited_cents are never written here
    await books.invoiceIssued(db, scope, d.id, { again: true }); // no-op until Books is live; else the invoice entry is restated (reversed and posted again), never double counted
    const after = await db.all('SELECT * FROM crm_document_lines WHERE document_id=? AND workspace_id=? ORDER BY position, id', [d.id, scope.workspaceId]);
    const no = Number((await db.get('SELECT COALESCE(MAX(revision_no),0)+1 AS n FROM crm_invoice_revisions WHERE document_id=? AND workspace_id=?', [d.id, scope.workspaceId])).n);
    await db.run(`INSERT INTO crm_invoice_revisions (workspace_id, project_id, document_id, revision_no, reason, status_before, status_after, paid_cents, credited_cents, total_before_cents, total_after_cents, tax_rate_before_bp, tax_rate_after_bp, lines_before, lines_after, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [scope.workspaceId, scope.projectId, d.id, no, reason, d.status, status, paid.toString(), credited.toString(), String(d.total_cents), t.total.toString(), d.tax_rate_bp, fresh.tax_rate_bp,
      JSON.stringify(before.map(snapLine)), JSON.stringify(after.map(snapLine)), scope.userId ?? null]);
    await activity(db, scope, 'invoice.revised', d.id, `${d.number}: ${pay.money(d.total_cents)} -> ${pay.money(t.total)}, ${pay.money(paid)} already paid. ${reason}`.slice(0, 480));
    if (status === 'paid' && d.status !== 'paid') {
      await emitEvent(db, scope, 'invoice', d.contact_id, { document_id: d.id, status: 'paid' });
      if (d.coupon_id) await (await import('./pay-store.js')).accrueCommission(db, scope, d);
      if (typeof db.after === 'function') db.after(async () => { await (await import('./pay-doc-recurring.js')).onInvoicePaid({ workspaceId: scope.workspaceId, projectId: scope.projectId, userId: null }, d.id); });
    }
    return { id: Number(d.id), status, revision_no: no, total_cents: Number(t.total), paid_cents: Number(paid), credited_cents: Number(credited), balance_cents: Number(t.total - paid - credited) };
  });
}
export async function listRevisions(scope, documentId) {
  return q('SELECT id, revision_no, reason, status_before, status_after, paid_cents, credited_cents, total_before_cents, total_after_cents, created_by, created_at FROM crm_invoice_revisions WHERE document_id=? AND workspace_id=? AND project_id=? ORDER BY revision_no DESC', [idOf(documentId, 'Document'), scope.workspaceId, scope.projectId]);
}

// ============================================================ reminders and the sent message (GHL-143)
export const REMINDER_KINDS = ['sent', 'before', 'on', 'after'];
export const REMINDER_CHANNELS = ['email', 'sms'];
export const REMINDER_VARS = ['first_name', 'invoice_number', 'amount', 'due_date', 'business', 'link'];
export const REMINDER_MAX = 20;
export const REMINDER_GRACE_DAYS = 3; // a reminder missed by a late sweep still goes out within this many days, then is skipped for good
export const KIND_LABELS = { sent: 'When the invoice is sent', before: 'Before the due date', on: 'On the due date', after: 'After the due date (overdue)' };
export const DEFAULT_REMINDER = {
  sent: { subject: 'Invoice {invoice_number} from {business}', body: 'Hello {first_name},\n\nInvoice {invoice_number} has a balance of {amount}, due {due_date}. View it here:\n{link}\n\nThank you,\n{business}', sms: '{first_name}, invoice {invoice_number} from {business}: {amount} due {due_date}. {link}' },
  before: { subject: 'Invoice {invoice_number} is due soon', body: 'Hello {first_name},\n\nA reminder that invoice {invoice_number} ({amount}) is due {due_date}. View it here:\n{link}\n\nThank you,\n{business}', sms: '{first_name}, invoice {invoice_number} ({amount}) is due {due_date}. {link}' },
  on: { subject: 'Invoice {invoice_number} is due today', body: 'Hello {first_name},\n\nInvoice {invoice_number} ({amount}) is due today. View it here:\n{link}\n\nThank you,\n{business}', sms: '{first_name}, invoice {invoice_number} ({amount}) is due today. {link}' },
  after: { subject: 'Invoice {invoice_number} is past due', body: 'Hello {first_name},\n\nInvoice {invoice_number} ({amount}) was due {due_date} and is still open. View it here:\n{link}\n\nThank you,\n{business}', sms: '{first_name}, invoice {invoice_number} ({amount}) was due {due_date} and is still open. {link}' },
};
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
// Pure. The day a rule fires for an invoice with this due date, or null (a rule that is not tied to a due date).
export function reminderDate(rule, dueDate) {
  const due = dayText(dueDate);
  if (!due || rule.kind === 'sent') return null;
  if (rule.kind === 'before') return addDays(due, -Number(rule.days));
  if (rule.kind === 'after') return addDays(due, Number(rule.days));
  return due;
}
// Pure. Whether the rule is due today: its day has come and is at most REMINDER_GRACE_DAYS ago.
export function reminderDue(rule, { dueDate, today }) {
  const at = reminderDate(rule, dueDate);
  if (!at) return false;
  return today >= at && today <= addDays(at, REMINDER_GRACE_DAYS);
}
export function cleanRule(input, editing = false) {
  const kind = REMINDER_KINDS.includes(input.kind) ? input.kind : fail(400, 'Choose sent, before, on or after');
  const channel = REMINDER_CHANNELS.includes(input.channel) ? input.channel : fail(400, 'Choose email or text');
  let days = 0;
  if (kind === 'before' || kind === 'after') {
    days = Number(input.days);
    if (!Number.isInteger(days) || days < 1 || days > 90) fail(400, 'Days is a whole number from 1 to 90');
  }
  const subject = channel === 'email' ? str(input.subject, { max: 200, min: 1, label: 'Subject' }) : '';
  const body = str(input.body, { max: channel === 'sms' ? 320 : 2000, min: 1, label: 'Message' });
  return { kind, channel, days, subject, body, enabled: input.enabled === undefined && !editing ? 1 : flag(input.enabled) }; // an unticked box on the edit form sends nothing: that is off
}
export async function listRules(scope) {
  return q('SELECT * FROM crm_pay_reminder_rules WHERE workspace_id=? AND project_id=? ORDER BY FIELD(kind,\'sent\',\'before\',\'on\',\'after\'), days, id', [scope.workspaceId, scope.projectId]);
}
export async function saveRule(scope, input) {
  const r = cleanRule(input, !!input.rule_id);
  return tx(async (db) => {
    if (input.rule_id) {
      const id = idOf(input.rule_id, 'Reminder');
      const x = await db.run('UPDATE crm_pay_reminder_rules SET kind=?, days=?, channel=?, subject=?, body=?, enabled=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [r.kind, r.days, r.channel, r.subject, r.body, r.enabled, id, scope.workspaceId, scope.projectId]);
      if (!x.affectedRows) fail(404, 'Reminder not found');
      return { id };
    }
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_pay_reminder_rules WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
    if (n >= REMINDER_MAX) fail(409, `Use up to ${REMINDER_MAX} reminders`);
    const ins = await db.run('INSERT INTO crm_pay_reminder_rules (workspace_id, project_id, kind, days, channel, subject, body, enabled, created_by) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, r.kind, r.days, r.channel, r.subject, r.body, r.enabled, scope.userId ?? null]);
    return { id: Number(ins.insertId) };
  });
}
export async function deleteRule(scope, input) {
  const x = await q('DELETE FROM crm_pay_reminder_rules WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.rule_id, 'Reminder'), scope.workspaceId, scope.projectId]);
  if (!x.affectedRows) fail(404, 'Reminder not found');
  return { deleted: true };
}
// Reminders off for one invoice (crm_documents.reminders_off, migration 172).
export async function setInvoiceReminders(scope, input) {
  const off = flag(input.reminders_off);
  const x = await q("UPDATE crm_documents SET reminders_off=? WHERE id=? AND workspace_id=? AND project_id=? AND kind='invoice'", [off, idOf(input.document_id, 'Invoice'), scope.workspaceId, scope.projectId]);
  if (!x.affectedRows) fail(404, 'Invoice not found');
  return { reminders_off: off };
}
async function businessName(scope) {
  const s = await one('SELECT business_name FROM crm_payment_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  if (s?.business_name) return s.business_name;
  return (await one('SELECT name FROM projects WHERE id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]))?.name || '';
}
// Writes one message for an invoice (a draft while sending is off). `rule` may be null: the built-in text for the kind is used.
async function messageFor(db, scope, d, contact, { kind, channel, rule }) {
  const base = DEFAULT_REMINDER[kind];
  const subject = rule?.subject || base.subject; const body = rule?.body || (channel === 'sms' ? base.sms : base.body);
  const balance = big(d.total_cents) - big(d.paid_cents) - big(d.credited_cents ?? 0);
  const link = await docLink(d, { run: (sql, a) => db.run(sql, a) });
  const vars = { first_name: String(contact.name || '').split(/\s+/)[0] || 'there', invoice_number: d.number || `#${d.id}`, amount: pay.money(balance), due_date: dayText(d.due_date) || 'on receipt', business: await businessName(scope), link };
  // The built-in invoice texts say "View it here"; when online payment is ready the same link also pays, so say so. A typed rule is left as written.
  const ready = !rule?.body && channel === 'email' && (await (await import('./online-pay.js')).publicStatus(scope, 'invoice')).ready;
  return queueMoneyMessage(db, scope, contact, { channel, subject: fill(subject, vars), body: fill(ready ? body.replace('View it here:', 'View it and pay online by card or bank here:') : body, vars) });
}
// Send one invoice by email, text or both. Needs confirm; the message is a blocked draft while Outbound email is off and a text is always a draft.
export async function sendInvoice(scope, input) {
  if (!flag(input.confirm)) fail(409, 'Sending an invoice to a customer needs confirm. Re-send with "confirm": true.');
  const channels = input.channel === 'both' ? ['email', 'sms'] : REMINDER_CHANNELS.includes(input.channel) ? [input.channel] : fail(400, 'Choose email, sms or both');
  return tx(async (db) => {
    const d = await pay.ownedDoc(db, scope, input.document_id, true);
    if (d.kind !== 'invoice') fail(400, 'Only an invoice is sent from here');
    if (['draft', 'void'].includes(d.status)) fail(409, d.status === 'draft' ? 'Issue the invoice first' : 'This invoice is void');
    const contact = await db.get('SELECT id, name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=?', [d.contact_id, scope.workspaceId]);
    if (!contact) fail(404, 'The invoice has no customer');
    const results = [];
    for (const channel of channels) {
      const rule = await db.get("SELECT * FROM crm_pay_reminder_rules WHERE workspace_id=? AND project_id=? AND kind='sent' AND channel=? AND enabled=1 ORDER BY id DESC LIMIT 1", [scope.workspaceId, scope.projectId, channel]);
      results.push({ channel, ...(await messageFor(db, scope, d, contact, { kind: 'sent', channel, rule })) });
    }
    await activity(db, scope, 'invoice.sent', d.id, `${d.number}: ${results.map((r) => `${r.channel} ${r.status}`).join(', ')}`);
    return { document_id: Number(d.id), results, drafted: results.every((r) => r.status === 'drafted' || r.status === 'skipped') };
  });
}
// The hourly pass (called from src/crm/pay-sweeps.js). Looks across every project that has an enabled rule, on purpose: it is the worker,
// not a request, so this one read carries no workspace filter (every read after it does).
const REMINDER_RULES_SQL = "SELECT * FROM crm_pay_reminder_rules WHERE enabled=1 AND kind<>'sent' ORDER BY id LIMIT 2000";
export async function runReminders(today = businessDay().date) {
  const rules = await q(REMINDER_RULES_SQL);
  let made = 0;
  const byProject = new Map();
  for (const r of rules) { const k = `${r.workspace_id}:${r.project_id}`; byProject.set(k, [...(byProject.get(k) || []), r]); }
  for (const list of byProject.values()) {
    const scope = { workspaceId: list[0].workspace_id, projectId: list[0].project_id, userId: null };
    const docs = await q("SELECT * FROM crm_documents WHERE workspace_id=? AND project_id=? AND kind='invoice' AND status IN ('issued','partial') AND due_date IS NOT NULL AND reminders_off=0 AND due_date >= DATE_SUB(?, INTERVAL 125 DAY) AND due_date <= DATE_ADD(?, INTERVAL 100 DAY) ORDER BY id LIMIT 1000", [scope.workspaceId, scope.projectId, today, today]);
    for (const d of docs) {
      for (const rule of list) {
        if (!reminderDue(rule, { dueDate: d.due_date, today })) continue;
        made += await tx(async (db) => {
          const claim = await db.run('INSERT IGNORE INTO crm_pay_reminder_log (document_id, rule_id, workspace_id, project_id, status) VALUES (?,?,?,?,?)', [d.id, rule.id, scope.workspaceId, scope.projectId, 'claimed']);
          if (!claim.affectedRows) return 0;
          const fresh = await db.get("SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND status IN ('issued','partial') AND reminders_off=0 FOR UPDATE", [d.id, scope.workspaceId]);
          const contact = fresh ? await db.get('SELECT id, name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=?', [fresh.contact_id, scope.workspaceId]) : null;
          if (!fresh || !contact) { await db.run("UPDATE crm_pay_reminder_log SET status='skipped' WHERE document_id=? AND rule_id=? AND workspace_id=?", [d.id, rule.id, scope.workspaceId]); return 0; }
          const m = await messageFor(db, scope, fresh, contact, { kind: rule.kind, channel: rule.channel, rule });
          await db.run('UPDATE crm_pay_reminder_log SET status=?, message_id=? WHERE document_id=? AND rule_id=? AND workspace_id=?', [m.status, m.message_id, d.id, rule.id, scope.workspaceId]);
          return m.message_id ? 1 : 0;
        });
      }
    }
  }
  return made;
}

// ============================================================ reads: one invoice, a contact's or a deal's money (GHL-147, D-A6-021)
export async function readInvoice(scope, id) {
  const d = await pay.readDocument(scope, id);
  const revisions = await listRevisions(scope, d.id);
  const { snapshot, ...rest } = d;
  return { ...rest, customer: snapshot?.customer || d.contact, revisions, lines: d.lines.map((l) => ({ id: Number(l.id), description: l.description, unit: l.unit, quantity_milli: Number(l.quantity_milli), unit_price_cents: Number(l.unit_price_cents), taxable: Number(l.taxable), line_total_cents: Number(l.line_total_cents), is_tip: Number(l.is_tip || 0) })) };
}
const DOC_COLS = 'd.id, d.kind, d.number, d.status, d.title, d.total_cents, d.paid_cents, d.credited_cents, d.issue_date, d.due_date, d.opportunity_id';
// Everything money-related for one contact (contactId) or one deal (dealId): invoices, estimates, payments and saved cards.
// Every query carries the workspace and project; the caller has already checked money.view and the contact or deal.
export async function paymentsFor(scope, { contactId = null, dealId = null }) {
  const where = dealId ? 'd.opportunity_id=?' : 'd.contact_id=?';
  const arg = dealId || contactId;
  if (!arg) fail(400, 'Choose a contact or a deal');
  // The same visibility gates the contact and deal pages use: an assigned-only login gets 404 for what it may not see.
  if (dealId) {
    const vis = await dealVisibilitySql(scope, 'o');
    if (!await one(`SELECT o.id FROM crm_opportunities o WHERE o.id=? AND o.workspace_id=? AND o.project_id=?${vis.sql}`, [idOf(dealId, 'Deal'), scope.workspaceId, scope.projectId, ...vis.args])) fail(404, 'Deal not found');
  } else await readContact(scope, idOf(contactId, 'Contact')); // 404 for a missing, deleted or not-yours contact
  const docs = await q(`SELECT ${DOC_COLS} FROM crm_documents d WHERE d.workspace_id=? AND d.project_id=? AND ${where} AND d.kind IN ('invoice','estimate','credit') AND d.status<>'draft' ORDER BY d.id DESC LIMIT 100`, [scope.workspaceId, scope.projectId, arg]);
  const drafts = await q(`SELECT ${DOC_COLS} FROM crm_documents d WHERE d.workspace_id=? AND d.project_id=? AND ${where} AND d.kind IN ('invoice','estimate') AND d.status='draft' ORDER BY d.id DESC LIMIT 20`, [scope.workspaceId, scope.projectId, arg]);
  const payments = await q(`SELECT p.id, p.document_id, p.amount_cents, p.method, p.received_on, p.reversal_of, d.number FROM crm_manual_payments p JOIN crm_documents d ON d.id=p.document_id AND d.workspace_id=p.workspace_id WHERE p.workspace_id=? AND p.project_id=? AND ${where} ORDER BY p.id DESC LIMIT 100`, [scope.workspaceId, scope.projectId, arg]);
  let cards = [];
  let cardContact = contactId;
  if (dealId) cardContact = (await one('SELECT contact_id FROM crm_opportunities WHERE id=? AND workspace_id=? AND project_id=?', [dealId, scope.workspaceId, scope.projectId]))?.contact_id || null;
  if (cardContact) cards = await q('SELECT id, brand, last4, exp_month, exp_year, is_default FROM crm_pay_methods WHERE workspace_id=? AND project_id=? AND contact_id=? AND removed_at IS NULL ORDER BY is_default DESC, id DESC LIMIT 20', [scope.workspaceId, scope.projectId, cardContact]);
  const invoices = docs.filter((d) => d.kind === 'invoice'); const estimates = docs.filter((d) => d.kind === 'estimate');
  const open = invoices.filter((d) => ['issued', 'partial'].includes(d.status)).reduce((s, d) => s + big(d.total_cents) - big(d.paid_cents) - big(d.credited_cents ?? 0), 0n);
  return { invoices, estimates, credits: docs.filter((d) => d.kind === 'credit'), drafts, payments, cards, open_cents: Number(open), paid_cents: Number(invoices.reduce((s, d) => s + big(d.paid_cents), 0n)) };
}

// ============================================================ charge while on the phone (D-A6-023)
// Staff presses a button on an open invoice: either a card the customer already saved (charged off session through the processor, the
// same call autopay uses), or the processor's own hosted card page, whose address staff read out, open on their screen or text to the
// customer. RankHub never receives, stores, logs or forwards a card number in either path. Both need online payments switched on
// (keys, the project switch and the server flag) and answer with the reason when they are not.
export async function phoneCharge(scope, input) {
  const online = await import('./online-pay.js');
  const mode = input.mode === 'saved' ? 'saved' : input.mode === 'form' ? 'form' : fail(400, 'Choose saved or form');
  if (!flag(input.confirm)) fail(409, 'Charging a customer needs confirm. Re-send with "confirm": true.');
  const requestKey = String(input.request_key || '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestKey)) fail(400, 'Missing payment key');
  const d = await one('SELECT id, kind, status FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.document_id, 'Invoice'), scope.workspaceId, scope.projectId]);
  if (!d) fail(404, 'Invoice not found');
  if (d.kind !== 'invoice' || !['issued', 'partial'].includes(d.status)) fail(409, 'Only an open invoice can be charged');
  if (mode === 'form') {
    const out = await online.startInvoicePayment(scope, { document_id: d.id, request_key: requestKey, amount: input.amount }, { channel: 'invoice', source: 'phone' });
    return { mode, url: out.url, transaction_id: out.transaction_id, amount_cents: out.amount_cents };
  }
  const cents = input.amount === undefined || input.amount === '' ? null : Number(pay.centsOf(input.amount, 'Amount'));
  const out = await online.chargeSavedCard(scope, { documentId: d.id, amountCents: cents, requestKey, methodId: input.method_id || null, source: 'phone' });
  if (!out.charged) fail(409, out.reason || 'The card was not charged');
  return { mode, charged: true, replay: !!out.replay, transaction_id: out.transaction_id };
}
