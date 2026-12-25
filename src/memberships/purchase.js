// src/memberships/purchase.js - buying an offer (GHL parity Batch C, W8.2): GHL-204 (a paid order grants the offers
// whose price was bought), D-A4-104 (one shareable checkout page per offer) and GHL-218 (the one-click upsell with a
// saved card). Money always moves through the existing doors: placeOrder for the order and its invoice,
// chargeSavedCard for a saved card, and orderPaid (src/crm/pay-orders.js) is the single funnel that hears about a
// payment - it calls grantPurchasedOffers below, inside its own transaction, only with CRM_MEMBERSHIP_OFFER_PURCHASE
// on. Nothing here sends a message; granting an offer writes the usual portal welcome notice.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { placeOrder, settleOrderForDocument } from '../crm/pay-orders.js';
import { listMethods, chargeSavedCard } from '../crm/online-pay.js';
import { offerByCheckoutToken, ensureCheckoutToken, grantOffer } from './access.js';
import { memberForContact, settings } from './members.js';
import { bad, clip } from './util.js';
import { config } from '../config.js';

const own = (scope) => [scope.workspaceId, scope.projectId];
const reader = { all: q, get: one };

// ---------- GHL-204: grant offers when an order is marked paid ----------
// Runs inside orderPaid's transaction (db is that transaction). For every distinct catalog price on the order, each
// active offer sold at that price is granted to the buyer's member (found, or made from the contact). The claim row
// in mem_purchase_grants is written first under its unique key, so a replayed payment - or two lines at one price -
// grants nothing twice. Granting itself is grantOffer, so the access window, welcome notice and workflow events are
// the same as any other grant.
export async function grantPurchasedOffers(db, scope, order) {
  const lines = await db.all('SELECT DISTINCT price_id FROM crm_order_lines WHERE order_id=? AND workspace_id=? AND project_id=? AND price_id IS NOT NULL', [order.id, ...own(scope)]);
  let granted = 0;
  for (const line of lines) {
    const offers = await db.all("SELECT id FROM mem_offers WHERE price_id=? AND workspace_id=? AND project_id=? AND status='active'", [line.price_id, ...own(scope)]);
    if (!offers.length) continue;
    const member = await memberForContact(db, scope, order.contact_id);
    if (!member) continue;
    for (const o of offers) {
      const claim = await db.run('INSERT IGNORE INTO mem_purchase_grants (workspace_id, project_id, order_id, offer_id, member_id) VALUES (?,?,?,?,?)', [...own(scope), order.id, o.id, member.id]);
      if (!claim.affectedRows) continue;
      const out = await grantOffer(db, scope, member.id, o.id, { source: 'purchase' });
      if (out?.granted) granted++;
    }
  }
  return { granted };
}

// ---------- D-A4-104: the public checkout page ----------
async function priceOf(scope, offer) {
  if (!offer.price_id) return null;
  const p = await one('SELECT p.id, p.label, p.amount_cents, p.product_id, pr.name AS product FROM crm_prices p JOIN crm_products pr ON pr.id=p.product_id AND pr.workspace_id=p.workspace_id WHERE p.id=? AND p.workspace_id=? AND p.project_id=? AND p.archived_at IS NULL', [offer.price_id, ...own(scope)]);
  return p ? { id: Number(p.id), label: p.label || '', amount_cents: Number(p.amount_cents), product_id: Number(p.product_id), product: p.name } : null;
}
// What the checkout page shows, or null when the link is not a live priced offer.
export async function checkoutFor(token) {
  const found = await offerByCheckoutToken(token);
  if (!found || found.offer.status !== 'active') return null;
  const { scope, offer } = found;
  const price = await priceOf(scope, offer);
  if (!price) return null;
  const st = await settings(scope);
  const courses = await q('SELECT c.title FROM mem_offer_courses oc JOIN mem_courses c ON c.id=oc.course_id AND c.workspace_id=oc.workspace_id WHERE oc.offer_id=? AND oc.workspace_id=? AND oc.project_id=? ORDER BY c.id', [offer.id, ...own(scope)]);
  return { scope, offer: { id: Number(offer.id), title: offer.title, description: offer.description || '' }, price, courses: courses.map((c) => c.title),
    brand: { name: st.portal_name || offer.title, accent: st.accent || '#1f3a5f', logo: st.logo_url || null } };
}
// Place the order for the offer's price, with a coupon when one is given. Tax is the store pricing placeOrder itself
// computes (collecting the buyer's state and ZIP first is D-A4-114, which this page unblocks). The answer is the
// hosted payment address, or a completed order when a gift card covered it in full.
export async function buyOffer(token, input = {}, { appUrl = '' } = {}) {
  const found = await offerByCheckoutToken(token);
  if (!found || found.offer.status !== 'active') bad('This checkout link is not available', 404);
  const { scope, offer } = found;
  const price = await priceOf(scope, offer);
  if (!price) bad('This offer is not for sale right now', 409);
  const done = `${appUrl}/share/offer/${token}/done`;
  const key = crypto.randomUUID();
  const out = await placeOrder(scope, {
    items: [{ product_id: price.product_id, price_id: price.id, quantity: 1 }],
    customer: { name: clip(input.name, 160, 'Name', { min: 1 }), email: String(input.email || '').trim(), phone: clip(input.phone, 40, 'Phone') },
    coupon_code: String(input.coupon_code || '').trim() || undefined,
    request_key: key,
  }, { channel: 'payment_link', source: 'link', successUrl: `${done}?k=${key}`, cancelUrl: `${appUrl}/share/offer/${token}` });
  return { ...out, request_key: key, done_url: `${done}?order=${out.order_id}&k=${key}` };
}

// ---------- GHL-218: the one-click upsell ----------
// After a successful offer purchase, the bought offer's courses may name an upsell offer (mem_courses.upsell_offer_id).
// When that offer is priced and the buyer has a saved card, the done page offers it on one confirm: a new order for
// the upsell price, charged to the saved card through chargeSavedCard; its settlement runs orderPaid, so GHL-204
// grants the upsell like any purchase. The base order's request key is the credential for both calls - it is a
// per-checkout UUID the buyer was handed by their own payment redirect, and it is never listed anywhere.
async function paidBaseOrder(scope, orderId, requestKey) {
  const id = Number(orderId);
  if (!Number.isSafeInteger(id) || id <= 0 || !requestKey) return null;
  const o = await one('SELECT * FROM crm_orders WHERE id=? AND workspace_id=? AND project_id=? AND request_key=?', [id, ...own(scope), String(requestKey)]);
  return o && o.status === 'paid' ? o : null;
}
async function upsellOffersOf(scope, baseOrder) {
  const list = await q(`SELECT DISTINCT o.id, o.title, o.description, o.price_id FROM crm_order_lines l
    JOIN mem_offers bought ON bought.price_id=l.price_id AND bought.workspace_id=l.workspace_id AND bought.project_id=l.project_id
    JOIN mem_offer_courses oc ON oc.offer_id=bought.id AND oc.workspace_id=bought.workspace_id
    JOIN mem_courses c ON c.id=oc.course_id AND c.workspace_id=oc.workspace_id
    JOIN mem_offers o ON o.id=c.upsell_offer_id AND o.workspace_id=c.workspace_id AND o.project_id=c.project_id
    WHERE l.order_id=? AND l.workspace_id=? AND l.project_id=? AND o.status='active' AND o.price_id IS NOT NULL`, [baseOrder.id, ...own(scope)]);
  return list;
}
export async function upsellState(token, orderId, requestKey) {
  if (!config.crm.membershipOneClickUpsell) return { state: 'off' };
  const found = await offerByCheckoutToken(token);
  if (!found) return { state: 'gone' };
  const { scope } = found;
  const base = await paidBaseOrder(scope, orderId, requestKey);
  if (!base) return { state: 'waiting' };
  const member = await memberForContact(reader, scope, base.contact_id);
  const held = new Set((await q("SELECT offer_id FROM mem_access WHERE member_id=? AND workspace_id=? AND project_id=? AND status='active'", [member.id, ...own(scope)])).map((r) => Number(r.offer_id)));
  for (const o of await upsellOffersOf(scope, base)) {
    if (held.has(Number(o.id))) continue;
    const price = await priceOf(scope, o);
    if (!price) continue;
    const cards = await listMethods(scope, base.contact_id);
    if (!cards.length) return { state: 'no_card', upsell: { id: Number(o.id), title: o.title, price_cents: price.amount_cents } };
    return { state: 'ready', upsell: { id: Number(o.id), title: o.title, description: o.description || '', price_cents: price.amount_cents },
      cards: cards.map((c) => ({ id: Number(c.id), brand: c.brand || 'Card', last4: c.last4 || '', is_default: !!Number(c.is_default) })) };
  }
  return { state: 'none' };
}
export async function confirmUpsell(token, { order_id, request_key, upsell_offer_id, method_id } = {}) {
  if (!config.crm.membershipOneClickUpsell) bad('One-click upsells are not turned on for this install.', 403);
  const found = await offerByCheckoutToken(token);
  if (!found) bad('This checkout link is not available', 404);
  const { scope } = found;
  const base = await paidBaseOrder(scope, order_id, request_key);
  if (!base) bad('That purchase is not complete yet', 409);
  const wanted = (await upsellOffersOf(scope, base)).find((o) => Number(o.id) === Number(upsell_offer_id));
  if (!wanted) bad('That upsell is not part of this purchase', 404);
  const price = await priceOf(scope, wanted);
  if (!price) bad('That upsell is not for sale right now', 409);
  const contact = await one('SELECT id, name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [base.contact_id, ...own(scope)]);
  if (!contact) bad('Buyer not found', 404);
  const key = crypto.randomUUID();
  const placed = await placeOrder(scope, {
    items: [{ product_id: price.product_id, price_id: price.id, quantity: 1 }],
    customer: { name: contact.name, email: contact.email, phone: contact.phone },
    request_key: key,
  }, { channel: 'payment_link', source: 'link' });
  const order = await one('SELECT id, document_id FROM crm_orders WHERE id=? AND workspace_id=? AND project_id=?', [placed.order_id, ...own(scope)]);
  if (!order?.document_id) return { charged: false, reason: 'The upsell order has no invoice to charge', order_id: placed.order_id };
  const out = await chargeSavedCard(scope, { documentId: order.document_id, requestKey: key, methodId: method_id || null, source: 'order', channel: 'payment_link' });
  // The charge settles the invoice; the order itself is marked paid from its document (the saved-card transaction
  // carries no order link), which is the funnel that grants the upsell offer like any other purchase.
  if (out.charged) await settleOrderForDocument(scope, order.document_id);
  return { charged: !!out.charged, reason: out.reason || '', order_id: placed.order_id };
}

// ---------- D-A4-105: the price on the course form ----------
// An optional price on the course form keeps a hidden single-course offer (auto_course) whose price is that price;
// the course's buy link is that offer's checkout link. Clearing the price archives the offer, so the link dies with
// it. Runs inside saveCourse's transaction.
export async function syncCourseOffer(db, scope, course, priceId) {
  const found = await db.get(`SELECT o.* FROM mem_offers o JOIN mem_offer_courses oc ON oc.offer_id=o.id AND oc.workspace_id=o.workspace_id
    WHERE o.auto_course=1 AND oc.course_id=? AND o.workspace_id=? AND o.project_id=? LIMIT 1`, [course.id, ...own(scope)]);
  if (!priceId) {
    if (found && found.status !== 'archived') await db.run("UPDATE mem_offers SET status='archived', price_id=NULL WHERE id=? AND workspace_id=? AND project_id=?", [found.id, ...own(scope)]);
    return { offer_id: found ? Number(found.id) : null, active: false };
  }
  let id;
  if (found) {
    await db.run("UPDATE mem_offers SET title=?, price_id=?, status='active' WHERE id=? AND workspace_id=? AND project_id=?", [course.title, priceId, found.id, ...own(scope)]);
    id = Number(found.id);
  } else {
    const r = await db.run("INSERT INTO mem_offers (workspace_id, project_id, title, description, price_id, status, auto_course) VALUES (?,?,?,?,?,'active',1)", [...own(scope), course.title, null, priceId]);
    id = Number(r.insertId);
    await db.run('INSERT INTO mem_offer_courses (workspace_id, project_id, offer_id, course_id) VALUES (?,?,?,?)', [...own(scope), id, course.id]);
  }
  const token = await ensureCheckoutToken(db, scope, { id, checkout_token: found?.checkout_token ?? null });
  return { offer_id: id, active: true, checkout_token: token };
}
// The course editor's read of the same offer: its price and its checkout link, or nulls.
export async function courseCheckout(scope, courseId) {
  const o = await one(`SELECT o.id, o.price_id, o.checkout_token, o.status, p.amount_cents FROM mem_offers o JOIN mem_offer_courses oc ON oc.offer_id=o.id AND oc.workspace_id=o.workspace_id
    LEFT JOIN crm_prices p ON p.id=o.price_id AND p.workspace_id=o.workspace_id
    WHERE o.auto_course=1 AND oc.course_id=? AND o.workspace_id=? AND o.project_id=? LIMIT 1`, [courseId, ...own(scope)]);
  if (!o || o.status === 'archived') return { price_id: null, amount_cents: null, checkout_token: null };
  return { price_id: o.price_id ? Number(o.price_id) : null, amount_cents: o.amount_cents == null ? null : Number(o.amount_cents), checkout_token: o.checkout_token || null };
}

// GHL-217 reads its Buy link from the same token: the portal passes the member's own upsell offers here.
export async function buyLinkFor(scope, offer) {
  if (!config.crm.membershipOfferCheckout || !offer.price_id || offer.status !== 'active') return null;
  const token = await ensureCheckoutToken(reader, scope, offer);
  return { token, url: `/share/offer/${token}` };
}
