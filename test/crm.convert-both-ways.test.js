// Estimates and invoices convert both ways: estimate -> invoice (existing) and invoice -> estimate (new), once each,
// the source document untouched, void invoices refused, and the page carries the buttons and the "Made from" link.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const pay = await import('../src/crm/payments.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = `/crm/payments?format=json&project=${projectId}`;
  const act = (payload) => b.post(url, payload);
  const must = async (payload) => { const r = await act(payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const contact = async (name) => (await b.post(`/crm/contacts?format=json&project=${projectId}`, { action: 'create', name })).json().result;
  return { b, act, must, contact, projectId, scope: { workspaceId, projectId, userId } };
}
const linesOf = (d) => d.lines.map((l) => [l.description, l.unit, Number(l.quantity_milli), Number(l.unit_price_cents), Number(l.taxable), Number(l.line_total_cents)]);

async function issuedInvoice(a, c) {
  const inv = await a.must({ action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c.id, title: 'Flat roof repair' });
  await a.must({ action: 'add-line', document_id: inv.id, description: 'TPO patch', quantity: '12.5', unit_price: '8.40', taxable: '1' });
  await a.must({ action: 'add-line', document_id: inv.id, description: 'Dumpster', quantity: '1', unit_price: '395', taxable: '0' });
  await a.must({ action: 'finalize', document_id: inv.id });
  return inv;
}

test('estimate -> invoice copies the lines and totals', async () => {
  const a = await tenant('owner@example.com');
  const c = await a.contact('Lee Owner');
  const est = await a.must({ action: 'create-document', kind: 'estimate', contact_id: c.id, title: 'Roof replacement' });
  await a.must({ action: 'add-line', document_id: est.id, description: 'Shingles', quantity: '24.5', unit_price: '450', taxable: '1' });
  await a.must({ action: 'add-line', document_id: est.id, description: 'Dumpster', quantity: '1', unit_price: '395', taxable: '0' });
  await a.must({ action: 'finalize', document_id: est.id });
  const conv = await a.must({ action: 'convert', document_id: est.id });
  assert.equal(conv.existed, false);
  const e = await pay.readDocument(a.scope, est.id); const i = await pay.readDocument(a.scope, conv.id);
  assert.equal(i.kind, 'invoice'); assert.equal(Number(i.source_document_id), est.id);
  assert.deepEqual(linesOf(i), linesOf(e));
  assert.equal(Number(i.total_cents), Number(e.total_cents));
});

test('invoice -> estimate copies lines, totals and link; leaves the invoice alone; second click returns the same estimate', async () => {
  const a = await tenant('owner@example.com');
  const c = await a.contact('Pat Payer');
  const inv = await issuedInvoice(a, c);
  await a.must({ action: 'record-payment', document_id: inv.id, amount: '100', method: 'cash', request_key: randomUUID() });
  const before = await pay.readDocument(a.scope, inv.id);
  assert.equal(before.status, 'partial');

  const r1 = await a.must({ action: 'convert-to-estimate', document_id: inv.id });
  assert.equal(r1.existed, false);
  const est = await pay.readDocument(a.scope, r1.id);
  assert.equal(est.kind, 'estimate'); assert.equal(est.status, 'draft');
  assert.equal(Number(est.source_document_id), inv.id);
  assert.equal(Number(est.contact_id), Number(before.contact_id));
  assert.equal(est.title, before.title);
  assert.deepEqual(linesOf(est), linesOf(before));
  assert.equal(Number(est.total_cents), Number(before.total_cents));
  assert.equal(Number(est.tax_cents), Number(before.tax_cents));
  // Migration 253: links are hashed and shown once; a copy shares no link with its source.
  assert.equal(est.public_token, null); assert.equal((await q("SELECT COUNT(*) n FROM public_link_tokens WHERE kind='document' AND ref_id=?", [est.id]))[0].n, 0, 'the copy is a draft with no customer link of its own, and none of the invoice link is carried over');

  const after = await pay.readDocument(a.scope, inv.id);
  assert.equal(after.status, 'partial', 'the invoice keeps its status');
  assert.equal(Number(after.total_cents), Number(before.total_cents));
  assert.equal(after.payments.length, before.payments.length);
  assert.equal(Number(after.balance_cents), Number(before.balance_cents));

  const r2 = await a.must({ action: 'convert-to-estimate', document_id: inv.id });
  assert.equal(r2.id, r1.id); assert.equal(r2.existed, true);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_documents WHERE kind='estimate' AND source_document_id=?", [inv.id])).n), 1);
});

test('a void invoice and a non-invoice are refused', async () => {
  const a = await tenant('owner@example.com');
  const c = await a.contact('Void Vic');
  const inv = await issuedInvoice(a, c);
  await a.must({ action: 'void', document_id: inv.id });
  assert.equal((await a.act({ action: 'convert-to-estimate', document_id: inv.id })).statusCode, 409);
  const est = await a.must({ action: 'create-document', kind: 'estimate', contact_id: c.id, title: 'E' });
  assert.equal((await a.act({ action: 'convert-to-estimate', document_id: est.id })).statusCode, 400);
});

test('the page: buttons show, the action redirects to the new estimate, and it says where it was made from', async () => {
  const a = await tenant('owner@example.com');
  const c = await a.contact('Page Pam');
  const inv = await issuedInvoice(a, c);
  const base = `/crm/payments?project=${a.projectId}`;
  let page = await a.b.get(`${base}&tab=invoices&doc=${inv.id}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Copy to estimate/);
  const res = await a.b.post(base, { action: 'convert-to-estimate', document_id: String(inv.id) });
  assert.ok([302, 303].includes(res.statusCode), `${res.statusCode} ${res.body.slice(0, 200)}`);
  const estId = Number((await one("SELECT id FROM crm_documents WHERE kind='estimate' AND source_document_id=?", [inv.id])).id);
  const loc = String(res.headers.location);
  assert.ok(loc.includes('tab=estimates') && loc.includes(`doc=${estId}`), loc);
  page = await a.b.get(`${base}&tab=estimates&doc=${estId}`);
  assert.match(page.body, /Made from invoice/); assert.match(page.body, /INV-0001/);
  assert.match(page.body, /Convert to invoice/, 'a draft estimate shows the convert button too');
});
