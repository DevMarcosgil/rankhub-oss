// src/pm/owner-statements.js — Track 3: PM Owner Statements & Trust Reconciliation
// Extends Books ledger (Law 2 & 3 — never a separate accounting silo).

import { visibleBuilding } from './operations-access.js';
import { q } from '../db.js';
import { fail } from '../crm/store.js';

function cents(value,signed=false) {
  if (!Number.isSafeInteger(value) || (!signed && value<0)) fail(400,'Use whole cents within the supported range.');
  return value;
}
const validDate=s=>typeof s==='string' && /^[1-9]\d{3}-\d{2}-\d{2}$/.test(s) &&
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0,10)===s;

// An owner draw is a recorded event. A suggested distribution does not lower
// the statement balance and an absent bank figure cannot certify a match.
export function buildOwnerStatement({
  propertyId,propertyName='',periodStart,periodEnd,openingBalanceCents=0,
  ledgerEntries=[],managementFeePct=0,reserveHoldCents=0,actualTrustBalanceCents=null,actualDrawCents=0,
}={}) {
  if (!validDate(periodStart) || !validDate(periodEnd) || periodStart>periodEnd)
    fail(400,'Choose a valid start and end date in order.');
  const opening=cents(openingBalanceCents,true);
  const reserve=cents(reserveHoldCents);
  const feePct=managementFeePct;
  if (typeof feePct!=='number' || feePct>50 || !/^\d+(?:\.\d{1,2})?$/.test(String(feePct)))
    fail(400,'Use a management fee from 0 to 50 percent with up to two decimals.');
  if (!Array.isArray(ledgerEntries)) fail(400,'Provide a list of ledger entries.');
  let rentCollected=0,otherIncome=0,expenses=0;
  for(const e of ledgerEntries) {
    const kind=String(e?.kind||'').toLowerCase();
    const expense=['expense','repair','utility'].includes(kind);
    const value=cents(e?.amount_cents,expense);
    if(kind==='rent') rentCollected=cents(rentCollected+value);
    else if(['income','fee_income'].includes(kind)) otherIncome=cents(otherIncome+value);
    else if(expense) expenses=cents(expenses+Math.abs(value));
    else fail(400,'Use a supported rent, income or expense entry.');
  }
  const managementFee=Number((BigInt(rentCollected)*BigInt(Math.round(feePct*100))+5000n)/10000n);
  const netAvailable=cents(cents(cents(cents(opening+rentCollected,true)+otherIncome,true)-expenses,true)-managementFee,true);
  const suggestedDraw=Math.max(0,netAvailable-reserve);
  const ownerDraw=cents(actualDrawCents);
  const expectedClosing=cents(netAvailable-ownerDraw,true);
  const actualClosing=actualTrustBalanceCents==null?null:cents(actualTrustBalanceCents,true);
  const trustVarianceCents=actualClosing===null?null:cents(actualClosing-expectedClosing,true);

  return {
    property_id: Number(propertyId || 0),
    property_name: String(propertyName || ''),
    period_start: String(periodStart || ''),
    period_end: String(periodEnd || ''),
    opening_balance_cents: opening,
    rent_collected_cents: rentCollected,
    other_income_cents: otherIncome,
    expenses_cents: expenses,
    management_fee_pct: feePct,
    management_fee_cents: managementFee,
    reserve_hold_cents: reserve,
    suggested_draw_cents: suggestedDraw,
    owner_draw_cents: ownerDraw,
    actual_trust_balance_cents: actualClosing,
    closing_balance_cents: expectedClosing,
    trust_variance_cents: trustVarianceCents,
    trust_reconciled: trustVarianceCents === 0,
  };
}

/**
 * Flags active leases expiring within `windowDays` (default 90 days) into 30/60/90 buckets.
 */
export function buildLeaseRenewalQueue(leases = [], { windowDays = 90, now = new Date() } = {}) {
  const nowMs = now.getTime();
  const dayMs = 86_400_000;
  const items = [];

  for (const l of leases || []) {
    if (!l || !validDate(l.end_date) || String(l.status || 'active').toLowerCase() !== 'active') continue;
    const endMs = l.end_date ? new Date(l.end_date).getTime() : NaN;
    if (!Number.isFinite(endMs)) continue;
    const daysLeft = Math.ceil((endMs - nowMs) / dayMs);
    if (daysLeft <= windowDays) {
      const bucket = daysLeft < 0 ? 'expired' : daysLeft <= 30 ? '0_30_days' : daysLeft <= 60 ? '31_60_days' : '61_90_days';
      items.push({
        lease_id: l.id ?? null,
        property_name: String(l.property_name || ''),
        unit_label: String(l.unit_label || ''),
        tenant_name: String(l.tenant_name || ''),
        end_date: String(l.end_date),
        days_left: daysLeft,
        bucket,
        recommended_action: daysLeft <= 30 ? 'Send renewal offer or notice to vacate draft' : 'Prepare renewal terms draft',
      });
    }
  }

  items.sort((a, b) => a.days_left - b.days_left);
  return { total_upcoming: items.length, items };
}

export async function saveOwnerStatement(scope, statement) {
  const { workspaceId, projectId, userId = null } = scope || {};
  if (!workspaceId || !projectId) fail(400, 'Workspace and project scope are required');
  const property=await visibleBuilding(scope,statement.property_id);
  const record={...statement,property_name:property.name};
  try {
    const saved=await q(`INSERT INTO pm_owner_statements
      (workspace_id,project_id,property_id,period_start,period_end,opening_balance_cents,rent_collected_cents,
       expenses_cents,management_fee_cents,reserve_hold_cents,owner_draw_cents,closing_balance_cents,
       trust_reconciled,statement_json,created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,[
        workspaceId,projectId,property.id,record.period_start,record.period_end,
        record.opening_balance_cents,record.rent_collected_cents,record.expenses_cents,record.management_fee_cents,
        record.reserve_hold_cents,record.owner_draw_cents,record.closing_balance_cents,record.trust_reconciled?1:0,JSON.stringify(record),userId,
      ]);
    return {...record,id:saved.insertId};
  } catch(error) {
    if (error.code==='ER_DUP_ENTRY') fail(409,'A statement already exists for that property and period. Open the saved copy to review it.');
    throw error;
  }
}
