// test/r13-field.invoices.test.js — round 13 track 4: recurring invoice DRAFTS from a maintenance plan (GHL #30).
// Drafts only: status 'draft', no number issued, zero outbound transport calls (no fetch, no mail, no SMS, no message
// row), integer-cent totals, money.edit to set the lines and to approve, idempotent per (plan, invoice date).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const plans = await import('../src/field/plans.js');

let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

// Every table a send would touch; each must stay empty.
async function outboundRows() {
  const tables = (await q("SELECT table_name AS t FROM information_schema.tables WHERE table_schema=DATABASE() AND (table_name LIKE '%message%' OR table_name LIKE '%outbox%' OR table_name LIKE '%email_send%' OR table_name LIKE '%sms%' OR table_name LIKE 'crm_conversation%')")).map(r => r.t || r.TABLE_NAME);
  const out = {};
  for (const tb of tables) { if (tb === 'field_sync_outbox') continue; out[tb] = Number((await one(`SELECT COUNT(*) AS n FROM \`${tb}\``)).n); }
  return out;
}

test('recurring invoice drafts: draft status, cents totals, zero outbound calls, idempotent, money.edit to set and approve', async () => {
  const t = await H.tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Ivy Invoice', customer_email: 'ivy@example.com', address: '5 Fake St, Testville, KY' });
  const today = new Date().toISOString().slice(0, 10);
  const plan = await t.must('plans', { action: 'create-plan', job_id: job.id, name: 'Facility upkeep', rrule: 'FREQ=MONTHLY', start_date: today, visit_time: '09:00', horizon_weeks: '4' });

  // Spy on every outbound transport: fetch (HTTP, webhooks, SMS/email APIs) must never be called.
  const realFetch = globalThis.fetch; let fetches = 0;
  globalThis.fetch = async (...a) => { fetches++; return realFetch(...a); };
  const before = await outboundRows();
  try {
    // A crew lead (money.view, no money.edit) cannot set lines or approve.
    const lead = await H.withRole(t, 'lead@example.com', ['jobs.view', 'jobs.edit', 'money.view']);
    const denied = await lead.act('plans', { action: 'set-invoice', plan_id: plan.id, invoice_rrule: 'FREQ=WEEKLY', line_description_0: 'Visit', line_quantity_0: '1', line_price_0: '100' });
    assert.equal(denied.statusCode, 403);
    assert.match(denied.json().error, /money\.edit/);

    // The owner (money.edit): two lines, 1.5 x $33.33 (half-up to $50.00) + 2 x $125.00 = $300.00, weekly.
    const set = await t.must('plans', { action: 'set-invoice', plan_id: plan.id, invoice_rrule: 'FREQ=WEEKLY', invoice_title: 'Weekly service', invoice_due_days: '15',
      line_description_0: 'Inspection', line_quantity_0: '1.5', line_price_0: '33.33', line_description_1: 'Gutter clean', line_quantity_1: '2', line_price_1: '125.00' });
    assert.equal(set.total_cents, 30000);
    assert.ok(set.generated.invoices >= 1, 'drafts made up to the lead days ahead');
    const drafts = await q('SELECT i.*, d.status, d.kind, d.total_cents AS doc_total, d.subtotal_cents, d.number, d.issue_date, d.due_date, d.field_job_id, d.contact_id FROM field_plan_invoices i JOIN crm_documents d ON d.id=i.document_id WHERE i.plan_id=? ORDER BY i.occurrence_date', [plan.id]);
    assert.equal(drafts.length, set.generated.invoices);
    for (const d of drafts) {
      assert.equal(d.kind, 'invoice');
      assert.equal(d.status, 'draft', 'never issued');
      assert.ok(!d.number, 'no invoice number (numbers are given on issue)');
      assert.equal(Number(d.doc_total), 30000, 'total in integer cents');
      assert.equal(Number(d.subtotal_cents), 30000);
      assert.equal(Number(d.total_cents), 30000);
      assert.equal(Number(d.field_job_id), job.id);
      const issue = d.issue_date instanceof Date ? d.issue_date.toISOString().slice(0, 10) : String(d.issue_date).slice(0, 10);
      const due = d.due_date instanceof Date ? d.due_date.toISOString().slice(0, 10) : String(d.due_date).slice(0, 10);
      assert.equal((Date.parse(due) - Date.parse(issue)) / 86400000, 15, 'due in 15 days');
    }
    const lines = await q('SELECT * FROM crm_document_lines WHERE document_id=? ORDER BY position', [drafts[0].document_id]);
    assert.deepEqual(lines.map(l => [l.description, Number(l.quantity_milli), Number(l.unit_price_cents), Number(l.line_total_cents)]), [['Inspection', 1500, 3333, 5000], ['Gutter clean', 2000, 12500, 25000]]);

    // Idempotent: generating again (and the worker) makes no second draft for the same date.
    const n = drafts.length;
    await plans.generatePlan({ workspaceId: t.workspaceId, projectId: t.projectId, userId: null }, plan.id);
    await plans.runPlans({});
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_plan_invoices WHERE plan_id=?', [plan.id])).n), n);
    assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_documents WHERE kind='invoice' AND field_job_id=?", [job.id])).n), n);

    // Approve: money.edit only; the document stays a draft.
    const inv = drafts[0];
    assert.equal((await lead.act('plans', { action: 'approve-invoice', invoice_id: inv.id })).statusCode, 403);
    await t.must('plans', { action: 'approve-invoice', invoice_id: inv.id });
    const approved = await one('SELECT i.approved_at, i.approved_by, d.status FROM field_plan_invoices i JOIN crm_documents d ON d.id=i.document_id WHERE i.id=?', [inv.id]);
    assert.ok(approved.approved_at);
    assert.equal(Number(approved.approved_by), t.userId);
    assert.equal(approved.status, 'draft', 'approval does not issue or send');

    // The page: money.view sees totals; the Job Log never carries the amount.
    const page = await t.read('plans', `&plan=${plan.id}`);
    assert.equal(page.extra.plan.invoice_total_cents, 30000);
    assert.ok(page.extra.plan.invoices.every(i => i.status === 'draft' && i.total_cents === 30000));
    const log = (await q("SELECT said FROM field_log WHERE job_id=? AND kind='plan'", [job.id])).map(r => r.said).join('\n');
    assert.match(log, /Recurring invoice draft made for \d{4}-\d{2}-\d{2} from plan "Facility upkeep" \(draft, not sent\)/);
    assert.doesNotMatch(log, /\$|300/);
  } finally { globalThis.fetch = realFetch; }
  assert.equal(fetches, 0, 'zero outbound HTTP calls');
  assert.deepEqual(await outboundRows(), before, 'no message, outbox, email or SMS row was written');
});

test('invoice lines are refused without a rule-able plan setup; a job without a customer makes no draft and retries', async () => {
  const t = await H.tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Nate Nocustomer', address: '6 Fake St' });
  const today = new Date().toISOString().slice(0, 10);
  const plan = await t.must('plans', { action: 'create-plan', job_id: job.id, name: 'P', rrule: 'FREQ=WEEKLY', start_date: today, visit_time: '09:00', horizon_weeks: '1' });
  const none = await t.act('plans', { action: 'set-invoice', plan_id: plan.id, invoice_rrule: 'FREQ=WEEKLY' });
  assert.equal(none.statusCode, 400, 'a rule with no lines is refused');
  assert.match(none.json().error, /at least one invoice line/);
  const negative = await t.act('plans', { action: 'set-invoice', plan_id: plan.id, invoice_rrule: 'FREQ=WEEKLY', line_description_0: 'X', line_price_0: '-5' });
  assert.equal(negative.statusCode, 400);
  // Detach the customer: generation records nothing and leaves no half-made claim behind.
  await q('UPDATE field_jobs SET contact_id=NULL WHERE id=?', [job.id]);
  const r = await t.must('plans', { action: 'set-invoice', plan_id: plan.id, invoice_rrule: 'FREQ=WEEKLY', line_description_0: 'Visit', line_price_0: '80' });
  assert.equal(r.generated.invoices, 0);
  assert.ok(r.generated.errors.some(e => /no customer/.test(e)));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_plan_invoices WHERE plan_id=?', [plan.id])).n), 0, 'claims rolled back for the next run');
});
