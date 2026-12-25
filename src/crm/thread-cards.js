// Activity cards shown inside a conversation thread (W2.1: GHL-044 invoice and do-not-disturb cards with actions, GHL-045 form
// answers). Read-only: each card is plain data (type, time, title, lines, links); the view escapes everything. A card is built
// only for the contact of a conversation the caller may already see, scoped by workspace_id and project_id.
import { q } from '../db.js';
import { permissionsFor } from '../field/team.js';
import { workspaceRestrictions, workspaceDisabled } from '../launch/feature-panel.js';
import { config } from '../config.js';
import { tx, fail, idOf } from './store.js';
import * as w31 from './calendar-w31.js'; // lane I: appointment notes (assigned-only aware)
import * as w32 from './calendar-w32.js'; // lane I: calendar access levels; lane B: keepReadable

function decimalAmount(cents) {
  const n = BigInt(cents ?? 0);
  const digits = (n < 0n ? -n : n).toString().padStart(3, '0');
  return (n < 0n ? '-' : '') + digits.slice(0, -2) + '.' + digits.slice(-2);
}

async function canChangeInvoice(scope) {
  const grants = await permissionsFor(scope);
  return grants.has('money.view') && grants.has('money.edit');
}

const parseJson = (v, dflt) => { try { return typeof v === 'string' ? JSON.parse(v) : (v ?? dflt); } catch { return dflt; } };
const when = (v) => (v ? new Date(v).getTime() : 0);

// Pure: one form submission -> answer lines, using the form's own question labels. Unknown keys keep their key as the label.
export function answerLines(fields, answers) {
  const labels = new Map((Array.isArray(fields) ? fields : []).map((f) => [String(f.key), String(f.label || f.key)]));
  const out = [];
  for (const [k, v] of Object.entries(answers && typeof answers === 'object' ? answers : {})) {
    const text = Array.isArray(v) ? v.join(', ') : typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v ?? '');
    if (text.trim()) out.push({ label: labels.get(k) || k, value: text.slice(0, 400) });
  }
  return out.slice(0, 30);
}

// Pure: cards newest last so they interleave with the messages by time.
export const sortCards = (cards) => [...cards].sort((a, b) => when(a.at) - when(b.at));

// Lane I (GHL-044): the lines of an invoice, shown inside the card. Only asked for with money.view; scoped like every other read.
// Shows up to 20 lines; a longer invoice ends with a "more lines" row, and the invoice's own subtotal, discount and tax rows (stored figures) follow.
const MAX_PEEK_LINES = 20;
async function invoiceDetail(scope, docId) {
  const rows = await q('SELECT description, quantity_milli, line_total_cents FROM crm_document_lines WHERE workspace_id=? AND project_id=? AND document_id=? ORDER BY position LIMIT ?', [scope.workspaceId, scope.projectId, docId, MAX_PEEK_LINES + 1]);
  const out = rows.slice(0, MAX_PEEK_LINES).map((r) => ({ label: `${String(r.description).slice(0, 120)} x ${Number(r.quantity_milli) / 1000}`, value: `$${decimalAmount(r.line_total_cents)}` }));
  if (rows.length > MAX_PEEK_LINES) out.push({ label: 'More lines', value: 'open the invoice to see them all' });
  const d = await q('SELECT subtotal_cents, discount_cents, tax_cents FROM crm_documents WHERE workspace_id=? AND project_id=? AND id=?', [scope.workspaceId, scope.projectId, docId]);
  const money = (c) => `$${decimalAmount(c)}`;
  if (d[0] && out.length) {
    if (Number(d[0].discount_cents)) out.push({ label: 'Discount', value: `-${money(d[0].discount_cents)}` });
    if (Number(d[0].tax_cents)) out.push({ label: 'Tax', value: money(d[0].tax_cents) });
  }
  return out;
}

// Lane I: appointment peek. Only appointments this person may already read on the Calendars page (calendar access and "own appointments only").
async function appointmentDetails(scope, appts, isAdmin) {
  const out = new Map();
  if (!appts.length) return out;
  const levels = await w32.levelsFor(scope, [...new Set(appts.map((a) => Number(a.calendar_id)))], isAdmin);
  const readable = await w32.filterAppointments(scope, appts, levels);
  const ids = readable.map((a) => Number(a.id));
  const notes = ids.length ? await w31.notesFor(scope, ids) : new Map(); // applies the assigned-only contact filter
  for (const a of readable) {
    const rows = [];
    if (a.notes) rows.push({ label: 'Booking note', value: String(a.notes).slice(0, 500) });
    const list = notes.get(Number(a.id)) || [];
    for (const n of list.slice(-3).reverse()) rows.push({ label: `${n.author || 'Note'}, ${String(n.created_at || '').slice(0, 10)}`, value: String(n.body || '').slice(0, 500) });
    if (list.length > 3) rows.push({ label: 'More notes', value: `${list.length - 3} older, open the calendar` });
    out.set(Number(a.id), rows);
  }
  return out;
}

export async function threadCards(scope, contact, { canMoney = false, peek = false, isAdmin = false, actions = false } = {}) {
  if (peek || actions) {
    const disabled = await workspaceRestrictions(scope.workspaceId);
    peek = peek && !disabled.has('crm_thread_card_peek');
    actions = actions && !disabled.has('crm_thread_card_actions');
  }
  const editInvoices = actions && canMoney && await canChangeInvoice(scope);
  const P = scope.projectId; const pq = `project=${P}`;
  const cards = [];
  const docs = await q("SELECT id, number, status, total_cents, paid_cents, credited_cents, due_date, created_at FROM crm_documents WHERE workspace_id=? AND project_id=? AND contact_id=? AND kind='invoice' ORDER BY id DESC LIMIT 5", [scope.workspaceId, P, contact.id]);
  for (const d of docs) {
    const lines = [`Status: ${d.status}`];
    if (canMoney) lines.push(`Total $${decimalAmount(d.total_cents)}, paid $${decimalAmount(d.paid_cents)}`);
    if (d.due_date) lines.push(`Due ${new Date(d.due_date).toISOString().slice(0, 10)}`);
    const detail = peek && canMoney ? await invoiceDetail(scope, d.id) : [];
    // Batch R2 GHL-044: in-thread actions (CRM_THREAD_CARD_ACTIONS). Invoice actions need money rights, like the amounts.
    const acts = [];
    if (editInvoices && ['issued', 'partial'].includes(d.status)) {
      if (Number(d.total_cents) - Number(d.paid_cents) - Number(d.credited_cents || 0) > 0) acts.push({ action: 'card-invoice-paid', label: 'Mark paid', id: Number(d.id) });
      acts.push({ action: 'card-invoice-send', label: 'Send again', id: Number(d.id) });
    }
    cards.push({ type: 'invoice', ...(peek ? { detail } : {}), ...(acts.length ? { actions: acts } : {}), at: d.created_at, title: `Invoice ${d.number || `#${d.id}`}`, lines,
      links: canMoney ? [{ label: 'Open invoice', href: `/crm/payments?${pq}&tab=invoices&doc=${d.id}` }, ...(d.status === 'draft' ? [{ label: 'Send invoice', href: `/crm/payments?${pq}&tab=invoices&doc=${d.id}#send` }] : [])] : [] });
  }
  if (canMoney && !docs.length) cards.push({ type: 'invoice-new', at: null, title: 'No invoice yet', lines: [], links: [{ label: 'New invoice', href: `/crm/payments?${pq}&tab=invoices&add=1&contact_id=${contact.id}` }] });
  const dnd = await q("SELECT a.action, a.detail, a.created_at, COALESCE(u.name, u.email) AS who FROM crm_activity a LEFT JOIN users u ON u.id=a.actor_id AND u.workspace_id=a.workspace_id WHERE a.workspace_id=? AND a.project_id=? AND a.entity_id=? AND a.action IN ('consent.recorded','consent.unsubscribed') ORDER BY a.id DESC LIMIT 5", [scope.workspaceId, P, contact.id]);
  for (const a of dnd) cards.push({ type: 'dnd', at: a.created_at, title: a.action === 'consent.unsubscribed' ? 'Unsubscribed' : 'Do not disturb / consent changed', lines: [String(a.detail || ''), `By ${a.who || 'the contact (link in an email)'}`], links: [{ label: 'Edit consent', href: '#cs-consent' }] });
  const subs = await q(`SELECT s.id, s.created_at, s.answers, f.title, f.fields FROM crm_submissions s JOIN crm_forms f ON f.id=s.form_id AND f.workspace_id=s.workspace_id
    WHERE s.workspace_id=? AND s.project_id=? AND s.contact_id=? ORDER BY s.id DESC LIMIT 5`, [scope.workspaceId, P, contact.id]);
  for (const s of subs) cards.push({ type: 'form', at: s.created_at, title: `Form: ${s.title}`, answers: answerLines(parseJson(s.fields, []), parseJson(s.answers, {})), lines: [], links: [{ label: 'Open contact', href: `/crm/contacts?${pq}&contact=${contact.id}` }] });
  const APPT_SQL = "SELECT id, calendar_id, assigned_user_id, title, notes, start_ms, status, created_at FROM crm_appointments WHERE workspace_id=? AND project_id=? AND contact_id=? AND status<>'cancelled' ORDER BY start_ms DESC LIMIT ";
  const appts = config.crm?.calendarAccessAll === true // lane B D-A2-032: only appointments this person may read on their calendars
    ? (await w32.keepReadable(scope, await q(APPT_SQL + '50', [scope.workspaceId, P, contact.id]))).slice(0, 3)
    : await q(APPT_SQL + '3', [scope.workspaceId, P, contact.id]);
  const apptDetail = peek ? await appointmentDetails(scope, appts, isAdmin) : new Map();
  for (const a of appts) cards.push({ type: 'appointment', ...(peek ? { detail: apptDetail.get(Number(a.id)) || [] } : {}),
    ...(actions ? { actions: [{ action: 'card-appt-reschedule', label: 'Reschedule', id: Number(a.id), needs: 'datetime' }, { action: 'card-appt-cancel', label: 'Cancel appointment', id: Number(a.id) }] } : {}),
    at: a.created_at, title: `Appointment: ${a.title}`, lines: [`${new Date(Number(a.start_ms)).toISOString().slice(0, 16).replace('T', ' ')} UTC, ${a.status}`], links: [{ label: 'Open calendar', href: `/crm/calendars?${pq}` }, { label: 'Book another', href: `/crm/contacts?${pq}&contact=${contact.id}#book` }] });
  return sortCards(cards);
}

// Batch R2 GHL-044: run one card action. Every path re-checks the row in scope and goes through the same functions the
// Payments and Calendars pages use, so gates (issue state, slot conflicts, consent, the outbound-email switch) all hold.
export async function cardAction(scope, input) {
  if (!config.crm?.threadCardActions) fail(403, 'Card actions are off on this server (CRM_THREAD_CARD_ACTIONS is not set)');
  if (await workspaceDisabled(scope.workspaceId, 'crm_thread_card_actions')) fail(403, 'Conversation actions are off for this workspace.');
  const kind = String(input.card_action || '');
  if (kind === 'card-invoice-paid' || kind === 'card-invoice-send') {
    if (!await canChangeInvoice(scope)) fail(403, 'Changing an invoice needs financial editing access.');
    const docId = idOf(input.card_id, 'Invoice');
    const d = await q('SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=? AND kind=\'invoice\'', [docId, scope.workspaceId, scope.projectId]);
    if (!d[0]) fail(404, 'Invoice not found');
    if (kind === 'card-invoice-paid') {
      const balance = Number(d[0].total_cents) - Number(d[0].paid_cents) - Number(d[0].credited_cents || 0);
      if (balance <= 0) fail(409, 'This invoice has no balance');
      const { recordPayment } = await import('./payments.js');
      const { uuidFrom } = await import('./processor/index.js');
      return recordPayment(scope, { document_id: docId, amount: decimalAmount(balance), method: 'other', reference: 'Marked paid from the conversation', request_key: uuidFrom(`card-paid:${docId}:${Number(d[0].paid_cents)}`) });
    }
    // Send again: the same compose + guarded queue the workflow Send Invoice step uses (a blocked draft while email is off).
    const contact = await q('SELECT id, name, email FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [d[0].contact_id, scope.workspaceId, scope.projectId]);
    if (!contact[0]) fail(404, 'Contact not found');
    const { composeDocEmail, docLink } = await import('./doc-email.js');
    const { queueMoneyMessage } = await import('./pay-messages.js');
    return tx(async (db) => {
      const biz = await db.get('SELECT business_name FROM crm_payment_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
      const mail = composeDocEmail({ kind: 'send_invoice', doc: d[0], contact: contact[0], business: biz?.business_name || '', link: await docLink(d[0], { run: (sql, args) => db.run(sql, args) }) });
      return queueMoneyMessage(db, scope, contact[0], { channel: 'email', subject: mail.subject, body: mail.text });
    });
  }
  if (kind === 'card-appt-cancel') {
    const { setAppointmentStatus } = await import('./calendar.js');
    return setAppointmentStatus(scope, { appointment_id: idOf(input.card_id, 'Appointment'), status: 'cancelled' });
  }
  if (kind === 'card-appt-reschedule') {
    const apptId = idOf(input.card_id, 'Appointment');
    const a = await q('SELECT start_ms FROM crm_appointments WHERE id=? AND workspace_id=? AND project_id=?', [apptId, scope.workspaceId, scope.projectId]);
    if (!a[0]) fail(404, 'Appointment not found');
    const start = Date.parse(String(input.new_start || ''));
    if (!Number.isFinite(start)) fail(400, 'Pick the new date and time');
    const { rescheduleAppointment } = await import('./calendar.js');
    return rescheduleAppointment(scope, { appointment_id: apptId, start_at: new Date(start).toISOString(), expected_start_at: new Date(Number(a[0].start_ms)).toISOString() });
  }
  fail(400, 'Unknown card action');
}
