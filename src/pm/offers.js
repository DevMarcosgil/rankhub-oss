// src/pm/offers.js — realty lane 248: buyer offers on a listing, the side-by-side comparison and the per-listing net sheet
// inputs (migration 248). An offer belongs to a property (and optionally to the CRM deal on it, the crm_opportunities.property_id
// link of migration 240). Money is integer cents; the net sheet math is src/pm/net-sheet.js and uses only numbers the agent
// typed for the listing. Marking an offer accepted can move the linked CRM deal, only through crm/store.moveOpportunity
// (its own transaction, after the offer's commit). Nothing is sent. Money gate: listOffers({ money: false }) returns no
// amount of any kind (the tool layer passes the viewer's money.view); the activity lines never carry an amount.
import { q, one } from '../db.js';
import { fail, str, idOf, activity, moveOpportunity, dealVisibilitySql } from '../crm/store.js';
import { retryTx, centsOf, dateOf, fmtDate } from '../field/store.js';
import { requirePropertyAccess, propertyFilterSql } from './access.js';
import { netSheet, bestNetId, TRANSFER_MODES } from './net-sheet.js';

export const FINANCING = ['cash', 'conventional', 'fha', 'va', 'usda', 'other'];
export const FINANCING_LABELS = { cash: 'Cash', conventional: 'Conventional', fha: 'FHA', va: 'VA', usda: 'USDA', other: 'Other' };
export const OFFER_STATUSES = ['received', 'countered', 'accepted', 'rejected', 'withdrawn'];
export const STATUS_LABELS = { received: 'Received', countered: 'Countered', accepted: 'Accepted', rejected: 'Rejected', withdrawn: 'Withdrawn' };
const MOVES = { received: ['countered', 'accepted', 'rejected', 'withdrawn'], countered: ['accepted', 'rejected', 'withdrawn'], accepted: ['withdrawn'], rejected: [], withdrawn: [] };
const W = (s) => [s.workspaceId, s.projectId];
const blank = (v) => v == null || String(v).trim() === '';
// Every money-valued field of an offer row, so the money gate nulls them in one place.
export const OFFER_MONEY = ['price_cents', 'earnest_cents', 'down_payment_cents', 'concessions_cents', 'warranty_cents', 'appraisal_gap_cents'];

export function pctToBps(v, label = 'Percent') {
  if (blank(v)) return null;
  const raw = String(v).trim().replace(/%$/, '');
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(raw)) fail(400, `${label} must be a percent like 6 or 5.5 (up to two decimals)`);
  const [i, f = ''] = raw.split('.');
  const bps = Number(i) * 100 + Number((f + '00').slice(0, 2));
  if (bps > 10000) fail(400, `${label} cannot be over 100%`);
  return bps;
}

async function liveProperty(scope, id) {
  const pid = idOf(id, 'Property');
  await requirePropertyAccess(scope, pid);
  const p = await one('SELECT id, name, archived_at FROM pm_properties WHERE id=? AND workspace_id=? AND project_id=?', [pid, ...W(scope)]);
  if (!p) fail(404, 'Property not found');
  if (p.archived_at) fail(409, 'This property is archived. Restore it first.');
  return { id: Number(p.id), name: p.name };
}
// The CRM deal an offer may point at: on this property, in this project, one the viewer may see. 0 = no deal.
async function dealOf(scope, propertyId, id) {
  if (blank(id)) return 0;
  const vis = await dealVisibilitySql(scope, 'o');
  const d = await one(`SELECT o.id FROM crm_opportunities o WHERE o.id=? AND o.workspace_id=? AND o.project_id=? AND o.property_id=? AND o.archived_at IS NULL${vis.sql}`, [idOf(id, 'CRM deal'), ...W(scope), propertyId, ...vis.args]);
  if (!d) fail(404, 'CRM deal not found on this property');
  return Number(d.id);
}

function parseOffer(input) {
  const price = centsOf(input.price, 'Price');
  if (!price) fail(400, 'Enter the offer price');
  const financing = blank(input.financing) ? 'conventional' : String(input.financing).trim().toLowerCase();
  if (!FINANCING.includes(financing)) fail(400, `Financing must be one of: ${FINANCING.join(', ')}`);
  let days = null;
  if (!blank(input.inspection_days)) {
    days = Number(String(input.inspection_days).trim());
    if (!Number.isInteger(days) || days < 0 || days > 120) fail(400, 'Inspection days must be a whole number from 0 to 120');
  }
  const down = centsOf(input.down_payment, 'Down payment') ?? 0;
  if (financing !== 'cash' && down > price) fail(400, 'The down payment cannot be more than the price');
  return {
    buyer_name: str(input.buyer_name, { max: 120, min: 1, label: 'Buyer' }), agent_name: str(input.agent_name, { max: 120, label: "Buyer's agent" }),
    price_cents: price, earnest_cents: centsOf(input.earnest, 'Earnest money') ?? 0, financing, down_payment_cents: financing === 'cash' ? 0 : down,
    concessions_cents: centsOf(input.concessions, 'Seller concessions') ?? 0, warranty_cents: centsOf(input.warranty, 'Home warranty') ?? 0,
    appraisal_gap_cents: centsOf(input.appraisal_gap, 'Appraisal gap coverage') ?? 0, inspection_days: days, closing_on: dateOf(input.closing_on, 'Closing date'),
    possession: str(input.possession, { max: 160, label: 'Possession' }), contingencies: str(input.contingencies, { max: 2000, label: 'Contingencies' }), notes: str(input.notes, { max: 2000, label: 'Notes' }),
  };
}
const COLS = ['buyer_name', 'agent_name', 'price_cents', 'earnest_cents', 'financing', 'down_payment_cents', 'concessions_cents', 'warranty_cents', 'appraisal_gap_cents', 'inspection_days', 'closing_on', 'possession', 'contingencies', 'notes'];

export async function addOffer(scope, input = {}) {
  const p = await liveProperty(scope, input.property_id);
  const o = parseOffer(input);
  const deal = await dealOf(scope, p.id, input.opportunity_id);
  return retryTx(async (db) => {
    const r = await db.run(`INSERT INTO rf_offers (workspace_id, project_id, property_id, opportunity_id, ${COLS.join(', ')}, created_by) VALUES (?,?,?,?,${COLS.map(() => '?').join(',')},?)`,
      [...W(scope), p.id, deal, ...COLS.map((c) => o[c]), scope.userId ?? null]);
    await activity(db, scope, 'pm.offer.added', r.insertId, `${o.buyer_name} on ${p.name}`);
    return { id: Number(r.insertId), property_id: p.id };
  });
}

async function lockOffer(db, scope, id) {
  const row = await db.get('SELECT * FROM rf_offers WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL FOR UPDATE', [idOf(id, 'Offer'), ...W(scope)]);
  if (!row) fail(404, 'Offer not found');
  await requirePropertyAccess(scope, row.property_id, 'Offer not found');
  return row;
}

export async function updateOffer(scope, input = {}) {
  const o = parseOffer(input);
  return retryTx(async (db) => {
    const row = await lockOffer(db, scope, input.offer_id);
    if (!['received', 'countered'].includes(row.status)) fail(409, `A ${row.status} offer can no longer be edited`);
    const deal = blank(input.opportunity_id) ? Number(row.opportunity_id) : await dealOf(scope, Number(row.property_id), input.opportunity_id);
    await db.run(`UPDATE rf_offers SET opportunity_id=?, ${COLS.map((c) => `${c}=?`).join(', ')}, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?`, [deal, ...COLS.map((c) => o[c]), row.id, ...W(scope)]);
    await activity(db, scope, 'pm.offer.updated', row.id, o.buyer_name);
    return { id: Number(row.id), property_id: Number(row.property_id) };
  });
}

// received -> countered | accepted | rejected | withdrawn, countered -> accepted | rejected | withdrawn, accepted -> withdrawn.
// One accepted offer per property at a time. input.stage_id (optional, accept only) moves the linked CRM deal to that stage
// through crm/store.moveOpportunity after the offer's own commit; a refused move leaves the offer accepted and says why.
export async function setOfferStatus(scope, input = {}) {
  const status = String(input.status ?? '').trim().toLowerCase();
  if (!OFFER_STATUSES.includes(status) || status === 'received') fail(400, 'Mark an offer countered, accepted, rejected or withdrawn');
  const r = await retryTx(async (db) => {
    const row = await lockOffer(db, scope, input.offer_id);
    if (!MOVES[row.status].includes(status)) fail(409, `A ${row.status} offer cannot be marked ${status}`);
    if (status === 'accepted') {
      const other = await db.get("SELECT id FROM rf_offers WHERE workspace_id=? AND project_id=? AND property_id=? AND status='accepted' AND archived_at IS NULL AND id<>? LIMIT 1", [...W(scope), row.property_id, row.id]);
      if (other) fail(409, 'Another offer on this property is already accepted. Mark it withdrawn or rejected first.');
    }
    await db.run('UPDATE rf_offers SET status=?, decided_at=NOW(3), revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [status, row.id, ...W(scope)]);
    await activity(db, scope, `pm.offer.${status}`, row.id, `${row.buyer_name}${status === 'accepted' && row.opportunity_id ? `; CRM deal #${row.opportunity_id}` : ''}`);
    return { id: Number(row.id), property_id: Number(row.property_id), status, opportunity_id: Number(row.opportunity_id) };
  });
  if (status === 'accepted' && r.opportunity_id && !blank(input.stage_id)) {
    try {
      const deal = await one('SELECT id, stage_id FROM crm_opportunities WHERE id=? AND workspace_id=? AND project_id=? AND property_id=?', [r.opportunity_id, ...W(scope), r.property_id]);
      if (!deal) fail(404, 'The linked CRM deal is gone');
      await moveOpportunity(scope, { opportunity_id: deal.id, stage_id: input.stage_id, expected_stage_id: deal.stage_id });
      r.deal_moved = true;
    } catch (e) { if (!e.crm) throw e; r.deal_moved = false; r.deal_error = e.message; }
  }
  return r;
}

export async function archiveOffer(scope, input = {}) {
  return retryTx(async (db) => {
    const row = await lockOffer(db, scope, input.offer_id);
    if (row.status === 'accepted') fail(409, 'Withdraw an accepted offer before archiving it');
    await db.run('UPDATE rf_offers SET archived_at=NOW(3), revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [row.id, ...W(scope)]);
    await activity(db, scope, 'pm.offer.archived', row.id, row.buyer_name);
    return { id: Number(row.id), property_id: Number(row.property_id) };
  });
}

// ---------- the listing's net sheet inputs ----------
export async function saveSheet(scope, input = {}) {
  const p = await liveProperty(scope, input.property_id);
  const mode = blank(input.transfer_tax_mode) ? 'none' : String(input.transfer_tax_mode).trim().toLowerCase();
  if (!TRANSFER_MODES.includes(mode)) fail(400, `Transfer tax must be one of: ${TRANSFER_MODES.join(', ')}`);
  const rate = pctToBps(input.transfer_tax_pct, 'Transfer tax rate');
  if (mode === 'rate' && rate == null) fail(400, 'Type the transfer tax rate, or pick another transfer tax option');
  const other = centsOf(input.other, 'Other cost');
  const v = [pctToBps(input.commission_pct, 'Commission'), centsOf(input.closing_costs, 'Closing costs'), centsOf(input.payoff, 'Payoff'), other, other == null ? '' : str(input.other_label, { max: 80, label: 'Other cost label' }), mode, mode === 'rate' ? rate : null];
  return retryTx(async (db) => {
    await db.run(`INSERT INTO rf_offer_sheets (workspace_id, project_id, property_id, commission_bps, closing_costs_cents, payoff_cents, other_cents, other_label, transfer_tax_mode, transfer_tax_bps, updated_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE commission_bps=VALUES(commission_bps), closing_costs_cents=VALUES(closing_costs_cents), payoff_cents=VALUES(payoff_cents), other_cents=VALUES(other_cents),
      other_label=VALUES(other_label), transfer_tax_mode=VALUES(transfer_tax_mode), transfer_tax_bps=VALUES(transfer_tax_bps), updated_by=VALUES(updated_by)`, [...W(scope), p.id, ...v, scope.userId ?? null]);
    await activity(db, scope, 'pm.offer_sheet.saved', p.id, p.name);
    return { property_id: p.id };
  });
}
// The sheet is all money (commission, costs, payoff): a caller must say the viewer has money.view or it reads as null.
export async function readSheet(scope, propertyId, { money = false } = {}) {
  const pid = idOf(propertyId, 'Property');
  await requirePropertyAccess(scope, pid);
  if (!money) return null;
  const s = await one('SELECT * FROM rf_offer_sheets WHERE workspace_id=? AND project_id=? AND property_id=?', [...W(scope), pid]);
  return s ? { ...s, commission_bps: s.commission_bps == null ? null : Number(s.commission_bps), transfer_tax_bps: s.transfer_tax_bps == null ? null : Number(s.transfer_tax_bps) } : null;
}

// ---------- reads ----------
const rowOut = (r) => ({
  id: Number(r.id), property_id: Number(r.property_id), opportunity_id: Number(r.opportunity_id) || null, buyer_name: r.buyer_name, agent_name: r.agent_name,
  price_cents: Number(r.price_cents), earnest_cents: Number(r.earnest_cents), financing: r.financing, financing_label: FINANCING_LABELS[r.financing] || r.financing,
  down_payment_cents: Number(r.down_payment_cents), concessions_cents: Number(r.concessions_cents), warranty_cents: Number(r.warranty_cents), appraisal_gap_cents: Number(r.appraisal_gap_cents),
  inspection_days: r.inspection_days == null ? null : Number(r.inspection_days), closing_on: fmtDate(r.closing_on), possession: r.possession || '', contingencies: r.contingencies || '', notes: r.notes || '',
  status: r.status, status_label: STATUS_LABELS[r.status] || r.status, decided_at: r.decided_at || null, created_at: r.created_at,
});
// The comparison for one property. money=false returns every amount as null and no net sheet (the viewer lacks money.view).
export async function listOffers(scope, input = {}, { money = true } = {}) {
  const pid = idOf(input.property_id, 'Property');
  await requirePropertyAccess(scope, pid);
  const prop = await one('SELECT id, name, state FROM pm_properties WHERE id=? AND workspace_id=? AND project_id=?', [pid, ...W(scope)]);
  if (!prop) fail(404, 'Property not found');
  const rows = (await q('SELECT * FROM rf_offers WHERE workspace_id=? AND project_id=? AND property_id=? AND archived_at IS NULL ORDER BY id LIMIT 200', [...W(scope), pid])).map(rowOut);
  let sheet = money ? await readSheet(scope, pid, { money: true }) : null;
  // Marcos 2026-10-17: a Kentucky property with no saved sheet starts with the KRS 142.050 transfer tax on. The agent can
  // switch it off or change it per listing by saving the sheet (a saved sheet is always used as saved).
  if (money && !sheet && String(prop.state || '').toUpperCase() === 'KY') sheet = { transfer_tax_mode: 'krs_142_050', default_applied: true, commission_bps: null, closing_costs_cents: null, payoff_cents: null, other_cents: null, other_label: '', transfer_tax_bps: null };
  let best = null;
  for (const r of rows) {
    if (money) r.net = netSheet(r, sheet);
    else { for (const k of OFFER_MONEY) r[k] = null; r.net = null; }
  }
  if (money) best = bestNetId(rows);
  return { property: { id: Number(prop.id), name: prop.name, state: prop.state || '' }, offers: rows, sheet, best_net_id: best, money };
}
// The stages of the pipeline a linked CRM deal sits in, for the "move the deal" choice on accept. [] when there is no deal.
export async function stagesForDeal(scope, opportunityId) {
  if (!Number(opportunityId)) return [];
  const d = await one('SELECT s.pipeline_id, o.stage_id FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id WHERE o.id=? AND o.workspace_id=? AND o.project_id=?', [Number(opportunityId), ...W(scope)]);
  if (!d) return [];
  const rows = await q('SELECT id, name FROM crm_stages WHERE pipeline_id=? AND workspace_id=? ORDER BY position, id', [d.pipeline_id, scope.workspaceId]);
  return rows.map((r) => ({ id: Number(r.id), name: r.name, current: Number(r.id) === Number(d.stage_id) }));
}
// Properties with offers, for the page's picker and counts. Respects the listed-properties restriction.
export async function offerCounts(scope) {
  const pf = await propertyFilterSql(scope, 'o.property_id');
  return q(`SELECT o.property_id, COUNT(*) AS n, SUM(o.status IN ('received','countered')) AS open_n, SUM(o.status='accepted') AS accepted_n FROM rf_offers o
    WHERE o.workspace_id=? AND o.project_id=? AND o.archived_at IS NULL${pf.sql} GROUP BY o.property_id`, [...W(scope), ...pf.args]);
}
