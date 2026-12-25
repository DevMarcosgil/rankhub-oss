// Shopify Order Placed trigger (GHL parity W4.1, GHL-496). A project connects one Shopify store; Shopify then POSTs "orders/create"
// to /hooks/shopify/<32 hex token> (src/routes/shopify-hooks.js). The request is trusted only after four checks, in this order:
//   1. the operator flag CRM_SHOPIFY_ENABLED=1 (off by default: the route answers 404 as if it did not exist)
//   2. the token names an active store of one project
//   3. X-Shopify-Hmac-Sha256 equals base64(HMAC-SHA256(raw body, the store's signing secret)), compared with timingSafeEqual
//   4. the topic is orders/create, the shop domain header is the connected shop, and X-Shopify-Webhook-Id has not been seen before
// (a replayed or retried delivery is acknowledged and ignored). The signing secret is sealed (src/vault.js) and never shown again.
// Nothing here calls Shopify or sends a message. Needs the owner to create a webhook in the Shopify admin: see docs/WORKFLOWS-W4-1.md.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { seal, unseal } from '../vault.js';
import { tx, fail, activity, createContact } from './store.js';
import { emitEvent } from './events.js';
import { withFlags } from '../context.js';
import { assertManager } from './access-w15.js';
import { matchContact } from './inbound-hooks.js';
import { w43On, productsText } from './workflow-w43.js'; // W4.3 D-A3-066

export const TOKEN = /^[a-f0-9]{32}$/;
export const MAX_BODY = 1048576; // a Shopify order with many line items
export const SHOP_RE = /^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$/;
const aad = (workspaceId, projectId) => `${workspaceId}:${projectId}:shopify`;
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

// ---------- pure ----------
export function signatureOk(secret, rawBody, header) {
  if (!secret || typeof header !== 'string' || !header) return false;
  const want = crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
  const a = Buffer.from(want); const b = Buffer.from(header.trim());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// "123.45" -> 12345. Never goes through a float; null when it is not a plain amount.
export function centsOf(v) {
  const m = /^(\d{1,12})(?:\.(\d{1,3}))?$/.exec(String(v ?? '').trim());
  if (!m) return null;
  return Number(m[1]) * 100 + Number(((m[2] || '') + '00').slice(0, 2));
}
// The order fields a workflow filter can read, from Shopify's order JSON. Returns null when it is not an order.
export function orderPayload(order, shop) {
  if (!order || typeof order !== 'object' || order.id == null) return null;
  const items = (Array.isArray(order.line_items) ? order.line_items : []).slice(0, 10).map((i) => clean(i?.title, 80)).filter(Boolean);
  const cust = order.customer && typeof order.customer === 'object' ? order.customer : {};
  return {
    order_id: clean(order.id, 40), order_number: clean(order.name || order.order_number, 40), total_cents: centsOf(order.total_price) ?? 0,
    currency: clean(order.currency, 8), items: items.join(' | '), item_count: items.length, shop: clean(shop, 120),
    email: clean(order.email || cust.email, 254).toLowerCase(), phone: clean(order.phone || cust.phone, 40),
    customer_name: clean([cust.first_name, cust.last_name].filter(Boolean).join(' '), 160),
    // W4.3 D-A3-066: one line per product ("Shirt x2"), for {{trigger.products}} (flag CRM_WORKFLOW_ORDER_PRODUCTS; absent when off)
    ...(w43On('workflowOrderProducts') ? { products: productsText(order.line_items) } : {}),
  };
}

// ---------- stores (owner / admin) ----------
export async function listStores(scope) {
  return (await q('SELECT id, token, shop_domain, active, create_contacts, received_count, last_received_at, created_at FROM crm_shopify_stores WHERE workspace_id=? AND project_id=? ORDER BY id LIMIT 20', [scope.workspaceId, scope.projectId]))
    .map((s) => ({ ...s, webhook_url: `${config.appUrl}/hooks/shopify/${s.token}` }));
}
export async function connectStore(scope, input) {
  await assertManager(scope, 'connect a Shopify store');
  const shop = clean(input.shop_domain, 120).toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!SHOP_RE.test(shop)) fail(400, 'The shop address looks like my-store.myshopify.com');
  const secret = String(input.secret ?? '').trim();
  if (secret.length < 8 || secret.length > 200) fail(400, 'Paste the webhook signing secret from the Shopify admin (8 to 200 characters)');
  const token = crypto.randomBytes(16).toString('hex');
  try {
    const r = await q('INSERT INTO crm_shopify_stores (workspace_id, project_id, token, shop_domain, secret_sealed, create_contacts, created_by) VALUES (?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, token, shop, JSON.stringify(seal(secret, aad(scope.workspaceId, scope.projectId))), ['0', 'false', 'off', 0, false].includes(input.create_contacts) ? 0 : 1, scope.userId ?? null]);
    await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'shopify.connected',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, r.insertId, shop]);
    return { id: r.insertId, shop_domain: shop, webhook_url: `${config.appUrl}/hooks/shopify/${token}`, enabled: !!config.crm?.shopifyEnabled };
  } catch (e) { if (e.errno === 1062) fail(409, 'That store is already connected to this project'); throw e; }
}
export async function disconnectStore(scope, input) {
  await assertManager(scope, 'disconnect a Shopify store');
  const r = await q('DELETE FROM crm_shopify_stores WHERE id=? AND workspace_id=? AND project_id=?', [Number(input.id) || 0, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Store not found');
  return { disconnected: true };
}

// ---------- receiving ----------
// Returns { status, body } for the route; never echoes storage errors. headers: lower-cased node headers.
export async function receive(token, raw, headers) {
  if (!config.crm?.shopifyEnabled) return { status: 404, body: { error: 'not_found' } };
  if (!TOKEN.test(String(token || ''))) return { status: 404, body: { error: 'not_found' } };
  const store = await one('SELECT * FROM crm_shopify_stores WHERE token=? AND active=1 AND workspace_id>0', [token]); // public path: the unique token is the scope
  if (!store) return { status: 404, body: { error: 'not_found' } };
  let secret;
  try { secret = unseal(JSON.parse(store.secret_sealed), aad(store.workspace_id, store.project_id)); } catch { return { status: 404, body: { error: 'not_found' } }; }
  if (!signatureOk(secret, raw, headers['x-shopify-hmac-sha256'])) return { status: 401, body: { error: 'bad_signature' } };
  if (String(headers['x-shopify-topic'] || '') !== 'orders/create') return { status: 200, body: { ignored: 'topic' } };
  if (String(headers['x-shopify-shop-domain'] || '').toLowerCase() !== store.shop_domain) return { status: 400, body: { error: 'wrong_shop' } };
  const webhookId = clean(headers['x-shopify-webhook-id'], 80);
  if (!webhookId) return { status: 400, body: { error: 'missing_webhook_id' } };
  let order;
  try { order = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)); } catch { return { status: 400, body: { error: 'bad_json' } }; }
  const payload = orderPayload(order, store.shop_domain);
  if (!payload) return { status: 400, body: { error: 'not_an_order' } };
  const scope = { workspaceId: store.workspace_id, projectId: store.project_id, userId: null };
  return withFlags({ actor: `shopify:${store.id}` }, () => tx(async (db) => {
    try { await db.run('INSERT INTO crm_shopify_seen (store_id, webhook_id, workspace_id, project_id) VALUES (?,?,?,?)', [store.id, webhookId, store.workspace_id, store.project_id]); }
    catch (e) { if (e.errno === 1062) return { status: 200, body: { received: true, duplicate: true } }; throw e; }
    if (Math.random() < 0.01) await db.run('DELETE FROM crm_shopify_seen WHERE store_id=? AND workspace_id=? AND seen_at < DATE_SUB(NOW(), INTERVAL 30 DAY) LIMIT 500', [store.id, store.workspace_id]);
    let contact = await matchContact(db, scope, payload.email, String(payload.phone || '').replace(/\D/g, ''));
    let created = false;
    if (!contact && Number(store.create_contacts) && (payload.email || payload.phone)) {
      contact = await createContact(db, scope, { name: payload.customer_name || payload.email || payload.phone, email: payload.email, phone: payload.phone, source: 'shopify' });
      created = true;
    }
    await db.run('UPDATE crm_shopify_stores SET received_count=received_count+1, last_received_at=NOW() WHERE id=? AND workspace_id=?', [store.id, store.workspace_id]);
    const event = contact ? await emitEvent(db, scope, 'shopify_order_placed', contact.id, { ...payload, object_key: `shopify:${store.id}:${payload.order_id}` }) : false;
    if (contact) await activity(db, scope, 'shopify.order', contact.id, `Order ${payload.order_number || payload.order_id} (${(payload.total_cents / 100).toFixed(2)} ${payload.currency})`.slice(0, 480));
    return { status: 200, body: { received: true, contact_id: contact ? contact.id : null, contact_created: created, event } };
  }));
}
