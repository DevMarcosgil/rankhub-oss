// test/field.roofr-click-bugs.test.js - bugs found clicking RankHub against Roofr on 2026-11-01 (docs/re/roofr/walk-2026-11-01/CLICKS.md).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { createContactTx } = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const fstore = await import('../src/field/store.js');
const boards = await import('../src/field/boards.js');

before(() => assert.ok(ok, 'test database must be available'));
after(closePool);
beforeEach(resetTables);

async function jobWithInvoice(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const s = { workspaceId, projectId: p.insertId, userId };
  const job = await fstore.createJobTx(s, { customer_name: 'Ann Lee' });
  const contact = await createContactTx(s, { name: 'Ann Lee' });
  const doc = await pay.createDocument(s, { kind: 'invoice', contact_id: contact.id });
  await pay.addLine(s, { document_id: doc.id, description: 'Roof', quantity: '1', unit_price: '300', taxable: '0' });
  await q('UPDATE crm_documents SET field_job_id=?, due_date=CURDATE() WHERE id=?', [job.id, doc.id]);
  return { s, job, doc };
}

test('a draft invoice on the job counts for nothing', async () => {
  const { s, job } = await jobWithInvoice('draft@example.com');
  const r = await fstore.readJob(s, job.id);
  assert.equal(r.totals.money.received_cents, 0);
  assert.equal(r.totals.money.billed_cents, 0);
});

test('a payment on an invoice reaches the job: Received, billed, the profit list and the billing board', async () => {
  const { s, job, doc } = await jobWithInvoice('paid@example.com');
  await pay.finalize(s, { document_id: doc.id });
  await pay.recordPayment(s, { document_id: doc.id, amount: '100.00', method: 'check', request_key: crypto.randomUUID() });
  const r = await fstore.readJob(s, job.id);
  assert.equal(r.totals.money.received_cents, 10000);
  assert.equal(r.totals.money.billed_cents, 30000);
  const row = (await fstore.jobProfit(s, {})).rows.find(x => x.id === job.id);
  assert.equal(row.received_cents, 10000, 'the profit list uses the same numbers as the job page');
  assert.equal(row.billed_cents, 30000);
  const ar = await boards.arByJob(s);
  assert.deepEqual(ar[job.id], { billed_cents: 30000, paid_cents: 10000 });
});

test('an A/R line and an invoice on one job add together, and a voided invoice drops out', async () => {
  const { s, job, doc } = await jobWithInvoice('both@example.com');
  await pay.finalize(s, { document_id: doc.id });
  await fstore.addAr(s, { job_id: job.id, amount: '50.00', paid: '20.00', invoice_no: 'AR-1' });
  assert.equal((await fstore.readJob(s, job.id)).totals.money.received_cents, 2000);
  assert.equal((await fstore.readJob(s, job.id)).totals.money.billed_cents, 35000);
  await q("UPDATE crm_documents SET status='void' WHERE id=?", [doc.id]);
  assert.equal((await fstore.readJob(s, job.id)).totals.money.billed_cents, 5000);
});

test('customer documents hide RankHub sign-in and sign-up; every other public page keeps them', () => {
  const layout = fs.readFileSync('views/layout-public.ejs', 'utf8');
  assert.match(layout, /isCustomerDoc[\s\S]*Create account/);
  for (const [file, view] of [['src/routes/proposals.js', 'proposal'], ['src/routes/proposals.js', 'change-order'], ['src/routes/documents.js', 'document'], ['src/routes/pay-public.js', 'pay'], ['src/routes/field-work-order-share.js', 'work-order'], ['src/field/doc-signing.js', 'sign']]) {
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(src.includes(`reply.view('public/${view}.ejs', { customerDoc: true,`), `${view} must pass customerDoc`);
  }
  assert.ok(!fs.readFileSync('src/app.js', 'utf8').includes("public/landing.ejs', { customerDoc"), 'the landing page keeps its links');
});

test('a tick box sits beside its label at every width', () => {
  const css = fs.readFileSync('public/app.css', 'utf8');
  assert.match(css, /\.pub-main label:has\(> input\[type=checkbox\]\) \{ flex-direction: row|\.pub-main label:has\(> input\[type=checkbox\]\) \{[^}]*flex-direction: row/);
});
