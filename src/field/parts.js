// src/field/parts.js - roof parts: the "Load all roof parts" catalog action and the template picker's write.
// The lists themselves are data in roof-parts.js (pure). Everything here is scoped by workspace_id and project_id.
import { parseCsv } from '../util/csv.js';
import { centsOf } from './store.js';
import { q } from '../db.js';
import { tx, fail, idOf, activity } from '../crm/store.js';
import { DEFAULTS, insertItem } from './catalog.js';
import { OPTIONS } from './templates.js';
import { ROOF_PARTS, partRow, jumpstartParts, jumpstartPlan } from './roof-parts.js';

// Adds every roof part whose name is not already in this project's catalog (live or archived, matched without regard to case),
// with cost NULL. An item that exists is never touched: its cost, coverage, supplier and category stay as they are. Run it
// twice and the second run creates nothing. One transaction, so a failure adds none.
export async function loadAllRoofParts(scope) {
  return tx(async db => {
    await db.get('SELECT id FROM projects WHERE id=? AND workspace_id=? FOR UPDATE', [scope.projectId, scope.workspaceId]);
    const have = new Set((await db.all('SELECT name FROM field_catalog WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).map(r => String(r.name).toLowerCase()));
    let created = 0;
    for (const part of ROOF_PARTS) {
      if (have.has(part.name.toLowerCase())) continue;
      await insertItem(db, scope, { ...DEFAULTS, ...partRow(part) });
      have.add(part.name.toLowerCase());
      created++;
    }
    return { created, skipped: ROOF_PARTS.length - created, total: ROOF_PARTS.length };
  });
}

// RX-w6-42: the names already in this project's catalog (live or archived), lower-case. Scoped by workspace and project.
export async function catalogNames(scope) {
  return new Set((await q('SELECT name FROM field_catalog WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).map(r => String(r.name).toLowerCase()));
}

// A supplier sheet quotes a purchase unit. Keep leading zeroes in SKUs and match
// both SKU and unit from the same supplier, never an item's name or pack coverage.
export function pricedJumpstart(input, have = new Set()) {
  const plan = jumpstartPlan(input.brands ?? input.jbrand, have);
  if (!plan.brands.length) fail(400, 'Pick at least one brand');
  const csv = String(input.price_csv || '').trim();
  if (!csv) return plan;
  const supplier = String(input.supplier || '').trim().toLowerCase();
  if (!['abc', 'qxo', 'srs'].includes(supplier)) fail(400, 'Choose ABC, QXO or SRS for this sheet');
  if (Buffer.byteLength(csv) > 100000) fail(400, 'Use a price sheet under 100 KB');
  let rows;
  try { rows = parseCsv(csv, { strictQuotes: true }); } catch (e) { fail(400, e.message); }
  const headers = rows.shift()?.map(col => col.trim().toLowerCase()) || [];
  const columns = ['sku', 'unit', 'cost'].map(key => headers.indexOf(key));
  if (columns.includes(-1) || new Set(headers).size !== headers.length) fail(400, 'Use one column each for sku, unit and cost');
  if (!rows.length || rows.length > 2000) fail(400, 'Use a sheet with 1 to 2,000 price rows');
  const keyFor = (sku, unit) => JSON.stringify([sku.trim().toUpperCase(), unit.trim().toLowerCase()]);
  const quotes = new Map();
  for (const [i, row] of rows.entries()) {
    if (row.length !== headers.length) fail(400, `Check the columns on price row ${i + 2}`);
    const [sku, unit, cost] = columns.map(j => row[j]);
    if (!sku.trim() || !unit.trim()) fail(400, `SKU and purchase unit are required on row ${i + 2}`);
    const key = keyFor(sku, unit);
    if (quotes.has(key)) fail(400, `Repeated SKU and unit on price row ${i + 2}`);
    const cents = centsOf(cost, `Cost on price row ${i + 2}`);
    if (cents == null || cents > 2147483647) fail(400, `Enter a valid catalog cost on row ${i + 2}`);
    quotes.set(key, cents);
  }
  const matched = new Set();
  for (const item of plan.items) {
    const key = keyFor(item[supplier], item.sold_by);
    if (!quotes.has(key)) continue;
    if (matched.has(key)) fail(400, `SKU ${item[supplier]} matches two selected items with the same unit`);
    matched.add(key);
    item.price = quotes.get(key);
  }
  return { ...plan, supplier: supplier.toUpperCase(), matched: matched.size, unmatched: rows.length - matched.size };
}

// RX-w6-42 Jumpstart wizard, step 3: adds the items of the picked brands (Roofr's material list, roof-parts-brands.js) whose name is not
// already in this project's catalog. Only supplier quotes matched by SKU and purchase unit set a price.
// The project lock serializes simultaneous imports and preserves existing items and their prices.
export async function loadJumpstartBrands(scope, input = {}) {
  const plan = pricedJumpstart({ ...input, brands: input.brands ?? input.brand });
  const parts = jumpstartParts(plan.brands);
  const quoted = new Map(plan.items.filter(i => i.price != null).map(i => [i.name, i]));
  return tx(async db => {
    await db.get('SELECT id FROM projects WHERE id=? AND workspace_id=? FOR UPDATE', [scope.projectId, scope.workspaceId]);
    const have = new Set((await db.all('SELECT name FROM field_catalog WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).map(r => String(r.name).toLowerCase()));
    let created = 0;
    for (const part of parts) {
      if (have.has(part.name.toLowerCase())) continue;
      const item = quoted.get(part.name);
      const price = item ? { cost_cents: item.price, supplier: plan.supplier, sku: item[plan.supplier.toLowerCase()] } : {};
      await insertItem(db, scope, { ...DEFAULTS, ...partRow(part), ...price });
      have.add(part.name.toLowerCase());
      created++;
    }
    return { brands: plan.brands, created, skipped: parts.length - created, total: parts.length };
  });
}

const OPT = '`option`';
const idsOf = (v) => [...new Set((Array.isArray(v) ? v : [v]).flatMap(x => String(x ?? '').split(',')).map(x => x.trim()).filter(Boolean).map(x => idOf(x, 'Catalog item')))];

// The template page's "Roof parts" panel: tick or untick catalog items on one option of a template. pick = the ids left ticked.
// Only live catalog items can change; a template line whose item was archived stays until it is removed by hand. A ticked item
// that is already on the option keeps its row (quantity, section, order); a new one goes to the end. Revision-checked like every
// template write; the template's catalog costs are not touched.
export async function setTemplatePicks(scope, input = {}) {
  const option = String(input.option ?? '').trim().toLowerCase();
  if (!OPTIONS.includes(option)) fail(400, `Option must be one of: ${OPTIONS.join(', ')}`);
  const ticked = new Set(idsOf(input.pick ?? input.picks));
  return tx(async db => {
    const row = await db.get('SELECT * FROM field_templates WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.template_id ?? input.id, 'Template'), scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Template not found');
    if (!Number(row.active)) fail(409, 'This template is archived. Restore it first.');
    if (input.revision != null && input.revision !== '' && Number(row.revision) !== Number(input.revision)) fail(409, 'This template changed. Refresh before saving.');
    const active = new Set((await db.all('SELECT id FROM field_catalog WHERE workspace_id=? AND project_id=? AND active=1', [scope.workspaceId, scope.projectId])).map(r => Number(r.id)));
    const foreign = [...ticked].filter(i => !active.has(i));
    if (foreign.length) fail(404, `Catalog item not found: ${foreign.join(', ')}`);
    const lines = await db.all(`SELECT id, catalog_id, sort FROM field_template_items WHERE template_id=? AND ${OPT}=? ORDER BY sort, id`, [row.id, option]);
    const total = Number((await db.get('SELECT COUNT(*) AS n FROM field_template_items WHERE template_id=?', [row.id])).n);
    const onIt = new Set(lines.map(l => Number(l.catalog_id)));
    const drop = lines.filter(l => active.has(Number(l.catalog_id)) && !ticked.has(Number(l.catalog_id)));
    const add = [...ticked].filter(i => !onIt.has(i));
    if (total - drop.length + add.length > 300) fail(400, 'A template holds at most 300 lines');
    for (const l of drop) await db.run('DELETE FROM field_template_items WHERE id=? AND template_id=?', [l.id, row.id]);
    let sort = lines.reduce((a, l) => Math.max(a, Number(l.sort)), 0);
    for (const id of add) await db.run(`INSERT INTO field_template_items (template_id, ${OPT}, catalog_id, qty_override, sort, section) VALUES (?,?,?,?,?,?)`, [row.id, option, id, null, ++sort, '']);
    if (drop.length || add.length) {
      await db.run('UPDATE field_templates SET revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
      await activity(db, scope, 'field.template.items', row.id, `${row.name}: roof parts, ${add.length} added, ${drop.length} removed (${option})`);
    }
    return { id: Number(row.id), option, added: add.length, removed: drop.length, revision: Number(row.revision) + (drop.length || add.length ? 1 : 0) };
  });
}

// Live catalog items for the picker, with the cost shown to staff who may see money (the pages are gated on money.view).
export async function pickerItems(scope, office) {
  const filter = office === undefined ? '' : ' AND (location_id IS NULL OR location_id=?)';
  return q(`SELECT id, name, type, unit, cost_cents, sku, supplier, notes, category, measure_keys, measure_key FROM field_catalog WHERE workspace_id=? AND project_id=? AND active=1${filter} ORDER BY name, id LIMIT 2000`, [scope.workspaceId, scope.projectId, ...(office === undefined ? [] : [office])])
    .then(rows => rows.map(r => ({ ...r, id: Number(r.id), cost_cents: r.cost_cents == null ? null : Number(r.cost_cents) })));
}
