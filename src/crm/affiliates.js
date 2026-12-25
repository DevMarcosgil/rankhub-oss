// GHL parity lane 12 (2026-10-19, migration 297), Affiliate Manager. Programs (campaigns), affiliates, tracked links, the
// leads they send, and a commission ledger. There is no payment provider: a person approves commissions and records the
// payout AFTER paying outside RankHub (check, ACH, cash, Zelle). Money is integer cents throughout.
//
// How a sale is credited: a lead an affiliate sent (a form submission that arrived through the affiliate's link, or one a person
// attributed by hand) becomes the affiliate's referral. When that customer pays an invoice (payments.postPayment), the
// affiliate's active campaigns each earn a pending commission. Reversing the payment denies the commission still pending.
// Workflows: three triggers (affiliate_created, new_affiliate_sales, affiliate_enrolled_in_campaign, lead_created) and three steps
// (add_to_affiliate_manager, update_affiliate, add_remove_from_affiliate_campaign) are wired at the bottom.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity, emailOf, createContact } from './store.js';
import { emitEvent } from './events.js';
import { hashToken, newHexToken } from '../util/token-hash.js';
import { parseCsv } from '../util/csv.js';
import * as A from './affiliate-rules.js';
import { queueMoneyMessage } from './pay-messages.js';

// W8.5: rates per affiliate, month limits and steps, level-up, manual sale, move, payout settings. Off unless CRM_AFFILIATE_W85_ENABLED=1.
export const w85On = () => config.crm?.affiliateW85 === true;
// Pay each one-time customer, not one per affiliate (main's bug). Its own flag: turning it on starts paying customers that were skipped.
export const oneTimeOn = () => config.crm?.affiliateOneTimePerCustomer === true;
const needW85 = () => { if (!w85On()) fail(404, 'This is not turned on for this server (CRM_AFFILIATE_W85_ENABLED).'); };
const today = () => new Date().toISOString().slice(0, 10);
const flag = (v) => (['1', 'true', 'on', true, 1].includes(v) ? 1 : 0);
const ids = (v) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => Number(String(x).trim())).filter((n) => Number.isSafeInteger(n) && n > 0).slice(0, 500);
const yyyymmdd = (d) => (d instanceof Date ? d.toISOString() : String(d || '')).slice(0, 10);

// ---------------------------------------------------------------- campaigns (programs)
export async function listCampaigns(scope) {
  const rows = await q(`SELECT c.*,
      (SELECT COUNT(*) FROM crm_aff_enrollments e WHERE e.campaign_id=c.id AND e.workspace_id=c.workspace_id AND e.status='active') AS affiliates,
      (SELECT COUNT(*) FROM crm_aff_commissions m WHERE m.campaign_id=c.id AND m.workspace_id=c.workspace_id AND m.kind='lead') AS leads,
      (SELECT COUNT(*) FROM crm_aff_commissions m WHERE m.campaign_id=c.id AND m.workspace_id=c.workspace_id AND m.kind='sale') AS sales,
      (SELECT COALESCE(SUM(m.amount_cents),0) FROM crm_aff_commissions m WHERE m.campaign_id=c.id AND m.workspace_id=c.workspace_id AND m.status<>'denied') AS earned_cents
    FROM crm_aff_campaigns c WHERE c.workspace_id=? AND c.project_id=? ORDER BY c.status='archived', c.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId]);
  return rows.map((c) => ({ ...c, summary: A.describe(c) }));
}
async function ownCampaign(db, scope, id, lock = false) {
  const c = await db.get(`SELECT * FROM crm_aff_campaigns WHERE id=? AND workspace_id=? AND project_id=?${lock ? ' FOR UPDATE' : ''}`, [idOf(id, 'Campaign'), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Campaign not found');
  return c;
}
const W85_KEYS = ['max_months', 'step_after_months', 'step_percent', 'level_up_campaign_id', 'level_up_after_sales'];
// The stored value of one W85 field, in the form the page sends it (a field not sent keeps this).
const storedAs = (k, cur) => {
  const v = { max_months: cur.max_months, step_after_months: cur.step_after_months, step_percent: cur.step_percent_bp == null ? null : cur.step_percent_bp / 100, level_up_campaign_id: cur.level_up_campaign_id, level_up_after_sales: cur.level_up_after_sales }[k];
  return v == null ? '' : String(v);
};
// True when following level-up targets from startId (any length) comes back to selfId: A -> B -> C -> A is a loop. The walk stops at a repeat.
async function leadsBack(get, scope, startId, selfId) {
  if (selfId == null) return false;
  const seen = new Set();
  let id = startId;
  for (let i = 0; i < 25 && id != null; i++) {
    if (Number(id) === Number(selfId)) return true;
    if (seen.has(String(id))) return false;
    seen.add(String(id));
    const row = await get('SELECT level_up_campaign_id FROM crm_aff_campaigns WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    id = row?.level_up_campaign_id ?? null;
  }
  return false;
}
async function refuseLoop(scope, targetId, selfId) {
  if (await leadsBack((sql, args) => one(sql, args), scope, targetId, selfId)) fail(400, 'That would move affiliates back to this campaign through a chain of level-ups. Pick a campaign that does not lead back to it.');
}
export async function saveCampaign(scope, input) {
  const v = A.normalizeCampaign(input, { str });
  const cols = ['name', 'event', 'commission_kind', 'percent_bp', 'flat_cents', 'recurring', 'cookie_days', 'net_days', 'landing_url', 'terms'];
  const vals = { ...v };
  // D-A5-071 (Batch P, flag on only): the campaign's second-tier rate. Not sent = unchanged on an edit, the column
  // default (NULL = no tier) on a create.
  if (config.crm.affiliateTiers && input.tier_percent !== undefined) { cols.push('tier_percent_bp'); vals.tier_percent_bp = input.tier_percent === '' || input.tier_percent == null ? null : A.percentBp(input.tier_percent, 'Tier rate'); }
  if (w85On()) { // W8.5 fields are written only when the flag is on
    const cur = input.campaign_id ? await one('SELECT * FROM crm_aff_campaigns WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.campaign_id, 'Campaign'), scope.workspaceId, scope.projectId]) : null;
    if (input.campaign_id && !cur) fail(404, 'Campaign not found');
    const merged = { ...input };
    if (cur) for (const k of W85_KEYS) if (input[k] === undefined) merged[k] = storedAs(k, cur); // not sent = unchanged
    const lim = A.normalizeLimits(merged, v);
    Object.assign(vals, { max_months: lim.max_months, step_after_months: lim.step_after_months, step_percent_bp: lim.step_percent_bp, level_up_after_sales: lim.level_up_after_sales, level_up_campaign_id: null });
    cols.push('max_months', 'step_after_months', 'step_percent_bp', 'level_up_after_sales', 'level_up_campaign_id');
    if (lim.level_up_after_sales !== null) {
      const target = merged.level_up_campaign_id !== '' && merged.level_up_campaign_id != null ? idOf(merged.level_up_campaign_id, 'Level-up campaign') : null;
      if (!target) fail(400, 'Choose the campaign an affiliate moves up to');
      if (cur && Number(target) === Number(cur.id)) fail(400, 'A campaign cannot move affiliates to itself');
      const t = await q("SELECT id FROM crm_aff_campaigns WHERE id=? AND workspace_id=? AND project_id=? AND status='active'", [target, scope.workspaceId, scope.projectId]);
      if (!t.length) fail(400, 'The campaign to move up to must be an active campaign of this project');
      await refuseLoop(scope, target, cur ? cur.id : null);
      vals.level_up_campaign_id = target;
    }
  }
  const args = cols.map((c) => vals[c]);
  if (input.campaign_id) {
    const r = await q(`UPDATE crm_aff_campaigns SET ${cols.map((c) => `${c}=?`).join(', ')} WHERE id=? AND workspace_id=? AND project_id=?`, [...args, idOf(input.campaign_id, 'Campaign'), scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'Campaign not found');
    return { id: Number(input.campaign_id) };
  }
  const r = await q(`INSERT INTO crm_aff_campaigns (workspace_id, project_id, created_by, ${cols.join(', ')}) VALUES (?,?,?,${cols.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, scope.userId ?? null, ...args]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'affiliate.campaign_created',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, r.insertId, v.name]);
  return { id: Number(r.insertId) };
}
export async function setCampaignStatus(scope, input) {
  const status = A.CAMPAIGN_STATUSES.includes(input.status) ? input.status : fail(400, 'Status is active, paused or archived');
  const r = await q('UPDATE crm_aff_campaigns SET status=? WHERE id=? AND workspace_id=? AND project_id=?', [status, idOf(input.campaign_id, 'Campaign'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Campaign not found');
  return { status };
}

// ---------------------------------------------------------------- affiliates
async function ownAffiliate(db, scope, id, lock = false) {
  const a = await db.get(`SELECT * FROM crm_affiliates WHERE id=? AND workspace_id=? AND project_id=?${lock ? ' FOR UPDATE' : ''}`, [idOf(id, 'Affiliate'), scope.workspaceId, scope.projectId]);
  if (!a) fail(404, 'Affiliate not found');
  return a;
}
// An affiliate for this contact: the existing one, or a new one with a fresh code. created tells the caller which.
export async function ensureAffiliate(db, scope, contactId, { status = 'active' } = {}) {
  const have = await db.get('SELECT * FROM crm_affiliates WHERE project_id=? AND contact_id=? AND workspace_id=?', [scope.projectId, contactId, scope.workspaceId]);
  if (have) return { affiliate: have, created: false };
  for (let i = 0; i < 8; i++) {
    const code = A.newCode(8);
    try {
      const r = await db.run('INSERT INTO crm_affiliates (workspace_id, project_id, contact_id, code, status, created_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, contactId, code, status, scope.userId ?? null]);
      const affiliate = await db.get('SELECT * FROM crm_affiliates WHERE id=? AND workspace_id=?', [r.insertId, scope.workspaceId]);
      await activity(db, scope, 'affiliate.created', affiliate.id, `Contact ${contactId}, code ${code}`);
      await emitEvent(db, scope, 'affiliate_created', contactId, { affiliate_id: Number(affiliate.id) });
      return { affiliate, created: true };
    } catch (e) { if (e.errno !== 1062) throw e; if (await db.get('SELECT id FROM crm_affiliates WHERE project_id=? AND contact_id=?', [scope.projectId, contactId])) return ensureAffiliate(db, scope, contactId, { status }); }
  }
  return fail(500, 'Could not make a unique affiliate code. Try again.');
}
export async function setEnrollmentTx(db, scope, affiliate, campaign, mode) {
  const on = mode !== 'remove';
  const was = await db.get('SELECT status FROM crm_aff_enrollments WHERE campaign_id=? AND affiliate_id=? AND workspace_id=?', [campaign.id, affiliate.id, scope.workspaceId]);
  if (on && was?.status === 'active') return { changed: false, status: 'active' };
  if (!on && (!was || was.status !== 'active')) return { changed: false, status: was?.status || 'none' };
  await db.run(`INSERT INTO crm_aff_enrollments (campaign_id, affiliate_id, workspace_id, project_id, status) VALUES (?,?,?,?,?)
    ON DUPLICATE KEY UPDATE status=VALUES(status)`, [campaign.id, affiliate.id, scope.workspaceId, scope.projectId, on ? 'active' : 'removed']);
  // A removed enrollment keeps no per-affiliate rate: a re-add (a level-up, a move back) starts at the campaign rate. Rows removed before this fix are cleared on re-add.
  if (!on || was) await db.run('UPDATE crm_aff_enrollments SET rate_kind=NULL, rate_percent_bp=NULL, rate_flat_cents=NULL WHERE campaign_id=? AND affiliate_id=? AND workspace_id=? AND project_id=?', [campaign.id, affiliate.id, scope.workspaceId, scope.projectId]);
  await activity(db, scope, on ? 'affiliate.enrolled' : 'affiliate.removed', affiliate.id, campaign.name);
  if (on) await emitEvent(db, scope, 'affiliate_enrolled_in_campaign', affiliate.contact_id, { affiliate_id: Number(affiliate.id), campaign_id: Number(campaign.id) });
  return { changed: true, status: on ? 'active' : 'removed' };
}
// A person adds an affiliate: an existing contact, or a new contact from a name and email. The portal link is shown once.
export async function addAffiliate(scope, input) {
  const out = await tx(async (db) => {
    let contactId;
    if (input.contact_id) {
      const c = await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL', [idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]);
      if (!c) fail(404, 'Contact not found');
      contactId = Number(c.id);
    } else {
      const email = emailOf(input.email);
      if (!email) fail(400, 'Enter the contact, or a name and an email address');
      const have = await db.get('SELECT id FROM crm_contacts WHERE project_id=? AND workspace_id=? AND email=? AND merged_into_id IS NULL', [scope.projectId, scope.workspaceId, email]);
      contactId = have ? Number(have.id) : Number((await createContact(db, scope, { name: input.name, email, phone: input.phone, company: input.company, source: 'affiliate' })).id);
    }
    const { affiliate, created } = await ensureAffiliate(db, scope, contactId, { status: A.AFFILIATE_STATUSES.includes(input.status) ? input.status : 'active' });
    if (!created) fail(409, 'This contact is already an affiliate');
    const token = newHexToken();
    await db.run('UPDATE crm_affiliates SET portal_hash=? WHERE id=? AND workspace_id=? AND project_id=?', [hashToken(token), affiliate.id, scope.workspaceId, scope.projectId]);
    let enrolled = null;
    if (input.campaign_id) { const c = await ownCampaign(db, scope, input.campaign_id); await setEnrollmentTx(db, scope, affiliate, c, 'add'); enrolled = Number(c.id); }
    return { id: Number(affiliate.id), code: affiliate.code, portal_token: token, portal_url: `${config.appUrl}/affiliate/${token}`, campaign_id: enrolled };
  });
  return out;
}
export async function setAffiliateStatus(scope, input) {
  const status = A.AFFILIATE_STATUSES.includes(input.status) ? input.status : fail(400, 'Status is pending, active or blocked');
  const r = await q('UPDATE crm_affiliates SET status=? WHERE id=? AND workspace_id=? AND project_id=?', [status, idOf(input.affiliate_id, 'Affiliate'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Affiliate not found');
  return { status };
}
export async function updateAffiliate(scope, input) {
  const r = await q('UPDATE crm_affiliates SET payout_note=? WHERE id=? AND workspace_id=? AND project_id=?', [str(input.payout_note, { max: 200, label: 'Payout note' }), idOf(input.affiliate_id, 'Affiliate'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Affiliate not found');
  return { saved: true };
}
// A new private portal address; the old one stops working. Shown once.
export async function portalLink(scope, input) {
  const token = newHexToken();
  const r = await q('UPDATE crm_affiliates SET portal_hash=? WHERE id=? AND workspace_id=? AND project_id=?', [hashToken(token), idOf(input.affiliate_id, 'Affiliate'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Affiliate not found');
  return { portal_token: token, portal_url: `${config.appUrl}/affiliate/${token}` };
}
export async function setEnrollment(scope, input) {
  return tx(async (db) => {
    const a = await ownAffiliate(db, scope, input.affiliate_id, true);
    const c = await ownCampaign(db, scope, input.campaign_id);
    return setEnrollmentTx(db, scope, a, c, input.mode === 'remove' ? 'remove' : 'add');
  });
}

// ---------------------------------------------------------------- W8.5: rates per affiliate, move, manual sale, settings
// The affiliate's own rate for one campaign (D-A5-073). It replaces the campaign rate and its step for that affiliate.
export async function setEnrollmentRate(scope, input) {
  needW85();
  return tx(async (db) => {
    const a = await ownAffiliate(db, scope, input.affiliate_id, true);
    const c = await ownCampaign(db, scope, input.campaign_id);
    const r = A.overrideFor(c, input);
    const en = await db.get("SELECT status FROM crm_aff_enrollments WHERE campaign_id=? AND affiliate_id=? AND workspace_id=? AND project_id=? AND status='active' FOR UPDATE", [c.id, a.id, scope.workspaceId, scope.projectId]);
    if (!en) fail(409, 'The affiliate is not in that campaign');
    await db.run('UPDATE crm_aff_enrollments SET rate_kind=?, rate_percent_bp=?, rate_flat_cents=? WHERE campaign_id=? AND affiliate_id=? AND workspace_id=? AND project_id=?', [r.rate_kind, r.rate_percent_bp, r.rate_flat_cents, c.id, a.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'affiliate.rate', a.id, `${c.name}: ${r.rate_kind ? (r.rate_kind === 'flat' ? A.money(r.rate_flat_cents) : `${r.rate_percent_bp / 100}%`) : 'campaign rate'}`);
    return { campaign_id: Number(c.id), ...r };
  });
}
// Move an affiliate from one campaign to another (D-A5-080). Their earlier commissions stay where they were earned.
export async function moveEnrollment(scope, input) {
  needW85();
  return tx(async (db) => {
    const a = await ownAffiliate(db, scope, input.affiliate_id, true);
    const from = await ownCampaign(db, scope, input.from_campaign_id);
    const to = await ownCampaign(db, scope, input.to_campaign_id);
    if (Number(from.id) === Number(to.id)) fail(400, 'Pick a different campaign to move to');
    if (to.status !== 'active') fail(409, 'The campaign to move to is not active');
    if (!await db.get("SELECT 1 AS x FROM crm_aff_enrollments WHERE campaign_id=? AND affiliate_id=? AND workspace_id=? AND status='active'", [from.id, a.id, scope.workspaceId])) fail(409, 'The affiliate is not in that campaign');
    await setEnrollmentTx(db, scope, a, from, 'remove');
    await setEnrollmentTx(db, scope, a, to, 'add');
    // D-A5-080 (Batch P): with CRM_AFFILIATE_MOVE_OPTIONS on, moving their existing customers along is a choice
    // (ticked = the referrals pinned to the old campaign follow, as the plain move has always done); with the flag
    // off the move behaves exactly as before. The email option queues the new campaign's terms to the affiliate
    // through the guarded payment-message path - nothing is sent while sending is off.
    const moveCustomers = !config.crm.affiliateMoveOptions || flag(input.move_customers);
    if (moveCustomers) await repointReferrals(db, scope, a, from, to);
    let emailed = null;
    if (config.crm.affiliateMoveOptions && flag(input.email_affiliate)) {
      const ct = await db.get('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [a.contact_id, scope.workspaceId, scope.projectId]);
      if (ct?.email) {
        const m = await queueMoneyMessage(db, scope, ct, { channel: 'email', subject: `You moved to the ${to.name} campaign`, body: `Hi,\n\nYou have been moved to the ${to.name} campaign.\n\n${A.describe(to)}${to.terms ? `\n\nTerms: ${to.terms}` : ''}\n\nSign in to your affiliate page to see your links.` });
        emailed = m?.status || 'skipped';
      } else emailed = 'no email on file';
    }
    return { from: Number(from.id), to: Number(to.id), customers_moved: moveCustomers, emailed };
  });
}
// Move one referred customer to another affiliate (GHL-315). Future commissions go to the new affiliate; commissions already
// earned stay with the affiliate who earned them.
export async function moveReferral(scope, input) {
  needW85();
  return tx(async (db) => {
    const contactId = Number(idOf(input.contact_id, 'Customer'));
    const to = await ownAffiliate(db, scope, input.affiliate_id, true);
    if (to.status !== 'active') fail(409, 'That affiliate is not active');
    if (Number(to.contact_id) === contactId) fail(400, 'An affiliate cannot refer themselves');
    const r = await db.get('SELECT * FROM crm_aff_referrals WHERE project_id=? AND contact_id=? AND workspace_id=? FOR UPDATE', [scope.projectId, contactId, scope.workspaceId]);
    if (!r) fail(404, 'This customer has no referring affiliate to move');
    if (Number(r.affiliate_id) === Number(to.id)) fail(409, 'That affiliate already refers this customer');
    // The referral is pinned to a campaign: the new affiliate must be in it, or the customer would pay in every sale campaign they are in.
    const pin = r.campaign_id;
    if (pin && !await db.get("SELECT 1 AS x FROM crm_aff_enrollments WHERE campaign_id=? AND affiliate_id=? AND workspace_id=? AND project_id=? AND status='active'", [pin, to.id, scope.workspaceId, scope.projectId])) fail(409, 'This customer was referred into a campaign that the new affiliate is not in. Add that affiliate to the campaign first, then move the customer.');
    // A one-time campaign already paid for this customer (by any affiliate, any way) must not pay again through the new affiliate.
    if (await db.get("SELECT 1 AS x FROM crm_aff_commissions m JOIN crm_aff_campaigns c ON c.id=m.campaign_id AND c.workspace_id=m.workspace_id WHERE m.workspace_id=? AND m.project_id=? AND m.contact_id=? AND m.kind='sale' AND c.recurring<>1 LIMIT 1", [scope.workspaceId, scope.projectId, contactId])) fail(409, 'This customer already has a sale commission on a one-time campaign, so moving them would pay that campaign twice. Leave the referral where it is.');
    await db.run('UPDATE crm_aff_referrals SET affiliate_id=?, campaign_id=? WHERE id=? AND workspace_id=? AND project_id=?', [to.id, pin, r.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'affiliate.referral_moved', contactId, `Referral moved from affiliate ${r.affiliate_id} to ${to.id}`);
    return { contact_id: contactId, from: Number(r.affiliate_id), to: Number(to.id) };
  });
}
// Request keys for the hand-sale form (item 3). The server signs workspace, project, user, an expiry and a random nonce with the app
// secret (the same helper pattern as contracts.js ipHash). A key is accepted only if its signature checks, it is not expired, and it
// was issued to this workspace, project and user. The nonce becomes the commission ref_key, so a repeat of one key is refused too.
const SALE_KEY_TTL_MS = 24 * 3600 * 1000;
const saleKeyMac = (body) => crypto.createHmac('sha256', config.sessionSecret || 'dev-secret-not-for-production').update(`affiliate-sale-key:${body}`).digest('base64url');
export function issueSaleKey(scope, { now = Date.now() } = {}) {
  const body = [scope.workspaceId, scope.projectId, scope.userId ?? 0, now + SALE_KEY_TTL_MS, crypto.randomBytes(16).toString('hex')].join('.');
  return `${Buffer.from(body).toString('base64url')}.${saleKeyMac(body)}`;
}
export function verifySaleKey(key, scope, { now = Date.now() } = {}) {
  const [b64, mac] = String(key || '').split('.');
  if (!b64 || !mac || b64.length > 400 || mac.length > 64) return null;
  const body = Buffer.from(b64, 'base64url').toString('utf8');
  const want = Buffer.from(saleKeyMac(body)); const got = Buffer.from(mac);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  const [ws, pj, uid, exp, nonce] = body.split('.');
  if (Number(ws) !== Number(scope.workspaceId) || Number(pj) !== Number(scope.projectId) || Number(uid) !== Number(scope.userId ?? 0)) return null;
  if (!(Number(exp) > now) || !/^[a-f0-9]{32}$/.test(nonce || '')) return null;
  return nonce;
}
// A sale an affiliate brought in by hand (D-A5-076): a pending commission by the campaign's own rule. The same rule as a workflow step.
export async function recordSale(scope, input) {
  needW85();
  const cents = A.centsFrom(input.amount, 'Sale amount');
  if (cents < 1) fail(400, 'The sale amount must be at least $0.01');
  const contactId = Number(idOf(input.contact_id, 'Customer'));
  return tx(async (db) => {
    const a = await ownAffiliate(db, scope, input.affiliate_id, true);
    if (a.status !== 'active') fail(409, 'This affiliate is not active');
    const camp = await ownCampaign(db, scope, input.campaign_id);
    if (camp.event !== 'sale') fail(400, 'Pick a sale campaign');
    if (camp.status !== 'active') fail(409, 'That campaign is not active');
    if (!await db.get("SELECT 1 AS x FROM crm_aff_enrollments WHERE campaign_id=? AND affiliate_id=? AND workspace_id=? AND status='active'", [camp.id, a.id, scope.workspaceId])) fail(409, 'The affiliate is not in that campaign');
    const c = await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL', [contactId, scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Customer not found');
    if (contactId === Number(a.contact_id)) fail(400, 'An affiliate cannot sell to themselves');
    const ref = await db.get('SELECT affiliate_id FROM crm_aff_referrals WHERE project_id=? AND contact_id=? AND workspace_id=?', [scope.projectId, contactId, scope.workspaceId]);
    if (ref && Number(ref.affiliate_id) !== Number(a.id)) fail(409, 'That customer was referred by another affiliate');
    if (!Number(camp.recurring) && await db.get("SELECT 1 AS x FROM crm_aff_commissions WHERE workspace_id=? AND campaign_id=? AND contact_id=? AND kind='sale'", [scope.workspaceId, camp.id, contactId])) fail(409, 'This customer already earned this campaign');
    // The key is one the server issued for this workspace, project and user (issueSaleKey). A key it did not issue, or an expired one, is refused.
    const nonce = verifySaleKey(input.request_key, scope);
    if (!nonce) fail(400, 'This sale form has expired or was not made by this page. Reload the page and send it again.');
    const id = await addCommission(db, scope, { campaign: camp, affiliate: a, contactId, kind: 'sale', refKey: `manual:${nonce}`, base: cents });
    if (!id) fail(409, 'No commission was earned: the campaign pays nothing on this amount, or this sale was already recorded');
    await db.run('UPDATE crm_aff_commissions SET note=? WHERE id=? AND workspace_id=? AND project_id=?', [`Recorded by hand by user ${scope.userId ?? 'unknown'}`.slice(0, 200), id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'affiliate.manual_sale', a.id, `${A.money(cents)} sale for ${camp.name} recorded BY HAND by user ${scope.userId ?? 'unknown'} (customer ${contactId}, commission ${id}). Not an automatic payment.`);
    return { id, amount_cents: cents };
  });
}
// Project payout settings (D-A5-078, part): which payout methods a person may record, and whether the affiliate needs a payout note.
export async function getSettings(scope) {
  const r = await one('SELECT payout_methods, require_payout_note, require_tax_form FROM crm_aff_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return { payout_methods: r?.payout_methods || '', require_payout_note: r ? Number(r.require_payout_note) : 0, require_tax_form: r ? Number(r.require_tax_form || 0) : 0 };
}
export async function saveSettings(scope, input) {
  needW85();
  const methods = A.parseMethods(input.payout_methods);
  const req = ['1', 'true', 'on', true, 1].includes(input.require_payout_note) ? 1 : 0;
  // D-A5-078 (Batch P, flag on only): "require a tax form before payout" is written only with the tax-forms flag on.
  const reqTax = config.crm.affiliateTaxForms && input.require_tax_form !== undefined ? (['1', 'true', 'on', true, 1].includes(input.require_tax_form) ? 1 : 0) : null;
  await q(`INSERT INTO crm_aff_settings (workspace_id, project_id, payout_methods, require_payout_note, require_tax_form, updated_by) VALUES (?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE payout_methods=VALUES(payout_methods), require_payout_note=VALUES(require_payout_note)${reqTax != null ? ', require_tax_form=VALUES(require_tax_form)' : ''}, updated_by=VALUES(updated_by)`, [scope.workspaceId, scope.projectId, methods, req, reqTax ?? 0, scope.userId ?? null]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'affiliate.settings',NULL,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, `Payout methods: ${methods || 'all'}; note required: ${req ? 'yes' : 'no'}`]);
  return { payout_methods: methods, require_payout_note: req, ...(reqTax != null ? { require_tax_form: reqTax } : {}) };
}

export async function listAffiliates(scope) {
  const rows = await q(`SELECT a.*, ct.name AS contact_name, ct.email AS contact_email,
      (SELECT COALESCE(SUM(l.clicks),0) FROM crm_aff_links l WHERE l.affiliate_id=a.id AND l.workspace_id=a.workspace_id) AS clicks,
      (SELECT COUNT(*) FROM crm_aff_referrals r WHERE r.affiliate_id=a.id AND r.workspace_id=a.workspace_id) AS leads,
      (SELECT COUNT(DISTINCT m.contact_id) FROM crm_aff_commissions m WHERE m.affiliate_id=a.id AND m.workspace_id=a.workspace_id AND m.kind='sale' AND m.status<>'denied') AS customers,
      (SELECT COALESCE(SUM(m.amount_cents),0) FROM crm_aff_commissions m WHERE m.affiliate_id=a.id AND m.workspace_id=a.workspace_id AND m.status='pending') AS pending_cents,
      (SELECT COALESCE(SUM(m.amount_cents),0) FROM crm_aff_commissions m WHERE m.affiliate_id=a.id AND m.workspace_id=a.workspace_id AND m.status='approved') AS approved_cents,
      (SELECT COALESCE(SUM(m.amount_cents),0) FROM crm_aff_commissions m WHERE m.affiliate_id=a.id AND m.workspace_id=a.workspace_id AND m.status='paid') AS paid_cents
    FROM crm_affiliates a JOIN crm_contacts ct ON ct.id=a.contact_id AND ct.workspace_id=a.workspace_id
    WHERE a.workspace_id=? AND a.project_id=? ORDER BY a.id DESC LIMIT 500`, [scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ ...r, portal_hash: undefined, has_portal: !!r.portal_hash }));
}
export async function readAffiliate(scope, id) {
  const a = await one(`SELECT a.*, ct.name AS contact_name, ct.email AS contact_email, ct.phone AS contact_phone FROM crm_affiliates a JOIN crm_contacts ct ON ct.id=a.contact_id AND ct.workspace_id=a.workspace_id
    WHERE a.id=? AND a.workspace_id=? AND a.project_id=?`, [idOf(id, 'Affiliate'), scope.workspaceId, scope.projectId]);
  if (!a) fail(404, 'Affiliate not found');
  const sid = { w: scope.workspaceId, a: a.id };
  const [enrollments, links, referrals, commissions, payouts] = await Promise.all([
    q(`SELECT e.campaign_id, e.status, e.created_at, e.rate_kind, e.rate_percent_bp, e.rate_flat_cents, c.name, c.event, c.commission_kind, c.percent_bp, c.flat_cents, c.recurring FROM crm_aff_enrollments e JOIN crm_aff_campaigns c ON c.id=e.campaign_id AND c.workspace_id=e.workspace_id WHERE e.workspace_id=? AND e.affiliate_id=? ORDER BY e.created_at DESC`, [sid.w, sid.a]),
    q('SELECT id, campaign_id, code, destination_url, clicks, last_click_at, created_at FROM crm_aff_links WHERE workspace_id=? AND affiliate_id=? ORDER BY id DESC', [sid.w, sid.a]),
    q(`SELECT r.id, r.contact_id, r.campaign_id, r.source, r.created_at, r.stopped_at, ct.name AS contact_name FROM crm_aff_referrals r JOIN crm_contacts ct ON ct.id=r.contact_id AND ct.workspace_id=r.workspace_id WHERE r.workspace_id=? AND r.affiliate_id=? ORDER BY r.id DESC LIMIT 200`, [sid.w, sid.a]),
    q(`SELECT m.*, ct.name AS contact_name, c.name AS campaign_name FROM crm_aff_commissions m JOIN crm_contacts ct ON ct.id=m.contact_id AND ct.workspace_id=m.workspace_id JOIN crm_aff_campaigns c ON c.id=m.campaign_id AND c.workspace_id=m.workspace_id WHERE m.workspace_id=? AND m.affiliate_id=? ORDER BY m.id DESC LIMIT 300`, [sid.w, sid.a]),
    q('SELECT * FROM crm_aff_payouts WHERE workspace_id=? AND affiliate_id=? ORDER BY id DESC LIMIT 100', [sid.w, sid.a]),
  ]);
  return { affiliate: { ...a, portal_hash: undefined, has_portal: !!a.portal_hash }, enrollments, links, referrals, commissions, payouts, link_base: `${config.appUrl}/a/` };
}

// ---------------------------------------------------------------- links
export async function createLink(scope, input) {
  return tx(async (db) => {
    const a = await ownAffiliate(db, scope, input.affiliate_id, true);
    const c = await ownCampaign(db, scope, input.campaign_id);
    const en = await db.get("SELECT status FROM crm_aff_enrollments WHERE campaign_id=? AND affiliate_id=? AND workspace_id=? AND status='active'", [c.id, a.id, scope.workspaceId]);
    if (!en) fail(409, 'Add the affiliate to the campaign first');
    const dest = A.validUrl(input.destination_url, 'Landing page address') || c.landing_url;
    if (!dest) fail(400, 'Enter the landing page address (the campaign has none)');
    for (let i = 0; i < 8; i++) {
      const code = A.newCode(12);
      try {
        const r = await db.run('INSERT INTO crm_aff_links (workspace_id, project_id, affiliate_id, campaign_id, code, destination_url) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, a.id, c.id, code, dest]);
        return { id: Number(r.insertId), code, url: `${config.appUrl}/a/${code}` };
      } catch (e) { if (e.errno !== 1062) throw e; }
    }
    return fail(500, 'Could not make a unique link. Try again.');
  });
}
export async function deleteLink(scope, input) {
  const r = await q('DELETE FROM crm_aff_links WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.link_id, 'Link'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Link not found');
  return { deleted: true };
}
// The public click: counts it and returns the landing address with the utm_* values that carry the referral. null = not a live link.
export async function clickLink(code, { now = new Date() } = {}) {
  if (!A.LINK_CODE.test(String(code || ''))) return null;
  const l = await one(`SELECT l.id, l.workspace_id, l.project_id, l.destination_url, c.cookie_days FROM crm_aff_links l
    JOIN crm_aff_campaigns c ON c.id=l.campaign_id AND c.workspace_id=l.workspace_id JOIN crm_affiliates a ON a.id=l.affiliate_id AND a.workspace_id=l.workspace_id
    WHERE l.code=? AND c.status='active' AND a.status='active'`, [String(code)]);
  if (!l) return null;
  await q('UPDATE crm_aff_links SET clicks=clicks+1, last_click_at=? WHERE id=? AND workspace_id=? AND project_id=?', [now.toISOString().slice(0, 19).replace('T', ' '), l.id, l.workspace_id, l.project_id]);
  try { return A.landingUrl(l.destination_url, String(code), yyyymmdd(now), l.cookie_days); } catch { return null; }
}

// ---------------------------------------------------------------- leads
async function addReferral(db, scope, affiliate, contactId, campaignId, source) {
  const r = await db.run('INSERT IGNORE INTO crm_aff_referrals (workspace_id, project_id, affiliate_id, campaign_id, contact_id, source, created_by) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, affiliate.id, campaignId, contactId, source, scope.userId ?? null]);
  if (!r.affectedRows) return null;
  await activity(db, scope, 'affiliate.lead', contactId, `Referred by affiliate ${affiliate.id}`);
  await emitEvent(db, scope, 'lead_created', contactId, { affiliate_id: Number(affiliate.id), campaign_id: campaignId == null ? '' : Number(campaignId) });
  // A per-lead campaign pays when the lead arrives.
  if (campaignId != null) {
    const c = await db.get("SELECT * FROM crm_aff_campaigns WHERE id=? AND workspace_id=? AND status='active' AND event='lead'", [campaignId, scope.workspaceId]);
    if (c) await addCommission(db, scope, { campaign: c, affiliate, contactId, kind: 'lead', refKey: 'lead', base: 0 });
  }
  return Number(r.insertId);
}
// A person attributes a contact to an affiliate (a lead that came by phone, or a form that lost the link).
export async function recordLead(scope, input) {
  return tx(async (db) => {
    const a = await ownAffiliate(db, scope, input.affiliate_id, true);
    if (a.status !== 'active') fail(409, 'This affiliate is not active');
    const c = await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL', [idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Contact not found');
    if (Number(c.id) === Number(a.contact_id)) fail(400, 'An affiliate cannot refer themselves');
    let campaignId = null;
    if (input.campaign_id) {
      const camp = await ownCampaign(db, scope, input.campaign_id);
      if (!await db.get("SELECT 1 AS x FROM crm_aff_enrollments WHERE campaign_id=? AND affiliate_id=? AND workspace_id=? AND status='active'", [camp.id, a.id, scope.workspaceId])) fail(409, 'The affiliate is not in that campaign');
      campaignId = Number(camp.id);
    }
    const id = await addReferral(db, scope, a, Number(c.id), campaignId, 'manual');
    if (!id) fail(409, 'This contact already has a referring affiliate');
    return { id, contact_id: Number(c.id) };
  });
}
// Called by store.capture() inside the form-submission transaction with the visitor's utm_* values.
export async function afterCapture(db, scope, contact, at) {
  const ref = A.referralFromUtm(at, today());
  if (!ref || ref.expired) return null;
  const l = await db.get('SELECT * FROM crm_aff_links WHERE code=? AND workspace_id=? AND project_id=?', [ref.code, scope.workspaceId, scope.projectId]);
  if (!l) return null;
  const a = await db.get("SELECT * FROM crm_affiliates WHERE id=? AND workspace_id=? AND status='active'", [l.affiliate_id, scope.workspaceId]);
  if (!a || Number(a.contact_id) === Number(contact.id)) return null;
  const en = await db.get("SELECT 1 AS x FROM crm_aff_enrollments WHERE campaign_id=? AND affiliate_id=? AND workspace_id=? AND status='active'", [l.campaign_id, a.id, scope.workspaceId]);
  const camp = en ? await db.get("SELECT id FROM crm_aff_campaigns WHERE id=? AND workspace_id=? AND status='active'", [l.campaign_id, scope.workspaceId]) : null;
  if (!camp) return null;
  return addReferral(db, scope, a, Number(contact.id), Number(l.campaign_id), 'link');
}

// ---------------------------------------------------------------- commissions
// The month the customer's campaign started: the anchor row, written on the first recurring sale. It survives moves, denials and
// deletes. Before the anchor existed, the earliest commission of this customer and campaign (any affiliate, any status) sets it.
async function monthsSinceStart(db, scope, campaign, contactId) {
  let anchor = await db.get('SELECT started_at FROM crm_aff_month_anchors WHERE workspace_id=? AND project_id=? AND campaign_id=? AND contact_id=?', [scope.workspaceId, scope.projectId, campaign.id, contactId]);
  if (!anchor) {
    const first = await db.get("SELECT MIN(created_at) AS started FROM crm_aff_commissions WHERE workspace_id=? AND project_id=? AND campaign_id=? AND contact_id=? AND kind='sale'", [scope.workspaceId, scope.projectId, campaign.id, contactId]);
    if (!first?.started) return 0;
    await db.run('INSERT IGNORE INTO crm_aff_month_anchors (workspace_id, project_id, campaign_id, contact_id, started_at) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, campaign.id, contactId, first.started]);
    anchor = { started_at: first.started };
  }
  return A.monthsBetween(anchor.started_at, new Date());
}
async function addCommission(db, scope, { campaign, affiliate, contactId, kind, refKey, base, amountCents = null, tierOf = null }) {
  // A one-time campaign pays a customer once, whichever affiliate they came through, and whatever happened to the first row since.
  if (kind === 'sale' && Number(campaign.recurring) !== 1 && (oneTimeOn() || w85On())) {
    // With the one-time flag: any earlier sale for this customer and campaign. With only the W85 flag: a hand-recorded sale blocks the real payment (and the reverse order is refused in recordSale and moveReferral).
    const scoped = oneTimeOn() ? '' : " AND ref_key LIKE 'manual:%'";
    if (await db.get(`SELECT 1 AS x FROM crm_aff_commissions WHERE workspace_id=? AND project_id=? AND campaign_id=? AND contact_id=? AND kind='sale'${scoped} LIMIT 1`, [scope.workspaceId, scope.projectId, campaign.id, contactId])) return null;
  }
  let rule = campaign; // W8.5: the affiliate's own rate, the month limit and the step (all off unless the flag is on)
  if (w85On()) {
    const en = await db.get('SELECT rate_kind, rate_percent_bp, rate_flat_cents FROM crm_aff_enrollments WHERE campaign_id=? AND affiliate_id=? AND workspace_id=? AND project_id=?', [campaign.id, affiliate.id, scope.workspaceId, scope.projectId]);
    let monthsIn = 0;
    if (Number(campaign.recurring) === 1 && kind === 'sale') {
      monthsIn = await monthsSinceStart(db, scope, campaign, contactId);
      if (A.overLimit(campaign, monthsIn)) return null;
    }
    rule = A.rateFor(campaign, en, monthsIn);
  }
  // D-A5-070 (Batch P): a caller that priced the invoice line by line hands the amount in; the rule above still
  // decides the one-time, month-limit and level-up behaviour, only the arithmetic is the caller's.
  const amount = amountCents != null ? Math.round(Number(amountCents) || 0) : A.commissionCents(rule, base);
  if (amount <= 0) return null;
  const due = A.dueOn(today(), campaign.net_days);
  const r = await db.run("INSERT IGNORE INTO crm_aff_commissions (workspace_id, project_id, campaign_id, affiliate_id, contact_id, kind, ref_key, base_cents, amount_cents, status, due_on, tier_of) VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?)",
    [scope.workspaceId, scope.projectId, campaign.id, affiliate.id, contactId, kind, refKey.slice(0, 60), base, amount, due, tierOf]);
  if (!r.affectedRows) return null;
  if (w85On() && kind === 'sale' && Number(campaign.recurring) === 1) await db.run('INSERT IGNORE INTO crm_aff_month_anchors (workspace_id, project_id, campaign_id, contact_id, started_at) VALUES (?,?,?,?,NOW(3))', [scope.workspaceId, scope.projectId, campaign.id, contactId]);
  await activity(db, scope, 'affiliate.commission', r.insertId, `${A.money(amount)} pending for affiliate ${affiliate.id} (${campaign.name})`);
  await emitEvent(db, scope, 'new_affiliate_sales', affiliate.contact_id, { affiliate_id: Number(affiliate.id), campaign_id: Number(campaign.id), commission_id: Number(r.insertId), kind, amount_cents: amount, status: 'pending' });
  if (w85On() && kind === 'sale') await levelUp(db, scope, affiliate, [campaign]); // W8.5 (D-A5-074): every sale path, flag on only
  // D-A5-071 (Batch P, flag CRM_AFFILIATE_TIERS): the parent affiliate earns the tier rate on this commission - a
  // percent OF the commission just made (the sub's own enrollment override of the tier rate wins over the campaign's).
  // A tier commission never earns a tier itself.
  if (!tierOf && kind === 'sale' && config.crm.affiliateTiers && affiliate.parent_affiliate_id) {
    const parent = await db.get("SELECT * FROM crm_affiliates WHERE id=? AND workspace_id=? AND project_id=? AND status='active'", [affiliate.parent_affiliate_id, scope.workspaceId, scope.projectId]);
    const pen = parent ? await db.get("SELECT 1 AS x FROM crm_aff_enrollments WHERE campaign_id=? AND affiliate_id=? AND workspace_id=? AND project_id=? AND status='active'", [campaign.id, parent.id, scope.workspaceId, scope.projectId]) : null;
    if (parent && pen) {
      const sub = await db.get('SELECT tier_rate_bp FROM crm_aff_enrollments WHERE campaign_id=? AND affiliate_id=? AND workspace_id=? AND project_id=?', [campaign.id, affiliate.id, scope.workspaceId, scope.projectId]);
      const bp = sub?.tier_rate_bp ?? campaign.tier_percent_bp;
      const tierAmount = A.tierCents(bp, amount);
      if (tierAmount > 0) {
        const tid = await db.run("INSERT IGNORE INTO crm_aff_commissions (workspace_id, project_id, campaign_id, affiliate_id, contact_id, kind, ref_key, base_cents, amount_cents, status, due_on, tier_of) VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?)",
          [scope.workspaceId, scope.projectId, campaign.id, parent.id, contactId, kind, `tier:${r.insertId}`.slice(0, 60), amount, tierAmount, A.dueOn(today(), campaign.net_days), Number(r.insertId)]);
        if (tid.affectedRows) await activity(db, scope, 'affiliate.commission', tid.insertId, `${A.money(tierAmount)} tier pending for affiliate ${parent.id} (${campaign.name})`);
      }
    }
  }
  return Number(r.insertId);
}
// payments.postPayment calls this inside its transaction. A customer an affiliate referred who pays earns each active sale campaign
// the affiliate is in a pending commission: on every payment when the campaign is recurring, else on the first payment only.
export async function creditSaleForPayment(db, scope, doc, { paymentId, amountCents }) {
  if (!doc?.contact_id || !(Number(amountCents) > 0)) return [];
  const ref = await db.get('SELECT * FROM crm_aff_referrals WHERE project_id=? AND contact_id=? AND workspace_id=?', [scope.projectId, doc.contact_id, scope.workspaceId]);
  if (!ref) return [];
  // GHL-315 (Batch P, flag on only): a stopped referral earns nothing new; what it already earned stays.
  if (config.crm.affiliateReferralAdmin && ref.stopped_at) return [];
  const aff = await db.get("SELECT * FROM crm_affiliates WHERE id=? AND workspace_id=? AND status='active'", [ref.affiliate_id, scope.workspaceId]);
  if (!aff) return [];
  const camps = await db.all(`SELECT c.* FROM crm_aff_campaigns c JOIN crm_aff_enrollments e ON e.campaign_id=c.id AND e.workspace_id=c.workspace_id
    WHERE c.workspace_id=? AND c.project_id=? AND c.status='active' AND c.event='sale' AND e.affiliate_id=? AND e.status='active'${ref.campaign_id ? ' AND c.id=?' : ''} ORDER BY c.id`,
  ref.campaign_id ? [scope.workspaceId, scope.projectId, aff.id, ref.campaign_id] : [scope.workspaceId, scope.projectId, aff.id]);
  const made = [];
  for (const c of camps) {
    // D-A5-070 (Batch P, flag on only): price this payment from the invoice's lines at each product's rate.
    let amountCents2 = null;
    if (config.crm.affiliateProductRates && doc.id) amountCents2 = await productPricedAmount(db, scope, c, aff, doc, Number(amountCents));
    const id = await addCommission(db, scope, { campaign: c, affiliate: aff, contactId: Number(doc.contact_id), kind: 'sale', refKey: Number(c.recurring) ? `pay:${paymentId}` : (oneTimeOn() ? `first:${doc.contact_id}` : 'first'), base: Number(amountCents), amountCents: amountCents2 }); // one-time: per customer when CRM_AFFILIATE_ONE_TIME_PER_CUSTOMER is on, else as on main
    if (id) made.push(id);
  }
  return made;
}
// D-A5-070/073 (Batch P): the commission for one payment of one invoice, from its lines. Each line pays at the
// enrollment's product override, else the campaign's product rate, else the rate the enrollment rule gives (rateFor).
// Lines with no product pay at that same fallback rule on their total. The sum is pro-rated for a part payment
// (paid / invoice total). Returns null when the invoice has no lines at all - the caller then prices the old way.
export async function productPricedAmount(db, scope, campaign, affiliate, doc, paidCents) {
  const lines = await db.all('SELECT product_id, price_id, quantity_milli, line_total_cents FROM crm_document_lines WHERE document_id=? AND workspace_id=? AND project_id=?', [doc.id, scope.workspaceId, scope.projectId]).catch(() => []);
  if (!lines.length) return null;
  const [productRates, overrides] = await Promise.all([
    db.all('SELECT product_id, price_id, rate_kind, percent_bp, flat_cents FROM crm_aff_product_rates WHERE campaign_id=? AND workspace_id=? AND project_id=?', [campaign.id, scope.workspaceId, scope.projectId]),
    db.all('SELECT product_id, price_id, rate_kind, percent_bp, flat_cents FROM crm_aff_product_overrides WHERE campaign_id=? AND affiliate_id=? AND workspace_id=? AND project_id=?', [campaign.id, affiliate.id, scope.workspaceId, scope.projectId]),
  ]);
  const en = await db.get('SELECT rate_kind, rate_percent_bp, rate_flat_cents FROM crm_aff_enrollments WHERE campaign_id=? AND affiliate_id=? AND workspace_id=? AND project_id=?', [campaign.id, affiliate.id, scope.workspaceId, scope.projectId]);
  const rule = A.rateFor(campaign, en, 0);
  const fallback = () => ({ commission_kind: rule.commission_kind, percent_bp: rule.percent_bp, flat_cents: rule.flat_cents });
  const full = A.commissionForLines(lines.map((l) => ({ product_id: l.product_id, price_id: l.price_id ?? null, quantity_milli: Number(l.quantity_milli), line_total_cents: Number(l.line_total_cents) })), { productRates, overrides, fallback });
  const invoiceTotal = lines.reduce((s, l) => s + Number(l.line_total_cents || 0), 0);
  return A.prorate(full, paidCents, invoiceTotal);
}
// W8.5: an affiliate who has earned enough distinct customers in a campaign moves to the campaign it names (remove, then add).
async function levelUp(db, scope, aff, camps) {
  for (const c of camps) {
    if (!c.level_up_campaign_id || !c.level_up_after_sales) continue;
    const n = await db.get("SELECT COUNT(DISTINCT contact_id) AS n FROM crm_aff_commissions WHERE workspace_id=? AND project_id=? AND campaign_id=? AND affiliate_id=? AND kind='sale' AND status<>'denied'", [scope.workspaceId, scope.projectId, c.id, aff.id]);
    if (Number(n?.n || 0) < Number(c.level_up_after_sales)) continue;
    const target = await db.get("SELECT * FROM crm_aff_campaigns WHERE id=? AND workspace_id=? AND project_id=? AND status='active'", [c.level_up_campaign_id, scope.workspaceId, scope.projectId]);
    if (!target || Number(target.id) === Number(c.id) || await leadsBack((sql, args) => db.get(sql, args), scope, target.id, c.id)) continue; // no loop, of any length
    const en = await db.get("SELECT 1 AS x FROM crm_aff_enrollments WHERE campaign_id=? AND affiliate_id=? AND workspace_id=? AND project_id=? AND status='active'", [c.id, aff.id, scope.workspaceId, scope.projectId]);
    if (!en) continue;
    await setEnrollmentTx(db, scope, aff, c, 'remove');
    await setEnrollmentTx(db, scope, aff, target, 'add');
    await repointReferrals(db, scope, aff, c, target);
    await activity(db, scope, 'affiliate.level_up', aff.id, `Moved from ${c.name} to ${target.name} after ${n.n} customers`);
  }
}
// Referrals pinned to the campaign the affiliate left follow them to the campaign they joined (same workspace and project). A
// campaign that does not pay on sales cannot hold a pin, so the referral is unpinned and pays the affiliate's sale campaigns.
async function repointReferrals(db, scope, aff, from, to) {
  await db.run("UPDATE crm_aff_referrals SET campaign_id=? WHERE workspace_id=? AND project_id=? AND affiliate_id=? AND campaign_id=?", [to.event === 'sale' ? to.id : null, scope.workspaceId, scope.projectId, aff.id, from.id]);
}
// payments-extra.reversePayment calls this: a commission earned on that payment and not yet approved is denied; an approved or
// paid one is left alone with a note, because money may already be committed (a person decides).
export async function onPaymentReversed(db, scope, payment) {
  const pend = await db.run("UPDATE crm_aff_commissions SET status='denied', note=?, decided_at=NOW() WHERE workspace_id=? AND project_id=? AND ref_key=? AND status='pending'", [`Payment #${payment.id} was reversed`.slice(0, 200), scope.workspaceId, scope.projectId, `pay:${payment.id}`]);
  const kept = await db.run("UPDATE crm_aff_commissions SET note=? WHERE workspace_id=? AND project_id=? AND ref_key=? AND status IN ('approved','paid')", [`Payment #${payment.id} was reversed; review this commission`.slice(0, 200), scope.workspaceId, scope.projectId, `pay:${payment.id}`]);
  return { denied: pend.affectedRows, flagged: kept.affectedRows };
}
export async function listCommissions(scope, { status = '', affiliate_id = '' } = {}) {
  const w = ['m.workspace_id=?', 'm.project_id=?']; const args = [scope.workspaceId, scope.projectId];
  if (A.COMMISSION_STATUSES.includes(status)) { w.push('m.status=?'); args.push(status); }
  if (/^\d+$/.test(String(affiliate_id))) { w.push('m.affiliate_id=?'); args.push(Number(affiliate_id)); }
  return q(`SELECT m.*, ct.name AS contact_name, c.name AS campaign_name, ac.name AS affiliate_name FROM crm_aff_commissions m
    JOIN crm_contacts ct ON ct.id=m.contact_id AND ct.workspace_id=m.workspace_id JOIN crm_aff_campaigns c ON c.id=m.campaign_id AND c.workspace_id=m.workspace_id
    JOIN crm_affiliates a ON a.id=m.affiliate_id AND a.workspace_id=m.workspace_id JOIN crm_contacts ac ON ac.id=a.contact_id AND ac.workspace_id=a.workspace_id
    WHERE ${w.join(' AND ')} ORDER BY m.id DESC LIMIT 500`, args);
}
// Approve, deny or put back to pending, many at once. A paid commission never moves; the others follow A.MOVES.
export async function decideCommissions(scope, input) {
  const list = ids(input.commission_ids ?? input.commission_id);
  if (!list.length) fail(400, 'Choose at least one commission');
  const to = ['approved', 'denied', 'pending'].includes(input.status) ? input.status : fail(400, 'Choose approve, deny or pending');
  return tx(async (db) => {
    const rows = await db.all(`SELECT id, status FROM crm_aff_commissions WHERE workspace_id=? AND project_id=? AND id IN (${list.map(() => '?').join(',')}) FOR UPDATE`, [scope.workspaceId, scope.projectId, ...list]);
    let changed = 0; let skipped = 0;
    for (const r of rows) {
      if (r.status === to) { skipped++; continue; }
      if (!A.canMove(r.status, to)) { skipped++; continue; }
      await db.run('UPDATE crm_aff_commissions SET status=?, decided_by=?, decided_at=NOW() WHERE id=? AND workspace_id=? AND project_id=?', [to, scope.userId ?? null, r.id, scope.workspaceId, scope.projectId]);
      changed++;
    }
    skipped += list.length - rows.length;
    if (changed) await activity(db, scope, 'affiliate.commissions', null, `${changed} commission(s) ${to}`);
    return { changed, skipped };
  });
}
// Delete many. Paid commissions stay (they are a record of money that moved).
export async function deleteCommissions(scope, input) {
  const list = ids(input.commission_ids ?? input.commission_id);
  if (!list.length) fail(400, 'Choose at least one commission');
  if (!flag(input.confirm)) fail(400, 'Confirm the delete');
  const r = await q(`DELETE FROM crm_aff_commissions WHERE workspace_id=? AND project_id=? AND status<>'paid' AND id IN (${list.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...list]);
  return { deleted: r.affectedRows, kept: list.length - r.affectedRows };
}

// ---------------------------------------------------------------- payouts (recorded by hand)
export async function recordPayout(scope, input) {
  const list = ids(input.commission_ids);
  if (!list.length) fail(400, 'Choose the approved commissions this payout covers');
  const method = A.PAYOUT_METHODS.includes(input.method) ? input.method : 'other';
  const paidOn = /^\d{4}-\d{2}-\d{2}$/.test(String(input.paid_on || '')) ? String(input.paid_on) : today();
  const early = flag(input.early);
  return tx(async (db) => {
    const a = await ownAffiliate(db, scope, input.affiliate_id, true);
    const rows = await db.all(`SELECT id, status, amount_cents, due_on FROM crm_aff_commissions WHERE workspace_id=? AND project_id=? AND affiliate_id=? AND id IN (${list.map(() => '?').join(',')}) FOR UPDATE`, [scope.workspaceId, scope.projectId, a.id, ...list]);
    if (rows.length !== list.length) fail(404, 'One of those commissions is not this affiliate\'s');
    if (rows.some((r) => r.status !== 'approved')) fail(409, 'Only approved commissions can be paid. Approve them first.');
    const notDue = rows.filter((r) => r.due_on && yyyymmdd(r.due_on) > paidOn);
    if (notDue.length && !early) fail(409, `${notDue.length} of these are not due yet (earliest ${yyyymmdd(notDue.map((r) => r.due_on).sort()[0])}). Tick "pay early" to include them.`);
    if (w85On()) { // W8.5 (D-A5-078): the project's allowed payout methods and the note rule
      const st = await getSettings(scope);
      if (!A.methodAllowed(st, method)) fail(400, `Payouts by ${method} are not turned on for this project`);
      if (st.require_payout_note && !String(a.payout_note || '').trim()) fail(409, 'Add a "How to pay them" note for this affiliate first');
      // D-A5-078 (Batch P, flag on only): the project can hold payouts until the affiliate's tax form is on file.
      if (config.crm.affiliateTaxForms && st.require_tax_form && !a.tax_form_key) fail(409, 'This affiliate has no tax form on file. Ask them to upload it from their affiliate page first.');
    }
    const total = rows.reduce((s, r) => s + Number(r.amount_cents), 0);
    const p = await db.run('INSERT INTO crm_aff_payouts (workspace_id, project_id, affiliate_id, amount_cents, method, reference, paid_on, note, created_by) VALUES (?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, a.id, total, method, str(input.reference, { max: 120, label: 'Reference' }), paidOn, str(input.note, { max: 200, label: 'Note' }), scope.userId ?? null]);
    await db.run(`UPDATE crm_aff_commissions SET status='paid', payout_id=? WHERE workspace_id=? AND project_id=? AND id IN (${list.map(() => '?').join(',')})`, [p.insertId, scope.workspaceId, scope.projectId, ...list]);
    await activity(db, scope, 'affiliate.payout', a.id, `${A.money(total)} by ${method}, ${list.length} commission(s). Recorded only; nothing was sent.`);
    return { id: Number(p.insertId), amount_cents: total, commissions: list.length };
  });
}
export async function undoPayout(scope, input) {
  return tx(async (db) => {
    const p = await db.get('SELECT * FROM crm_aff_payouts WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.payout_id, 'Payout'), scope.workspaceId, scope.projectId]);
    if (!p) fail(404, 'Payout not found');
    const r = await db.run("UPDATE crm_aff_commissions SET status='approved', payout_id=NULL WHERE payout_id=? AND workspace_id=? AND project_id=? AND status='paid'", [p.id, scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM crm_aff_payouts WHERE id=? AND workspace_id=? AND project_id=?', [p.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'affiliate.payout_undone', p.affiliate_id, `${A.money(p.amount_cents)} payout removed; ${r.affectedRows} commission(s) back to approved`);
    return { undone: true, commissions: r.affectedRows };
  });
}

// ---------------------------------------------------------------- dashboard
export async function dashboard(scope, { days = 30 } = {}) {
  const d = Math.min(365, Math.max(1, Number(days) || 30));
  const since = new Date(Date.now() - d * 86400000).toISOString().slice(0, 19).replace('T', ' ');
  const w = [scope.workspaceId, scope.projectId];
  const aff = await one("SELECT COUNT(*) AS n, COALESCE(SUM(status='active'),0) AS active FROM crm_affiliates WHERE workspace_id=? AND project_id=?", w);
  const clicks = await one('SELECT COALESCE(SUM(clicks),0) AS n FROM crm_aff_links WHERE workspace_id=? AND project_id=?', w);
  const leads = await one('SELECT COUNT(*) AS n FROM crm_aff_referrals WHERE workspace_id=? AND project_id=? AND created_at>=?', [...w, since]);
  const com = await one(`SELECT COALESCE(SUM(kind='sale'),0) AS sales, COALESCE(SUM(CASE WHEN status='pending' THEN amount_cents END),0) AS pending, COALESCE(SUM(CASE WHEN status='approved' THEN amount_cents END),0) AS approved,
      COALESCE(SUM(CASE WHEN status='paid' THEN amount_cents END),0) AS paid, COALESCE(SUM(CASE WHEN status<>'denied' AND created_at>=? THEN amount_cents END),0) AS earned_period
    FROM crm_aff_commissions WHERE workspace_id=? AND project_id=?`, [since, ...w]);
  const top = await q(`SELECT a.id, ct.name, COALESCE(SUM(m.amount_cents),0) AS earned_cents, COUNT(m.id) AS commissions FROM crm_affiliates a JOIN crm_contacts ct ON ct.id=a.contact_id AND ct.workspace_id=a.workspace_id
    LEFT JOIN crm_aff_commissions m ON m.affiliate_id=a.id AND m.workspace_id=a.workspace_id AND m.status<>'denied' WHERE a.workspace_id=? AND a.project_id=? GROUP BY a.id, ct.name ORDER BY earned_cents DESC, a.id LIMIT 10`, w);
  const n = (v) => Number(v || 0);
  return { days: d, affiliates: n(aff.n), active_affiliates: n(aff.active), clicks: n(clicks.n), leads: n(leads.n), sales: n(com.sales), pending_cents: n(com.pending), approved_cents: n(com.approved), paid_cents: n(com.paid), earned_period_cents: n(com.earned_period), top };
}

// ---------------------------------------------------------------- the affiliate's own portal (public, by private link)
// ================= Batch P (W8.5): product rates, tiers, referral admin, outside-site script, tax forms, media ====
// Every function below refuses with its flag off (or the W8.5 flag off, where the row builds on it), so the affiliate
// screens read exactly as before. Nothing here sends anything outside the guarded payment-message path.

function productRateInput(input) {
  const rule = A.overrideFor({ event: 'sale' }, input);
  return { rate_kind: rule.rate_kind, percent_bp: rule.rate_kind === 'percent' ? rule.rate_percent_bp : null, flat_cents: rule.rate_kind === 'flat' ? rule.rate_flat_cents : null };
}
// D-A5-070: a rate for one product (or one price of it) on a sale campaign.
export async function saveProductRate(scope, input = {}) {
  if (!w85On() || !config.crm.affiliateProductRates) fail(403, 'Per-product affiliate rates are not turned on for this install.');
  return tx(async (db) => {
    const c = await ownCampaign(db, scope, input.campaign_id);
    if (c.event !== 'sale') fail(400, 'Per-product rates belong on a sale campaign.');
    const productId = idOf(input.product_id, 'Product');
    await db.get('SELECT id FROM crm_products WHERE id=? AND workspace_id=? AND project_id=?', [productId, scope.workspaceId, scope.projectId]).then((r) => { if (!r) fail(404, 'Product not found'); });
    const priceId = input.price_id ? idOf(input.price_id, 'Price') : null;
    const rule = productRateInput(input);
    await db.run(`INSERT INTO crm_aff_product_rates (workspace_id, project_id, campaign_id, product_id, price_id, rate_kind, percent_bp, flat_cents) VALUES (?,?,?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE rate_kind=VALUES(rate_kind), percent_bp=VALUES(percent_bp), flat_cents=VALUES(flat_cents)`,
      [scope.workspaceId, scope.projectId, c.id, productId, priceId, rule.rate_kind, rule.percent_bp, rule.flat_cents]);
    await activity(db, scope, 'affiliate.product_rate', c.id, `${c.name}: product ${productId}${priceId ? ` price ${priceId}` : ''}`);
    return { saved: true };
  });
}
export async function listProductRates(scope, campaignId) {
  const rows = await q(`SELECT r.*, p.name AS product_name FROM crm_aff_product_rates r JOIN crm_products p ON p.id=r.product_id AND p.workspace_id=r.workspace_id
    WHERE r.campaign_id=? AND r.workspace_id=? AND r.project_id=? ORDER BY r.product_id, r.price_id`, [idOf(campaignId, 'Campaign'), scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ ...r, id: Number(r.id), product_id: Number(r.product_id), price_id: r.price_id == null ? null : Number(r.price_id), percent_bp: r.percent_bp == null ? null : Number(r.percent_bp), flat_cents: r.flat_cents == null ? null : Number(r.flat_cents) }));
}
export async function deleteProductRate(scope, rateId) {
  if (!w85On() || !config.crm.affiliateProductRates) fail(403, 'Per-product affiliate rates are not turned on for this install.');
  const r = await q('DELETE FROM crm_aff_product_rates WHERE id=? AND workspace_id=? AND project_id=?', [idOf(rateId, 'Rate'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Rate not found');
  return { deleted: true };
}
// D-A5-073: one affiliate's own rate for one product on one campaign, and their own tier rate.
export async function saveProductOverride(scope, input = {}) {
  if (!w85On() || !config.crm.affiliateProductRates) fail(403, 'Per-product affiliate rates are not turned on for this install.');
  return tx(async (db) => {
    const c = await ownCampaign(db, scope, input.campaign_id);
    if (c.event !== 'sale') fail(400, 'Per-product rates belong on a sale campaign.');
    const aff = await ownAffiliate(db, scope, input.affiliate_id);
    const productId = idOf(input.product_id, 'Product');
    const priceId = input.price_id ? idOf(input.price_id, 'Price') : null;
    const rule = productRateInput(input);
    await db.run(`INSERT INTO crm_aff_product_overrides (workspace_id, project_id, campaign_id, affiliate_id, product_id, price_id, rate_kind, percent_bp, flat_cents) VALUES (?,?,?,?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE rate_kind=VALUES(rate_kind), percent_bp=VALUES(percent_bp), flat_cents=VALUES(flat_cents)`,
      [scope.workspaceId, scope.projectId, c.id, aff.id, productId, priceId, rule.rate_kind, rule.percent_bp, rule.flat_cents]);
    await activity(db, scope, 'affiliate.product_override', aff.id, `${c.name}: product ${productId}`);
    return { saved: true };
  });
}
export async function listProductOverrides(scope, campaignId, affiliateId) {
  const rows = await q(`SELECT o.*, p.name AS product_name FROM crm_aff_product_overrides o JOIN crm_products p ON p.id=o.product_id AND p.workspace_id=o.workspace_id
    WHERE o.campaign_id=? AND o.affiliate_id=? AND o.workspace_id=? AND o.project_id=? ORDER BY o.product_id, o.price_id`, [idOf(campaignId, 'Campaign'), idOf(affiliateId, 'Affiliate'), scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ ...r, id: Number(r.id), product_id: Number(r.product_id), price_id: r.price_id == null ? null : Number(r.price_id), percent_bp: r.percent_bp == null ? null : Number(r.percent_bp), flat_cents: r.flat_cents == null ? null : Number(r.flat_cents) }));
}
export async function deleteProductOverride(scope, overrideId) {
  if (!w85On() || !config.crm.affiliateProductRates) fail(403, 'Per-product affiliate rates are not turned on for this install.');
  const r = await q('DELETE FROM crm_aff_product_overrides WHERE id=? AND workspace_id=? AND project_id=?', [idOf(overrideId, 'Override'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Override not found');
  return { deleted: true };
}
export async function setEnrollmentTierRate(scope, input = {}) {
  if (!w85On() || !config.crm.affiliateTiers) fail(403, 'Affiliate tiers are not turned on for this install.');
  const bp = input.tier_percent == null || input.tier_percent === '' ? null : A.percentBp(input.tier_percent, 'Tier rate');
  const r = await q('UPDATE crm_aff_enrollments SET tier_rate_bp=? WHERE campaign_id=? AND affiliate_id=? AND workspace_id=? AND project_id=?', [bp, idOf(input.campaign_id, 'Campaign'), idOf(input.affiliate_id, 'Affiliate'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Enrollment not found');
  return { saved: true, tier_rate_bp: bp };
}
// D-A5-071: a parent affiliate. The chain can never loop, and both sides must be affiliates of this project.
export async function setAffiliateParent(scope, input = {}) {
  if (!config.crm.affiliateTiers) fail(403, 'Affiliate tiers are not turned on for this install.');
  return tx(async (db) => {
    const aff = await ownAffiliate(db, scope, input.affiliate_id);
    let parent = null;
    if (input.parent_affiliate_id) {
      parent = await ownAffiliate(db, scope, input.parent_affiliate_id);
      if (Number(parent.id) === Number(aff.id)) fail(400, 'An affiliate cannot be their own parent.');
      let walk = parent; const seen = new Set([Number(aff.id)]);
      while (walk?.parent_affiliate_id) { if (seen.has(Number(walk.parent_affiliate_id))) fail(400, 'That parent would make a loop.'); seen.add(Number(walk.parent_affiliate_id)); walk = await db.get('SELECT id, parent_affiliate_id FROM crm_affiliates WHERE id=? AND workspace_id=? AND project_id=?', [walk.parent_affiliate_id, scope.workspaceId, scope.projectId]); }
    }
    await db.run('UPDATE crm_affiliates SET parent_affiliate_id=? WHERE id=? AND workspace_id=? AND project_id=?', [parent?.id ?? null, aff.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'affiliate.parent', aff.id, parent ? `parent: affiliate ${parent.id}` : 'parent cleared');
    return { saved: true };
  });
}
// D-A5-071: a sub-affiliate signs up from the parent's portal link. The sign-up starts PENDING - staff approve it
// from the affiliate page like any other affiliate.
export async function subSignup(parentCode, input = {}) {
  if (!config.crm.affiliateTiers) fail(403, 'Affiliate tiers are not turned on for this install.');
  const code = String(parentCode || '').trim().toLowerCase();
  if (!A.AFF_CODE.test(code)) fail(404, 'Signup link not found');
  // The code names the parent (codes are unique per project; the sign-up starts pending for staff review either way).
  const parent = await one("SELECT * FROM crm_affiliates WHERE code=? AND status='active' ORDER BY id LIMIT 1", [code]);
  if (!parent) fail(404, 'Signup link not found');
  const scope = { workspaceId: Number(parent.workspace_id), projectId: Number(parent.project_id), userId: null };
  const name = str(input.name, { min: 1, max: 120, label: 'Name' });
  const email = String(input.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Enter an email address.');
  return tx(async (db) => {
    let contact = await db.get('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND LOWER(email)=? ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId, email]);
    if (!contact) contact = { id: Number((await createContact(db, scope, { name, email, source: 'Affiliate signup' })).id) };
    const { affiliate: aff } = await ensureAffiliate(db, scope, Number(contact.id), { status: 'pending' });
    await db.run('UPDATE crm_affiliates SET parent_affiliate_id=? WHERE id=? AND workspace_id=? AND project_id=?', [parent.id, aff.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'affiliate.sub_signup', aff.id, `signed up under affiliate ${parent.id}`);
    return { signed_up: true, status: 'pending' };
  });
}
// GHL-315: stop one referred customer (no new commissions; earned ones stay), resume them, or remove the referral
// outright. Move ALL of an affiliate's customers to another affiliate in one step (same pin / one-time rules as a
// single move; each skipped customer is reported with its reason).
export async function stopReferral(scope, input = {}) {
  if (!config.crm.affiliateReferralAdmin) fail(403, 'Referral admin is not turned on for this install.');
  const contactId = idOf(input.contact_id, 'Contact');
  const mode = ['stop', 'resume', 'remove'].includes(input.mode) ? input.mode : fail(400, 'Mode is stop, resume or remove');
  return tx(async (db) => {
    const ref = await db.get('SELECT * FROM crm_aff_referrals WHERE project_id=? AND contact_id=? AND workspace_id=?', [scope.projectId, contactId, scope.workspaceId]);
    if (!ref) fail(404, 'That contact is not referred by anyone.');
    if (mode === 'remove') await db.run('DELETE FROM crm_aff_referrals WHERE id=? AND workspace_id=? AND project_id=?', [ref.id, scope.workspaceId, scope.projectId]);
    else await db.run('UPDATE crm_aff_referrals SET stopped_at=? WHERE id=? AND workspace_id=? AND project_id=?', [mode === 'stop' ? new Date() : null, ref.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'affiliate.referral', ref.id, `${mode} (was affiliate ${ref.affiliate_id})`);
    return { done: mode };
  });
}
export async function moveAllReferrals(scope, input = {}) {
  if (!config.crm.affiliateReferralAdmin) fail(403, 'Referral admin is not turned on for this install.');
  const from = idOf(input.from_affiliate_id, 'Affiliate'); const to = idOf(input.to_affiliate_id, 'Affiliate');
  if (from === to) fail(400, 'Pick a different affiliate to move the customers to.');
  return tx(async (db) => {
    const target = await ownAffiliate(db, scope, to);
    if (target.status !== 'active') fail(400, 'The affiliate taking the customers must be active.');
    const refs = await db.all('SELECT * FROM crm_aff_referrals WHERE affiliate_id=? AND workspace_id=? AND project_id=? ORDER BY id', [from, scope.workspaceId, scope.projectId]);
    let moved = 0; const skipped = [];
    for (const ref of refs) {
      if (Number(ref.pinned)) { skipped.push({ contact_id: Number(ref.contact_id), reason: 'pinned' }); continue; }
      if (oneTimeOn() && await db.get('SELECT 1 AS x FROM crm_aff_commissions WHERE affiliate_id=? AND contact_id=? AND workspace_id=? AND project_id=? LIMIT 1', [from, ref.contact_id, scope.workspaceId, scope.projectId])) { skipped.push({ contact_id: Number(ref.contact_id), reason: 'already credited (one-time rule)' }); continue; }
      await db.run('UPDATE crm_aff_referrals SET affiliate_id=?, campaign_id=NULL WHERE id=? AND workspace_id=? AND project_id=?', [to, ref.id, scope.workspaceId, scope.projectId]);
      moved++;
    }
    await activity(db, scope, 'affiliate.move_all', from, `${moved} customers to affiliate ${to}, ${skipped.length} skipped`);
    return { moved, skipped };
  });
}
// D-A5-083: banners and files staff hand to a campaign's affiliates (an https link with a title).
export async function saveCampaignMedia(scope, input = {}) {
  if (!config.crm.affiliateMedia) fail(403, 'Affiliate media is not turned on for this install.');
  return tx(async (db) => {
    const c = await ownCampaign(db, scope, input.campaign_id);
    const title = str(input.title, { min: 1, max: 160, label: 'Title' });
    if (!A.validUrl(input.url)) fail(400, 'Give the file link as a full web address.');
    const r = await db.run('INSERT INTO crm_aff_campaign_media (workspace_id, project_id, campaign_id, title, url) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, c.id, title, String(input.url).trim()]);
    await activity(db, scope, 'affiliate.media', c.id, title);
    return { id: Number(r.insertId) };
  });
}
export async function listCampaignMedia(scope, campaignId) {
  const rows = await q('SELECT * FROM crm_aff_campaign_media WHERE campaign_id=? AND workspace_id=? AND project_id=? ORDER BY id', [idOf(campaignId, 'Campaign'), scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ id: Number(r.id), campaign_id: Number(r.campaign_id), title: r.title, url: r.url }));
}
export async function deleteCampaignMedia(scope, mediaId) {
  if (!config.crm.affiliateMedia) fail(403, 'Affiliate media is not turned on for this install.');
  const r = await q('DELETE FROM crm_aff_campaign_media WHERE id=? AND workspace_id=? AND project_id=?', [idOf(mediaId, 'Media'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Media not found');
  return { deleted: true };
}
// D-A5-078: the affiliate's tax form, uploaded from their portal. The file itself is stored by the route layer
// (src/field/files.js); only its storage key and name land here. Staff read it back through taxFormOf only.
export async function recordTaxForm(affiliate, { filename, storageKey }) {
  const r = await q('UPDATE crm_affiliates SET tax_form_key=?, tax_form_name=?, tax_form_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=?', [storageKey, String(filename || 'tax-form.pdf').slice(0, 200), affiliate.id, affiliate.workspace_id, affiliate.project_id]);
  if (!r.affectedRows) fail(404, 'Affiliate not found');
  return { saved: true };
}
export async function taxFormOf(scope, affiliateId) {
  const a = await one('SELECT id, tax_form_key, tax_form_name, tax_form_at FROM crm_affiliates WHERE id=? AND workspace_id=? AND project_id=?', [idOf(affiliateId, 'Affiliate'), scope.workspaceId, scope.projectId]);
  if (!a?.tax_form_key) fail(404, 'No tax form on file for that affiliate.');
  return a;
}
// D-A5-077: the snippet a business pastes on its own website, and the lead endpoint it posts to. The lead lands as a
// contact + referral under the link's affiliate (the same shape a form capture makes); outside SALES still come
// through the existing signed sale-key API, never through this public endpoint.
export function outsideScriptFor(scope, campaignId) {
  return A.outsideSiteScript({ appUrl: config.appUrl, campaignId: Number(campaignId) || 0, cookieDays: 30 });
}
export async function outsideLead(input = {}) {
  if (!config.crm.affiliateOutsideSite) fail(403, 'Outside-site affiliate capture is not turned on for this install.');
  const code = String(input.code || '').trim().toLowerCase();
  if (!A.AFF_CODE.test(code)) fail(404, 'Referral link not found');
  const link = await one("SELECT l.*, a.status AS aff_status FROM crm_aff_links l JOIN crm_affiliates a ON a.id=l.affiliate_id AND a.workspace_id=l.workspace_id WHERE l.code=?", [code]);
  if (!link || link.aff_status !== 'active') fail(404, 'Referral link not found');
  if (Number(input.campaign_id) && Number(link.campaign_id) !== Number(input.campaign_id)) fail(404, 'Referral link not found');
  const scope = { workspaceId: Number(link.workspace_id), projectId: Number(link.project_id), userId: null };
  const email = String(input.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Enter an email address.');
  const name = str(input.name || email.split('@')[0], { min: 1, max: 120, label: 'Name' });
  return tx(async (db) => {
    const campaign = await db.get("SELECT * FROM crm_aff_campaigns WHERE id=? AND workspace_id=? AND project_id=? AND status='active'", [link.campaign_id, scope.workspaceId, scope.projectId]);
    if (!campaign) fail(404, 'Referral link not found');
    const en = await db.get("SELECT 1 AS x FROM crm_aff_enrollments WHERE campaign_id=? AND affiliate_id=? AND workspace_id=? AND project_id=? AND status='active'", [campaign.id, link.affiliate_id, scope.workspaceId, scope.projectId]);
    if (!en) fail(404, 'Referral link not found');
    let contact = await db.get('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND LOWER(email)=? ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId, email]);
    if (!contact) contact = { id: Number((await createContact(db, scope, { name, email, source: 'Outside website' })).id) };
    const aff = await db.get('SELECT * FROM crm_affiliates WHERE id=? AND workspace_id=? AND project_id=?', [link.affiliate_id, scope.workspaceId, scope.projectId]);
    const rid = await addReferral(db, scope, aff, Number(contact.id), Number(campaign.id), 'outside');
    return { ok: true, referred: rid != null };
  });
}

export async function portalData(token) {
  if (!/^[a-f0-9]{32}$/.test(String(token || ''))) return null;
  const a = await one("SELECT a.id, a.workspace_id, a.project_id, a.code, a.status, ct.name FROM crm_affiliates a JOIN crm_contacts ct ON ct.id=a.contact_id AND ct.workspace_id=a.workspace_id WHERE a.portal_hash=? AND a.status<>'blocked'", [hashToken(token)]);
  if (!a) return null;
  const w = [a.workspace_id, a.id];
  const [campaigns, links, referrals, commissions, payouts, brand] = await Promise.all([
    q(`SELECT c.id, c.name, c.event, c.commission_kind, c.percent_bp, c.flat_cents, c.recurring, c.net_days, c.terms, c.cookie_days FROM crm_aff_enrollments e JOIN crm_aff_campaigns c ON c.id=e.campaign_id AND c.workspace_id=e.workspace_id WHERE e.workspace_id=? AND e.affiliate_id=? AND e.status='active' AND c.status='active' ORDER BY c.name`, w),
    q('SELECT campaign_id, code, clicks FROM crm_aff_links WHERE workspace_id=? AND affiliate_id=? ORDER BY id DESC LIMIT 50', w),
    q(`SELECT r.created_at, ct.name FROM crm_aff_referrals r JOIN crm_contacts ct ON ct.id=r.contact_id AND ct.workspace_id=r.workspace_id WHERE r.workspace_id=? AND r.affiliate_id=? ORDER BY r.id DESC LIMIT 100`, w),
    q(`SELECT m.kind, m.amount_cents, m.status, m.due_on, m.created_at, ct.name AS customer, c.name AS campaign FROM crm_aff_commissions m JOIN crm_contacts ct ON ct.id=m.contact_id AND ct.workspace_id=m.workspace_id JOIN crm_aff_campaigns c ON c.id=m.campaign_id AND c.workspace_id=m.workspace_id WHERE m.workspace_id=? AND m.affiliate_id=? ORDER BY m.id DESC LIMIT 200`, w),
    q('SELECT amount_cents, method, paid_on, reference FROM crm_aff_payouts WHERE workspace_id=? AND affiliate_id=? ORDER BY id DESC LIMIT 50', w),
    one('SELECT p.name FROM projects p WHERE p.id=? AND p.workspace_id=?', [a.project_id, a.workspace_id]),
  ]);
  const sum = (st) => commissions.filter((c) => c.status === st).reduce((s, c) => s + Number(c.amount_cents), 0);
  // Batch P portal extras, each behind its own flag (absent entirely with the flag off): D-A5-083 campaign media,
  // D-A5-071 the parent + sub-affiliate sign-up link, D-A5-078 the tax-form state.
  const media = config.crm.affiliateMedia ? await q('SELECT campaign_id, title, url FROM crm_aff_campaign_media WHERE workspace_id=? AND project_id=? AND campaign_id IN (SELECT campaign_id FROM crm_aff_enrollments WHERE affiliate_id=? AND workspace_id=? AND status=\'active\') ORDER BY id', [a.workspace_id, a.project_id, a.id, a.workspace_id]) : null;
  const tier = config.crm.affiliateTiers ? await one('SELECT a2.id, a2.tax_form_key, a2.parent_affiliate_id, ct2.name AS parent_name, (SELECT COUNT(*) FROM crm_affiliates s WHERE s.parent_affiliate_id=a2.id AND s.workspace_id=a2.workspace_id) AS subs FROM crm_affiliates a2 LEFT JOIN crm_affiliates p ON p.id=a2.parent_affiliate_id AND p.workspace_id=a2.workspace_id LEFT JOIN crm_contacts ct2 ON ct2.id=p.contact_id AND ct2.workspace_id=a2.workspace_id WHERE a2.id=? AND a2.workspace_id=?', [a.id, a.workspace_id]) : null;
  const tax = config.crm.affiliateTaxForms ? await one('SELECT tax_form_name, tax_form_at, (SELECT require_tax_form FROM crm_aff_settings WHERE workspace_id=? AND project_id=?) AS req FROM crm_affiliates WHERE id=? AND workspace_id=?', [a.workspace_id, a.project_id, a.id, a.workspace_id]) : null;
  return {
    business: brand?.name || '', name: a.name, status: a.status, code: a.code,
    ...(media ? { media: media.map((m) => ({ campaign_id: Number(m.campaign_id), title: m.title, url: m.url })) } : {}),
    ...(tier ? { parent_name: tier.parent_name || null, sub_count: Number(tier.subs || 0), signup_url: `${config.appUrl}/affiliate/join/${a.code}` } : {}),
    ...(tax ? { tax_form: tax.tax_form_at ? { name: tax.tax_form_name, at: tax.tax_form_at } : null, tax_form_required: Number(tax.req || 0) === 1 } : {}),
    campaigns: campaigns.map((c) => ({ ...c, summary: A.describe(c) })),
    links: links.map((l) => ({ ...l, url: `${config.appUrl}/a/${l.code}` })),
    stats: { clicks: links.reduce((s, l) => s + Number(l.clicks), 0), leads: referrals.length, customers: new Set(commissions.filter((c) => c.kind === 'sale' && c.status !== 'denied').map((c) => c.customer)).size, pending_cents: sum('pending'), approved_cents: sum('approved'), paid_cents: sum('paid') },
    referrals: referrals.map((r) => ({ at: r.created_at, who: A.shortName(r.name) })),
    commissions: commissions.map((c) => ({ kind: c.kind, amount_cents: Number(c.amount_cents), status: c.status, due_on: c.due_on, at: c.created_at, customer: A.shortName(c.customer), campaign: c.campaign })),
    payouts: payouts.map((p) => ({ amount_cents: Number(p.amount_cents), method: p.method, paid_on: p.paid_on, reference: p.reference })),
  };
}

// ---------------------------------------------------------------- CSV import (affiliates and commissions from another tool)
const norm = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');
function readCsv(csv) {
  let rows;
  try { rows = parseCsv(String(csv || ''), { maxBytes: 512000 }); } catch (e) { fail(e.statusCode || 400, e.message); }
  if (rows.length < 2) fail(400, 'Paste a header row and at least one data row');
  if (rows.length > 1001) fail(400, 'Import up to 1,000 rows at a time');
  const head = rows[0].map(norm);
  return rows.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, String(r[i] ?? '').trim()])));
}
const pick = (row, ...keys) => { for (const k of keys) if (row[k]) return row[k]; return ''; };
// kind affiliates: email, name (or first_name + last_name), campaign (name), code. kind commissions: affiliate_email, campaign, amount,
// status (pending|approved|denied|paid), date, customer_email, reference. Rows that cannot be matched are listed, nothing is guessed.
export async function importCsv(scope, input) {
  const kind = input.kind === 'commissions' ? 'commissions' : 'affiliates';
  const rows = readCsv(input.csv);
  const out = { kind, created: 0, skipped: 0, problems: [] };
  const camps = new Map((await q('SELECT id, name FROM crm_aff_campaigns WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).map((c) => [c.name.toLowerCase(), c]));
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]; const line = i + 2;
    try {
      await tx(async (db) => {
        if (kind === 'affiliates') {
          const email = emailOf(pick(row, 'email', 'affiliate_email'));
          if (!email) fail(400, 'No email');
          const name = pick(row, 'name', 'full_name') || [pick(row, 'first_name'), pick(row, 'last_name')].filter(Boolean).join(' ') || email;
          const have = await db.get('SELECT id FROM crm_contacts WHERE project_id=? AND workspace_id=? AND email=? AND merged_into_id IS NULL', [scope.projectId, scope.workspaceId, email]);
          const contactId = have ? Number(have.id) : Number((await createContact(db, scope, { name, email, source: 'affiliate import' })).id);
          const { affiliate, created } = await ensureAffiliate(db, scope, contactId);
          const wanted = pick(row, 'code', 'ref_id', 'referral_code').toLowerCase().replace(/[^a-z0-9]/g, '');
          if (created && A.AFF_CODE.test(wanted)) { try { await db.run('UPDATE crm_affiliates SET code=? WHERE id=? AND workspace_id=? AND project_id=?', [wanted, affiliate.id, scope.workspaceId, scope.projectId]); } catch (e) { if (e.errno !== 1062) throw e; } }
          const cname = pick(row, 'campaign', 'campaign_name').toLowerCase();
          if (cname) { const c = camps.get(cname); if (!c) fail(400, `No campaign named "${cname}" (make it first)`); await setEnrollmentTx(db, scope, affiliate, await ownCampaign(db, scope, c.id), 'add'); }
          if (created) out.created++; else out.skipped++;
        } else {
          const email = emailOf(pick(row, 'affiliate_email', 'affiliate', 'email'));
          const a = email ? await db.get('SELECT a.* FROM crm_affiliates a JOIN crm_contacts c ON c.id=a.contact_id AND c.workspace_id=a.workspace_id WHERE a.workspace_id=? AND a.project_id=? AND c.email=?', [scope.workspaceId, scope.projectId, email]) : null;
          if (!a) fail(400, 'No affiliate with that email (import affiliates first)');
          const camp = camps.get(pick(row, 'campaign', 'campaign_name').toLowerCase());
          if (!camp) fail(400, 'No campaign with that name');
          const cust = emailOf(pick(row, 'customer_email', 'customer', 'lead_email'));
          const cc = cust ? await db.get('SELECT id FROM crm_contacts WHERE project_id=? AND workspace_id=? AND email=? AND merged_into_id IS NULL', [scope.projectId, scope.workspaceId, cust]) : null;
          const contactId = cc ? Number(cc.id) : Number(a.contact_id);
          const amount = A.centsFrom(pick(row, 'amount', 'commission', 'commission_amount'), 'Amount');
          const status = A.COMMISSION_STATUSES.includes(pick(row, 'status').toLowerCase()) ? pick(row, 'status').toLowerCase() : 'pending';
          const date = /^\d{4}-\d{2}-\d{2}/.test(pick(row, 'date', 'created_at')) ? pick(row, 'date', 'created_at').slice(0, 10) : today();
          const ref = (pick(row, 'reference', 'id') || `${amount}-${date}-${cust || line}`).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 50);
          const r = await db.run("INSERT IGNORE INTO crm_aff_commissions (workspace_id, project_id, campaign_id, affiliate_id, contact_id, kind, ref_key, base_cents, amount_cents, status, due_on, note, created_at) VALUES (?,?,?,?,?,'sale',?,0,?,?,?,'Imported',?)",
            [scope.workspaceId, scope.projectId, camp.id, a.id, contactId, `import:${ref}`, amount, status, date, `${date} 00:00:00`]);
          if (r.affectedRows) out.created++; else out.skipped++;
        }
      });
    } catch (e) { if (!e.crm) throw e; out.problems.push({ line, error: e.message }); }
  }
  return out;
}

// ---------------------------------------------------------------- workflow steps (called from workflows.executeStep)
export async function workflowStep(db, scope, run, step, contact, { dry = false } = {}) {
  const cfg = step.config || {};
  const W = run.workspace_id;
  const s = { workspaceId: W, projectId: run.project_id, userId: null };
  if (step.type === 'add_to_affiliate_manager') {
    let camp = null;
    if (cfg.campaign_id) { camp = await db.get('SELECT * FROM crm_aff_campaigns WHERE id=? AND workspace_id=? AND project_id=?', [Number(cfg.campaign_id) || 0, W, run.project_id]); if (!camp) return { outcome: 'failed', detail: 'That affiliate campaign no longer exists' }; }
    if (dry) return { outcome: 'ok', detail: `Would make ${contact.name} an affiliate${camp ? ` in ${camp.name}` : ''}` };
    const { affiliate, created } = await ensureAffiliate(db, s, contact.id);
    if (camp) await setEnrollmentTx(db, s, affiliate, camp, 'add');
    return { outcome: 'ok', detail: `${created ? 'Affiliate created' : 'Already an affiliate'} (code ${affiliate.code})${camp ? `, in ${camp.name}` : ''}` };
  }
  const aff = await db.get('SELECT * FROM crm_affiliates WHERE project_id=? AND contact_id=? AND workspace_id=?', [run.project_id, contact.id, W]);
  if (!aff) return { outcome: 'skipped', detail: 'This contact is not an affiliate' };
  if (step.type === 'update_affiliate') {
    const sets = []; const args = [];
    if (cfg.status) { if (!A.AFFILIATE_STATUSES.includes(cfg.status)) return { outcome: 'failed', detail: 'Status must be pending, active or blocked' }; sets.push('status=?'); args.push(cfg.status); }
    if (cfg.payout_note !== undefined && cfg.payout_note !== '') { sets.push('payout_note=?'); args.push(String(cfg.payout_note).slice(0, 200)); }
    if (!sets.length) return { outcome: 'skipped', detail: 'Nothing to change' };
    if (dry) return { outcome: 'ok', detail: `Would update the affiliate (${sets.map((x) => x.split('=')[0]).join(', ')})` };
    await db.run(`UPDATE crm_affiliates SET ${sets.join(', ')} WHERE id=? AND workspace_id=? AND project_id=?`, [...args, aff.id, W, run.project_id]);
    return { outcome: 'ok', detail: `Affiliate updated (${sets.map((x) => x.split('=')[0]).join(', ')})` };
  }
  // add_remove_from_affiliate_campaign
  const camp = await db.get('SELECT * FROM crm_aff_campaigns WHERE id=? AND workspace_id=? AND project_id=?', [Number(cfg.campaign_id) || 0, W, run.project_id]);
  if (!camp) return { outcome: 'failed', detail: 'That affiliate campaign no longer exists' };
  const mode = cfg.mode === 'remove' ? 'remove' : 'add';
  if (dry) return { outcome: 'ok', detail: `Would ${mode} the affiliate ${mode === 'add' ? 'to' : 'from'} ${camp.name}` };
  const r = await setEnrollmentTx(db, s, aff, camp, mode);
  return { outcome: 'ok', detail: r.changed ? `Affiliate ${mode === 'add' ? 'added to' : 'removed from'} ${camp.name}` : `Affiliate already ${mode === 'add' ? 'in' : 'out of'} ${camp.name}` };
}

// W4.2: the affiliate a workflow step names: an affiliate code or a number of this project, else (sales only) the affiliate who referred the contact.
async function affiliateForStep(db, scope, ref, contactId, { referrer = false } = {}) {
  const key = String(ref || '').trim();
  if (key) {
    return /^\d+$/.test(key)
      ? db.get('SELECT * FROM crm_affiliates WHERE id=? AND workspace_id=? AND project_id=?', [Number(key), scope.workspaceId, scope.projectId])
      : db.get('SELECT * FROM crm_affiliates WHERE code=? AND workspace_id=? AND project_id=?', [key, scope.workspaceId, scope.projectId]);
  }
  if (!referrer) return null;
  const r = await db.get('SELECT affiliate_id FROM crm_aff_referrals WHERE project_id=? AND contact_id=? AND workspace_id=?', [scope.projectId, contactId, scope.workspaceId]);
  return r ? db.get('SELECT * FROM crm_affiliates WHERE id=? AND workspace_id=? AND project_id=?', [r.affiliate_id, scope.workspaceId, scope.projectId]) : null;
}
// Add Lead under an Affiliate: the contact becomes that affiliate's lead (one referring affiliate per contact; a lead already credited stays put).
export async function workflowLead(db, scope, { contactId, ref, campaignId }) {
  const a = await affiliateForStep(db, scope, ref, contactId);
  if (!a) return { ok: false, detail: 'No affiliate with that code or number in this project' };
  if (a.status !== 'active') return { ok: false, detail: 'That affiliate is not active' };
  if (Number(a.contact_id) === Number(contactId)) return { ok: false, detail: 'An affiliate cannot refer themselves' };
  let camp = null;
  if (campaignId) {
    camp = await db.get('SELECT id FROM crm_aff_campaigns WHERE id=? AND workspace_id=? AND project_id=?', [campaignId, scope.workspaceId, scope.projectId]);
    if (!camp) return { ok: false, detail: 'That affiliate campaign does not exist' };
    if (!await db.get("SELECT 1 AS x FROM crm_aff_enrollments WHERE campaign_id=? AND affiliate_id=? AND workspace_id=? AND status='active'", [camp.id, a.id, scope.workspaceId])) return { ok: false, detail: 'The affiliate is not in that campaign' };
  }
  const id = await addReferral(db, scope, a, Number(contactId), camp ? Number(camp.id) : null, 'workflow');
  return id ? { ok: true, detail: `Lead added under affiliate ${a.code}` } : { ok: false, detail: 'This contact already has a referring affiliate' };
}
// Add Manual Sale for an Affiliate: a pending commission on a sale campaign the affiliate is in, worked out by the campaign's own rule from the amount.
export async function workflowSale(db, scope, { contactId, ref, campaignId, baseCents, refKey }) {
  const a = await affiliateForStep(db, scope, ref, contactId, { referrer: true });
  if (!a) return { ok: false, detail: 'No affiliate: name one, or the contact needs a referring affiliate' };
  if (a.status !== 'active') return { ok: false, detail: 'That affiliate is not active' };
  const camp = await db.get("SELECT * FROM crm_aff_campaigns WHERE id=? AND workspace_id=? AND project_id=? AND status='active' AND event='sale'", [campaignId || 0, scope.workspaceId, scope.projectId]);
  if (!camp) return { ok: false, detail: 'That is not an active sale campaign of this project' };
  if (!await db.get("SELECT 1 AS x FROM crm_aff_enrollments WHERE campaign_id=? AND affiliate_id=? AND workspace_id=? AND status='active'", [camp.id, a.id, scope.workspaceId])) return { ok: false, detail: 'The affiliate is not in that campaign' };
  const id = await addCommission(db, scope, { campaign: camp, affiliate: a, contactId: Number(contactId), kind: 'sale', refKey: String(refKey), base: Number(baseCents) });
  return id ? { ok: true, detail: `Sale recorded for affiliate ${a.code}; the commission is pending approval` } : { ok: false, detail: 'No commission earned (the campaign rule pays nothing on this amount, or this sale was already recorded)' };
}
