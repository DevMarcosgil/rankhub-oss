import { estimateDestination } from './field-measure-start.js';
// Insurance-class estimating (Cotality Estimate parity lane, 2026-11-01): the two Jobs > Sales pages field/estimates (the
// list and the start form) and field/estimate (one estimate: areas, lines, totals page, recap, summary, audit, XML export).
// Same request shape as src/tools/field-roofr.js: reads on GET, writes are POSTs with an `action` field, and ?format=json,
// the REST tool route and the MCP tools get the same view model. Complex fields (area, item, items, layout) arrive as JSON
// text or as objects; the store parses both. Money needs money.view to read and money.edit to change.
import { registerTool } from './registry.js';
import { money, centsOf } from '../field/store.js';
import { scrubFieldMoney } from '../field/money-scrub.js';
import * as team from '../field/team.js';
import * as fieldStore from '../field/store.js';
import * as est from '../field/estimating.js';
import * as packet from '../field/estimate-packet.js';
import * as gla from '../field/estimate-gla.js';
import { AREA_KINDS, ACTIONS, UNITS, QUANTITY_SOURCES, DEPRECIATION_TYPES, CONDITIONS, DEDUCTIBLE_MODES, MIN_CHARGE_MODES, OPENING_KINDS, CEILING_TYPES, STAIR_TYPES, STAIR_TYPE_LABELS, arrangeLines, searchCriteria, lineMatches, ACTION_LABELS, GRID_GROUPS, SORT_KEYS, ACTION_SHOWS, withoutMoneySorts, MONEY_SORT_KEYS, AUDIT_BUILTIN, normalizeAuditRules, auditReport, CLAIM_DEDUCTIBLE_MODES } from '../field/estimating-math.js';

import { XML_ASSUMPTIONS } from '../field/estimating-xml.js';
import { quantityStrip } from '../field/estimating-labels.js';
import * as measure from '../field/measure.js';
import { objectOrForm, areaFromForm, itemFromForm, layoutFromForm, bulkPatchFromForm } from '../field/estimating-form.js';
import { scopeOf, source, finish, backTo } from './field-roofr.js';
import * as trades from '../field/trades.js';
import * as catalog from '../field/catalog.js';
import * as shares from '../field/estimate-share.js';
import * as batches from '../field/catalog-batches.js';
import * as assemblies from '../field/assemblies.js';
import { seedInsuranceTrades, seedInsurancePricebook } from '../field/insurance-pricebook.js';
import { knownEstimateUnit, snapshotFromPriced, categoryTree, filterPriced, pickerQuery, pricedRows } from '../field/item-picker.js';
import { isPlanApply, ROOM_MARKERS, WALL_SURFACES } from '../field/estimate-mode.js';
import { fail } from '../crm/store.js';
import { config } from '../config.js';

const NO_PROJECT = { state: 'empty', message: 'Create a project first. Estimates belong to a job inside a project.' };
const usd = (c) => money(Number(c || 0));
const USD = { kind: 'usd', align: 'right' };
const MONEY_TABLES = /^(Totals|Recap by |Coverage summary|Deductibles used)/; // preformatted dollars in their rows
const MONEY_TABS = new Set(['recap', 'summary', 'totals']);
// A role with jobs.view but not money.view: the estimate's structure (areas, quantities, line descriptions, audit)
// stays; every amount, the totals page (layout), the insurance record, the recap/summary/totals views and the XML
// go. The HTML page shares this path with JSON, so the generic Field money net (JSON only) is not relied on.
export function redactMoney(vm) {
  scrubFieldMoney(vm, { moneyView: false });
  vm.tables = (vm.tables || []).filter((x) => !MONEY_TABLES.test(String(x?.title || ''))).map((x) => ({ ...x, totals: undefined }));
  if (Array.isArray(vm.tabs)) vm.tabs = vm.tabs.filter((x) => !MONEY_TABS.has(x.key));
  vm.actions = (vm.actions || []).filter((a) => !/\.(xml|pdf|xlsx)\b/.test(String(a?.href || '')));
  const ex = vm.extra || (vm.extra = {});
  for (const k of ['insurance', 'totals', 'recap', 'summary', 'recaps', 'adjustments', 'compare', 'xml', 'xml_url', 'xml_assumptions', 'pdf', 'pdf_url', 'xlsx', 'xlsx_url']) delete ex[k];
  if (ex.estimate) ex.estimate = { ...ex.estimate, layout: undefined, totals: undefined };
  if (Array.isArray(ex.estimates)) ex.estimates = ex.estimates.map((e) => ({ ...e, totals: undefined }));
  if (Array.isArray(ex.items)) ex.items = ex.items.map((l) => ({ id: l.id, area_id: l.area_id, area: l.area, kind: l.kind, description: l.description, action: l.action, unit: l.unit, quantity: l.quantity, quantity_source: l.quantity_source, quantity_formula: l.quantity_formula, note: l.note, sort_order: l.sort_order }));
  if (Array.isArray(ex.sort_keys)) ex.sort_keys = ex.sort_keys.filter((k) => !MONEY_SORT_KEYS.includes(k));
  ex.money_hidden = true;
  ex.money_note = 'Amounts are hidden for your role (money.view). Ask the workspace owner to change your role on Team.';
  return vm;
}
const VOCAB = { area_kinds: AREA_KINDS, actions: ACTIONS, units: UNITS, quantity_sources: QUANTITY_SOURCES, depreciation_types: DEPRECIATION_TYPES, conditions: CONDITIONS, deductible_modes: DEDUCTIBLE_MODES, min_charge_modes: MIN_CHARGE_MODES, opening_kinds: OPENING_KINDS, ceiling_types: CEILING_TYPES, stair_types: STAIR_TYPES.map((id) => ({ id, label: STAIR_TYPE_LABELS[id] })), kinds: est.KINDS, recap_views: est.RECAP_VIEWS, audit_builtin: AUDIT_BUILTIN };

// A write answer (the recomputed totals and any *_cents line amounts) for a role without money.view: the amounts go, the rest stays.
const MONEY_RESULT_KEY = /_cents$|^(?:cost|price|amount|unit_price_text)$/;
export function scrubWriteMoney(v) {
  if (Array.isArray(v)) return v.map(scrubWriteMoney);
  if (!v || typeof v !== 'object' || v instanceof Date) return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) { if (k === 'totals' || MONEY_RESULT_KEY.test(k)) continue; out[k] = scrubWriteMoney(x); }
  return out;
}

// Writes: POST with ?action=<button>. money.edit is the permission (an estimate carries prices).
async function perform(ctx, actions) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  const fn = actions[action];
  if (!fn) return { error: 'Unknown action', statusCode: 400 };
  try {
    if (!(await team.can(scopeOf(ctx), 'money.edit'))) return { action, error: 'Changing an estimate needs the "money.edit" permission. Ask the workspace owner to change your role on Team.', statusCode: 403 };
    // Use this writes a labor price from a trade rate: the rate is money, so money.view as well.
    if ((action === 'use-labor' || action === 'load-starter-pricebook') && !(await team.can(scopeOf(ctx), 'money.view'))) return { action, error: 'Labor from a trade rate needs the "money.view" permission. Ask the workspace owner to change your role on Team.', statusCode: 403 };
    return { action, result: await fn(req.query, scopeOf(ctx)) };
  } catch (e) { if (e.crm) return { action, error: e.message, statusCode: e.statusCode }; throw e; }
}
// The job's measures for the roof area picker (no amounts: id, source, status, area).
const measuresOf = async (s, jobId) => (await measure.listMeasures(s, { job_id: jobId }).catch(() => [])).map((m) => ({ id: m.id, source: m.source, status: m.status, area_sqft: m.area_sqft ?? null, created_at: m.created_at }));
// Each recap view gets a Percentage column: the row's share of the view's total, one decimal (W19).
const withShare = (recaps) => Object.fromEntries(Object.entries(recaps || {}).map(([by, rows]) => { const sum = rows.reduce((a, x) => a + Number(x.total_cents || 0), 0); return [by, rows.map((x) => ({ ...x, percentage: sum > 0 ? Math.round((Number(x.total_cents || 0) / sum) * 1000) / 10 : 0 }))]; }));
const TAB_KEYS = ['estimate', 'sketch', 'recap', 'summary', 'totals', 'audit'];
const listOf = (v) => (v == null || v === '' ? [] : Array.isArray(v) ? v : [v]);
function rulesFromBody(body, previous) {
  if (body.audit_rules) {
    let raw = body.audit_rules;
    if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { fail(400, 'Audit rules are not valid JSON'); } }
    return normalizeAuditRules(raw);
  }
  const prev = normalizeAuditRules(previous);
  if (String(body.ar_ack_form) === '1') {
    const acked = listOf(body.ar_ack).map((s) => {
      const [code, item, area, coverage] = String(s).split('|');
      return { code, item_id: item || null, area_id: area || null, coverage_key: coverage || '' };
    });
    return { ...prev, acked };
  }
  const on = new Set(listOf(body.ar_on).map(String));
  const off = AUDIT_BUILTIN.filter((c) => !on.has(c));
  const waste = body.ar_waste == null || String(body.ar_waste).trim() === '' ? null : body.ar_waste;
  const max = body.ar_max_materials == null || String(body.ar_max_materials).trim() === '' ? null : centsOf(body.ar_max_materials, 'Unit materials limit');
  return normalizeAuditRules({ off, expected_waste_pct: waste, max_unit_materials_cents: max, acked: prev.acked });
}
const DONE = {
  create: 'Estimate started.', rename: 'Estimate saved.', delete: 'Estimate deleted.', layout: 'Totals page saved.', payment: 'Payment recorded.', subcoverage: 'Subcoverage or discount saved.', 'totals-edit': 'Totals comments or overhead and profit saved.', 'share-grant': 'Share saved. Totals stay hidden unless you turn Show totals on.', 'share-revoke': 'Share removed.', 'share-copy': 'A draft copy was started on your job.', lock: 'Estimate locked. It is read-only until unlocked.', unlock: 'Estimate unlocked.',
  'roof-waste': 'Roof waste saved. Waste % changes only when you press Use this and a percent is typed.',
  'facet-drop': 'Roof face dropped on the line. A typed quantity was left as it is. Waste uses the percent already on the line.',
  'area-save': 'Area saved; quantities and totals recomputed.', 'area-delete': 'Area removed.', 'area-quantities-from': 'Roof numbers source changed; quantities and totals recomputed.', 'item-save': 'Lines saved; totals recomputed.', 'item-delete': 'Line removed.',
  'item-from-catalog': 'Line added from the catalog. The prices on the line are a copy.', 'quick-add': 'Line added.', 'assembly-drop': 'Assembly dropped. Quantities are the numbers you typed. Prices were left empty.', 'batch-drop': 'Batch dropped. Each item became a line.', 'catalog-favourite': 'Favourite updated.',
  'load-starter-pricebook': 'Starter restoration trades, price book, batches, and assemblies loaded.',
  'item-replace-with': 'Line replaced from the catalog. Quantity, area and coverage stayed.',
  'estimate-mode-apply': 'Item applied to the drawing. Quantity came from the surface you confirmed, or from the number you typed.',
  'estimate-mode-wall-height': 'Wall height saved. The quantity was not changed.',
  'estimate-mode-edit': 'Applied item updated.',
  'use-labor': 'Labor price set from the saved hours times the trade rate.',
  'sketch-save': 'Sketch saved; areas and totals recomputed.', 'sketch-delete': 'Sketch removed. Its areas stay.',
  'area-photos': 'Room photos saved. They print in the photo packet.',
  'gla-save': 'Square footage choices saved.',
  'annotations-save': 'Marks saved. Areas and totals are unchanged.',
  'scan-draft-save': 'Incomplete scan draft saved. Room quantities are unchanged.',
  'scan-draft-delete': 'Scan draft removed. Room quantities are unchanged.',
  'plan-add': 'Plan added.', 'plan-rename': 'Plan renamed.', 'plan-delete': 'Plan removed. Its areas stay.',
  'shape-save': 'Shape saved. It is on every job in this project.', 'shape-delete': 'Shape removed from the tray.',
  'roof-corner': 'Corner added.', 'roof-hole': 'Opening cut from the face.', 'roof-dormer': 'Gable dormer added.', 'roof-unequal': 'Unequal rafters added.',
  'roof-properties': 'Roof properties saved.', 'roof-transform': 'Roof moved.', 'roof-from-measure': 'Roof plan drawn from the measure.',
  'stair-save': 'Stairway saved. Stair floor area and Stair edge length are only what you typed.',
  'lines-bulk': 'Selected lines saved.', 'lines-replace': 'Matching lines saved.', 'lines-import': 'Lines copied.', 'lines-import-csv': 'Carrier scope lines imported; totals recomputed.',
  'revision-create': 'Revision started. It is a new draft under the locked estimate.',
  'audit-save': 'Audit rules saved. Totals were recomputed.',
  'audit-preview': 'Nothing was changed. Review the corrections, then apply them.',
  'audit-correct': 'Waste was set to the percent typed on this estimate.',
  'exterior-from-plans': 'Exterior plan drawn from the floor plan.',
};

registerTool('field/estimates', async (ctx) => {
  if (!ctx.project) return NO_PROJECT;
  const s = scopeOf(ctx);
  if (!(await team.can(s, 'jobs.view'))) return team.denied('jobs.view', 'Estimates');
  const done = await perform(ctx, {
    create: (b, sc) => est.createEstimate(sc, { job_id: b.job_id, name: b.name, kind: b.kind, layout: b.layout }),
  });
  const qy = ctx.req.query;
  const jobId = Number(qy.job || 0) || null;
  const [list, jobs] = await Promise.all([
    est.listEstimates(s, { job_id: jobId, status: qy.status || '' }),
    fieldStore.listJobs(s, {}),
  ]);
  const pid = ctx.project.id;
  // Fix Batch 2 (6D): the claim tiles/columns (RCV, ACV, Net claim) are noise on
  // a list with no claim money in it — they showed "$0.00" tiles to a contractor
  // with plain repair estimates. They appear only when some listed estimate
  // actually carries a claim total.
  const anyClaim = list.some((e) => Number(e.totals?.rcv_cents || 0) !== 0 || Number(e.totals?.net_claim_cents || 0) !== 0);
  const vm = {
    view: 'field-estimates',
    state: list.length ? 'ok' : 'empty',
    message: list.length ? undefined : 'No estimates yet. Start one from a job: name, kind (structure, emergency, contents), then add areas and lines.',
    kpis: [
      { label: 'Estimates', value: list.length },
      { label: 'Locked', value: list.filter((e) => e.status === 'locked').length },
      ...(anyClaim ? [
        { label: 'RCV (all)', value: usd(list.reduce((a, e) => a + Number(e.totals?.rcv_cents || 0), 0)) },
        { label: 'ACV (all)', value: usd(list.reduce((a, e) => a + Number(e.totals?.acv_cents || 0), 0)) },
      ] : []),
    ],
    source: source('RankHub estimates (own records)'),
    tables: [{ title: 'Estimates', columns: [
      { key: 'id', label: '#', kind: 'int' }, { key: 'name', label: 'Estimate' }, { key: 'job_code', label: 'Job' }, { key: 'customer_name', label: 'Customer' }, { key: 'kind', label: 'Kind' }, { key: 'status', label: 'Status', kind: 'chip' },
      ...(anyClaim ? [{ key: 'rcv', label: 'RCV', ...USD }, { key: 'acv', label: 'ACV', ...USD }, { key: 'net', label: 'Net claim', ...USD }] : []), { key: 'revision', label: 'Rev', kind: 'int', hidden: true }, { key: 'updated_at', label: 'Updated', kind: 'datetime' }, { key: 'actions', label: '', kind: 'actions' },
    ], rows: list.map((e) => ({
      id: e.id, name: e.name, job_code: e.job_code, customer_name: e.customer_name || '', kind: e.kind, status: e.status, revision: e.revision, updated_at: e.updated_at,
      rcv: usd(e.totals?.rcv_cents), acv: usd(e.totals?.acv_cents), net: usd(e.totals?.net_claim_cents),
      actions: [{ label: 'Open', href: `/field/estimate?project=${pid}&id=${e.id}` }],
    })) }],
    actions: jobId ? [
      { label: 'Start estimate', href: `/field/estimates?project=${pid}&job=${jobId}&action=create&name=Estimate&job_id=${jobId}`, method: 'post' },
      { label: 'Claim totals', href: `/field/claim-totals?project=${pid}&job=${jobId}` },
    ] : [],
    extra: {
      estimates: list.map((e) => ({ id: e.id, job_id: e.job_id, job_code: e.job_code, customer_name: e.customer_name || '', name: e.name, kind: e.kind, status: e.status, revision: e.revision, totals: e.totals, updated_at: e.updated_at })),
      jobs: jobs.map((j) => ({ id: Number(j.id), job_code: j.job_code, customer_name: j.customer_name || '', status: j.status })),
      job: jobId, vocabulary: VOCAB, can_edit: await team.can(s, 'money.edit'),
      buttons: { create: ['job_id', 'name', 'kind', 'layout (JSON, optional)'] },
    },
  };
  if (!(await team.can(s, 'money.view'))) redactMoney(vm);
  const back = done.action === 'create' && done.result ? backTo(ctx, '/field/estimate', { id: String(done.result.id), ...estimateDestination(qy.measure_target, qy.from_measure) }) : backTo(ctx, '/field/estimates', jobId ? { job: String(jobId) } : {});
  return finish(vm, done, done.action ? back : null, DONE);
}, { cost: 'local' });

registerTool('field/estimate', async (ctx) => {
  if (!ctx.project) return NO_PROJECT;
  const s = scopeOf(ctx);
  if (!(await team.can(s, 'jobs.view'))) return team.denied('jobs.view', 'Estimate');
  // A caller without money.view never sorts by an amount: the sort keys are dropped before the grid is arranged (HTML, JSON, MCP).
  const qy = (await team.can(s, 'money.view')) ? ctx.req.query : withoutMoneySorts(ctx.req.query);
  const id = Number(qy.id || qy.estimate || 0);
  const done = await perform(ctx, {
    rename: (b, sc) => est.updateEstimate(sc, { id: b.id, revision: b.revision, name: b.name, kind: b.kind }),
    delete: (b, sc) => est.deleteEstimate(sc, { id: b.id, revision: b.revision }),
    layout: (b, sc) => est.saveLayout(sc, { id: b.id, revision: b.revision, layout: objectOrForm(b, 'layout', 'l_form', layoutFromForm) }),
    'share-grant': (b, sc) => shares.grantShare(sc, b),
    'share-revoke': (b, sc) => shares.revokeShare(sc, b),
    'share-copy': (b, sc) => shares.copyShared(sc, b),
    'totals-edit': (b, sc) => est.saveTotalsEdit(sc, {
      id: b.id, revision: b.revision, part: b.totals_part,
      comments: b.l_comments !== undefined ? b.l_comments : b.comments,
      print_comments: b.l_print_comments !== undefined ? b.l_print_comments : b.print_comments,
      overhead_pct: b.l_overhead !== undefined ? b.l_overhead : b.overhead_pct,
      profit_pct: b.l_profit !== undefined ? b.l_profit : b.profit_pct,
    }),
    subcoverage: (b, sc) => est.saveSubcoverage(sc, { id: b.id, revision: b.revision, coverage_key: b.coverage_key, parent_key: b.parent_key, discount_side: b.discount_side, discount_index: b.discount_index, persist: b.persist }),
    payment: (b, sc) => est.saveEstimatePayment(sc, { id: b.id, revision: b.revision, amount: b.pay_amount, paid_on: b.pay_date, method: b.pay_method, note: b.pay_note }),
    lock: (b, sc) => est.setLocked(sc, { id: b.id, revision: b.revision }, true),
    unlock: (b, sc) => est.setLocked(sc, { id: b.id, revision: b.revision }, false),
    'area-save': (b, sc) => est.saveArea(sc, { id: b.id, revision: b.revision, area: objectOrForm(b, 'area', 'a_form', areaFromForm) }),
    'area-delete': (b, sc) => est.deleteArea(sc, { id: b.id, revision: b.revision, area_id: b.area_id }),
    'area-quantities-from': (b, sc) => est.setAreaQuantitiesFrom(sc, { id: b.id, revision: b.revision, area_id: b.area_id, quantities_from: b.quantities_from }),
    'item-save': (b, sc) => est.saveItems(sc, { id: b.id, revision: b.revision, item: objectOrForm(b, 'item', 'i_form', itemFromForm), items: b.items }),
    'item-from-catalog': (b, sc) => est.itemFromCatalog(sc, { id: b.id, revision: b.revision, catalog_id: b.catalog_id, price_id: b.price_id, area_id: b.area_id }),
    'quick-add': (b, sc) => est.quickAddLine(sc, b),
    'batch-drop': (b, sc) => est.dropBatch(sc, { id: b.id, revision: b.revision, batch_id: b.batch_id, area_id: b.area_id }),
    'assembly-drop': (b, sc) => est.dropAssembly(sc, { ...b, id: b.id, revision: b.revision, assembly_id: b.assembly_id, area_id: b.area_id }),
    'load-starter-pricebook': (b, sc) => seedInsurancePricebook(sc, { overwrite_prices: b.overwrite_prices }),
    'item-replace-with': (b, sc) => est.replaceItemWith(sc, { id: b.id, revision: b.revision, item_id: b.item_id, catalog_id: b.catalog_id, price_id: b.price_id }),
    'estimate-mode-apply': async (b, sc) => {
      if (isPlanApply(b) && !(await team.can(sc, 'money.view'))) fail(403, 'Applying a catalog item from a drawing needs money.view.');
      const { id, revision, catalog_id, price_id, area_id, area_ids, surface, block_index, quantity, note, auto_note,
        apply_plan_id, apply_plan_kind, apply_plan_revision, apply_shape_id, apply_quantity_mode } = b;
      return est.applyEstimateMode(sc, { id, revision, catalog_id, price_id, area_id, area_ids, surface, block_index, quantity, note, auto_note,
        apply_plan_id, apply_plan_kind, apply_plan_revision, apply_shape_id, apply_quantity_mode });
    },
    'estimate-mode-wall-height': (b, sc) => est.setItemWallHeight(sc, { id: b.id, revision: b.revision, item_id: b.item_id, wall_height_ft: b.wall_height_ft, note: b.note }),
    'estimate-mode-edit': (b, sc) => est.editEstimateMode(sc, b),
    'catalog-favourite': (b, sc) => catalog.setCatalogFavourite(sc, { catalog_id: b.catalog_id, favourite: b.favourite }),
    'item-delete': (b, sc) => est.deleteItem(sc, { id: b.id, revision: b.revision, item_id: b.item_id, from_page: b.from_page, page_confirm: b.page_confirm }),
    'use-labor': (b, sc) => est.applyLaborFromHours(sc, { id: b.id, revision: b.revision, item_id: b.item_id }),
    'lines-bulk': (b, sc) => est.bulkLines(sc, { id: b.id, revision: b.revision, line_id: b.line_id, patch: b.patch || bulkPatchFromForm(b), from_page: b.from_page, apply: b.apply }),
    'lines-replace': (b, sc) => est.replaceLines(sc, { id: b.id, revision: b.revision, criteria: b.criteria || searchCriteria(b), patch: b.patch || bulkPatchFromForm(b), from_page: b.from_page, apply: b.apply }),
    'lines-import': (b, sc) => est.importLines(sc, { id: b.id, revision: b.revision, from_id: b.from_id, area_id: b.area_id, item_ids: b.item_ids }),
    'lines-import-csv': (b, sc) => est.importScopeCsv(sc, { id: b.id, revision: b.revision, csv_text: b.csv_text ?? b.csv, area_id: b.area_id, create_areas: b.create_areas, apply: b.apply }),
    'roof-waste': (b, sc) => est.saveRoofWaste(sc, { id: b.id, revision: b.revision, item_id: b.item_id, roof_waste: b.roof_waste, apply: b.apply }),
    'facet-drop': (b, sc) => est.dropFacet(sc, { id: b.id, revision: b.revision, item_id: b.item_id, area_id: b.area_id }),
    'sketch-save': (b, sc) => est.saveSketch(sc, { id: b.id, revision: b.revision, kind: b.kind, plan_id: b.plan_id, data: b.data }),
    'area-photos': (b, sc) => packet.setAreaPhotos(sc, { id: b.id, area_id: b.area_id, photo_ids: b.photo_ids }),
    'gla-save': (b, sc) => gla.saveGla(sc, b),
    'sketch-delete': (b, sc) => est.deleteSketch(sc, { id: b.id, revision: b.revision, kind: b.kind, plan_id: b.plan_id }),
    'annotations-save': (b, sc) => est.saveAnnotations(sc, { id: b.id, revision: b.revision, kind: b.kind, plan_id: b.plan_id, annotations: b.annotations }),
    'scan-draft-save': (b, sc) => est.saveScanDraft(sc, { id: b.id, revision: b.revision, kind: b.kind, plan_id: b.plan_id, draft: b.draft }),
    'scan-draft-delete': (b, sc) => est.deleteScanDraft(sc, { id: b.id, revision: b.revision, kind: b.kind, plan_id: b.plan_id, draft_id: b.draft_id }),
    'plan-add': (b, sc) => est.addPlan(sc, { id: b.id, revision: b.revision, kind: b.kind, name: b.name }),
    'plan-rename': (b, sc) => est.renamePlan(sc, { id: b.id, plan_id: b.plan_id, name: b.name }),
    'plan-delete': (b, sc) => est.deleteSketch(sc, { id: b.id, revision: b.revision, kind: b.kind, plan_id: b.plan_id }),
    'shape-save': (b, sc) => est.saveShape(sc, { name: b.name, kind: b.kind, data: b.data }),
    'shape-delete': (b, sc) => est.deleteShape(sc, { shape_id: b.shape_id }),
    'roof-corner': (b, sc) => est.roofCorner(sc, b),
    'roof-hole': (b, sc) => est.roofHole(sc, b),
    'roof-dormer': (b, sc) => est.roofDormer(sc, b),
    'roof-unequal': (b, sc) => est.roofUnequal(sc, b),
    'roof-properties': (b, sc) => est.roofProperties(sc, b),
    'roof-transform': (b, sc) => est.roofTransform(sc, b),
    'roof-from-measure': (b, sc) => est.roofFromMeasure(sc, b),
    'stair-save': (b, sc) => est.saveStair(sc, { id: b.id, revision: b.revision, plan_id: b.plan_id, stair_type: b.stair_type, shape_id: b.shape_id, name: b.name, risers: b.risers, rise_ft: b.rise_ft, run_ft: b.run_ft, overhang_ft: b.overhang_ft, ceiling_type: b.ceiling_type, base_in: b.base_in, floor_surface_sf: b.floor_surface_sf, floor_perimeter_ft: b.floor_perimeter_ft }),
    'revision-create': (b, sc) => est.createRevision(sc, { id: b.id, revision: b.revision }),
    'audit-save': async (b, sc) => {
      const current = b.audit_rules ? null : await est.readEstimate(sc, b.id);
      return est.saveAuditRules(sc, { id: b.id, revision: b.revision, audit_rules: rulesFromBody(b, current?.estimate?.audit_rules) });
    },
    'audit-preview': (b, sc) => est.previewAuditCorrect(sc, { id: b.id }),
    'audit-correct': (b, sc) => est.applyAuditCorrect(sc, { id: b.id, revision: b.revision, apply: b.apply }),
    'exterior-from-plans': (b, sc) => est.buildExteriorPlan(sc, { id: b.id, revision: b.revision, floor_plan_id: b.floor_plan_id, roof_plan_id: b.roof_plan_id, plan_id: b.plan_id, roof_wall_height_ft: b.roof_wall_height_ft, replace: b.replace, data: b.data }),
  });
  if (done.action === 'delete' && done.result) return finish({ state: 'ok', message: 'Estimate deleted.', tables: [], extra: {} }, done, backTo(ctx, '/field/estimates'), DONE);
  // One saved shape's drawing, read when the person places it on the sketch (scoped by workspace, project and id).
  if (qy.shape) {
    try { return finish({ state: 'ok', tables: [], extra: { shape: await est.getShape(s, { shape_id: qy.shape }) } }, {}, null, {}); }
    catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  }
  if (['1', 'true'].includes(String(qy.shared || '')) && id) {
    try {
      const shared = await shares.readShared(s, id);
      if (!(await team.can(s, 'money.view')) && shared.estimate) {
        const estimate = { ...shared.estimate };
        delete estimate.totals;
        shared.estimate = estimate;
      }
      const vm = {
        view: 'field-estimate', state: 'ok',
        source: source('RankHub estimate shared with this company'),
        tables: [{ title: 'Shared lines', columns: [{ key: 'description', label: 'Description' }, { key: 'quantity', label: 'Qty' }, { key: 'unit', label: 'Unit' }], rows: shared.items }],
        extra: { shared_view: shared, can_edit: false, jobs: (await fieldStore.listJobs(s, {})).map((j) => ({ id: Number(j.id), job_code: j.job_code })) },
      };
      return finish(vm, done, done.action === 'share-copy' && done.result ? backTo(ctx, '/field/estimate', { id: String(done.result.id) }) : null, DONE);
    } catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  }
  if (!id) {
    // A saved shape belongs to the project, not to one estimate, so the write has no id. Still answer with its result.
    if (done.action || done.statusCode) {
      if (done.result && !(await team.can(s, 'money.view'))) done.result = scrubWriteMoney(done.result);
      return finish({ state: done.statusCode ? 'error' : 'ok', tables: [], extra: {} }, done, null, DONE);
    }
    if (['1', 'true'].includes(String(qy.saved_shapes || ''))) {
      const shapes = await est.listShapes(s, { kind: ['floor', 'roof'].includes(qy.kind) ? qy.kind : undefined });
      const vm = {
        state: shapes.length ? 'ok' : 'empty',
        message: shapes.length ? undefined : 'No saved shapes yet. Save one from a plan on the Sketch tab.',
        tables: [{ title: 'Saved shapes', columns: [{ key: 'name', label: 'Name' }, { key: 'kind', label: 'Kind' }], rows: shapes.map((sh) => ({ name: sh.name, kind: sh.kind })) }],
        extra: { saved_shapes: shapes, can_edit: await team.can(s, 'money.edit') },
      };
      return finish(vm, {}, null, {});
    }
    const list = await est.listEstimates(s, {});
    return { state: 'empty', message: 'Open an estimate with ?id=<id> (the list is on /field/estimates).', tables: [{ title: 'Estimates', columns: [{ key: 'id', label: '#' }, { key: 'name', label: 'Estimate' }, { key: 'job_code', label: 'Job' }], rows: list.map((e) => ({ id: e.id, name: e.name, job_code: e.job_code })) }], extra: { estimates: list.map((e) => ({ id: e.id, name: e.name, job_code: e.job_code, status: e.status })), vocabulary: VOCAB } };
  }
  let r;
  try { r = await est.readEstimate(s, id, { recapBy: qy.recap || 'area' }); r.items = await catalog.notesForLines(s, r.items); }
  catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  const pid = ctx.project.id;
  const t = r.totals;
  const tabs = [{ key: 'estimate', label: 'Estimate', count: r.items.length }, { key: 'sketch', label: 'Sketch' }, { key: 'recap', label: 'Recap' }, { key: 'summary', label: 'Summary' }, { key: 'totals', label: 'Totals' }, { key: 'audit', label: 'Audit', count: r.audit.length }];
  const areasById = new Map(r.areas.map((a) => [a.id, a]));
  const vm = {
    view: 'field-estimate',
    state: 'ok',
    verdict: r.audit.some((v) => v.level === 'error') ? { label: `${r.audit.filter((v) => v.level === 'error').length} audit errors`, tone: 'bad' } : r.audit.length ? { label: `${r.audit.length} audit warnings`, tone: 'warn' } : { label: 'Audit clean', tone: 'good' },
    kpis: [
      { label: 'RCV', value: usd(t.rcv_cents), sub: `${r.items.filter((i) => i.kind === 'item').length} lines` },
      { label: 'Depreciation', value: usd(t.depreciation_cents), sub: `${usd(t.recoverable_depreciation_cents)} recoverable` },
      { label: 'ACV', value: usd(t.acv_cents) },
      { label: 'Net claim', value: usd(t.net_claim_cents), sub: Number(t.recoverable_depreciation_cents) > 0 ? `deductible ${usd(t.deductible_cents)} · if recovered ${usd(t.net_claim_if_recovered_cents ?? (t.net_claim_cents + t.recoverable_depreciation_cents))}` : `deductible ${usd(t.deductible_cents)}` },
    ],
    source: source('RankHub estimate (own records, recomputed on read)'),
    tabs,
    tables: [
      { title: 'Lines', columns: [
        { key: 'id', label: '#', kind: 'int' }, { key: 'area', label: 'Area' }, { key: 'description', label: 'Description' }, { key: 'action', label: 'Action' }, { key: 'quantity', label: 'Qty', align: 'right' }, { key: 'unit', label: 'Unit' },
        { key: 'unit_price', label: 'Unit price', ...USD }, { key: 'total', label: 'Total', ...USD }, { key: 'rcv', label: 'RCV', ...USD }, { key: 'op', label: 'O&P', ...USD, hidden: true }, { key: 'tax', label: 'Taxes', ...USD, hidden: true },
        { key: 'dep', label: 'Depreciation', ...USD }, { key: 'acv', label: 'ACV', ...USD }, { key: 'coverage_key', label: 'Coverage', hidden: true }, { key: 'note', label: 'Note', hidden: true },
      ], rows: r.items.map((l) => ({ id: l.id, area: l.area, description: l.kind === 'item' ? l.description : `[${l.kind}] ${l.description || l.note}`, action: l.kind === 'item' ? l.action : '', quantity: l.quantity, unit: l.unit, unit_price: usd(l.unit_price_cents), total: usd(l.total_cents), rcv: usd(l.rcv_cents), op: usd(l.op_cents), tax: usd(l.tax_cents), dep: usd(l.depreciation_cents), acv: usd(l.acv_cents), coverage_key: l.coverage_key, note: l.note })),
        totals: [{ label: 'Subtotal', value: usd(t.subtotal_cents) }, { label: 'RCV', value: usd(t.rcv_cents) }] },
      { title: 'Areas', columns: [{ key: 'id', label: '#', kind: 'int' }, { key: 'name', label: 'Area' }, { key: 'kind', label: 'Kind' }, { key: 'size', label: 'Size' }, { key: 'walls', label: 'Walls SF', align: 'right' }, { key: 'floor', label: 'Floor SF', align: 'right' }, { key: 'roof', label: 'Roof SF', align: 'right' }, { key: 'item_count', label: 'Lines', kind: 'int' }],
        rows: r.areas.map((a) => ({ id: a.id, name: a.name, kind: a.kind, size: a.kind === 'room' ? `${a.quantities.length_ft}' x ${a.quantities.width_ft}' x ${a.quantities.height_ft}'` : a.kind === 'roof' ? `${a.quantities.Squares} SQ` : '', walls: a.quantities.WallsSubs ?? '', floor: a.quantities.Floor ?? '', roof: a.quantities.RoofFloor ?? '', item_count: a.item_count })) },
      { title: `Recap by ${r.recap.by}`, columns: [{ key: 'key', label: r.recap.by }, { key: 'items', label: 'Lines', kind: 'int' }, { key: 'total', label: 'Total', align: 'right' }, { key: 'rcv', label: 'RCV', align: 'right' }, { key: 'dep', label: 'Depreciation', align: 'right' }, { key: 'acv', label: 'ACV', align: 'right' }, { key: 'hours', label: 'Hours', align: 'right' }],
        rows: r.recap.rows.map((x) => ({ key: x.key, items: x.items, total: usd(x.total_cents), rcv: usd(x.rcv_cents), dep: usd(x.depreciation_cents), acv: usd(x.acv_cents), hours: x.hours })) },
      { title: 'Totals', columns: [{ key: 'label', label: '' }, { key: 'value', label: '', align: 'right' }], rows: [
        ['Materials', t.materials_cents], ['Labor', t.labor_cents], ['Equipment', t.equipment_cents], ['Market conditions', t.market_cents], ['Subtotal (with minimum charge adjustments)', t.subtotal_cents],
        [`Overhead ${r.estimate.layout.overhead_pct} %`, t.overhead_cents], [`Profit ${r.estimate.layout.profit_pct} %`, t.profit_cents], ['Overhead and profit on taxes', t.op_on_taxes_cents], ...t.taxes.map((x) => [`${x.name} ${x.rate_pct} %`, x.amount_cents]),
        ['Discounts before tax', -t.discount_before_tax_cents], ['Discounts after tax', -t.discount_after_tax_cents], ['Replacement cost value (RCV)', t.rcv_cents], ['Depreciation', -t.depreciation_cents], ['of which recoverable', t.recoverable_depreciation_cents],
        ...(Number(t.non_recoverable_depreciation_cents) > 0 ? [['of which non-recoverable', t.non_recoverable_depreciation_cents]] : []),
        ['Actual cash value (ACV)', t.acv_cents], ['Deductible', -t.deductible_cents], ['Net claim', t.net_claim_cents],
        ...(Number(t.recoverable_depreciation_cents) > 0 ? [['Net claim if depreciation is recovered', t.net_claim_if_recovered_cents ?? (t.net_claim_cents + t.recoverable_depreciation_cents)]] : []),
      ].map(([label, v]) => ({ label, value: usd(v) })) },
      { title: 'Audit', columns: [{ key: 'level', label: 'Level', kind: 'chip' }, { key: 'code', label: 'Check' }, { key: 'message', label: 'Finding' }], rows: r.audit },
    ],
    actions: [
      { label: 'Download XML', href: `/field/estimate/${r.estimate.id}.xml?project=${pid}` },
      { label: 'Download PDF', href: `/field/estimate/${r.estimate.id}.pdf?project=${pid}` },
      { label: 'Download spreadsheet', href: `/field/estimate/${r.estimate.id}.xlsx?project=${pid}` },
      { label: 'Download photo packet', href: `/field/estimate/${r.estimate.id}/packet.pdf?project=${pid}` },
      { label: 'Claim totals', href: `/field/claim-totals?project=${pid}&job=${r.estimate.job_id}` },
      { label: 'Back to estimates', href: `/field/estimates?project=${pid}&job=${r.estimate.job_id}` },
    ],
    extra: {
      ...r, recaps: withShare(r.recaps), areas: r.areas.map((a) => ({ ...a, strip: quantityStrip(a) })), measures: await measuresOf(s, r.estimate.job_id), can_edit: await team.can(s, 'money.edit'), xml_url: `/field/estimate/${r.estimate.id}.xml?project=${pid}`, pdf_url: `/field/estimate/${r.estimate.id}.pdf?project=${pid}`, xlsx_url: `/field/estimate/${r.estimate.id}.xlsx?project=${pid}`, xml_assumptions: XML_ASSUMPTIONS, vocabulary: VOCAB,
      scan_context: { accountId: s.userId, workspaceId: s.workspaceId, projectId: s.projectId, estimateId: r.estimate.id },
      sketch_walls: !!config.field?.sketchWalls, // draw-a-wall tool on the floor sketch (FIELD_SKETCH_WALLS)
      sketch_pro: !!config.field?.sketchPro, // Sketch Pro interactive floor-plan editor (SKETCH_PRO, default off)
      gla: (await gla.readGla(s, id)).report, gla_url: `/field/estimate/${r.estimate.id}/gla.pdf?project=${pid}`,
      area_photos: await packet.areaPhotoMap(s, id), packet_photos: qy.photos_area ? await packet.jobPhotos(s, id) : [], packet_url: `/field/estimate/${r.estimate.id}/packet.pdf?project=${pid}`,
      revisions: await est.revisionBundle(s, id, ['separate', 'merged'].includes(qy.rev) ? qy.rev : 'separate'),
      audit_report: auditReport(r.audit, r.estimate.audit_rules, { view: qy.audit_view === 'summary' ? 'summary' : 'detailed', q: qy.q || '', group: qy.audit_group || '' }),
      corrections: done.action === 'audit-preview' ? (done.result?.corrections || []) : null,
      buttons: {
        rename: ['id', 'revision', 'name', 'kind'], delete: ['id'], lock: ['id', 'revision'], unlock: ['id', 'revision'], layout: ['id', 'revision', 'layout (JSON)'], 'totals-edit': ['id', 'revision', 'totals_part (comments|op)', 'l_comments', 'l_print_comments', 'l_overhead', 'l_profit'],
        'share-grant': ['id', 'grantee (workspaceId:projectId)', 'access (read|revise)', 'show_totals (1 shows totals; omit to leave them hidden)'],
        'share-revoke': ['id', 'share_id'],
        'share-copy': ['id', 'job_id', 'shared=1'],
        'area-save': ['id', 'revision', 'area (JSON: id?, kind, name, parent_id?, measure_id? for a roof, geometry, sort_order)'], 'area-delete': ['id', 'revision', 'area_id'], 'area-quantities-from': ['id', 'revision', 'area_id', 'quantities_from (measure|sketch)'],
        'item-save': ['id', 'revision', 'item (JSON) or items (JSON list); each: id?, area_id?, kind item|title|text|note|photo, description, action, unit, quantity_source, quantity, waste_pct, unit_*_cents, orig_unit_*_cents, price_lock, components, apply_op, apply_tax[4], credit, provisional, coverage_key, depreciation, min_charge_group, min_charge_cents, note, doc_id (photo), paid_when_incurred, pwi_item_id, pwi_relation overlaps|replaces, trade_rate_cents, incidental_pct, incidental_hours_per_unit, productive_hours_per_unit, debris_qty, debris_unit'],
        'item-from-catalog': ['id', 'revision', 'catalog_id', 'price_id (omit for the item\'s own price)'],
        'item-replace-with': ['id', 'revision', 'item_id', 'catalog_id', 'price_id (omit for the item\'s own price). Quantity, area and coverage stay. A locked price part stays.'],
        'estimate-mode-apply': ['id', 'revision', 'catalog_id', 'price_id?', 'area_id', 'area_ids? (more rooms)', 'surface (an existing quantity name, or block)', 'block_index?', 'quantity (blank stays empty; omit to use the surface quantity)', 'note?', 'auto_note?'],
        'estimate-mode-wall-height': ['id', 'revision', 'item_id', 'wall_height_ft (blank clears)', 'note? (blank keeps the note). Quantity is not recalculated.'],
        'estimate-mode-edit': ['id', 'revision', 'op (note|op|subtractions|properties|depreciation|photo|walls|title|text)', 'item_id (not for title or text)', 'note, apply_op, include_subtractions, description, dep_type, dep_pct, doc_id, surface, text'],
        'catalog-favourite': ['catalog_id', 'favourite (1 to mark, blank to clear)'],
        'item-delete': ['id', 'revision', 'item_id'],
        'roof-waste': ['id', 'revision', 'item_id', 'roof_waste (JSON: use, valley_type, eave_starter, rake_starter, rows, waste_pct)', 'apply (1 copies a typed waste percent into Waste %)'],
        'facet-drop': ['id', 'revision', 'item_id', 'area_id (one roof face). The line unit must match that measure. A typed quantity stays. Waste percent is not calculated.'],
        'use-labor': ['id', 'revision', 'item_id'],
        'lines-bulk': ['id', 'revision', 'line_id (one or a list)', 'patch {coverage_key, apply_op, provisional, apply_tax[4], depreciation, unit_*_cents}. A locked part is skipped.'],
        'lines-replace': ['id', 'revision', 'criteria {description, category, trade, action, grade, note, coverage_key, provisional, apply_op, tax 1-4}', 'patch {unit_*_cents, depreciation}'],
        'lines-import': ['id', 'revision', 'from_id (another estimate on the same job)', 'area_id (optional: where the copies go)', 'item_ids (optional)'],
        'gla-save': ['id', 'rooms (JSON {area_id: true|false living}) or living_<area_id> ticks', 'plans (JSON {plan_id: true|false below grade}) or below_<plan_id> ticks', 'exterior_wall_in (optional measured thickness, 0.5–24 in; blank or 0 clears)'],
        'area-photos': ['id', 'area_id', 'photo_ids (photo ids of this job, in packet order; empty clears the room)'],
        'sketch-save': ['id', 'revision', 'kind (floor|roof|exterior)', 'plan_id (when this estimate has more than one plan of that kind)', 'data (JSON: markups [{id, type area, vertices_pt [[x,y] in feet], appearance {closed, seg_tags, attrs}}], units, grid_ft, annotations)'], 'sketch-delete': ['id', 'revision', 'kind (floor|roof|exterior)', 'plan_id (when more than one)'],
        'annotations-save': ['id', 'revision', 'kind (floor|roof)', 'plan_id (when this estimate has more than one plan of that kind)', 'annotations (JSON list: text, callout, line, arrow, rect, ellipse, pen, highlighter, photo)'],
        'scan-draft-save': ['id', 'revision', 'plan_id (when more than one floor plan)', 'draft (JSON: id, name, scan; architecture only, not a measured room)'],
        'scan-draft-delete': ['id', 'revision', 'plan_id', 'draft_id'],
        'plan-add': ['id', 'revision', 'kind (floor|roof)', 'name (optional)'], 'plan-rename': ['id', 'plan_id', 'name'], 'plan-delete': ['id', 'revision', 'kind', 'plan_id'],
        'shape-save': ['name', 'kind (floor|roof)', 'data (JSON: the drawing, same markups as a plan)'], 'shape-delete': ['shape_id'],
        'roof-corner': ['id', 'revision', 'plan_id (when this estimate has more than one roof plan)', 'face_id', 'seg', 'x and y in feet, or at=middle', 'data (optional, the current drawing)'],
        'roof-hole': ['id', 'revision', 'plan_id (when more than one roof plan)', 'face_id', 'hole_kind (skylight|opening|triangle)', 'x', 'y', 'width_ft', 'depth_ft'],
        'roof-dormer': ['id', 'revision', 'plan_id (when more than one roof plan)', 'face_id', 'x', 'y', 'width_ft', 'depth_ft', 'pitch'],
        'roof-unequal': ['id', 'revision', 'plan_id (when more than one roof plan)', 'length_ft', 'run_a_ft', 'run_b_ft', 'pitch', 'x', 'y'],
        'roof-properties': ['id', 'revision', 'plan_id (when more than one roof plan)', 'name', 'pitch', 'soffit_width_ft', 'fascia_height_ft'],
        'roof-transform': ['id', 'revision', 'plan_id (when more than one roof plan)', 'face_id', 'how (mirror|flip|rotate)', 'degrees'],
        'exterior-from-plans': ['id', 'revision', 'floor_plan_id (when more than one floor plan)', 'roof_plan_id (when more than one roof plan)', 'plan_id (the exterior plan)', 'roof_wall_height_ft (optional)', 'replace (true on the second press, when the plan already has walls)', 'data (optional, the current exterior drawing)'],
        'roof-from-measure': ['id', 'revision', 'plan_id (when more than one roof plan)', 'measure_id', 'replace (true on the second press, when the plan already has faces)'],
        'stair-save': ['id', 'revision', 'plan_id (the floor plan; the first one when omitted)', 'stair_type (stairway|landing_return|landing_second)', 'shape_id (omit to add)', 'risers', 'rise_ft', 'run_ft', 'overhang_ft', 'ceiling_type', 'base_in', 'floor_surface_sf', 'floor_perimeter_ft (blank clears a field; quantities are never calculated)'],
      },
      other_sketch: qy.tab === 'sketch' ? await est.otherPlanShapes(s, { id, kind: qy.kind === 'roof' || qy.kind === 'exterior' ? 'floor' : 'roof' }) : null,
      grid: arrangeLines(searchCriteria(qy).active ? r.items.filter((l) => lineMatches(l, searchCriteria(qy))) : r.items, r.areas.map((a) => ({ ...a, strip: quantityStrip(a) })), { ...qy, keepEmpty: !searchCriteria(qy).active }),
      find: searchCriteria(qy),
      siblings: (await est.listEstimates(s, { job_id: r.estimate.job_id })).filter((e) => e.id !== r.estimate.id).map((e) => ({ id: e.id, name: e.name, status: e.status })),
      job_photos: await est.jobPhotos(s, r.estimate.job_id),
      shares: await shares.listShares(s, r.estimate.id),
      share_companies: await shares.otherCompanies(s),
      batches: await batches.listBatches(s),
      assemblies: await assemblies.listAssemblies(s),
      payments: await est.listPayments(s, r.estimate.id),
      payment_balance_cents: est.paymentBalance(r.totals?.net_claim_cents, await est.listPayments(s, r.estimate.id)),
      action_labels: ACTION_LABELS, grid_groups: GRID_GROUPS, sort_keys: SORT_KEYS, action_shows: ACTION_SHOWS,
      ...(await (async () => {
        if (!(['floor', 'roof', 'exterior'].includes(qy.kind) || qy.tab === 'sketch')) return { sketch: null };
        const kind = ['floor', 'roof', 'exterior'].includes(qy.kind) ? qy.kind : 'floor';
        const sk = await est.getSketch(s, { id, kind, plan_id: qy.plan });
        const out = { sketch: sk.sketch, plans: sk.plans, plan_id: sk.plan_id, saved_shapes: await est.listShapes(s, { kind }) };
        if (kind === 'exterior') {
          // From floor and roof reads one floor plan and one roof plan: sent only when there is exactly one, else the person must pick.
          const f = await est.getSketch(s, { id, kind: 'floor' });
          const r2 = await est.getSketch(s, { id, kind: 'roof' });
          out.floor_plan_id = f.plans.length === 1 ? f.plan_id : null;
          out.roof_plan_id = r2.plans.length === 1 ? r2.plan_id : null;
        }
        return out;
      })()),
      areas_by_id: Object.fromEntries([...areasById].map(([k, v]) => [k, v.name])),
    },
  };
  // xml=1 on a read: the export text itself (prices inside, so money.view), beside the download URL.
  // The line form lists the project's trades by name and id only (no rates). A line's labor offer needs money.view.
  const tradeRows = await trades.listTrades(s);
  vm.extra.trades = tradeRows.map((t) => ({ id: t.id, name: t.name }));
  const pickQuery = pickerQuery(qy);
  const catalogItems = await catalog.withUserFavourites(s, await catalog.listCatalog(s, { active: '1', office: r.job?.location_id ?? null }));
  const allPriced = catalogItems.flatMap(pricedRows);
  const matched = filterPriced(allPriced, pickQuery);
  vm.extra.picker = {
    ...pickQuery,
    tree: categoryTree(catalogItems.map((i) => i.category)),
    total: matched.length,
    choices: catalog.priceChoices(),
    rows: matched.slice(0, 80).map((r) => ({ ...r, unit_price_text: r.unit_price_cents == null ? 'no price yet' : usd(r.unit_price_cents) })),
    all_rows: allPriced.slice(0, 250).map((r) => ({ catalog_id: r.catalog_id, price_id: r.price_id, name: r.name, item_code: r.item_code, unit_price_text: r.unit_price_cents == null ? 'no price yet' : usd(r.unit_price_cents) })),
  };
  vm.extra.room_markers = ROOM_MARKERS;
  vm.extra.wall_surfaces = WALL_SURFACES;
  const canMoney = await team.can(s, 'money.view');
  if (String(qy.estimate_mode) === '1' && qy.tab === 'sketch') {
    const sk = vm.extra.sketch;
    const mode = vm.extra.apply_items = { targets: [], item: null, target: null, plan: null };
    if (sk) {
      const scoped = await est.readSketchApplyTargets(s, { id, planId: sk.id, kind: sk.kind,
        estimateRevision: r.estimate.revision, planRevision: sk.revision, areas: vm.extra.areas });
      mode.plan = { id: sk.id, revision: sk.revision, name: est.planLabel(sk.kind, sk.name) };
      mode.targets = scoped.targets;
      mode.stale = scoped.stale || (done.action === 'estimate-mode-apply' && done.statusCode === 409);
    }
    if (ctx.req.method !== 'POST' && vm.extra.can_edit && r.estimate.status !== 'locked' && canMoney && mode.targets.length && qy.em_catalog) {
      const item = catalogItems.find((row) => String(row.id) === String(qy.em_catalog));
      const price = item && pricedRows(item).find((row) => String(row.price_id ?? '') === String(qy.em_price ?? ''));
      if (price) {
        mode.item = { catalog_id: price.catalog_id, price_id: price.price_id, name: price.name,
          code: price.item_code, grade: price.grade, action: price.action, unit: snapshotFromPriced(price).unit, known_unit: knownEstimateUnit(price),
          quantity_source: price.quantity_source || '',
          price: price.unit_price_cents == null ? '' : usd(price.unit_price_cents) };
        if (qy.apply_target) {
          mode.target = mode.targets.find((t) => t.key === qy.apply_target) || null;
          if (!mode.target) mode.error = 'That target is not on this saved drawing. Choose it again.';
        }
      } else mode.error = 'That catalog item or price was not found. Choose it again.';
    }
  }
  if (!canMoney) {
    if (qy.compare && String(qy.compare_strict) === '1') return team.denied('money.view', 'Supplement comparison');
    redactMoney(vm);
    if (done.result) done.result = scrubWriteMoney(done.result);
    vm.extra.picker.rows = (vm.extra.picker.rows || []).map((r) => ({ catalog_id: r.catalog_id, price_id: r.price_id, name: r.name, item_code: r.item_code, description: r.description, category_path: r.category_path, action: r.action, grade: r.grade, favourite: r.favourite }));
    vm.extra.picker.all_rows = (vm.extra.picker.all_rows || []).map((r) => ({ catalog_id: r.catalog_id, price_id: r.price_id, name: r.name, item_code: r.item_code }));
  }
  else {
    if (qy.compare) {
      try {
        vm.extra.compare = await est.compareEstimates(s, id, qy.compare);
      } catch (e) {
        if (!e.crm) throw e;
        if (String(qy.compare_strict) === '1') return { state: 'error', message: e.message, statusCode: e.statusCode };
        vm.extra.compare_error = e.message;
      }
    }
    if (['1', 'true'].includes(String(qy.xml || ''))) vm.extra.xml = await est.estimateXmlFile(s, id);
    if (['1', 'true'].includes(String(qy.pdf || ''))) { const f = await est.estimatePdfFile(s, id, { compareId: qy.compare }); vm.extra.pdf = { filename: f.filename, sha256: f.sha256, base64: f.base64 }; }
    if (['1', 'true'].includes(String(qy.xlsx || ''))) { const f = await est.estimateXlsxFile(s, id, { compareId: qy.compare }); vm.extra.xlsx = { filename: f.filename, sha256: f.sha256, base64: f.base64 }; }
    for (const item of vm.extra.items || []) item.labor_offer = trades.offerForLine(item, tradeRows);
  }
  const preview = !!(done.result && done.result.preview);
  if (preview) {
    vm.flash = done.result.message;
    if (done.result.item_id) vm.extra.arm_delete = done.result.item_id;
    if (done.result.pending) vm.extra.pending = done.result.pending;
    if (done.result.csv_preview) vm.extra.csv_preview = done.result.csv_preview;
  }
  const stay = done.action === 'audit-preview';
  const appliedPlan = done.action === 'estimate-mode-apply' && done.result?.apply_plan;
  const sketchBack = qy.tab === 'sketch' ? {
    tab: 'sketch',
    ...(['floor', 'roof', 'exterior'].includes(qy.kind) ? { kind: qy.kind } : {}),
    ...(qy.plan ? { plan: String(qy.plan) } : {}),
    ...(String(qy.estimate_mode) === '1' ? { estimate_mode: '1' } : {}),
  } : (TAB_KEYS.includes(qy.tab) ? { tab: qy.tab } : {});
  const back = appliedPlan
    ? backTo(ctx, '/field/estimate', { id: String(id), tab: 'sketch', kind: appliedPlan.kind, plan: String(appliedPlan.id), estimate_mode: '1', applied_line: String(done.result.items[0].id) }) + '#estimate-mode'
    : done.action === 'revision-create' && done.result
    ? backTo(ctx, '/field/estimate', { id: String(done.result.id) })
    : done.action && !stay ? backTo(ctx, '/field/estimate', { id: String(id), ...sketchBack, ...(done.action.startsWith('audit') ? { tab: 'audit' } : {}) }) : null;
  // Use this returns to the same line so the Waste % box shows the percent that was copied, or that it was left alone.
  const roofId = done.result?.roof_waste_item_id;
  let roofBack = back;
  if (roofBack && done.result?.roof_waste_asked && roofId && (done.action === 'item-save' || done.action === 'roof-waste')) {
    const u = new URL(roofBack, 'http://local');
    u.searchParams.set('tab', 'estimate');
    u.searchParams.set('edit_item', String(roofId));
    u.searchParams.set('saved', done.result.roof_waste_applied ? 'roof-waste' : 'roof-waste-empty');
    roofBack = `${u.pathname}${u.search}`;
  }
  const out = finish(vm, preview ? {} : done, preview ? null : roofBack, DONE);
  if (preview && done.result?.csv_preview) out.result = done.result;
  if (!preview && done.result?.notes?.length) out.flash = `${out.flash || ''} ${done.result.notes.join(' ')}`.trim();
  if (!preview && done.result?.message && !done.result.deleted) out.flash = done.result.message;
  return out;
}, { cost: 'local' });

const TRADE_DONE = { save: 'Trade saved.', delete: 'Trade deleted. Lines that used it lose the trade link and keep their labor price.', 'seed-trades': 'Starter restoration trades and hourly rates loaded.' };
const rateCell = (cents) => (cents == null ? '' : usd(cents));
async function tradePerform(ctx, actions) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  const fn = actions[action];
  if (!fn) return { error: 'Unknown action', statusCode: 400 };
  try {
    if (!(await team.can(scopeOf(ctx), 'money.edit'))) return { action, error: 'Changing a trade needs the "money.edit" permission. Ask the workspace owner to change your role on Team.', statusCode: 403 };
    // A trade save carries a rate: it needs money.view too, and the result (which echoes the rate) is never shown without it.
    if ((action === 'save' || action === 'delete' || action === 'seed-trades') && !(await team.can(scopeOf(ctx), 'money.view'))) return { action, error: 'Changing a trade needs the "money.view" and "money.edit" permissions. Ask the workspace owner to change your role on Team.', statusCode: 403 };
    return { action, result: await fn(req.query, scopeOf(ctx)) };
  } catch (e) { if (e.crm) return { action, error: e.message, statusCode: e.statusCode }; throw e; }
}

registerTool('field/trades', async (ctx) => {
  if (!ctx.project) return NO_PROJECT;
  const s = scopeOf(ctx);
  if (!(await team.can(s, 'jobs.view'))) return team.denied('jobs.view', 'Trades');
  const done = await tradePerform(ctx, {
    save: (b, sc) => {
      const input = { name: b.name };
      if (b.id || b.trade_id) input.id = b.id || b.trade_id;
      if (b.rate !== undefined) input.rate = b.rate;
      if (b.hourly_rate_cents !== undefined && b.hourly_rate_cents !== '') input.hourly_rate_cents = b.hourly_rate_cents;
      if (b.clear_rate !== undefined) input.clear_rate = b.clear_rate;
      return trades.saveTrade(sc, input);
    },
    delete: (b, sc) => trades.deleteTrade(sc, { id: b.id || b.trade_id, confirm: b.confirm }),
    'seed-trades': (b, sc) => seedInsuranceTrades(sc, { overwrite_rates: b.overwrite_rates }),
  });
  const qy = ctx.req.query;
  const list = await trades.listTrades(s);
  const canEdit = await team.can(s, 'money.edit');
  const canMoney = await team.can(s, 'money.view');
  // Rates reach the page, the JSON and MCP only for money.view. Edit and ask are built from the same redacted rows.
  const shown = list.map((t) => (canMoney ? t : { id: t.id, name: t.name, hourly_rate_cents: null }));
  const edit = qy.edit ? shown.find((t) => String(t.id) === String(qy.edit)) || null : null;
  const ask = qy.ask ? shown.find((t) => String(t.id) === String(qy.ask)) || null : null;
  const pid = ctx.project.id;
  const vm = {
    view: 'field-trades',
    state: list.length ? 'ok' : 'empty',
    message: list.length ? undefined : 'No trades yet. Add a name. Leave the hourly rate blank until you type the rate you charge.',
    kpis: canMoney ? [
      { label: 'Trades', value: list.length },
      { label: 'With a rate', value: list.filter((t) => t.hourly_rate_cents != null).length },
      { label: 'No rate yet', value: list.filter((t) => t.hourly_rate_cents == null).length },
    ] : [{ label: 'Trades', value: list.length }],
    source: source('RankHub trades (rates you type)'),
    tables: [{ title: 'Trades', columns: [
      { key: 'name', label: 'Trade' },
      ...(canMoney ? [{ key: 'rate', label: 'Hourly rate', align: 'right' }] : []),
      { key: 'actions', label: '', kind: 'actions' },
    ], rows: list.map((t) => ({
      id: t.id, name: t.name, ...(canMoney ? { rate: rateCell(t.hourly_rate_cents) } : {}),
      actions: [{ label: 'Open', href: `/field/trades?project=${pid}&edit=${t.id}` }],
    })) }],
    actions: [{ label: 'Estimates', href: `/field/estimates?project=${pid}` }],
    extra: {
      trades: shown,
      can_edit: canEdit, can_money: canMoney, edit, ask, money_hidden: !canMoney,
      money_note: canMoney ? '' : 'Rates are hidden for your role (money.view). Ask the workspace owner to change your role on Team.',
      buttons: { save: ['id? (change)', 'name', 'rate (dollars, blank clears) or hourly_rate_cents', 'clear_rate'], delete: ['id', 'confirm'] },
    },
  };
  const back = done.action ? backTo(ctx, '/field/trades') : null;
  return finish(vm, done, back, TRADE_DONE);
}, { cost: 'local' });

registerTool('field/claim-totals', async (ctx) => {
  if (!ctx.project) return NO_PROJECT;
  const s = scopeOf(ctx);
  if (!(await team.can(s, 'jobs.view'))) return team.denied('jobs.view', 'Claim totals');
  const qy = ctx.req.query;
  const jobId = Number(qy.job || 0);
  if (!jobId) {
    const jobs = await fieldStore.listJobs(s, {});
    return { view: 'field-claim-totals', state: 'empty', message: 'Open claim totals from a job: /field/claim-totals?job=<id>.', tables: [], extra: { jobs: jobs.map((j) => ({ id: Number(j.id), job_code: j.job_code, customer_name: j.customer_name || '' })) } };
  }
  let claim;
  try {
    const manualRaw = typeof qy.manual === 'string' ? JSON.parse(qy.manual) : qy.manual;
    const manual = Array.isArray(manualRaw)
      ? manualRaw.map((m) => ({ estimate_id: Number(m.estimate_id ?? m.id), amount_cents: Math.max(0, Math.round(Number(m.amount_cents) || 0)) }))
      : listOf(qy.manual_id).map((id, i) => ({ estimate_id: Number(id), amount_cents: centsOf(listOf(qy.manual_amount)[i], 'Deductible') || 0 }));
    const idList = qy.ids != null && qy.ids !== '' ? listOf(qy.ids).map(Number) : (String(qy.picked || '') === '1' ? listOf(qy.pick).map(Number) : null);
    claim = await est.claimTotalsForJob(s, {
      job_id: jobId,
      ids: idList,
      deductible_mode: CLAIM_DEDUCTIBLE_MODES.includes(qy.deductible_mode) ? qy.deductible_mode : 'stored',
      manual, hide_components: qy.hide_components === '1', hide_zero: qy.hide_zero === '1', include_tax_op: qy.include_tax_op === '1',
      hide_separate_taxes: qy.hide_separate_taxes === '1', hide_coverage: qy.hide_coverage === '1',
    });
  } catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  const pid = ctx.project.id;
  // Money columns end in _cents (or the whole table is in MONEY_TABLES). kind usd would format an
  // already-written dollar string as a number and print $NaN, so the cell stays the dollar text.
  const cols = claim.columns.map((c, i) => ({
    key: c.key === 'name' ? 'name' : (c.key.startsWith('tax:') ? `tax_${i}_cents` : c.key),
    label: c.label,
    source: c.key,
    ...(c.key === 'name' ? {} : { align: 'right' }),
  }));
  const cell = (r, c) => c.source === 'name' ? r.name : c.source.startsWith('tax:') ? usd(claim.taxOf(r, c.source.slice(4))) : usd(r[c.source]);
  const vm = {
    view: 'field-claim-totals',
    state: claim.rows.length ? 'ok' : 'empty',
    message: claim.rows.length ? undefined : 'This job has no estimates yet.',
    kpis: [
      { label: 'Estimates', value: claim.included },
      { label: 'Subtotal', value: usd(claim.total.subtotal_cents) },
      { label: 'RCV', value: usd(claim.total.rcv_cents) },
      { label: 'Net claim', value: usd(claim.total.net_claim_cents) },
    ],
    source: source('RankHub estimates (own records). This page adds the selected estimates. It does not change them.'),
    tables: [
      { title: 'Estimate summary', columns: cols, rows: claim.rows.filter((r) => r.included).map((r) => Object.fromEntries(cols.map((c) => [c.key, cell(r, c)]))), totals: [{ label: 'Total', value: usd(qy.include_tax_op === '1' ? claim.total.rcv_cents : claim.total.subtotal_cents) }] },
      ...(claim.coverages.length ? [{ title: 'Coverage summary', columns: [{ key: 'name', label: 'Coverage' }, { key: 'rcv', label: 'RCV', align: 'right' }, { key: 'acv', label: 'ACV', align: 'right' }, { key: 'deductible', label: 'Deductible', align: 'right' }, { key: 'net', label: 'Net', align: 'right' }], rows: claim.coverages.map((c) => ({ name: c.name, rcv: usd(c.rcv_cents), acv: usd(c.acv_cents), deductible: usd(c.deductible_cents), net: usd(c.net_cents) })) }] : []),
      ...(claim.deductibles.length ? [{ title: 'Deductibles used', columns: [{ key: 'estimate', label: 'Estimate' }, { key: 'coverage', label: 'Coverage' }, { key: 'deductible', label: 'Deductible', align: 'right' }], rows: claim.deductibles.map((d) => ({ estimate: d.estimate, coverage: d.coverage, deductible: usd(d.deductible_cents) })) }] : []),
    ],
    actions: [{ label: 'Back to estimates', href: `/field/estimates?project=${pid}&job=${jobId}` }],
    extra: { claim, job: jobId, can_edit: await team.can(s, 'money.edit'), deductible_modes: CLAIM_DEDUCTIBLE_MODES, query: { deductible_mode: claim.deductible_mode, hide_components: qy.hide_components === '1', hide_zero: qy.hide_zero === '1', include_tax_op: qy.include_tax_op === '1', hide_separate_taxes: qy.hide_separate_taxes === '1', hide_coverage: qy.hide_coverage === '1', picked: String(qy.picked || '') === '1' } },
  };
  if (!(await team.can(s, 'money.view'))) redactMoney(vm);
  return vm;
}, { cost: 'local' });
