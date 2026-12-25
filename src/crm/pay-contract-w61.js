// W6.1 D-A6-011: one-time and recurring products inside contracts. A contract template (or a draft contract) carries a short list of
// catalog products with a price each; making a contract copies the template's list onto it. When the contract is SIGNED, an invoice
// for those products is made and issued, so the customer can pay it at once; paying it starts a subscription for each recurring price
// through the path that already exists for recurring invoice lines (src/crm/pay-doc-recurring.js: it needs online payments on and a
// saved card, and a line that cannot start says why and can be retried from the Subscriptions tab). Signing never fails because of
// billing: a problem is written to the contract's billing_note and the invoice is made by hand.
// The list is read with the contract's own workspace and project on every query.
import { q, one } from '../db.js';
import { tx, fail, idOf } from './store.js';
import * as pay from './payments.js';
import { businessDay } from '../field/store.js';

export const ITEM_MAX = 10;
const OWNERS = ['template', 'contract'];

export async function listItems(scope, ownerKind, ownerId) {
  if (!OWNERS.includes(ownerKind)) fail(400, 'Choose template or contract');
  return q(`SELECT i.id, i.position, i.product_id, i.price_id, i.quantity_milli, p.name AS product_name, cp.label AS price_label, cp.kind AS price_kind, cp.amount_cents, cp.interval_unit, cp.interval_count
    FROM crm_contract_items i JOIN crm_products p ON p.id=i.product_id AND p.workspace_id=i.workspace_id
    LEFT JOIN crm_prices cp ON cp.id=i.price_id AND cp.workspace_id=i.workspace_id
    WHERE i.workspace_id=? AND i.project_id=? AND i.owner_kind=? AND i.owner_id=? ORDER BY i.position, i.id`, [scope.workspaceId, scope.projectId, ownerKind, idOf(ownerId, 'Owner')]);
}
function rows(input) {
  let raw = input.items;
  if (typeof raw === 'string') { try { raw = JSON.parse(raw || '[]'); } catch { fail(400, 'Items must be valid JSON'); } }
  if (!Array.isArray(raw)) {
    raw = [];
    for (let i = 0; i < ITEM_MAX; i++) if (input[`item_product_${i}`]) raw.push({ product_id: input[`item_product_${i}`], price_id: input[`item_price_${i}`], quantity: input[`item_qty_${i}`] });
  }
  if (raw.length > ITEM_MAX) fail(400, `Use up to ${ITEM_MAX} products on one contract`);
  return raw;
}
// Replaces the list on a template (owner/admin; the page gates it) or on a DRAFT contract. A blank list clears it.
export async function saveItems(scope, input) {
  const raw = rows(input);
  const ownerKind = input.template_id ? 'template' : input.contract_id ? 'contract' : fail(400, 'Choose a template or a contract');
  return tx(async (db) => {
    let ownerId;
    if (ownerKind === 'template') {
      const t = await db.get('SELECT id FROM crm_contract_templates WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL FOR UPDATE', [idOf(input.template_id, 'Template'), scope.workspaceId, scope.projectId]);
      if (!t) fail(404, 'Template not found');
      ownerId = t.id;
    } else {
      const k = await db.get('SELECT id, status FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.contract_id, 'Contract'), scope.workspaceId, scope.projectId]);
      if (!k) fail(404, 'Contract not found');
      if (k.status !== 'draft') fail(409, 'Only a draft contract can change its products');
      ownerId = k.id;
    }
    const clean = [];
    for (const [i, r] of raw.entries()) {
      const p = await db.get('SELECT id FROM crm_products WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(r.product_id, `Product ${i + 1}`), scope.workspaceId, scope.projectId]);
      if (!p) fail(404, `Product ${i + 1} was not found`);
      let priceId = null; let recurring = false;
      if (r.price_id) {
        const cp = await db.get('SELECT id, kind FROM crm_prices WHERE id=? AND workspace_id=? AND project_id=? AND product_id=? AND archived_at IS NULL', [idOf(r.price_id, `Price ${i + 1}`), scope.workspaceId, scope.projectId, p.id]);
        if (!cp) fail(404, `Price ${i + 1} was not found for that product`);
        priceId = cp.id; recurring = cp.kind === 'recurring';
      }
      const qty = pay.milliOf(r.quantity ?? '1');
      if (recurring && qty % 1000n !== 0n) fail(400, 'A recurring product needs a whole quantity');
      clean.push({ productId: p.id, priceId, qty });
    }
    await db.run('DELETE FROM crm_contract_items WHERE workspace_id=? AND project_id=? AND owner_kind=? AND owner_id=?', [scope.workspaceId, scope.projectId, ownerKind, ownerId]);
    for (const [i, c] of clean.entries()) {
      await db.run('INSERT INTO crm_contract_items (workspace_id, project_id, owner_kind, owner_id, position, product_id, price_id, quantity_milli) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, ownerKind, ownerId, i, c.productId, c.priceId, c.qty.toString()]);
    }
    return { owner_kind: ownerKind, owner_id: Number(ownerId), items: clean.length };
  });
}
// Called by makeContract inside its transaction: the new contract starts with its template's products.
export async function copyTemplateItems(db, scope, templateId, contractId) {
  const items = await db.all("SELECT position, product_id, price_id, quantity_milli FROM crm_contract_items WHERE workspace_id=? AND project_id=? AND owner_kind='template' AND owner_id=? ORDER BY position, id", [scope.workspaceId, scope.projectId, templateId]);
  for (const i of items) await db.run("INSERT INTO crm_contract_items (workspace_id, project_id, owner_kind, owner_id, position, product_id, price_id, quantity_milli) VALUES (?,?,'contract',?,?,?,?,?)", [scope.workspaceId, scope.projectId, contractId, i.position, i.product_id, i.price_id, i.quantity_milli]);
  return items.length;
}
const note = (contractId, scope, text) => q('UPDATE crm_contracts SET billing_note=? WHERE id=? AND workspace_id=? AND project_id=?', [String(text).slice(0, 300), contractId, scope.workspaceId, scope.projectId]);
// Called once a contract is signed. Returns { invoice_id } or { note }. Never throws.
export async function onContractSigned(scope, contractId) {
  try {
    const k = await one('SELECT id, title, contact_id, status, invoice_id FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=?', [contractId, scope.workspaceId, scope.projectId]);
    if (!k || k.status !== 'signed') return { note: 'not signed' };
    const items = await listItems(scope, 'contract', k.id);
    if (!items.length) return { note: 'no products on this contract' };
    if (k.invoice_id) return { invoice_id: Number(k.invoice_id), replay: true };
    if (!k.contact_id) { await note(k.id, scope, 'The contract has no customer, so no invoice was made. Make it by hand.'); return { note: 'no customer' }; }
    const actor = { workspaceId: scope.workspaceId, projectId: scope.projectId, userId: null };
    const doc = await pay.createDocument(actor, { kind: 'invoice', contact_id: k.contact_id, title: `Contract: ${k.title}`.slice(0, 160), tax_options: '1' }); // W6.3: the project's tax options apply
    for (const i of items) await pay.addLine(actor, { document_id: doc.id, product_id: i.product_id, ...(i.price_id ? { price_id: i.price_id } : {}), quantity: String(Number(i.quantity_milli) / 1000) });
    await pay.finalize(actor, { document_id: doc.id });
    await q('UPDATE crm_documents SET due_date=? WHERE id=? AND workspace_id=? AND project_id=? AND due_date IS NULL', [businessDay().date, doc.id, scope.workspaceId, scope.projectId]);
    await q('UPDATE crm_contracts SET invoice_id=?, billing_note=? WHERE id=? AND workspace_id=? AND project_id=?', [doc.id, 'Invoice made and issued when the contract was signed. Paying it starts any recurring products.', k.id, scope.workspaceId, scope.projectId]);
    return { invoice_id: Number(doc.id) };
  } catch (e) {
    try { await note(contractId, scope, `No invoice was made: ${e.message}`); } catch { /* the contract stays signed either way */ }
    return { note: String(e.message || e).slice(0, 200) };
  }
}
