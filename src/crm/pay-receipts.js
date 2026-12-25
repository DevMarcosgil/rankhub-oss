// The receipt for an invoice that was paid online (Lane 1, migration 330 settings). Called inside the payment transaction right after the
// money is recorded. The message obeys the Receipts switch and the "Payment received" notification in Payments > Settings, and it goes
// through queueMoneyMessage like every customer message: a blocked draft while outbound email is off. Never charges anything.
import { money } from './payments.js';
import { queueMoneyMessage } from './pay-messages.js';
import { customerMessage, taxLine, teamAlert, getPrefs } from './pay-prefs.js';

export async function invoiceReceipt(db, scope, t, doc) {
  const contact = await db.get('SELECT id, name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=?', [doc.contact_id, scope.workspaceId]);
  const biz = await db.get('SELECT business_name FROM crm_payment_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  await teamAlert(db, scope, 'invoice_paid', { title: `Invoice ${doc.number} paid online`, body: `${contact?.name || 'A customer'} paid ${money(t.amount_cents)}`, url: `/crm/payments?project=${scope.projectId}&tab=invoices&doc=${doc.id}` });
  if (!contact) return null;
  const prefs = await getPrefs(scope, db);
  const first = String(contact.name).split(/\s+/)[0] || 'there';
  const business = biz?.business_name || 'Our team';
  const tl = taxLine(prefs, Number(doc.tax_cents) > 0 ? money(doc.tax_cents) : '');
  const m = await customerMessage(db, scope, 'payment_received', { first_name: first, invoice_number: doc.number, amount: money(t.amount_cents), business, tax_line: tl },
    { subject: `Receipt for invoice ${doc.number}`, body: `Hello ${first},\n\nWe received your payment of ${money(t.amount_cents)} for invoice ${doc.number}.${tl ? ` ${tl}` : ''}\n\nThank you,\n${business}` });
  if (!m) return null;
  return queueMoneyMessage(db, scope, contact, { channel: 'email', subject: m.subject, body: m.body });
}
