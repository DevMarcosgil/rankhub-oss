process.env.ROS_FULL_SUITE = '1';
process.env.ROS_GUARDED_SHELL = '1';
process.env.UI_APP_LIBRARY = '1';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { buildApp } = await import('../src/app.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { createJobTx } = await import('../src/field/store.js');
const { readDocument } = await import('../src/crm/payments.js');

let app, browser, scope, job;
before(async () => {
  assert.ok(await dbAvailable());
  await resetTables();
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    plan: 'pro', workspaceName: 'Customer fixture', email: 'owner@example.com', password: 'fixture-only-password',
  });
  await setWorkspaceApps(workspaceId, APP_KEYS);
  const projectId = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Test','fixture.example')", [workspaceId])).insertId);
  scope = { workspaceId, userId, projectId, role: 'owner' };
  job = await createJobTx(scope, { customer_name: 'Pat Owner', address: '22 River Way', status: 'Needs Bid' });
  app = await buildApp({ logger: false });
  const cookie = 'rh_session=' + signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 86400000 });
  browser = createBrowser(app, { cookie });
  await browser.get('/login');
});
after(async () => { await app?.close(); await closePool(); });

async function act(action, payload) {
  const res = await browser.post('/crm/payments?format=json&project=' + scope.projectId, { action, ...payload });
  assert.equal(res.statusCode, 200, action + ': ' + res.body.slice(0, 240));
  return res.json().result;
}

async function costedInvoice() {
  const { id } = await act('create-document', {
    kind: 'invoice', title: 'Reroof', contact_id: job.contact_id, field_job_id: job.id, tax_rate: '6', due_date: '2030-02-01',
  });
  await act('save-invoice-lines', {
    document_id: id, line_name_0: 'Shingles', line_detail_0: 'Charcoal', line_cost_0: '38',
    line_qty_0: '84', line_profit_0: '30', line_visible_0: '1',
    line_name_1: 'Crew allowance', line_price_1: '450', line_qty_1: '2', line_visible_1: '0',
  });
  return id;
}

test('a costed invoice copied to an estimate retains exact prices and visibility', async () => {
  const id = await costedInvoice();
  const copy = await act('convert-to-estimate', { document_id: id });
  const e = await readDocument(scope, copy.id);
  assert.equal(Number(e.lines[0].line_total_cents), 456000); // 38 * 84 / 70%, not 54.29 * 84
  assert.equal(e.lines[0].detail, 'Charcoal');
  assert.equal(Number(e.lines[1].visible), 0);
});

test('open the estimate in ROS and convert in Classic without changing the agreed subtotal or discount', async () => {
  const id = await costedInvoice();
  await act('set-adjusted-total', { document_id: id, adjusted_subtotal: '5000' });
  await act('set-discount', { document_id: id, discount_kind: 'percent', discount_name: 'Neighbor', discount_percent: '10' });
  const original = await readDocument(scope, id);
  const estimate = await act('convert-to-estimate', { document_id: id });
  const list = await browser.get('/ros/estimates?kind=estimate&project=' + scope.projectId);
  assert.equal(list.statusCode, 200);
  const editor = '/crm/payments?project=' + scope.projectId + '&doc=' + estimate.id;
  assert.ok(list.body.includes(editor.replace('&', '&amp;')));
  assert.match((await browser.get(editor)).body, /Shingles/);
  await act('finalize', { document_id: estimate.id });
  const invoice = await act('convert', { document_id: estimate.id });
  const again = await act('convert', { document_id: estimate.id });
  assert.equal(again.id, invoice.id);
  assert.equal((await readDocument(scope, invoice.id)).status, 'draft');
  for (const docId of [estimate.id, invoice.id]) {
    const doc = await readDocument(scope, docId);
    for (const key of ['contact_id', 'field_job_id', 'subtotal_cents', 'total_cents', 'adjusted_subtotal_cents', 'discount_cents', 'discount_kind', 'discount_name', 'discount_rate_bp', 'tax_cents']) {
      assert.equal(doc[key], original[key], doc.kind + ' ' + key);
    }
    assert.equal(Number(doc.lines[1].visible), 0);
    assert.equal(doc.lines[0].detail, 'Charcoal');
  }
});

test('a line marked hidden remains in the owner total but is absent from customer HTML and JSON', async () => {
  const id = await costedInvoice();
  await act('finalize', { document_id: id });
  const { public_path } = await act('doc-link', { document_id: id });
  const owner = await readDocument(scope, id);
  assert.equal(owner.lines.length, 2);
  const customer = createBrowser(app);
  const page = await customer.get(public_path);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Shingles/);
  assert.equal(page.body.includes('Crew allowance'), false);
  const json = (await customer.get(public_path + '?format=json')).json();
  assert.equal(json.total_cents, Number(owner.total_cents));
  assert.deepEqual(json.lines.map(l => l.description), ['Shingles']);
});

test('the customer image route only serves products from visible lines', async () => {
  const { saveProductImage } = await import('../src/crm/pay-attach-w61.js');
  const { readFile } = await import('node:fs/promises');
  const picture = await readFile(new URL('../public/icon-192.png', import.meta.url));
  const id = await costedInvoice();
  const productIds = [];
  for (const visible of [0,1]) {
    const productId = Number((await q('INSERT INTO crm_products(workspace_id, project_id, name) VALUES (?,?,?)',
      [scope.workspaceId, scope.projectId, 'Materials ' + visible])).insertId);
    productIds.push(productId);
    await saveProductImage(scope, {product_id: productId, filename: 'product.png', mimetype: 'image/png',
      content_base64: picture.toString('base64')});
    await q('UPDATE crm_document_lines SET product_id=? WHERE workspace_id=? AND project_id=? AND document_id=? AND visible=?',
      [productId,scope.workspaceId,scope.projectId,id,visible]);
  }
  await act('finalize', { document_id: id });
  const { public_path } = await act('doc-link', { document_id: id });
  const customer = createBrowser(app);
  const get = productId => customer.get(public_path + '/img/' + productId);
  assert.equal((await get(productIds[0])).statusCode,404);
  const result = await get(productIds[1]);
  assert.equal(result.statusCode,200);
  assert.ok(result.rawPayload.equals(picture));
});

test('the PDF exported by the owner omits hidden lines just like the public document', async () => {
  const id = await costedInvoice();
  const { documentPdf } = await import('../src/crm/invoice-pdf.js');
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const bytes = await documentPdf(await readDocument(scope, id));
  const task = getDocument({ data: Uint8Array.from(bytes), useSystemFonts: true });
  try {
    const pdf = await task.promise;
    const pages = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const content = await (await pdf.getPage(i)).getTextContent();
      pages.push(content.items.map(item => item.str).join(' '));
    }
    assert.match(pages.join(' '), /Shingles/);
    assert.doesNotMatch(pages.join(' '), /Crew allowance/);
  } finally { await task.destroy(); }
});
