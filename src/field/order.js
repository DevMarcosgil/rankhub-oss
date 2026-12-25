// src/field/order.js — material order for a proposal option (contracts §8): the option's `material` lines grouped
// by supplier, quantities as the proposal adjusted them, unit cost only where the catalog had one then (before the
// purchase tax the supplier adds: total = qty x unit cost). CSV and PDF
// for Marcos to hand to the supplier himself. No supplier API, no live pricing, no "Order now" (spec Stage E).
//
// r11 BUG-052 + BQ-29 (2026-10-05): the order can become a record (field_material_orders + _lines, migration 122):
// status draft -> ordered -> delivered, quantities editable while it is a draft, every change a Job Log line. Until
// someone starts the record, the page shows the option exactly as before (read-only, nothing written on GET).
// CSV and PDF read the record when there is one, else the option.
//
// Roofr lane C, RF-09 (2026-10-30, migration 324): an order comes from ANY option of ANY proposal, not only the signed
// one. An unwon proposal (status not signed) gets a warning the user must acknowledge (continue_anyway) instead of the
// old hard block, and the order remembers that it will not follow later proposal edits: the page shows "stale" when the
// option's material lines hash differently now. Zero-quantity lines are left out by default. The order carries a PO
// number, a delivery mode (office / supplier branch pickup / job site / custom) with its address, a point of contact
// and contact method, delivery date and time window, notes to the supplier, and a customer-safe setting (costs hidden
// on the PDF unless show_costs). Lines can be added from an order template into a draft. "received" is the same step
// as "delivered" (the supplier's goods arrived).
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { fail, tx, str, idOf } from '../crm/store.js';
import { toCsv } from '../util/csv.js';
import { readProposal, writeStored, sha256, pdfRel, buildOptions } from './proposals.js';
import { readProposalTemplate, itemsByIdFor } from './templates.js'; // RX-w3-34
import { readMeasure } from './measure.js'; // RX-w3-34
import { orderPdf as renderOrderPdf } from './pdf.js';
import { writeLog } from './store.js';
import { checkFieldLines } from './catalog-offices.js';
import { listSupplierDefaults, supplierFor } from './catalog.js'; // r13 Roofr #39
import { insertAp, money, centsOf } from './store.js'; // "invoiced" posts the order through the same path as a bill typed on the job
import { features } from './settings.js';
import { requireJobAccess } from './job-access.js';
import { branchAddress } from './suppliers.js'; // RX-w4-28

export const NO_SUPPLIER = 'No supplier set';
// Roofr lane 2 (migration 257): draft -> sent -> confirmed -> delivered -> invoiced. The old 'ordered' is the same step as 'sent'.
// Lane C: 'received' is the same step as 'delivered'.
export const ORDER_STATUSES = ['draft', 'sent', 'confirmed', 'delivered', 'invoiced'];
export const STATUS_ALIASES = { ordered: 'sent', received: 'delivered' };
export const STATUS_LABELS = { draft: 'Draft', sent: 'Sent', confirmed: 'Confirmed', delivered: 'Received', invoiced: 'Invoiced' };
// Where each status may go. Forward: one step at a time, except that a supplier who never confirms may skip 'confirmed'.
// Back: one step only; leaving 'delivered' needs a note saying why. 'invoiced' is final: its bills are already in Books.
export const TRANSITIONS = {
  draft: ['sent'],
  sent: ['draft', 'confirmed', 'delivered'],
  confirmed: ['sent', 'delivered'],
  delivered: ['confirmed', 'invoiced'],
  invoiced: [],
};
export const ORDER_COLUMNS = [
  { key: 'supplier', label: 'Supplier' }, { key: 'name', label: 'Item' }, { key: 'sku', label: 'SKU' }, { key: 'qty', label: 'Qty', align: 'right' },
  { key: 'unit', label: 'Unit' }, { key: 'unit_cost', label: 'Unit cost', align: 'right' }, { key: 'total', label: 'Total', align: 'right' },
];
// Lane C: delivery and contact choices.
export const DELIVERY_MODES = ['office', 'branch', 'job_site', 'custom'];
export const DELIVERY_LABELS = { office: 'Our office', branch: 'Pick up at the supplier branch', job_site: 'Job site', custom: 'Another address' };
export const CONTACT_METHODS = ['phone', 'email', 'text'];
export const CONTACT_LABELS = { phone: 'Phone call', email: 'Email', text: 'Text message' };
export const UNWON_WARNING = 'This proposal is not won yet. An order made now will not follow later changes to the proposal: you will have to update the order by hand.';
const MAX_QTY = 100000;
const dollars = (c) => (c == null ? '' : (Number(c) / 100).toFixed(2));
const truthy = v => /^(1|true|on|yes)$/i.test(String(v ?? ''));

// ---- the source option (lane C) ----
// The option an order is made from: the one asked for, else the chosen (signed) option, else the first option.
export function optionOf(p, key = null) {
  const opts = p.options || [];
  if (!opts.length) fail(409, 'This proposal has no options to order from');
  const want = key != null && String(key).trim() !== '' ? String(key).trim().toLowerCase() : (p.chosen_option || null);
  const found = want ? opts.find(o => o.key === want) : null;
  if (want && !found) fail(404, `Option "${want}" is not on this proposal`);
  const opt = found || opts[0];
  if (!opt) fail(409, 'This proposal has no options to order from');
  return opt;
}
// Pure. Warnings the page shows (and startOrder asks to acknowledge) for the proposal an order is made from.
export function orderWarnings(p) {
  const out = [];
  if (p.status !== 'signed') out.push({ code: 'unwon', text: UNWON_WARNING, status: p.status });
  return out;
}
// Pure. The quantity a line is ordered at: the proposal's adjusted quantity (waste, rounding) when it carries one, else qty.
export const lineQty = l => Number(l.adjusted_qty ?? l.qty_adjusted ?? l.qty);
// Pure. The material lines of an option as order lines; zero-quantity lines left out unless excludeZero is false.
// r13 Roofr #39: a line with no supplier of its own takes the default for its catalog category, else the project default
// (defaults + categories come from supplierContext; without them the line keeps '' and groups under "No supplier set").
export function materialLines(option, sc = null, { excludeZero = true } = {}) {
  return (option.lines || []).filter(l => l.type === 'material').filter(l => !excludeZero || lineQty(l) > 0).map(l => ({
    supplier: sc ? supplierFor(l.supplier, l.category ?? sc.categories.get(Number(l.catalog_id)), sc.defaults) : (l.supplier || ''),
    name: l.name, sku: l.sku || null, qty: lineQty(l), unit: l.unit || '', unit_cost_cents: l.unit_cost_cents != null ? Number(l.unit_cost_cents) : null, catalog_id: l.catalog_id ?? null, measure_key: l.measure_key ?? null,
  }));
}
// Pure. What "the option changed" means: the material lines (name, quantity, unit) in order. Labor and prices do not count.
export function optionHash(option) {
  const rows = (option?.lines || []).filter(l => l.type === 'material').map(l => [String(l.name), lineQty(l), String(l.unit || '')]);
  return crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}
// Pure. An order is stale when its source option's lines hash differently now (the proposal changed after the order).
export function isStale(record, option) {
  if (!record || !record.source_hash || !option) return false;
  return optionHash(option) !== record.source_hash;
}
const signedLines = (chosen, sc = null) => materialLines(chosen, sc, { excludeZero: false }); // templates keep every signed line
async function signedProposal(scope, proposalId) {
  const p = await readProposal(scope, proposalId);
  if (p.status !== 'signed') fail(409, 'Sign the proposal first: a template is saved from the signed option');
  const chosen = p.options.find(o => o.key === p.chosen_option);
  if (!chosen) fail(409, 'The signed option is missing from this proposal');
  return { p, chosen };
}
export async function supplierContext(scope, lines = []) {
  const defaults = await listSupplierDefaults(scope);
  const ids = [...new Set(lines.map(l => Number(l.catalog_id)).filter(n => Number.isSafeInteger(n) && n > 0))];
  const categories = new Map();
  if (ids.length) {
    try { for (const r of await q('SELECT id, category FROM field_catalog WHERE workspace_id=? AND project_id=? AND id IN (?)', [scope.workspaceId, scope.projectId, ids])) if (r.category) categories.set(Number(r.id), r.category); }
    catch (e) { if (e.code !== 'ER_BAD_FIELD_ERROR') throw e; }
  }
  return { defaults, categories };
}

const idOrNull = v => (v == null ? null : Number(v));
const dateOnly = v => (v == null ? null : (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10)));
function recordShape(row, lines) {
  return {
    id: Number(row.id), status: row.status, revision: Number(row.revision), note: row.note || '', template_id: idOrNull(row.template_id), proposal_id: idOrNull(row.proposal_id), job_id: Number(row.job_id), measure_id: idOrNull(row.measure_id),
    supplier_ref: row.supplier_ref || '', sent_at: row.sent_at || row.ordered_at || null, confirmed_at: row.confirmed_at || null, delivered_at: row.delivered_at, invoiced_at: row.invoiced_at || null, created_at: row.created_at, updated_at: row.updated_at,
    // lane C
    option_key: row.option_key || null, source_hash: row.source_hash || null, source_status: row.source_status || null,
    po_number: row.po_number || '', delivery_mode: row.delivery_mode || 'job_site', delivery_address: row.delivery_address || '', contact_user_id: idOrNull(row.contact_user_id), contact_method: row.contact_method || 'phone',
    delivery_date: dateOnly(row.delivery_date), delivery_window: row.delivery_window || '', notes_to_supplier: row.notes_to_supplier || '', show_costs: !!Number(row.show_costs || 0), purchase_tax_pct: Number(row.purchase_tax_pct || 0),
    delivery_fee_cents: Number(row.delivery_fee_cents || 0), delivery_fee_supplier: row.delivery_fee_supplier || '', charges_finalized: !!Number(row.charges_finalized),
    lines: lines.map(l => ({ id: Number(l.id), supplier: l.supplier || '', name: l.name, sku: l.sku || null, qty: Number(l.qty), signed_qty: l.signed_qty == null ? null : Number(l.signed_qty), unit: l.unit || '', unit_cost_cents: l.unit_cost_cents == null ? null : Number(l.unit_cost_cents), catalog_id: idOrNull(l.catalog_id), catalog_identity_recorded: !!Number(l.catalog_identity_recorded) })),
  };
}
const orderLines = (scope, orderId) => q('SELECT * FROM field_material_order_lines WHERE order_id=? AND workspace_id=? ORDER BY position, id', [orderId, scope.workspaceId]);
// The newest order of a proposal (lane C: a proposal can hold one order per option; `option` narrows to that option's).
export async function readOrderRecord(scope, proposalId, { option = null } = {}) {
  const args = [idOf(proposalId, 'Proposal'), scope.workspaceId, scope.projectId];
  let w = '';
  if (option) { w = ' AND (option_key=? OR option_key IS NULL)'; args.push(String(option)); }
  const row = await one(`SELECT * FROM field_material_orders WHERE proposal_id=? AND workspace_id=? AND project_id=?${w} ORDER BY id DESC LIMIT 1`, args);
  return row ? recordShape(row, await orderLines(scope, row.id)) : null;
}
// An order by its own id (the only way to reach one that has no proposal). Assigned-only roles see only their jobs' orders.
export async function readOrderById(scope, orderId) {
  const row = await one('SELECT * FROM field_material_orders WHERE id=? AND workspace_id=? AND project_id=?', [idOf(orderId, 'Order'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Material order not found');
  await requireJobAccess(scope, row.job_id, 'Material order not found');
  return recordShape(row, await orderLines(scope, row.id));
}
export async function listJobOrders(scope, jobId) {
  const id = idOf(jobId, 'Job');
  await requireJobAccess(scope, id);
  const rows = await q('SELECT id, proposal_id, option_key, status, supplier_ref, po_number, delivery_date, created_at FROM field_material_orders WHERE job_id=? AND workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 100', [id, scope.workspaceId, scope.projectId]);
  return rows.map(r => ({ id: Number(r.id), proposal_id: idOrNull(r.proposal_id), option_key: r.option_key || null, status: r.status, status_label: STATUS_LABELS[r.status] || r.status, supplier_ref: r.supplier_ref || '', po_number: r.po_number || '', delivery_date: dateOnly(r.delivery_date), created_at: r.created_at }));
}

function groupLines(source, withIds, record = null, includeCatalog = false) {
  const bySupplier = new Map();
  for (const l of source) {
    const key = String(l.supplier || '').trim() || NO_SUPPLIER;
    if (!bySupplier.has(key)) bySupplier.set(key, []);
    const known = l.unit_cost_cents != null;
    const item = { name: l.name, sku: l.sku || null, qty: l.qty, unit: l.unit || '', unit_cost_cents: known ? Number(l.unit_cost_cents) : null, total_cents: known ? Math.round(Number(l.qty) * Number(l.unit_cost_cents)) : null };
    if (includeCatalog) Object.assign(item, { catalog_id: l.catalog_id ?? null, catalog_identity_recorded: l.catalog_identity_recorded });
    bySupplier.get(key).push(withIds ? { line_id: l.id, ...item, signed_qty: l.signed_qty } : item);
  }
  const groups = [...bySupplier.entries()]
    .sort(([x], [y]) => (x === NO_SUPPLIER) - (y === NO_SUPPLIER) || x.localeCompare(y, 'en'))
    .map(([supplier, items]) => ({ supplier, items, subtotal_cents: items.reduce((s, i) => s + (i.total_cents || 0), 0) }));
  const all = groups.flatMap(g => g.items);
  const known = groups.reduce((sum, group) => sum + group.subtotal_cents, 0);
  // Before migration 804, finalized orders posted only their materials to Books.
  const charges = record && (record.status !== 'invoiced' || record.charges_finalized) ? record : null;
  const purchaseTax = groups.reduce((sum, group) => sum + purchaseTaxCents(group.subtotal_cents, charges?.purchase_tax_pct || 0), 0);
  const delivery = Number(charges?.delivery_fee_cents || 0);
  return { groups, totals: { known_cents: known, unknown_items: all.filter(i => i.unit_cost_cents == null).length, items: all.length, purchase_tax_cents: purchaseTax, delivery_fee_cents: delivery, total_cents: known + purchaseTax + delivery } };
}
// Pure. What an order still needs before it is sent (Roofr's "Incomplete order" list). Advisory: sending is not blocked.
export function sendChecklist(record) {
  if (!record) return [];
  const missing = [];
  if (!record.delivery_date) missing.push('Delivery date');
  if (!record.contact_user_id) missing.push('Point of contact');
  if (record.delivery_mode !== 'job_site' && !record.delivery_address) missing.push('Delivery address');
  return missing;
}
const recordView = (record, { stale = false } = {}) => (record ? {
  id: record.id, status: record.status, status_label: STATUS_LABELS[record.status] || record.status, revision: record.revision, note: record.note, supplier_ref: record.supplier_ref, sent_at: record.sent_at, ordered_at: record.sent_at, confirmed_at: record.confirmed_at,
  delivered_at: record.delivered_at, invoiced_at: record.invoiced_at, created_at: record.created_at, editable: record.status === 'draft', template_id: record.template_id ?? null, proposal_id: record.proposal_id, job_id: record.job_id,
  next: TRANSITIONS[record.status] || [],
  option_key: record.option_key, source_status: record.source_status, unwon: !!record.source_status && record.source_status !== 'signed', stale,
  po_number: record.po_number, delivery_mode: record.delivery_mode, delivery_mode_label: DELIVERY_LABELS[record.delivery_mode] || record.delivery_mode, delivery_address: record.delivery_address,
  contact_user_id: record.contact_user_id, contact_method: record.contact_method, contact_method_label: CONTACT_LABELS[record.contact_method] || record.contact_method,
  delivery_date: record.delivery_date, delivery_window: record.delivery_window, notes_to_supplier: record.notes_to_supplier, show_costs: record.show_costs, purchase_tax_pct: record.purchase_tax_pct, checklist: sendChecklist(record),
  delivery_fee_cents: record.delivery_fee_cents, delivery_fee_supplier: record.delivery_fee_supplier, charges_finalized: record.charges_finalized,
} : null);

async function contactName(scope, record) {
  if (!record || !record.contact_user_id) return record;
  const u = await one('SELECT name, email FROM users WHERE id=? AND (workspace_id=? OR id IN (SELECT user_id FROM workspace_members WHERE workspace_id=?))', [record.contact_user_id, scope.workspaceId, scope.workspaceId]).catch(() => null);
  record.contact_name = u ? (u.name || u.email || '') : '';
  return record;
}
// The page for a proposal: its newest order record (or the one for ?option=), else the option's lines read-only.
export async function orderFor(scope, proposalId, { option: optionKey = null, exclude_zero = true, includeCatalog = false } = {}) {
  const p = await readProposal(scope, proposalId);
  const record = await readOrderRecord(scope, p.id, { option: optionKey });
  const option = optionOf(p, record?.option_key || optionKey);
  const source = record ? record.lines : materialLines(option, await supplierContext(scope, option.lines), { excludeZero: exclude_zero });
  const { groups, totals } = groupLines(source, !!record, record, includeCatalog);
  return {
    proposal: { id: p.id, number: p.number, status: p.status, job_id: p.job.id, job_code: p.job.job_code, customer_name: p.job.customer_name, address: p.job.address, option_key: option.key, option_label: option.label, signed_at: p.signed_at, measure_id: p.measure_id ?? null, imagery: !!p.imagery,
      options: (p.options || []).map(o => ({ key: o.key, label: o.label, chosen: o.key === p.chosen_option, materials: (o.lines || []).filter(l => l.type === 'material').length, zero_qty: (o.lines || []).filter(l => l.type === 'material' && !(lineQty(l) > 0)).length })) },
    groups, totals, drive_note: p.drive_note,
    record: await contactName(scope, recordView(record, { stale: isStale(record, option) })),
    warnings: record ? [] : orderWarnings(p),
    measure_totals: p.measure_totals || null, // r13 Roofr #38: the squares a template scales to
  };
}
// Roofr lane 2: an order that has no proposal. Same shape as orderFor, with a stand-in for the proposal block.
export async function orderForRecord(scope, orderId) {
  const record = await readOrderById(scope, orderId);
  const job = await one('SELECT j.id, j.job_code, j.address, c.name AS customer_name FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id AND c.workspace_id=j.workspace_id WHERE j.id=? AND j.workspace_id=?', [record.job_id, scope.workspaceId]);
  const { groups, totals } = groupLines(record.lines, true, record);
  let stale = false; let proposal = null;
  if (record.proposal_id) { // lane C: an order opened by id still knows its proposal and option
    try { proposal = await readProposal(scope, record.proposal_id); stale = isStale(record, optionOf(proposal, record.option_key)); } catch (e) { if (!e.crm) throw e; }
  }
  return {
    proposal: { id: record.proposal_id, number: proposal ? proposal.number : `MO-${record.id}`, status: proposal?.status || null, job_id: record.job_id, job_code: job?.job_code || '', customer_name: job?.customer_name || '', address: job?.address || '', option_key: record.option_key, option_label: proposal ? (optionOf(proposal, record.option_key).label) : 'Job order', signed_at: proposal?.signed_at || null, measure_id: record.measure_id, imagery: false, options: [] },
    order_id: record.id, job_id: record.job_id,
    groups, totals, drive_note: '', record: await contactName(scope, recordView(record, { stale })), warnings: [], measure_totals: null,
  };
}
// Pure. The customer-safe copy of an order: no unit cost, no totals (what the PDF prints unless show_costs).
export function customerSafe(order) {
  return { ...order, record: order.record ? { ...order.record, purchase_tax_pct: null, delivery_fee_cents: null, delivery_fee_supplier: '' } : order.record,
    groups: order.groups.map(g => ({ ...g, subtotal_cents: null, items: g.items.map(i => ({ ...i, unit_cost_cents: null, total_cents: null })) })),
    totals: { ...order.totals, known_cents: null, unknown_items: 0, purchase_tax_cents: null, delivery_fee_cents: null, total_cents: null }, hide_costs: true };
}
// A DRAFT message to each supplier's branch contact. Nothing is sent: the app holds no branch contact for a supplier, so the
// recipient is blank, and outbound email stays behind CRM_SEND_ENABLED when a sending path is added later.
// RX-w4-28: a supplier record of the same name fills To with its order email and adds the account number. Still a draft.
export function supplierEmailDrafts(order, suppliers = []) {
  const rec = (name) => suppliers.find(x => String(x.name).toLowerCase() === String(name).toLowerCase());
  const ref = order.record?.supplier_ref ? ` (your ref ${order.record.supplier_ref})` : '';
  const po = order.record?.po_number ? `PO ${order.record.po_number}` : `Material order ${order.proposal.number}`;
  const r = order.record;
  const delivery = r && (r.delivery_date || r.delivery_address || r.delivery_mode) ? [`Delivery: ${DELIVERY_LABELS[r.delivery_mode] || r.delivery_mode}${r.delivery_address ? `, ${r.delivery_address}` : ''}${r.delivery_date ? `, ${r.delivery_date}` : ''}${r.delivery_window ? ` (${r.delivery_window})` : ''}`] : [];
  return order.groups.filter(g => g.supplier !== NO_SUPPLIER).map(g => ({
    supplier: g.supplier, to: rec(g.supplier)?.order_email || '',
    subject: `${po} - job ${order.proposal.job_code}${ref}`.slice(0, 200),
    body: [`Hello ${g.supplier},`, '', `Please confirm this material order for job ${order.proposal.job_code}${order.proposal.address ? `, ${order.proposal.address}` : ''}:`, '',
      ...g.items.map(i => `- ${i.qty} ${i.unit} ${i.name}${i.sku ? ` (SKU ${i.sku})` : ''}`), '', ...delivery, ...(r?.notes_to_supplier ? [`Notes: ${r.notes_to_supplier}`] : []), ...(rec(g.supplier)?.account_number ? [`Account: ${rec(g.supplier).account_number}`] : []), 'Please reply with the confirmation number and delivery date.'].join('\n'),
  }));
}
export function orderRows(order) {
  return order.groups.flatMap(g => g.items.map(i => ({ supplier: g.supplier, name: i.name, sku: i.sku || '', qty: i.qty, unit: i.unit, unit_cost: dollars(i.unit_cost_cents), total: dollars(i.total_cents) })));
}
export async function orderCsv(scope, proposalId) {
  const order = await orderFor(scope, proposalId);
  return { csv: toCsv(ORDER_COLUMNS, orderRows(order)), filename: `Order-${order.proposal.number}.csv` };
}
const pdfInput = (order, { full = false } = {}) => (full || !order.record || order.record.show_costs ? order : customerSafe(order));
export async function orderPdf(scope, proposalId, { full = false } = {}) {
  const order = await orderFor(scope, proposalId);
  const bytes = await renderOrderPdf(pdfInput(order, { full }), { at: order.record?.sent_at || order.record?.created_at || order.proposal.signed_at || new Date() });
  const rel = pdfRel(scope.workspaceId, order.proposal.job_code, `Order-${order.proposal.id}.pdf`);
  await writeStored(rel, bytes);
  return { bytes, path: rel, sha256: sha256(bytes), filename: `Order-${order.proposal.number}.pdf` };
}

export async function orderCsvById(scope, orderId) {
  const order = await orderForRecord(scope, orderId);
  return { csv: toCsv(ORDER_COLUMNS, orderRows(order)), filename: `Order-${order.proposal.number}.csv` };
}
export async function orderPdfById(scope, orderId, { full = false } = {}) {
  const order = await orderForRecord(scope, orderId);
  const bytes = await renderOrderPdf(pdfInput(order, { full }), { at: order.record.sent_at || order.record.created_at || new Date() });
  const rel = pdfRel(scope.workspaceId, order.proposal.job_code || `job-${order.job_id}`, `Order-${order.order_id}.pdf`);
  await writeStored(rel, bytes);
  return { bytes, path: rel, sha256: sha256(bytes), filename: `Order-${order.proposal.number}.pdf` };
}

// ---- the record (r11) ----
// An order is addressed by order_id (any order) or proposal_id (the proposal's newest order, the pre-lane-C handle).
async function lockOrder(db, scope, input) {
  const oid = input.order_id ?? input.order;
  const row = oid != null && String(oid) !== ''
    ? await db.get('SELECT * FROM field_material_orders WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(oid, 'Order'), scope.workspaceId, scope.projectId])
    : await db.get('SELECT * FROM field_material_orders WHERE proposal_id=? AND workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 1 FOR UPDATE', [idOf(input.proposal_id, 'Proposal'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Start the order record first');
  return row;
}
// Tenant + assigned-only gate (404) before anything is locked: through the proposal when there is one, else through the job.
async function gateOrder(scope, input) {
  const oid = input.order_id ?? input.order;
  if (oid != null && String(oid) !== '') await readOrderById(scope, oid);
  else await readProposal(scope, input.proposal_id);
}
function checkRev(row, input) {
  if (input.revision != null && input.revision !== '' && Number(input.revision) !== Number(row.revision)) fail(409, 'This order changed since the page loaded. Reload it and try again.');
}
// Starts the record from a proposal option's material lines (lane C: any option, any status). An unwon proposal needs
// continue_anyway (the acknowledged warning). A second start for the same proposal + option returns the same record
// (existed: true). Zero-quantity lines are left out unless exclude_zero is '0'/false.
export async function startOrder(scope, input) {
  const p = await readProposal(scope, input.proposal_id);
  const option = optionOf(p, input.option);
  const warnings = orderWarnings(p);
  if (warnings.length && !truthy(input.continue_anyway)) fail(409, `${warnings[0].text} Tick "Continue anyway" to make the order.`);
  const excludeZero = input.exclude_zero === undefined || input.exclude_zero === '' ? true : truthy(input.exclude_zero);
  const sc = await supplierContext(scope, option.lines);
  const lines = materialLines(option, sc, { excludeZero });
  if (!lines.length) fail(409, `Option ${option.label} has no material lines${excludeZero ? ' with a quantity' : ''} to order`);
  const hash = optionHash(option);
  return tx(async db => {
    const have = await db.get('SELECT * FROM field_material_orders WHERE proposal_id=? AND workspace_id=? AND project_id=? AND (option_key=? OR option_key IS NULL) ORDER BY id DESC LIMIT 1 FOR UPDATE', [p.id, scope.workspaceId, scope.projectId, option.key]);
    if (have) return { id: Number(have.id), order_id: Number(have.id), proposal_id: p.id, option: have.option_key || option.key, status: have.status, existed: true };
    await checkFieldLines(db, scope, p.job.id, lines);
    const r = await db.run('INSERT INTO field_material_orders (workspace_id, project_id, proposal_id, job_id, status, created_by, option_key, source_hash, source_status, po_number, delivery_mode, delivery_address) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, p.id, p.job.id, 'draft', scope.userId || null, option.key, hash, String(p.status).slice(0, 20), String(p.job.address || '').slice(0, 120) || null, 'job_site', String(p.job.address || '').slice(0, 255)]);
    const orderId = Number(r.insertId);
    let pos = 0;
    for (const l of lines) {
      await db.run('INSERT INTO field_material_order_lines (workspace_id, order_id, position, supplier, name, sku, qty, signed_qty, unit, unit_cost_cents, catalog_id, catalog_identity_recorded) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, orderId, pos++, String(l.supplier).slice(0, 120), String(l.name).slice(0, 255), l.sku ? String(l.sku).slice(0, 80) : null, l.qty, l.qty, String(l.unit).slice(0, 20), l.unit_cost_cents, l.catalog_id ?? null, l.catalog_identity_recorded === false ? 0 : 1]);
    }
    await writeLog(db, scope, p.job.id, 'update_job', `Material order MO-${orderId} for ${p.number} (${option.label}) started as a record (draft, ${pos} line${pos === 1 ? '' : 's'}${p.status !== 'signed' ? `, proposal ${p.status}: not won yet` : ''})`, { source: 'app' });
    return { id: orderId, order_id: orderId, proposal_id: p.id, option: option.key, status: 'draft', existed: false, unwon: p.status !== 'signed', lines: pos };
  });
}
// Quantities: line_id + qty repeated (the form), or lines: [{ id, qty }] (API). Draft only; revision-checked.
function qtyEdits(input) {
  let rows;
  if (Array.isArray(input.lines)) rows = input.lines.map(l => ({ id: l.id ?? l.line_id, qty: l.qty }));
  else { const ids = [].concat(input.line_id ?? []); const qs = [].concat(input.qty ?? []); rows = ids.map((id, i) => ({ id, qty: qs[i] })); }
  if (!rows.length) fail(400, 'No quantities to save');
  return rows.map(r => {
    const raw = String(r.qty ?? '').trim(); const n = Number(raw);
    if (!raw || !Number.isFinite(n) || n < 0 || n > MAX_QTY) fail(400, `Quantity must be a number from 0 to ${MAX_QTY}`);
    return { id: idOf(r.id, 'Line'), qty: Math.round(n * 1000) / 1000 };
  });
}
export async function saveOrderLines(scope, input) {
  const edits = qtyEdits(input);
  await gateOrder(scope, input); // tenant + assigned-only gate (404)
  return tx(async db => {
    const row = await lockOrder(db, scope, input);
    checkRev(row, input);
    if (row.status !== 'draft') fail(409, `This order is ${row.status}. Set it back to draft to change quantities.`);
    const changed = [];
    for (const e of edits) {
      const line = await db.get('SELECT * FROM field_material_order_lines WHERE id=? AND order_id=? AND workspace_id=?', [e.id, row.id, scope.workspaceId]);
      if (!line) fail(404, 'Order line not found');
      if (Number(line.qty) === e.qty) continue;
      await db.run('UPDATE field_material_order_lines SET qty=? WHERE id=?', [e.qty, line.id]);
      changed.push(`${line.name} ${Number(line.qty)} -> ${e.qty}`);
    }
    if (!changed.length) return { id: Number(row.id), revision: Number(row.revision), unchanged: true };
    await db.run('UPDATE field_material_orders SET revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [row.id]);
    await writeLog(db, scope, row.job_id, 'update_job', `Material order quantities: ${changed.join('; ')}`.slice(0, 2000), { source: 'app' });
    return { id: Number(row.id), revision: Number(row.revision) + 1, changed: changed.length };
  });
}

// ---- lane C: order details (PO, delivery, contact, notes, customer-safe view) ----
// Pure. The delivery address for a mode: job site = the job address (locked); office = the company address; branch and
// custom = what was typed (branch: the supplier branch; custom: any address).
export function deliveryAddressFor(mode, { job = '', office = '', typed = '' } = {}) {
  if (mode === 'job_site') return String(job || '').trim();
  if (mode === 'office') return String(office || typed || '').trim();
  return String(typed || '').trim();
}
const DATE = /^\d{4}-\d{2}-\d{2}$/;
// Pure (L4, RX-w4-31). The purchase tax % typed on an order: blank = none, 0 to 25 with at most two decimals.
export function purchaseTaxOf(v) {
  const raw = String(v ?? '').trim();
  if (!raw) return 0;
  if (!/^\d{1,2}(\.\d{1,2})?$/.test(raw) || Number(raw) > 25) fail(400, 'Purchase tax must be a percent from 0 to 25, with at most two decimals');
  return Number(raw);
}
// Pure. Tax in cents on a cost in cents, rounded half up.
export const purchaseTaxCents = (costCents, pct) => Math.floor((Number(costCents) * Math.round(Number(pct) * 100) + 5000) / 10000);
// Pure. Validates the details form against the current record (a field left out keeps its value).
export function detailsOf(input, base = {}) {
  const pick = (k, fn) => (input[k] === undefined ? base[k] : fn(input[k]));
  const out = {
    po_number: pick('po_number', v => str(v, { max: 120, label: 'PO number' })),
    delivery_mode: pick('delivery_mode', v => (DELIVERY_MODES.includes(String(v)) ? String(v) : fail(400, `Delivery must be one of: ${DELIVERY_MODES.join(', ')}`))),
    delivery_address: pick('delivery_address', v => str(v, { max: 255, label: 'Delivery address' })),
    contact_user_id: pick('contact_user_id', v => (v === '' || v == null ? null : idOf(v, 'Point of contact'))),
    contact_method: pick('contact_method', v => (CONTACT_METHODS.includes(String(v)) ? String(v) : fail(400, `Contact method must be one of: ${CONTACT_METHODS.join(', ')}`))),
    delivery_date: pick('delivery_date', v => { const s = String(v ?? '').trim(); if (!s) return null; if (!DATE.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`))) fail(400, 'Delivery date must be a day like 2026-11-03'); return s; }),
    delivery_window: pick('delivery_window', v => str(v, { max: 40, label: 'Delivery time' })),
    notes_to_supplier: pick('notes_to_supplier', v => str(v, { max: 2000, label: 'Notes to supplier' })),
    show_costs: pick('show_costs', v => truthy(v)),
    purchase_tax_pct: pick('purchase_tax_pct', purchaseTaxOf), // L4 (RX-w4-31)
  };
  for (const k of Object.keys(out)) if (out[k] === undefined) out[k] = k === 'delivery_mode' ? 'job_site' : k === 'contact_method' ? 'phone' : k === 'show_costs' ? false : k === 'purchase_tax_pct' ? 0 : k === 'contact_user_id' || k === 'delivery_date' ? null : '';
  return out;
}
async function officeAddress(scope) {
  const cfg = await one('SELECT business_address FROM crm_payment_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]).catch(() => null);
  return cfg?.business_address || '';
}
function feeSupplier(names, selected) {
  if (names.includes(selected)) return selected;
  if (!selected && names.length === 1) return names[0];
  fail(400, 'Select the supplier charging the delivery fee from the suppliers on this order.');
}
export async function saveOrderDetails(scope, input) {
  // L4: the catalog editor (src/tools/field-roofr.js, field-r13-sales.js) needs money.edit; setting a tax on every catalog item from here needs the same, checked before anything is written.
  const applyToCatalog = truthy(input.apply_tax_to_catalog) && (input.purchase_tax_pct !== undefined || !!input.purchase_tax_rate_id);
  if (applyToCatalog && !(await (await import('./team.js')).can(scope, 'money.edit'))) fail(403, 'Setting the tax on every catalog item needs the "money.edit" permission, like the Catalog page.');
  await gateOrder(scope, input);
  return tx(async db => {
    const row = await lockOrder(db, scope, input);
    checkRev(row, input);
    if (row.status === 'invoiced') fail(409, 'This order is invoiced and final.');
    if (input.purchase_tax_rate_id || input.purchase_tax_pct !== undefined || input.delivery_fee !== undefined || input.delivery_fee_supplier !== undefined) {
      if (!(await features(scope.workspaceId, db))['jobs.material_order_charges']) fail(409, 'Material order taxes and delivery fees are turned off in Company Settings.');
    }
    if (input.purchase_tax_rate_id) {
      const rate = await db.get('SELECT rate_bp FROM field_tax_rates WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.purchase_tax_rate_id, 'Purchase tax rate'), scope.workspaceId, scope.projectId]);
      if (!rate) fail(404, 'Purchase tax rate not found');
      input = { ...input, purchase_tax_pct: Number(rate.rate_bp) / 100 };
    }
    const f = detailsOf(input, recordShape(row, []));
    const fee = input.delivery_fee === undefined ? Number(row.delivery_fee_cents || 0) : centsOf(input.delivery_fee, 'Delivery fee') || 0;
    let supplier = row.delivery_fee_supplier || '';
    if (!fee) supplier = '';
    else if (input.delivery_fee !== undefined || input.delivery_fee_supplier !== undefined) {
      const suppliers = await db.all("SELECT DISTINCT TRIM(supplier) AS name FROM field_material_order_lines WHERE order_id=? AND workspace_id=? AND TRIM(supplier)<>''", [row.id, scope.workspaceId]);
      supplier = feeSupplier(suppliers.map(s => s.name), String(input.delivery_fee_supplier ?? supplier).trim());
    }
    if (f.contact_user_id != null) {
      const u = await db.get('SELECT u.id FROM users u LEFT JOIN workspace_members m ON m.user_id=u.id AND m.workspace_id=? WHERE u.id=? AND u.deactivated_at IS NULL AND (u.workspace_id=? OR m.user_id IS NOT NULL)', [scope.workspaceId, f.contact_user_id, scope.workspaceId]);
      if (!u) fail(404, 'The point of contact must be an active login of this workspace');
    }
    const job = await db.get('SELECT address FROM field_jobs WHERE id=? AND workspace_id=?', [row.job_id, scope.workspaceId]);
    // RX-w4-28: a picked supplier branch fills the pickup address; a typed address still wins when one is typed
    const typed = f.delivery_mode === 'branch' && !f.delivery_address && input.branch_id ? await branchAddress(scope, input.branch_id) : f.delivery_address;
    const address = deliveryAddressFor(f.delivery_mode, { job: job?.address || '', office: await officeAddress(scope), typed });
    if ((f.delivery_mode === 'branch' || f.delivery_mode === 'custom') && !address) fail(400, f.delivery_mode === 'branch' ? 'Type the supplier branch for the pickup' : 'Type the delivery address');
    await db.run('UPDATE field_material_orders SET po_number=?, delivery_mode=?, delivery_address=?, contact_user_id=?, contact_method=?, delivery_date=?, delivery_window=?, notes_to_supplier=?, show_costs=?, purchase_tax_pct=?, delivery_fee_cents=?, delivery_fee_supplier=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?',
      [f.po_number || null, f.delivery_mode, address.slice(0, 255), f.contact_user_id, f.contact_method, f.delivery_date, f.delivery_window, f.notes_to_supplier || null, f.show_costs ? 1 : 0, f.purchase_tax_pct, fee, supplier, row.id, scope.workspaceId, scope.projectId]);
    if (applyToCatalog) { // L4: the same percent on every catalog item of this project
      await db.run('UPDATE field_catalog SET tax_pct=? WHERE workspace_id=? AND project_id=?', [f.purchase_tax_pct, scope.workspaceId, scope.projectId]);
      await writeLog(db, scope, row.job_id, 'update_job', `Catalog: tax set to ${f.purchase_tax_pct}% on every item (from material order MO-${row.id})`, { source: 'app' });
    }
    await writeLog(db, scope, row.job_id, 'update_job', `Material order MO-${row.id} details: ${[f.po_number ? `PO ${f.po_number}` : '', `${DELIVERY_LABELS[f.delivery_mode]}${address ? ` (${address})` : ''}`, f.delivery_date ? `${f.delivery_date}${f.delivery_window ? ` ${f.delivery_window}` : ''}` : '', CONTACT_LABELS[f.contact_method], f.show_costs ? 'costs shown' : 'costs hidden', f.purchase_tax_pct ? `purchase tax ${f.purchase_tax_pct}%` : ''].filter(Boolean).join('; ')}`.slice(0, 2000), { source: 'app' });
    return { id: Number(row.id), revision: Number(row.revision) + 1, delivery_address: address, checklist: sendChecklist({ ...recordShape(row, []), ...f, delivery_address: address }) };
  });
}
// Posts the order to Books as A/P bills, one per supplier, through insertAp (the path a bill typed on the job takes:
// Dr expense, Cr A/P, vendor, due date, approval rule). Called inside the status transaction, only when the order reaches
// 'invoiced', and only while no bill carries this order's id. Each supplier charges purchase tax on its own
// material subtotal. Only the supplier that charges the flat delivery fee receives it.
async function postOrderBills(db, scope, row, supplierRef) {
  const existing = await db.get('SELECT COUNT(*) AS n FROM field_ap WHERE material_order_id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
  if (Number(existing.n) > 0) return [];
  const lines = await db.all('SELECT * FROM field_material_order_lines WHERE order_id=? AND workspace_id=? ORDER BY position, id', [row.id, scope.workspaceId]);
  const noCost = lines.filter(l => l.unit_cost_cents == null);
  if (noCost.length) fail(409, `${noCost.length} line${noCost.length === 1 ? ' has' : 's have'} no unit cost (${noCost.slice(0, 3).map(l => l.name).join(', ')}${noCost.length > 3 ? ', ...' : ''}). A bill needs a cost on every line: add the costs, or mark it invoiced without a bill.`);
  const noSupplier = lines.filter(l => !String(l.supplier || '').trim());
  if (noSupplier.length) fail(409, 'Every line needs a supplier before it can be billed. Set a default supplier on the Catalog page, or mark it invoiced without a bill.');
  const { groups } = groupLines(lines, false);
  const fee = Number(row.delivery_fee_cents);
  const deliverySupplier = fee ? feeSupplier(groups.map(g => g.supplier), row.delivery_fee_supplier) : '';
  const job = await db.get('SELECT * FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [row.job_id, scope.workspaceId, scope.projectId]);
  if (!job) fail(404, 'Job not found');
  const out = [];
  for (const { supplier, subtotal_cents: subtotal } of groups) {
    const cents = subtotal + purchaseTaxCents(subtotal, row.purchase_tax_pct) + (supplier === deliverySupplier ? fee : 0);
    if (cents <= 0) continue;
    const made = await insertAp(db, scope, job, { supplier, amount: (cents / 100).toFixed(2), invoice_no: String(supplierRef || row.po_number || `MO-${row.id}`).slice(0, 60), invoice_date: new Date().toISOString().slice(0, 10), said: `A/P from material order ${row.proposal_id ? `for proposal ${row.proposal_id}` : `MO-${row.id}`}: ${supplier} ${money(cents)}` });
    await db.run('UPDATE field_ap SET material_order_id=? WHERE id=? AND workspace_id=?', [row.id, made.id, scope.workspaceId]);
    out.push({ ap_id: Number(made.id), supplier, amount_cents: cents });
  }
  return out;
}
export async function setOrderStatus(scope, input) {
  const raw = String(input.status ?? '').trim().toLowerCase();
  const status = ORDER_STATUSES.includes(STATUS_ALIASES[raw] || raw) ? (STATUS_ALIASES[raw] || raw) : fail(400, `Status must be one of: ${ORDER_STATUSES.join(', ')} (received = delivered)`);
  const note = input.note === undefined || input.note === '' ? null : str(input.note, { max: 500, label: 'Note' });
  const ref = input.supplier_ref === undefined || String(input.supplier_ref).trim() === '' ? null : str(input.supplier_ref, { max: 80, label: 'Supplier reference' });
  const skipBill = truthy(input.skip_bill);
  await gateOrder(scope, input);
  return tx(async db => {
    const row = await lockOrder(db, scope, input);
    checkRev(row, input);
    if (row.status === status) {
      if (note == null && ref == null) return { id: Number(row.id), status, unchanged: true };
      if (row.status === 'invoiced') fail(409, 'This order is invoiced and final.');
    } else {
      if (!(TRANSITIONS[row.status] || []).includes(status)) fail(409, row.status === 'invoiced' ? 'This order is invoiced and its bills are in Books: it cannot move.' : `An order cannot go from ${row.status} to ${status}. From ${row.status} it can go to: ${(TRANSITIONS[row.status] || []).join(', ')}.`);
      const back = ORDER_STATUSES.indexOf(status) < ORDER_STATUSES.indexOf(row.status);
      if (back && row.status === 'delivered' && note == null) fail(400, 'Add a note saying why a delivered order is going back.');
    }
    const rank = ORDER_STATUSES.indexOf(status); const now = new Date();
    const sentAt = rank >= 1 ? (row.sent_at || row.ordered_at || now) : null;
    const confirmedAt = status === 'confirmed' ? (row.confirmed_at || now) : (rank > 2 ? row.confirmed_at || null : null);
    const deliveredAt = rank >= 3 ? (row.delivered_at || now) : null;
    const invoicedAt = status === 'invoiced' ? (row.invoiced_at || now) : null;
    let bills = [];
    if (status === 'invoiced' && row.status !== 'invoiced' && !skipBill) bills = await postOrderBills(db, scope, row, ref || row.supplier_ref);
    await db.run('UPDATE field_material_orders SET status=?, ordered_at=?, sent_at=?, confirmed_at=?, delivered_at=?, invoiced_at=?, supplier_ref=COALESCE(?, supplier_ref), note=COALESCE(?, note), charges_finalized=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?',
      [status, sentAt, sentAt, confirmedAt, deliveredAt, invoicedAt, ref, note, status === 'invoiced' ? 1 : 0, row.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, row.job_id, 'update_job', `Material order${row.proposal_id ? '' : ` MO-${row.id}`}: ${row.status} -> ${status}${note ? ` (${note})` : ''}${bills.length ? `; ${bills.length} A/P bill${bills.length === 1 ? '' : 's'} posted to Books, ${money(bills.reduce((t, x) => t + x.amount_cents, 0))}` : ''}`.slice(0, 2000), { source: 'app' });
    const checklist = status === 'sent' ? sendChecklist(recordShape(row, [])) : [];
    return { id: Number(row.id), order_id: Number(row.id), status, revision: Number(row.revision) + 1, bills, checklist };
  });
}

// ---- r13-sales ----
// Roofr #38: material order templates (field_order_templates, migration 138). Saving turns each line into units per
// square of roof (qty / (squares x (1 + waste/100)), 6 dp) unless it is counted "each" (a dump fee, pipe boots), which
// keeps its quantity. Starting an order from a template scales every per-square line to the job's measured squares with
// the template's stored waste and rounds up to whole units (a bundle is never split); unit costs come from the catalog
// as it is now (blank = "no cost yet"), never from the template. No supplier connection: the order is still a record.
export const MAX_TEMPLATE_LINES = 200;
const round6 = n => Math.round(Number(n) * 1e6) / 1e6;
const parseJson = (v, fb) => { if (v == null) return fb; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return fb; } };
// Pure. squares x (1 + waste/100) x per_sq, rounded to 6 dp first so 25.74 x 3 = 77.22 (never 77.2200000001), then up.
export function scaleTemplate(template, squares) {
  const sq = Number(squares);
  const waste = Number(template.waste_pct || 0);
  return (template.items || []).map(i => {
    if (i.per_sq == null) return { ...i, qty: Number(i.qty || 0), scaled: false };
    if (!(sq > 0)) return { ...i, qty: null, scaled: true };
    return { ...i, qty: Math.ceil(round6(sq * (1 + waste / 100) * Number(i.per_sq))), scaled: true };
  });
}
function wasteOf(v, fallback) {
  if (v == null || String(v).trim() === '') return fallback;
  const n = Number(String(v).trim().replace(/%$/, ''));
  if (!Number.isFinite(n) || n < 0 || n > 50) fail(400, 'Waste % must be a number from 0 to 50');
  return Math.round(n * 100) / 100;
}
// The squares an order is for: the proposal's measure, else the job's Squares field. null when neither is set.
export async function squaresFor(scope, p) {
  const t = p.measure_totals;
  if (t && Number(t.squares) > 0) return { squares: Number(t.squares), from: 'measure', waste_pct: null };
  const j = await one('SELECT squares FROM field_jobs WHERE id=? AND workspace_id=?', [p.job.id, scope.workspaceId]);
  return j && Number(j.squares) > 0 ? { squares: Number(j.squares), from: 'job', waste_pct: null } : null;
}
export async function measureWaste(scope, p) {
  if (p.waste_pct != null) return Number(p.waste_pct); // Roofr lane 1: the waste the proposal was priced with wins over the measure's recommendation
  if (!p.measure_id) return null;
  const m = await one('SELECT waste_pct_recommended FROM field_measures WHERE id=? AND workspace_id=? AND project_id=?', [p.measure_id, scope.workspaceId, scope.projectId]);
  return m && m.waste_pct_recommended != null ? Number(m.waste_pct_recommended) : null;
}
export async function saveOrderTemplate(scope, input) {
  const { p, chosen } = await signedProposal(scope, input.proposal_id);
  const name = str(input.name, { max: 120, min: 1, label: 'Template name' });
  const order = await orderFor(scope, p.id, { includeCatalog: true });
  const base = await squaresFor(scope, p);
  const waste = wasteOf(input.waste_pct, (await measureWaste(scope, p)) ?? 0);
  const items = order.groups.flatMap(g => g.items.map(i => {
    const src = chosen.lines.find(l => i.catalog_id ? Number(l.catalog_id) === Number(i.catalog_id) : l.name === i.name && l.sku === i.sku) || {};
    const each = src.measure_key === 'each' || !base;
    return { name: i.name, sku: i.sku || null, supplier: g.supplier === NO_SUPPLIER ? '' : g.supplier, unit: i.unit || '', catalog_id: i.catalog_id ?? null, catalog_identity_recorded: i.catalog_identity_recorded !== false,
      ...(each ? { qty: Number(i.qty), per_sq: null } : { per_sq: round6(Number(i.qty) / (base.squares * (1 + waste / 100))) }) };
  }));
  if (!items.length) fail(400, 'This order has no lines to save');
  if (items.length > MAX_TEMPLATE_LINES) fail(400, `A template holds at most ${MAX_TEMPLATE_LINES} lines`);
  return tx(async db => {
    if (await db.get('SELECT id FROM field_order_templates WHERE project_id=? AND name=?', [scope.projectId, name])) fail(409, `A material order template named ${name} already exists`);
    const r = await db.run('INSERT INTO field_order_templates (workspace_id, project_id, name, base_squares, waste_pct, items, source_proposal_id, created_by) VALUES (?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, name, base ? base.squares : 0, waste, JSON.stringify(items), p.id, scope.userId ?? null]);
    await writeLog(db, scope, p.job.id, 'update_job', `Material order for ${p.number} saved as template "${name}" (${items.length} line${items.length === 1 ? '' : 's'}${base ? `, ${base.squares} sq, ${waste}% waste` : ', fixed quantities'})`, { source: 'app' });
    return { id: Number(r.insertId), name, items: items.length, base_squares: base ? base.squares : 0, waste_pct: waste };
  });
}
const tplShape = r => ({ id: Number(r.id), name: r.name, base_squares: Number(r.base_squares), waste_pct: Number(r.waste_pct), items: parseJson(r.items, []), active: !!Number(r.active), source_proposal_id: r.source_proposal_id == null ? null : Number(r.source_proposal_id), created_at: r.created_at });
export async function listOrderTemplates(scope, { active = true } = {}) {
  try { return (await q(`SELECT * FROM field_order_templates WHERE workspace_id=? AND project_id=?${active ? ' AND active=1' : ''} ORDER BY name, id LIMIT 200`, [scope.workspaceId, scope.projectId])).map(tplShape); }
  catch (e) { if (e.code === 'ER_NO_SUCH_TABLE') return []; throw e; }
}
export async function readOrderTemplate(scope, id) {
  const r = await one('SELECT * FROM field_order_templates WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Template'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Material order template not found');
  return tplShape(r);
}
export async function archiveOrderTemplate(scope, input) {
  const t = await readOrderTemplate(scope, input.template_id ?? input.id);
  await q('UPDATE field_order_templates SET active=? WHERE id=?', [input.restore ? 1 : 0, t.id]);
  return { id: t.id, active: !!input.restore };
}
// Starts the order record from a template. With proposal_id: the signed proposal's order (squares from its measure or the
// job). Roofr lane 2: with job_id (+ optional measure_id) and no proposal: an order on the job alone, scaled to that
// measure's squares, else the job's Squares field. A job can hold several such orders.
async function jobBase(scope, input) {
  const jobId = idOf(input.job_id, 'Job');
  const job = await one('SELECT id, job_code, squares, address FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND archived_at IS NULL', [jobId, scope.workspaceId, scope.projectId]);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(scope, job.id);
  let measureId = null; let base = null;
  if (input.measure_id != null && String(input.measure_id).trim() !== '') {
    const m = await one('SELECT id, source, totals FROM field_measures WHERE id=? AND job_id=? AND workspace_id=? AND project_id=?', [idOf(input.measure_id, 'Measure'), job.id, scope.workspaceId, scope.projectId]);
    if (!m) fail(404, 'Measure not found on this job');
    if (m.source === 'plan') fail(400, 'A plan takeoff has no roof totals; pick a roof measure.');
    const sq = Number(parseJson(m.totals, {}).squares);
    measureId = Number(m.id);
    if (sq > 0) base = { squares: sq, from: 'measure', waste_pct: null };
  }
  if (!base && Number(job.squares) > 0) base = { squares: Number(job.squares), from: 'job', waste_pct: null };
  return { job, measureId, base };
}
// The template's lines scaled to a base, with the catalog's current costs and the supplier defaults filled in.
async function scaledTemplateLines(scope, t, base) {
  const scaled = scaleTemplate(t, base?.squares);
  const costs = new Map();
  const ids = [...new Set(scaled.map(i => Number(i.catalog_id)).filter(n => n > 0))];
  if (ids.length) for (const r of await q('SELECT id, cost_cents FROM field_catalog WHERE workspace_id=? AND project_id=? AND active=1 AND id IN (?)', [scope.workspaceId, scope.projectId, ids])) costs.set(Number(r.id), r.cost_cents == null ? null : Number(r.cost_cents));
  const sc = await supplierContext(scope, scaled);
  return scaled.map(l => ({ ...l, supplier: supplierFor(l.supplier, sc.categories.get(Number(l.catalog_id)), sc.defaults), unit_cost_cents: l.catalog_id && costs.has(Number(l.catalog_id)) ? costs.get(Number(l.catalog_id)) : null }));
}
export async function startOrderFromTemplate(scope, input) {
  const hasProposal = input.proposal_id != null && String(input.proposal_id).trim() !== '';
  let p = null; let chosen = null; let job; let measureId = null; let base;
  if (hasProposal) {
    ({ p, chosen } = await signedProposal(scope, input.proposal_id));
    job = p.job; measureId = p.measure_id ?? null; base = await squaresFor(scope, p);
  } else {
    const j = await jobBase(scope, input);
    job = j.job; measureId = j.measureId; base = j.base;
  }
  const t = await readOrderTemplate(scope, input.template_id);
  if (!t.active) fail(409, 'This template is archived');
  if (!base && t.items.some(i => i.per_sq != null)) fail(400, hasProposal ? 'No measured squares on this proposal or job: attach a measure or fill in Squares on the job, then start from the template.' : 'No measured squares: pick a measure with squares or fill in Squares on the job, then start from the template.');
  const scaled = await scaledTemplateLines(scope, t, base);
  const signedQty = new Map(chosen ? chosen.lines.filter(l => l.type === 'material').map(l => [l.name, Number(l.qty)]) : []);
  return tx(async db => {
    await checkFieldLines(db, scope, job.id, scaled);
    if (hasProposal) {
      const have = await db.get('SELECT id FROM field_material_orders WHERE proposal_id=? AND workspace_id=? AND project_id=? AND (option_key=? OR option_key IS NULL) ORDER BY id DESC LIMIT 1 FOR UPDATE', [p.id, scope.workspaceId, scope.projectId, chosen.key]);
      if (have) fail(409, 'This order record already exists. Template lines can only start a new record (or be imported into a draft).');
    }
    const r = await db.run('INSERT INTO field_material_orders (workspace_id, project_id, proposal_id, job_id, measure_id, status, created_by, template_id, option_key, source_hash, source_status, po_number, delivery_mode, delivery_address) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, hasProposal ? p.id : null, job.id, hasProposal ? null : measureId, 'draft', scope.userId || null, t.id, hasProposal ? chosen.key : null, hasProposal ? optionHash(chosen) : null, hasProposal ? p.status : null, String(job.address || '').slice(0, 120) || null, 'job_site', String(job.address || '').slice(0, 255)]);
    const orderId = Number(r.insertId);
    let pos = 0;
    for (const l of scaled) {
      await db.run('INSERT INTO field_material_order_lines (workspace_id, order_id, position, supplier, name, sku, qty, signed_qty, unit, unit_cost_cents, catalog_id, catalog_identity_recorded) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, orderId, pos++, String(l.supplier).slice(0, 120), String(l.name).slice(0, 255), l.sku ? String(l.sku).slice(0, 80) : null, l.qty ?? 0, signedQty.has(l.name) ? signedQty.get(l.name) : null, String(l.unit || '').slice(0, 20), l.unit_cost_cents, l.catalog_id ?? null, l.catalog_identity_recorded === false ? 0 : 1]);
    }
    const label = hasProposal ? `for ${p.number}` : `MO-${orderId} on ${job.job_code}`;
    await writeLog(db, scope, job.id, 'update_job', `Material order ${label} started from template "${t.name}" (${pos} line${pos === 1 ? '' : 's'}${base ? `, scaled to ${base.squares} sq + ${t.waste_pct}% waste` : ''})`, { source: 'app' });
    return { id: orderId, order_id: orderId, proposal_id: hasProposal ? p.id : null, job_id: Number(job.id), status: 'draft', template_id: t.id, squares: base?.squares ?? null, lines: pos };
  });
}
// RX-w3-34: one proposal template feeds a material order too. The template's material lines for one option are
// quantified from the job's roof measure exactly as a proposal would (same formulas, waste and rounding), then saved as a
// draft order on the job. No proposal is needed. Labor and other lines stay off the order. Unit costs come from the
// catalog as it is now; a line with no measured quantity is left off and named in the result. Nothing is sent.
export function materialLinesOf(option) {
  return (option?.lines || []).filter(l => l.type === 'material' && Number(l.qty) > 0);
}
export async function startOrderFromProposalTemplate(scope, input = {}) {
  const jobId = idOf(input.job_id, 'Job');
  const job = await one('SELECT id, job_code, address FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND archived_at IS NULL', [jobId, scope.workspaceId, scope.projectId]);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(scope, job.id);
  let measure;
  if (input.measure_id != null && String(input.measure_id).trim() !== '') measure = await readMeasure(scope, input.measure_id);
  else {
    const last = await one("SELECT id FROM field_measures WHERE job_id=? AND workspace_id=? AND project_id=? AND (source IS NULL OR source<>'plan') ORDER BY id DESC LIMIT 1", [job.id, scope.workspaceId, scope.projectId]);
    if (!last) fail(400, 'This job has no roof measure. Measure the roof first, then start the order from the template.');
    measure = await readMeasure(scope, last.id);
  }
  if (Number(measure.job_id) !== Number(job.id)) fail(400, 'That measure belongs to another job');
  if (measure.source === 'plan') fail(400, 'A plan takeoff has no roof totals; pick a roof measure.');
  const template = await readProposalTemplate(scope, input.template_id);
  if (template.active != null && !Number(template.active)) fail(409, 'This template is archived');
  const totals = parseJson(measure.totals, {});
  const options = buildOptions(template, totals, await itemsByIdFor(scope, template), null, null, 1);
  const want = String(input.option || '').trim();
  const opt = want ? options.find(o => o.key === want) : options[0];
  if (!opt) fail(404, want ? 'That option is not on this template' : 'This template has no items in any option');
  const mats = materialLinesOf(opt);
  if (!mats.length) fail(400, 'This option has no material lines with a measured quantity');
  const sc = await supplierContext(scope, mats);
  const lines = mats.map(l => ({ ...l, supplier: supplierFor(l.supplier, sc.categories.get(Number(l.catalog_id)), sc.defaults) }));
  const left_off = (opt.incomplete || []).concat((opt.lines || []).filter(l => l.type === 'material' && !(Number(l.qty) > 0)).map(l => l.name));
  return tx(async db => {
    await checkFieldLines(db, scope, job.id, lines);
    const r = await db.run('INSERT INTO field_material_orders (workspace_id, project_id, proposal_id, job_id, measure_id, status, created_by, option_key, po_number, delivery_mode, delivery_address) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, null, job.id, measure.id, 'draft', scope.userId || null, opt.key, String(job.address || '').slice(0, 120) || null, 'job_site', String(job.address || '').slice(0, 255)]);
    const orderId = Number(r.insertId);
    let pos = 0;
    for (const l of lines) {
      await db.run('INSERT INTO field_material_order_lines (workspace_id, order_id, position, supplier, name, sku, qty, signed_qty, unit, unit_cost_cents, catalog_id, catalog_identity_recorded) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, orderId, pos++, String(l.supplier).slice(0, 120), String(l.name).slice(0, 255), l.sku ? String(l.sku).slice(0, 80) : null, l.qty, null, String(l.unit || '').slice(0, 20), l.unit_cost_cents ?? null, l.catalog_id ?? null, l.catalog_identity_recorded === false ? 0 : 1]);
    }
    await writeLog(db, scope, job.id, 'update_job', `Material order MO-${orderId} on ${job.job_code} started from proposal template "${template.name}" (${opt.label || opt.key}, ${pos} line${pos === 1 ? '' : 's'}, measure #${measure.id})`, { source: 'app' });
    return { id: orderId, order_id: orderId, job_id: Number(job.id), measure_id: Number(measure.id), option: opt.key, status: 'draft', lines: pos, left_off };
  });
}
// Pure. Which template lines are new to an order: a line whose name is already on the order is skipped (no doubling).
export function importableLines(existingLines, templateLines) {
  const have = new Set((existingLines || []).map(l => String(l.name).trim().toLowerCase()));
  return (templateLines || []).filter(l => !have.has(String(l.name).trim().toLowerCase()));
}
// Lane C: add a template's lines to an existing DRAFT order (Roofr "Import from template" on the items grid). Per-square
// lines scale to the order's proposal measure / job squares like a start does; lines already on the order are skipped.
export async function importTemplateLines(scope, input) {
  await gateOrder(scope, input);
  const t = await readOrderTemplate(scope, input.template_id);
  if (!t.active) fail(409, 'This template is archived');
  return tx(async db => {
    const row = await lockOrder(db, scope, input);
    checkRev(row, input);
    if (row.status !== 'draft') fail(409, `This order is ${row.status}. Set it back to draft to add lines.`);
    let base = null;
    if (row.proposal_id) { const p = await readProposal(scope, row.proposal_id); base = await squaresFor(scope, p); }
    else {
      const j = await jobBase(scope, { job_id: row.job_id, measure_id: row.measure_id });
      base = j.base;
    }
    if (!base && t.items.some(i => i.per_sq != null)) fail(400, 'No measured squares on this order\'s proposal or job: per-square template lines cannot be scaled.');
    const existing = await db.all('SELECT name, position FROM field_material_order_lines WHERE order_id=? AND workspace_id=? ORDER BY position, id', [row.id, scope.workspaceId]);
    const add = importableLines(existing, await scaledTemplateLines(scope, t, base));
    await checkFieldLines(db, scope, row.job_id, add);
    let pos = existing.length ? Math.max(...existing.map(l => Number(l.position))) + 1 : 0;
    for (const l of add) {
      await db.run('INSERT INTO field_material_order_lines (workspace_id, order_id, position, supplier, name, sku, qty, signed_qty, unit, unit_cost_cents, catalog_id, catalog_identity_recorded) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, row.id, pos++, String(l.supplier).slice(0, 120), String(l.name).slice(0, 255), l.sku ? String(l.sku).slice(0, 80) : null, l.qty ?? 0, null, String(l.unit || '').slice(0, 20), l.unit_cost_cents, l.catalog_id ?? null, l.catalog_identity_recorded === false ? 0 : 1]);
    }
    if (add.length) await db.run('UPDATE field_material_orders SET revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [row.id, scope.workspaceId]);
    await writeLog(db, scope, row.job_id, 'update_job', `Material order MO-${row.id}: ${add.length} line${add.length === 1 ? '' : 's'} imported from template "${t.name}"${t.items.length - add.length ? ` (${t.items.length - add.length} already on the order)` : ''}`, { source: 'app' });
    return { id: Number(row.id), revision: Number(row.revision) + (add.length ? 1 : 0), added: add.length, skipped: t.items.length - add.length };
  });
}
// ---- end r13-sales ----
