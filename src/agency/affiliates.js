// Affiliate program (GHL-831, 832; migration 305): two tiers plus a split between the affiliate who brought the account and
// the one who brought its upgrade. The agency sets every percent; with none set no commission accrues (RankHub ships no
// default rates). Accrual works from the RECORDED subscription price; paying an affiliate is the agency's own business, so
// 'paid' is a mark the agency sets by hand, not a transfer.
import { q, one } from '../db.js';
import { ownSub } from './core.js';
import { monthlyCents } from './saas.js';
import { fail, cleanText, pct, positiveInt, randomToken, sha256, periodOf, validPeriod } from './util.js';

export async function getProgram(agencyId) {
  return (await one('SELECT enabled, tier1_pct, tier2_pct, upgrade_split_pct FROM affiliate_programs WHERE workspace_id = ?', [Number(agencyId)])) || { enabled: 0, tier1_pct: null, tier2_pct: null, upgrade_split_pct: null };
}
export async function saveProgram(agencyId, input) {
  const v = {
    enabled: input.enabled === true || input.enabled === '1' || input.enabled === 1 ? 1 : 0,
    tier1_pct: pct(input.tier1_pct, { label: 'Tier 1 percent', max: 100, allowNull: true }),
    tier2_pct: pct(input.tier2_pct, { label: 'Tier 2 percent', max: 100, allowNull: true }),
    upgrade_split_pct: pct(input.upgrade_split_pct, { label: 'Upgrade split percent', max: 100, allowNull: true }),
  };
  await q('INSERT INTO affiliate_programs (workspace_id, enabled, tier1_pct, tier2_pct, upgrade_split_pct) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), tier1_pct = VALUES(tier1_pct), tier2_pct = VALUES(tier2_pct), upgrade_split_pct = VALUES(upgrade_split_pct)', [Number(agencyId), v.enabled, v.tier1_pct, v.tier2_pct, v.upgrade_split_pct]);
  return v;
}

const CODE = /^[A-Z0-9-]{3,24}$/;
function newCode() { return randomToken('', 6).replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 8).padEnd(6, 'X'); }

export async function addAffiliate(agencyId, { name, email = '', code, parent_affiliate_id = null }) {
  const nm = cleanText(name, 120, { required: true, label: 'Name' });
  const em = cleanText(email, 191);
  if (em && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) fail(400, 'Email is not valid.');
  const cd = (code ? String(code).trim().toUpperCase() : newCode());
  if (!CODE.test(cd)) fail(400, 'Code must be 3 to 24 letters, numbers or dashes.');
  let parent = null;
  if (parent_affiliate_id) {
    parent = await one("SELECT id FROM affiliates WHERE id = ? AND workspace_id = ? AND status = 'active'", [positiveInt(parent_affiliate_id, 'Parent affiliate'), Number(agencyId)]);
    if (!parent) fail(404, 'Parent affiliate not found.', 'not_found');
  }
  if (await one('SELECT id FROM affiliates WHERE workspace_id = ? AND code = ?', [Number(agencyId), cd])) fail(409, 'That code is already in use.', 'conflict');
  const portal = randomToken(`rha_${Number(agencyId)}.`, 32);
  const r = await q('INSERT INTO affiliates (workspace_id, name, email, code, parent_affiliate_id, portal_hash) VALUES (?,?,?,?,?,?)', [Number(agencyId), nm, em, cd, parent ? parent.id : null, sha256(portal)]);
  return { id: r.insertId, code: cd, portal_token: portal };
}

/** A new portal link; the old one stops working at once. Shown once. */
export async function resetPortal(agencyId, affiliateId) {
  const portal = randomToken(`rha_${Number(agencyId)}.`, 32);
  const r = await q('UPDATE affiliates SET portal_hash = ? WHERE id = ? AND workspace_id = ?', [sha256(portal), positiveInt(affiliateId, 'Affiliate'), Number(agencyId)]);
  if (!r.affectedRows) fail(404, 'Affiliate not found.', 'not_found');
  return { portal_token: portal };
}

export async function setAffiliateStatus(agencyId, affiliateId, status) {
  if (!['active', 'paused'].includes(status)) fail(400, 'Status must be active or paused.');
  const r = await q('UPDATE affiliates SET status = ? WHERE id = ? AND workspace_id = ?', [status, positiveInt(affiliateId, 'Affiliate'), Number(agencyId)]);
  if (!r.affectedRows) fail(404, 'Affiliate not found.', 'not_found');
  return { ok: true };
}

async function ownAffiliate(agencyId, id) {
  const a = await one('SELECT id, parent_affiliate_id, status FROM affiliates WHERE id = ? AND workspace_id = ?', [positiveInt(id, 'Affiliate'), Number(agencyId)]);
  if (!a) fail(404, 'Affiliate not found.', 'not_found');
  return a;
}

/** Ties a sub-account to the affiliate who brought it. One referral per account; changing it keeps the earlier accruals as they were. */
export async function recordReferral(agencyId, subId, affiliateId, upgradeAffiliateId = null) {
  const sub = await ownSub(agencyId, subId);
  const a = await ownAffiliate(agencyId, affiliateId);
  const up = upgradeAffiliateId ? await ownAffiliate(agencyId, upgradeAffiliateId) : null;
  await q('INSERT INTO affiliate_referrals (workspace_id, sub_workspace_id, referrer_id, upgrade_referrer_id) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE referrer_id = VALUES(referrer_id), upgrade_referrer_id = VALUES(upgrade_referrer_id)', [Number(agencyId), sub.id, a.id, up ? up.id : null]);
  return { ok: true };
}

/** Pure: the commission lines for one referral and month. amount = whole cents, rounded half up. */
export function computeCommissions({ baseCents, program, referrerId, parentId = null, upgradeId = null }) {
  const base = Number(baseCents) || 0;
  const t1 = Number(program?.tier1_pct) || 0; const t2 = Number(program?.tier2_pct) || 0; const split = Number(program?.upgrade_split_pct) || 0;
  const lines = [];
  const money = (p) => Math.round((base * p) / 100);
  if (!Number(program?.enabled) || base <= 0) return lines;
  if (t1 > 0 && referrerId) {
    const total = money(t1);
    if (upgradeId && split > 0 && upgradeId !== referrerId) {
      const upAmount = Math.round((total * split) / 100);
      lines.push({ affiliateId: upgradeId, tier: 1, role: 'upgrade', pct: Math.round(t1 * split) / 100, amountCents: upAmount });
      lines.push({ affiliateId: referrerId, tier: 1, role: 'referrer', pct: Math.round(t1 * (100 - split)) / 100, amountCents: total - upAmount });
    } else lines.push({ affiliateId: referrerId, tier: 1, role: 'referrer', pct: t1, amountCents: total });
  }
  if (t2 > 0 && parentId) lines.push({ affiliateId: parentId, tier: 2, role: 'referrer', pct: t2, amountCents: money(t2) });
  return lines.filter((l) => l.amountCents > 0);
}

/** Accrues a month for every referral of this agency whose account has an active recorded plan. Safe to run twice. */
export async function accrue(agencyId, period = periodOf()) {
  const per = validPeriod(period);
  const program = await getProgram(agencyId);
  const refs = await q("SELECT r.id, r.referrer_id, r.upgrade_referrer_id, a.parent_affiliate_id, s.special_price_cents, p.price_cents, p.interval_months FROM affiliate_referrals r JOIN affiliates a ON a.id = r.referrer_id AND a.workspace_id = r.workspace_id AND a.status = 'active' JOIN saas_subscriptions s ON s.sub_workspace_id = r.sub_workspace_id AND s.workspace_id = r.workspace_id AND s.status = 'active' JOIN saas_plans p ON p.id = s.plan_id AND p.workspace_id = s.workspace_id WHERE r.workspace_id = ? LIMIT 5000", [Number(agencyId)]);
  let written = 0;
  for (const r of refs) {
    const base = monthlyCents(r.special_price_cents ?? r.price_cents, r.interval_months);
    for (const l of computeCommissions({ baseCents: base, program, referrerId: r.referrer_id, parentId: r.parent_affiliate_id, upgradeId: r.upgrade_referrer_id })) {
      // The payee must be an active affiliate of this agency.
      const payee = await one("SELECT id FROM affiliates WHERE id = ? AND workspace_id = ? AND status = 'active'", [l.affiliateId, Number(agencyId)]);
      if (!payee) continue;
      await q("INSERT INTO affiliate_commissions (workspace_id, referral_id, affiliate_id, tier, role, period, base_cents, pct, amount_cents) VALUES (?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE base_cents = IF(status = 'accrued', VALUES(base_cents), base_cents), pct = IF(status = 'accrued', VALUES(pct), pct), amount_cents = IF(status = 'accrued', VALUES(amount_cents), amount_cents)", [Number(agencyId), r.id, l.affiliateId, l.tier, l.role, per, base, l.pct, l.amountCents]);
      written++;
    }
  }
  return { period: per, lines: written };
}

export async function markPaid(agencyId, ids) {
  const list = [...new Set((Array.isArray(ids) ? ids : String(ids || '').split(',')).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 500);
  if (!list.length) fail(400, 'Pick at least one line.');
  const r = await q("UPDATE affiliate_commissions SET status = 'paid' WHERE workspace_id = ? AND status = 'accrued' AND id IN (?)", [Number(agencyId), list]);
  return { paid: r.affectedRows };
}

export async function affiliateDashboard(agencyId, period = periodOf()) {
  const per = validPeriod(period);
  const aff = await q("SELECT a.id, a.name, a.email, a.code, a.status, a.parent_affiliate_id, (SELECT COUNT(*) FROM affiliate_referrals r WHERE r.referrer_id = a.id AND r.workspace_id = a.workspace_id) AS referrals, COALESCE((SELECT SUM(c.amount_cents) FROM affiliate_commissions c WHERE c.affiliate_id = a.id AND c.workspace_id = a.workspace_id AND c.period = ?), 0) AS month_cents, COALESCE((SELECT SUM(c.amount_cents) FROM affiliate_commissions c WHERE c.affiliate_id = a.id AND c.workspace_id = a.workspace_id AND c.status = 'accrued'), 0) AS owed_cents, COALESCE((SELECT SUM(c.amount_cents) FROM affiliate_commissions c WHERE c.affiliate_id = a.id AND c.workspace_id = a.workspace_id AND c.status = 'paid'), 0) AS paid_cents FROM affiliates a WHERE a.workspace_id = ? ORDER BY a.name LIMIT 500", [per, Number(agencyId)]);
  const lines = await q("SELECT c.id, c.affiliate_id, a.name AS affiliate, c.tier, c.role, c.period, c.base_cents, c.pct, c.amount_cents, c.status FROM affiliate_commissions c JOIN affiliates a ON a.id = c.affiliate_id AND a.workspace_id = c.workspace_id WHERE c.workspace_id = ? AND c.period = ? ORDER BY a.name, c.tier LIMIT 1000", [Number(agencyId), per]);
  return { period: per, program: await getProgram(agencyId), affiliates: aff, lines, owed_cents: aff.reduce((s, a) => s + Number(a.owed_cents), 0) };
}

const PORTAL = /^rha_(\d{1,12})\.[A-Za-z0-9_-]{43}$/;
/** The affiliate's own read-only page. The token is the credential; it shows counts and their own commissions, no account names. */
export async function portalData(token) {
  const m = PORTAL.exec(String(token || ''));
  if (!m) return null;
  const a = await one("SELECT a.id, a.workspace_id, a.name, a.code FROM affiliates a WHERE a.workspace_id = ? AND a.portal_hash = ? AND a.status = 'active'", [Number(m[1]), sha256(token)]);
  if (!a) return null;
  const referrals = Number((await one('SELECT COUNT(*) AS n FROM affiliate_referrals WHERE referrer_id = ? AND workspace_id = ?', [a.id, a.workspace_id]))?.n || 0);
  const lines = await q('SELECT period, tier, role, amount_cents, status FROM affiliate_commissions WHERE affiliate_id = ? AND workspace_id = ? ORDER BY period DESC, tier LIMIT 200', [a.id, a.workspace_id]);
  const brand = await one('SELECT brand_name FROM agency_brand WHERE workspace_id = ?', [a.workspace_id]);
  return { name: a.name, code: a.code, agency: brand?.brand_name || '', referrals, lines, owed_cents: lines.filter((l) => l.status === 'accrued').reduce((s, l) => s + Number(l.amount_cents), 0), paid_cents: lines.filter((l) => l.status === 'paid').reduce((s, l) => s + Number(l.amount_cents), 0) };
}
