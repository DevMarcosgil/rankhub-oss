// src/books/diligence-room.js — Track 1: Exit / PE Diligence Room (Sell pillar)
// Extends Books ledger, vendor compliance, and recurring contracts into a clean,
// read-only diligence packet built strictly from stored records (zero invented figures).

import { q } from '../db.js';
import { fail } from '../crm/store.js';

/**
 * Computes top-1, top-5, and top-10 customer revenue concentration from stored invoices.
 */
export function computeCustomerConcentration(invoices = []) {
  const byCustomer = new Map();
  let totalCents = 0;

  for (const inv of invoices || []) {
    const amt = Math.max(0, Math.round(Number(inv.paid_cents ?? inv.total_cents ?? 0)));
    if (amt <= 0) continue;
    const key = String(inv.customer_id ?? inv.customer_name ?? 'unknown');
    const name = String(inv.customer_name || `Customer #${key}`);
    const cur = byCustomer.get(key) || { customer_key: key, customer_name: name, revenue_cents: 0 };
    cur.revenue_cents += amt;
    byCustomer.set(key, cur);
    totalCents += amt;
  }

  const ranked = [...byCustomer.values()]
    .sort((a, b) => b.revenue_cents - a.revenue_cents)
    .map((c) => ({
      ...c,
      share_pct: totalCents > 0 ? Math.round((c.revenue_cents / totalCents) * 1000) / 10 : 0,
    }));

  const sumTop = (n) => ranked.slice(0, n).reduce((s, c) => s + c.revenue_cents, 0);
  const pct = (part) => (totalCents > 0 ? Math.round((part / totalCents) * 1000) / 10 : 0);

  const top1Pct = pct(sumTop(1));
  const top5Pct = pct(sumTop(5));
  const top10Pct = pct(sumTop(10));

  return {
    total_revenue_cents: totalCents,
    customer_count: ranked.length,
    top1_pct: top1Pct,
    top5_pct: top5Pct,
    top10_pct: top10Pct,
    concentration_risk: top1Pct >= 25 ? 'high' : top1Pct >= 15 ? 'moderate' : 'low',
    top_customers: ranked.slice(0, 10),
  };
}

/**
 * Summarizes stored recurring maintenance / service contracts (MRR & ARR).
 */
export function computeRecurringRevenueSummary(contracts = []) {
  let activeCount = 0;
  let mrrCents = 0;

  for (const c of contracts || []) {
    const status = String(c.status || 'active').toLowerCase();
    if (status !== 'active') continue;
    const amt = Math.max(0, Math.round(Number(c.amount_cents || 0)));
    const cadence = String(c.cadence || 'monthly').toLowerCase();
    activeCount += 1;
    if (cadence === 'annual' || cadence === 'yearly') mrrCents += Math.round(amt / 12);
    else if (cadence === 'quarterly') mrrCents += Math.round(amt / 3);
    else mrrCents += amt;
  }

  return {
    active_contracts: activeCount,
    mrr_cents: mrrCents,
    arr_cents: mrrCents * 12,
  };
}

/**
 * Evaluates stored Books vendor COI / W-9 / license compliance status.
 */
export function computeVendorComplianceScore(vendors = [], { now = new Date() } = {}) {
  const nowMs = now.getTime();
  let total = 0;
  let compliant = 0;
  const gaps = [];

  for (const v of vendors || []) {
    total += 1;
    const hasW9 = Boolean(v.has_w9);
    const coiExp = v.coi_expires_at ? new Date(v.coi_expires_at).getTime() : NaN;
    const coiValid = Number.isFinite(coiExp) && coiExp > nowMs;

    if (hasW9 && coiValid) {
      compliant += 1;
    } else {
      gaps.push({
        vendor_id: v.id ?? null,
        vendor_name: String(v.name || 'Vendor'),
        missing_w9: !hasW9,
        coi_expired_or_missing: !coiValid,
      });
    }
  }

  return {
    total_vendors: total,
    compliant_vendors: compliant,
    compliance_pct: total > 0 ? Math.round((compliant / total) * 1000) / 10 : 100,
    gaps,
  };
}

/**
 * Builds a complete, read-only Exit / PE Diligence Packet from stored Books & Field data.
 */
export function buildDiligencePacket({
  pnlYears = [],
  arOpenCents = 0,
  apOpenCents = 0,
  invoices = [],
  contracts = [],
  assets = [],
  vendors = [],
  sops = [],
  now = new Date(),
} = {}) {
  const concentration = computeCustomerConcentration(invoices);
  const recurring = computeRecurringRevenueSummary(contracts);
  const vendorCompliance = computeVendorComplianceScore(vendors, { now });

  const checks = [
    { key: 'pnl_history', label: '2+ years of Books P&L history', passed: (pnlYears || []).length >= 2, action: 'Reconcile prior-year Books ledger periods' },
    { key: 'concentration', label: 'No single customer >= 25% of revenue', passed: concentration.top1_pct < 25 && concentration.customer_count > 0, action: 'Diversify top-account revenue concentration' },
    { key: 'recurring_book', label: 'Documented recurring maintenance book', passed: recurring.active_contracts > 0, action: 'Convert repeat accounts into recurring service agreements' },
    { key: 'vendor_compliance', label: '100% vendor W-9 & current COI on file', passed: vendorCompliance.gaps.length === 0, action: `Collect missing W-9/COI for ${vendorCompliance.gaps.length} vendor(s)` },
    { key: 'asset_register', label: 'Fleet & equipment asset register populated', passed: (assets || []).length > 0, action: 'Add vehicles and major tools to Books Assets' },
    { key: 'sop_index', label: 'Core SOP / operations handbook indexed', passed: (sops || []).length >= 3, action: 'Document at least 3 core operating SOPs' },
  ];

  const passedCount = checks.filter((c) => c.passed).length;
  const readinessScore = Math.round((passedCount / checks.length) * 100);

  return {
    generated_at: now.toISOString(),
    readiness_score: readinessScore,
    pnl_years: pnlYears,
    ar_open_cents: Math.max(0, Math.round(Number(arOpenCents || 0))),
    ap_open_cents: Math.max(0, Math.round(Number(apOpenCents || 0))),
    concentration,
    recurring,
    vendor_compliance: vendorCompliance,
    assets_count: (assets || []).length,
    sops_count: (sops || []).length,
    checks,
    open_actions: checks.filter((c) => !c.passed).map((c) => c.action),
  };
}

export async function saveDiligenceSnapshot(scope, packet, { label = 'Exit Diligence Snapshot' } = {}) {
  const { workspaceId, projectId, userId = null } = scope || {};
  if (!workspaceId || !projectId) fail(400, 'Workspace and project scope are required');
  await q(
    `INSERT INTO books_diligence_snapshots (workspace_id, project_id, label, readiness_score, snapshot_json, created_by)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [workspaceId, projectId, String(label).slice(0, 160), Number(packet.readiness_score || 0), JSON.stringify(packet), userId],
  );
  return { saved: true, readiness_score: Number(packet.readiness_score || 0) };
}
