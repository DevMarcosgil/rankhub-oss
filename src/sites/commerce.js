// Online store data layer (GHL parity wave 2, lane 11): products, options, pictures, shipping profiles/zones/rates, carriers, checkout
// upsells, Shopify import, the cart, and checkout. Every function takes scope = { workspaceId, projectId, userId, admin }.
// Prices always come from this database, never from the visitor. An order becomes a normal RankHub invoice (existing Payments
// code); card payment is behind src/sites/pay-adapter.js and is off until a processor exists.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { safeFetch } from '../util/safe-fetch.js';
import { tx, fail, idOf, activity, createContact } from '../crm/store.js';
import * as P from '../crm/payments.js';
import { ownedSite, parseSettings } from './store.js';
import * as RW from './store-w65-rules.js';
import { ratingsFor } from './store-w65.js';
import * as R from './rules.js';
import * as SR from './store-rules.js';
import { cleanCarrier, adapterFor, carrierStatus } from './carriers.js';
import { startPayment } from './pay-adapter.js';
import { recordEvent, visitorHash, deviceOf } from './analytics.js';

async function storeSite(scope, id, db) {
  const s = await ownedSite(scope, id, db);
  if (s.kind !== 'store' && s.kind !== 'funnel') fail(400, 'Products belong to a store or a funnel');
  return s;
}

// ---------- products (staff) ----------
// W6.4 D-A4-039: with the flag off the product rows carry no dimension keys, so the JSON is the same as before.
function withoutDims(row) {
  if (config.crm.storeProductDims) return row;
  const o = { ...row }; delete o.length_mm; delete o.width_mm; delete o.height_mm;
  return o;
}
export async function listProducts(scope, siteId) {
  const rows = await q(`SELECT p.*, (SELECT COUNT(*) FROM site_product_variants v WHERE v.product_id=p.id AND v.workspace_id=p.workspace_id AND v.archived_at IS NULL) AS variants
    FROM site_products p WHERE p.workspace_id=? AND p.project_id=? AND p.site_id=? AND p.archived_at IS NULL ORDER BY p.name LIMIT 500`, [scope.workspaceId, scope.projectId, idOf(siteId, 'Store')]);
  return rows.map(withoutDims);
}
export async function getProduct(scope, id) {
  const p = await one('SELECT * FROM site_products WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Product'), scope.workspaceId, scope.projectId]);
  if (!p) fail(404, 'Product not found');
  const variants = await q('SELECT * FROM site_product_variants WHERE product_id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY position, id', [p.id, scope.workspaceId, scope.projectId]);
  const media = await q('SELECT * FROM site_product_media WHERE product_id=? AND workspace_id=? AND project_id=? ORDER BY position, id', [p.id, scope.workspaceId, scope.projectId]);
  return { ...withoutDims(p), variants, media };
}
export async function saveProduct(scope, input) {
  const c = SR.cleanProduct(input);
  // D-A4-039 (flag storeProductDims): with the flag off the statements below are exactly the ones before this change.
  const dims = config.crm.storeProductDims ? SR.cleanDims(input) : null;
  const dimSet = dims ? ', length_mm=?, width_mm=?, height_mm=?' : '';
  const dimCols = dims ? ', length_mm, width_mm, height_mm' : '';
  const dimMarks = dims ? ',?,?,?' : '';
  const dimVals = dims ? [dims.length_mm, dims.width_mm, dims.height_mm] : [];
  return tx(async (db) => {
    const site = await storeSite(scope, input.site_id, db);
    let profile = null;
    if (input.shipping_profile_id) {
      profile = (await db.get('SELECT id FROM site_shipping_profiles WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.shipping_profile_id, 'Shipping profile'), scope.workspaceId, scope.projectId]))?.id;
      if (!profile) fail(404, 'Shipping profile not found');
    }
    try {
      if (input.product_id) {
        const r = await db.run(('UPDATE site_products SET slug=?, name=?, description=?, image_url=?, status=?, price_cents=?, compare_at_cents=?, sku=?, taxable=?, track_stock=?, stock=?, requires_shipping=?, weight_g=?, shipping_profile_id=?{DIMS}, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND site_id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL').replace('{DIMS}', dimSet),
          [c.slug, c.name, c.description, c.image_url, c.status, c.price_cents, c.compare_at_cents, c.sku, c.taxable, c.track_stock, c.stock, c.requires_shipping, c.weight_g, profile, ...dimVals, idOf(input.product_id, 'Product'), site.id, scope.workspaceId, scope.projectId]);
        if (!r.affectedRows) fail(404, 'Product not found');
        await activity(db, scope, 'site.product_saved', Number(input.product_id), c.name);
        return { id: Number(input.product_id), slug: c.slug };
      }
      const n = Number((await db.get('SELECT COUNT(*) AS n FROM site_products WHERE site_id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [site.id, scope.workspaceId, scope.projectId])).n);
      if (n >= 500) fail(400, 'Use up to 500 products per store');
      const r = await db.run('INSERT INTO site_products (workspace_id, project_id, site_id, slug, name, description, image_url, status, price_cents, compare_at_cents, sku, taxable, track_stock, stock, requires_shipping, weight_g, shipping_profile_id' + dimCols + ') VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?' + dimMarks + ')',
        [scope.workspaceId, scope.projectId, site.id, c.slug, c.name, c.description, c.image_url, c.status, c.price_cents, c.compare_at_cents, c.sku, c.taxable, c.track_stock, c.stock, c.requires_shipping, c.weight_g, profile, ...dimVals]);
      await activity(db, scope, 'site.product_created', r.insertId, c.name);
      return { id: r.insertId, slug: c.slug };
    } catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'Another product already uses that address'); throw e; }
  });
}
export async function archiveProduct(scope, input) {
  const r = await q('UPDATE site_products SET archived_at=CURRENT_TIMESTAMP(3), status=\'archived\' WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.product_id, 'Product'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Product not found');
  return { archived: true };
}
export async function saveVariant(scope, input) {
  const v = SR.cleanVariant(input);
  const p = await getProduct(scope, input.product_id);
  if (input.variant_id) {
    const r = await q('UPDATE site_product_variants SET name=?, sku=?, price_cents=?, stock=? WHERE id=? AND product_id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [v.name, v.sku, v.price_cents, v.stock, idOf(input.variant_id, 'Option'), p.id, scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'Option not found');
    return { id: Number(input.variant_id) };
  }
  if (p.variants.length >= 50) fail(400, 'Use up to 50 options per product');
  const r = await q('INSERT INTO site_product_variants (workspace_id, project_id, product_id, name, sku, price_cents, stock, position) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, p.id, v.name, v.sku, v.price_cents, v.stock, p.variants.length]);
  return { id: r.insertId };
}
export async function deleteVariant(scope, input) {
  const r = await q('UPDATE site_product_variants SET archived_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.variant_id, 'Option'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Option not found');
  return { deleted: true };
}
export async function addMedia(scope, input) {
  const p = await getProduct(scope, input.product_id);
  if (p.media.length >= 12) fail(400, 'Use up to 12 pictures per product');
  const url = R.mediaUrl(input.url, { label: 'Picture address', allowEmpty: false });
  const r = await q('INSERT INTO site_product_media (workspace_id, project_id, product_id, url, alt, position) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, p.id, url, R.text(input.alt, { max: 200, label: 'Description' }), p.media.length]);
  if (!p.image_url) await q('UPDATE site_products SET image_url=? WHERE id=? AND workspace_id=? AND project_id=?', [url, p.id, scope.workspaceId, scope.projectId]);
  return { id: r.insertId };
}
export async function deleteMedia(scope, input) {
  const r = await q('DELETE FROM site_product_media WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.media_id, 'Picture'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Picture not found');
  return { deleted: true };
}

// ---------- shipping profiles, zones, rates ----------
export async function listShipping(scope) {
  const profiles = await q('SELECT * FROM site_shipping_profiles WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY is_default DESC, id', [scope.workspaceId, scope.projectId]);
  const zones = await q('SELECT * FROM site_shipping_zones WHERE workspace_id=? AND project_id=? ORDER BY position, id', [scope.workspaceId, scope.projectId]);
  const rates = await q('SELECT * FROM site_shipping_rates WHERE workspace_id=? AND project_id=? ORDER BY price_cents, id', [scope.workspaceId, scope.projectId]);
  return profiles.map((p) => ({ ...p, zones: zones.filter((z) => Number(z.profile_id) === Number(p.id)).map((z) => ({ ...z, rates: rates.filter((r) => Number(r.zone_id) === Number(z.id)) })) }));
}
export async function saveProfile(scope, input) {
  const name = R.text(input.name, { max: 80, min: 1, label: 'Profile name' });
  return tx(async (db) => {
    const first = !(await db.get('SELECT id FROM site_shipping_profiles WHERE workspace_id=? AND project_id=? AND archived_at IS NULL LIMIT 1', [scope.workspaceId, scope.projectId]));
    const makeDefault = first || R.flag(input.is_default);
    if (makeDefault) await db.run('UPDATE site_shipping_profiles SET is_default=0 WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
    if (input.profile_id) {
      const r = await db.run('UPDATE site_shipping_profiles SET name=?, is_default=IF(?,1,is_default) WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [name, makeDefault ? 1 : 0, idOf(input.profile_id, 'Profile'), scope.workspaceId, scope.projectId]);
      if (!r.affectedRows) fail(404, 'Profile not found');
      return { id: Number(input.profile_id) };
    }
    const r = await db.run('INSERT INTO site_shipping_profiles (workspace_id, project_id, name, is_default) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, name, makeDefault ? 1 : 0]);
    return { id: r.insertId };
  });
}
export async function deleteProfile(scope, input) {
  const id = idOf(input.profile_id, 'Profile');
  const used = await one('SELECT id FROM site_products WHERE shipping_profile_id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL LIMIT 1', [id, scope.workspaceId, scope.projectId]);
  if (used) fail(409, 'Products still use this profile. Move them first');
  const r = await q('UPDATE site_shipping_profiles SET archived_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [id, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Profile not found');
  return { deleted: true };
}
export async function saveZone(scope, input) {
  const name = R.text(input.name, { max: 80, min: 1, label: 'Zone name' });
  const zipZones = config.crm.siteShippingZipZones;
  if (input.zone_id && String(input.regions ?? '').trim() === '') fail(400, 'List the regions for this zone');
  const regions = SR.cleanRegions(input.regions, { zipZones });
  return tx(async (db) => {
    const prof = await db.get('SELECT id FROM site_shipping_profiles WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.profile_id, 'Profile'), scope.workspaceId, scope.projectId]);
    if (!prof) fail(404, 'Profile not found');
    if (input.zone_id) {
      const key = [idOf(input.zone_id, 'Zone'), prof.id, scope.workspaceId, scope.projectId];
      const current = await db.get('SELECT regions FROM site_shipping_zones WHERE id=? AND profile_id=? AND workspace_id=? AND project_id=? FOR UPDATE', key);
      if (!current) fail(404, 'Zone not found');
      if (!zipZones && String(current.regions).includes(':')) fail(400, 'Turn on ZIP-limited zones before changing this zone');
      const r = await db.run('UPDATE site_shipping_zones SET name=?, regions=? WHERE id=? AND profile_id=? AND workspace_id=? AND project_id=?', [name, regions, ...key]);
      if (!r.affectedRows) fail(404, 'Zone not found');
      return { id: Number(input.zone_id) };
    }
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM site_shipping_zones WHERE profile_id=? AND workspace_id=? AND project_id=?', [prof.id, scope.workspaceId, scope.projectId])).n);
    if (n >= 20) fail(400, 'Use up to 20 zones per profile');
    const r = await db.run('INSERT INTO site_shipping_zones (workspace_id, project_id, profile_id, name, regions, position) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, prof.id, name, regions, n]);
    return { id: r.insertId };
  });
}
export async function deleteZone(scope, input) {
  return tx(async (db) => {
    const id = idOf(input.zone_id, 'Zone');
    await db.run('DELETE FROM site_shipping_rates WHERE zone_id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    const r = await db.run('DELETE FROM site_shipping_zones WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'Zone not found');
    return { deleted: true };
  });
}
export async function saveRate(scope, input) {
  const c = SR.cleanRate(input);
  return tx(async (db) => {
    const zone = await db.get('SELECT id FROM site_shipping_zones WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.zone_id, 'Zone'), scope.workspaceId, scope.projectId]);
    if (!zone) fail(404, 'Zone not found');
    if (input.rate_id) {
      const r = await db.run('UPDATE site_shipping_rates SET name=?, kind=?, min_total_cents=?, max_total_cents=?, min_weight_g=?, max_weight_g=?, price_cents=? WHERE id=? AND zone_id=? AND workspace_id=? AND project_id=?', [c.name, c.kind, c.min_total_cents, c.max_total_cents, c.min_weight_g, c.max_weight_g, c.price_cents, idOf(input.rate_id, 'Rate'), zone.id, scope.workspaceId, scope.projectId]);
      if (!r.affectedRows) fail(404, 'Rate not found');
      return { id: Number(input.rate_id) };
    }
    const r = await db.run('INSERT INTO site_shipping_rates (workspace_id, project_id, zone_id, name, kind, min_total_cents, max_total_cents, min_weight_g, max_weight_g, price_cents) VALUES (?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, zone.id, c.name, c.kind, c.min_total_cents, c.max_total_cents, c.min_weight_g, c.max_weight_g, c.price_cents]);
    return { id: r.insertId };
  });
}
export async function deleteRate(scope, input) {
  const r = await q('DELETE FROM site_shipping_rates WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.rate_id, 'Rate'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Rate not found');
  return { deleted: true };
}

// ---------- carriers ----------
export async function listCarriers(scope) {
  const rows = await q('SELECT * FROM site_carriers WHERE workspace_id=? AND project_id=? ORDER BY id', [scope.workspaceId, scope.projectId]);
  return rows.map((c) => { const cfg = (() => { try { return JSON.parse(c.config || '{}'); } catch { return {}; } })(); const full = { ...c, config: cfg }; return { ...full, ...carrierStatus(full) }; });
}
export async function saveCarrier(scope, input) {
  const c = cleanCarrier(input);
  const r = await q('INSERT INTO site_carriers (workspace_id, project_id, kind, name, config, enabled) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, c.kind, c.name, JSON.stringify(c.config), c.enabled]);
  return { id: r.insertId, ...(c.kind === 'custom' ? {} : { switched_off: true }) };
}
export async function deleteCarrier(scope, input) {
  const r = await q('DELETE FROM site_carriers WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.carrier_id, 'Carrier'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Carrier not found');
  return { deleted: true };
}

// ---------- upsells ----------
export async function listUpsells(scope, siteId) {
  return q(`SELECT u.*, o.name AS offer_name, t.name AS trigger_name FROM site_upsells u JOIN site_products o ON o.id=u.offer_product_id AND o.workspace_id=u.workspace_id
    LEFT JOIN site_products t ON t.id=u.trigger_product_id AND t.workspace_id=u.workspace_id WHERE u.workspace_id=? AND u.project_id=? AND u.site_id=? ORDER BY u.position, u.id`, [scope.workspaceId, scope.projectId, idOf(siteId, 'Store')]);
}
export async function saveUpsell(scope, input) {
  const c = SR.cleanUpsell(input);
  return tx(async (db) => {
    const site = await storeSite(scope, input.site_id, db);
    const offer = await db.get("SELECT id FROM site_products WHERE id=? AND site_id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL", [idOf(input.offer_product_id, 'Offer product'), site.id, scope.workspaceId, scope.projectId]);
    if (!offer) fail(404, 'Offer product not found in this store');
    let trigger = null;
    if (input.trigger_product_id) {
      trigger = (await db.get('SELECT id FROM site_products WHERE id=? AND site_id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.trigger_product_id, 'Trigger product'), site.id, scope.workspaceId, scope.projectId]))?.id;
      if (!trigger) fail(404, 'Trigger product not found in this store');
    }
    if (input.upsell_id) {
      const r = await db.run('UPDATE site_upsells SET trigger_product_id=?, offer_product_id=?, headline=?, discount_bp=?, active=? WHERE id=? AND site_id=? AND workspace_id=? AND project_id=?', [trigger, offer.id, c.headline, c.discount_bp, c.active, idOf(input.upsell_id, 'Upsell'), site.id, scope.workspaceId, scope.projectId]);
      if (!r.affectedRows) fail(404, 'Upsell not found');
      return { id: Number(input.upsell_id) };
    }
    const r = await db.run('INSERT INTO site_upsells (workspace_id, project_id, site_id, trigger_product_id, offer_product_id, headline, discount_bp, active) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, site.id, trigger, offer.id, c.headline, c.discount_bp, c.active]);
    return { id: r.insertId };
  });
}
export async function deleteUpsell(scope, input) {
  const r = await q('DELETE FROM site_upsells WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.upsell_id, 'Upsell'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Upsell not found');
  return { deleted: true };
}

// ---------- Shopify import: a store's public products.json (what any visitor can read); drafts only ----------
export async function importShopify(scope, input, { fetcher = safeFetch } = {}) {
  let u; try { u = new URL(String(input.url || '').trim()); } catch { fail(400, 'Enter the full address, starting with https://'); }
  if (u.protocol !== 'https:') fail(400, 'Enter the full address, starting with https://');
  const site = await storeSite(scope, input.site_id);
  let res;
  try { res = await fetcher(`${u.origin}/products.json?limit=50`, { maxBytes: 6 * 1024 * 1024, timeoutMs: 15000, headers: { Accept: 'application/json', 'User-Agent': 'RankHub store import' } }); } catch (e) { fail(502, `Could not reach that store: ${String(e.message).slice(0, 100)}`); }
  if (res.status >= 400) fail(502, `That store answered ${res.status}. Its product list may be private`);
  let j; try { j = await res.json(); } catch { fail(502, 'That address did not answer with a product list'); }
  const list = (Array.isArray(j?.products) ? j.products : []).slice(0, 50);
  let made = 0; let skipped = 0;
  for (const sp of list) {
    try {
      const variants = (Array.isArray(sp.variants) ? sp.variants : []).slice(0, 50);
      const first = variants[0];
      if (!first) { skipped += 1; continue; }
      const price = SR.cents(first.price, 'Price');
      const prodName = R.text(sp.title, { max: 160, min: 1, label: 'Product name' });
      const slug = R.slugOf(sp.handle || prodName, { max: 80 });
      const existing = await one('SELECT id FROM site_products WHERE site_id=? AND slug=? AND workspace_id=? AND project_id=?', [site.id, slug, scope.workspaceId, scope.projectId]);
      if (existing) { skipped += 1; continue; }
      const description = R.text(String(sp.body_html || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' '), { max: 2000, label: 'Description' });
      let image = ''; try { image = R.mediaUrl(sp.images?.[0]?.src); } catch { image = ''; }
      const p = await saveProduct(scope, { site_id: site.id, name: prodName, slug, description, image_url: image, price: SR.dollars(price), sku: first.sku || '', weight_g: Number(first.grams) || 0, status: 'draft' });
      await q("UPDATE site_products SET source='shopify', external_id=? WHERE id=? AND workspace_id=? AND project_id=?", [String(sp.id || '').slice(0, 80), p.id, scope.workspaceId, scope.projectId]);
      if (variants.length > 1) for (const v of variants) await saveVariant(scope, { product_id: p.id, name: v.title && v.title !== 'Default Title' ? v.title : prodName, sku: v.sku || '', price: SR.dollars(SR.cents(v.price, 'Option price')) });
      made += 1;
    } catch (e) { if (!e.crm) throw e; skipped += 1; }
  }
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'site.shopify_import',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, site.id, `${made} products from ${u.hostname}`.slice(0, 480)]);
  return { imported: made, skipped };
}

// ---------- public: products for page elements, the cart, checkout ----------
export async function storeCtx(site, productIds) {
  const ids = [...new Set(productIds.map(Number).filter(Boolean))];
  const map = new Map();
  if (!ids.length) return map;
  const ph = ids.map(() => '?').join(',');
  const prods = await q(`SELECT id, name, description, image_url, price_cents, track_stock, stock FROM site_products WHERE workspace_id=? AND project_id=? AND site_id=? AND status='active' AND archived_at IS NULL AND id IN (${ph})`, [site.workspace_id, site.project_id, site.id, ...ids]);
  const vars = prods.length ? await q(`SELECT id, product_id, name, price_cents, stock FROM site_product_variants WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND product_id IN (${prods.map(() => '?').join(',')}) ORDER BY position, id`, [site.workspace_id, site.project_id, ...prods.map((p) => p.id)]) : [];
  for (const p of prods) {
    const vs = vars.filter((v) => Number(v.product_id) === Number(p.id)).map((v) => ({ id: v.id, name: v.name, price_cents: Number(v.price_cents), sold_out: v.stock != null && Number(v.stock) <= 0 }));
    map.set(String(p.id), { id: p.id, name: p.name, description: p.description, image_url: p.image_url, price_cents: Number(p.price_cents), variants: vs.length ? vs : [{ id: 0, name: p.name, price_cents: Number(p.price_cents), sold_out: !!p.track_stock && Number(p.stock) <= 0 }] });
  }
  // W6.5 D-A4-040 (flag CRM_STORE_REVIEWS): published reviews add the star line to the product card. Flag off: nothing added.
  if (config.crm.storeReviews && map.size) {
    const rat = await ratingsFor(site, [...map.values()].map((p) => p.id));
    for (const [k, p] of map) { const r = rat.get(k); if (r) { p.rating = Math.round(r.avg * 10) / 10; p.review_count = r.count; } }
  }
  return map;
}

// Price the cart from the database. items: [{ product_id, variant_id, qty, upsell_id }]. Returns lines, subtotal, offers, shipping needs.
export async function priceCart(site, items, { db = { all: q, get: one } } = {}) {
  const lines = [];
  const scope = [site.workspace_id, site.project_id, site.id];
  const ids = [...new Set(items.map((i) => i.product_id))];
  if (!ids.length) return { lines, subtotal_cents: 0, offers: [] };
  const prods = await db.all(`SELECT * FROM site_products WHERE workspace_id=? AND project_id=? AND site_id=? AND status='active' AND archived_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`, [...scope, ...ids]);
  const vars = await db.all(`SELECT * FROM site_product_variants WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND product_id IN (${ids.map(() => '?').join(',')})`, [site.workspace_id, site.project_id, ...ids]);
  const ups = await db.all('SELECT * FROM site_upsells WHERE workspace_id=? AND project_id=? AND site_id=? AND active=1', scope);
  const inCart = new Set(ids.map(Number));
  for (const it of items) {
    const p = prods.find((x) => Number(x.id) === Number(it.product_id));
    if (!p) continue;
    const optionList = vars.filter((v) => Number(v.product_id) === Number(p.id) && !v.archived_at);
    const v = optionList.length ? optionList.find((x) => Number(x.id) === Number(it.variant_id)) : null;
    if (optionList.length && !v) continue;
    let unit = Number((v || p).price_cents); let isUpsell = 0;
    if (it.upsell_id) {
      const u = ups.find((x) => Number(x.id) === Number(it.upsell_id) && Number(x.offer_product_id) === Number(p.id) && (x.trigger_product_id == null || inCart.has(Number(x.trigger_product_id))));
      if (u) { unit = SR.upsellPrice(unit, u.discount_bp); isUpsell = 1; }
    }
    const stock = v ? v.stock : (p.track_stock ? p.stock : null);
    lines.push({ product_id: Number(p.id), variant_id: v ? Number(v.id) : 0, name: v && v.name !== p.name ? `${p.name} - ${v.name}` : p.name, sku: (v?.sku || p.sku || ''), qty: it.qty, unit_price_cents: unit, line_total_cents: unit * it.qty, taxable: !!p.taxable, requires_shipping: !!p.requires_shipping, weight_g: Number(p.weight_g) || 0, profile_id: p.shipping_profile_id == null ? null : Number(p.shipping_profile_id), stock: stock == null ? null : Number(stock), is_upsell: isUpsell, upsell_id: it.upsell_id || 0 });
  }
  const subtotal = lines.reduce((a, l) => a + l.line_total_cents, 0);
  const offers = [];
  for (const u of ups) {
    if (u.trigger_product_id != null && !inCart.has(Number(u.trigger_product_id))) continue;
    if (inCart.has(Number(u.offer_product_id))) continue;
    const o = await db.get("SELECT id, name, price_cents FROM site_products WHERE id=? AND workspace_id=? AND project_id=? AND site_id=? AND status='active' AND archived_at IS NULL AND NOT EXISTS (SELECT 1 FROM site_product_variants v WHERE v.product_id=site_products.id AND v.workspace_id=site_products.workspace_id AND v.archived_at IS NULL)", [u.offer_product_id, ...scope]);
    if (o) offers.push({ upsell_id: Number(u.id), product_id: Number(o.id), name: o.name, headline: u.headline, regular_cents: Number(o.price_cents), price_cents: SR.upsellPrice(o.price_cents, u.discount_bp) });
  }
  return { lines, subtotal_cents: subtotal, offers: offers.slice(0, 3) };
}

async function shippingFor(site, lines, dest, db = { all: q }) {
  const need = lines.filter((l) => l.requires_shipping);
  if (!need.length) return { cents: 0, label: '' };
  const profiles = await db.all('SELECT * FROM site_shipping_profiles WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY is_default DESC, id', [site.workspace_id, site.project_id]);
  if (!profiles.length) return { cents: 0, label: 'Shipping arranged with the seller' };
  const def = profiles.find((p) => p.is_default) || profiles[0];
  const zones = await db.all('SELECT * FROM site_shipping_zones WHERE workspace_id=? AND project_id=? ORDER BY position, id', [site.workspace_id, site.project_id]);
  const rates = await db.all('SELECT * FROM site_shipping_rates WHERE workspace_id=? AND project_id=? ORDER BY price_cents, id', [site.workspace_id, site.project_id]);
  const groups = new Map();
  for (const l of need) { const pid = l.profile_id && profiles.some((p) => Number(p.id) === l.profile_id) ? l.profile_id : Number(def.id); const g = groups.get(pid) || { subtotal_cents: 0, weight_g: 0 }; g.subtotal_cents += l.line_total_cents; g.weight_g += l.weight_g * l.qty; groups.set(pid, g); }
  const shaped = [...groups].map(([pid, g]) => ({ ...g, zones: zones.filter((z) => Number(z.profile_id) === pid).map((z) => ({ ...z, rates: rates.filter((r) => Number(r.zone_id) === Number(z.id)) })) }));
  return SR.quoteShipping(shaped, dest, { zipZones: config.crm.siteShippingZipZones });
}
export async function quoteCart(site, items, destInput) {
  const priced = await priceCart(site, items);
  let dest; try { dest = SR.cleanAddress(destInput, { required: false }); } catch (e) { return { ...priced, shipping: { error: e.message } }; }
  const shipping = dest.region || dest.postal ? await shippingFor(site, priced.lines, dest) : { cents: null, label: '' };
  return { ...priced, dest, shipping };
}

// W6.5 D-A4-050 (flag CRM_STORE_PICKUP): the store's pickup settings when the buyer chose pickup, else null. Flag off: always null.
export function pickupRequested(site, input) {
  if (!config.crm.storePickup || String(input.delivery || '') !== 'pickup') return null;
  const p = RW.pickupOf(parseSettings(site.settings));
  if (!p.enabled) fail(400, 'This store does not offer pickup');
  return p;
}

// Place an order. Everything is priced here; the visitor sends only ids, counts and contact details.
export async function placeOrder(site, input, { ip = '', ua = '', fetcher } = {}) {
  void fetcher;
  if (input.website) return { ok: true, honeypot: true };
  const key = String(input.request_key || '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key)) fail(400, 'Reload the page and try again');
  const prior = await one('SELECT id, document_id, total_cents FROM site_orders WHERE site_id=? AND request_key=? AND workspace_id=? AND project_id=?', [site.id, key, site.workspace_id, site.project_id]);
  if (prior) return { ok: true, order_id: Number(prior.id), total_cents: Number(prior.total_cents), replay: true };
  const name = R.text(input.name, { max: 160, min: 1, label: 'Name' });
  const email = R.text(input.email, { max: 254, min: 1, label: 'Email' }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Enter a valid email');
  const phone = R.text(input.phone, { max: 40, label: 'Phone' });
  const items = (Array.isArray(input.items) ? input.items : []).slice(0, 20).map((i) => ({ product_id: Number(i.product_id), variant_id: Number(i.variant_id) || 0, qty: Math.min(20, Math.max(1, Math.trunc(Number(i.qty)) || 1)), upsell_id: Number(i.upsell_id) || 0 })).filter((i) => i.product_id > 0);
  if (!items.length) fail(400, 'Your cart is empty');
  const sc = { workspaceId: site.workspace_id, projectId: site.project_id, userId: null };
  const out = await tx(async (db) => {
    const priced = await priceCart(site, items, { db: { all: (s, a) => db.all(s, a), get: (s, a) => db.get(s, a) } });
    if (priced.lines.length !== items.length) fail(409, 'Something in your cart is no longer available');
    const pickup = pickupRequested(site, input);
    if (pickup && priced.lines.some((l) => l.requires_shipping)) fail(400, 'An item that needs shipping cannot be picked up. Choose shipping.');
    const needsShip = !pickup && priced.lines.some((l) => l.requires_shipping);
    const dest = pickup ? null : SR.cleanAddress(input.ship_to, { required: needsShip });
    const ship = pickup ? { cents: pickup.charge_cents, label: `Pickup at ${pickup.address}`.slice(0, 120) } : needsShip ? await shippingFor(site, priced.lines, dest, { all: (s, a) => db.all(s, a) }) : { cents: 0, label: '' };
    if (ship.error) fail(400, ship.error);
    // Stock: taken here, inside the transaction, so two buyers cannot both get the last one.
    for (const l of priced.lines) {
      if (l.stock == null) continue;
      const r = l.variant_id
        ? await db.run('UPDATE site_product_variants SET stock=stock-? WHERE id=? AND workspace_id=? AND project_id=? AND stock>=?', [l.qty, l.variant_id, site.workspace_id, site.project_id, l.qty])
        : await db.run('UPDATE site_products SET stock=stock-? WHERE id=? AND workspace_id=? AND project_id=? AND stock>=?', [l.qty, l.product_id, site.workspace_id, site.project_id, l.qty]);
      if (!r.affectedRows) fail(409, `${l.name} is sold out or has fewer than ${l.qty} left`);
    }
    let contact = await db.get('SELECT * FROM crm_contacts WHERE project_id=? AND email=? AND workspace_id=? AND deleted_at IS NULL', [site.project_id, email, site.workspace_id]);
    if (!contact) contact = await createContact(db, sc, { name, email, phone, source: 'store' });
    const total = priced.subtotal_cents + ship.cents;
    const o = await db.run('INSERT INTO site_orders (workspace_id, project_id, site_id, page_id, contact_id, request_key, subtotal_cents, shipping_cents, total_cents, shipping_label, ship_to, note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      [site.workspace_id, site.project_id, site.id, Number(input.page_id) || null, contact.id, key, priced.subtotal_cents, ship.cents, total, ship.label || '', needsShip ? JSON.stringify(dest) : null, R.text(input.note, { max: 500, label: 'Note' })]);
    for (const l of priced.lines) await db.run('INSERT INTO site_order_items (workspace_id, project_id, order_id, product_id, variant_id, name, sku, quantity, unit_price_cents, line_total_cents, is_upsell) VALUES (?,?,?,?,?,?,?,?,?,?,?)', [site.workspace_id, site.project_id, o.insertId, l.product_id, l.variant_id || null, l.name.slice(0, 200), l.sku, l.qty, l.unit_price_cents, l.line_total_cents, l.is_upsell]);
    await activity(db, sc, 'site.order_placed', o.insertId, `${site.name}: ${SR.dollars(total)}`);
    return { order_id: Number(o.insertId), contact_id: Number(contact.id), total_cents: total, lines: priced.lines, ship };
  });
  // The invoice uses the existing Payments code (its own transactions), after the order and stock are safely saved.
  let document = null;
  try {
    const doc = await P.createDocument(sc, { kind: 'invoice', contact_id: out.contact_id, title: `Order ${site.name}`.slice(0, 160) });
    for (const l of out.lines) await P.addLine(sc, { document_id: doc.id, description: l.name, quantity: String(l.qty), unit_price: SR.dollars(l.unit_price_cents), unit: 'each', taxable: l.taxable ? '1' : '0' });
    if (out.ship.cents > 0) await P.addLine(sc, { document_id: doc.id, description: `Shipping: ${out.ship.label || 'standard'}`.slice(0, 500), quantity: '1', unit_price: SR.dollars(out.ship.cents), unit: 'each', taxable: '0' });
    const issued = await P.finalize(sc, { document_id: doc.id });
    document = { id: doc.id, number: issued.number };
    await q('UPDATE site_orders SET document_id=? WHERE id=? AND workspace_id=? AND project_id=?', [doc.id, out.order_id, site.workspace_id, site.project_id]);
  } catch (e) {
    if (!e.crm) throw e;
    await q('UPDATE site_orders SET note=? WHERE id=? AND workspace_id=? AND project_id=?', [`Invoice not made: ${e.message}`.slice(0, 500), out.order_id, site.workspace_id, site.project_id]);
  }
  recordEvent(site, { pageId: Number(input.page_id) || null, variant: /^[A-D]$/.test(String(input.variant)) ? input.variant : 'A', kind: 'order', visitor: visitorHash(ip, ua), device: deviceOf(ua) }).catch(() => {});
  const base = String(config.appUrl || '').replace(/\/+$/, '');
  const payUrl = await startPayment({ id: out.order_id, total_cents: out.total_cents, email }, { success: `${base}/site/${site.slug}`, cancel: `${base}/site/${site.slug}/cart` }).catch(() => null);
  return { ok: true, order_id: out.order_id, total_cents: out.total_cents, invoice: document?.number || null, pay_url: payUrl };
}

// ---------- orders (staff) ----------
export async function listOrders(scope, siteId) {
  return q(`SELECT o.id, o.status, o.subtotal_cents, o.shipping_cents, o.total_cents, o.created_at, o.document_id, o.note, c.name AS customer, c.email,
      (SELECT GROUP_CONCAT(CONCAT(i.quantity, ' x ', i.name) SEPARATOR '; ') FROM site_order_items i WHERE i.order_id=o.id AND i.workspace_id=o.workspace_id AND i.project_id=o.project_id) AS items
    FROM site_orders o JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id WHERE o.workspace_id=? AND o.project_id=? AND o.site_id=? ORDER BY o.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId, idOf(siteId, 'Store')]);
}
// D-A4-043 (flag storePackingSlip): the facts a packing slip prints for one order. Staff only; the route checks the flag.
export async function packingSlip(scope, orderId) {
  const o = await one(`SELECT o.id, o.site_id, o.created_at, o.ship_to, o.shipping_label, o.note, o.status, c.name AS customer, c.email, s.name AS store_name
    FROM site_orders o JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id JOIN site_sites s ON s.id=o.site_id AND s.workspace_id=o.workspace_id
    WHERE o.id=? AND o.workspace_id=? AND o.project_id=?`, [idOf(orderId, 'Order'), scope.workspaceId, scope.projectId]);
  if (!o) fail(404, 'Order not found');
  const items = await q(`SELECT i.name, i.sku, i.quantity, p.weight_g, p.length_mm, p.width_mm, p.height_mm FROM site_order_items i
    LEFT JOIN site_products p ON p.id=i.product_id AND p.workspace_id=i.workspace_id AND p.project_id=i.project_id
    WHERE i.order_id=? AND i.workspace_id=? AND i.project_id=? ORDER BY i.id LIMIT 200`, [o.id, scope.workspaceId, scope.projectId]);
  let shipTo = null;
  try { shipTo = o.ship_to ? JSON.parse(o.ship_to) : null; } catch { shipTo = null; }
  return { ...o, ship_to: shipTo && typeof shipTo === 'object' ? shipTo : null, items };
}
export async function setOrderStatus(scope, input) {
  const status = R.pick(input.status, ['fulfilled', 'cancelled', 'paid'], '', 'Status');
  if (!status) fail(400, 'Choose fulfilled, cancelled or paid');
  const o = await one('SELECT id, status, document_id FROM site_orders WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.order_id, 'Order'), scope.workspaceId, scope.projectId]);
  if (!o) fail(404, 'Order not found');
  if (o.status === 'cancelled') fail(409, 'This order is cancelled');
  await q('UPDATE site_orders SET status=? WHERE id=? AND workspace_id=? AND project_id=?', [status, o.id, scope.workspaceId, scope.projectId]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'site.order_status',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, o.id, status]);
  return { id: o.id, status };
}
