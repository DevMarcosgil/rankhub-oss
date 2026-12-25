// src/crm/line-items.js — Field quick wins (2026-10-07, A): one searchable list of line items for the estimate and
// invoice editor. Five read-only sources: the project's products (crm_products), the roofing price list seed
// (data/roofing-price-list.json), template lines (the project's crm_estimate_templates plus the starter seed), the Field
// catalog (field_catalog) and the spec library (crm_spec_sheets). Only products and priced seed rows carry a sell
// price. A template line priced 0, every catalog item (cost_cents is a cost, not a price) and every spec sheet come back
// with price_cents null, so a pick never invents a price. The DB part (itemSearch, loadRoofingPriceList) is below.
import { q } from '../db.js';
import { tx, activity } from './store.js';
import { readSeed, parse, listSpecSheets } from './estimate-templates.js';
import { UNITS } from './payments.js';

export const PICK_CATEGORIES = [
  ['shingle', 'Shingle'], ['flat', 'Flat roof'], ['metal', 'Metal'], ['flashing', 'Flashing & edge'], ['gutters', 'Gutters'],
  ['deck', 'Deck & carpentry'], ['disposal', 'Tear-off & disposal'], ['labor', 'Labor'], ['other', 'Other'],
];
export const PICK_CATEGORY_KEYS = PICK_CATEGORIES.map(([k]) => k);
export const SOURCES = ['product', 'pricelist', 'template', 'catalog', 'spec'];
const WEIGHT = { product: 4, pricelist: 3, template: 2, catalog: 1, spec: 0 };
// Template categories (estimate-templates.js CATEGORIES) and spec categories (SPEC_CATEGORIES) that map cleanly.
const HINTS = {
  ...Object.fromEntries(PICK_CATEGORY_KEYS.filter((k) => k !== 'other').map((k) => [k, k])),
  'shingle-replacement': 'shingle', 'shingle-repair': 'shingle', underlayment: 'shingle',
  'flat-tpo': 'flat', 'flat-pvc': 'flat', 'flat-epdm': 'flat', 'flat-coating': 'flat', membrane: 'flat', adhesive: 'flat', fastener: 'flat',
  plate: 'flat', insulation: 'flat', 'cover-board': 'flat', walkway: 'flat', drain: 'flat',
  'metal-panel': 'metal', 'chimney-flashing': 'flashing', 'edge-metal': 'flashing', coping: 'flashing',
  'carpentry-rot': 'deck', 'deck-framing': 'deck',
};
const RULES = [
  ['disposal', /\b(dumpster|disposal|haul|debris|tear[\s-]?off|demolition|remove)\b/],
  ['gutters', /\b(gutters?|downspouts?)\b/],
  ['flashing', /\b(flashing|drip edge|edge metal|coping|counterflash\w*|pipe boots?|ridge vent|ridge cap)\b/],
  ['flat', /\b(tpo|pvc|epdm|membrane|polyiso|cover ?board|coating|duro-?last|walkway|drain)\b/],
  ['metal', /\b(metal|standing seam|panels?)\b/],
  ['shingle', /\b(shingles?|underlayment|ice and water|leak barrier|starter|timberline)\b/],
  ['deck', /\b(deck|decking|osb|plywood|sheathing|fascia|soffit|framing|rot|carpentry)\b/],
  ['labor', /\b(labor|crew|hours?)\b/],
];
const UNIT_ALIASES = { ea: 'each', pc: 'each', pcs: 'each', piece: 'each', bundle: 'each', roll: 'each', box: 'each', tube: 'each', sheet: 'each', pail: 'each', hr: 'hour', hrs: 'hour', hours: 'hour', ft: 'lf', 'lin ft': 'lf', sf: 'sqft', 'sq ft': 'sqft', square: 'sq', squares: 'sq' };

export const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
export function unitFor(u) {
  const s = String(u ?? '').trim().toLowerCase();
  return UNITS.includes(s) ? s : UNIT_ALIASES[s] || 'each';
}
export function categoryOf(text, hint = '') {
  const h = HINTS[String(hint ?? '')];
  if (h) return h;
  const s = String(text ?? '').toLowerCase();
  for (const [k, re] of RULES) if (re.test(s)) return k;
  return 'other';
}
const item = (o) => ({ source: 'product', ref: '', name: '', description: '', unit: 'each', price_cents: null, taxable: 1, category: 'other', product_id: null, spec_key: '', ...o });
const priceOf = (v) => { const n = Number(v); return v != null && v !== '' && Number.isFinite(n) && n > 0 ? Math.round(n) : null; };

export function productItems(rows) {
  return (rows || []).map((r) => item({ source: 'product', ref: String(r.id), name: String(r.name), description: String(r.description || ''), unit: unitFor(r.unit),
    price_cents: Number(r.price_cents), taxable: Number(r.taxable) ? 1 : 0, category: categoryOf(`${r.name} ${r.description || ''}`), product_id: Number(r.id) }));
}
export function priceListItems(rows = readSeed('roofing-price-list.json')) {
  return (rows || []).filter((r) => r && r.name).map((r) => item({ source: 'pricelist', ref: String(r.key || r.name), name: String(r.name).slice(0, 160), description: String(r.description || ''),
    unit: unitFor(r.unit), price_cents: Number.isInteger(r.price_cents) && r.price_cents > 0 ? r.price_cents : null, taxable: r.taxable === false ? 0 : 1, category: categoryOf(r.name, r.category) }));
}
export function templateLineItems(templates) {
  const out = [];
  for (const t of templates || []) {
    for (const l of parse(t.lines, [])) {
      if (!l || !l.description) continue;
      out.push(item({ source: 'template', ref: String(t.starter_key || t.id || t.name), name: String(l.description).slice(0, 500),
        description: l.scope_text ? String(l.scope_text).slice(0, 300) : `From template: ${t.name}`, unit: unitFor(l.unit), price_cents: priceOf(l.unit_price_cents),
        taxable: l.taxable === 0 || l.taxable === false || l.taxable === '0' ? 0 : 1, category: categoryOf(l.description, t.category), spec_key: String(l.spec_key || '') }));
    }
  }
  return out;
}
export function catalogItems(rows) {
  return (rows || []).map((r) => item({ source: 'catalog', ref: String(r.id), name: String(r.name), description: r.type === 'labor' ? 'Labor (Field catalog)' : `Material (Field catalog)${r.supplier ? `, ${r.supplier}` : ''}`,
    unit: unitFor(r.unit), price_cents: null, category: categoryOf(r.name, r.type === 'labor' ? 'labor' : r.category) }));
}
export function specItems(rows) {
  return (rows || []).map((r) => item({ source: 'spec', ref: String(r.sku_key), name: `${r.manufacturer && r.manufacturer !== 'Other' ? `${r.manufacturer} ` : ''}${r.name}`.slice(0, 500),
    description: String(r.spec_line || ''), unit: unitFor(r.unit), price_cents: null, category: categoryOf(r.name, r.category), spec_key: String(r.sku_key) }));
}
// Every query word must appear in the name or description. Score: 10 per word found in the name, plus the source
// weight. Sorted, then duplicate suggestions are skipped while individually priced products stay selectable (a product beats the same name on the price list).
export function rankItems(items, { q: query = '', category = '', limit = 40 } = {}) {
  const words = norm(query).split(' ').filter(Boolean).slice(0, 8);
  const cat = PICK_CATEGORY_KEYS.includes(category) ? category : '';
  const scored = [];
  for (const it of items || []) {
    if (!it || !it.name) continue;
    if (cat && it.category !== cat) continue;
    const name = norm(it.name); const hay = `${name} ${norm(it.description)}`;
    if (words.some((w) => !hay.includes(w))) continue;
    scored.push({ it, score: words.filter((w) => name.includes(w)).length * 10 + (WEIGHT[it.source] ?? 0) });
  }
  scored.sort((a, b) => b.score - a.score || String(a.it.name).localeCompare(String(b.it.name)));
  const max = Math.max(1, Math.min(100, Number(limit) || 40));
  const seen = new Set(); const out = [];
  for (const { it } of scored) {
    const k = norm(it.name);
    if (seen.has(k) && it.source !== 'product') continue;
    seen.add(k); out.push(it);
    if (out.length >= max) break;
  }
  return out;
}
// ---------- DB: search and the one-time price list load ----------
// SQL narrows by the first word only (LIKE on a normalised word, so % and _ never reach the pattern); rankItems then
// checks every word. Template lines come from the project's templates and the starter seed (deduped by name).
export async function itemSearch(scope, { q: query = '', category = '', limit = 40, office = null } = {}) {
  const text = String(query ?? '').trim().slice(0, 60);
  const first = norm(text).split(' ').filter(Boolean)[0] || '';
  const like = `%${first}%`;
  const ws = scope.workspaceId; const pid = scope.projectId;
  const [products, cat, templates, specs] = await Promise.all([
    q(`SELECT id, name, description, unit, price_cents, taxable FROM crm_products WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND (location_id IS NULL OR location_id=?)${first ? ' AND (name LIKE ? OR description LIKE ?)' : ''} ORDER BY name,id LIMIT 300`, [ws, pid, office, ...(first ? [like, like] : [])]),
    q(`SELECT id, name, type, unit, supplier, category FROM field_catalog WHERE workspace_id=? AND project_id=? AND active=1 AND (location_id IS NULL OR location_id=?)${first ? ' AND (name LIKE ? OR sku LIKE ? OR supplier LIKE ?)' : ''} ORDER BY name LIMIT 300`, [ws, pid, office, ...(first ? [like, like, like] : [])]),
    q('SELECT id, name, category, `lines` FROM crm_estimate_templates WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY id LIMIT 200', [ws, pid]),
    listSpecSheets(scope, { search: first, limit: 150 }),
  ]);
  return rankItems([
    ...productItems(products), ...priceListItems(), ...templateLineItems([...templates, ...readSeed('estimate-templates.json')]), ...catalogItems(cat), ...specItems(specs),
  ], { q: text, category, limit });
}
const pricedSeed = (rows) => (rows || readSeed('roofing-price-list.json')).filter((r) => r && r.name && Number.isInteger(r.price_cents) && r.price_cents > 0);
// Copies the priced seed rows into crm_products, skipping any name the project already has (his own price stays).
// The project row is locked first, so two clicks at once run one after the other and the second adds nothing.
export async function loadRoofingPriceList(scope, { rows = null } = {}) {
  const list = pricedSeed(rows);
  return tx(async (db) => {
    await db.get('SELECT id FROM projects WHERE id=? AND workspace_id=? FOR UPDATE', [scope.projectId, scope.workspaceId]);
    const have = new Set((await db.all('SELECT name FROM crm_products WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).map((r) => norm(r.name)));
    let added = 0; let skipped = 0;
    for (const r of list) {
      const name = String(r.name).slice(0, 160);
      if (have.has(norm(name))) { skipped++; continue; }
      const ins = await db.run('INSERT INTO crm_products (workspace_id, project_id, name, unit, price_cents, taxable, description, scope_text) VALUES (?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, name, unitFor(r.unit), String(r.price_cents), r.taxable === false ? 0 : 1, String(r.description || '').slice(0, 1000), String(r.scope_text || '').slice(0, 1000)]);
      await activity(db, scope, 'product.created', ins.insertId, `${name} (roofing price list)`);
      have.add(norm(name)); added++;
    }
    return { added, skipped, total: list.length };
  });
}
export async function priceListState(scope) {
  const list = pricedSeed(null);
  const have = new Set((await q('SELECT name FROM crm_products WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).map((r) => norm(r.name)));
  return { total: list.length, loaded: list.filter((r) => have.has(norm(r.name))).length };
}
