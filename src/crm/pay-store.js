// The store side of payments (GHL parity wave 2, lane 17; migration 314): store products and stock, collections, gift card sales,
// product reviews, importing a catalog from the processor, and affiliate commissions with payouts. Nothing here charges anyone.
//
//   stock       crm_products.track_inventory / stock_qty / allow_backorder. Checked when an order is priced (a product with too little
//               stock and no backorder cannot be ordered), taken when the order is PAID (crm_inventory_moves, one row per order line, so a
//               redelivered payment takes it once). A refund does not put stock back by itself: a person adds it with Adjust stock.
//   gift cards  a product of kind gift_card, bought one at a time. When the order is paid a card is issued through gift-cards.js
//               (issueGiftCard) for the line's price and the recipient gets the code as a message draft (a real email only while the
//               workspace's Outbound email switch is on).
//   affiliates  an affiliate owns one coupon code. A paid invoice that used the code earns commission_bp of its net sales (total less tax).
//               A person approves commissions and records a payout for exactly the commissions chosen. No money moves here and nothing is
//               posted to Books: the payout is a record of what was paid by other means.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, emailOf, activity, createContact } from './store.js';
import { emitEvent } from './events.js';
import { centsOf, money } from './payments.js';
import { issueGiftCard } from './gift-cards.js';
import { dollarsText } from './order-math.js';
import { queueMoneyMessage } from './pay-messages.js';
import { customerMessage } from './pay-prefs.js';
import { resolveStatus } from './online-pay.js';
import { businessDay } from '../field/store.js';

const flag = (v) => (['1', 'true', 'on', 'yes', true, 1].includes(v) ? 1 : 0);
const asArray = (v) => (v === undefined || v === null || v === '' ? [] : Array.isArray(v) ? v : [v]);
const big = (v) => BigInt(v ?? 0);
const roundDiv = (n, d) => (n * 2n + d) / (2n * d);

// ---------------------------------------------------------------------------------------------- store products and stock
export async function saveStoreProduct(scope, input) {
  const kind = input.kind === 'gift_card' ? 'gift_card' : 'item';
  const track = kind === 'item' ? flag(input.track_inventory) : 0;
  const r = await q('UPDATE crm_products SET kind=?, store_visible=?, track_inventory=?, allow_backorder=? WHERE id=? AND workspace_id=? AND project_id=?',
    [kind, flag(input.store_visible), track, track ? flag(input.allow_backorder) : 0, idOf(input.product_id, 'Product'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Product not found');
  return { id: Number(input.product_id), kind };
}
export async function adjustStock(scope, input) {
  const key = input.request_key ? String(input.request_key).slice(0, 60) : null;
  const note = str(input.note, { max: 200, label: 'Note' });
  return tx(async (db) => {
    const p = await db.get('SELECT * FROM crm_products WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.product_id, 'Product'), scope.workspaceId, scope.projectId]);
    if (!p) fail(404, 'Product not found');
    if (!Number(p.track_inventory)) fail(409, 'Turn on stock tracking for this product first');
    if (key && await db.get('SELECT id FROM crm_inventory_moves WHERE product_id=? AND request_key=? AND workspace_id=?', [p.id, key, scope.workspaceId])) return { product_id: Number(p.id), stock_qty: Number(p.stock_qty), replay: true };
    let delta;
    if (input.set_to !== undefined && input.set_to !== '') { const n = Number(input.set_to); if (!Number.isInteger(n) || n < -100000 || n > 1000000) fail(400, 'Stock is a whole number'); delta = n - Number(p.stock_qty); }
    else { delta = Number(input.delta); if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 1000000) fail(400, 'Change is a whole number other than zero'); }
    const after = Number(p.stock_qty) + delta;
    await db.run('UPDATE crm_products SET stock_qty=? WHERE id=? AND workspace_id=?', [after, p.id, scope.workspaceId]);
    await db.run('INSERT INTO crm_inventory_moves (workspace_id, project_id, product_id, delta, stock_after, reason, note, request_key, created_by) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, p.id, delta, after, 'adjust', note, key, scope.userId ?? null]);
    await activity(db, scope, 'stock.adjusted', p.id, `${p.name}: ${delta > 0 ? '+' : ''}${delta} (now ${after})`);
    return { product_id: Number(p.id), stock_qty: after };
  });
}
export async function listInventory(scope) {
  return q("SELECT id, name, kind, store_visible, track_inventory, stock_qty, allow_backorder, price_cents FROM crm_products WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY name LIMIT 500", [scope.workspaceId, scope.projectId]);
}
export async function inventoryMoves(scope, productId) {
  return q('SELECT * FROM crm_inventory_moves WHERE workspace_id=? AND project_id=? AND product_id=? ORDER BY id DESC LIMIT 100', [scope.workspaceId, scope.projectId, idOf(productId, 'Product')]);
}
// Called when an order is priced: refuses a product that does not have the quantity (unless it allows backorders).
export async function assertStock(scope, items) {
  const want = new Map();
  for (const i of items) if (i.product_id) want.set(String(i.product_id), (want.get(String(i.product_id)) || 0) + Math.max(1, Math.round(Number(i.quantity_milli) / 1000)));
  for (const [id, n] of want) {
    const p = await one('SELECT name, kind, track_inventory, stock_qty, allow_backorder FROM crm_products WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    if (p && Number(p.track_inventory) && !Number(p.allow_backorder) && Number(p.stock_qty) < n) fail(409, Number(p.stock_qty) > 0 ? `Only ${p.stock_qty} of ${p.name} left` : `${p.name} is sold out`);
  }
}

// ---------------------------------------------------------------------------------------------- after an order is paid
// Inside the payment transaction: take the stock, and queue gift card issuing for after the commit.
export async function afterOrderPaid(db, scope, order) {
  const lines = await db.all("SELECT l.id, l.product_id, l.quantity_milli, p.track_inventory FROM crm_order_lines l JOIN crm_products p ON p.id=l.product_id AND p.workspace_id=l.workspace_id WHERE l.order_id=? AND l.workspace_id=? AND l.kind='item'", [order.id, scope.workspaceId]);
  for (const l of lines) {
    if (!Number(l.track_inventory)) continue;
    const qty = Math.max(1, Math.round(Number(l.quantity_milli) / 1000));
    const p = await db.get('SELECT stock_qty FROM crm_products WHERE id=? AND workspace_id=? FOR UPDATE', [l.product_id, scope.workspaceId]);
    const after = Number(p.stock_qty) - qty;
    const ins = await db.run('INSERT IGNORE INTO crm_inventory_moves (workspace_id, project_id, product_id, delta, stock_after, reason, order_id, request_key) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, l.product_id, -qty, after, 'order', order.id, `order:${order.id}:${l.id}`]);
    if (ins.affectedRows) await db.run('UPDATE crm_products SET stock_qty=? WHERE id=? AND workspace_id=?', [after, l.product_id, scope.workspaceId]);
  }
  if (await db.get('SELECT id FROM crm_gift_card_sales WHERE order_id=? AND workspace_id=? AND card_id IS NULL LIMIT 1', [order.id, scope.workspaceId])) db.after(() => fulfillGiftCards(scope, order.id));
}

// ---------------------------------------------------------------------------------------------- gift card sales
export function cleanGift(g = {}) {
  const name = str(g.recipient_name, { max: 160, label: 'Recipient name' });
  const email = emailOf(g.recipient_email) || '';
  return { name, email, message: str(g.message, { max: 500, label: 'Message' }) };
}
// Inside the order transaction: one sale row per gift card line (the card is made after payment).
export async function recordGiftSales(db, scope, orderId, gift) {
  const lines = await db.all("SELECT l.id FROM crm_order_lines l JOIN crm_products p ON p.id=l.product_id AND p.workspace_id=l.workspace_id WHERE l.order_id=? AND l.workspace_id=? AND p.kind='gift_card'", [orderId, scope.workspaceId]);
  for (const l of lines) await db.run('INSERT IGNORE INTO crm_gift_card_sales (workspace_id, project_id, order_id, order_line_id, recipient_name, recipient_email, message) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, orderId, l.id, gift.name, gift.email, gift.message]);
  return lines.length;
}
// Makes the cards for a paid order and drafts the message to the recipient. Safe to run again: a sale with a card is not made twice.
export async function fulfillGiftCards(scope, orderId) {
  const o = await one("SELECT * FROM crm_orders WHERE id=? AND workspace_id=? AND project_id=? AND status='paid'", [orderId, scope.workspaceId, scope.projectId]);
  if (!o) return { made: 0 };
  const sales = await q('SELECT s.*, l.unit_price_cents FROM crm_gift_card_sales s JOIN crm_order_lines l ON l.id=s.order_line_id AND l.workspace_id=s.workspace_id WHERE s.order_id=? AND s.workspace_id=? AND (s.card_id IS NULL OR s.sent_at IS NULL) ORDER BY s.id', [orderId, scope.workspaceId]);
  let made = 0;
  for (const s of sales) {
    let cardId = s.card_id; let code = null;
    if (!cardId) {
      const claim = await q('UPDATE crm_gift_card_sales SET card_id=0 WHERE id=? AND workspace_id=? AND card_id IS NULL', [s.id, scope.workspaceId]);
      if (!claim.affectedRows) continue; // another run is making it
      try { const card = await issueGiftCard({ ...scope, userId: null }, { amount: dollarsText(s.unit_price_cents), note: `Order ${o.number}`, contact_id: undefined }); cardId = card.id; code = card.code; made++; }
      catch (e) { await q('UPDATE crm_gift_card_sales SET card_id=NULL WHERE id=? AND workspace_id=? AND card_id=0', [s.id, scope.workspaceId]); throw e; }
      await q('UPDATE crm_gift_card_sales SET card_id=? WHERE id=? AND workspace_id=?', [cardId, s.id, scope.workspaceId]);
    } else if (Number(cardId) > 0) {
      const c = await one('SELECT code FROM crm_gift_cards WHERE id=? AND workspace_id=? AND project_id=?', [cardId, scope.workspaceId, scope.projectId]);
      code = c?.code || null;
    }
    if (!code || s.sent_at) continue;
    await tx(async (db) => {
      const toEmail = s.recipient_email || (await db.get('SELECT email FROM crm_contacts WHERE id=? AND workspace_id=?', [o.contact_id, scope.workspaceId]))?.email;
      if (!toEmail) return;
      let c = await db.get('SELECT id, name, email, phone FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=? AND merged_into_id IS NULL AND deleted_at IS NULL LIMIT 1', [scope.workspaceId, scope.projectId, toEmail]);
      if (!c) c = await createContact(db, { ...scope, userId: null }, { name: s.recipient_name || toEmail, email: toEmail, source: 'gift card' });
      const first = String(c.name).split(/\s+/)[0] || 'there';
      const m = await customerMessage(db, scope, 'gift_card', { first_name: first, amount: money(s.unit_price_cents), code },
        { subject: 'You have a gift card', body: `Hello ${first},\n\nYou received a gift card worth ${money(s.unit_price_cents)}.${s.message ? `\n\n"${s.message}"` : ''}\n\nYour code: ${code}\n\nGive this code when you pay.` });
      const msg = m ? await queueMoneyMessage(db, { ...scope, userId: null }, c, { channel: 'email', subject: m.subject, body: m.body }) : { message_id: null };
      if (msg.message_id) await db.run('UPDATE crm_gift_card_sales SET sent_at=NOW() WHERE id=? AND workspace_id=?', [s.id, scope.workspaceId]);
    });
  }
  return { made };
}
// Numbers for the gift card page: what was issued, what is still owed to holders, what was spent, and what the store sold.
export async function giftCardStats(scope) {
  const a = await one("SELECT COUNT(*) AS cards, COALESCE(SUM(issued_cents),0) AS issued, COALESCE(SUM(balance_cents),0) AS outstanding, SUM(status='active') AS active, SUM(status='void') AS voided FROM crm_gift_cards WHERE workspace_id=? AND project_id=?", [scope.workspaceId, scope.projectId]);
  const r = await one("SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents),0) AS total FROM crm_gift_card_ledger WHERE workspace_id=? AND project_id=? AND kind='redeem'", [scope.workspaceId, scope.projectId]);
  const b = await one("SELECT COALESCE(SUM(amount_cents),0) AS back FROM crm_gift_card_ledger WHERE workspace_id=? AND project_id=? AND kind='restore'", [scope.workspaceId, scope.projectId]);
  const s = await one('SELECT COUNT(*) AS sold, COALESCE(SUM(l.unit_price_cents),0) AS sold_cents FROM crm_gift_card_sales s JOIN crm_order_lines l ON l.id=s.order_line_id AND l.workspace_id=s.workspace_id WHERE s.workspace_id=? AND s.project_id=? AND s.card_id>0', [scope.workspaceId, scope.projectId]);
  return { cards: Number(a.cards), active: Number(a.active || 0), voided: Number(a.voided || 0), issued_cents: Number(a.issued), outstanding_cents: Number(a.outstanding), redeemed_count: Number(r.n), redeemed_cents: Number(r.total) - Number(b.back), sold_count: Number(s.sold), sold_cents: Number(s.sold_cents) };
}

// ---------------------------------------------------------------------------------------------- collections
const parseRule = (v) => { try { const x = v ? JSON.parse(v) : {}; return x && typeof x === 'object' ? x : {}; } catch { return {}; } };
export async function saveCollection(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Collection name' });
  const kind = input.kind === 'smart' ? 'smart' : 'manual';
  let rule = null;
  if (kind === 'smart') {
    const r = {};
    if (input.min_price !== undefined && input.min_price !== '') r.min_cents = Number(centsOf(input.min_price, 'Lowest price'));
    if (input.max_price !== undefined && input.max_price !== '') r.max_cents = Number(centsOf(input.max_price, 'Highest price'));
    if (r.min_cents != null && r.max_cents != null && r.min_cents > r.max_cents) fail(400, 'The lowest price is above the highest');
    const text = str(input.name_contains, { max: 60, label: 'Name contains' }).toLowerCase();
    if (text) r.name_contains = text;
    if (!Object.keys(r).length) fail(400, 'A smart collection needs at least one rule (price range or a word in the name)');
    rule = JSON.stringify(r);
  }
  const args = [name, kind, rule, Number(input.position) || 0, flag(input.active ?? 1)];
  if (input.collection_id) {
    const r = await q('UPDATE crm_store_collections SET name=?, kind=?, rule=?, position=?, active=? WHERE id=? AND workspace_id=? AND project_id=?', [...args, idOf(input.collection_id, 'Collection'), scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'Collection not found');
    return { id: Number(input.collection_id) };
  }
  const n = await one('SELECT COUNT(*) AS n FROM crm_store_collections WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  if (Number(n.n) >= 100) fail(400, 'Use up to 100 collections');
  const r = await q('INSERT INTO crm_store_collections (workspace_id, project_id, name, kind, rule, position, active) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, ...args.slice(0, 1), kind, rule, args[3], args[4]]);
  return { id: Number(r.insertId) };
}
export async function removeCollection(scope, input) {
  const id = idOf(input.collection_id, 'Collection');
  const r = await q('DELETE FROM crm_store_collections WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Collection not found');
  await q('DELETE FROM crm_store_collection_items WHERE collection_id=? AND workspace_id=?', [id, scope.workspaceId]);
  return { removed: true };
}
export async function setCollectionProducts(scope, input) {
  const ids = [...new Set(asArray(input.product_ids).map((x) => idOf(x, 'Product')))];
  return tx(async (db) => {
    const c = await db.get('SELECT * FROM crm_store_collections WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.collection_id, 'Collection'), scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Collection not found');
    if (c.kind !== 'manual') fail(409, 'A smart collection fills itself from its rule');
    if (ids.length) {
      const have = await db.all(`SELECT id FROM crm_products WHERE workspace_id=? AND project_id=? AND id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...ids]);
      if (have.length !== ids.length) fail(404, 'A selected product was not found');
    }
    await db.run('DELETE FROM crm_store_collection_items WHERE collection_id=? AND workspace_id=?', [c.id, scope.workspaceId]);
    for (const [i, id] of ids.entries()) await db.run('INSERT INTO crm_store_collection_items (workspace_id, project_id, collection_id, product_id, position) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, c.id, id, i]);
    return { collection_id: Number(c.id), count: ids.length };
  });
}
export async function collectionProducts(scope, collectionId) {
  const c = await one('SELECT * FROM crm_store_collections WHERE id=? AND workspace_id=? AND project_id=?', [idOf(collectionId, 'Collection'), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Collection not found');
  if (c.kind === 'manual') return q('SELECT p.id, p.name, p.price_cents, p.store_visible, p.kind FROM crm_store_collection_items i JOIN crm_products p ON p.id=i.product_id AND p.workspace_id=i.workspace_id WHERE i.collection_id=? AND i.workspace_id=? AND p.archived_at IS NULL ORDER BY i.position, p.name', [c.id, scope.workspaceId]);
  const r = parseRule(c.rule);
  const all = await q('SELECT id, name, price_cents, store_visible, kind FROM crm_products WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND store_visible=1 ORDER BY name LIMIT 1000', [scope.workspaceId, scope.projectId]);
  return all.filter((p) => (r.min_cents == null || big(p.price_cents) >= big(r.min_cents)) && (r.max_cents == null || big(p.price_cents) <= big(r.max_cents)) && (!r.name_contains || String(p.name).toLowerCase().includes(r.name_contains)));
}
export async function listCollections(scope) {
  const rows = await q('SELECT * FROM crm_store_collections WHERE workspace_id=? AND project_id=? ORDER BY position, id', [scope.workspaceId, scope.projectId]);
  const out = [];
  for (const c of rows) out.push({ ...c, rule: parseRule(c.rule), product_count: (await collectionProducts(scope, c.id)).length });
  return out;
}
// What a storefront shows: products marked visible, with whether they can be bought, optionally inside one collection.
export async function storeProducts(scope, { collectionId = null } = {}) {
  let list;
  if (collectionId) list = (await collectionProducts(scope, collectionId)).filter((p) => Number(p.store_visible));
  else list = await q('SELECT id, name, price_cents, store_visible, kind FROM crm_products WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND store_visible=1 ORDER BY name LIMIT 1000', [scope.workspaceId, scope.projectId]);
  const full = await q('SELECT id, description, unit, taxable, track_inventory, stock_qty, allow_backorder FROM crm_products WHERE workspace_id=? AND project_id=? AND archived_at IS NULL', [scope.workspaceId, scope.projectId]);
  const by = new Map(full.map((p) => [String(p.id), p]));
  return list.map((p) => { const f = by.get(String(p.id)) || {}; const tracked = Number(f.track_inventory) === 1; return { id: Number(p.id), name: p.name, description: f.description || '', price_cents: Number(p.price_cents), kind: p.kind, taxable: Number(f.taxable) === 1, in_stock: !tracked || Number(f.stock_qty) > 0 || Number(f.allow_backorder) === 1, stock_qty: tracked ? Number(f.stock_qty) : null }; });
}

// ---------------------------------------------------------------------------------------------- reviews
// A shopper who bought the product reviews it. Proof is the order number plus the email on the order, for a paid order that holds the product.
export async function submitReview(scope, input) {
  const email = emailOf(input.email) || fail(400, 'Enter the email you ordered with');
  const rating = Number(input.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) fail(400, 'Rating is a whole number from 1 to 5');
  return tx(async (db) => {
    const o = await db.get("SELECT o.*, c.email AS contact_email FROM crm_orders o JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id WHERE o.workspace_id=? AND o.project_id=? AND o.number=? AND o.status IN ('paid','refunded')", [scope.workspaceId, scope.projectId, String(input.order_number || '').trim().toUpperCase().slice(0, 24)]);
    if (!o || String(o.contact_email || '').toLowerCase() !== email) fail(404, 'We could not find that paid order for that email');
    const line = await db.get("SELECT id FROM crm_order_lines WHERE order_id=? AND workspace_id=? AND product_id=? AND kind='item'", [o.id, scope.workspaceId, idOf(input.product_id, 'Product')]);
    if (!line) fail(404, 'That product is not on this order');
    if (await db.get('SELECT id FROM crm_store_reviews WHERE order_id=? AND product_id=? AND workspace_id=?', [o.id, input.product_id, scope.workspaceId])) fail(409, 'You already reviewed this product');
    const r = await db.run('INSERT INTO crm_store_reviews (workspace_id, project_id, product_id, order_id, contact_id, rating, title, body) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, input.product_id, o.id, o.contact_id, rating, str(input.title, { max: 120, label: 'Title' }), str(input.body, { max: 2000, label: 'Review' })]);
    await activity(db, scope, 'review.submitted', r.insertId, `${rating} stars on product ${input.product_id}`);
    await emitEvent(db, scope, 'product_review_submitted', o.contact_id, { review_id: Number(r.insertId), product_id: Number(input.product_id), order_id: Number(o.id), rating });
    return { id: Number(r.insertId), status: 'pending' };
  });
}
export async function moderateReview(scope, input) {
  const status = ['pending', 'published', 'hidden'].includes(input.status) ? input.status : fail(400, 'Choose pending, published or hidden');
  const r = await q('UPDATE crm_store_reviews SET status=? WHERE id=? AND workspace_id=? AND project_id=?', [status, idOf(input.review_id, 'Review'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Review not found');
  return { id: Number(input.review_id), status };
}
export async function listReviews(scope, { status = '', productId = null } = {}) {
  const args = [scope.workspaceId, scope.projectId]; let w = '';
  if (status) { w += ' AND r.status=?'; args.push(String(status)); }
  if (productId) { w += ' AND r.product_id=?'; args.push(idOf(productId, 'Product')); }
  return q(`SELECT r.*, p.name AS product_name, c.name AS contact_name FROM crm_store_reviews r LEFT JOIN crm_products p ON p.id=r.product_id AND p.workspace_id=r.workspace_id LEFT JOIN crm_contacts c ON c.id=r.contact_id AND c.workspace_id=r.workspace_id WHERE r.workspace_id=? AND r.project_id=?${w} ORDER BY r.id DESC LIMIT 300`, args);
}

// ---------------------------------------------------------------------------------------------- import from the processor
// Active prices at the processor become products and catalog prices here. A product with the same name is reused; a price with the
// same kind, amount, label and interval is not made twice, so importing again adds only what is new. Nothing is sent to the processor.
export async function importFromProcessor(scope) {
  const st = await resolveStatus(scope, { needEnabled: false });
  if (!st.ready) fail(409, st.reason);
  let list;
  try { list = await st.processor.listCatalog(); } catch (e) { fail(502, `The processor would not list its products: ${e.message}`); }
  const out = { products: 0, prices: 0, skipped: 0 };
  for (const it of list.slice(0, 500)) {
    if (!it.name || it.amount_cents < 50 || (it.currency && it.currency !== 'USD')) { out.skipped++; continue; }
    await tx(async (db) => {
      let p = await db.get('SELECT id FROM crm_products WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND LOWER(name)=LOWER(?) LIMIT 1', [scope.workspaceId, scope.projectId, it.name]);
      if (!p) {
        const r = await db.run('INSERT INTO crm_products (workspace_id, project_id, name, description, unit, price_cents, taxable) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, it.name, it.description || '', 'each', it.recurring ? 0 : it.amount_cents, 1]);
        p = { id: r.insertId }; out.products++;
      }
      const kind = it.recurring ? 'recurring' : 'one_time';
      const dup = await db.get('SELECT id FROM crm_prices WHERE workspace_id=? AND project_id=? AND product_id=? AND kind=? AND amount_cents=? AND label=? AND COALESCE(interval_unit,\'\')=? AND interval_count=? AND archived_at IS NULL LIMIT 1', [scope.workspaceId, scope.projectId, p.id, kind, it.amount_cents, it.label || '', it.recurring?.unit || '', it.recurring?.count || 1]);
      if (dup) { out.skipped++; return; }
      await db.run('INSERT INTO crm_prices (workspace_id, project_id, product_id, label, kind, amount_cents, interval_unit, interval_count) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, p.id, it.label || '', kind, it.amount_cents, it.recurring?.unit || null, it.recurring?.count || 1]);
      out.prices++;
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------- affiliates
export async function saveAffiliate(scope, input) {
  const name = str(input.name, { max: 160, min: 1, label: 'Affiliate name' });
  const email = emailOf(input.email) || '';
  const s = String(input.commission ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s) || Number(s) <= 0 || Number(s) > 100) fail(400, 'Commission is a percent above 0 and at most 100');
  const bp = Math.round(Number(s) * 100);
  return tx(async (db) => {
    const c = await db.get('SELECT id, code FROM crm_coupons WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.coupon_id, 'Coupon'), scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Coupon not found');
    if (input.affiliate_id) {
      const r = await db.run('UPDATE crm_payaff_affiliates SET name=?, email=?, commission_bp=?, status=? WHERE id=? AND workspace_id=? AND project_id=?', [name, email, bp, input.status === 'paused' ? 'paused' : 'active', idOf(input.affiliate_id, 'Affiliate'), scope.workspaceId, scope.projectId]);
      if (!r.affectedRows) fail(404, 'Affiliate not found');
      return { id: Number(input.affiliate_id) };
    }
    if (await db.get('SELECT id FROM crm_payaff_affiliates WHERE project_id=? AND coupon_id=?', [scope.projectId, c.id])) fail(409, `The code ${c.code} already belongs to an affiliate`);
    let contactId = null;
    if (email) contactId = (await db.get('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=? AND merged_into_id IS NULL AND deleted_at IS NULL LIMIT 1', [scope.workspaceId, scope.projectId, email]))?.id ?? null;
    const r = await db.run('INSERT INTO crm_payaff_affiliates (workspace_id, project_id, name, email, contact_id, coupon_id, commission_bp) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, email, contactId, c.id, bp]);
    await activity(db, scope, 'affiliate.created', r.insertId, `${name} on ${c.code}`);
    return { id: Number(r.insertId) };
  });
}
// Called inside postPayment when an invoice becomes paid: the affiliate owning its coupon earns commission on net sales (total less tax).
export async function accrueCommission(db, scope, doc) {
  if (!doc.coupon_id) return null;
  const a = await db.get("SELECT * FROM crm_payaff_affiliates WHERE project_id=? AND coupon_id=? AND status='active'", [scope.projectId, doc.coupon_id]);
  if (!a) return null;
  const base = big(doc.total_cents) - big(doc.tax_cents);
  if (base <= 0n) return null;
  const amount = roundDiv(base * big(a.commission_bp), 10000n);
  if (amount <= 0n) return null;
  const r = await db.run('INSERT IGNORE INTO crm_payaff_commissions (workspace_id, project_id, affiliate_id, document_id, base_cents, amount_cents) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, a.id, doc.id, base.toString(), amount.toString()]);
  return r.affectedRows ? { affiliate_id: Number(a.id), amount_cents: Number(amount) } : null;
}
// The invoice is no longer paid (its payment was reversed): an unpaid-out commission is void.
export async function voidCommission(db, scope, documentId) {
  await db.run("UPDATE crm_payaff_commissions SET status='void' WHERE document_id=? AND workspace_id=? AND status IN ('pending','approved')", [documentId, scope.workspaceId]);
}
export async function listAffiliates(scope) {
  const rows = await q(`SELECT a.*, c.code AS coupon_code,
    (SELECT COALESCE(SUM(m.amount_cents),0) FROM crm_payaff_commissions m WHERE m.affiliate_id=a.id AND m.workspace_id=a.workspace_id AND m.status='pending') AS pending_cents,
    (SELECT COALESCE(SUM(m.amount_cents),0) FROM crm_payaff_commissions m WHERE m.affiliate_id=a.id AND m.workspace_id=a.workspace_id AND m.status='approved') AS approved_cents,
    (SELECT COALESCE(SUM(m.amount_cents),0) FROM crm_payaff_commissions m WHERE m.affiliate_id=a.id AND m.workspace_id=a.workspace_id AND m.status='paid') AS paid_cents
    FROM crm_payaff_affiliates a LEFT JOIN crm_coupons c ON c.id=a.coupon_id AND c.workspace_id=a.workspace_id WHERE a.workspace_id=? AND a.project_id=? ORDER BY a.id DESC LIMIT 300`, [scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ ...r, pending_cents: Number(r.pending_cents), approved_cents: Number(r.approved_cents), paid_cents: Number(r.paid_cents) }));
}
export async function listCommissions(scope, affiliateId) {
  return q('SELECT m.*, d.number AS document_number FROM crm_payaff_commissions m LEFT JOIN crm_documents d ON d.id=m.document_id AND d.workspace_id=m.workspace_id WHERE m.workspace_id=? AND m.project_id=? AND m.affiliate_id=? ORDER BY m.id DESC LIMIT 300', [scope.workspaceId, scope.projectId, idOf(affiliateId, 'Affiliate')]);
}
export async function approveCommissions(scope, input) {
  const ids = asArray(input.commission_ids).map((x) => idOf(x, 'Commission'));
  if (!ids.length) fail(400, 'Choose commissions to approve');
  const r = await q(`UPDATE crm_payaff_commissions SET status='approved' WHERE workspace_id=? AND project_id=? AND status='pending' AND id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...ids]);
  return { approved: r.affectedRows };
}
// A payout is exactly the commissions chosen, all of them approved and unpaid. Its amount is their sum, never typed.
export async function payCommissions(scope, input) {
  const ids = [...new Set(asArray(input.commission_ids).map((x) => idOf(x, 'Commission')))];
  if (!ids.length) fail(400, 'Choose commissions to pay');
  const on = String(input.paid_on || businessDay().date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(on)) fail(400, 'Paid on must be a valid date');
  return tx(async (db) => {
    const rows = await db.all(`SELECT * FROM crm_payaff_commissions WHERE workspace_id=? AND project_id=? AND id IN (${ids.map(() => '?').join(',')}) FOR UPDATE`, [scope.workspaceId, scope.projectId, ...ids]);
    if (rows.length !== ids.length) fail(404, 'A commission was not found');
    if (rows.some((r) => r.status !== 'approved')) fail(409, 'Only approved, unpaid commissions can be paid out');
    if (new Set(rows.map((r) => String(r.affiliate_id))).size !== 1) fail(400, 'Pay one affiliate at a time');
    const total = rows.reduce((s, r) => s + big(r.amount_cents), 0n);
    const p = await db.run('INSERT INTO crm_payaff_payouts (workspace_id, project_id, affiliate_id, amount_cents, method, reference, paid_on, created_by) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, rows[0].affiliate_id, total.toString(), str(input.method, { max: 20, label: 'Method' }) || 'other', str(input.reference, { max: 120, label: 'Reference' }), on, scope.userId ?? null]);
    await db.run(`UPDATE crm_payaff_commissions SET status='paid', payout_id=? WHERE workspace_id=? AND id IN (${ids.map(() => '?').join(',')})`, [p.insertId, scope.workspaceId, ...ids]);
    await activity(db, scope, 'affiliate.payout', p.insertId, `${money(total)} to affiliate ${rows[0].affiliate_id}`);
    return { payout_id: Number(p.insertId), amount_cents: Number(total), commissions: ids.length };
  });
}
export async function listPayouts(scope) {
  return q('SELECT p.*, a.name AS affiliate_name FROM crm_payaff_payouts p LEFT JOIN crm_payaff_affiliates a ON a.id=p.affiliate_id AND a.workspace_id=p.workspace_id WHERE p.workspace_id=? AND p.project_id=? ORDER BY p.id DESC LIMIT 200', [scope.workspaceId, scope.projectId]);
}
