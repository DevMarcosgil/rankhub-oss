// test/books-fixture.js — the seeded book the Books PR 3 report tests share. Not a test file (the runner's glob is
// test/*.test.js). Same records as seeded() in test/books-reports.test.js, with the invoice due 2026-02-15:
//   Job for Ann Lee (price 5,000). Invoice to Bob Roe: 2,000 + 6% tax = 2,120, issued 2026-02-01, due 2026-02-15;
//   payment 1,000 received 2026-02-15. Job cost 2026-02-10: materials 300, sub labor 200. Bill ABC Supply 450 dated
//   2026-02-12, paid 2026-03-01. Field A/R 700, paid 700, dated 2026-03-05. Back-fill start 2026-01-01.
// Accrual 2026: income 2,700 (4000), COGS 950 (5000 Job Materials 750, 5100 Subcontractors 200), net income 1,750.
// Cash 2026: income 1,643.40 (943.40 of the payment is income, 56.60 is tax; plus the paid field A/R 700), COGS 950,
// net income 693.40. The book's accounting_basis stays at its default (cash); tests pass ?basis= explicitly.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createBrowser } from './helpers.js';

const { q } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { tx, createContactTx } = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const fstore = await import('../src/field/store.js');
const charts = await import('../src/books/charts.js');

export const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });

// An empty, started book (chart seeded, back-fill date set), nothing posted.
export async function emptyBook(app, email, { chart = 'contractor' } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['books'], { source: 'owner' });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Book', `${email.split('@')[0]}.example`])).insertId);
  const s = { workspaceId, projectId, userId };
  await tx((db) => charts.seedChart(db, s, chart));
  await q("UPDATE books_settings SET backfill_from='2026-01-01' WHERE project_id=?", [projectId]);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/books/${tool}?format=json&project=${projectId}${extra}`;
  return {
    s, projectId, workspaceId, userId, b, url,
    read: async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); },
  };
}

export async function seedBook(app, email) {
  const t = await emptyBook(app, email);
  const { s, b, projectId } = t;
  const jobId = Number((await b.post(`/field/board?format=json&project=${projectId}`, { action: 'create', customer_name: 'Ann Lee', price: '5000' })).json().result.id);
  assert.ok(jobId > 0, 'job created');
  const contact = await createContactTx(s, { name: 'Bob Roe' });
  const d = await pay.createDocument(s, { kind: 'invoice', contact_id: contact.id });
  await pay.addLine(s, { document_id: d.id, description: 'Roof', quantity: '1', unit_price: '2000', taxable: '1' });
  await q('UPDATE crm_documents SET tax_rate_bp=600, issue_date=?, due_date=? WHERE id=?', ['2026-02-01', '2026-02-15', d.id]);
  await tx(async (db) => pay.recompute(db, await db.get('SELECT * FROM crm_documents WHERE id=?', [d.id])));
  await pay.finalize(s, { document_id: d.id });
  await pay.recordPayment(s, { document_id: d.id, amount: '1000', method: 'check', received_on: '2026-02-15', request_key: randomUUID() });
  await fstore.addCost(s, { job_id: jobId, materials: '300', sub_labor: '200', cost_date: '2026-02-10' });
  const ap = await fstore.addAp(s, { job_id: jobId, supplier: 'ABC Supply', amount: '450', invoice_date: '2026-02-12' });
  await fstore.markApPaid(s, { id: ap.id, paid_at: '2026-03-01' });
  await fstore.addAr(s, { job_id: jobId, amount: '700', paid: '700', invoice_date: '2026-03-05' });
  return { ...t, jobId, contactId: Number(contact.id), docId: Number(d.id), apId: Number(ap.id) };
}
