// test/crm.invoice-lines.db.test.js — Roofr re-audit row RF-11 (lane D), database: the invoice item grid saved in one
// call through /crm/payments (costed lines priced from cost and margin, a legacy priced line, delete, visibility),
// the profit rule switch, a named discount by percent and by value, the adjusted subtotal, memo/footer, the item
// search over both catalogs, and money.edit on every write. Run alone: TEST_DATABASE_URL=.../rankhub_test_invlines
// node --test test/crm.invoice-lines.db.test.js. Names and figures are fixtures.
import { randomUUID } from 'node:crypto';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const catalog = await import('../src/field/catalog.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/crm/payments?format=json&project=${projectId}${extra}`;
  const act = (payload) => b.post(url(), payload);
  const must = async (payload) => { const r = await act(payload); assert.equal(r.statusCode, 200, `${payload.action}: ${r.body.slice(0, 400)}`); return r.json().result; };
  const page = async (extra = '') => { const r = await b.get(url(extra)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); };
  return { b, act, must, page, userId, workspaceId, projectId, scope: { workspaceId, projectId, userId } };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS invoice lines' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'invoice-lines.example']);
  const t = client(userId, workspaceId, p.insertId);
  const c = await crm.createContactTx(t.scope, { name: 'Ivy Invoice', email: 'ivy@example.com' });
  const inv = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: c.id, title: 'Reroof', tax_rate: '6' });
  return { ...t, contact: c, invoiceId: inv.id };
}
const doc = (t, id) => pay.readDocument(t.scope, id);

test('the grid saves in one call: observed line 38 x 84 at 30 % margin = $4,560.00, a legacy priced line, totals and tax', async () => {
  const t = await tenant();
  const item = await catalog.upsertCatalogItem(t.scope, { name: 'GAF Timberline HDZ', type: 'material', measure_key: 'squares', coverage: '3', unit: 'bundle', cost: '38.00' });
  const saved = await t.must({ action: 'save-invoice-lines', document_id: t.invoiceId,
    line_name_0: 'GAF Timberline HDZ', line_detail_0: 'Charcoal', line_cost_0: '38', line_qty_0: '84', line_profit_0: '30', line_visible_0: '1', line_catalog_0: String(item.id), line_source_0: 'field',
    line_name_1: 'Tear-off labor', line_cost_1: '', line_price_1: '450', line_qty_1: '2', line_profit_1: '' });
  assert.deepEqual({ inserted: saved.inserted, updated: saved.updated, deleted: saved.deleted }, { inserted: 2, updated: 0, deleted: 0 });
  const d = await doc(t, t.invoiceId);
  assert.equal(d.lines.length, 2);
  const [a, b] = d.lines;
  assert.equal(Number(a.cost_cents), 3800); assert.equal(Number(a.profit_bp), 3000); assert.equal(Number(a.quantity_milli), 84000);
  assert.equal(Number(a.sub_total_cents), 456000); assert.equal(Number(a.line_total_cents), 456000, 'the stored subtotal is the line total, not 84 x the rounded unit price');
  assert.equal(Number(a.unit_price_cents), 5429); assert.equal(Number(a.catalog_item_id), item.id); assert.equal(a.catalog_source, 'field'); assert.equal(a.detail, 'Charcoal');
  assert.equal(b.cost_cents, null); assert.equal(b.sub_total_cents, null); assert.equal(Number(b.line_total_cents), 90000, 'no cost: 2 x 450.00');
  assert.equal(Number(d.subtotal_cents), 546000); assert.equal(Number(d.tax_cents), 32760, '6 % on both taxable lines'); assert.equal(Number(d.total_cents), 578760);
  // the page carries the editor state, the customer totals and the profit summary
  const pg = await t.page(`&tab=invoices&doc=${t.invoiceId}`);
  assert.equal(pg.extra.invoice.profit_type, 'margin');
  assert.equal(pg.extra.invoice.lines[0].figures.sub_total_cents, 456000);
  assert.deepEqual(pg.extra.invoice.profit, { cost_cents: 319200, price_cents: 456000, profit_cents: 136800, margin_bp: 3000 });
  assert.equal(pg.extra.invoice.totals.balance_cents, 578760);
  assert.equal(pg.extra.quickbooks.status, 'not_connected');
  assert.equal(pg.extra.paymentReady.ready, false, 'no due date yet');

  // edit the first line (qty 90, hidden), delete the second, add a third; a line of another document is refused
  const again = await t.must({ action: 'save-invoice-lines', document_id: t.invoiceId, revision: String(d.revision),
    line_id_0: String(a.id), line_name_0: 'GAF Timberline HDZ', line_cost_0: '38', line_qty_0: '90', line_profit_0: '30', line_visible_0: '0',
    line_id_1: String(b.id), line_delete_1: '1',
    line_name_2: 'Ridge vent', line_cost_2: '20', line_qty_2: '40', line_profit_2: '25' });
  assert.deepEqual({ inserted: again.inserted, updated: again.updated, deleted: again.deleted }, { inserted: 1, updated: 1, deleted: 1 });
  const d2 = await doc(t, t.invoiceId);
  assert.equal(d2.lines.length, 2);
  assert.equal(Number(d2.lines[0].sub_total_cents), 488571, '38 x 90 / 0.7 = 4,885.714 -> 4,885.71'); assert.equal(Number(d2.lines[0].visible), 0);
  assert.equal(Number(d2.lines[1].sub_total_cents), 106667, '20 x 40 / 0.75 = 1,066.666 -> 1,066.67');
  assert.equal(Number(d2.subtotal_cents), 595238);
  const other = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: t.contact.id, title: 'Other' });
  const stolen = await t.act({ action: 'save-invoice-lines', document_id: other.id, line_id_0: String(d2.lines[0].id), line_name_0: 'x', line_cost_0: '1', line_qty_0: '1' });
  assert.equal(stolen.statusCode, 404); assert.match(stolen.json().error, /Line not found on this invoice/);
  const stale = await t.act({ action: 'save-invoice-lines', document_id: t.invoiceId, revision: '1', line_name_0: 'late', line_cost_0: '1', line_qty_0: '1' });
  assert.equal(stale.statusCode, 409); assert.match(stale.json().error, /Refresh before saving/);
});

test('profit rule: switching to markup reprices every costed line from the same percent; discount by percent and by value; adjusted subtotal', async () => {
  const t = await tenant();
  await t.must({ action: 'save-invoice-lines', document_id: t.invoiceId, line_name_0: 'Shingles', line_cost_0: '38', line_qty_0: '84', line_profit_0: '30' });
  const m = await t.must({ action: 'set-profit-type', document_id: t.invoiceId, profit_type: 'markup' });
  assert.equal(m.profit_type, 'markup');
  let d = await doc(t, t.invoiceId);
  assert.equal(d.profit_type, 'markup'); assert.equal(Number(d.lines[0].sub_total_cents), 414960, '38 x 84 x 1.30');
  await t.must({ action: 'set-profit-type', document_id: t.invoiceId, profit_type: 'margin' });
  d = await doc(t, t.invoiceId); assert.equal(Number(d.lines[0].sub_total_cents), 456000);

  // 10 % named discount: figured from the subtotal, and again when the lines change
  const disc = await t.must({ action: 'set-discount', document_id: t.invoiceId, discount_kind: 'percent', discount_name: 'Spring special', discount_percent: '10' });
  assert.equal(disc.discount_cents, 45600);
  d = await doc(t, t.invoiceId);
  assert.equal(d.discount_name, 'Spring special'); assert.equal(d.discount_kind, 'percent'); assert.equal(Number(d.discount_rate_bp), 1000);
  assert.equal(Number(d.tax_cents), 24624, '6 % of 4,104.00'); assert.equal(Number(d.total_cents), 435024);
  await t.must({ action: 'save-invoice-lines', document_id: t.invoiceId, line_name_0: 'Labor', line_cost_0: '', line_price_0: '1000', line_qty_0: '1' });
  d = await doc(t, t.invoiceId);
  assert.equal(Number(d.subtotal_cents), 556000); assert.equal(Number(d.discount_cents), 55600, '10 % of the new subtotal');
  // by value, then removed; a value above the subtotal is refused; a 60-character name limit
  const v = await t.must({ action: 'set-discount', document_id: t.invoiceId, discount_kind: 'value', discount_name: 'Neighbor referral', discount_value: '250' });
  assert.equal(v.discount_cents, 25000);
  const big = await t.act({ action: 'set-discount', document_id: t.invoiceId, discount_kind: 'value', discount_name: 'Too much', discount_value: '9999' });
  assert.equal(big.statusCode, 400); assert.match(big.json().error, /larger than the subtotal/);
  const long = await t.act({ action: 'set-discount', document_id: t.invoiceId, discount_kind: 'value', discount_name: 'x'.repeat(61), discount_value: '1' });
  assert.equal(long.statusCode, 400); assert.match(long.json().error, /Discount name is too long/);
  await t.must({ action: 'set-discount', document_id: t.invoiceId, discount_kind: 'none' });
  d = await doc(t, t.invoiceId); assert.equal(Number(d.discount_cents), 0); assert.equal(d.discount_name, '');

  // adjusted subtotal: the items keep their figures, the customer subtotal is the typed one, tax follows it
  const adj = await t.must({ action: 'set-adjusted-total', document_id: t.invoiceId, adjusted_subtotal: '5500' });
  assert.equal(adj.subtotal_cents, 550000); assert.equal(adj.total_cents, 583000, '5,500 + 6 %');
  d = await doc(t, t.invoiceId);
  assert.equal(Number(d.lines[0].line_total_cents), 456000); assert.equal(Number(d.adjusted_subtotal_cents), 550000);
  const pg = await t.page(`&tab=invoices&doc=${t.invoiceId}`);
  assert.equal(pg.extra.invoice.totals.adjusted, true); assert.equal(pg.extra.invoice.totals.subtotal_cents, 550000);
  await t.must({ action: 'set-adjusted-total', document_id: t.invoiceId, adjusted_subtotal: '' });
  d = await doc(t, t.invoiceId); assert.equal(d.adjusted_subtotal_cents, null); assert.equal(Number(d.subtotal_cents), 556000);
});

test('memo and footer save with the 2,000-character limit; writes need money.edit; a member with money.view sees the grid read-only', async () => {
  const t = await tenant();
  const saved = await t.must({ action: 'save-invoice-text', document_id: t.invoiceId, memo: 'Thank you for choosing us.', footer: 'x'.repeat(2000) });
  assert.deepEqual(saved, { id: t.invoiceId, memo_length: 26, footer_length: 2000 });
  const over = await t.act({ action: 'save-invoice-text', document_id: t.invoiceId, memo: 'x'.repeat(2001), footer: '' });
  assert.equal(over.statusCode, 400); assert.match(over.json().error, /Memo is limited to 2,000 characters/);
  const d = await doc(t, t.invoiceId); assert.equal(d.memo, 'Thank you for choosing us.'); assert.equal(d.footer.length, 2000);
  // a viewer: reads the editor state, cannot save
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'viewer@example.com', hashPassword('longenough123'), 'Vi Viewer', 'member']);
  const role = await team.createRole(t.scope, { name: 'Viewer', permissions: ['money.view'] });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  const viewer = client(r.insertId, t.workspaceId, t.projectId);
  const pg = await viewer.page(`&tab=invoices&doc=${t.invoiceId}`);
  assert.equal(pg.extra.invoice.memo, 'Thank you for choosing us.'); assert.equal(pg.extra.canEdit, false);
  const denied = await viewer.act({ action: 'save-invoice-lines', document_id: t.invoiceId, line_name_0: 'x', line_cost_0: '1', line_qty_0: '1' });
  assert.equal(denied.statusCode, 403); assert.match(denied.json().error, /money\.edit/);
});

test('item search reads both catalogs: a Field item with its cost, a CRM product with its list price; a GET, never a write', async () => {
  const t = await tenant();
  await catalog.upsertCatalogItem(t.scope, { name: 'Ridge vent', type: 'material', measure_key: 'ridge_ft', coverage: '4', unit: 'piece', cost: '20.00', supplier: 'ABC Supply' });
  await catalog.upsertCatalogItem(t.scope, { name: 'Ridge cap labor', type: 'labor', measure_key: 'ridge_ft', coverage: '1', unit: 'lf' });
  await pay.saveProduct(t.scope, { name: 'Ridge inspection', unit: 'each', price: '125.00', taxable: '1' });
  const r = await t.b.get(`/crm/payments?format=json&project=${t.projectId}&action=invoice-item-search&q=ridge`);
  assert.equal(r.statusCode, 200, r.body);
  const items = r.json().items;
  assert.deepEqual(items.map((i) => [i.source, i.name, i.cost_cents, i.costed]), [
    ['field', 'Ridge cap labor', null, false], ['crm', 'Ridge inspection', 12500, false], ['field', 'Ridge vent', 2000, true],
  ]);
  assert.equal(items.find((i) => i.source === 'field' && i.name === 'Ridge vent').note, 'Material, ABC Supply');
  const none = await t.b.get(`/crm/payments?format=json&project=${t.projectId}&action=invoice-item-search&q=zzz-nothing`);
  assert.deepEqual(none.json().items, []);
  // the editor must not be modified by the read
  assert.equal((await doc(t, t.invoiceId)).lines.length, 0);
});

test('project invoice fees appear once in draft, customer totals, PDF and accounting, and freeze on issue', async () => {
  const t = await tenant();
  const { getInvoiceFeePolicy, saveInvoiceFeePolicy } = await import('../src/field/roofr-invoice-fee.js');
  const { invoiceComposition } = await import('../src/books/hooks.js');
  const { documentPdf } = await import('../src/crm/invoice-pdf.js');
  const settings = '/field/settings?format=json&project=' + t.projectId + '&tab=fees';
  const saved = await t.b.post(settings, { action: 'save-invoice-fee', mode: 'pass_through', percent: '2.9', flat_cents: '30', label: 'Card processing', applies_to_methods: 'card' });
  assert.equal(saved.statusCode, 200, saved.body.slice(0, 600));
  assert.equal((await getInvoiceFeePolicy(t.scope)).percent_bp, 290);
  const foreign = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [t.workspaceId, 'Other fees', 'other-fees.test']);
  assert.equal((await getInvoiceFeePolicy({ ...t.scope, projectId: foreign.insertId })).enabled, false);
  await pay.addLine(t.scope, { document_id: t.invoiceId, description: 'Roof repair', quantity: '1', unit: 'each', unit_price: '100', taxable: '1' });
  let d = await doc(t, t.invoiceId);
  assert.deepEqual([Number(d.subtotal_cents), Number(d.tax_cents), Number(d.roofr_fee_cents), Number(d.total_cents)], [10000, 600, 320, 10920]);
  const comp = await invoiceComposition({ all: q }, t.scope, d, { defaultIncome: 100, need: () => 200 });
  assert.deepEqual(comp, [{ account_id: 100, cents: 10320n }, { account_id: 200, cents: 600n }]);
  await pay.updateDocument(t.scope, { document_id: t.invoiceId, roofr_fee_method: 'ach' });
  assert.equal(Number((await doc(t, t.invoiceId)).roofr_fee_cents), 0);
  await pay.updateDocument(t.scope, { document_id: t.invoiceId, roofr_fee_method: 'card' });
  await pay.updateDocument(t.scope, { document_id: t.invoiceId, roofr_fee_method: 'card' });
  d = await doc(t, t.invoiceId);
  assert.equal(Number(d.total_cents), 10920);
  const page = await t.b.get('/crm/payments?project=' + t.projectId + '&tab=invoices&doc=' + t.invoiceId);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Card processing/);
  await pay.finalize(t.scope, { document_id: t.invoiceId });
  await saveInvoiceFeePolicy(t.scope, { enabled: false });
  const frozen = await doc(t, t.invoiceId);
  assert.equal(Number(frozen.roofr_fee_cents), 320);
  assert.equal(Number(frozen.total_cents), 10920);
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: Uint8Array.from(await documentPdf(frozen)), useSystemFonts: true });
  try {
    const pdf = await task.promise;
    const pages = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const content = await (await pdf.getPage(i)).getTextContent();
      pages.push(content.items.map(item => item.str).join(' '));
    }
    assert.match(pages.join(' '), /Card processing/);
  } finally {
    await task.destroy();
  }

  const link = await pay.documentLink(t.scope, { document_id: t.invoiceId });
  const publicPage = await createBrowser(app).get(link.public_path);
  assert.equal(publicPage.statusCode, 200);
  assert.match(publicPage.body, /Card processing/);
});
