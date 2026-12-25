// CSV import on the Payments page (Lane 1 of the GHL parity plan; migration 330): products, orders and transactions.
//
//   products      become real catalog products (the same saveProduct the Products tab uses). A name you already have is skipped.
//   orders        become HISTORY rows (crm_pay_import_orders): what a customer bought before RankHub. They are never invoices, never
//   transactions  reach Books and never touch stock or a customer's balance. Shown on the Orders and Transactions tabs, marked Imported.
//
// Two steps, same as every import in RankHub: a preview that changes nothing, then Import. A row that cannot be read is listed with its
// line number and why; the rest still import. Money is read as dollars and kept as integer cents. Pasted text only, up to 1,000 rows.
import { q, one } from '../db.js';
import { fail, emailOf } from './store.js';
import { parseCsv } from '../util/csv.js';
import { dollarsText } from './order-math.js';
import { centsOf, saveProduct, listProducts, createDocument, addLine, rateOf, UNITS } from './payments.js';
import { createContactTx } from './store.js';

export const IMPORT_KINDS = ['products', 'orders', 'transactions', 'invoices'];
export const MAX_IMPORT_INVOICES = 200; // W6.2 D-A6-029: invoices are real documents, so fewer at a time than history rows
export const MAX_IMPORT_ROWS = 1000;
const ORDER_STATUSES = ['paid', 'pending', 'canceled', 'refunded'];
const TXN_STATUSES = ['succeeded', 'pending', 'failed', 'refunded', 'canceled'];
const flag = (v) => (['1', 'true', 'on', 'yes', 'y', true, 1].includes(typeof v === 'string' ? v.trim().toLowerCase() : v) ? 1 : 0);
const norm = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
const pick = (row, ...keys) => { for (const k of keys) if (row[k]) return row[k]; return ''; };
// 2026-10-30, 10/30/2026 or 10/30/26 -> 2026-10-30. Anything else is a problem, never a guess.
export function dayOf(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  let y; let m; let d; let hit;
  if ((hit = /^(\d{4})-(\d{2})-(\d{2})/.exec(t))) [y, m, d] = [hit[1], hit[2], hit[3]];
  else if ((hit = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(t))) { m = hit[1].padStart(2, '0'); d = hit[2].padStart(2, '0'); y = hit[3].length === 2 ? `20${hit[3]}` : hit[3]; }
  else fail(400, `"${t.slice(0, 20)}" is not a date (use 2026-10-30 or 10/30/2026)`);
  const dt = new Date(`${y}-${m}-${d}T00:00:00Z`);
  if (Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== `${y}-${m}-${d}`) fail(400, `${y}-${m}-${d} is not a real date`);
  return `${y}-${m}-${d}`;
}
function readRows(csv) {
  let rows;
  try { rows = parseCsv(String(csv || ''), { maxBytes: 512000 }); } catch (e) { fail(e.statusCode || 400, e.message); }
  if (rows.length < 2) fail(400, 'Paste a header row and at least one data row');
  if (rows.length > MAX_IMPORT_ROWS + 1) fail(400, `Import up to ${MAX_IMPORT_ROWS.toLocaleString('en-US')} rows at a time`);
  const head = rows[0].map(norm);
  if (new Set(head.filter(Boolean)).size !== head.filter(Boolean).length) fail(400, 'Two columns have the same heading');
  return rows.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, String(r[i] ?? '').trim()])));
}
const clip = (v, n) => String(v ?? '').slice(0, n);
const text = (v, n, label) => { const s = String(v ?? '').trim(); if (s.length > n) fail(400, `${label} is longer than ${n} characters`); return s; };

// products: name, price (required); unit, taxable (yes/no), description (optional)
function readProduct(row) {
  const name = text(pick(row, 'name', 'product', 'product_name', 'title'), 160, 'Name');
  if (!name) fail(400, 'No name');
  const rawPrice = pick(row, 'price', 'amount', 'unit_price');
  if (!rawPrice) fail(400, 'No price');
  const price = centsOf(rawPrice, 'Price');
  const unitRaw = pick(row, 'unit').toLowerCase();
  const unit = UNITS.includes(unitRaw) ? unitRaw : 'each';
  const taxRaw = pick(row, 'taxable', 'tax');
  return { name, price_cents: price, unit, taxable: taxRaw === '' ? 1 : flag(taxRaw), description: text(pick(row, 'description', 'details'), 1000, 'Description') };
}
// orders: reference (an order number from the other tool), total required; customer name and email, status, date, note optional
function readOrder(row) {
  const ref = text(pick(row, 'reference', 'order_number', 'order', 'id', 'number'), 60, 'Reference');
  if (!ref) fail(400, 'No order reference (a column named reference or order_number)');
  const rawTotal = pick(row, 'total', 'amount', 'order_total');
  if (!rawTotal) fail(400, 'No total');
  const status = (pick(row, 'status') || 'paid').toLowerCase();
  if (!ORDER_STATUSES.includes(status)) fail(400, `Status "${clip(status, 20)}" is not one of ${ORDER_STATUSES.join(', ')}`);
  const email = pick(row, 'customer_email', 'email');
  if (email && !emailOf(email)) fail(400, `"${clip(email, 40)}" is not an email address`);
  return { ref, total_cents: centsOf(rawTotal, 'Total'), status, customer_name: text(pick(row, 'customer_name', 'customer', 'name'), 160, 'Customer name'),
    customer_email: email ? emailOf(email) : '', placed_on: dayOf(pick(row, 'date', 'placed_on', 'created_at', 'order_date')), note: text(pick(row, 'note', 'notes'), 300, 'Note') };
}
// transactions: reference, amount required; customer name and email, status, method, date, note optional
function readTxn(row) {
  const ref = text(pick(row, 'reference', 'transaction_id', 'transaction', 'id'), 60, 'Reference');
  if (!ref) fail(400, 'No transaction reference (a column named reference or transaction_id)');
  const rawAmount = pick(row, 'amount', 'total');
  if (!rawAmount) fail(400, 'No amount');
  const status = (pick(row, 'status') || 'succeeded').toLowerCase();
  if (!TXN_STATUSES.includes(status)) fail(400, `Status "${clip(status, 20)}" is not one of ${TXN_STATUSES.join(', ')}`);
  const email = pick(row, 'customer_email', 'email');
  if (email && !emailOf(email)) fail(400, `"${clip(email, 40)}" is not an email address`);
  return { ref, amount_cents: centsOf(rawAmount, 'Amount'), status, method: text(pick(row, 'method', 'payment_method'), 30, 'Method'), customer_name: text(pick(row, 'customer_name', 'customer', 'name'), 160, 'Customer name'),
    customer_email: email ? emailOf(email) : '', paid_on: dayOf(pick(row, 'date', 'paid_on', 'created_at')), note: text(pick(row, 'note', 'notes'), 300, 'Note') };
}
const READERS = { products: readProduct, orders: readOrder, transactions: readTxn };

// W6.2 D-A6-029: invoices. One row = one line; rows that share an `invoice` reference make one invoice with several lines. The headings:
// invoice, customer_email (required, finds or makes the contact), customer_name, description, quantity (default 1), unit_price,
// taxable (yes/no, default yes), tax_rate (percent, once per invoice: the first row's wins), due_date, note. The invoices land as DRAFTS
// titled "Imported <invoice>": nothing is issued, emailed or posted to Books until a person checks and issues each one. A reference that
// already exists as an imported invoice is skipped. Any bad row stops its whole invoice, and every problem is listed with its line.
function readInvoiceRow(row) {
  const ref = text(pick(row, 'invoice', 'invoice_number', 'reference', 'number', 'id'), 60, 'Invoice');
  if (!ref) fail(400, 'No invoice reference (a column named invoice)');
  const email = emailOf(pick(row, 'customer_email', 'email'));
  if (!email) fail(400, 'No valid customer email');
  const description = text(pick(row, 'description', 'item', 'line', 'name'), 500, 'Description');
  if (!description) fail(400, 'No description');
  const rawPrice = pick(row, 'unit_price', 'price', 'amount');
  if (!rawPrice) fail(400, 'No unit price');
  const qtyText = pick(row, 'quantity', 'qty') || '1';
  if (!/^\d+(\.\d{1,3})?$/.test(qtyText) || Number(qtyText) <= 0 || Number(qtyText) > 100000) fail(400, 'Quantity is a positive number like 2 or 1.5');
  const taxRaw = pick(row, 'taxable', 'tax');
  const rate = pick(row, 'tax_rate', 'tax_percent');
  return { ref, email, name: text(pick(row, 'customer_name', 'customer', 'client'), 160, 'Customer name') || email, description, quantity: qtyText, unit_price: centsOf(rawPrice, 'Unit price'),
    taxable: taxRaw === '' ? 1 : flag(taxRaw), tax_rate: rate ? rateOf(rate) : null, due_on: dayOf(pick(row, 'due_date', 'due')), note: text(pick(row, 'note', 'notes'), 300, 'Note') };
}
async function importInvoices(scope, csv, apply) {
  const rows = readRows(csv);
  const out = { import: true, kind: 'invoices', applied: apply, rows: [], created: 0, skipped: 0, problems: [], total_cents: 0 };
  const groups = new Map(); // reference -> { lines: [{ line, item }], bad }
  rows.forEach((raw, i) => {
    const line = i + 2;
    try {
      const item = readInvoiceRow(raw);
      const g = groups.get(item.ref.toLowerCase()) || { ref: item.ref, lines: [], bad: false };
      g.lines.push({ line, item }); groups.set(item.ref.toLowerCase(), g);
    } catch (e) {
      if (!e.crm) throw e;
      out.problems.push({ line, error: e.message }); out.rows.push({ line, state: 'error', label: e.message });
      const ref = String(raw.invoice || raw.invoice_number || raw.reference || raw.number || raw.id || '').trim().toLowerCase();
      if (ref) { const g = groups.get(ref) || { ref, lines: [], bad: false }; g.bad = true; groups.set(ref, g); }
    }
  });
  if (groups.size > MAX_IMPORT_INVOICES) fail(400, `Import up to ${MAX_IMPORT_INVOICES} invoices at a time`);
  const have = new Set((await q("SELECT title FROM crm_documents WHERE workspace_id=? AND project_id=? AND kind='invoice' AND title LIKE 'Imported %' LIMIT 5000", [scope.workspaceId, scope.projectId])).map((r) => String(r.title).slice(9).toLowerCase()));
  for (const g of groups.values()) {
    const first = g.lines[0]; if (!first) continue;
    const total = g.lines.reduce((s, l) => s + BigInt(l.item.unit_price) * BigInt(Math.round(Number(l.item.quantity) * 1000)) / 1000n, 0n);
    if (g.bad) { out.problems.push({ line: first.line, error: `Invoice ${g.ref} has a row with a problem, so none of it was imported` }); out.rows.push({ line: first.line, state: 'error', label: `Invoice ${g.ref}: not imported` }); continue; }
    if (have.has(g.ref.toLowerCase())) { out.skipped++; out.rows.push({ line: first.line, state: 'duplicate', label: g.ref, cents: Number(total) }); continue; }
    if (new Set(g.lines.map((l) => l.item.email)).size > 1) { out.problems.push({ line: first.line, error: `Invoice ${g.ref} names more than one customer email` }); out.rows.push({ line: first.line, state: 'error', label: `Invoice ${g.ref}: more than one customer` }); continue; }
    if (apply) {
      try {
        let c = await one('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=? AND merged_into_id IS NULL AND deleted_at IS NULL LIMIT 1', [scope.workspaceId, scope.projectId, first.item.email]);
        if (!c) c = await createContactTx(scope, { name: first.item.name, email: first.item.email, source: 'invoice import' });
        const rate = first.item.tax_rate;
        const d = await createDocument(scope, { kind: 'invoice', contact_id: c.id, title: `Imported ${g.ref}`, tax_rate: rate == null ? undefined : (rate / 100).toFixed(2), due_date: first.item.due_on });
        for (const l of g.lines) await addLine(scope, { document_id: d.id, description: l.item.description, quantity: l.item.quantity, unit_price: dollarsText(l.item.unit_price), taxable: l.item.taxable ? '1' : '0' });
      } catch (e) { if (!e.crm) throw e; out.problems.push({ line: first.line, error: e.message }); out.rows.push({ line: first.line, state: 'error', label: `Invoice ${g.ref}: ${e.message}` }); continue; }
    }
    have.add(g.ref.toLowerCase());
    out.created++; out.total_cents += Number(total);
    out.rows.push({ line: first.line, state: apply ? 'imported' : 'new', label: `${g.ref} (${g.lines.length} line${g.lines.length > 1 ? 's' : ''})`, cents: Number(total) });
  }
  out.rows.sort((a, b) => a.line - b.line);
  out.rows = out.rows.slice(0, 200);
  return out;
}

// input: { kind, csv, apply }. Without apply nothing is written. Returns every row's outcome so the page can show what would happen.
export async function importCsv(scope, input) {
  const kind = IMPORT_KINDS.includes(input.kind) ? input.kind : fail(400, 'Choose products, orders or transactions');
  const apply = flag(input.apply) === 1;
  if (kind === 'invoices') return importInvoices(scope, input.csv, apply);
  const rows = readRows(input.csv);
  const read = READERS[kind];
  const have = new Set();
  if (kind === 'products') for (const p of await listProducts(scope)) have.add(p.name.toLowerCase());
  if (kind === 'orders') for (const r of await q('SELECT ref FROM crm_pay_import_orders WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])) have.add(r.ref.toLowerCase());
  if (kind === 'transactions') for (const r of await q('SELECT ref FROM crm_pay_import_txns WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])) have.add(r.ref.toLowerCase());
  const out = { import: true, kind, applied: apply, rows: [], created: 0, skipped: 0, problems: [], total_cents: 0 };
  for (let i = 0; i < rows.length; i++) {
    const line = i + 2;
    let item;
    try { item = read(rows[i]); } catch (e) { if (!e.crm) throw e; out.problems.push({ line, error: e.message }); out.rows.push({ line, state: 'error', label: e.message }); continue; }
    const key = String(item.name ?? item.ref).toLowerCase();
    const label = item.name ?? item.ref;
    const cents = item.price_cents ?? item.total_cents ?? item.amount_cents;
    if (have.has(key)) { out.skipped++; out.rows.push({ line, state: 'duplicate', label, cents: Number(cents) }); continue; }
    have.add(key);
    if (apply) {
      try {
      if (kind === 'products') await saveProduct(scope, { name: item.name, unit: item.unit, price: dollarsText(item.price_cents), taxable: item.taxable ? '1' : '', description: item.description });
      else if (kind === 'orders') await q('INSERT IGNORE INTO crm_pay_import_orders (workspace_id, project_id, ref, customer_name, customer_email, status, total_cents, placed_on, note) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, item.ref, item.customer_name, item.customer_email, item.status, item.total_cents.toString(), item.placed_on, item.note]);
      else await q('INSERT IGNORE INTO crm_pay_import_txns (workspace_id, project_id, ref, customer_name, customer_email, status, amount_cents, method, paid_on, note) VALUES (?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, item.ref, item.customer_name, item.customer_email, item.status, item.amount_cents.toString(), item.method, item.paid_on, item.note]);
      } catch (e) { if (!e.crm) throw e; have.delete(key); out.problems.push({ line, error: e.message }); out.rows.push({ line, state: 'error', label: e.message }); continue; }
    }
    out.created++; out.total_cents += Number(cents);
    out.rows.push({ line, state: apply ? 'imported' : 'new', label, cents: Number(cents) });
  }
  out.rows = out.rows.slice(0, 200);
  return out;
}

// What the Orders and Transactions tabs show under the live lists.
export async function listImportedOrders(scope) {
  return q('SELECT id, ref, customer_name, customer_email, status, total_cents, placed_on, note FROM crm_pay_import_orders WHERE workspace_id=? AND project_id=? ORDER BY placed_on DESC, id DESC LIMIT 300', [scope.workspaceId, scope.projectId]);
}
export async function listImportedTxns(scope) {
  return q('SELECT id, ref, customer_name, customer_email, status, amount_cents, method, paid_on, note FROM crm_pay_import_txns WHERE workspace_id=? AND project_id=? ORDER BY paid_on DESC, id DESC LIMIT 300', [scope.workspaceId, scope.projectId]);
}
export async function importedTotals(scope) {
  const o = await one('SELECT COUNT(*) AS n, COALESCE(SUM(total_cents), 0) AS cents FROM crm_pay_import_orders WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  const t = await one('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS cents FROM crm_pay_import_txns WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return { orders: { n: Number(o.n), cents: Number(o.cents) }, transactions: { n: Number(t.n), cents: Number(t.cents) } };
}
