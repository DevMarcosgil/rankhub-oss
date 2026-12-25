// src/books/backfill.js — the one-time back-fill (spec Rollout 2: "a one-time back-fill posts every existing money
// record from an owner-chosen start date"; open question 1, default 2026-01-01). Starting it also switches the ledger
// on: books_settings.backfill_from is what src/books/hooks.js checks, so from that moment every new money write posts
// live and this run posts what came before. Idempotent: hooks skip a record that already has an entry (posted live or
// by an earlier run) and restate only a difference, so a second run posts nothing; the journal UNIQUE key backs it up.
// What it posts, each at its own date:
//   invoices issued / partial / paid with issue_date >= start, or a payment or credit dated >= start, or a balance
//   still open: the invoice, then its payments and reversals in id order, then its credit applications;
//   field_ar with invoice_date >= start (no date: created >= start) or still under-paid (amount > paid). A
//   payment-only row (insurance 'Record as payment': amount 0, paid X) or a claim credit (amount -X, paid 0) is not an
//   open item: it posts only when dated on or after the start, or it would land as A/R with no receivable behind it;
//   field_ap with invoice_date >= start or paid_at >= start; plus its payment when paid. An unpaid bill dated before
//   the start posts only when it was entered in the app (source 'app'): paid_at is set only by markApPaid, and the
//   sheet's A/P tab has no paid column, so a sheet or import row with no paid_at is no proof the bill is still open
//   (on a synced book that would post years of long-paid bills as open payables);
//   field_costs with cost_date >= start (no date: created >= start); company expenses the same by invoice_date.
//   books_mileage business trips with a deduction and trip_on >= start (Books PR 6a).
// Void and deleted invoices are skipped (they net to zero). Each record posts in its own transaction; a refused one
// (totals that do not add up, a missing account) is counted under failed with its id and message and the run goes
// on. Runs while no closing date is set; one run per book at a time (advisory lock).
import { q, one, withAdvisoryLock } from '../db.js';
import { tx, fail, activity } from '../crm/store.js';
import { appsFor } from '../entitlements.js';
import * as ledger from './ledger.js';
import * as hooks from './hooks.js';

export const DEFAULT_START = '2026-01-01';

export function lastCounts(settings) {
  if (!settings?.backfill_counts) return null;
  try { return JSON.parse(settings.backfill_counts); } catch { return null; }
}

export async function runBackfill(scope, input = {}) {
  const start = ledger.isoDate(input.from || input.backfill_from) || DEFAULT_START;
  const check = async () => {
    const cfg = await one('SELECT * FROM books_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
    if (!cfg) fail(409, 'Set up the chart of accounts first (Books › Settings)');
    const was = ledger.isoDate(cfg.backfill_from);
    if (was && was !== start) fail(409, `This book was back-filled from ${was}. The start date is fixed once chosen; run it again from ${was} to post anything missing.`);
    if (cfg.closing_date) fail(409, `The books have a closing date (${ledger.isoDate(cfg.closing_date)}). Clear it on Books › Close, run the back-fill, then close again.`);
  };
  await check(); // fail fast, before waiting on the lock
  const lock = await withAdvisoryLock(`books-backfill:${scope.projectId}`, async () => {
    await check(); // again under the lock: a run that finished while this one waited may have fixed the start date
    await q('UPDATE books_settings SET backfill_from=? WHERE project_id=? AND workspace_id=? AND backfill_from IS NULL', [start, scope.projectId, scope.workspaceId]);
    const counts = { from: start, posted: 0, skipped: 0, failed: 0, by_kind: {}, failures: [] };
    const step = async (kind, id, fn) => {
      const k = counts.by_kind[kind] || (counts.by_kind[kind] = { posted: 0, skipped: 0, failed: 0 });
      try {
        const r = await tx((db) => fn(db));
        if (r && r.id) { counts.posted++; k.posted++; } else { counts.skipped++; k.skipped++; }
      } catch (e) {
        if (!e.crm) throw e;
        counts.failed++; k.failed++;
        if (counts.failures.length < 50) counts.failures.push({ kind, id: Number(id), message: e.message });
      }
    };
    const W = [scope.workspaceId, scope.projectId];
    const invoices = await q(`SELECT d.id FROM crm_documents d WHERE d.workspace_id=? AND d.project_id=? AND d.kind='invoice' AND d.status IN ('issued','partial','paid')
      AND (d.issue_date >= ? OR d.total_cents - d.paid_cents - d.credited_cents > 0
        OR EXISTS (SELECT 1 FROM crm_manual_payments p WHERE p.document_id=d.id AND p.received_on >= ?)
        OR EXISTS (SELECT 1 FROM crm_credit_applications a WHERE a.invoice_id=d.id AND a.created_at >= ?)) ORDER BY d.issue_date, d.id`, [...W, start, start, start]);
    for (const { id } of invoices) {
      await step('invoice', id, (db) => hooks.invoiceIssued(db, scope, id));
      const pays = await q('SELECT id, reversal_of, received_on FROM crm_manual_payments WHERE document_id=? AND workspace_id=? ORDER BY id', [id, scope.workspaceId]);
      for (const p of pays) {
        if (p.reversal_of == null) await step('payment', p.id, (db) => hooks.paymentRecorded(db, scope, p.id));
        else await step('payment', p.id, (db) => hooks.paymentReversed(db, scope, Number(p.reversal_of), { date: p.received_on }));
      }
      const apps = await q('SELECT id FROM crm_credit_applications WHERE invoice_id=? AND workspace_id=? ORDER BY id', [id, scope.workspaceId]);
      for (const a of apps) await step('credit', a.id, (db) => hooks.creditApplied(db, scope, a.id));
    }
    const ars = await q('SELECT id FROM field_ar WHERE workspace_id=? AND project_id=? AND (invoice_date >= ? OR (invoice_date IS NULL AND created_at >= ?) OR amount_cents > COALESCE(paid_cents,0)) ORDER BY id', [...W, start, start]);
    for (const r of ars) await step('ar', r.id, (db) => hooks.arPosted(db, scope, r.id));
    const aps = await q("SELECT id, paid_at FROM field_ap WHERE workspace_id=? AND project_id=? AND (invoice_date >= ? OR (invoice_date IS NULL AND created_at >= ?) OR paid_at >= ? OR (paid_at IS NULL AND source='app')) ORDER BY id", [...W, start, start, start]);
    for (const r of aps) {
      await step('bill', r.id, (db) => hooks.billEntered(db, scope, r.id));
      if (r.paid_at != null) await step('bill_payment', r.id, (db) => hooks.billPaid(db, scope, r.id));
    }
    const costs = await q('SELECT id FROM field_costs WHERE workspace_id=? AND project_id=? AND (cost_date >= ? OR (cost_date IS NULL AND created_at >= ?)) ORDER BY id', [...W, start, start]);
    for (const r of costs) await step('cost', r.id, (db) => hooks.costPosted(db, scope, r.id));
    const exps = await q('SELECT id FROM field_company_expenses WHERE workspace_id=? AND project_id=? AND (invoice_date >= ? OR (invoice_date IS NULL AND created_at >= ?)) ORDER BY id', [...W, start, start]);
    for (const r of exps) await step('expense', r.id, (db) => hooks.companyExpense(db, scope, r.id));
    const trips = await q('SELECT id FROM books_mileage WHERE workspace_id=? AND project_id=? AND business=1 AND deduction_cents > 0 AND trip_on >= ? ORDER BY trip_on, id', [...W, start]);
    for (const r of trips) await step('mileage', r.id, (db) => hooks.mileagePosted(db, scope, r.id));
    await q('UPDATE books_settings SET backfilled_at=NOW(3), backfill_counts=? WHERE project_id=?', [JSON.stringify(counts), scope.projectId]);
    await tx((db) => activity(db, scope, 'books.backfill', null, `from ${start}: ${counts.posted} posted, ${counts.skipped} already posted, ${counts.failed} refused`));
    return counts;
  }, { waitSeconds: 1 });
  if (!lock.acquired) fail(409, 'A back-fill is already running for this book');
  return lock.value;
}

// Owner action (books.close). Posts field_ar rows that have no live ar / ar_payment entry. Idempotent: a second run
// finds nothing. It does not start the ledger, change the start date, or run on its own.
export async function repostFieldAr(scope) {
  const cfg = await one('SELECT * FROM books_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  if (!cfg) fail(409, 'Set up the chart of accounts first (Books › Settings)');
  if (!cfg.backfill_from) fail(409, 'Start the ledger first (Books › Settings, Back-fill). This does not start it.');
  if (!(await appsFor(scope.workspaceId)).has('books')) fail(409, 'Books is off for this workspace, so a job A/R line cannot post.');
  const lock = await withAdvisoryLock(`books-ar-repost:${scope.projectId}`, async () => {
    const rows = await q(`SELECT a.id FROM field_ar a
      JOIN field_jobs j ON j.id=a.job_id AND j.workspace_id=a.workspace_id AND j.deleted_at IS NULL
      WHERE a.workspace_id=? AND a.project_id=?
        AND NOT EXISTS (
          SELECT 1 FROM books_journal bj
          WHERE bj.workspace_id=a.workspace_id AND bj.project_id=a.project_id
            AND bj.source_id=a.id AND bj.source_kind IN ('ar', 'ar_payment')
            AND bj.reversal_of_id=0 AND bj.locked=0
        )
      ORDER BY a.id`, [scope.workspaceId, scope.projectId]);
    const counts = { found: rows.length, posted: 0, skipped: 0, failed: 0, failures: [] };
    for (const r of rows) {
      try {
        const out = await tx((db) => hooks.arPosted(db, scope, r.id));
        if (out && out.id) counts.posted++;
        else counts.skipped++;
      } catch (e) {
        if (!e.crm) throw e;
        counts.failed++;
        if (counts.failures.length < 50) counts.failures.push({ id: Number(r.id), message: e.message });
      }
    }
    await tx((db) => activity(db, scope, 'books.ar.repost', null, `${counts.posted} job A/R lines posted, ${counts.skipped} unchanged, ${counts.failed} refused`));
    return counts;
  }, { waitSeconds: 1 });
  if (!lock.acquired) fail(409, 'A job A/R repost is already running for this book');
  return lock.value;
}
