// src/pm/seller-card.js — Property Management RF7: the seller's showing card, /share/showing/<32 hex> (spec route 22,
// Decision 4, Permissions "Seller showing card"). One live card per property: a pm_portal_links row of kind 'seller'
// with property_id set (migration 222); a new card turns the old one off; a revoked token, or a card whose property is
// archived, is a 404 (src/routes/pm-share.js). What the card shows: that property's showings that are not canceled, with
// the time, the kind, the buyer's agent's name and the status; the answer buttons on the ones waiting; the feedback
// (rating, price view, note) and its roll-up. Never another property, the agent's contact id, email or phone, the
// appointment notes, the seller's own note, the Job Log or any staff field: the queries below select none of them.
// Making or turning off a card needs properties.edit (src/tools/field-pm-listing.js); it lists no amount. Nothing is sent.
import { q, one } from '../db.js';
import { fail, idOf, activity } from '../crm/store.js';
import { writeLog, retryTx, BUSINESS_TZ } from '../field/store.js';
import { localLabel } from '../crm/calendar.js';
import { brandOf } from '../field/share-pages.js';
import { newToken } from './portal.js';
import { hashToken, tokenHint } from '../util/token-hash.js';
import { requirePropertyAccess } from './access.js';
import { answerShowing, withAppointment, liveOf, LIVE_COLS, LIVE_START_MS, releaseSlot, rollup, KIND_LABELS, STATUS_LABELS, PRICE_LABELS, LOG } from './showings.js';

const TOKEN = /^[a-f0-9]{32}$/;
export const sellerPath = (token) => `/share/showing/${token}`;

async function lockProperty(db, scope, id, { live = true } = {}) {
  const pid = idOf(id, 'Property');
  await requirePropertyAccess(scope, pid);
  const p = await db.get('SELECT id, name, archived_at FROM pm_properties WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [pid, scope.workspaceId, scope.projectId]);
  if (!p) fail(404, 'Property not found');
  if (live && p.archived_at) fail(409, 'This property is archived. Restore it first.');
  return p;
}
const REVOKE = "UPDATE pm_portal_links SET revoked_at=NOW(3) WHERE workspace_id=? AND project_id=? AND kind='seller' AND property_id=? AND revoked_at IS NULL";

// ---------- staff: make, turn off, read ----------
export async function createSellerLink(scope, input = {}) {
  return retryTx(async (db) => {
    const p = await lockProperty(db, scope, input.property_id);
    await db.run(REVOKE, [scope.workspaceId, scope.projectId, p.id]);
    const token = newToken();
    await db.run("INSERT INTO pm_portal_links (workspace_id, project_id, kind, property_id, token_hash, token_hint, created_by) VALUES (?,?,'seller',?,?,?,?)", [scope.workspaceId, scope.projectId, p.id, hashToken(token), tokenHint(token), scope.userId ?? null]);
    await writeLog(db, scope, null, LOG, `Seller showing card made for "${p.name}" (any earlier card turned off)`);
    await activity(db, scope, 'pm.seller_card.created', p.id, p.name);
    return { property_id: Number(p.id), token, path: sellerPath(token) };
  });
}
export async function revokeSellerLink(scope, input = {}) {
  return retryTx(async (db) => {
    const p = await lockProperty(db, scope, input.property_id, { live: false });
    const r = await db.run(REVOKE, [scope.workspaceId, scope.projectId, p.id]);
    if (!r.affectedRows) fail(404, 'This property has no live showing card');
    await writeLog(db, scope, null, LOG, `Seller showing card for "${p.name}" turned off`);
    await activity(db, scope, 'pm.seller_card.revoked', p.id, p.name);
    return { property_id: Number(p.id), revoked: true };
  });
}
export async function sellerLinkFor(scope, propertyId) {
  const pid = idOf(propertyId, 'Property');
  await requirePropertyAccess(scope, pid);
  const l = await one("SELECT token_hint, created_at, views, last_viewed_at FROM pm_portal_links WHERE workspace_id=? AND project_id=? AND kind='seller' AND property_id=? AND revoked_at IS NULL ORDER BY id DESC LIMIT 1", [scope.workspaceId, scope.projectId, pid]);
  return l ? { token_hint: l.token_hint || '', path: null, created_at: l.created_at, views: Number(l.views || 0), last_viewed_at: l.last_viewed_at || null } : null;
}

// ---------- public: the link and what it shows ----------
export async function readSellerLink(token) {
  const t = String(token ?? '');
  if (!TOKEN.test(t)) return null;
  const row = await one(`SELECT l.*, p.name AS property_name FROM pm_portal_links l
    JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id AND p.archived_at IS NULL
    WHERE l.token_hash=? AND l.kind='seller' AND l.revoked_at IS NULL`, [hashToken(t)]);
  return row ? { ...row, token: t } : null; // the visitor's own token (see readOwnerLink)
}
export async function bumpSellerViews(link) { await q('UPDATE pm_portal_links SET views=views+1, last_viewed_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=?', [link.id, link.workspace_id, link.project_id]); }

const whenOf = (startsAt, tz) => localLabel(new Date(startsAt).toISOString(), tz || BUSINESS_TZ);
export async function sellerView(link, { flash = '', error = '' } = {}) {
  const [brand, prop] = await Promise.all([brandOf(link.workspace_id), one('SELECT name, city, state FROM pm_properties WHERE id=? AND workspace_id=? AND project_id=?', [link.property_id, link.workspace_id, link.project_id])]);
  const scopeArgs = [link.workspace_id, link.project_id, link.property_id];
  // The appointment's live time and status (src/pm/showings.js liveOf): a showing canceled on the calendar is off the card.
  const rows = (await q(`SELECT s.id, s.kind, s.starts_at, s.ends_at, s.agent_name, s.status, ${LIVE_COLS}, c.timezone
    FROM rf_showings s LEFT JOIN crm_appointments ap ON ap.id=s.appointment_id LEFT JOIN crm_calendars c ON c.id=ap.calendar_id
    WHERE s.workspace_id=? AND s.project_id=? AND s.property_id=? AND s.status<>'canceled' ORDER BY ${LIVE_START_MS}, s.id LIMIT 300`, scopeArgs))
    .map((r) => { const live = liveOf(r); return { ...r, starts_at: live.startsAt, ends_at: live.endsAt, status: live.status }; })
    .filter((r) => r.status !== 'canceled');
  const fb = await q(`SELECT f.rating, f.price_view, f.note, s.starts_at, s.ends_at, ${LIVE_COLS}, c.timezone
    FROM rf_showing_feedback f JOIN rf_showings s ON s.id=f.showing_id LEFT JOIN crm_appointments ap ON ap.id=s.appointment_id LEFT JOIN crm_calendars c ON c.id=ap.calendar_id
    WHERE s.workspace_id=? AND s.project_id=? AND s.property_id=? ORDER BY f.id DESC LIMIT 200`, scopeArgs);
  const now = Date.now(); const base = sellerPath(link.token);
  const item = (r) => ({
    id: Number(r.id), kind_label: KIND_LABELS[r.kind] || r.kind, when: whenOf(r.starts_at, r.timezone), agent_name: r.agent_name || '',
    status: r.status, status_label: STATUS_LABELS[r.status] || r.status, can_answer: r.status === 'requested' && new Date(r.starts_at).getTime() > now, post_url: `${base}/showing/${r.id}`,
  });
  const ended = (r) => new Date(r.ends_at).getTime() < now;
  return {
    title: 'Showings', brand, token: link.token, flash, error,
    property: { name: prop ? prop.name : '', place: prop ? [prop.city, prop.state].filter(Boolean).join(', ') : '' },
    upcoming: rows.filter((r) => !ended(r)).map(item),
    past: rows.filter((r) => ended(r) && ['approved', 'done'].includes(r.status)).slice(-20).reverse().map(item),
    feedback: fb.map((f) => ({ when: whenOf(liveOf(f).startsAt, f.timezone), rating: f.rating == null ? null : Number(f.rating), price_label: f.price_view ? PRICE_LABELS[f.price_view] : '', note: f.note || '' })),
    rollup: rollup(fb),
  };
}
// Route 22's POST: approve or decline one of this property's showings. The showing must be this card's property's;
// anything else is a 404. The answer is logged on the job (or the project) and in crm_activity (answerShowing).
export async function decideFromSellerCard(link, showingId, input = {}) {
  const scope = { workspaceId: link.workspace_id, projectId: link.project_id, userId: null };
  const id = Number(showingId);
  if (!Number.isSafeInteger(id) || id <= 0) fail(404, 'Showing not found');
  const r = await retryTx(async (db) => {
    const row = await db.get(`SELECT s.*, p.name AS property_name FROM rf_showings s JOIN pm_properties p ON p.id=s.property_id
      WHERE s.id=? AND s.workspace_id=? AND s.project_id=? AND s.property_id=? FOR UPDATE`, [id, link.workspace_id, link.project_id, link.property_id]);
    if (!row) fail(404, 'Showing not found');
    return answerShowing(db, scope, await withAppointment(db, row), input, 'portal');
  });
  if (r.status === 'declined') await releaseSlot(scope, r.appointment_id);
  return { id: r.id, status: r.status }; // the public answer carries no internal id (appointment, job, property)
}
