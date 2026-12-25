// Products, estimates and invoices (GHL lane batch B5). Integer cents, BigInt math, half-up rounding:
//   line   = round(quantity_milli * unit_price / 1000)
//   tax    = round((taxable subtotal - its share of the discount) * rate_bp / 10000)
//   total  = subtotal - discount + tax      (W6.3: when prices include tax, total = subtotal - discount and tax is the part inside it)
// Sending an estimate or issuing an invoice assigns its number and freezes a snapshot of the business and customer, so
// later edits to the contact or products never change a document that went out. Payments are recorded by staff;
// there is no payment provider (online pay, text-to-pay and Stripe are off).
import { notTrashed } from '../field/boards.js'; // jn104: field_job_id picker skips trashed jobs (095)
// 109 (JobNimbus batch 6): kind `credit` (credit memo), credited_cents on invoices (balance = total - paid - credited),
// estimate void. Credit application, payment reversal/move, named tax rates and financing: src/crm/payments-extra.js.
import { q, one } from '../db.js';
import { checkFieldLines } from '../field/catalog-offices.js';
import { setProductOffice, documentOffice, requireProductOffice, checkDocumentOffices } from './product-locations.js';
import { tx, txRetry, fail, str, idOf, activity, confirmDelete, deletedActivity, quoted } from './store.js'; // r12-crm: deletes
import { emitEvent } from './events.js';
import { hashToken } from '../util/token-hash.js';
import { mintLink, DOC_TOKEN_SQL, TOKEN as LINK_TOKEN } from './public-links.js'; // hashed customer links (migration 253)
import * as books from '../books/hooks.js'; // Books P2: posting hooks (no-op until the project's ledger is live)
import { requireJobAccess } from '../field/job-access.js'; // r11: assigned-only roles
import { readProposal, listProposals } from '../field/proposals.js'; // r11-crm BQ-04: read-only use of track B's exports
import { couponDiscount } from './pay-math.js'; // GHL lane 6 (272): a coupon is part of the document's discount
import { percentDiscount, baseSubtotal, documentTotals, invoiceFeeForTotals } from './invoice-lines.js'; // roofr-d (325): percent discount, adjusted subtotal
import { inclusiveTax, categoryEffect } from './tax-w63.js'; // W6.3: prices that include tax, product tax categories

const reader = { all: q, get: one, run: q };
const MAX_CENTS = 100000000000n; // $1 billion
export const UNITS = ['each', 'hour', 'sq', 'sqft', 'lf', 'day', 'job', 'month'];
export const METHODS = ['cash', 'check', 'card', 'ach', 'other'];
export const MAX_DOCUMENT_LINES = 100;

// ---------- money ----------
export function centsOf(v, label = 'Amount') {
  if (v == null || v === '') return 0n;
  const s = String(v).replace(/[$,\s]/g, '');
  if (!/^-?\d+(\.\d{1,2})?$/.test(s)) fail(400, `${label} must be a dollar amount like 1250.00`);
  const [whole, frac = ''] = s.replace('-', '').split('.');
  const c = BigInt(whole) * 100n + BigInt((frac + '00').slice(0, 2));
  if (s.startsWith('-')) fail(400, `${label} cannot be negative`);
  if (c > MAX_CENTS) fail(400, `${label} is too large`);
  return c;
}
export function milliOf(v) {
  const s = String(v ?? '1').trim();
  if (!/^\d+(\.\d{1,3})?$/.test(s)) fail(400, 'Quantity must be a positive number with up to 3 decimals');
  const [w, f = ''] = s.split('.');
  const m = BigInt(w) * 1000n + BigInt((f + '000').slice(0, 3));
  if (m <= 0n || m > 100000000n) fail(400, 'Quantity must be more than 0 and at most 100,000');
  return m;
}
export const roundDiv = (n, d) => (n * 2n + d) / (2n * d); // half up, n >= 0
// opts.inclusive (W6.3 GHL-169): the line prices already contain tax. Then total = subtotal - discount (it never moves) and tax is the part of
// the taxable amount that is tax (src/crm/tax-w63.js). A line may carry its own tax_bp (its product's tax category, W6.3 D-A6-003); lines
// that do not use the document rate. Taxable amounts are grouped by rate, the discount is spread over the groups, and each group is rounded once.
export function totals(lines, discount, rateBp, opts = {}) {
  let sub = 0n; const groups = new Map(); let taxable = 0n;
  const docRate = Number(rateBp || 0);
  const out = lines.map((l) => {
    const t = l.sub_total_cents != null ? BigInt(l.sub_total_cents) : roundDiv(BigInt(l.quantity_milli) * BigInt(l.unit_price_cents), 1000n); // roofr-d (325): a costed line's stored subtotal wins over qty x the rounded unit price
    sub += t;
    if (l.taxable) { taxable += t; const r = l.tax_bp != null && l.tax_bp !== '' ? Number(l.tax_bp) : docRate; groups.set(r, (groups.get(r) || 0n) + t); }
    return { ...l, line_total_cents: t };
  });
  const disc = BigInt(discount || 0);
  if (disc > sub) fail(400, 'Discount cannot be larger than the subtotal');
  let tax = 0n;
  for (const [r, g] of groups) {
    const after = sub === 0n ? 0n : g - roundDiv(disc * g, sub);
    tax += opts.inclusive ? inclusiveTax(after, r) : roundDiv(after * BigInt(r || 0), 10000n);
  }
  if (opts.inclusive) return { lines: out, subtotal: sub, discount: disc, tax, total: sub - disc, inclusive: true };
  return { lines: out, subtotal: sub, discount: disc, tax, total: sub - disc + tax };
}
export const money = (c) => `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export function rateOf(v) {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) fail(400, 'Tax rate is a percent like 6 or 6.25');
  const bp = Math.round(Number(s) * 100);
  if (bp > 3000) fail(400, 'Tax rate above 30% is not accepted');
  return bp;
}
const dateOf = (v, label) => {
  if (v == null || v === '') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v)) || new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== String(v)) fail(400, `${label} must be a valid date`);
  return String(v);
};

// ---------- settings ----------
export async function settings(scope, db = null) {
  const get = db ? (sql, args) => db.get(sql, args) : one;
  return (await get('SELECT * FROM crm_payment_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]))
    || { project_id: scope.projectId, business_name: '', business_address: '', business_phone: '', business_email: '', currency: 'USD', tax_rate_bp: 0, tax_inclusive: 0, auto_tax: 0, invoice_prefix: 'INV-', estimate_prefix: 'EST-', credit_prefix: 'CR-', default_terms: '' };
}
export async function saveSettings(scope, input) {
  const s = {
    business_name: str(input.business_name, { max: 160, label: 'Business name' }), business_address: str(input.business_address, { max: 300, label: 'Address' }),
    business_phone: str(input.business_phone, { max: 40, label: 'Phone' }), business_email: str(input.business_email, { max: 254, label: 'Email' }),
    tax_rate_bp: rateOf(input.tax_rate) ?? 0, invoice_prefix: str(input.invoice_prefix || 'INV-', { max: 10, label: 'Invoice prefix' }),
    estimate_prefix: str(input.estimate_prefix || 'EST-', { max: 10, label: 'Estimate prefix' }), default_terms: str(input.default_terms, { max: 2000, label: 'Terms' }),
  };
  if (!/^[A-Za-z0-9-]{0,10}$/.test(s.invoice_prefix) || !/^[A-Za-z0-9-]{0,10}$/.test(s.estimate_prefix)) fail(400, 'Prefixes use letters, digits and dashes');
  // W6.3: "prices include tax" and "Automatic tax" are checkboxes; a save that does not mention them (older callers, the API) leaves them as they are.
  const hasT = input.tax_inclusive !== undefined; const hasA = input.auto_tax !== undefined;
  const yes = (v) => (['1', 'true', 'on', true, 1].includes(v) ? 1 : 0);
  if (hasT || hasA) await q(`INSERT INTO crm_payment_settings (project_id, workspace_id, tax_inclusive, auto_tax) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE tax_inclusive=IF(?, VALUES(tax_inclusive), tax_inclusive), auto_tax=IF(?, VALUES(auto_tax), auto_tax)`,
    [scope.projectId, scope.workspaceId, yes(input.tax_inclusive), yes(input.auto_tax), hasT ? 1 : 0, hasA ? 1 : 0]);
  await q(`INSERT INTO crm_payment_settings (project_id, workspace_id, business_name, business_address, business_phone, business_email, tax_rate_bp, invoice_prefix, estimate_prefix, default_terms)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE business_name=VALUES(business_name), business_address=VALUES(business_address), business_phone=VALUES(business_phone), business_email=VALUES(business_email),
    tax_rate_bp=VALUES(tax_rate_bp), invoice_prefix=VALUES(invoice_prefix), estimate_prefix=VALUES(estimate_prefix), default_terms=VALUES(default_terms), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.projectId, scope.workspaceId, s.business_name, s.business_address, s.business_phone, s.business_email, s.tax_rate_bp, s.invoice_prefix, s.estimate_prefix, s.default_terms]);
  return { saved: true };
}

// ---------- products ----------
export async function listProducts(scope, { archived = false, office } = {}) {
  const locationFilter = office === undefined ? '' : ' AND (location_id IS NULL OR location_id=?)';
  return q(`SELECT * FROM crm_products WHERE workspace_id=? AND project_id=? AND archived_at IS ${archived ? 'NOT ' : ''}NULL${locationFilter} ORDER BY name,id LIMIT 500`, [scope.workspaceId, scope.projectId, ...(office === undefined ? [] : [office])]);
}
export async function saveProduct(scope, input) {
  const name = str(input.name, { max: 160, min: 1, label: 'Product name' });
  const unit = UNITS.includes(input.unit) ? input.unit : 'each';
  const price = centsOf(input.price, 'Price');
  const taxable = ['1', 'true', 'on', true, 1].includes(input.taxable) ? 1 : 0;
  const description = str(input.description, { max: 1000, label: 'Description' });
  const scopeText = str(input.scope_text, { max: 1000, label: 'Scope sentence' }); // 145: what Build scope writes for this product
  const hasCat = input.tax_category_id !== undefined; // W6.3 D-A6-003: absent on an edit = keep; blank = none
  // W6.2 D-A6-036: what the product costs you. Absent on an edit = keep what is stored; blank = clear it; otherwise dollars, not negative.
  const hasCost = input.cost !== undefined;
  const cost = hasCost && input.cost !== '' && input.cost !== null ? centsOf(input.cost, 'Cost') : null;
  return tx(async (db) => {
    if (input.product_id) {
      const p = await db.get('SELECT id,location_id FROM crm_products WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.product_id, 'Product'), scope.workspaceId, scope.projectId]);
      if (!p) fail(404, 'Product not found');
      const catId = hasCat ? await (await import('./tax-db-w63.js')).categoryIdFor(db, scope, input.tax_category_id) : null; // W6.3: a category of this project, or none
      // A product edit never changes a sent document: lines copy price and description when added.
      await db.run('UPDATE crm_products SET name=?, unit=?, price_cents=?, taxable=?, description=?, scope_text=?, archived_at=?, cost_cents=IF(?, ?, cost_cents), tax_category_id=IF(?, ?, tax_category_id) WHERE id=? AND workspace_id=? AND project_id=?', [name, unit, price.toString(), taxable, description, scopeText, ['1', 'true', 'on'].includes(input.archived) ? new Date() : null, hasCost ? 1 : 0, cost == null ? null : cost.toString(), hasCat ? 1 : 0, catId, p.id, scope.workspaceId, scope.projectId]);
      await setProductOffice(db, scope, p.id, input.location_id, p.location_id);
      return { id: p.id };
    }
    const newCat = hasCat ? await (await import('./tax-db-w63.js')).categoryIdFor(db, scope, input.tax_category_id) : null;
    const r = await db.run('INSERT INTO crm_products (workspace_id, project_id, name, unit, price_cents, taxable, description, scope_text, cost_cents, tax_category_id) VALUES (?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, unit, price.toString(), taxable, description, scopeText, cost == null ? null : cost.toString(), newCat]);
    await activity(db, scope, 'product.created', r.insertId, name);
    await setProductOffice(db, scope, r.insertId, input.location_id);
    return { id: r.insertId };
  });
}

// ---------- documents ----------
export async function ownedDoc(db, scope, id, lock = false) {
  const d = await db.get(`SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?${lock ? ' FOR UPDATE' : ''}`, [idOf(id, 'Document'), scope.workspaceId, scope.projectId]);
  if (!d) fail(404, 'Document not found');
  return d;
}
// Draft Field lines point back to the selected time or cost record. Removing that draft line, voiding the invoice or
// deleting the draft releases the source so it can be corrected or billed again. Issued invoices keep the link.
export async function releaseFieldBillables(db, scope, documentId, lineId = null) { // exported for invoice-lines.js bulk delete (roofr-d)
  const where = lineId == null ? 'document_id=? AND workspace_id=? AND project_id=? AND field_source_type IS NOT NULL'
    : 'id=? AND document_id=? AND workspace_id=? AND project_id=? AND field_source_type IS NOT NULL';
  const args = lineId == null ? [documentId, scope.workspaceId, scope.projectId] : [lineId, documentId, scope.workspaceId, scope.projectId];
  const lines = await db.all(`SELECT id, field_source_type, field_source_id FROM crm_document_lines WHERE ${where} FOR UPDATE`, args);
  for (const line of lines) {
    const table = line.field_source_type === 'time' ? 'field_time_entries' : line.field_source_type === 'cost' ? 'field_costs' : null;
    if (table) await db.run(`UPDATE ${table} SET billed_document_id=NULL WHERE id=? AND workspace_id=? AND project_id=? AND billed_document_id=?`,
      [line.field_source_id, scope.workspaceId, scope.projectId, documentId]);
  }
  if (lines.length) await db.run(`UPDATE crm_document_lines SET field_source_type=NULL, field_source_id=NULL WHERE ${where}`, args);
}
export const editable = (d) => (d.kind === 'estimate' ? d.status === 'draft' : d.status === 'draft');
export async function createDocument(scope, input, connection = null) {
  const kind = ['estimate', 'invoice', 'credit'].includes(input.kind) ? input.kind : fail(400, 'Choose estimate, invoice or credit');
  const insert = async (db) => {
    // A managed estimate pins the owner's saved template through the entire transaction.
    if (kind === 'estimate' && input.template_revision != null) {
      const pinned = await db.get(`SELECT id, t.lines FROM crm_estimate_templates t WHERE workspace_id=? AND project_id=?
        AND id=? AND revision=? AND archived_at IS NULL AND kind IN ('estimate','both') FOR UPDATE`,
        [scope.workspaceId,scope.projectId,input.template_id,input.template_revision]);
      const lines = typeof pinned?.lines === 'string' ? JSON.parse(pinned.lines) : pinned?.lines;
      if (!Array.isArray(lines) || !lines.length || input.from_document_id) fail(409,'Estimate template changed or has no lines');
    }
    const cfg = await settings(scope, db);
    const c = await db.get('SELECT id, city, state, postal, country FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL', [idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]); // r12-crm
    if (!c) fail(404, 'Contact not found');
    // W6.3 GHL-09: with Automatic tax on, a draft takes the rate of the customer's address from the project's own rate table (a typed rate wins).
    // tax_options: only a caller that asks for it (the Payments form, the API, a contract's invoice) gets the project's tax options; system callers that pin their own totals (orders, links, subscriptions) never do.
    const useOpts = ['1', 'true', 'on', true, 1].includes(input.tax_options);
    const auto = useOpts && Number(cfg.auto_tax) === 1 && (input.tax_rate == null || input.tax_rate === '') ? await (await import('./tax-db-w63.js')).autoRateFor(db, scope, c) : null;
    let opp = null;
    if (input.opportunity_id) {
      opp = await db.get('SELECT id FROM crm_opportunities WHERE id=? AND workspace_id=? AND project_id=? AND contact_id=?', [idOf(input.opportunity_id, 'Opportunity'), scope.workspaceId, scope.projectId, c.id]);
      if (!opp) fail(404, 'Opportunity not found for this contact');
    } else {
      opp = await (await import('./pay-invoice-w61.js')).autoDeal(db, scope, c.id); // W6.1 GHL-145: the contact's one open deal, when the project turned automatic linking on
    }
    // 104: a document may belong to a field job (Documents tab on /field/job). The job must be this customer's.
    let job = null;
    if (input.field_job_id) {
      job = await db.get(`SELECT id, contact_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL${await notTrashed('')}`, [idOf(input.field_job_id, 'Job'), scope.workspaceId, scope.projectId]);
      if (!job) fail(404, 'Job not found');
      await requireJobAccess(scope, job.id, 'Job not found', db); // r11
      if (Number(job.contact_id) !== Number(c.id)) fail(409, 'That job belongs to another customer');
    }
    const number = input.no_job_number ? null : await jobNumberFor(db, scope, kind, job?.id); // 145: the job ID is the number (recurring plan invoices opt out and take the counter on issue)
    const r = await db.run(`INSERT INTO crm_documents (workspace_id, project_id, kind, number, contact_id, opportunity_id, field_job_id, title, currency, tax_rate_bp, terms, public_token, created_by, issue_date, due_date, tax_inclusive, tax_location_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [scope.workspaceId, scope.projectId, kind, number, c.id, opp?.id ?? null, job?.id ?? null, str(input.title, { max: 160, label: 'Title' }), cfg.currency, rateOf(input.tax_rate) ?? auto?.rate_bp ?? cfg.tax_rate_bp,
      cfg.default_terms, null, scope.userId ?? null, dateOf(input.issue_date, 'Date'), dateOf(input.due_date, 'Due date'), useOpts && Number(cfg.tax_inclusive) === 1 ? 1 : 0, auto?.id ?? null]);
    await activity(db, scope, `${kind}.created`, r.insertId, `Draft ${kind}`);
    if (kind === 'invoice') await (await import('./invoice-defaults.js')).applyDefaults(db, scope, r.insertId); // roofr-k (333): the saved default memo and footer
    // 145: "Start from" a template or a previous document copies its texts, scope, spec refs and lines onto the draft.
    const applied = await (await import('./estimate-templates.js')).applyOnCreate(db, scope, r.insertId, input);
    return { id: r.insertId, ...(applied ? { applied: applied.lines } : {}) };
  };
  return connection ? insert(connection) : tx(insert);
}
// Lane A D-A1-148: an optional estimate line the customer left out. It keeps its own amount but is not counted in any total.
export const excludedLine = (l) => Number(l.is_optional) === 1 && Number(l.optional_selected) !== 1;
export async function recompute(db, doc) {
  const all = await db.all('SELECT * FROM crm_document_lines WHERE document_id=? AND workspace_id=? ORDER BY position, id', [doc.id, doc.workspace_id]);
  const lines = all.filter((l) => !excludedLine(l)); // lane A D-A1-148: every line counts unless one is optional and left out
  for (const l of all) if (excludedLine(l)) await db.run('UPDATE crm_document_lines SET line_total_cents=? WHERE id=? AND workspace_id=? AND document_id=?', [roundDiv(BigInt(l.quantity_milli) * BigInt(l.unit_price_cents), 1000n).toString(), l.id, doc.workspace_id, doc.id]);
  // GHL lane 6 (272): discount_cents is the TOTAL discount (what Books, the PDF and the public page read). When a coupon
  // is applied, coupon_discount_cents is its share: the manual part is the rest, and the coupon part is worked out again
  // from the lines every time they change. Coupon and manual discounts come off the subtotal, then tax is figured on the rest.
  let discount = BigInt(doc.discount_cents || 0); let couponPart = 0n;
  const discLines = lines.filter((l) => !Number(l.is_tip)); // W6.1 GHL-135: a tip line is never discounted (no percent discount, no coupon)
  if (doc.discount_kind === 'percent') discount = percentDiscount(baseSubtotal(totals, doc, discLines), doc.discount_rate_bp) + BigInt(doc.coupon_discount_cents || 0); // roofr-d (325): a percent discount is figured again from the lines every time
  if (doc.coupon_id && doc.coupon_kind) {
    const base = totals(discLines, 0n, 0);
    let manual = discount - BigInt(doc.coupon_discount_cents || 0);
    if (manual < 0n) manual = 0n;
    let products = null; let prices = null;
    try { products = doc.coupon_products ? JSON.parse(doc.coupon_products) : null; } catch { products = null; }
    try { prices = doc.coupon_prices ? JSON.parse(doc.coupon_prices) : null; } catch { prices = null; } // W6.2 GHL-160
    couponPart = couponDiscount({ kind: doc.coupon_kind, percent_bp: doc.coupon_kind === 'percent' ? doc.coupon_value : 0, amount_cents: doc.coupon_kind === 'fixed' ? doc.coupon_value : 0, product_ids: products, price_ids: prices }, base.lines, base.subtotal - manual);
    discount = manual + couponPart;
  }
  const t = documentTotals(totals, doc, lines, discount); // roofr-d (325): totals() unless an adjusted subtotal is set
  const fee = await invoiceFeeForTotals(db, doc, t);
  if (fee) t.total += BigInt(fee.amount_cents);
  for (const l of t.lines) await db.run('UPDATE crm_document_lines SET line_total_cents=? WHERE id=? AND workspace_id=? AND document_id=?', [l.line_total_cents.toString(), l.id, doc.workspace_id, doc.id]);
  await db.run('UPDATE crm_documents SET subtotal_cents=?, discount_cents=?, coupon_discount_cents=?, tax_cents=?, total_cents=?, roofr_fee_cents=?, roofr_fee_label=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [t.subtotal.toString(), discount.toString(), couponPart.toString(), t.tax.toString(), t.total.toString(), fee?.amount_cents ?? 0, fee?.description ?? null, doc.id, doc.workspace_id]);
  return t;
}
function checkRevision(doc, input) {
  if (input.revision != null && input.revision !== '' && Number(input.revision) !== doc.revision) fail(409, 'This document changed. Refresh before saving.');
}
export async function addLine(scope, input) {
  return tx(async (db) => {
    const d = await ownedDoc(db, scope, input.document_id, true);
    checkRevision(d, input);
    if (!editable(d)) fail(409, 'Only drafts can be edited');
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_document_lines WHERE document_id=?', [d.id])).n);
    if (n >= MAX_DOCUMENT_LINES) fail(400, `Use up to ${MAX_DOCUMENT_LINES} lines`);
    let p = null;
    if (input.product_id) {
      p = await db.get('SELECT * FROM crm_products WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.product_id, 'Product'), scope.workspaceId, scope.projectId]);
      if (!p) fail(404, 'Product not found');
    }
    // GHL lane 6 (272): a catalog price (one-time or recurring) fills the line. It copies the amount now, so a later price edit never changes this document.
    let cat = null; let priceId = null;
    if (input.price_id) {
      cat = await db.get('SELECT * FROM crm_prices WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.price_id, 'Price'), scope.workspaceId, scope.projectId]);
      if (!cat) fail(404, 'Price not found');
      if (p && String(p.id) !== String(cat.product_id)) fail(400, 'That price belongs to another product');
      if (!p) p = await db.get('SELECT * FROM crm_products WHERE id=? AND workspace_id=? AND project_id=?', [cat.product_id, scope.workspaceId, scope.projectId]);
      if (!p || p.archived_at) fail(404, 'Product not found');
      priceId = cat.id;
    }
    const catText = cat ? (await import('./catalog.js')).priceLabel(p, cat) : '';
    const fieldId = input.field_catalog_id ? idOf(input.field_catalog_id, 'Catalog item') : null;
    if (fieldId) {
      if (p || cat) fail(400, 'Choose one catalog item per line.');
      const item = await db.get('SELECT location_id FROM field_catalog WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [fieldId, scope.workspaceId, scope.projectId]);
      if (!item) fail(404, 'Field catalog item not found.');
      requireProductOffice(item, await documentOffice(scope, d, db));
    }
    if (p?.location_id != null) requireProductOffice(p, await documentOffice(scope, d, db));
    const description = str(input.description || catText || p?.name || '', { max: 500, min: 1, label: 'Description' });
    const price = input.unit_price !== undefined && input.unit_price !== '' ? centsOf(input.unit_price, 'Unit price') : BigInt(cat ? cat.amount_cents : (p?.price_cents ?? 0));
    const unit = UNITS.includes(input.unit) ? input.unit : (cat && cat.kind === 'recurring' && cat.interval_unit === 'month' && Number(cat.interval_count) === 1 ? 'month' : p?.unit || 'each');
    let taxable = input.taxable !== undefined ? (['1', 'true', 'on', true, 1].includes(input.taxable) ? 1 : 0) : (p ? p.taxable : 1);
    // W6.3 D-A6-003: the product's tax category sets the line's rule (exempt, or its own rate). It applies when the caller leaves the taxable choice to the
    // product (the API, a contract's invoice) or says so (use_tax_category, which the Payments form sends). A system caller that fixes the line's own
    // taxable flag (store orders, whose totals are priced beforehand with one rate) is never changed by it.
    let lineTaxBp = null; let lineCatId = null;
    if (p?.tax_category_id && (input.taxable === undefined || ['1', 'true', 'on', true, 1].includes(input.use_tax_category))) {
      const tcat = await db.get('SELECT * FROM crm_tax_categories WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [p.tax_category_id, scope.workspaceId, scope.projectId]);
      if (tcat) { const eff = categoryEffect(tcat, taxable); lineCatId = Number(tcat.id); lineTaxBp = eff.tax_bp; taxable = eff.taxable; }
    }
    // Field quick wins (A): "Save to my products" on a typed line. A product of the same name is reused (never a
    // duplicate, never repriced); a new one takes this line's description, unit, price and tax flag. No price, no product.
    if (!p && ['1', 'true', 'on', true, 1].includes(input.save_product)) {
      if (input.unit_price === undefined || input.unit_price === '') fail(400, 'Type a price to save this line as a product');
      const name = description.slice(0, 160);
      p = await db.get('SELECT * FROM crm_products WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND name=? AND (location_id IS NULL OR location_id=?) ORDER BY (location_id IS NOT NULL) DESC,id LIMIT 1', [scope.workspaceId, scope.projectId, name, await documentOffice(scope, d, db)]);
      if (!p) {
        const ins = await db.run('INSERT INTO crm_products (workspace_id, project_id, name, unit, price_cents, taxable, description, scope_text) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, unit, price.toString(), taxable, '', '']);
        await activity(db, scope, 'product.created', ins.insertId, name);
        p = { id: ins.insertId };
      }
    }
    await db.run('INSERT INTO crm_document_lines (workspace_id, project_id, document_id, position, product_id, price_id, catalog_item_id, catalog_source, description, unit, quantity_milli, unit_price_cents, taxable, line_total_cents, tax_bp, tax_category_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)',
      [scope.workspaceId, scope.projectId, d.id, n, p?.id ?? null, priceId, fieldId, fieldId ? 'field' : null, description, unit, milliOf(input.quantity).toString(), price.toString(), taxable, taxable ? lineTaxBp : null, lineCatId]);
    const t = await recompute(db, d);
    return { id: d.id, total_cents: Number(t.total), product_id: p?.id != null ? Number(p.id) : null };
  });
}
export async function removeLine(scope, input) {
  return tx(async (db) => {
    const d = await ownedDoc(db, scope, input.document_id, true);
    if (!editable(d)) fail(409, 'Only drafts can be edited');
    const lineId = idOf(input.line_id, 'Line');
    await releaseFieldBillables(db, scope, d.id, lineId);
    const r = await db.run('DELETE FROM crm_document_lines WHERE id=? AND document_id=? AND workspace_id=? AND project_id=?', [lineId, d.id, scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'Line not found');
    await recompute(db, d);
    return { id: d.id };
  });
}
// P14b: an issued or part-paid invoice keeps its due date editable, so one issued without a date (checkout, plan or
// older invoices) can be fixed and then paid. A date is required; nothing here invents one.
export async function setDueDate(scope, input) {
  const due = dateOf(input.due_date, 'Due date') ?? fail(400, 'Type an invoice due date');
  return tx(async (db) => {
    const d = await ownedDoc(db, scope, input.document_id, true);
    if (d.kind !== 'invoice') fail(400, 'Only an invoice has a due date');
    if (!['draft', 'issued', 'partial'].includes(d.status)) fail(409, `This invoice is ${d.status}; its due date stays as it was`);
    await db.run('UPDATE crm_documents SET due_date=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [due, d.id, scope.workspaceId]);
    await activity(db, scope, 'invoice.due_date', d.id, `${d.number || ('#' + d.id)} due ${due}`);
    return { id: Number(d.id), due_date: due };
  });
}
export async function updateDocument(scope, input) {
  return tx(async (db) => {
    const d = await ownedDoc(db, scope, input.document_id, true);
    checkRevision(d, input);
    if (!editable(d)) fail(409, 'Only drafts can be edited');
    const rate = rateOf(input.tax_rate);
    const method = input.roofr_fee_method ?? d.roofr_fee_method ?? 'card';
    if (!['card', 'ach', 'check', 'cash', 'other'].includes(method)) fail(400, 'Choose a supported payment method.');
    await db.run('UPDATE crm_documents SET title=?, discount_cents=?, coupon_discount_cents=0, tax_rate_bp=?, notes=?, terms=?, issue_date=?, due_date=?, roofr_fee_method=? WHERE id=? AND workspace_id=?', [ // 272: the typed discount is the manual part; recompute adds the coupon's share
      str(input.title, { max: 160, label: 'Title' }), centsOf(input.discount, 'Discount').toString(), rate ?? d.tax_rate_bp, str(input.notes, { max: 2000, label: 'Notes' }),
      str(input.terms, { max: 2000, label: 'Terms' }), dateOf(input.issue_date, 'Date'), dateOf(input.due_date, 'Due date'), method, d.id, scope.workspaceId]);
    await (await import('./estimate-templates.js')).updateSections(db, scope, d, input); // 145: scope, exclusions, payment schedule, spec refs
    const fresh = await db.get('SELECT * FROM crm_documents WHERE id=?', [d.id]);
    await recompute(db, fresh);
    return { id: d.id };
  });
}
// 145 (Marcos 10/07): a document that belongs to a job is numbered by the job ID, as on our Drive bids ("Estimate No.
// 26-90-Rosemary"); a second estimate or invoice for the same job gets -2, -3. Set at creation so a draft already prints
// it; finalize keeps it. Documents with no job keep the INV-/EST- counter.
export async function jobNumberFor(db, scope, kind, jobId, exceptId = 0) {
  if (!jobId) return null;
  const j = await db.get('SELECT job_code FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [jobId, scope.workspaceId, scope.projectId]);
  const code = String(j?.job_code || '').trim().replace(/\s+/g, '').slice(0, 20); // number is VARCHAR(24): room for "-99"
  if (!code) return null;
  for (let n = 1; n < 100; n++) {
    const candidate = n === 1 ? code : `${code}-${n}`;
    const taken = await db.get('SELECT id FROM crm_documents WHERE project_id=? AND kind=? AND number=? AND id<>?', [scope.projectId, kind, candidate, exceptId]);
    if (!taken) return candidate;
  }
  return null;
}
async function nextNumber(db, scope, kind, prefix) {
  await db.run('INSERT IGNORE INTO crm_doc_counters (project_id, kind, next_number) VALUES (?,?,1)', [scope.projectId, kind]);
  // F1/B4: the counter alone does not guarantee a unique number — imported or hand-numbered
  // documents can already carry the counter's next number, and two different documents then
  // share one invoice number on every surface. Skip any number already in use in this project.
  for (let guard = 0; guard < 10000; guard++) {
    const row = await db.get('SELECT next_number FROM crm_doc_counters WHERE project_id=? AND kind=? FOR UPDATE', [scope.projectId, kind]);
    const candidate = `${prefix}${String(row.next_number).padStart(4, '0')}`;
    const taken = await db.get('SELECT id FROM crm_documents WHERE project_id=? AND kind=? AND number=?', [scope.projectId, kind, candidate]);
    await db.run('UPDATE crm_doc_counters SET next_number=next_number+1 WHERE project_id=? AND kind=?', [scope.projectId, kind]);
    if (!taken) return candidate;
  }
  fail(409, 'Could not assign a unique document number');
}
async function freeze(db, scope, d) {
  const cfg = await db.get('SELECT * FROM crm_payment_settings WHERE project_id=?', [scope.projectId]);
  const c = await db.get('SELECT name, email, phone, company FROM crm_contacts WHERE id=?', [d.contact_id]);
  const tax = await (await import('./pay-invoice-w61.js')).taxIdsFor(db, scope, d.contact_id); // W6.1 D-A6-028: the business and client tax IDs go onto the frozen paper
  const { freezeLocationBrand } = await import('../field/settings.js');
  const brand = await freezeLocationBrand(db, scope, d.field_job_id, d.contact_id);
  return JSON.stringify({ business: { name: cfg?.business_name || '', address: cfg?.business_address || '', phone: cfg?.business_phone || '', email: cfg?.business_email || '', ...(tax.business ? { tax_id: tax.business } : {}) }, customer: { ...c, ...(tax.client ? { tax_id: tax.client } : {}) }, ...brand });
}
// Estimate: draft -> sent (number + snapshot). Invoice: draft -> issued (number + snapshot). Nothing is emailed.
export async function finalize(scope, input) {
  const cfg = await settings(scope);
  return txRetry(async (db) => { // nextNumber bumps the shared crm_doc_counters row: MariaDB 1020 restarts (crm/store.js)
    const d = await ownedDoc(db, scope, input.document_id, true);
    if (d.status !== 'draft') fail(409, 'Already sent or issued');
    await checkDocumentOffices(db, scope, d);
    if (input.require_due && d.kind === 'invoice' && !d.due_date) fail(400, 'Add an invoice due date before you issue it. Type the Due date on the invoice, press Save, then Issue invoice.'); // P14b: staff Issue only; checkout, recurring and plan invoices keep issuing on their own terms
    const lines = Number((await db.get('SELECT COUNT(*) AS n FROM crm_document_lines WHERE document_id=?', [d.id])).n);
    if (!lines) fail(400, 'Add at least one line first');
    if (d.coupon_id) await (await import('./catalog.js')).assertCouponInDate(db, scope, d); // 272: an applied coupon that has since expired must come off first
    const planInvoice = d.kind === 'invoice' && d.field_job_id ? await db.get('SELECT 1 AS x FROM field_plan_invoices WHERE document_id=? LIMIT 1', [d.id]) : null; // recurring plan invoices keep the counter
    const number = d.number || (planInvoice ? null : await jobNumberFor(db, scope, d.kind, d.field_job_id)) || await nextNumber(db, scope, d.kind, d.kind === 'invoice' ? cfg.invoice_prefix : d.kind === 'credit' ? (cfg.credit_prefix || 'CR-') : cfg.estimate_prefix); // 145: job ID first
    const status = d.kind === 'estimate' ? 'sent' : 'issued';
    await (await import('./pay-invoice-w61.js')).expandOnFinalize(db, scope, d); // W6.1 GHL-149: {{contact.first_name}} and the other merge fields in line text are filled and frozen
    await db.run('UPDATE crm_documents SET number=?, status=?, snapshot=?, issue_date=COALESCE(issue_date, CURDATE()), revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [number, status, await freeze(db, scope, d), d.id]);
    if (d.kind === 'invoice') await books.invoiceIssued(db, scope, d.id); // Books: Dr A/R, Cr income + tax (credit memos post when applied)
    await activity(db, scope, `${d.kind}.${status}`, d.id, `${number} ${money(d.total_cents)}`);
    if (d.kind !== 'credit') await emitEvent(db, scope, d.kind === 'invoice' ? 'invoice' : 'estimates', d.contact_id, { document_id: d.id, status });
    return { id: d.id, number, status };
  });
}
// The customer (public link) or staff accepts or declines a sent estimate.
export async function respondEstimate(scope, input) {
  const answer = ['accepted', 'declined'].includes(input.answer) ? input.answer : fail(400, 'Answer is accepted or declined');
  return tx(async (db) => {
    const d = await ownedDoc(db, scope, input.document_id, true);
    if (d.kind !== 'estimate') fail(400, 'Not an estimate');
    if (d.status === answer) return { id: d.id, status: answer };
    if (d.status !== 'sent') fail(409, d.status === 'draft' ? 'Send the estimate first' : `This estimate is already ${d.status}`);
    await db.run('UPDATE crm_documents SET status=?, responded_at=NOW(), updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [answer, d.id]);
    await activity(db, scope, `estimate.${answer}`, d.id, d.number);
    await emitEvent(db, scope, 'estimates', d.contact_id, { document_id: d.id, status: answer });
    return { id: d.id, status: answer };
  });
}
// Preserve the pricing basis, not just the current totals. Multiplying a
// rounded unit price back out can change a costed line by many cents.
async function copyConversionPricing(db, scope, source, targetId) {
  // An invoice's redeemed coupon is never used again on an estimate. Keep
  // that combined discount as the same fixed amount rather than reapplying it.
  const fixed = source.kind === 'invoice' && source.coupon_id;
  await db.run(`UPDATE crm_documents SET profit_type=?, adjusted_subtotal_cents=?, discount_kind=?,
    discount_name=?, discount_rate_bp=?, tax_rate_id=? WHERE id=? AND workspace_id=? AND project_id=?`,
    [source.profit_type, source.adjusted_subtotal_cents, fixed ? 'value' : source.discount_kind,
      fixed ? '' : source.discount_name, fixed ? 0 : source.discount_rate_bp, source.tax_rate_id,
      targetId, scope.workspaceId, scope.projectId]);
  // A declined option stays on the estimate. Never carry billing references,
  // payment records or customer access tokens to the new draft.
  await db.run(`INSERT INTO crm_document_lines (workspace_id, project_id, document_id, position, product_id, price_id,
      catalog_item_id, catalog_source, income_account_id, description, detail, unit, quantity_milli, unit_price_cents,
      cost_cents, profit_bp, sub_total_cents, visible, taxable, line_total_cents, tax_bp, tax_category_id, is_fee)
    SELECT workspace_id, project_id, ?, position, product_id, price_id,
      catalog_item_id, catalog_source, income_account_id, description, detail, unit, quantity_milli, unit_price_cents,
      cost_cents, profit_bp, sub_total_cents, visible, taxable, line_total_cents, tax_bp, tax_category_id, is_fee
    FROM crm_document_lines WHERE document_id=? AND workspace_id=? AND project_id=?
      AND NOT (is_optional=1 AND optional_selected=0) ORDER BY position, id`,
    [targetId, source.id, scope.workspaceId, scope.projectId]);
}
// Copies the estimate's lines into a new draft invoice (once). The estimate is marked invoiced.
export async function convertEstimate(scope, input) {
  return tx(async (db) => {
    const e = await ownedDoc(db, scope, input.document_id, true);
    if (e.kind !== 'estimate') fail(400, 'Not an estimate');
    const existing = await db.get("SELECT id FROM crm_documents WHERE source_document_id=? AND kind='invoice' AND workspace_id=? AND project_id=?", [e.id, scope.workspaceId, scope.projectId]);
    if (existing) return { id: existing.id, existed: true };
    if (!['sent', 'accepted'].includes(e.status)) fail(409, 'Send (or have the customer accept) the estimate before invoicing it');
    const invNumber = await jobNumberFor(db, scope, 'invoice', e.field_job_id); // 145
    const r = await db.run(`INSERT INTO crm_documents (workspace_id, project_id, kind, number, contact_id, opportunity_id, field_job_id, source_document_id, title, currency, discount_cents, tax_rate_bp, notes, terms, scope, exclusions, payment_schedule, spec_refs, template_id, public_token, created_by, tax_inclusive, tax_location_id)
      VALUES (?,?,'invoice',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [scope.workspaceId, scope.projectId, invNumber, e.contact_id, e.opportunity_id, e.field_job_id ?? null, e.id, e.title, e.currency, e.discount_cents, e.tax_rate_bp, e.notes, e.terms, e.scope ?? null, e.exclusions ?? null, e.payment_schedule ?? null, e.spec_refs ?? null, e.template_id ?? null, null, scope.userId ?? null, e.tax_inclusive ? 1 : 0, e.tax_location_id ?? null]);
    await copyConversionPricing(db, scope, e, r.insertId);
    if (e.coupon_id) await (await import('./catalog.js')).carryCoupon(db, scope, e, r.insertId); // 272: the coupon moves to the invoice, one use not two
    await recompute(db, await db.get('SELECT * FROM crm_documents WHERE id=?', [r.insertId]));
    await db.run("UPDATE crm_documents SET status='invoiced', updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [e.id]);
    await activity(db, scope, 'estimate.invoiced', e.id, `${e.number} -> draft invoice #${r.insertId}`);
    return { id: r.insertId, existed: false };
  });
}
// Copies an invoice (any status but void) into a NEW draft estimate (once). The invoice itself is never changed.
export async function convertInvoice(scope, input) {
  return tx(async (db) => {
    const inv = await ownedDoc(db, scope, input.document_id, true);
    if (inv.kind !== 'invoice') fail(400, 'Not an invoice');
    if (inv.status === 'void') fail(409, 'A void invoice cannot be copied to an estimate');
    const existing = await db.get("SELECT id FROM crm_documents WHERE source_document_id=? AND kind='estimate' AND status<>'void' AND workspace_id=? AND project_id=?", [inv.id, scope.workspaceId, scope.projectId]);
    if (existing) return { id: existing.id, existed: true };
    const number = await jobNumberFor(db, scope, 'estimate', inv.field_job_id);
    const r = await db.run(`INSERT INTO crm_documents (workspace_id, project_id, kind, number, contact_id, opportunity_id, field_job_id, source_document_id, title, currency, discount_cents, tax_rate_bp, tax_rate_id, notes, terms, scope, exclusions, payment_schedule, spec_refs, template_id, public_token, created_by, tax_inclusive, tax_location_id)
      VALUES (?,?,'estimate',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [scope.workspaceId, scope.projectId, number, inv.contact_id, inv.opportunity_id ?? null, inv.field_job_id ?? null, inv.id, inv.title, inv.currency, inv.discount_cents, inv.tax_rate_bp, inv.tax_rate_id ?? null, inv.notes, inv.terms, inv.scope ?? null, inv.exclusions ?? null, inv.payment_schedule ?? null, inv.spec_refs ?? null, inv.template_id ?? null, null, scope.userId ?? null, inv.tax_inclusive ? 1 : 0, inv.tax_location_id ?? null]);
    await copyConversionPricing(db, scope, inv, r.insertId);
    await recompute(db, await db.get('SELECT * FROM crm_documents WHERE id=?', [r.insertId]));
    await activity(db, scope, 'invoice.copied_to_estimate', inv.id, `${inv.number || `draft #${inv.id}`} -> draft estimate #${r.insertId}`);
    return { id: r.insertId, existed: false };
  });
}
// ---------- invoice from a signed proposal (r11-crm, BQ-04) ----------
// One click turns a SIGNED proposal into a DRAFT invoice: the chosen option's lines (each line's own price, so the
// invoice total equals the signed total to the cent), the proposal's discount and sales-tax rate, the job and the
// customer, and source_document_id pointing back at the proposal. Once per proposal (a second click opens the same
// invoice). The draft is never public until it is issued, like any invoice. Signed change orders are not folded in:
// add them as lines on the draft. Money gates are the Payments page's own (money.view to see, money.edit to write).
// A line whose quantity times unit price does not round to its frozen amount is copied as qty 1 at its amount.
export function proposalInvoiceLines(option) {
  const rate = Number(option.tax_rate_bp) || 0;
  return (option.lines || []).filter((l) => l.line_total_cents != null).map((l, i) => { // hidden lines still carry price
    const amount = BigInt(Math.round(Number(l.line_total_cents)));
    const q = Number(l.qty);
    const qm = Number.isFinite(q) && q > 0 && Math.abs(q * 1000 - Math.round(q * 1000)) < 1e-6 ? BigInt(Math.round(q * 1000)) : null;
    const unit = l.unit_price_cents == null ? null : BigInt(Math.round(Number(l.unit_price_cents)));
    const exact = qm && unit != null && qm <= 100000000n && roundDiv(qm * unit, 1000n) === amount;
    const unitName = UNITS.includes(l.unit) ? l.unit : 'each';
    return {
      position: i, ...(l.catalog_id ? { catalog_id: Number(l.catalog_id) } : {}),
      description: String(exact ? l.name : `${l.name} (${Number.isFinite(q) ? q : ''} ${l.unit || ''})`.replace(/\s+\)/, ')')).slice(0, 500) || 'Item',
      unit: exact ? unitName : 'job', quantity_milli: exact ? qm : 1000n, unit_price_cents: exact ? unit : amount, taxable: rate > 0 ? 1 : 0,
    };
  });
}
export async function invoiceFromProposal(scope, input) {
  const p = await readProposal(scope, idOf(input.proposal_id, 'Proposal')); // 404 for a job an assigned-only login may not see
  if (p.status !== 'signed') fail(409, p.status === 'draft' ? 'Send the proposal and get it signed first' : `This proposal is ${p.status}, not signed`);
  const option = (p.options || []).find((o) => o.key === p.chosen_option);
  if (!option || option.total_cents == null) fail(409, 'The signed proposal has no priced option to invoice');
  const lines = proposalInvoiceLines(option);
  if (!lines.length) fail(409, 'The signed option has no lines to copy');
  const t = totals(lines, BigInt(Math.round(Number(option.discount_cents) || 0)), Number(option.tax_rate_bp) || 0);
  if (Number(t.total) !== Number(option.total_cents)) fail(409, `The copied lines total ${money(t.total)}, not the signed ${money(option.total_cents)}; build this invoice by hand`);
  return tx(async (db) => {
    const doc = await db.get("SELECT id, contact_id FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=? AND kind='proposal' FOR UPDATE", [p.document_id, scope.workspaceId, scope.projectId]);
    if (!doc) fail(404, 'Proposal not found');
    const existing = await db.get("SELECT id FROM crm_documents WHERE source_document_id=? AND kind='invoice' AND workspace_id=? AND status<>'void'", [doc.id, scope.workspaceId]);
    if (existing) return { id: existing.id, existed: true, proposal_id: p.id };
    await checkFieldLines(db, scope, p.job.id, option.lines || []);
    const job = await db.get('SELECT id, contact_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [p.job.id, scope.workspaceId, scope.projectId]);
    const contactId = doc.contact_id || job?.contact_id;
    if (!contactId) fail(409, 'The proposal has no customer contact to bill');
    const cfg = await db.get('SELECT * FROM crm_payment_settings WHERE project_id=?', [scope.projectId]);
    const title = `Proposal ${p.number || `#${p.id}`}: ${option.label || option.key}`.slice(0, 160);
    const r = await db.run(`INSERT INTO crm_documents (workspace_id, project_id, kind, contact_id, field_job_id, source_document_id, title, currency, discount_cents, tax_rate_bp, terms, public_token, created_by)
      VALUES (?,?,'invoice',?,?,?,?,?,?,?,?,?,?)`, [scope.workspaceId, scope.projectId, contactId, job?.id ?? null, doc.id, title, cfg?.currency || 'USD', t.discount.toString(), Number(option.tax_rate_bp) || 0,
      String(p.terms || cfg?.default_terms || '').slice(0, 2000), null, scope.userId ?? null]);
    for (const l of lines) {
      await db.run('INSERT INTO crm_document_lines (workspace_id, project_id, document_id, position, product_id, catalog_item_id, catalog_source, description, unit, quantity_milli, unit_price_cents, taxable, line_total_cents) VALUES (?,?,?,?,NULL,?,?,?,?,?,?,?,0)',
        [scope.workspaceId, scope.projectId, r.insertId, l.position, l.catalog_id ?? null, l.catalog_id ? 'field' : null, l.description, l.unit, l.quantity_milli.toString(), l.unit_price_cents.toString(), l.taxable]);
    }
    const made = await recompute(db, await db.get('SELECT * FROM crm_documents WHERE id=?', [r.insertId]));
    await activity(db, scope, 'invoice.from_proposal', r.insertId, `Proposal ${p.number || p.id} -> draft invoice #${r.insertId} ${money(made.total)}`);
    return { id: r.insertId, existed: false, proposal_id: p.id, total_cents: Number(made.total) };
  });
}
// Signed proposals in this project, each with the invoice made from it (if any). Empty for a role that cannot read them.
export async function signedProposals(scope) {
  let rows;
  try { rows = await listProposals(scope, { status: 'signed' }); } catch (e) { if (e.crm) return []; throw e; }
  if (!rows.length) return [];
  const docIds = rows.map((r) => r.document_id);
  const inv = await q(`SELECT id, number, status, source_document_id FROM crm_documents WHERE workspace_id=? AND kind='invoice' AND status<>'void' AND source_document_id IN (${docIds.map(() => '?').join(',')})`, [scope.workspaceId, ...docIds]);
  const by = new Map(inv.map((i) => [Number(i.source_document_id), i]));
  return rows.map((r) => {
    const o = (r.options || []).find((x) => x.key === r.chosen_option) || {};
    return { id: r.id, number: r.number, job_code: r.job.job_code, customer: r.customer?.name || r.job.customer_name, option: o.label || r.chosen_option, total_cents: o.total_cents ?? null, signed_at: r.signed_at, invoice: by.get(Number(r.document_id)) || null };
  });
}
// The proposal a document was made from (source_document_id), for the link back. null when it was not.
// The estimate or invoice a document was copied from (source_document_id), for the "Made from" link. null when none.
export async function sourceDocument(scope, doc) {
  if (!doc?.source_document_id) return null;
  const row = await one("SELECT id, kind, number FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=? AND kind IN ('estimate','invoice')", [doc.source_document_id, scope.workspaceId, scope.projectId]);
  return row ? { id: Number(row.id), kind: row.kind, number: row.number, path: `/crm/payments?project=${scope.projectId}&tab=${row.kind}s&doc=${row.id}` } : null;
}
export async function sourceProposal(scope, doc) {
  if (!doc?.source_document_id) return null;
  const row = await one("SELECT p.id, d.number FROM field_proposals p JOIN crm_documents d ON d.id=p.document_id WHERE p.document_id=? AND p.workspace_id=? AND p.project_id=? AND d.kind='proposal'", [doc.source_document_id, scope.workspaceId, scope.projectId]);
  return row ? { id: Number(row.id), number: row.number, path: `/field/proposal?project=${scope.projectId}&id=${row.id}` } : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export async function recordPayment(scope, input, { skipIncompleteGate = false } = {}) { // the option is code-only; no request body reaches it
  if (!UUID.test(String(input.request_key || ''))) fail(400, 'Missing payment key');
  const amount = centsOf(input.amount, 'Amount');
  if (amount <= 0n) fail(400, 'Amount must be more than zero');
  const method = METHODS.includes(input.method) ? input.method : fail(400, 'Choose cash, check, card, ACH or other');
  const on = dateOf(input.received_on, 'Received on') || new Date().toISOString().slice(0, 10);
  return tx(async (db) => {
    const d = await ownedDoc(db, scope, input.document_id, true);
    if (!skipIncompleteGate && ['issued', 'partial'].includes(d.status)) await (await import('./payment-requests.js')).assertManualPaymentReady(db, scope, d); // Roofr RX-w4-13: a line item and a due date first
    const r = await postPayment(db, scope, d, { amount, method, reference: str(input.reference, { max: 120, label: 'Reference' }), on, requestKey: input.request_key });
    const { payment_id, ...out } = r; // the reply keeps its original shape
    return out;
  });
}
// The one place a manual payment lands on a locked invoice (GHL lane 6, 273: gift card redemption posts through here
// too, in its own transaction, with method `giftcard`). Idempotent on (document, request key); never past the balance.
export async function postPayment(db, scope, d, { amount, method, reference, on, requestKey }) {
  if (d.kind !== 'invoice') fail(400, 'Payments are recorded on invoices');
  const prior = await db.get('SELECT id FROM crm_manual_payments WHERE document_id=? AND request_key=?', [d.id, requestKey]);
  if (prior) return { id: d.id, status: d.status, paid_cents: Number(d.paid_cents), replay: true, payment_id: Number(prior.id) };
  if (!['issued', 'partial'].includes(d.status)) fail(409, d.status === 'draft' ? 'Issue the invoice first' : `This invoice is ${d.status}`);
  await (await import('./payment-requests.js')).assertInvoiceReady(db, scope, d); // roofr-d (325): due date + a line before a payment on an invoice that carries requests
  const balance = BigInt(d.total_cents) - BigInt(d.paid_cents) - BigInt(d.credited_cents ?? 0);
  if (amount > balance) fail(400, `Amount is more than the balance of ${money(balance)}`);
  const ins = await db.run('INSERT INTO crm_manual_payments (workspace_id, project_id, document_id, amount_cents, method, reference, received_on, request_key, recorded_by) VALUES (?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, d.id, amount.toString(), method, reference, on, requestKey, scope.userId ?? null]);
  const paid = BigInt(d.paid_cents) + amount;
  const status = paid + BigInt(d.credited_cents ?? 0) >= BigInt(d.total_cents) ? 'paid' : 'partial';
  await db.run('UPDATE crm_documents SET paid_cents=?, status=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [paid.toString(), status, d.id]);
  await books.paymentRecorded(db, scope, ins.insertId); // Books: Dr Undeposited, Cr A/R (accrual), Cr income + tax pro-rata (cash)
  await activity(db, scope, 'payment.recorded', d.id, `${d.number}: ${money(amount)} by ${method}`);
  await emitEvent(db, scope, 'payment_received', d.contact_id, { document_id: d.id, amount_cents: Number(amount), method });
  await (await import('./affiliates.js')).creditSaleForPayment(db, scope, d, { paymentId: ins.insertId, amountCents: Number(amount) }); // GHL lane 12 (297): a referred customer's payment earns the affiliate a pending commission
  if (status === 'paid') await emitEvent(db, scope, 'invoice', d.contact_id, { document_id: d.id, status: 'paid' });
  if (status === 'paid') { // wave 2 lane 17: affiliate commission on the coupon, and recurring products in the invoice
    if (d.coupon_id) await (await import('./pay-store.js')).accrueCommission(db, scope, d);
    if (typeof db.after === 'function') db.after(async () => { await (await import('./pay-doc-recurring.js')).onInvoicePaid({ workspaceId: scope.workspaceId, projectId: scope.projectId, userId: null }, d.id); });
  }
  if (status === 'paid' && d.coupon_id) await emitEvent(db, scope, 'coupon_code_redeemed', d.contact_id, { coupon_id: Number(d.coupon_id), code: d.coupon_code, document_id: d.id }); // wave 2 lane 17
  return { id: d.id, status, paid_cents: Number(paid), payment_id: Number(ins.insertId) };
}
// Void zeroes a document for reporting without deleting it. One rule for every kind (109): refused while anything
// depends on it. Invoice: payments or credits recorded. Estimate: an invoice made from it that is not void.
// Credit: any of it already applied.
export async function voidDocument(scope, input) {
  return tx(async (db) => {
    const d = await ownedDoc(db, scope, input.document_id, true);
    if (d.status === 'void') return { id: d.id, status: 'void' };
    if (d.kind === 'invoice' && BigInt(d.paid_cents) > 0n) fail(409, 'Payments are recorded on this invoice; void is refused');
    if (d.kind === 'invoice' && BigInt(d.credited_cents ?? 0) > 0n) fail(409, 'A credit is applied to this invoice; void is refused');
    if (d.kind === 'credit' && BigInt(d.paid_cents) > 0n) fail(409, 'This credit is applied to an invoice; void is refused');
    if (d.kind === 'estimate' && await db.get("SELECT id FROM crm_documents WHERE source_document_id=? AND kind='invoice' AND status<>'void'", [d.id])) fail(409, 'An invoice was made from this estimate; void the invoice first');
    await db.run("UPDATE crm_documents SET status='void', revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [d.id]);
    if (d.coupon_id) await (await import('./catalog.js')).releaseCoupon(db, scope, d.id); // 272: a void document gives its coupon use back
    if (d.kind === 'invoice') await releaseFieldBillables(db, scope, d.id);
    if (d.kind === 'invoice') await books.invoiceWithdrawn(db, scope, d.id, 'voided'); // Books: reverses the invoice entry
    await activity(db, scope, `${d.kind}.void`, d.id, d.number || `draft #${d.id}`);
    return { id: d.id, status: 'void' };
  });
}
export const voidInvoice = voidDocument;

export async function listDocuments(scope, kind, { status } = {}) {
  const args = [scope.workspaceId, scope.projectId, kind]; let w = '';
  if (status) { w = ' AND d.status=?'; args.push(String(status)); }
  return q(`SELECT d.*, c.name AS contact_name FROM crm_documents d JOIN crm_contacts c ON c.id=d.contact_id AND c.workspace_id=d.workspace_id
    WHERE d.workspace_id=? AND d.project_id=? AND d.kind=?${w} ORDER BY d.id DESC LIMIT 300`, args);
}
export async function readDocument(scope, id) {
  const d = await ownedDoc(reader, scope, id);
  return documentView(d);
}
export async function documentView(d) {
  // Staff need the complete editable grid. Customer links (including each
  // recipient's link) show only the lines marked visible, with totals intact.
  const lines = await q(`SELECT * FROM crm_document_lines WHERE document_id=? AND workspace_id=? AND project_id=?${d.public_token ? ' AND visible=1' : ''} ORDER BY position, id`, [d.id, d.workspace_id, d.project_id]);
  const payments = await q('SELECT id, amount_cents, method, reference, received_on, created_at, reversal_of, reversed_at FROM crm_manual_payments WHERE document_id=? AND workspace_id=? ORDER BY id', [d.id, d.workspace_id]);
  const contact = await one('SELECT id, name, email, phone, company FROM crm_contacts WHERE id=? AND workspace_id=?', [d.contact_id, d.workspace_id]);
  const snap = d.snapshot ? JSON.parse(d.snapshot) : null;
  // 145: structured scope ([{ heading, text, source }]), spec refs (sku keys) and the spec sheets they name, for the
  // editor, the public page and the PDF. A document without them reads exactly as before.
  const parseJ = (v) => { if (v == null || v === '') return []; try { const x = JSON.parse(v); return Array.isArray(x) ? x : []; } catch { return []; } };
  const scope = parseJ(d.scope); const specRefs = parseJ(d.spec_refs).map(String);
  const specs = specRefs.length ? await q(`SELECT sku_key, name, manufacturer, category, size, spec_line, url FROM crm_spec_sheets WHERE active=1 AND (workspace_id IS NULL OR workspace_id=?) AND sku_key IN (${specRefs.map(() => '?').join(',')})`, [d.workspace_id, ...specRefs]) : [];
  specs.sort((a, b) => specRefs.indexOf(a.sku_key) - specRefs.indexOf(b.sku_key));
  const w61 = await (await import('./pay-attach-w61.js')).docExtras(d, lines); // W6.1: attachments, product pictures, the client's tax ID
  if (contact && w61.contact_tax_id) contact.tax_id = w61.contact_tax_id;
  return { ...d, lines: w61.lines, attachments: w61.attachments, gallery: w61.gallery, payments, contact, snapshot: snap, scope, spec_refs: specRefs, specs, balance_cents: Number(d.total_cents) - Number(d.paid_cents) - Number(d.credited_cents || 0), public_path: d.public_token ? `/d/${d.public_token}` : null }; // public_token is only set on the public path (the visitor's own token)
}
// A customer link for a document that is not a draft. Links are shown once, so this is how staff get one again; links
// already sent keep working. Returns the address once.
export async function documentLink(scope, input = {}) {
  const d = await ownedDoc(reader, scope, input.document_id ?? input.id);
  if (d.status === 'draft') fail(409, 'A draft has no customer link yet. Finalize it first.');
  return { document_id: Number(d.id), public_path: `/d/${await mintLink(scope, 'document', d.id, { source: 'staff' })}` };
}
export async function publicDocument(token) {
  if (!LINK_TOKEN.test(String(token))) return null;
  const d = await one(`SELECT * FROM crm_documents WHERE id=${DOC_TOKEN_SQL} AND status<>'draft'`, [hashToken(token)]);
  return d ? documentView({ ...d, public_token: token }) : null;
}
export async function transactions(scope) {
  return q(`SELECT p.*, d.number, c.name AS contact_name FROM crm_manual_payments p JOIN crm_documents d ON d.id=p.document_id AND d.workspace_id=p.workspace_id
    JOIN crm_contacts c ON c.id=d.contact_id AND c.workspace_id=d.workspace_id WHERE p.workspace_id=? AND p.project_id=? ORDER BY p.id DESC LIMIT 300`, [scope.workspaceId, scope.projectId]);
}
// Live check 10/12: Payments said Outstanding $0 while /field/receivables showed $1,500 (an imported Roofing Books
// A/R line). Outstanding and Overdue now come from the same open items as the A/R page (src/books/open-items.js:
// field_ar lines plus issued/partial CRM invoices, the job visibility of the login), so the two always agree.
// Overdue = open balance with a due date before today. Collected stays the CRM invoices' recorded payments.
export async function summary(scope, today = new Date().toISOString().slice(0, 10)) {
  const { listOpenItems } = await import('../books/open-items.js'); // dynamic: open-items -> field modules -> crm
  const ar = await listOpenItems(scope, 'ar', { state: 'open' }, today);
  const overdue = ar.rows.filter((r) => r.due_date && r.due_date < today).reduce((s, r) => s + r.balance_cents, 0);
  const r = await one("SELECT COALESCE(SUM(paid_cents),0) AS collected FROM crm_documents WHERE workspace_id=? AND project_id=? AND kind='invoice'", [scope.workspaceId, scope.projectId]);
  return { outstanding: ar.shown_balance_cents, overdue, collected: Number(r.collected) };
}

// ---- r12-crm ----
// BUG-057: an estimate can be deleted while it is a draft or declined and nothing hangs off it (a payment, or an invoice
// made from it). Invoices are never deleted: void one instead. Activity names who deleted it.
export async function deleteEstimate(scope, input) {
  confirmDelete(input);
  return tx(async (db) => {
    const d = await ownedDoc(db, scope, input.document_id, true);
    if (d.kind !== 'estimate') fail(400, `This is ${d.kind === 'invoice' ? 'an invoice' : `a ${d.kind}`}; use Delete invoice for it.`);
    const name = d.number || `draft #${d.id}`;
    if (!['draft', 'declined'].includes(d.status)) fail(409, `Estimate ${name} is ${d.status}; only a draft or declined estimate can be deleted.`);
    if (await db.get('SELECT id FROM crm_manual_payments WHERE document_id=? AND workspace_id=? LIMIT 1', [d.id, scope.workspaceId])) fail(409, `Estimate ${name} has a recorded payment, so it stays on file.`);
    const inv = await db.get('SELECT number FROM crm_documents WHERE source_document_id=? AND workspace_id=? LIMIT 1', [d.id, scope.workspaceId]);
    if (inv) fail(409, `Invoice ${inv.number || '(draft)'} was made from estimate ${name}, so it stays on file.`);
    if (d.coupon_id) await (await import('./catalog.js')).releaseCoupon(db, scope, d.id); // 272
    await db.run('DELETE FROM crm_document_lines WHERE document_id=? AND workspace_id=?', [d.id, scope.workspaceId]);
    await db.run('DELETE FROM crm_documents WHERE id=? AND workspace_id=?', [d.id, scope.workspaceId]);
    await deletedActivity(db, scope, 'estimate.deleted', d.id, `estimate ${name} ${quoted(d.title)}`);
    return { deleted: true, id: d.id };
  });
}
// ---- 145 (Marcos 10/07) ----
// Rename: the title (the "Project" line on the paper and in the PDF file name) can change on any status except void,
// since the frozen snapshot covers the business and the customer, never the title. Activity records the old name.
export async function renameDocument(scope, input) {
  const title = str(input.title, { max: 160, min: 1, label: 'Title' });
  const wantNumber = input.number !== undefined ? str(input.number, { max: 24, label: 'Number' }).replace(/\s+/g, '') : null;
  if (wantNumber !== null && wantNumber && !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(wantNumber)) fail(400, 'Number uses letters, digits, dashes, dots or slashes (like 26-90-Rosemary)');
  return tx(async (db) => {
    const d = await ownedDoc(db, scope, input.document_id, true);
    if (d.status === 'void') fail(409, 'A voided document keeps its name');
    // The number (the job ID as a rule) can be typed too; it stays unique per kind in the project; blank = back to the job's.
    let number = d.number;
    if (wantNumber !== null) {
      number = wantNumber || await jobNumberFor(db, scope, d.kind, d.field_job_id, d.id) || d.number;
      if (number !== d.number) {
        const taken = await db.get('SELECT id FROM crm_documents WHERE project_id=? AND kind=? AND number=? AND id<>?', [scope.projectId, d.kind, number, d.id]);
        if (taken) fail(409, `${d.kind === 'invoice' ? 'Invoice' : d.kind === 'credit' ? 'Credit' : 'Estimate'} ${number} already exists`);
      }
    }
    if (d.title === title && number === d.number) return { id: d.id, title, number };
    await db.run('UPDATE crm_documents SET title=?, number=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [title, number, d.id]);
    await activity(db, scope, `${d.kind}.renamed`, d.id, `${d.number || `draft #${d.id}`}: ${quoted(d.title)} -> ${number || ''} ${quoted(title)}`);
    return { id: d.id, title, number };
  });
}
// Marcos 10/27: fix the customer's name from the document, on any status except void. It renames the CRM contact (so
// the job, the CRM and later papers follow) and patches this document's frozen snapshot so its PDF and customer link
// print the new name. Other issued papers keep the name they were issued with. Activity records the old name.
export async function renameCustomer(scope, input) {
  const name = str(input.customer_name, { max: 160, min: 1, label: 'Customer name' });
  return tx(async (db) => {
    const d = await ownedDoc(db, scope, input.document_id, true);
    if (d.status === 'void') fail(409, 'A voided document keeps its customer name');
    const c = await db.get('SELECT id, name FROM crm_contacts WHERE id=? AND workspace_id=? FOR UPDATE', [d.contact_id, scope.workspaceId]);
    if (!c) fail(404, 'Customer not found');
    const snap = d.snapshot ? JSON.parse(d.snapshot) : null;
    const was = snap?.customer?.name || c.name; // what this paper printed
    if (c.name === name && (!snap?.customer || snap.customer.name === name)) return { id: d.id, contact_id: c.id, name };
    if (c.name !== name) {
      await db.run('UPDATE crm_contacts SET name=?, revision=revision+1 WHERE id=? AND workspace_id=?', [name, c.id, scope.workspaceId]);
      await activity(db, scope, 'contact.updated', c.id, `${quoted(c.name)} -> ${quoted(name)}`);
      await emitEvent(db, scope, 'contact_changed', c.id, {});
    }
    if (snap?.customer) {
      snap.customer.name = name;
      await db.run('UPDATE crm_documents SET snapshot=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [JSON.stringify(snap), d.id, scope.workspaceId]);
    }
    await activity(db, scope, `${d.kind}.customer_renamed`, d.id, `${d.number || `draft #${d.id}`}: ${quoted(was)} ->${quoted(name)}`);
    return { id: d.id, contact_id: c.id, name };
  });
}
// Delete an invoice (or credit): owner/admin, from the Invoices tab or the document. Allowed while nothing hangs off
// it: no payment (live or reversed), no credit applied to or from it, no invoice made from it. A paid invoice stays on
// file; void it. Deleting an invoice made from an estimate puts the estimate back to accepted so it can be invoiced again.
export async function deleteInvoice(scope, input) {
  confirmDelete(input);
  // An estimate id sent here takes the estimate path OUTSIDE this transaction (deleteEstimate opens its own and would
  // otherwise wait on the row this one locks).
  const kind = (await ownedDoc(reader, scope, input.document_id)).kind;
  if (kind === 'estimate') return deleteEstimate(scope, input);
  return tx(async (db) => {
    const d = await ownedDoc(db, scope, input.document_id, true);
    if (d.kind === 'estimate') fail(409, 'This became an estimate; refresh and try again');
    const name = d.number || `draft #${d.id}`;
    const label = d.kind === 'credit' ? 'Credit' : 'Invoice';
    // Guards must fail loudly: a query error here is never "nothing applied".
    if (await db.get('SELECT id FROM crm_manual_payments WHERE document_id=? AND workspace_id=? LIMIT 1', [d.id, scope.workspaceId])) fail(409, `${label} ${name} has a recorded payment, so it stays on file. Void it instead.`);
    if (await db.get('SELECT id FROM crm_credit_applications WHERE (invoice_id=? OR credit_id=?) AND workspace_id=? LIMIT 1', [d.id, d.id, scope.workspaceId])) fail(409, `${label} ${name} has a credit applied, so it stays on file. Void it instead.`);
    if (Number(d.paid_cents) || Number(d.credited_cents || 0)) fail(409, `${label} ${name} shows money received, so it stays on file. Void it instead.`);
    if (d.kind === 'invoice') {
      await releaseFieldBillables(db, scope, d.id);
      await books.invoiceWithdrawn(db, scope, d.id, 'deleted'); // Books: reverses the invoice entry
    }
    if (d.coupon_id) await (await import('./catalog.js')).releaseCoupon(db, scope, d.id); // 272
    await db.run('DELETE FROM crm_document_lines WHERE document_id=? AND workspace_id=?', [d.id, scope.workspaceId]);
    await db.run('DELETE FROM crm_documents WHERE id=? AND workspace_id=?', [d.id, scope.workspaceId]);
    // A recurring plan's occurrence row lets go of the draft so the next tick can make it again.
    await db.run('UPDATE field_plan_invoices SET document_id=NULL WHERE document_id=?', [d.id]);
    // The estimate this invoice came from goes back to where it was: accepted if the customer accepted, else sent.
    if (d.source_document_id) await db.run("UPDATE crm_documents SET status=IF(responded_at IS NULL, 'sent', 'accepted') WHERE id=? AND kind='estimate' AND status='invoiced'", [d.source_document_id]);
    await deletedActivity(db, scope, `${d.kind}.deleted`, d.id, `${d.kind} ${name} ${quoted(d.title)}`);
    return { deleted: true, id: d.id, kind: d.kind };
  });
}
