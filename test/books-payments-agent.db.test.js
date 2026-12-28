// G-25 Payments Agent (db): the pass proposes from the real Books surfaces; owner approval
// materializes DRAFT-side records only (draft invoice document, draft dunning row, recorded
// match) — never an issued/sent invoice, never a sent chase, never a payment.
import './ros-env.js';
import assert from 'node:assert/strict';
import { test, before, after, beforeEach } from 'node:test';
import { dbAvailable, resetTables } from './helpers.js';
import { emptyBook, seedBook } from './books-fixture.js';
import * as agent from '../src/books/payments-agent.js';
import * as qbo from '../src/books/qbo.js';
import * as qbo2 from '../src/books/qbo2.js';
import { createContactTx } from '../src/crm/store.js';
import * as fstore from '../src/field/store.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); config.books.paymentsAgent = true; app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { config.books.paymentsAgent = false; await closePool(); });

test('flag off: the pass and the queue refuse (404), nothing is proposed', async () => {
  config.books.paymentsAgent = false;
  try {
    const t = await emptyBook(app, 'g25-off@example.com');
    await assert.rejects(() => agent.runPaymentsAgentPass(t.s), (e) => e.statusCode === 404);
    await assert.rejects(() => agent.listProposals(t.s), (e) => e.statusCode === 404);
    const n = await q('SELECT COUNT(*) AS n FROM books_payments_agent_proposals');
    assert.equal(Number(n[0].n), 0);
  } finally { config.books.paymentsAgent = true; }
});

test('invoice_draft: unbilled charges propose per customer; approval creates a DRAFT invoice only', async () => {
  const t = await emptyBook(app, 'g25-inv@example.com');
  const contact = await createContactTx(t.s, { name: 'Carol Poe' });
  const c1 = await qbo2.createCharge(t.s, { contact_id: contact.id, description: 'Gutter install', amount: '250' });
  await qbo2.createCharge(t.s, { contact_id: contact.id, description: 'Flashing repair', amount: '100' });
  const pass = await agent.runPaymentsAgentPass(t.s);
  assert.equal(pass.invoices, 1);
  const rows = await agent.listProposals(t.s);
  const prop = rows.find((r) => r.kind === 'invoice_draft');
  assert.ok(prop, 'invoice proposal exists');
  assert.equal(prop.amount_cents, 35000);
  assert.equal(prop.party, 'Carol Poe');
  assert.equal(prop.payload.lines.length, 2);
  // Idempotent: a second pass proposes nothing new.
  const pass2 = await agent.runPaymentsAgentPass(t.s);
  assert.equal(pass2.made, 0);
  const out = await agent.decideProposal(t.s, { id: prop.id, decision: 'approved' });
  assert.equal(out.status, 'approved');
  const doc = await q('SELECT * FROM crm_documents WHERE id=?', [out.result.document_id]);
  assert.equal(doc[0].status, 'draft', 'approved proposal yields a DRAFT invoice — not issued, not sent');
  assert.equal(Number(doc[0].total_cents), 35000);
  const charge = await q('SELECT * FROM books_billable_charges WHERE id=?', [c1.id]);
  assert.equal(charge[0].status, 'billed');
  assert.equal(Number(charge[0].document_id), out.result.document_id);
  // Deciding twice is refused.
  await assert.rejects(() => agent.decideProposal(t.s, { id: prop.id, decision: 'dismissed' }), (e) => e.statusCode === 409);
});

test('invoice_draft: unbilled costs on a Completed job propose (installed-but-unbilled)', async () => {
  const t = await emptyBook(app, 'g25-costs@example.com');
  const contact = await createContactTx(t.s, { name: 'Dan Moe' });
  const jobId = Number((await t.b.post(`/field/board?format=json&project=${t.projectId}`, { action: 'create', customer_name: 'Dan Moe', price: '5000' })).json().result.id);
  await q('UPDATE field_jobs SET status=?, contact_id=? WHERE id=?', ['Completed', contact.id, jobId]);
  await fstore.addCost(t.s, { job_id: jobId, materials: '300', sub_labor: '200', cost_date: '2026-02-10' });
  const pass = await agent.runPaymentsAgentPass(t.s);
  assert.equal(pass.invoices, 1);
  const prop = (await agent.listProposals(t.s)).find((r) => r.kind === 'invoice_draft');
  assert.equal(prop.amount_cents, 50000);
  assert.equal(prop.payload.source, 'job_costs');
  const out = await agent.decideProposal(t.s, { id: prop.id, decision: 'approved' });
  const doc = await q('SELECT status FROM crm_documents WHERE id=?', [out.result.document_id]);
  assert.equal(doc[0].status, 'draft');
  const cost = await q('SELECT billed_document_id FROM field_costs WHERE job_id=?', [jobId]);
  assert.equal(Number(cost[0].billed_document_id), out.result.document_id);
});

test('chase_draft: overdue open A/R proposes with draft wording; approval queues a DRAFT dunning row, sends nothing', async () => {
  const t = await seedBook(app, 'g25-chase@example.com');
  const pass = await agent.runPaymentsAgentPass(t.s);
  assert.ok(pass.chases >= 1, `expected a chase proposal, got ${JSON.stringify(pass)}`);
  const prop = (await agent.listProposals(t.s)).find((r) => r.kind === 'chase_draft');
  assert.equal(prop.amount_cents, 112000);
  assert.ok(prop.payload.draft_text.includes('Bob Roe'));
  assert.ok(prop.payload.draft_text.includes('$1120.00'));
  const out = await agent.decideProposal(t.s, { id: prop.id, decision: 'approved' });
  assert.equal(out.result.dunning_status, 'draft');
  const dun = await q('SELECT * FROM books_dunning WHERE id=?', [out.result.dunning_id]);
  assert.equal(dun[0].status, 'draft');
  assert.equal(dun[0].sent_at, null, 'a chase approval never marks anything sent');
  // The underlying invoice is untouched: still issued with the same open balance, no payment recorded.
  const doc = await q('SELECT status, paid_cents FROM crm_documents WHERE id=?', [t.docId]);
  assert.equal(doc[0].status, 'partial', 'fixture invoice is part-paid; the chase flow must not change it');
  assert.equal(Number(doc[0].paid_cents), 100000);
});

test('bill_po_match: an open bill matching an open PO proposes; approval records only', async () => {
  const t = await emptyBook(app, 'g25-match@example.com');
  const jobId = Number((await t.b.post(`/field/board?format=json&project=${t.projectId}`, { action: 'create', customer_name: 'Ann Lee', price: '5000' })).json().result.id);
  await fstore.addAp(t.s, { job_id: jobId, supplier: 'ABC Supply', amount: '450', invoice_date: '2026-02-12' });
  const po = await qbo.createPo(t.s, { supplier: 'ABC Supply', po_date: '2026-02-10', lines: [{ description: 'Shingles', qty: 1, unit: '450' }] });
  const pass = await agent.runPaymentsAgentPass(t.s);
  assert.equal(pass.matches, 1);
  const prop = (await agent.listProposals(t.s)).find((r) => r.kind === 'bill_po_match');
  assert.equal(prop.payload.po_id, po.id);
  assert.ok(prop.payload.score >= agent.MATCH_THRESHOLD);
  const out = await agent.decideProposal(t.s, { id: prop.id, decision: 'approved' });
  assert.equal(out.result.recorded_only, true);
  const poAfter = await q('SELECT status FROM books_purchase_orders WHERE id=?', [po.id]);
  assert.equal(poAfter[0].status, 'open', 'approval does not convert the PO or move money');
});

test('dismissal touches only the proposal row', async () => {
  const t = await emptyBook(app, 'g25-dismiss@example.com');
  const contact = await createContactTx(t.s, { name: 'Eve Zed' });
  await qbo2.createCharge(t.s, { contact_id: contact.id, description: 'Trim work', amount: '75' });
  await agent.runPaymentsAgentPass(t.s);
  const prop = (await agent.listProposals(t.s))[0];
  const out = await agent.decideProposal(t.s, { id: prop.id, decision: 'dismissed' });
  assert.equal(out.status, 'dismissed');
  const docs = await q("SELECT COUNT(*) AS n FROM crm_documents WHERE workspace_id=? AND kind='invoice'", [t.workspaceId]);
  assert.equal(Number(docs[0].n), 0, 'dismissal creates no invoice');
  const charge = await q("SELECT status FROM books_billable_charges WHERE workspace_id=?", [t.workspaceId]);
  assert.equal(charge[0].status, 'unbilled', 'dismissal leaves the source charge unbilled');
});
