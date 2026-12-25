// src/books/form1099.js — Books PR 6a: the 1099 year totals (spec "Routes and screens" /books/1099: "Year totals per
// track_1099 vendor, card payments excluded, the year's threshold line"; Decision 7a; "Owner only: ... 1099 export").
// What counts: money that left a bank or cash account of the book for a vendor's bill in the calendar year, read from the
// live ledger: the [both] bank-account line of each bill_payment (a job bill paid), expense_payment (a company expense
// paid after its invoice date) and expense entry (a company expense paid on entry), credit minus debit, so a refunded
// vendor credit nets off. A payment marked unpaid, restated or removed from Books has no live entry and drops out.
// Card payments are left out: paid from a card account (a liability, src/books/bank-accounts.js:71) or marked paid by
// card. They are shown beside the total, never in it. The vendor of a payment is its line's vendor tag, else the bill
// row's vendor_id (entries posted before Books PR 5 carry no tag). Nothing is filed or sent: this is a worksheet.
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';
import * as vendors from './vendors.js';

const big = (v) => (v == null || v === '' ? 0n : typeof v === 'bigint' ? v : BigInt(String(v).split('.')[0]));
const W = (s) => [s.workspaceId, s.projectId];

export function yearIn(v) {
  const s = String(v ?? '').trim();
  if (!s) return Number(new Date().toISOString().slice(0, 4));
  if (!/^\d{4}$/.test(s) || Number(s) < 2000 || Number(s) > 2100) fail(400, 'Year looks like 2026');
  return Number(s);
}

const CARD = "(a.type='liability' OR COALESCE(ap.paid_method, e.paid_method, '')='card')";
const PAYMENTS = `SELECT COALESCE(l.vendor_id, ap.vendor_id, e.vendor_id) AS vid,
    SUM(CASE WHEN ${CARD} THEN 0 ELSE l.credit_cents - l.debit_cents END) AS paid_cents,
    SUM(CASE WHEN ${CARD} THEN l.credit_cents - l.debit_cents ELSE 0 END) AS card_cents,
    COUNT(DISTINCT CASE WHEN ${CARD} THEN NULL ELSE j.id END) AS payments
  FROM books_journal j
  JOIN books_journal_lines l ON l.journal_id=j.id
  JOIN books_accounts a ON a.id=l.account_id AND a.project_id=j.project_id
  LEFT JOIN field_ap ap ON j.source_kind='bill_payment' AND ap.id=j.source_id AND ap.project_id=j.project_id
  LEFT JOIN field_company_expenses e ON j.source_kind IN ('expense','expense_payment') AND e.id=j.source_id AND e.project_id=j.project_id
  WHERE j.workspace_id=? AND j.project_id=? AND j.reversal_of_id=0 AND j.locked=0
    AND j.source_kind IN ('bill_payment','expense','expense_payment') AND l.basis='both' AND a.is_bank=1
    AND j.entry_date >= ? AND j.entry_date <= ?
  GROUP BY COALESCE(l.vendor_id, ap.vendor_id, e.vendor_id)`;

export async function summary(scope, { year } = {}) {
  const y = yearIn(year);
  const th = vendors.thresholdFor(y);
  const cfg = await one('SELECT backfill_from FROM books_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  const by = new Map();
  for (const p of await q(PAYMENTS, [...W(scope), `${y}-01-01`, `${y}-12-31`])) {
    if (p.vid != null) by.set(Number(p.vid), { paid: big(p.paid_cents), card: big(p.card_cents), payments: Number(p.payments) });
  }
  const list = await q(`SELECT v.*, ${vendors.W9_LIVE} AS w9_live FROM books_vendors v WHERE v.workspace_id=? AND v.project_id=? ORDER BY v.name`, W(scope));
  const rows = []; const untracked = [];
  for (const v of list) {
    const p = by.get(Number(v.id)) || { paid: 0n, card: 0n, payments: 0 };
    const base = { vendor_id: Number(v.id), name: v.name, company: v.company, address: v.address, paid_cents: Number(p.paid), card_cents: Number(p.card), payments: p.payments, reportable: p.paid >= th.cents };
    if (Number(v.track_1099)) {
      if (v.archived_at != null && p.paid === 0n && p.card === 0n) continue;
      rows.push({ ...base, tax_id_last4: v.tax_id_last4 || '', w9_document_id: Number(v.w9_document_id) || null, w9: vendors.w9OnFile(v) }); // a W-9 in Trash is not on file
    } else if (p.paid >= th.cents) untracked.push(base);
  }
  const sum = (k) => rows.reduce((s, r) => s + BigInt(r[k]), 0n);
  return {
    year: y, threshold: { ...th, cents: Number(th.cents) }, live: !!cfg?.backfill_from, rows, untracked,
    totals: { vendors: rows.length, reportable: rows.filter((r) => r.reportable).length, missing_w9: rows.filter((r) => !r.w9).length, paid_cents: Number(sum('paid_cents')), card_cents: Number(sum('card_cents')) },
  };
}
