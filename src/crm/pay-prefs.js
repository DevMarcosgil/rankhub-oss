// Payment preferences (Lane 1 of the GHL parity plan; migration 330): receipts, the text of each customer notification, who on the
// team hears about payment events, and how tax is worded. Nothing here sends mail by itself. A customer message still goes through
// queueMoneyMessage (src/crm/pay-messages.js), so it is a blocked draft while outbound email is off. A team alert is an ordinary
// in-app notification (src/crm/notifications.js), so each person's own bell and email switches still apply.
//
// Tax wording
//   separate  "Tax: $5.00" as its own line (the default, what the documents already do)
//   included  "Includes tax of $5.00" (the total is the same; only the wording changes)
// Totals are never changed by a setting on this page. Pricing stays in src/crm/order-math.js.
import { q, one } from '../db.js';
import { fail, str } from './store.js';
import { notify, managers } from './notifications.js';

const flag = (v) => (['1', 'true', 'on', 'yes', true, 1].includes(v) ? 1 : 0);
export const TAX_DISPLAYS = ['separate', 'included'];
// The customer messages RankHub writes today. `receipt` events obey the master Receipts switch as well as their own.
export const CUSTOMER_EVENTS = [
  { key: 'payment_received', label: 'Payment received on an invoice', receipt: true, vars: ['first_name', 'invoice_number', 'amount', 'business', 'tax_line'],
    subject: 'Receipt for invoice {invoice_number}',
    body: 'Hello {first_name},\n\nWe received your payment of {amount} for invoice {invoice_number}. {tax_line}\n\nThank you,\n{business}' },
  { key: 'order_confirmed', label: 'Order confirmed', receipt: true, vars: ['first_name', 'order_number', 'amount', 'business', 'items', 'tax_line'],
    subject: 'Order {order_number} confirmed',
    body: 'Hello {first_name},\n\nThank you for your order {order_number} with {business}. We received your payment of {amount}.\n\n{items}\n\n{tax_line}' },
  { key: 'order_fulfilled', label: 'Order shipped or ready for pickup', receipt: false, vars: ['first_name', 'order_number', 'status_phrase', 'status_sentence', 'tracking_line'],
    subject: 'Order {order_number} {status_phrase}',
    body: 'Hello {first_name},\n\nYour order {order_number} {status_sentence}{tracking_line}' },
  { key: 'gift_card', label: 'Gift card sent', receipt: false, vars: ['first_name', 'amount', 'code'],
    subject: 'You have a gift card',
    body: 'Hello {first_name},\n\nYou received a gift card worth {amount}.\n\nYour code: {code}\n\nGive this code when you pay.' },
  { key: 'text_to_pay', label: 'Pay link sent', receipt: false, vars: ['first_name', 'invoice_number', 'amount', 'url', 'business'],
    subject: 'Pay invoice {invoice_number}',
    body: 'Hello {first_name},\n\nInvoice {invoice_number} has a balance of {amount}. You can pay it securely here:\n{url}\n\nThank you,\n{business}' },
];
export const CUSTOMER_EVENT_KEYS = CUSTOMER_EVENTS.map((e) => e.key);
export const TEAM_EVENTS = [['order_paid', 'An order is paid'], ['invoice_paid', 'An invoice is paid online'], ['refund', 'A payment is refunded'], ['abandoned', 'A checkout is abandoned']];
export const TEAM_EVENT_KEYS = TEAM_EVENTS.map(([k]) => k);
const DEFAULTS = { receipts_enabled: 1, receipt_footer: '', tax_display: 'separate', team_user_ids: '', team_events: 'order_paid,refund,abandoned' };

// db is optional: pass a transaction handle to read inside it.
export async function getPrefs(scope, db = null) {
  const sql = 'SELECT * FROM crm_pay_prefs WHERE project_id=? AND workspace_id=?';
  const row = db ? await db.get(sql, [scope.projectId, scope.workspaceId]) : await one(sql, [scope.projectId, scope.workspaceId]);
  return { ...DEFAULTS, ...(row || {}), team_user_ids: String((row || DEFAULTS).team_user_ids || ''), team_events: String((row || DEFAULTS).team_events ?? DEFAULTS.team_events) };
}
export async function savePrefs(scope, input) {
  const taxDisplay = TAX_DISPLAYS.includes(input.tax_display) ? input.tax_display : fail(400, 'Show tax as separate or included');
  const footer = str(input.receipt_footer, { max: 500, label: 'Receipt footer' });
  await q(`INSERT INTO crm_pay_prefs (project_id, workspace_id, receipts_enabled, receipt_footer, tax_display) VALUES (?,?,?,?,?)
    ON DUPLICATE KEY UPDATE receipts_enabled=VALUES(receipts_enabled), receipt_footer=VALUES(receipt_footer), tax_display=VALUES(tax_display), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.projectId, scope.workspaceId, flag(input.receipts_enabled), footer, taxDisplay]);
  return { saved: true, receipts_enabled: flag(input.receipts_enabled), tax_display: taxDisplay };
}
export async function listTemplates(scope) {
  const rows = await q('SELECT event, enabled, subject, body FROM crm_pay_notify_templates WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  const by = new Map(rows.map((r) => [r.event, r]));
  return CUSTOMER_EVENTS.map((e) => {
    const r = by.get(e.key);
    return { ...e, enabled: r ? Number(r.enabled) === 1 : true, custom_subject: r?.subject || '', custom_body: r?.body || '' };
  });
}
export async function saveTemplate(scope, input) {
  const event = CUSTOMER_EVENT_KEYS.includes(input.event) ? input.event : fail(400, 'Unknown notification');
  const subject = str(input.subject, { max: 200, label: 'Subject' });
  const body = str(input.body, { max: 4000, label: 'Message' });
  await q(`INSERT INTO crm_pay_notify_templates (workspace_id, project_id, event, enabled, subject, body) VALUES (?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE enabled=VALUES(enabled), subject=VALUES(subject), body=VALUES(body), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.workspaceId, scope.projectId, event, flag(input.enabled), subject, body]);
  return { event, enabled: flag(input.enabled) };
}
// People on this workspace who can be told. Deactivated users are left out.
export async function teamChoices(scope) {
  return q("SELECT id, name, email, role FROM users WHERE workspace_id=? AND deactivated_at IS NULL ORDER BY (role IN ('owner','admin')) DESC, id LIMIT 200", [scope.workspaceId]);
}
export async function saveTeamNotify(scope, input) {
  const ids = [...new Set((Array.isArray(input.user_ids) ? input.user_ids : String(input.user_ids ?? '').split(/[\s,]+/)).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  const valid = ids.length ? (await q(`SELECT id FROM users WHERE workspace_id=? AND deactivated_at IS NULL AND id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, [scope.workspaceId, ...ids])).map((r) => Number(r.id)) : [];
  if (ids.length !== valid.length) fail(400, 'Pick people who are on this workspace');
  const events = [...new Set((Array.isArray(input.events) ? input.events : String(input.events ?? '').split(/[\s,]+/)).filter((e) => TEAM_EVENT_KEYS.includes(e)))];
  await q(`INSERT INTO crm_pay_prefs (project_id, workspace_id, team_user_ids, team_events) VALUES (?,?,?,?)
    ON DUPLICATE KEY UPDATE team_user_ids=VALUES(team_user_ids), team_events=VALUES(team_events), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.projectId, scope.workspaceId, valid.join(','), events.join(',')]);
  return { saved: true, user_ids: valid, events };
}

// ------------------------------------------------------------------------------------------------ using the settings
// Fills {name} markers from vars. A marker with no value becomes empty; nothing else in the text is touched. Plain text only.
export function fill(text, vars) {
  return String(text ?? '').replace(/\{([a-z_]+)\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
}
// "Tax: $5.00" or "Includes tax of $5.00" (empty when the document has no tax).
export function taxLine(prefs, taxText) {
  if (!taxText) return '';
  return prefs.tax_display === 'included' ? `Includes tax of ${taxText}.` : `Tax: ${taxText}.`;
}
// The subject and body of a customer message, or null when the owner switched it off. `builtin` is the text RankHub used before
// this setting existed; it is used unless a custom message is saved. A receipt gets the footer.
export async function customerMessage(db, scope, event, vars, builtin) {
  const def = CUSTOMER_EVENTS.find((e) => e.key === event);
  if (!def) throw new Error(`Unknown notification ${event}`);
  const prefs = await getPrefs(scope, db);
  if (def.receipt && !Number(prefs.receipts_enabled)) return null;
  const row = await db.get('SELECT enabled, subject, body FROM crm_pay_notify_templates WHERE project_id=? AND event=? AND workspace_id=?', [scope.projectId, event, scope.workspaceId]);
  if (row && !Number(row.enabled)) return null;
  const all = { ...vars, tax_line: vars.tax_line ?? '' };
  const subject = row?.subject ? fill(row.subject, all) : builtin.subject;
  let body = row?.body ? fill(row.body, all) : builtin.body;
  if (def.receipt && prefs.receipt_footer) body = `${body}\n\n${prefs.receipt_footer}`;
  return { subject: subject.slice(0, 200), body: body.slice(0, 10000), prefs };
}
// Tell the chosen team members (or the owners and admins when nobody is chosen) that a payment event happened. Never throws: an
// alert must not undo the payment that caused it.
export async function teamAlert(db, scope, event, { title, body = '', url = '' }) {
  try {
    const prefs = await getPrefs(scope, db);
    if (!String(prefs.team_events).split(',').includes(event)) return 0;
    const chosen = String(prefs.team_user_ids).split(',').map(Number).filter((n) => n > 0);
    const ids = chosen.length ? chosen : await managers(scope.workspaceId, db);
    const r = await notify(scope, ids, { kind: 'workflow_notification', title, body, url }, db ? { db } : {});
    return r.notified;
  } catch (e) { console.error(`team alert ${event} failed:`, e.message); return 0; }
}
