// src/crm/invoice-lines.js — invoice lines priced from cost and profit (Roofr re-audit row RF-11, lane D, migration 325).
// A line carries its unit cost, quantity and profit; the document's profit_type says whether profit is a margin
// (price = cost / (1 - margin)) or a markup (price = cost x (1 + markup)). Every figure is an integer: cents, quantity
// in hundredths (quantity_centi, stored as quantity_milli x 10), basis points. Half-up rounding on BigInt.
//   observed: cost 3800 x quantity 8400 (84.00) at margin 3000 bp -> sub_total 456000 ($4,560.00)
// Lines without a cost (sub_total_cents NULL) keep the older quantity x unit price rule, so invoices made from an
// estimate, a proposal, a template or a product still read and total exactly as before.
// The document-level pieces live here too: a named discount by percent or value, the adjusted subtotal override, memo
// and footer, and the item search over both catalogs (Field catalog items with a cost, CRM products with a list price).
// payments.js calls the pure helpers from recompute; the writers here call payments.js by dynamic import (no cycle).
import { q } from '../db.js';
import { calculatePlatformFeeLine, getInvoiceFeePolicy } from '../field/roofr-invoice-fee.js';
import { documentOffice, requireProductOffice } from './product-locations.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { inclusiveTax } from './tax-w63.js'; // W6.3: prices that include tax

export const PROFIT_TYPES = ['margin', 'markup'];
export const DISCOUNT_KINDS = ['none', 'percent', 'value'];
export const MAX_LINES = 100;
export const MAX_TEXT = 2000; // memo and footer, characters each
export const MAX_DISCOUNT_NAME = 60;
const MAX_CENTS = 100000000000n; // $1 billion
const MAX_QTY_CENTI = 10000000n; // 100,000.00

export const roundDiv = (n, d) => (n < 0n ? -((-n * 2n + d) / (2n * d)) : (n * 2n + d) / (2n * d)); // half up, away from zero

// ---------- pure money ----------
export function centsText(v, label = 'Amount') {
  if (v == null || String(v).trim() === '') return null;
  const s = String(v).replace(/[$,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) fail(400, `${label} must be a dollar amount like 38.00`);
  const [whole, frac = ''] = s.split('.');
  const c = BigInt(whole) * 100n + BigInt((frac + '00').slice(0, 2));
  if (c > MAX_CENTS) fail(400, `${label} is too large`);
  return c;
}
// "84", "84.5" or "84.25" -> 8450 (hundredths). More than two decimals is refused: the model stores two.
export function quantityCenti(v, label = 'Quantity') {
  const s = String(v ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) fail(400, `${label} must be a number with up to 2 decimals`);
  const [w, f = ''] = s.split('.');
  const c = BigInt(w) * 100n + BigInt((f + '00').slice(0, 2));
  if (c <= 0n || c > MAX_QTY_CENTI) fail(400, `${label} must be more than 0 and at most 100,000`);
  return c;
}
// "30", "30.5" -> 3050 bp. A margin stays under 100 % (price would be infinite); a markup goes up to 1000 %.
export function profitBp(v, profitType = 'margin', label = 'Profit') {
  if (v == null || String(v).trim() === '') return 0;
  const s = String(v).trim().replace(/%$/, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) fail(400, `${label} is a percent like 30 or 30.5`);
  const bp = Math.round(Number(s) * 100);
  if (profitType === 'margin' && bp >= 10000) fail(400, 'Margin must be under 100%');
  if (profitType === 'markup' && bp > 100000) fail(400, 'Markup must be 1000% or less');
  return bp;
}
export const profitTypeOf = (v, fallback = 'margin') => (PROFIT_TYPES.includes(String(v)) ? String(v) : fallback);

// The subtotal of one costed line. Inputs are integers (BigInt or number); the result is BigInt cents.
//   margin: cost x qty / (1 - m)      = cost_cents x quantity_centi x 10000 / (100 x (10000 - profit_bp))
//   markup: cost x qty x (1 + k)      = cost_cents x quantity_centi x (10000 + profit_bp) / (100 x 10000)
export function lineSubtotal({ cost_cents, quantity_centi, profit_bp = 0, profit_type = 'margin' }) {
  const cost = BigInt(cost_cents ?? 0); const qty = BigInt(quantity_centi ?? 0); const bp = BigInt(profit_bp ?? 0);
  if (cost < 0n || qty <= 0n || bp < 0n) fail(400, 'Cost, quantity and profit must be zero or more');
  if (profit_type === 'markup') return roundDiv(cost * qty * (10000n + bp), 100n * 10000n);
  if (bp >= 10000n) fail(400, 'Margin must be under 100%');
  return roundDiv(cost * qty * 10000n, 100n * (10000n - bp));
}
// The per-unit price the older columns show for a costed line (quantity x unit price may differ from the subtotal by a
// cent of rounding; the stored sub_total_cents is what counts).
export const unitPriceOf = (subTotal, quantityCenti) => roundDiv(BigInt(subTotal) * 100n, BigInt(quantityCenti));
// What the customer-facing figures of one line are, for the grid and the customer totals card.
export function lineFigures(l) {
  const costed = l.sub_total_cents != null && l.cost_cents != null;
  return {
    costed, cost_cents: costed ? Number(l.cost_cents) : null, profit_bp: costed ? Number(l.profit_bp || 0) : null,
    quantity_centi: Math.round(Number(l.quantity_milli) / 10), sub_total_cents: Number(costed ? l.sub_total_cents : l.line_total_cents),
    visible: l.visible == null ? true : !!Number(l.visible),
  };
}
// Cost and gross profit of the costed lines (what the office sees, never the customer).
export function profitSummary(lines) {
  let cost = 0n; let price = 0n;
  for (const l of lines) {
    if (l.sub_total_cents == null || l.cost_cents == null) continue;
    cost += roundDiv(BigInt(l.cost_cents) * BigInt(l.quantity_milli), 1000n);
    price += BigInt(l.sub_total_cents);
  }
  const profit = price - cost;
  return { cost_cents: Number(cost), price_cents: Number(price), profit_cents: Number(profit), margin_bp: price > 0n ? Number(roundDiv(profit * 10000n, price)) : null };
}

// ---------- pure discount and totals ----------
export function discountRateBp(v) {
  const s = String(v ?? '').trim().replace(/%$/, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) fail(400, 'Discount percent is a number like 10 or 2.5');
  const bp = Math.round(Number(s) * 100);
  if (bp <= 0 || bp > 10000) fail(400, 'Discount percent must be more than 0 and at most 100');
  return bp;
}
export const percentDiscount = (subtotalCents, rateBp) => roundDiv(BigInt(subtotalCents) * BigInt(rateBp || 0), 10000n);
// The subtotal a percent discount is taken from: the adjusted subtotal when one is set, else the lines.
export function baseSubtotal(totals, doc, lines) {
  if (doc?.adjusted_subtotal_cents != null) return BigInt(doc.adjusted_subtotal_cents);
  return totals(lines, 0n, 0).subtotal;
}
// Document totals. Without an adjusted subtotal this is payments.js totals() unchanged. With one, the lines keep their
// own amounts, the subtotal is the adjusted figure, the discount comes off it and the one invoice tax rate applies to
// the rest (when any line is taxable; an invoice with no taxable line stays untaxed).
export function documentTotals(totals, doc, lines, discount) {
  const inclusive = Number(doc?.tax_inclusive) === 1; // W6.3 GHL-169: prices that already include tax
  if (doc?.adjusted_subtotal_cents == null) return totals(lines, discount, doc?.tax_rate_bp, { inclusive });
  const base = totals(lines, 0n, 0);
  const sub = BigInt(doc.adjusted_subtotal_cents);
  const disc = BigInt(discount || 0);
  if (disc > sub) fail(400, 'Discount cannot be larger than the adjusted subtotal');
  const anyTaxable = lines.some((l) => Number(l.taxable));
  if (inclusive) return { lines: base.lines, subtotal: sub, discount: disc, tax: anyTaxable ? inclusiveTax(sub - disc, doc.tax_rate_bp) : 0n, total: sub - disc, adjusted: true, inclusive: true };
  const tax = anyTaxable ? roundDiv((sub - disc) * BigInt(doc.tax_rate_bp || 0), 10000n) : 0n;
  return { lines: base.lines, subtotal: sub, discount: disc, tax, total: sub - disc + tax, adjusted: true };
}
// The policy is applied to the discounted, pre-tax invoice amount. Issued invoices retain their stored fee.
export async function invoiceFeeForTotals(db, doc, totals) {
  if (doc.kind !== 'invoice') return null;
  if (doc.status !== 'draft') return Number(doc.roofr_fee_cents) > 0 ? { amount_cents: Number(doc.roofr_fee_cents), description: doc.roofr_fee_label } : null;
  const policy = await getInvoiceFeePolicy({ workspaceId: doc.workspace_id, projectId: doc.project_id }, db);
  const net = totals.total - totals.tax;
  return calculatePlatformFeeLine(Number(net), policy, { paymentMethod: doc.roofr_fee_method || 'card' });
}

// The customer totals card: subtotal (adjusted or from the lines), the named discount, tax, total, paid, balance.
export function customerTotals(doc, payments = []) {
  const paid = BigInt(doc.paid_cents || 0); const credited = BigInt(doc.credited_cents || 0);
  const total = BigInt(doc.total_cents || 0);
  return {
    subtotal_cents: Number(doc.subtotal_cents || 0), adjusted: doc.adjusted_subtotal_cents != null,
    discount_cents: Number(doc.discount_cents || 0), discount_name: doc.discount_name || '', discount_kind: doc.discount_kind || 'value', discount_rate_bp: Number(doc.discount_rate_bp || 0),
    tax_rate_bp: Number(doc.tax_rate_bp || 0), tax_cents: Number(doc.tax_cents || 0), total_cents: Number(total),
    paid_cents: Number(paid), credited_cents: Number(credited), balance_cents: Number(total - paid - credited),
    payments: payments.length,
  };
}

// ---------- pure form parsing ----------
// The line grid posts indexed fields: line_id_N, line_name_N, line_detail_N, line_cost_N, line_qty_N, line_profit_N,
// line_visible_N (1/0), line_catalog_N, line_source_N (field|crm), line_price_N (unit price for a line with no cost) and
// line_delete_N=1. Rows stop at the first N with no name and no id.
export function parseLinesInput(input, { profitType = 'margin' } = {}) {
  const rows = [];
  for (let i = 0; i < MAX_LINES; i++) {
    const has = (k) => input[`line_${k}_${i}`] !== undefined;
    if (!has('name') && !has('id')) break;
    const id = input[`line_id_${i}`] != null && String(input[`line_id_${i}`]).trim() !== '' ? idOf(input[`line_id_${i}`], 'Line') : null;
    const del = ['1', 'true', 'on', true, 1].includes(input[`line_delete_${i}`]);
    if (del) { if (id) rows.push({ id, delete: true }); continue; }
    const name = str(input[`line_name_${i}`], { max: 500, min: 1, label: `Item name (row ${i + 1})` });
    const cost = centsText(input[`line_cost_${i}`], `Unit cost (row ${i + 1})`);
    const quantity_centi = quantityCenti(input[`line_qty_${i}`] == null || String(input[`line_qty_${i}`]).trim() === '' ? '1' : input[`line_qty_${i}`], `Qty (row ${i + 1})`);
    const profit_bp = profitBp(input[`line_profit_${i}`], profitType, `Profit (row ${i + 1})`);
    const price = cost == null ? centsText(input[`line_price_${i}`], `Unit price (row ${i + 1})`) : null;
    const visible = input[`line_visible_${i}`] === undefined ? true : ['1', 'true', 'on', true, 1].includes(input[`line_visible_${i}`]);
    const src = ['field', 'crm'].includes(String(input[`line_source_${i}`] || '')) ? String(input[`line_source_${i}`]) : null;
    const catalog = src && input[`line_catalog_${i}`] != null && String(input[`line_catalog_${i}`]).trim() !== '' ? idOf(input[`line_catalog_${i}`], 'Catalog item') : null;
    rows.push({
      id, name, detail: str(input[`line_detail_${i}`], { max: 1000, label: `Description (row ${i + 1})` }), cost_cents: cost, quantity_centi, profit_bp,
      unit_price_cents: price, visible, catalog_item_id: catalog, catalog_source: catalog ? src : null,
      sub_total_cents: cost == null ? null : lineSubtotal({ cost_cents: cost, quantity_centi, profit_bp, profit_type: profitType }),
    });
  }
  return rows;
}
export function textLimit(v, label) {
  const s = str(v, { max: MAX_TEXT + 1, label });
  if (s.length > MAX_TEXT) fail(400, `${label} is limited to ${MAX_TEXT.toLocaleString('en-US')} characters`);
  return s;
}

// ---------- writers ----------
async function draftInvoice(db, pay, scope, input) {
  const d = await pay.ownedDoc(db, scope, input.document_id, true);
  if (d.kind !== 'invoice') fail(400, 'Invoice lines with cost and margin belong to invoices');
  if (d.status !== 'draft') fail(409, 'Only a draft invoice can be edited');
  if (input.revision != null && input.revision !== '' && Number(input.revision) !== d.revision) fail(409, 'This invoice changed. Refresh before saving.');
  return d;
}
// Save the grid in one call: updates by line id, inserts for new rows, deletes for rows marked delete. A row the
// document does not own is a 404, never someone else's line. Field billables released by a delete go back to billable.
export async function saveLines(scope, input) {
  const pay = await import('./payments.js');
  return tx(async (db) => {
    const d = await draftInvoice(db, pay, scope, input);
    const rows = parseLinesInput(input, { profitType: profitTypeOf(d.profit_type) });
    const office = rows.some(r => !r.delete && r.catalog_item_id) ? await documentOffice(scope, d, db) : null;
    const existing = await db.all('SELECT id, position, unit, taxable, unit_price_cents FROM crm_document_lines WHERE document_id=? AND workspace_id=? AND project_id=? ORDER BY position, id', [d.id, scope.workspaceId, scope.projectId]);
    const byId = new Map(existing.map((l) => [Number(l.id), l]));
    let position = existing.length ? Math.max(...existing.map((l) => Number(l.position))) + 1 : 0;
    let inserted = 0; let updated = 0; let deleted = 0;
    for (const r of rows) {
      if (r.id != null && !byId.has(r.id)) fail(404, 'Line not found on this invoice');
      if (r.delete) {
        await pay.releaseFieldBillables(db, scope, d.id, r.id);
        await db.run('DELETE FROM crm_document_lines WHERE id=? AND document_id=? AND workspace_id=? AND project_id=?', [r.id, d.id, scope.workspaceId, scope.projectId]);
        deleted++; continue;
      }
      const unitPrice = r.cost_cents != null ? unitPriceOf(r.sub_total_cents, r.quantity_centi) : (r.unit_price_cents ?? (r.id != null ? BigInt(byId.get(r.id).unit_price_cents) : 0n));
      if (r.catalog_item_id) {
        const table = r.catalog_source === 'field' ? 'field_catalog' : 'crm_products';
        const product = await db.get(`SELECT location_id FROM ${table} WHERE id=? AND workspace_id=? AND project_id=?`, [r.catalog_item_id, scope.workspaceId, scope.projectId]);
        if (!product) fail(404, 'Product not found.');
        requireProductOffice(product, office);
      }
      const qtyMilli = r.quantity_centi * 10n;
      const values = [r.name, r.detail, r.cost_cents == null ? null : r.cost_cents.toString(), r.cost_cents == null ? null : r.profit_bp, r.sub_total_cents == null ? null : r.sub_total_cents.toString(),
        qtyMilli.toString(), unitPrice.toString(), r.visible ? 1 : 0, r.catalog_item_id, r.catalog_source];
      if (r.id != null) {
        await db.run('UPDATE crm_document_lines SET description=?, detail=?, cost_cents=?, profit_bp=?, sub_total_cents=?, quantity_milli=?, unit_price_cents=?, visible=?, catalog_item_id=?, catalog_source=? WHERE id=? AND document_id=? AND workspace_id=?', [...values, r.id, d.id, scope.workspaceId]);
        updated++;
      } else {
        if (existing.length + inserted >= MAX_LINES) fail(400, `Use up to ${MAX_LINES} lines`);
        await db.run('INSERT INTO crm_document_lines (workspace_id, project_id, document_id, position, product_id, description, detail, cost_cents, profit_bp, sub_total_cents, quantity_milli, unit_price_cents, visible, catalog_item_id, catalog_source, unit, taxable, line_total_cents) VALUES (?,?,?,?,NULL,?,?,?,?,?,?,?,?,?,?,?,1,0)',
          [scope.workspaceId, scope.projectId, d.id, position++, ...values, 'each']);
        inserted++;
      }
    }
    const fresh = await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=?', [d.id, scope.workspaceId]);
    const t = await pay.recompute(db, fresh);
    await (await import('./quickbooks-link.js')).noteChange(db, scope, d.id, ['line_items']);
    await activity(db, scope, 'invoice.lines_saved', d.id, `${inserted} added, ${updated} changed, ${deleted} removed; total ${pay.money(t.total)}`);
    return { id: d.id, inserted, updated, deleted, total_cents: Number(t.total) };
  });
}
// Switch the invoice between margin and markup. Each costed line keeps its percent and is priced again under the new rule.
export async function setProfitType(scope, input) {
  const pay = await import('./payments.js');
  const type = PROFIT_TYPES.includes(String(input.profit_type)) ? String(input.profit_type) : fail(400, 'Profit is margin or markup');
  return tx(async (db) => {
    const d = await draftInvoice(db, pay, scope, input);
    const lines = await db.all('SELECT id, cost_cents, profit_bp, quantity_milli FROM crm_document_lines WHERE document_id=? AND workspace_id=? AND cost_cents IS NOT NULL', [d.id, scope.workspaceId]);
    for (const l of lines) {
      const qtyCenti = BigInt(l.quantity_milli) / 10n;
      const sub = lineSubtotal({ cost_cents: l.cost_cents, quantity_centi: qtyCenti, profit_bp: profitBp(((Number(l.profit_bp) || 0) / 100).toFixed(2), type), profit_type: type });
      await db.run('UPDATE crm_document_lines SET sub_total_cents=?, unit_price_cents=? WHERE id=? AND workspace_id=?', [sub.toString(), unitPriceOf(sub, qtyCenti).toString(), l.id, scope.workspaceId]);
    }
    await db.run('UPDATE crm_documents SET profit_type=? WHERE id=? AND workspace_id=?', [type, d.id, scope.workspaceId]);
    const t = await pay.recompute(db, await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=?', [d.id, scope.workspaceId]));
    await activity(db, scope, 'invoice.profit_type', d.id, `${type}; ${lines.length} costed lines repriced`);
    return { id: d.id, profit_type: type, total_cents: Number(t.total) };
  });
}
// A named discount the customer sees: by percent (figured again whenever the lines change) or by value. kind none clears it.
export async function setDiscount(scope, input) {
  const pay = await import('./payments.js');
  const kind = DISCOUNT_KINDS.includes(String(input.discount_kind)) ? String(input.discount_kind) : fail(400, 'Discount is by percent or by value');
  const name = kind === 'none' ? '' : str(input.discount_name, { max: MAX_DISCOUNT_NAME, min: 1, label: 'Discount name' });
  const rateBp = kind === 'percent' ? discountRateBp(input.discount_percent) : 0;
  const value = kind === 'value' ? centsText(input.discount_value, 'Discount value') ?? fail(400, 'Type the discount value') : 0n;
  if (kind === 'value' && value <= 0n) fail(400, 'Discount value must be more than zero');
  return tx(async (db) => {
    const d = await draftInvoice(db, pay, scope, input);
    const lines = await db.all('SELECT * FROM crm_document_lines WHERE document_id=? AND workspace_id=? ORDER BY position, id', [d.id, scope.workspaceId]);
    if (kind !== 'none' && !lines.length) fail(409, 'Add at least one line before a discount');
    const base = baseSubtotal(pay.totals, d, lines);
    const cents = kind === 'percent' ? percentDiscount(base, rateBp) : value;
    if (cents > base) fail(400, `Discount cannot be larger than the subtotal of ${pay.money(base)}`);
    await db.run('UPDATE crm_documents SET discount_kind=?, discount_rate_bp=?, discount_name=?, discount_cents=?, coupon_discount_cents=0 WHERE id=? AND workspace_id=?', [kind === 'none' ? 'value' : kind, rateBp, name, cents.toString(), d.id, scope.workspaceId]);
    const t = await pay.recompute(db, await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=?', [d.id, scope.workspaceId]));
    await (await import('./quickbooks-link.js')).noteChange(db, scope, d.id, ['discount']);
    await activity(db, scope, 'invoice.discount', d.id, kind === 'none' ? 'discount removed' : `${name}: ${kind === 'percent' ? `${(rateBp / 100).toFixed(2)}%` : pay.money(value)} = ${pay.money(t.discount)}`);
    return { id: d.id, discount_cents: Number(t.discount), total_cents: Number(t.total) };
  });
}
// The adjusted subtotal: a typed figure that replaces the lines' subtotal on the customer's paper. Blank clears it.
export async function setAdjustedTotal(scope, input) {
  const pay = await import('./payments.js');
  const adjusted = centsText(input.adjusted_subtotal, 'Adjusted subtotal');
  return tx(async (db) => {
    const d = await draftInvoice(db, pay, scope, input);
    if (adjusted != null && await db.get('SELECT id FROM crm_document_lines WHERE document_id=? AND workspace_id=? AND project_id=? AND is_fee=1 LIMIT 1', [d.id, scope.workspaceId, scope.projectId])) fail(409, 'This invoice has a service fee line, which an adjusted subtotal would print but not charge. Remove the service fee first.');
    await db.run('UPDATE crm_documents SET adjusted_subtotal_cents=? WHERE id=? AND workspace_id=?', [adjusted == null ? null : adjusted.toString(), d.id, scope.workspaceId]);
    const t = await pay.recompute(db, await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=?', [d.id, scope.workspaceId]));
    await (await import('./quickbooks-link.js')).noteChange(db, scope, d.id, ['total']);
    await activity(db, scope, 'invoice.adjusted_total', d.id, adjusted == null ? 'adjustment removed' : `subtotal adjusted to ${pay.money(adjusted)}`);
    return { id: d.id, adjusted: adjusted != null, subtotal_cents: Number(t.subtotal), total_cents: Number(t.total) };
  });
}
// Memo and footer: customer-facing text, 2,000 characters each, left off the paper when empty.
export async function saveText(scope, input) {
  const pay = await import('./payments.js');
  const memo = textLimit(input.memo, 'Memo'); const footer = textLimit(input.footer, 'Footer');
  return tx(async (db) => {
    const d = await pay.ownedDoc(db, scope, input.document_id, true);
    if (d.kind !== 'invoice') fail(400, 'Memo and footer belong to invoices');
    if (d.status === 'void') fail(409, 'A void invoice keeps its text');
    await db.run('UPDATE crm_documents SET memo=?, footer=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [memo, footer, d.id, scope.workspaceId]);
    await activity(db, scope, 'invoice.text', d.id, `memo ${memo.length} chars, footer ${footer.length} chars`);
    return { id: d.id, memo_length: memo.length, footer_length: footer.length };
  });
}

// ---------- item search over both catalogs ----------
// Field catalog items come with their cost (what the margin applies to); CRM products carry a list price, which the
// grid fills in as the cost at 0 % profit so the line totals the list price until a cost or margin is typed.
export async function searchItems(scope, { q: query = '', limit = 20, office = null } = {}) {
  const text = String(query ?? '').trim().slice(0, 60);
  const like = `%${text}%`;
  const ws = scope.workspaceId; const pid = scope.projectId;
  const [field, crm] = await Promise.all([
    q(`SELECT id, name, type, unit, cost_cents, supplier, sku FROM field_catalog WHERE workspace_id=? AND project_id=? AND active=1 AND (location_id IS NULL OR location_id=?)${text ? ' AND (name LIKE ? OR sku LIKE ? OR supplier LIKE ?)' : ''} ORDER BY name LIMIT 200`, [ws, pid, office, ...(text ? [like, like, like] : [])]),
    q(`SELECT id, name, unit, price_cents FROM crm_products WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND (location_id IS NULL OR location_id=?)${text ? ' AND name LIKE ?' : ''} ORDER BY name,id LIMIT 200`, [ws, pid, office, ...(text ? [like] : [])]),
  ]);
  const items = [
    ...field.map((r) => ({ source: 'field', ref: Number(r.id), name: String(r.name), unit: String(r.unit || 'each'), cost_cents: r.cost_cents == null ? null : Number(r.cost_cents), note: `${r.type === 'labor' ? 'Labor' : 'Material'}${r.supplier ? `, ${r.supplier}` : ''}${r.sku ? ` (${r.sku})` : ''}`, costed: r.cost_cents != null })),
    ...crm.map((r) => ({ source: 'crm', ref: Number(r.id), name: String(r.name), unit: String(r.unit || 'each'), cost_cents: Number(r.price_cents), note: 'CRM product, list price', costed: false })),
  ];
  const starts = (n) => (text && n.toLowerCase().startsWith(text.toLowerCase()) ? 0 : 1);
  items.sort((a, b) => starts(a.name) - starts(b.name) || a.name.localeCompare(b.name));
  return items.slice(0, Math.max(1, Math.min(50, Number(limit) || 20)));
}
// The editor's view of one invoice: lines with their figures, the profit summary, the customer totals card.
export async function editorState(scope, doc) {
  const lines = (doc.lines || []).map((l) => ({ ...l, figures: lineFigures(l) }));
  return { profit_type: profitTypeOf(doc.profit_type), lines, profit: profitSummary(doc.lines || []), totals: customerTotals(doc, doc.payments || []), memo: doc.memo || '', footer: doc.footer || '', max_text: MAX_TEXT, max_discount_name: MAX_DISCOUNT_NAME };
}
