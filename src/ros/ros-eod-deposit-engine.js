/**
 * RankHub ROS — End-of-Day Cash, Check & Card Deposit Summary
 * Node 22 ESM | Zero external dependencies
 */

import { formatNullHonestMoney } from './ros-universal-schema.js';

export function buildEndOfDaySummary({ payments = [], date = null, projectId = null } = {}) {
  const safeProjectId = Number(projectId || 0) || null;
  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))
    ? String(date)
    : new Date().toISOString().slice(0, 10);

  const scoped = (Array.isArray(payments) ? payments : []).filter((p) => {
    if (safeProjectId && p?.project_id !== undefined && Number(p.project_id) !== safeProjectId) return false;
    if (p?.date && !String(p.date).startsWith(targetDate)) return false;
    return true;
  });

  const totals = { cash: 0, check: 0, card: 0, bank_transfer: 0, other: 0 };
  for (const p of scoped) {
    const m = String(p.method || 'other').toLowerCase();
    const amt = Number(p.amount_cents) || 0;
    if (Object.prototype.hasOwnProperty.call(totals, m)) totals[m] += amt;
    else totals.other += amt;
  }

  const bankDepositCents = totals.cash + totals.check;
  const grandTotalCents = Object.values(totals).reduce((a, b) => a + b, 0);

  return {
    project_id: safeProjectId,
    date: targetDate,
    payment_count: scoped.length,
    bank_deposit_cents: bankDepositCents,
    bank_deposit_display: formatNullHonestMoney(bankDepositCents, { emptyLabel: '$0.00' }),
    grand_total_cents: grandTotalCents,
    grand_total_display: formatNullHonestMoney(grandTotalCents, { emptyLabel: '$0.00' }),
    breakdown: [
      { method: 'cash', label: 'Cash', cents: totals.cash, display: formatNullHonestMoney(totals.cash, { emptyLabel: '$0.00' }) },
      { method: 'check', label: 'Checks', cents: totals.check, display: formatNullHonestMoney(totals.check, { emptyLabel: '$0.00' }) },
      { method: 'card', label: 'Card Payments', cents: totals.card, display: formatNullHonestMoney(totals.card, { emptyLabel: '$0.00' }) },
      { method: 'bank_transfer', label: 'Bank Transfers', cents: totals.bank_transfer, display: formatNullHonestMoney(totals.bank_transfer, { emptyLabel: '$0.00' }) },
    ],
  };
}
