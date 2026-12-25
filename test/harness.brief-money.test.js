// Stage 0 money fix — cross-surface equality: the Brief's open A/R must equal the books
// open-items tie-out (src/books/open-items.js listOpenItems), which unions Job A/R lines
// (field_ar) with issued invoices. The shape that exposed the bug: the whole
// open A/R sits in two Job A/R lines; invoice documents are drafts + one paid,
// so an invoice-documents-only count publishes $0. This test seeds exactly that shape.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_brief_money
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const B = await import('../src/harness/brief.js');
const OI = await import('../src/books/open-items.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `bm-${seq}@example.com`, password: 'longenough123', workspaceName: `BM Co ${seq}`, plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'BM Roofing', `bm-${seq}.example`]);
  return { workspaceId, userId, projectId: Number(p.insertId) };
}

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('brief open A/R equals the books open-items tie-out when all A/R sits in Job A/R lines', async () => {
  const t = await tenant();
  const job = await q("INSERT INTO field_jobs (workspace_id, project_id, job_code, status, company) VALUES (?,?,?,'In Progress','Example Bank')", [t.workspaceId, t.projectId, '26-85-sample']);
  const jobId = Number(job.insertId);
  // The fixture shape: two unpaid Job A/R lines, $1,200.00 + $300.00 = $1,500.00.
  await q('INSERT INTO field_ar (workspace_id, project_id, job_id, invoice_no, invoice_date, amount_cents, paid_cents) VALUES (?,?,?,?,?,?,0)', [t.workspaceId, t.projectId, jobId, 'AR-1', '2026-09-21', 120000]);
  await q('INSERT INTO field_ar (workspace_id, project_id, job_id, invoice_no, invoice_date, amount_cents, paid_cents) VALUES (?,?,?,?,?,?,0)', [t.workspaceId, t.projectId, jobId, 'AR-2', '2026-10-14', 30000]);
  // Invoice documents: a draft (never sent — out of A/R by design) and one paid in full.
  const contact = await q('INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, 'Pat Customer']);
  const contactId = Number(contact.insertId);
  await q("INSERT INTO crm_documents (workspace_id, project_id, contact_id, kind, status, total_cents, paid_cents, public_token) VALUES (?,?,?, 'invoice','draft', 930000, 0, ?)", [t.workspaceId, t.projectId, contactId, `bmd${seq}`]);
  await q("INSERT INTO crm_documents (workspace_id, project_id, contact_id, kind, status, total_cents, paid_cents, public_token) VALUES (?,?,?, 'invoice','paid', 50000, 50000, ?)", [t.workspaceId, t.projectId, contactId, `bmp${seq}`]);

  const scope = { workspaceId: t.workspaceId, projectId: t.projectId };
  const items = await OI.listOpenItems(scope, 'ar');
  assert.equal(items.tie.open_cents, 150000, 'seed sanity: the tie-out itself reads $1,500');
  assert.equal(items.rows.length, 2, 'seed sanity: two open receivable rows');

  const brief = await B.assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth: {} });
  assert.equal(brief.state.money.open_ar_cents, items.tie.open_cents, 'Brief A/R must equal the open-items tie-out, not the invoice-documents count');
  assert.equal(brief.state.money.open_ar_cents, 150000);
  assert.equal(brief.state.money.open_invoice_count, items.rows.length, 'the Brief count must count every open receivable item, Job A/R lines included');
  assert.ok(brief.header.includes('$1,500 open A/R'), `header publishes the reconciled total: ${brief.header}`);
});

test('brief open A/R stays 0 when the ledger is empty (control)', async () => {
  const t = await tenant();
  const scope = { workspaceId: t.workspaceId, projectId: t.projectId };
  const items = await OI.listOpenItems(scope, 'ar');
  assert.equal(items.tie.open_cents, 0);
  const brief = await B.assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth: {} });
  assert.equal(brief.state.money.open_ar_cents, 0);
  assert.equal(brief.state.money.open_invoice_count, 0);
});
