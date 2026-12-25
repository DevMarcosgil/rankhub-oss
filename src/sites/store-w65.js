// GHL parity W6.5 (native stores), behind flags that default off: CRM_STORE_BULK_EDIT (D-A4-048 grid edit of products),
// CRM_STORE_PICKUP (D-A4-050 pickup settings and checkout), CRM_STORE_REVIEWS (D-A4-040 product reviews).
// Every query filters workspace_id and project_id and the store's own site_id. Nothing here sends a message to anyone.
import { q } from '../db.js';
import { tx, fail, idOf, activity } from '../crm/store.js';
import { consumeRateLimit } from '../security.js';
import * as R from './rules.js';
import * as SR from './store-rules.js';
import { ownedSite, parseSettings } from './store.js';
import * as RW from './store-w65-rules.js';

const storeKind = (s) => { if (s.kind !== 'store' && s.kind !== 'funnel') fail(400, 'Products belong to a store or a funnel'); return s; };
const TRUE = ['1', 'true', 'on'];

// ---------- D-A4-048: edit many products at once (owner or admin). Without confirm it only shows what would change. ----------
// Every row is checked first; one bad value saves nothing. Variant (option) prices are not changed by this grid.
async function planBulk(db, scope, input, rows) {
  const site = storeKind(await ownedSite(scope, input.site_id, db));
  const marks = rows.map(() => '?').join(',');
  const have = await db.all(`SELECT id, name, price_cents, status, track_stock, stock FROM site_products WHERE workspace_id=? AND project_id=? AND site_id=? AND archived_at IS NULL AND id IN (${marks}) FOR UPDATE`,
    [scope.workspaceId, scope.projectId, site.id, ...rows.map((r) => r.id)]);
  if (have.length !== rows.length) fail(404, 'A product was not found in this store');
  const byId = new Map(have.map((p) => [Number(p.id), p]));
  const plan = rows.map((r) => {
    const p = byId.get(r.id);
    const tracked = Number(p.track_stock) === 1;
    const oldStock = p.stock == null ? null : Number(p.stock);
    const stock = tracked && r.stock != null ? r.stock : oldStock;
    const changed = Number(p.price_cents) !== r.price_cents || p.status !== r.status || (tracked && stock !== oldStock);
    return { site, p, r, tracked, oldStock, stock, changed };
  });
  return { site, plan };
}
export async function bulkEditProducts(scope, input) {
  const rows = RW.parseBulkRows(input);
  if (!TRUE.includes(String(input.confirm || ''))) {
    return tx(async (db) => {
      const { plan } = await planBulk(db, scope, input, rows);
      const changes = plan.filter((x) => x.changed).map((x) => ({
        id: x.p.id, name: x.p.name, price_old: SR.dollars(x.p.price_cents), price_new: SR.dollars(x.r.price_cents),
        status_old: x.p.status, status_new: x.r.status, stock_old: x.oldStock, stock_new: x.tracked ? x.stock : null,
      }));
      return { preview: true, changes, unchanged: rows.length - changes.length,
        rows: rows.map((r) => ({ id: r.id, price: SR.dollars(r.price_cents), stock: r.stock, status: r.status })) };
    });
  }
  return tx(async (db) => {
    const { site, plan } = await planBulk(db, scope, input, rows);
    let changed = 0;
    for (const x of plan) {
      if (!x.changed) continue;
      await db.run('UPDATE site_products SET price_cents=?, status=?, stock=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND site_id=? AND archived_at IS NULL',
        [x.r.price_cents, x.r.status, x.stock, x.p.id, scope.workspaceId, scope.projectId, site.id]);
      const stockNote = x.tracked && x.stock !== x.oldStock ? `, stock ${x.p.stock} to ${x.stock}` : '';
      await activity(db, scope, 'site.product_bulk_edit', x.p.id, `${x.p.name}: price ${x.p.price_cents} to ${x.r.price_cents} cents, status ${x.p.status} to ${x.r.status}${stockNote}`);
      changed += 1;
    }
    return { changed, unchanged: rows.length - changed };
  });
}

// ---------- D-A4-050: pickup settings (owner or admin; the charge is money) ----------
export async function savePickup(scope, input) {
  const c = RW.cleanPickup(input);
  return tx(async (db) => {
    const site = storeKind(await ownedSite(scope, input.site_id, db));
    const settings = parseSettings(site.settings);
    settings.pickup = c;
    await db.run('UPDATE site_sites SET settings=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?',
      [JSON.stringify(settings), site.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'site.pickup_saved', site.id, c.enabled ? `on, charge ${c.charge_cents} cents` : 'off');
    return { id: site.id, enabled: c.enabled };
  });
}

// ---------- D-A4-040: reviews ----------
// Public. The buyer proves the purchase with the order number and the email on that paid order, and the product must be on it.
// Every try for an order counts (valid or not): 5 tries per order per hour, then every try for that order is refused for the hour.
// Every refusal gets the same fixed answer. A new review waits as pending until the owner or admin publishes it.
// A repeat of a review that exists (or a double submit that loses the race on the unique key) gets the same success answer.
export async function submitReview(site, input) {
  if (input.website) return { ok: true, honeypot: true };
  const c = RW.cleanReview(input);
  const sc = { workspaceId: site.workspace_id, projectId: site.project_id, userId: null };
  if (!await consumeRateLimit(`site-review-order:${site.id}:${c.order_id}`, { limit: REVIEW_TRIES_PER_HOUR, seconds: 3600 })) fail(400, RW.REVIEW_MISMATCH);
  try {
    return await tx(async (db) => {
      // Locking reads: a second submit for the same order waits here until the first one has committed.
      const o = await db.get('SELECT o.id, o.status, c.email FROM site_orders o JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id WHERE o.id=? AND o.site_id=? AND o.workspace_id=? AND o.project_id=? FOR UPDATE',
        [c.order_id, site.id, site.workspace_id, site.project_id]);
      if (!o || !['paid', 'fulfilled'].includes(o.status) || String(o.email || '').toLowerCase() !== c.email) fail(400, RW.REVIEW_MISMATCH);
      const line = await db.get('SELECT id FROM site_order_items WHERE order_id=? AND product_id=? AND workspace_id=? AND project_id=?', [o.id, c.product_id, site.workspace_id, site.project_id]);
      if (!line) fail(400, RW.REVIEW_MISMATCH);
      if (await db.get('SELECT id FROM site_product_reviews WHERE order_id=? AND product_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [o.id, c.product_id, site.workspace_id, site.project_id])) return { ok: true, repeat: true };
      const r = await db.run('INSERT INTO site_product_reviews (workspace_id, project_id, site_id, product_id, order_id, author, rating, title, body, status) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [site.workspace_id, site.project_id, site.id, c.product_id, o.id, c.author, c.rating, c.title, c.body, 'pending']);
      await activity(db, sc, 'site.review_submitted', r.insertId, `${c.rating} stars on product ${c.product_id}, order ${o.id}`);
      return { ok: true };
    });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return { ok: true, repeat: true }; // lost the race on the unique key: the review is in
    throw e;
  }
}
export const REVIEW_TRIES_PER_HOUR = 5;
export async function moderateReview(scope, input) {
  const status = R.pick(input.status, RW.REVIEW_STATUS, '', 'Status');
  if (!status) fail(400, 'Choose published, hidden or pending');
  return tx(async (db) => {
    const site = storeKind(await ownedSite(scope, input.site_id, db));
    const r = await db.get('SELECT id FROM site_product_reviews WHERE id=? AND site_id=? AND workspace_id=? AND project_id=?', [idOf(input.review_id, 'Review'), site.id, scope.workspaceId, scope.projectId]);
    if (!r) fail(404, 'Review not found');
    await db.run('UPDATE site_product_reviews SET status=? WHERE id=? AND site_id=? AND workspace_id=? AND project_id=?', [status, r.id, site.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'site.review_moderated', r.id, status);
    return { id: Number(r.id), status };
  });
}
export async function listStoreReviews(scope, siteId) {
  return q(`SELECT r.id, r.product_id, r.order_id, r.author, r.rating, r.title, r.body, r.status, r.created_at, p.name AS product_name
    FROM site_product_reviews r JOIN site_products p ON p.id=r.product_id AND p.workspace_id=r.workspace_id
    WHERE r.workspace_id=? AND r.project_id=? AND r.site_id=? ORDER BY r.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId, idOf(siteId, 'Store')]);
}
// Published reviews only: product id -> { avg, count }. Used by the product card.
export async function ratingsFor(site, productIds) {
  const ids = [...new Set(productIds.map(Number).filter(Boolean))];
  const map = new Map();
  if (!ids.length) return map;
  const rows = await q(`SELECT product_id, AVG(rating) AS avg, COUNT(*) AS n FROM site_product_reviews WHERE workspace_id=? AND project_id=? AND site_id=? AND status='published' AND product_id IN (${ids.map(() => '?').join(',')}) GROUP BY product_id`,
    [site.workspace_id, site.project_id, site.id, ...ids]);
  for (const r of rows) map.set(String(r.product_id), { avg: Number(r.avg), count: Number(r.n) });
  return map;
}
