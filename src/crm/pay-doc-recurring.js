// Recurring products in documents (GHL parity wave 2, lane 17; migration 315). A catalog price that is recurring can already be a line on
// an invoice (lane 6). This is what happens when that invoice is PAID: the first period is the invoice itself, so a subscription for the
// same price starts with a trial that ends when the next period begins, and the processor bills every period after that (src/crm/
// pay-subscriptions.js). It needs online payment on and a saved card for the customer; if either is missing the line is marked failed with
// the reason and a person can retry from the Subscriptions tab once the card is saved. One row per document line (crm_doc_recurring), so a
// repeated run never starts a second subscription.
import { q, one } from '../db.js';
import { fail, idOf } from './store.js';
import { createSubscription } from './pay-subscriptions.js';
import { uuidFrom } from './processor/index.js';
import { addInterval } from './pay-math.js';
import { businessDay } from '../field/store.js';

export async function onInvoicePaid(scope, documentId) {
  const lines = await q("SELECT l.id, l.quantity_milli, l.price_id, d.contact_id, p.interval_unit, p.interval_count FROM crm_document_lines l JOIN crm_prices p ON p.id=l.price_id AND p.workspace_id=l.workspace_id JOIN crm_documents d ON d.id=l.document_id AND d.workspace_id=l.workspace_id WHERE l.document_id=? AND l.workspace_id=? AND d.kind='invoice' AND d.status='paid' AND p.kind='recurring'", [documentId, scope.workspaceId]);
  const out = [];
  for (const l of lines) {
    await q('INSERT IGNORE INTO crm_doc_recurring (workspace_id, project_id, document_id, line_id) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, documentId, l.id]);
    const row = await one('SELECT * FROM crm_doc_recurring WHERE line_id=? AND workspace_id=?', [l.id, scope.workspaceId]);
    if (row.status === 'started') continue;
    try {
      const qty = Number(l.quantity_milli) / 1000;
      if (!Number.isInteger(qty) || qty < 1) fail(409, 'A recurring line needs a whole quantity');
      const today = businessDay().date;
      const next = l.interval_unit === 'year' ? addInterval(today, 'month', 12 * Number(l.interval_count)) : addInterval(today, l.interval_unit, Number(l.interval_count));
      const trial = Math.min(365, Math.max(1, Math.round((Date.parse(`${next}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000)));
      const sub = await createSubscription({ ...scope, userId: null }, { contact_id: l.contact_id, price_id: l.price_id, quantity: qty, trial_days: trial, request_key: uuidFrom(`docrec:${l.id}`) });
      await q("UPDATE crm_doc_recurring SET status='started', subscription_id=?, note='' WHERE line_id=? AND workspace_id=?", [sub.subscription_id, l.id, scope.workspaceId]);
      out.push({ line_id: Number(l.id), started: true });
    } catch (e) {
      await q("UPDATE crm_doc_recurring SET status='failed', note=? WHERE line_id=? AND workspace_id=?", [String(e.message).slice(0, 300), l.id, scope.workspaceId]);
      out.push({ line_id: Number(l.id), started: false, reason: e.message });
    }
  }
  return out;
}
export async function retry(scope, input) {
  const id = idOf(input.document_id, 'Invoice');
  const d = await one('SELECT id FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!d) fail(404, 'Invoice not found');
  await q("UPDATE crm_doc_recurring SET status='pending' WHERE document_id=? AND workspace_id=? AND status='failed'", [id, scope.workspaceId]);
  return { results: await onInvoicePaid(scope, id) };
}
export async function listDocRecurring(scope) {
  return q('SELECT r.*, d.number AS document_number, c.name AS contact_name FROM crm_doc_recurring r JOIN crm_documents d ON d.id=r.document_id AND d.workspace_id=r.workspace_id LEFT JOIN crm_contacts c ON c.id=d.contact_id AND c.workspace_id=d.workspace_id WHERE r.workspace_id=? AND r.project_id=? ORDER BY r.id DESC LIMIT 200', [scope.workspaceId, scope.projectId]);
}
