// src/memberships/access.js - offers and who has them (GHL parity wave 2, lane 10, migration 284).
//
// An offer bundles courses (and, from migration 286, community groups). A member holds an offer through a mem_access row: active or revoked.
// Course access is derived: a member can open a course while ANY active offer includes it (src/memberships/courses.js courseGrantedAt).
// Granting and revoking raise the workflow events (Offer / Product Access Granted / Removed, New Signup, Group Access) inside the same
// transaction. Nothing here charges a card: a paid offer is granted by staff, by a workflow ("Course grant offer" after a payment trigger),
// or by a level unlock rule. The offer's price_id only records which catalog price (crm_prices) it is sold at.
import { sendWelcome } from './welcome.js'; // W4.1 D-A3-071
import crypto from 'node:crypto';
import { q } from '../db.js';
import { tx, txRetry, activity } from '../crm/store.js';
import { emitEvent } from '../crm/events.js';
import { hooks, joinGroup, leaveGroup } from './groups-core.js';
import { issueCredential } from './courses.js';
import { memberForContact, readMember, notify } from './members.js';
import { bad, clip, idOf, optId, optInt, optDay, enumOf, LIVE_GRANT } from './util.js';
import { config } from '../config.js';

const own = (scope) => [scope.workspaceId, scope.projectId];
export const OFFER_STATUSES = ['active', 'archived'];
// W8.1 S-244: a draft offer is saved but can never be granted. Listed only with CRM_MEMBERSHIP_OFFER_DRAFTS on.
export const OFFER_DRAFT = 'draft';
const offerStatuses = (existing) => (config.crm.membershipOfferDrafts || existing === OFFER_DRAFT ? [...OFFER_STATUSES, OFFER_DRAFT] : OFFER_STATUSES);

export async function offerRow(db, scope, id) {
  const o = await db.get('SELECT * FROM mem_offers WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Offer'), ...own(scope)]);
  if (!o) bad('Offer not found', 404);
  return o;
}
const coursesOf = (db, scope, offerId) => db.all('SELECT c.id, c.title, c.welcome_badge FROM mem_offer_courses oc JOIN mem_courses c ON c.id=oc.course_id AND c.workspace_id=oc.workspace_id WHERE oc.offer_id=? AND oc.workspace_id=? AND oc.project_id=? ORDER BY c.id', [offerId, ...own(scope)]);
const groupsOf = (db, scope, offerId) => db.all('SELECT g.id, g.title, g.access FROM mem_offer_groups og JOIN mem_groups g ON g.id=og.group_id AND g.workspace_id=og.workspace_id WHERE og.offer_id=? AND og.workspace_id=? AND og.project_id=? ORDER BY g.id', [offerId, ...own(scope)]);
const reachable = async (db, scope, memberId) => new Set((await db.all(`SELECT DISTINCT oc.course_id FROM mem_access a JOIN mem_offer_courses oc ON oc.offer_id=a.offer_id AND oc.workspace_id=a.workspace_id WHERE a.member_id=? AND a.workspace_id=? AND a.project_id=? AND a.status='active' AND ${LIVE_GRANT}`, [memberId, ...own(scope)])).map((r) => Number(r.course_id)));

export async function saveOffer(scope, input = {}) {
  return tx(async (db) => {
    const title = clip(input.title, 160, 'Title', { min: 1 });
    const description = clip(input.description, 2000, 'Description') || null;
    const priceId = optId(input.price_id, 'Price');
    if (priceId && !(await db.get('SELECT 1 AS x FROM crm_prices WHERE id=? AND workspace_id=? AND project_id=?', [priceId, ...own(scope)]))) bad('Price not found', 404);
    const courseIds = [...new Set([].concat(input.course_ids ?? []).filter((x) => x !== '').map((x) => idOf(x, 'Course')))];
    const groupIds = [...new Set([].concat(input.group_ids ?? []).filter((x) => x !== '').map((x) => idOf(x, 'Group')))];
    for (const id of courseIds) if (!(await db.get('SELECT 1 AS x FROM mem_courses WHERE id=? AND workspace_id=? AND project_id=?', [id, ...own(scope)]))) bad('Course not found', 404);
    for (const id of groupIds) if (!(await db.get('SELECT 1 AS x FROM mem_groups WHERE id=? AND workspace_id=? AND project_id=?', [id, ...own(scope)]))) bad('Group not found', 404);
    const existing = input.id ? await offerRow(db, scope, input.id) : null;
    const status = enumOf(input.status, offerStatuses(existing?.status), 'Status', existing?.status === OFFER_DRAFT ? OFFER_DRAFT : 'active');
    // W8.1 D-A4-117: the access window is written only with its flag on; a window already set is never cleared by a save with the flag off.
    const win = config.crm.membershipAccessWindow ? { access_days: optInt(input.access_days, 'Access length (days)', { min: 1, max: 3650 }), opens_on: optDay(input.opens_on, 'Access opens on') } : null;
    let id;
    if (existing) {
      const o = existing;
      await db.run('UPDATE mem_offers SET title=?, description=?, price_id=?, status=? WHERE id=? AND workspace_id=? AND project_id=?', [title, description, priceId, status, o.id, ...own(scope)]);
      id = Number(o.id);
    } else {
      const r = await db.run('INSERT INTO mem_offers (workspace_id, project_id, title, description, price_id, status) VALUES (?,?,?,?,?,?)', [...own(scope), title, description, priceId, status]);
      id = Number(r.insertId);
    }
    if (win) await db.run('UPDATE mem_offers SET access_days=?, opens_on=? WHERE id=? AND workspace_id=? AND project_id=?', [win.access_days, win.opens_on, id, ...own(scope)]);
    await db.run('DELETE FROM mem_offer_courses WHERE offer_id=? AND workspace_id=? AND project_id=?', [id, ...own(scope)]);
    await db.run('DELETE FROM mem_offer_groups WHERE offer_id=? AND workspace_id=? AND project_id=?', [id, ...own(scope)]);
    for (const c of courseIds) await db.run('INSERT INTO mem_offer_courses (workspace_id, project_id, offer_id, course_id) VALUES (?,?,?,?)', [...own(scope), id, c]);
    for (const g of groupIds) await db.run('INSERT IGNORE INTO mem_offer_groups (workspace_id, project_id, offer_id, group_id) VALUES (?,?,?,?)', [...own(scope), id, g]);
    // A paid group names its offer on the group itself: keep that link when the offer is saved from this side.
    await db.run("INSERT IGNORE INTO mem_offer_groups (workspace_id, project_id, offer_id, group_id) SELECT workspace_id, project_id, ?, id FROM mem_groups WHERE offer_id=? AND access='paid' AND workspace_id=? AND project_id=?", [id, id, ...own(scope)]);
    // D-A4-104 (Batch C, flag on only): a priced, active offer gets its shareable checkout token, once.
    if (checkoutOn() && priceId && status === 'active') await ensureCheckoutToken(db, scope, { id, checkout_token: existing?.checkout_token ?? null });
    return { id };
  });
}
// status (W8.1 S-244, flag on only): list just the active, archived or draft offers. With the flag off the filter is ignored.
// Batch C (D-A4-105): an auto_course offer is the hidden single-course offer the course form keeps; it is never listed.
export async function listOffers(scope, { status = '' } = {}) {
  const only = config.crm.membershipOfferDrafts && offerStatuses().includes(String(status)) ? String(status) : '';
  const rows = await q(`SELECT o.*, (SELECT COUNT(*) FROM mem_access a WHERE a.offer_id=o.id AND a.workspace_id=o.workspace_id AND a.status='active' AND ${LIVE_GRANT}) AS holders,
      p.label AS price_label, p.amount_cents FROM mem_offers o LEFT JOIN crm_prices p ON p.id=o.price_id AND p.workspace_id=o.workspace_id
    WHERE o.workspace_id=? AND o.project_id=? AND o.auto_course=0${only ? ' AND o.status=?' : ''} ORDER BY o.id DESC`, only ? [...own(scope), only] : own(scope));
  const out = [];
  for (const o of rows) {
    out.push({ ...o, id: Number(o.id), holders: Number(o.holders), courses: await coursesOf({ all: q }, scope, o.id), groups: await groupsOf({ all: q }, scope, o.id) });
  }
  return out;
}

// ---------- grant ----------
export async function grantOffer(db, scope, memberId, offerId, { source = 'staff', welcome = true } = {}) {
  const o = await offerRow(db, scope, offerId);
  if (o.status === OFFER_DRAFT) bad('That offer is still a draft', 409);
  if (o.status !== 'active') bad('That offer is archived', 409);
  const m = await readMember(scope, memberId, db);
  if (m.status !== 'active') bad('This member is blocked', 409);
  // A grant whose window has lapsed is renewed by a new grant (W8.1 D-A4-117); a live one is left alone.
  const have = await db.get('SELECT a.*, (a.ends_at IS NOT NULL AND a.ends_at <= NOW(3)) AS lapsed FROM mem_access a WHERE a.member_id=? AND a.offer_id=? AND a.workspace_id=? AND a.project_id=? FOR UPDATE', [m.id, o.id, ...own(scope)]);
  if (have?.status === 'active' && !have.lapsed) return { granted: false, offer_id: Number(o.id) };
  const before = await reachable(db, scope, m.id);
  if (have) await db.run("UPDATE mem_access SET status='active', source=?, granted_at=NOW(3), revoked_at=NULL WHERE id=? AND workspace_id=? AND project_id=?", [String(source).slice(0, 12), have.id, ...own(scope)]);
  else {
    try { await db.run('INSERT INTO mem_access (workspace_id, project_id, member_id, offer_id, source) VALUES (?,?,?,?,?)', [...own(scope), m.id, o.id, String(source).slice(0, 12)]); }
    catch (e) { if (e.errno === 1062) return { granted: false, offer_id: Number(o.id) }; throw e; } // a racing grant got there first
  }
  // The window is set from the offer at grant time. An offer with no window clears any old one on this grant (only when there is one to clear).
  const grantRow = await db.get('SELECT id, starts_at, ends_at FROM mem_access WHERE member_id=? AND offer_id=? AND workspace_id=? AND project_id=?', [m.id, o.id, ...own(scope)]);
  if (o.access_days != null || o.opens_on != null || grantRow.starts_at != null || grantRow.ends_at != null) {
    await db.run('UPDATE mem_access SET starts_at=IF(? IS NOT NULL AND ? > NOW(3), ?, NULL), ends_at=IF(? IS NULL, NULL, DATE_ADD(NOW(3), INTERVAL ? DAY)) WHERE id=? AND workspace_id=? AND project_id=?',
      [o.opens_on, o.opens_on, o.opens_on, o.access_days, o.access_days, grantRow.id, ...own(scope)]);
  }
  const courses = await coursesOf(db, scope, o.id);
  const groups = await groupsOf(db, scope, o.id);
  const ev = (type, payload) => (m.contact_id != null ? emitEvent(db, scope, type, m.contact_id, { member_id: Number(m.id), offer_id: Number(o.id), source, ...payload }) : null);
  await activity(db, scope, 'membership.offer_granted', o.id, `${m.display_name}: ${o.title} (${source})`);
  await ev('offer_access_granted', {});
  if (!have) await ev('new_signup', { course_id: courses[0] ? Number(courses[0].id) : '' });
  if (!have && welcome) await sendWelcome(db, scope, m, await db.get('SELECT * FROM mem_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])); // W4.1 D-A3-071: the welcome email (off unless Memberships > Settings turns it on)
  for (const c of courses) {
    if (before.has(Number(c.id))) continue;
    await ev('product_access_granted', { course_id: Number(c.id) });
    if (Number(c.welcome_badge)) await issueCredential(db, scope, m, { kind: 'badge', courseId: c.id, title: `Welcome to ${c.title}`, source: 'welcome' });
    await notify(db, scope, m.id, { title: `You can now open ${c.title}`, href: `/course/${c.id}` });
  }
  for (const g of groups) await joinGroup(db, scope, m.id, g.id, { source: 'offer' });
  return { granted: true, offer_id: Number(o.id), courses: courses.length, groups: groups.length };
}
hooks.grantOffer = grantOffer;

// ---------- revoke ----------
export async function revokeOffer(db, scope, memberId, offerId, { source = 'staff' } = {}) {
  const o = await offerRow(db, scope, offerId);
  const m = await readMember(scope, memberId, db);
  const have = await db.get("SELECT id FROM mem_access WHERE member_id=? AND offer_id=? AND workspace_id=? AND project_id=? AND status='active' FOR UPDATE", [m.id, o.id, ...own(scope)]);
  if (!have) return { revoked: false, offer_id: Number(o.id) };
  const before = await reachable(db, scope, m.id);
  await db.run("UPDATE mem_access SET status='revoked', revoked_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=?", [have.id, ...own(scope)]);
  const after = await reachable(db, scope, m.id);
  const ev = (type, payload) => (m.contact_id != null ? emitEvent(db, scope, type, m.contact_id, { member_id: Number(m.id), offer_id: Number(o.id), source, ...payload }) : null);
  await activity(db, scope, 'membership.offer_revoked', o.id, `${m.display_name}: ${o.title} (${source})`);
  await ev('offer_access_removed', {});
  for (const c of await coursesOf(db, scope, o.id)) if (before.has(Number(c.id)) && !after.has(Number(c.id))) await ev('product_access_removed', { course_id: Number(c.id) });
  // Paid groups close with the offer unless another active offer still includes them. Open and invite groups are left alone.
  for (const g of await groupsOf(db, scope, o.id)) {
    if (g.access !== 'paid') continue;
    const still = await db.get("SELECT 1 AS x FROM mem_access a JOIN mem_offer_groups og ON og.offer_id=a.offer_id AND og.workspace_id=a.workspace_id WHERE a.member_id=? AND a.workspace_id=? AND a.project_id=? AND a.status='active' AND " + LIVE_GRANT + " AND og.group_id=?", [m.id, ...own(scope), g.id]);
    if (!still) await leaveGroup(db, scope, m.id, g.id, { source: 'offer' });
  }
  return { revoked: true, offer_id: Number(o.id) };
}

// ---------- staff and workflow entry points ----------
// opts.welcome false (W8.4 contact page): no welcome email. Automations are switched off by the caller, so no event starts a workflow.
export async function grantByStaff(scope, input = {}, opts = {}) {
  return txRetry(async (db) => {
    const m = input.member_id ? await readMember(scope, input.member_id, db) : await memberForContact(db, scope, idOf(input.contact_id, 'Contact'));
    return grantOffer(db, scope, m.id, input.offer_id, { source: input.source || 'staff', welcome: opts.welcome !== false });
  });
}
export async function revokeByStaff(scope, input = {}) {
  return txRetry(async (db) => {
    const m = input.member_id ? await readMember(scope, input.member_id, db) : await memberForContact(db, scope, idOf(input.contact_id, 'Contact'));
    return revokeOffer(db, scope, m.id, input.offer_id, { source: input.source || 'staff' });
  });
}
export async function memberAccess(scope, memberId) {
  return q(`SELECT a.offer_id, a.status, a.source, a.granted_at, a.revoked_at, a.starts_at, a.ends_at, o.title FROM mem_access a JOIN mem_offers o ON o.id=a.offer_id AND o.workspace_id=a.workspace_id
    WHERE a.member_id=? AND a.workspace_id=? AND a.project_id=? ORDER BY a.id DESC`, [idOf(memberId, 'Member'), ...own(scope)]);
}

// ---------- offer checkout (Batch C D-A4-104; flag CRM_MEMBERSHIP_OFFER_CHECKOUT) ----------
// One shareable link per priced offer: /share/offer/<token>. The token is the credential, like a member link; it is
// made once and never rotated by a re-save. Resolving a token gives the offer's own scope, never a caller's.
export const checkoutOn = () => config.crm.membershipOfferCheckout === true;
export const CHECKOUT_TOKEN_RE = /^[a-f0-9]{32}$/;
export async function ensureCheckoutToken(db, scope, offer) {
  if (offer.checkout_token) return offer.checkout_token;
  for (let i = 0; i < 4; i++) {
    const token = crypto.randomBytes(16).toString('hex');
    const r = await db.run('UPDATE mem_offers SET checkout_token=? WHERE id=? AND workspace_id=? AND project_id=? AND checkout_token IS NULL', [token, offer.id, ...own(scope)]);
    if (r.affectedRows) return token;
    const cur = await db.get('SELECT checkout_token FROM mem_offers WHERE id=? AND workspace_id=? AND project_id=?', [offer.id, ...own(scope)]);
    if (cur?.checkout_token) return cur.checkout_token;
  }
  bad('Could not make a checkout link. Try again.', 500);
}
export async function offerByCheckoutToken(token) {
  if (!CHECKOUT_TOKEN_RE.test(String(token ?? ''))) return null;
  const o = await q('SELECT * FROM mem_offers WHERE checkout_token=?', [String(token)]);
  if (!o.length) return null;
  const offer = o[0];
  return { scope: { workspaceId: Number(offer.workspace_id), projectId: Number(offer.project_id), userId: null }, offer };
}
