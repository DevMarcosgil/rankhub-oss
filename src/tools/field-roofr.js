import { listQuoteChangeRequests } from '../field/portal-client-hub.js';
// Roofr lane tools (field app): Catalog and Templates (migration 092). Later Roofr plans add Measure, Proposals and
// Material Order here. Same request shape as src/tools/field.js: reads on GET, writes are POSTs with an `action` field
// (CSRF + Origin enforced by installSecurity), and ?format=json / REST / MCP get the same view model.
import { startMeasurement } from './field-measure-start.js';
import { resolveView } from '../ui/library.js';
import { registerTool } from './registry.js';
import { money } from '../field/store.js';
import * as catalog from '../field/catalog.js';
import * as batches from '../field/catalog-batches.js';
import * as assemblies from '../field/assemblies.js';
import { seedInsurancePricebook } from '../field/insurance-pricebook.js';
import * as templates from '../field/templates.js';
import { editTemplateFile, templateFileChoices } from '../field/template-files.js';
import * as team from '../field/team.js';
import { fail } from '../crm/store.js';
import { listJobs, readJob } from '../field/store.js';
import * as measure from '../field/measure.js';
import { readFence, saveFence } from '../field/fences.js';
import { PIN_PRECISIONS } from '../field/jobs-org.js';
import { SNAP_FT } from '../field/geometry.js';
import { TOTAL_LABEL, EDGE_LABEL } from '../field/pdf.js';
import { MIN_Z, MAX_Z } from '../routes/measure.js';
import { sourceFor, NO_SOURCE_ATTRIBUTION } from '../field/imagery-sources.js';
import '../jobs/measure-pitch.js'; // registers job field/measure-pitch in the web app and the worker (both load src/tools/index.js)
import '../jobs/measure-auto.js'; // registers job field/measure-auto (automatic roof measure from the pin, 2026-10-30)
import * as proposalStore from '../field/proposals.js';
import { attachQuoteFollowupStatuses } from '../field/quote-followup-policy.js';
import { dialogChoices, textDialogChoices } from '../field/email-compose.js'; // Roofr L5 (RX-w8-32): the proposal email dialog's template picker and job files; RX-w8-33: the text dialog's templates
import * as coBuilder from '../field/change-order-builder.js'; // Roofr RX-w3-19: the change-order builder (sections, catalog lines, totals)
import * as jobPicker from '../field/job-picker.js'; // Roofr L3 (RX-w3-14): the New proposal job picker
import { creationSourceForCall } from '../field/board-view.js'; // RX-w1-15: a picker job made over REST API v1 / MCP records 'api'
import { getProfile } from '../field/workspace-profile.js';
import { listLocations } from '../field/settings.js';
import * as listStore from '../field/proposal-lists.js'; // Roofr lane H: list page, copy, won / lost, snapshots, layout
import { builderProgress, measureChips, coverPreview } from '../field/proposal-builder.js'; // Proposal Builder v2 (2026-12-14): step progress, measurement chips, cover preview for the rebuilt Classic page
import * as designer from '../field/proposal-designer.js'; // Proposal Designer (2026-12-14): the Design tab's page catalogue + AI page drafts
import { richToHtml } from '../field/rich-text.js';
import { aiDraftDeps } from '../field/proposal-ai.js';
import * as sections from '../field/proposal-sections.js';
import * as templateStore from '../field/templates.js';
import * as templateOptions from '../field/template-options.js'; // Roofr L2 (RX-w3-29/30): added options and upgrades in the template editor
import * as measureStore from '../field/measure.js';
import * as fieldStore from '../field/store.js';
import * as teamStore from '../field/team.js';
import * as crmStore from '../crm/store.js';
import { config as appConfig } from '../config.js';
import * as orderStore from '../field/order.js';
import { TYPE_KEYS, MEASURE_TYPES, planSummary, groupByJob, NO_CREDITS_NOTE, mapsUrl, pitchRows, EDITOR_TIPS } from '../field/measure-pages.js';
import { previewExtra } from './field-measure-preview.js';

export const scopeOf = ctx => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id, role: ctx.user.role });
export const noProject = { state: 'empty', message: 'Create a project first. The catalog and templates belong to a project (one per brand or business).' };
export const source = name => ({ name, fetchedAt: new Date().toISOString(), cost: 0 });
const costText = c => (c == null ? 'no cost yet' : money(c));

export async function perform(ctx, actions) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  const fn = actions[action];
  if (!fn) return { error: 'Unknown action', statusCode: 400 };
  try {
    if (!(await team.can(scopeOf(ctx), 'money.edit'))) fail(403, 'Changing the catalog or templates needs the "money.edit" permission. Ask the workspace owner to change your role on Team.');
    return { action, result: await fn(req.query, scopeOf(ctx)) };
  }
  catch (e) { if (e.crm) return { action, error: e.message, statusCode: e.statusCode }; throw e; }
}
export function finish(vm, done, back, words = {}) {
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.action) { vm.result = done.result; vm.flash = words[done.action] || 'Saved.'; if (back) vm.redirect = back; }
  return vm;
}
export const backTo = (ctx, path, extra = {}) => `${path}?${new URLSearchParams({ project: String(ctx.project.id), ...extra, saved: String(ctx.req.query.action || '1') })}`;

const CATALOG_DONE = {
  'create': 'Item added.', 'update': 'Item saved.', 'archive': 'Item archived.', 'restore': 'Item restored.',
  'seed': 'Jumpstart list added. Every cost is empty until you type or import it.', 'import-preview': 'Preview ready. Nothing was saved yet.', 'import-apply': 'Import applied.',
  'seed-pricebook': 'Starter restoration trades, price book, batches, and assemblies loaded.',
  'price-save': 'Estimate price saved.', 'price-remove': 'Price removed.', 'assembly-save': 'Assembly saved.', 'assembly-delete': 'Assembly deleted.', 'batch-save': 'Batch saved.', 'batch-delete': 'Batch deleted.', 'catalog-note': 'Catalog comment and image saved.',
};
const CATALOG_COLUMNS = [
  { key: 'name', label: 'Item' }, { key: 'type', label: 'Type' }, { key: 'measure', label: 'Mapping' },
  { key: 'coverage', label: 'Coverage', align: 'right' }, { key: 'unit', label: 'Unit' },   { key: 'cost', label: 'Cost per unit', align: 'right' }, { key: 'estimate_price', label: 'Estimate price', align: 'right' },
  { key: 'waste_pct', label: 'Waste %', align: 'right' }, { key: 'pitch_band', label: 'Pitch band' }, { key: 'supplier', label: 'Supplier' },
  { key: 'sku', label: 'SKU' }, { key: 'actions', label: '', kind: 'actions' },
];

// The material/labor catalog. Costs stay empty ("no cost yet") until typed or imported; every change is logged.
registerTool('field/catalog', async (ctx) => {
  if (!ctx.project) return noProject;
  if (!(await team.can(scopeOf(ctx), 'money.view'))) return team.denied('money.view', 'The Catalog');
  const done = await perform(ctx, {
    'create': (b, s) => catalog.upsertCatalogItem(s, { ...b, id: undefined, item_id: undefined }),
    'update': (b, s) => catalog.upsertCatalogItem(s, { ...b, id: b.item_id || 0 }),
    'archive': (b, s) => catalog.archiveCatalogItem(s, { id: b.item_id || 0 }),
    'restore': (b, s) => catalog.archiveCatalogItem(s, { id: b.item_id || 0, restore: true }),
    'seed': (b, s) => catalog.seedJumpstart(s),
    'seed-pricebook': (b, s) => seedInsurancePricebook(s, { overwrite_prices: b.overwrite_prices }),
    'import-preview': (b, s) => catalog.importCatalogCsv(s, { text: b.csv, apply: false }),
    'import-apply': (b, s) => catalog.importCatalogCsv(s, { text: b.csv, apply: true }),
    'price-save': (b, s) => catalog.saveCatalogPrice(s, b),
    'price-remove': (b, s) => catalog.saveCatalogPrice(s, { ...b, remove: '1' }),
    'catalog-note': (b, s) => catalog.saveCatalogNote(s, { catalog_id: b.catalog_id || b.item_id, comment: b.catalog_comment, clear_image: b.clear_image, upload: b.catalog_image, content_base64: b.content_base64, data_url: b.data_url, filename: b.filename }),
    'batch-save': (b, s) => batches.saveBatch(s, b),
    'batch-delete': (b, s) => batches.deleteBatch(s, b),
    'assembly-save': (b, s) => assemblies.saveAssembly(s, b),
    'assembly-delete': (b, s) => assemblies.deleteAssembly(s, b),
  });
  const s = scopeOf(ctx); const qy = ctx.req.query;
  const archived = qy.archived === '1';
  const show = catalog.ITEM_TYPES.includes(qy.show) ? qy.show : '';
  const [items, live, tpls] = await Promise.all([
    catalog.listCatalog(s, { type: show, active: archived ? '0' : '1', search: qy.search || '' }),
    catalog.listCatalog(s, { active: '1' }),
    templates.listProposalTemplates(s, { active: true }),
  ]);
  let editing = null; let history = [];
  if (qy.item && !done.action) {
    try { editing = await catalog.readCatalogItem(s, qy.item); history = await catalog.listCatalogLog(s, editing.id); }
    catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  }
  const pid = ctx.project.id;
  const empty = !live.length && !archived;
  const vm = {
    state: empty ? 'empty' : 'ok',
    message: empty ? 'Press Jumpstart to load the standard list — every cost starts empty.' : undefined,
    view: 'field-catalog',
    kpis: [
      { label: 'Items', value: live.length },
      { label: 'Items without cost', value: live.filter(i => i.cost_cents == null).length },
      { label: 'Templates', value: tpls.length },
    ],
    source: source('RankHub catalog (own records)'),
    tables: [{ title: 'Catalog', columns: CATALOG_COLUMNS, rows: items.map(i => ({
      id: i.id, name: i.name, type: i.type, measure: catalog.itemKeysOf(i).map(k => catalog.MEASURE_LABELS[k] || k).join(' + ') || 'typed quantity', coverage: i.coverage_unit ? `${i.coverage} ${i.coverage_unit}` : i.coverage, unit: i.unit,
      cost: costText(i.cost_cents), estimate_price: i.unit_price_text || 'no price yet', waste_pct: i.waste_pct, pitch_band: i.pitch_band, supplier: i.supplier || '', sku: i.sku || '',
      actions: [{ label: 'Edit', href: `/field/catalog?project=${pid}&item=${i.id}` }],
    })) }],
    extra: {
      items, editing, history, archived, show, offices: await listLocations(s.workspaceId, { all: true }), search: qy.search || '',
      report: done.action === 'import-preview' && !done.statusCode ? done.result : null,
      csv: done.action === 'import-preview' ? String(qy.csv || '') : '',
      item_keys: catalog.ITEM_KEYS, measure_labels: catalog.MEASURE_LABELS, mapping_groups: catalog.MAPPING_GROUPS, units: catalog.UNITS, types: catalog.ITEM_TYPES, bands: catalog.PITCH_BANDS,
      csv_columns: catalog.CSV_COLUMNS, jumpstart_count: catalog.JUMPSTART.length, total: live.length,
      price_choices: catalog.priceChoices(),
      batches: await batches.listBatches(s),
      assemblies: await assemblies.listAssemblies(s),
      editing_batch: qy.batch ? await batches.readBatch(s, qy.batch).catch(() => null) : null,
      editing_assembly: qy.assembly ? await assemblies.readAssembly(s, qy.assembly).catch(() => null) : null,
      live_items: live.map((i) => ({ id: i.id, name: i.name })),
    },
  };
  const back = done.result?.id && ['create', 'price-save', 'price-remove'].includes(done.action) ? backTo(ctx, '/field/catalog', { item: String(done.result.id) }) : backTo(ctx, '/field/catalog', archived ? { archived: '1' } : {});
  return finish(vm, done, done.action && done.action !== 'import-preview' ? back : null, CATALOG_DONE);
}, { cost: 'local' });

const TEMPLATE_DONE = {
  'create': 'Template created.', 'update': 'Template saved.', 'items': 'Items saved.', 'option': 'Option saved.',
  'archive': 'Template archived.', 'restore': 'Template restored.',
  'duplicate': 'Template duplicated. You are looking at the copy.', 'rename': 'Template renamed.', 'layout': 'Layout saved.', // Roofr lane H
  'template-file-add': 'File added to the template.', 'template-file-remove': 'File removed from the template.',
  'option-add': 'Option added.', 'option-duplicate': 'Option duplicated.', 'option-remove': 'Option removed.', 'upgrade-add': 'Upgrade added.', 'upgrade-remove': 'Upgrade removed.', // Roofr L2: explicit actions, never autosaved
};

// Good / Better / Best proposal templates. ?template=<id> opens the editor; typed roof numbers (squares, eave_ft, …,
// pitch) add a price preview per option. An option with an item that has no cost reads "incomplete".
registerTool('field/templates', async (ctx) => {
  if (!ctx.project) return noProject;
  if (!(await team.can(scopeOf(ctx), 'money.view'))) return team.denied('money.view', 'Proposal templates');
  const done = await perform(ctx, {
    'template-file-add': (b, s) => editTemplateFile(s, b, true),
    'template-file-remove': (b, s) => editTemplateFile(s, b, false),
    'create': (b, s) => templates.upsertProposalTemplate(s, { ...b, template_id: undefined, id: undefined }),
    'update': (b, s) => templates.upsertProposalTemplate(s, { ...b, template_id: b.template_id || 0 }),
    'items': (b, s) => templates.setTemplateItems(s, { ...b, template_id: b.template_id || 0 }),
    'option': (b, s) => templates.setTemplateOption(s, { ...b, template_id: b.template_id || 0 }),
    'archive': (b, s) => templates.archiveProposalTemplate(s, { template_id: b.template_id || 0 }),
    'restore': (b, s) => templates.archiveProposalTemplate(s, { template_id: b.template_id || 0, restore: true }),
    // Roofr lane H (RX-w3-20/22/23/28): duplicate, rename, section layout + cover.
    'duplicate': (b, s) => templates.duplicateProposalTemplate(s, { template_id: b.template_id || 0 }),
    'rename': (b, s) => templates.renameProposalTemplate(s, { ...b, template_id: b.template_id || 0 }),
    'layout': (b, s) => templates.saveTemplateLayout(s, { ...b, template_id: b.template_id || 0 }),
    // Roofr L2 (RX-w3-29 / RX-w3-30): added options and upgrades (explicit actions; the autosave route does not list them).
    'option-add': (b, s) => templateOptions.addTemplateOption(s, { ...b, template_id: b.template_id || 0 }),
    'option-duplicate': (b, s) => templateOptions.duplicateTemplateOption(s, { ...b, template_id: b.template_id || 0 }),
    'option-remove': (b, s) => templateOptions.removeTemplateOption(s, { ...b, template_id: b.template_id || 0 }),
    'upgrade-add': (b, s) => templateOptions.addTemplateUpgrade(s, { ...b, template_id: b.template_id || 0 }),
    'upgrade-remove': (b, s) => templateOptions.removeTemplateUpgrade(s, { ...b, template_id: b.template_id || 0 }),
  });
  const s = scopeOf(ctx); const qy = ctx.req.query;
  const archived = qy.archived === '1';
  const [list, live, catalogAll] = await Promise.all([
    templates.listProposalTemplates(s, { active: !archived }),
    templates.listProposalTemplates(s, { active: true }),
    catalog.listCatalog(s, { active: 'all' }),
  ]);
  let editing = null; let gaps = null; let preview = null; let previewError = null;
  if (qy.template && !done.action) {
    try { editing = await templates.readProposalTemplate(s, qy.template); }
    catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
    gaps = templates.costGaps(editing);
    try {
      const totals = templates.totalsFromInput(qy);
      if (totals) {
        const byId = await templates.itemsByIdFor(s, editing);
        preview = Object.fromEntries(templates.OPTIONS.map(o => [o, templates.priceOption(editing, o, totals, byId)]));
      }
    } catch (e) { if (!e.crm) throw e; previewError = e.message; }
  }
  // L5 RX-w2-46: the cover photo box offers the project's recent photos by name instead of asking for an id.
  let projectPhotos = [];
  if (editing) { const ph = await import('../field/photos.js').catch(() => null); if (ph?.listPhotos) { try { projectPhotos = (await ph.listPhotos(s, { limit: 40 }))?.items || []; } catch { projectPhotos = []; } } }
  const empty = !list.length && !editing && !archived;
  const vm = {
    state: empty ? 'empty' : 'ok',
    message: empty ? (catalogAll.length ? 'No templates yet. Create one below; its items come from the Catalog.' : 'No templates yet. Load the Catalog first (Catalog, then Jumpstart), then create a template here.') : undefined,
    view: 'field-templates',
    kpis: [
      { label: 'Templates', value: live.length },
      { label: 'Lines without cost', value: live.reduce((a, t) => a + t.no_cost_count, 0) },
      { label: 'Catalog items', value: catalogAll.filter(c => c.active).length },
    ],
    source: source('RankHub catalog + templates (own records)'),
    extra: {
      template_files: editing ? await templateFileChoices(s, editing) : null,
      templates: list, archived, editing, gaps, project_photos: projectPhotos, preview, preview_error: previewError,
      preview_input: Object.fromEntries(templates.PREVIEW_KEYS.map(k => [k, qy[k] == null ? '' : String(qy[k])])), preview_keys: templates.PREVIEW_KEYS, preview_labels: TOTAL_LABEL,
      layout: editing ? { sections: sections.resolveSections(editing.sections), cover_layouts: sections.COVER_LAYOUTS, addable: sections.addableTypes(sections.resolveSections(editing.sections)), type_labels: sections.TYPE_LABELS, tag_groups: templates.TAG_GROUPS, pills: sections.PILLS } : null,
      catalog: catalogAll, options: templates.OPTIONS, option_labels: templates.OPTION_LABELS, roof_kinds: templates.ROOF_KINDS, pricing: templates.PRICING, tags: templates.MERGE_TAGS,
      max_options: templateOptions.MAX_OPTIONS, max_upgrades: templateOptions.MAX_UPGRADES,
    },
  };
  const tid = done.result?.id;
  const back = ['archive', 'restore'].includes(done.action)
    ? backTo(ctx, '/field/templates', done.action === 'restore' ? { archived: '1' } : {})
    : backTo(ctx, '/field/templates', tid ? { template: String(tid) } : {});
  return finish(vm, done, done.action ? back : null, TEMPLATE_DONE);
}, { cost: 'local' });

// ---- measure (Roofr plan 2, migration 091; contracts §4) ----
// /field/measure?job=<id>[&measure=<id>]: draw facets on KyFromAbove imagery (public/field-measure.js), tag edges, pitch per
// facet (drawn or LiDAR), live totals; typed totals for roofs outside Kentucky; Finalize renders the report PDF. Every number
// the page shows after Save is the server's (src/field/measure.js recomputes from the facets).
const MEASURE_DONE = {
  'find-address': 'Address found and set as the job location.',
  'create': 'Measure started.', 'save': 'Measure saved.', 'manual': 'Totals saved.', 'finalize': 'Measure is final. The report PDF is ready.',
  'request-pitch': 'LiDAR pitch requested. Facets update when the job finishes, usually within a minute.', 'auto': 'Measuring the roof from the pin. The facets, pitch and edges appear when the job finishes, usually within a minute.', 'set-location': 'Job location set from the map.', 'draft': 'Draft autosaved.', 'discard-draft': 'Draft discarded.',
  'copy': 'Copied to a new draft. The final measure is unchanged; the copy is UNVERIFIED until the accuracy gate passes.', // Roofr lane 1
};
const MEASURE_NO_PROJECT = { state: 'empty', message: 'Create a project first. Jobs and their measures belong to a project (one per brand or business).' };
const NO_MEASURE = 'No measure on this job yet. Start measure to draw the roof on KyFromAbove imagery, or Type totals for a roof outside Kentucky coverage.';
const NO_LOCATION = 'This job has no location yet — pan to the roof and press Set job location.';
const NEAR_ADDRESS = 'Found the area of this address, not the exact house — pan to the roof and press Set job location.';
const MEASURE_SOURCE = 'KyFromAbove imagery (Phase 3, 3-inch) + RankHub measures (own records)';
const TILE_PATH = '/field/imagery/{z}/{x}/{y}.jpg';
const MEASURE_COMPUTED = [
  'Plan area: shoelace formula on a local east-north plane around each facet, using the WGS84 ellipsoid radii (within 0.02 ft of Vincenty on a 3,600 ft span).',
  'True area = plan area × √(1 + (pitch ÷ 12)²). Sloped edges (everything but eave and ridge) get √(1 + ((pitch ÷ 12) × cos φ)²), φ = angle between the edge and the downslope direction of the facet (a rake gets the full factor, an equal-pitch hip about half of it); an edge shared by two facets takes the mean of the two.',
  'Edges come from the facets: corners within 0.5 ft snap together; a side shared by two facets is one edge (ridge until tagged), an outer side is an eave until tagged.',
  'Squares = area ÷ 100. Recommended waste = clamp(5 + 0.6 × (hip + valley) ÷ eave × 10, 8, 22) %.',
  'LiDAR pitch: KyFromAbove QL2 points inside each facet, plane fit by RANSAC; a residual above 0.15 ft, too few points or a 60 s timeout keeps the drawn pitch, flagged unverified.',
  'Measure from the pin: every LiDAR return within 100 ft of the job pin; ground model from class-2 returns, the building = the connected cells ≥ 7 ft above ground under the pin, roof planes by sequential RANSAC (0.4 ft), facet outlines from the plane labels (interior lines = plane intersections, outer edges regularised to the building axis), edge types from the geometry (ridge/hip/valley/eave/rake). A draft to check in the editor; 90 s budget.',
  'Accuracy stays UNVERIFIED until scripts/measure-gate.mjs passes the four benchmark roofs.',
].join('\n');

// What the map draws on, by where it opens (src/field/imagery-sources.js): Kentucky 3-inch, Ohio OSIP, or nothing (the
// proxy answers 502 and the page says so). `lidar` tells the view whether the state point cloud covers the job: pitch jobs
// and Measure from the pin stop at the Kentucky line. The `tiles` path and zoom window are the proxy's, whatever the source.
export function imageryDescriptor(center) {
  const src = center ? sourceFor(center.lng, center.lat) : null;
  // ?s=<source> keys the browser cache by source: a roof that moved from a Kentucky no-data tile to Ohio imagery must not
  // keep showing the black tile the browser cached for a day (seen 2026-10-30). The proxy ignores the query.
  return { tiles: `${TILE_PATH}?s=${src ? src.key : 'none'}`, tileSize: 256, attribution: src ? src.attribution : NO_SOURCE_ATTRIBUTION, min_z: MIN_Z, max_z: src ? src.maxZ : MAX_Z, id: src ? src.id : null, lidar: !!(src && src.lidar) };
}
// Where the map opens: the job's own lat/lng; else the area its address geocodes to; else the project's market (Richmond or Lexington) with a notice; else between the two.
export const MARKETS = [
  { match: /richmond/i, lng: -84.2947, lat: 37.7479 },
  { match: /lexington/i, lng: -84.4947, lat: 38.0406 },
];
export const DEFAULT_CENTER = { lng: -84.39, lat: 37.9 };
export function measureCenter(job, project) {
  const lat = job?.lat == null || job.lat === '' ? NaN : Number(job.lat);
  const lng = job?.lng == null || job.lng === '' ? NaN : Number(job.lng);
  if (Number.isFinite(lat) && Number.isFinite(lng)) return { lng, lat, zoom: 20, from: 'job', notice: null };
  if (job?.near) return { lng: job.near.lng, lat: job.near.lat, zoom: 19, from: 'address', notice: NEAR_ADDRESS };
  const m = MARKETS.find(k => k.match.test(String(project?.location_name || '')));
  if (m) return { lng: m.lng, lat: m.lat, zoom: 18, from: 'market', notice: NO_LOCATION };
  return { lng: DEFAULT_CENTER.lng, lat: DEFAULT_CENTER.lat, zoom: 15, from: 'default', notice: NO_LOCATION };
}
// Measure shows no money, so it is gated on jobs, not money (ledger ruling): the page needs 'jobs.view'; every measure
// action needs 'jobs.edit'. Same shape as perform() above, which requires money.edit and must not block a crew lead's save.
export async function performMeasure(ctx, actions) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  const fn = actions[action];
  if (!fn) return { error: 'Unknown action', statusCode: 400 };
  try {
    if (!(await team.can(scopeOf(ctx), 'jobs.edit'))) fail(403, 'Changing a roof measure needs the "jobs.edit" permission. Ask the workspace owner to change your role on Team.');
    return { action, result: await fn(req.query, scopeOf(ctx)) };
  }
  catch (e) { if (e.crm) return { action, error: e.message, statusCode: e.statusCode }; throw e; }
}
// Job geocoding comes from geocodeJob(scope, jobId) in src/field/jobs-org.js (a peer lane). Guarded: when the module or the
// export is absent, or the call fails, the page falls back to the project's market with the notice. Tests swap `geocoder`.
export const measurePageDeps = {
  geocoder: async () => {
    try { const m = await import('../field/jobs-org.js'); return typeof m.geocodeJob === 'function' ? m.geocodeJob : null; }
    catch { return null; }
  },
  lookup: async (address) => (await import('../field/jobs-org.js')).geocodeAddress(address),
};
// The address box on the measure page. An exact match becomes the job's pin; the area alone (BUG-056) is never a pin:
// the map moves there (on_map) so the roof can be picked by hand, and the plain form, which has no map to move, says so.
async function findAddress(b, s) {
  const address = String(b.address || '').trim().slice(0, 300);
  if (!address) fail(400, 'Type an address to look up.');
  let hit;
  try { hit = await measurePageDeps.lookup(address); } catch { fail(502, 'The address lookup is not answering. Try again in a minute, or pan to the roof by hand.'); }
  if (!hit || hit.broad) fail(404, 'No match for that address. Check the street number and town.');
  if (PIN_PRECISIONS.includes(hit.precision)) {
    const pin = await measure.setJobLocation(s, { job_id: b.job_id, lat: hit.lat, lng: hit.lng });
    return { ...pin, address, exact: true };
  }
  if (!b.on_map) fail(409, 'Found only the area of that address, not the exact house. Press Start measure, pan to the roof, then press Set job location.');
  return { job_id: Number(b.job_id), lat: hit.lat, lng: hit.lng, address, exact: false };
}
async function locateJob(s, j) {
  const fn = await measurePageDeps.geocoder();
  if (!fn) return j;
  try {
    const r = await fn(s, j.id, { quiet: true });
    const lat = Number(r?.lat), lng = Number(r?.lng);
    if (r && r.lat != null && r.lng != null && Number.isFinite(lat) && Number.isFinite(lng)) return { ...j, lat, lng };
    const again = (await readJob(s, j.id)).job; // geocodeJob may write the job row and return nothing useful
    const near = Number.isFinite(Number(r?.near?.lat)) && Number.isFinite(Number(r?.near?.lng)) ? { lat: Number(r.near.lat), lng: Number(r.near.lng) } : null;
    return { ...j, lat: numOrNull(again.lat), lng: numOrNull(again.lng), ...(near ? { near } : {}) };
  } catch { return j; }
}
const pickKeys = (b, keys) => Object.fromEntries(keys.filter(k => b[k] !== undefined).map(k => [k, b[k]]));
const fmtInt = n => Math.round(Number(n || 0)).toLocaleString('en-US');
const numOrNull = v => (v == null || v === '' ? null : Number(v));

registerTool('field/measure', async (ctx) => {
  if (!ctx.project) return MEASURE_NO_PROJECT;
  if (!(await team.can(scopeOf(ctx), 'jobs.view'))) return team.denied('jobs.view', 'Roof measure');
  if (ctx.req.query.mode === 'fence' || ctx.req.query.action === 'save-fence') {
    const s = scopeOf(ctx);
    const done = await performMeasure(ctx, { 'save-fence': (b, sc) => saveFence(sc, b) });
    try {
      const fence = await readFence(s, ctx.req.query.job || ctx.req.query.job_id);
      const first = fence.runs[0]?.[0];
      const center = measureCenter(first ? { lng: first[0], lat: first[1] } : fence.job, ctx.project);
      const extra = { fence, center, imagery: imageryDescriptor(center), canEdit: await team.can(s, 'jobs.edit') };
      const back = backTo(ctx, '/field/measure', { job: fence.job.id, mode: 'fence' });
      return finish({ state: 'ok', view: 'field-fence', extra, source: source('Saved job fence measurements') }, done, back, { 'save-fence': 'Fence drawing saved.' });
    } catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  }
  const done = await performMeasure(ctx, {
    'create': async (b, s) => { // JN-287: insurance captured on a measure order/import mirrors into the job's claim record.
      const m = await measure.createMeasure(s, { job_id: b.job_id, source: b.source === 'manual' ? 'manual' : 'draw' });
      try {
        const measureId = m?.id ?? m?.measure_id ?? null;
        if (measureId) {
          const { saveMeasureOrderInsurance, normalizeMeasureInsurance } = await import('../field/jn-measure-insurance.js');
          const saved = await saveMeasureOrderInsurance(s, { measureId, fieldJobId: b.job_id, ...b });
          if (saved) {
            const d = normalizeMeasureInsurance(b);
            const { saveInsurance } = await import('../field/insurance.js');
            await saveInsurance(s, { job_id: b.job_id, carrier: d.carrier_name, claim_number: d.claim_number, date_of_loss: d.date_of_loss, adjuster_name: d.adjuster_name, adjuster_email: d.adjuster_email, adjuster_phone: d.adjuster_phone }).catch(() => {});
          }
        }
      } catch { /* insurance capture never blocks a measure */ }
      return m;
    },
    'save': (b, s) => measure.saveMeasure(s, { id: b.measure_id, revision: b.revision, facets: b.facets, edges: b.edges, imagery_id: b.imagery_id, imagery_date: b.imagery_date, aerial: b.aerial }),
    // r12 BQ-27: the draw page autosaves a draft a moment after every change; Discard drops it.
    'draft': (b, s) => measure.saveDraft(s, { id: b.measure_id, base_revision: b.base_revision, facets: b.facets, edges: b.edges, settings: b.settings }),
    'discard-draft': (b, s) => measure.discardDraft(s, { id: b.measure_id }),
    'manual': (b, s) => measure.setManualTotals(s, { id: b.measure_id, revision: b.revision, totals: pickKeys(b, [...measure.MEASURE_KEYS, 'pitch']) }),
    'finalize': (b, s) => measure.finalizeMeasure(s, { id: b.measure_id, revision: b.revision }),
    'copy': (b, s) => measure.copyMeasure(s, { id: b.measure_id }), // Roofr lane 1: edit a final measure = a new draft copy
    'request-pitch': (b, s) => measure.requestPitch(s, { id: b.measure_id }),
    'auto': (b, s) => measure.requestAuto(s, { job_id: b.job_id }), // 2026-10-30: pin → facets, pitch, edges from LiDAR (job field/measure-auto)
    'set-location': (b, s) => measure.setJobLocation(s, { job_id: b.job_id, lat: b.lat, lng: b.lng }),
    'find-address': findAddress,
  });
  const s = scopeOf(ctx); const qy = ctx.req.query;
  const base = { view: 'field-measure', source: source(MEASURE_SOURCE), computed: MEASURE_COMPUTED };
  const jobId = Number(qy.job || qy.job_id || done.result?.job_id || 0) || null;
  const ros = resolveView(ctx.req.uiPrefs, ctx.req.uiLibraryMode) === 'app' && !qy.format && !ctx.req.headers?.accept?.includes('application/json');
  if (ros && ctx.req.method === 'GET' && !qy.measure && !qy.preview && qy.step !== 'history' && !qy.status && !qy.type && !qy.q) {
    try { return await startMeasurement({ ...s, role: ctx.user.role }, qy, jobId); }
    catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  }
  if (!jobId) {
    const recent = (await listJobs(s, {})).slice(0, 50).map(j => ({ id: j.id, job_code: j.job_code, customer_name: j.customer_name, status: j.status }));
    // Roofr lane 1: the all-jobs Measurements list (filter by status and a job code, address or customer search).
    const filter = { status: ['draft', 'final'].includes(qy.status) ? qy.status : '', type: TYPE_KEYS.includes(qy.type) ? qy.type : '', q: String(qy.q || '').slice(0, 80) };
    const csvQuery = new URLSearchParams({ project: String(ctx.project.id), ...(filter.status ? { status: filter.status } : {}), ...(filter.type ? { type: filter.type } : {}), ...(filter.q ? { q: filter.q } : {}) });
    const all = await measure.listAllMeasures(s, filter);
    return finish({ ...base, state: 'ok', kpis: [{ label: 'Measures', value: all.length }, { label: 'Final', value: all.filter(m => m.status === 'final').length }, { label: 'Drafts', value: all.filter(m => m.status === 'draft').length }], extra: { job: null, recent, all_measures: all, groups: groupByJob(all), types: MEASURE_TYPES, plan_summary: planSummary, no_credits: NO_CREDITS_NOTE, csv_url: `/field/measures.csv?${csvQuery}`, filter, all_limit: measure.ALL_MEASURES_LIMIT } }, done, null, MEASURE_DONE);
  }
  let record, measures, current = null, draft = null;
  try {
    record = await readJob(s, jobId);
    measures = await measure.listMeasures(s, { job_id: jobId });
    const wanted = Number(qy.measure || qy.measure_id || done.result?.measure_id || done.result?.id || 0) || measures.find(r => r.source !== 'plan')?.id || measures[0]?.id || null; // default: newest roof measure; a plan is only shown by the plan page
    if (wanted) current = await measure.readMeasure(s, wanted);
    if (current && current.status !== 'final' && current.source !== 'manual') draft = await measure.readDraft(s, current.id); // r12 BQ-27
  } catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  if (current && Number(current.job_id) !== jobId) return { state: 'error', message: 'Measure not found on this job', statusCode: 404 };
  if (current?.source === 'plan' && ctx.req.method === 'GET') return { state: 'ok', redirect: `/field/plan?measure=${current.id}&project=${ctx.project.id}` }; // a plan measure has no roof editor
  const j = record.job;
  let job = { id: j.id, job_code: j.job_code, customer_name: j.customer_name, address: j.address, lat: numOrNull(j.lat), lng: numOrNull(j.lng), status: j.status };
  if ((job.lat == null || job.lng == null) && ctx.req.method === 'GET') job = await locateJob(s, job);
  const t = current ? current.totals : null;
  const verified = current?.accuracy === 'verified';
  // Lane G (RX-w7-25..27, 29): the report preview page of this job.
  if (qy.preview && ctx.req.method === 'GET') {
    if (!current) return { state: 'error', message: 'This job has no report to preview yet.', statusCode: 404 };
    if (ros && !qy.report && !qy.summary) {
      return { view: 'ros-measure-review', state: 'ok', extra: { job, measure: current, draft, perms: await team.permFlags(s) } };
    }
    const pv = await previewExtra(s, ctx.project.id, { job, measures, current, wantSummary: !!qy.summary });
    return { view: 'field-measure-preview', state: 'ok', source: source(MEASURE_SOURCE), kpis: [{ label: 'Squares', value: t ? t.squares : '—' }, { label: 'Roof area (sq ft)', value: t ? fmtInt(t.area_sqft) : '—' }, { label: 'Reports on this job', value: measures.length }], extra: pv };
  }
  const vm = {
    ...base,
    state: current ? 'ok' : 'empty',
    message: current ? undefined : NO_MEASURE,
    verdict: current ? (verified
      ? { label: 'Verified', tone: 'good', why: 'Passed the benchmark accuracy gate (scripts/measure-gate.mjs).' }
      : { label: 'UNVERIFIED', tone: 'warn', why: 'Not yet checked against the four benchmark roofs (scripts/measure-gate.mjs). The report PDF does not show this.' }) : undefined,
    kpis: [
      { label: 'Squares', value: t ? t.squares : '—' },
      { label: 'Roof area (sq ft)', value: t ? fmtInt(t.area_sqft) : '—' },
      { label: 'Predominant pitch', value: t?.predominant_pitch || '—' },
      { label: 'Facets', value: t ? t.facets : '—' },
    ],
    tables: [
      { title: 'Totals', columns: [{ key: 'key', label: 'Measure' }, { key: 'label', label: 'Name' }, { key: 'value', label: 'Value', align: 'right' }], rows: t ? measure.MEASURE_KEYS.map(k => ({ key: k, label: TOTAL_LABEL[k], value: t[k] ?? 0 })) : [] },
      { title: 'Waste', columns: [{ key: 'pct', label: 'Waste %', align: 'right' }, { key: 'area_sqft', label: 'Sq ft', align: 'right' }, { key: 'squares', label: 'Squares', align: 'right' }, { key: 'note', label: '' }], rows: (t?.waste || []).map(w => ({ pct: w.pct, area_sqft: w.area_sqft, squares: w.squares, note: w.recommended ? 'recommended' : '' })) },
    ],
    extra: {
      job, measures, measure: current, read_only: current?.status === 'final' || (ros && !(await team.can(s, 'jobs.edit'))), draft,
      imagery: imageryDescriptor(measureCenter(job, ctx.project)),
      center: measureCenter(job, ctx.project),
      limits: { pitch_min: measure.PITCH_MIN, pitch_max: measure.PITCH_MAX, snap_ft: SNAP_FT },
      measure_keys: measure.MEASURE_KEYS, edge_types: measure.EDGE_TYPES, sloped_edges: measure.SLOPED_EDGES, labels: TOTAL_LABEL, edge_labels: EDGE_LABEL,
      pitch: current ? { job_id: current.pitch_job_id == null ? null : Number(current.pitch_job_id), state: current.pitch_job?.state || null, note: current.pitch_note || null, error: current.pitch_job?.last_error || null } : null,
      urls: current ? { pdf: `/field/measure/${current.id}.pdf?project=${ctx.project.id}`, csv: `/field/measure/${current.id}.csv?project=${ctx.project.id}` } : null,
      preview_url: current ? `/field/measure?project=${ctx.project.id}&job=${jobId}&measure=${current.id}&preview=1` : null, maps_url: mapsUrl({ lat: job.lat, lng: job.lng, address: job.address }), pitch_rows: current ? pitchRows(current.facets) : [], tips: EDITOR_TIPS,
    },
  };
  const keep = { job: String(jobId) };
  const mid = done.result?.measure_id || done.result?.id || current?.id; // set-location's result has no id: stay on the open measure
  if (mid) keep.measure = String(mid);
  if (ros && (done.action === 'finalize' || (done.action === 'manual' && qy.review === '1'))) keep.preview = '1';
  return finish(vm, done, done.action ? backTo(ctx, '/field/measure', keep) : null, MEASURE_DONE);
}, { cost: 'local' });

// ---------- proposals (Roofr plan 3) ----------
// Proposals are money: the pages need money.view and every write needs money.edit (migration 096, src/field/team.js).
// Lane B RF-12: the proposal page sends by email (gated workspace switch) or by text (CRM_TWILIO_ENABLED + Twilio connection); "Copy link" stays.
const PROPOSAL_DONE = {
  'create-proposal': 'Proposal drafted.', 'create-job': 'Job created and selected.', 'update-proposal': 'Saved and repriced.', 'send-proposal': 'Ready to share: copy the link below.',
  'create-change-order': 'Change order drafted.', 'edit-change-order': 'Change order saved.', 'send-change-order': 'Change order ready to share: copy its link below (shown once).', 'proposal-link': 'New customer link made: copy it below (shown once). Earlier links still work.', 'co-link': 'New change-order link made: copy it below (shown once). Earlier links still work.', 'retry-pdf': 'Signed PDF written.',
  'add-attachment': 'PDF attached. It is added to the proposal PDF when you make it ready to share.', 'remove-attachment': 'Attachment removed.', 'set-attachment-pages': 'Pages saved.', 'save-as-template': 'Saved as a new template.', // r12 BQ-28
  // Lane B (Roofr re-audit RF-05 / RF-12)
  'add-option': 'Option added and priced.', 'duplicate-option': 'Option duplicated and priced.', 'remove-option': 'Option removed.', 'add-upgrade': 'Upgrade added.', 'remove-upgrade': 'Upgrade removed.',
  // Roofr lane H (proposal lists, builder layout)
  'delete-proposal': 'Draft proposal deleted.', 'trash-proposal': 'Proposal moved to the trash.', 'restore-proposal': 'Proposal restored.', 'purge-proposal': 'Proposal permanently deleted.', 'copy-proposal': 'Copy drafted. You are looking at the new draft.', 'mark-outcome': 'Saved.', 'save-layout': 'Layout saved.', 'save-customer': 'Customer details saved.', 'snapshot-pdf': 'PDF snapshot saved. It is listed under Snapshots below.', 'ai-page': 'AI draft is in the editor — review it, then Save page.',
  'send-email': 'Emailed (queued; the delivery state is in the timeline below).', 'preview-email': 'Preview below. Nothing was sent.', 'email-change-order': 'Change order emailed (queued; nothing goes out while Outbound email is off in Settings).', 'send-text': 'Text drafted for the customer (the delivery state is in the timeline below).',
};
const usdR3 = c => (c == null ? '—' : fieldStore.money(c));
// team.guard (PR #83): requirePerm first, then the handler; a refusal is a 403 crm error that perform() turns into a flash.
const moneyEdit = fn => teamStore.guard('money.edit', fn, 'Changing proposals');
const moneyGate = async (ctx, what) => ((await teamStore.can(scopeOf(ctx), 'money.view')) ? null : teamStore.denied('money.view', what));

registerTool('field/proposals', async (ctx) => {
  if (!ctx.project) return noProject;
  const gate = await moneyGate(ctx, 'Proposals'); if (gate) return gate;
  // Roofr L3 (RX-w3-14): the picker's server-side search. Starting a proposal needs money.edit, so the search does too; at
  // least 2 characters, at most 20 jobs of this workspace and project, no money in a row.
  if (ctx.req.method === 'GET' && ctx.req.query.job_search !== undefined) {
    if (!(await teamStore.can(scopeOf(ctx), 'money.edit'))) return teamStore.denied('money.edit', 'Finding a job for a proposal');
    return { state: 'ok', view: 'field-proposals', source: source('RankHub jobs (own records)'), extra: { job_matches: await jobPicker.searchJobsForPicker(scopeOf(ctx), ctx.req.query.job_search) } };
  }
  const done = await perform(ctx, {
    // Roofr L3 (RX-w3-14): "New job" inside the picker is the board's create path (createJobTx) behind jobs.edit; the proposal itself still needs money.edit.
    'create-job': moneyEdit((b, s) => jobPicker.createJobFromPicker(s, { ...b, creation_source: creationSourceForCall(ctx.req, b.creation_source) })), // RX-w1-15
    'create-proposal': moneyEdit((b, s) => proposalStore.createProposal(s, b)),
    'delete-proposal': moneyEdit((b, s) => proposalStore.deleteDraftProposal(s, b)),
    'trash-proposal': moneyEdit((b, s) => listStore.trashProposal(s, b)), // 915: drafts go straight in; a sent/signed one needs the void confirm
    'copy-proposal': moneyEdit((b, s) => listStore.copyProposal(s, { id: b.id })),
    'mark-outcome': moneyEdit((b, s) => listStore.setOutcome(s, b)),
  });
  const s = scopeOf(ctx); const qy = ctx.req.query;
  const jobId = Number(qy.job || 0) || null;
  const status = proposalStore.STATUSES.includes(qy.status) ? qy.status : '';
  const [list, jobs, tpls, measures, page] = await Promise.all([
    proposalStore.listProposals(s, { job_id: jobId, status }),
    fieldStore.listJobs(s, {}),
    templateStore.listProposalTemplates(s, { active: true }),
    jobId ? measureStore.listMeasures(s, { job_id: jobId }).catch(e => { if (e.crm) return []; throw e; }) : [],
    listStore.listPage(s, qy), // Roofr lane H: search, groups, sort, job value, history (the cards / table the page shows)
  ]);
  const chosenTotal = p => proposalStore.signedTotal(p) ?? 0; // Lane B: every chosen option plus the ticked upgrades
  const quoteFollowupPolicy = await attachQuoteFollowupStatuses(s, page.cards);
  const signed = list.filter(p => p.status === 'signed');
  const cell = o => (!o ? '' : !o.ready ? 'incomplete' : usdR3(o.total_cents));
  const vm = {
    state: 'ok', view: 'field-proposals',
    // Field look (2026-11-01, Roofr pattern): the head is the title, one tab per status group with its count, and the
    // New proposal pill (scrolls to the form). The link row the list partial used to draw under the search is gone.
    head: { title: 'Proposals', tabs: listStore.proposalHeadTabs({ pid: ctx.project.id, query: page.query, job: jobId, counts: page.counts }), actions: [{ label: 'New proposal', href: '#new-proposal', primary: true }, { label: 'Trash', href: `/field/proposal-trash?project=${ctx.project.id}` }] },
    kpis: [
      { label: 'Drafts', value: list.filter(p => p.status === 'draft').length },
      { label: 'Out for signature', value: list.filter(p => ['sent', 'viewed'].includes(p.status)).length },
      { label: 'Signed', value: signed.length },
      { label: 'Signed value', value: usdR3(signed.reduce((a, p) => a + chosenTotal(p), 0)) },
    ],
    source: source('RankHub proposals (own records)'),
    tables: [{ title: 'Proposals', columns: [{ key: 'number', label: 'Number' }, { key: 'job_code', label: 'Job' }, { key: 'customer', label: 'Customer' }, { key: 'status', label: 'Status' }, { key: 'good', label: 'Good', align: 'right' }, { key: 'better', label: 'Better', align: 'right' }, { key: 'best', label: 'Best', align: 'right' }, { key: 'chosen', label: 'Chosen' }, { key: 'updated', label: 'Updated (ET)' }],
      rows: list.map(p => { const by = Object.fromEntries(p.options.map(o => [o.key, o])); return { id: p.id, number: p.number || `draft #${p.id}`, job_code: p.job.job_code, customer: p.job.customer_name, status: p.status, good: cell(by.good), better: cell(by.better), best: cell(by.best), chosen: p.chosen_option ? (by[p.chosen_option]?.label || p.chosen_option) : '', updated: fieldStore.businessTime(p.updated_at) }; }), rowActions: false }],
    extra: { page, quoteFollowupPolicy, groups: listStore.GROUPS, sort_labels: listStore.SORT_LABELS, proposals: list, jobs: jobs.map(j => ({ id: Number(j.id), job_code: j.job_code, customer_name: j.customer_name || '', status: j.status })), templates: tpls.map(t => ({ id: Number(t.id), name: t.name, roof_kind: t.roof_kind, no_cost_count: Number(t.no_cost_count || 0) })), measures, job: jobId, status, default_tax_bp: await proposalStore.defaultTaxBp(null, s), drive_note: proposalStore.DRIVE_NOTE, perms: await teamStore.permFlags(s) },
  };
  const back = done.action === 'create-job' && done.result ? backTo(ctx, '/field/proposals', { job: String(done.result.id) }) : ['create-proposal', 'copy-proposal'].includes(done.action) && done.result ? backTo(ctx, '/field/proposal', { id: String(done.result.id) }) : backTo(ctx, '/field/proposals', jobId ? { job: String(jobId) } : {});
  return finish(vm, done, done.action ? back : null, PROPOSAL_DONE);
}, { cost: 'local' });

registerTool('field/proposal', async (ctx) => {
  if (!ctx.project) return noProject;
  const gate = await moneyGate(ctx, 'This proposal'); if (gate) return gate;
  // Roofr RX-w8-01: the co-signer card's contact search. Choosing a co-signer edits the proposal, so it needs money.edit.
  if (ctx.req.method === 'GET' && ctx.req.query.cosigner_search !== undefined) {
    if (!(await teamStore.can(scopeOf(ctx), 'money.edit'))) return teamStore.denied('money.edit', 'Finding a co-signer');
    return { state: 'ok', view: 'field-proposal', source: source('RankHub CRM contacts'), extra: { cosigner_matches: await proposalStore.searchCosigners(scopeOf(ctx), ctx.req.query.cosigner_search) } };
  }
  const done = await perform(ctx, {
    'update-proposal': moneyEdit((b, s) => proposalStore.updateProposal(s, b)),
    'send-proposal': moneyEdit((b, s) => proposalStore.sendProposal(s, b)),
    'create-change-order': moneyEdit((b, s) => proposalStore.createChangeOrder(s, b)),
    'edit-change-order': moneyEdit((b, s) => coBuilder.editChangeOrder(s, { ...b, id: b.co_id })), // RX-w3-19: draft only; shared or signed is 409
    'send-change-order': moneyEdit((b, s) => proposalStore.sendChangeOrder(s, { id: b.co_id })),
    'email-change-order': moneyEdit(async (b, s) => (await import('../field/doc-send.js')).emailChangeOrder(s, b)), // Roofr L5: the #594 Change order email, sent only on this click
    'proposal-link': moneyEdit((b, s) => proposalStore.proposalLink(s, { id: b.proposal_id || b.id })),
    'co-link': moneyEdit((b, s) => proposalStore.changeOrderLink(s, { id: b.co_id })),
    'retry-pdf': moneyEdit((b, s) => proposalStore.retrySignedPdf(s, b)),
    // r12 BQ-28: PDF attachments (multipart file field "attachment", or base64 "data" + "filename" over JSON) and save as template.
    'add-attachment': moneyEdit((b, s) => proposalStore.addAttachment(s, b)),
    'remove-attachment': moneyEdit((b, s) => proposalStore.removeAttachment(s, b)),
    'set-attachment-pages': moneyEdit((b, s) => proposalStore.setAttachmentPages(s, b)), // L3 (RX-w8-10): pages of an attached PDF left out
    'save-as-template': moneyEdit((b, s) => proposalStore.saveAsTemplate(s, b)),
    // Lane B: options and upgrades (RF-05), send by email or text (RF-12).
    // Roofr lane H: won / lost by hand, copy, layout, customer, PDF snapshot.
    'mark-outcome': moneyEdit((b, s) => listStore.setOutcome(s, b)),
    // Proposal Trash (915): trash from the detail page too; restore / delete permanently ride along so a
    // trashed proposal opened from the Trash view can be acted on in place.
    'trash-proposal': moneyEdit((b, s) => listStore.trashProposal(s, b)),
    'restore-proposal': moneyEdit((b, s) => listStore.restoreProposal(s, b)),
    'purge-proposal': moneyEdit((b, s) => listStore.purgeProposal(s, b)),
    'copy-proposal': moneyEdit((b, s) => listStore.copyProposal(s, { id: b.id })),
    'save-layout': moneyEdit((b, s) => listStore.saveLayout(s, b)),
    // Proposal Designer (2026-12-14): AI drafts a text page into the editor (never saved or sent by the AI),
    // and the editor's live preview renders the same rich-text subset the customer page and PDF use.
    'ai-page': moneyEdit(async (b, s) => {
      if (!aiDraftDeps.configured()) fail(503, 'AI is not set up for this workspace yet.');
      await proposalStore.readProposal(s, b.id); // scope check: the draft is for a proposal of this workspace
      const prompt = designer.buildAiPagePrompt({ topicKey: b.ai_topic, instruction: b.ai_instruction });
      if (!prompt) fail(400, 'Pick a topic or write what the page should say.');
      const out = await aiDraftDeps.call({ system: prompt.system, content: prompt.content, maxTokens: 1200 });
      return { section_id: String(b.section_id || ''), content: designer.cleanAiPage(out.text), topic_label: prompt.topic_label };
    }),
    'rich-preview': moneyEdit(async (b) => ({ html: richToHtml(String(b.content || '').slice(0, 8000)) })),
    'save-customer': moneyEdit((b, s) => listStore.updateCustomer(s, b)),
    'snapshot-pdf': moneyEdit((b, s) => listStore.snapshotVersion(s, b)),
    'add-option': moneyEdit((b, s) => proposalStore.addOption(s, b)),
    'duplicate-option': moneyEdit((b, s) => proposalStore.duplicateOption(s, b)),
    'remove-option': moneyEdit((b, s) => proposalStore.removeOption(s, b)),
    'add-upgrade': moneyEdit((b, s) => proposalStore.addUpgrade(s, b)),
    'remove-upgrade': moneyEdit((b, s) => proposalStore.removeUpgrade(s, b)),
    'send-email': moneyEdit((b, s) => proposalStore.deliverProposal(s, { ...b, channel: 'email' })),
    'preview-email': moneyEdit((b, s) => proposalStore.deliverProposal(s, { ...b, channel: 'email', preview: '1' })), // RX-w8-32: the final subject, message, recipients and files; nothing is queued or made ready
    'send-text': moneyEdit((b, s) => proposalStore.deliverProposal(s, { ...b, channel: 'sms' })),
    'preview-text': moneyEdit((b, s) => proposalStore.deliverProposal(s, { ...b, channel: 'sms', preview: '1' })), // RX-w8-33: the exact text; nothing is drafted or made ready
  });
  const s = scopeOf(ctx); const qy = ctx.req.query;
  const id = Number(qy.id || qy.proposal_id || 0) || null;
  if (!id) return finish({ state: 'ok', view: 'field-proposal', source: source('RankHub proposals (own records)'), extra: { p: null, recent: (await proposalStore.listProposals(s, {})).slice(0, 50) } }, done, null, PROPOSAL_DONE);
  let p;
  try { p = await proposalStore.readProposal(s, id); } catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  // Photos are the camera lane's module (not on main when this was written): null means "not available yet" and the
  // editor says so. listPhotos is only called when that module exports it.
  const photos = await import('../field/photos.js').catch(() => null);
  let jobPhotos = null;
  if (photos?.listPhotos) { try { jobPhotos = (await photos.listPhotos(s, { job_id: p.job.id, limit: 60 }))?.items || []; } catch { jobPhotos = null; } }
  // Roofr lane 1: a draft proposal can switch to any other measure on its job.
  const jobMeasures = p.status === 'draft' ? (await measureStore.listMeasures(s, { job_id: p.job.id }).catch(e => { if (e.crm) return []; throw e; })).filter(m => m.source !== 'plan') : [];
  const chosenTotal = ['signed', 'partially_signed'].includes(p.status) ? proposalStore.signedTotal(p) : null;
  const chosen = chosenTotal == null ? null : { key: p.chosen_option, keys: p.chosen_options, total_cents: chosenTotal, label: p.chosen_options.map(k => p.options.find(o => o.key === k)?.label || k).join(' + ') };
  // Lane B: every email / text sent and the delivery timeline (RF-12); which channels the customer can be reached on.
  const sends = p.status === 'draft' ? [] : await proposalStore.listSends(s, p.id);
  const [history, versions, quoteChangeRequests] = await Promise.all([
    listStore.historyOf(s, p.id), listStore.listVersions(s, p.id), listQuoteChangeRequests(s, p.id),
  ]); // Roofr lane H
  // RX-w3-19: every draft change order as the builder shows it (sections, lines, tax, totals), and the catalog picker when one is open.
  const coDrafts = (await teamStore.can(s, 'money.edit')) ? await Promise.all(p.change_orders.filter(c => c.status === 'draft').map(c => proposalStore.readChangeOrder(s, c.id))) : [];
  const coPickId = Number(qy.co_pick || 0) || null;
  const coPicker = coPickId && coDrafts.some(c => c.id === coPickId) ? await coBuilder.pickerFor(s, qy, p.job.id).catch(() => null) : null;
  const coDialog = p.status === 'signed' ? await dialogChoices(s, 'change_order', { jobId: p.job.id }).catch(() => null) : null;
  const emailDialog = ['draft', 'sent', 'viewed', 'partially_signed'].includes(p.status) ? await dialogChoices(s, 'proposal', { jobId: p.job.id }).catch(() => null) : null; // RX-w8-32
  const textDialog = ['draft', 'sent', 'viewed', 'partially_signed'].includes(p.status) ? await textDialogChoices(s).catch(() => null) : null; // RX-w8-33
  const vm = {
    state: 'ok', view: 'field-proposal',
    kpis: [
      { label: 'Status', value: p.status },
      ...p.options.map(o => ({ label: o.label, value: o.ready ? usdR3(o.total_cents) : 'incomplete', sub: o.ready ? (o.margin_bp == null ? (o.pricing === 'per_sq' ? `${usdR3(o.per_sq_cents)}/sq x ${o.per_sq_squares} sq` : 'no cost') : `margin ${(o.margin_bp / 100).toFixed(1)}%`) : (o.incomplete || []).join(', ') })),
      { label: 'Signed', value: chosen ? usdR3(chosen.total_cents) : '—' },
    ],
    source: source('RankHub proposals (own records)'),
    extra: { builder: builderProgress(p), is_owner: ctx.user.role === 'owner', measure_chips: measureChips(p.measure_totals, catalog.MEASURE_LABELS), cover_preview: coverPreview(p.cover_layout, p.cover_title), quoteChangeRequests, profit_default: await getProfile(s.workspaceId).catch(() => null), p, chosen, sends, history, versions, related: listStore.relatedLinks(p, ctx.project.id), profit: p.options.map(o => ({ key: o.key, label: o.label, ...listStore.profitCard(o) })), layout: { sections: p.sections, cover_layouts: sections.COVER_LAYOUTS, addable: sections.addableTypes(p.sections), type_labels: sections.TYPE_LABELS, tag_groups: templateStore.TAG_GROUPS, pills: sections.PILLS }, outcome_ok: listStore.canMark(p), send_channels: proposalStore.sendChannels(p), sms_on: await proposalStore.smsConfigured(s), sms_off_detail: proposalStore.SMS_OFF_DETAIL, timeline: proposalStore.deliveryTimeline(p, sends), replace_confirm: proposalStore.REPLACE_CONFIRM, measure_keys: templateStore.PREVIEW_KEYS, measure_labels: catalog.MEASURE_LABELS, max_options: proposalStore.MAX_OPTIONS, max_upgrades: proposalStore.MAX_UPGRADES, job_photos: jobPhotos, job_measures: jobMeasures, attachments: await proposalStore.listAttachments(s, p.id), max_attachments: proposalStore.MAX_ATTACHMENTS, max_attachment_mb: proposalStore.MAX_ATTACHMENT_BYTES / 1048576, new_links: ['send-proposal', 'proposal-link', 'send-change-order', 'co-link'].includes(done.action) && done.result?.public_path ? { action: done.action, co_id: done.action.includes('change') || done.action === 'co-link' ? Number(done.result.id) : null, url: `${appConfig.appUrl}${done.result.public_path}` } : null, today: fieldStore.businessDay().date, drive_note: proposalStore.DRIVE_NOTE, perms: await teamStore.permFlags(s), co_dialog: coDialog, co_drafts: coDrafts, co_pick: coPickId, co_picker: coPicker, co_presets: ['Added work', 'Removed work'], email_preview_co: Number(qy.co_id || 0), email_dialog: emailDialog, email_preview: ['send-email', 'preview-email', 'email-change-order'].includes(done.action) && !done.statusCode && done.result?.preview ? done.result : null, text_dialog: textDialog, text_preview: ['send-text', 'preview-text'].includes(done.action) && !done.statusCode && done.result?.preview ? done.result : null,
      design: { page_choices: designer.PAGE_CHOICES, page_blurbs: designer.PAGE_BLURBS, ai_topics: designer.AI_PAGE_TOPICS, ai_configured: aiDraftDeps.configured() },
      ai_page: done.action === 'ai-page' && !done.statusCode ? done.result : null,
      design_edit: String(qy.edit || (done.action === 'ai-page' && done.result ? done.result.section_id : '') || ''),
      design_view: qy.view === 'design' || done.action === 'ai-page' },
  };
  if (vm.extra.design_view) vm.view = 'field-proposal-design';
  const oneTime = ['send-proposal', 'proposal-link', 'send-change-order', 'co-link', 'preview-email', 'preview-text', 'ai-page', 'rich-preview'].includes(done.action) && !done.statusCode || (['send-email', 'email-change-order'].includes(done.action) && !done.statusCode && done.result?.preview === true); // the link is in the response, shown once: no redirect
  // 915: a proposal that just went into the trash (or was permanently deleted) leaves the detail page for the list.
  if (['trash-proposal', 'purge-proposal'].includes(done.action) && !done.statusCode) return finish(vm, done, backTo(ctx, '/field/proposals', {}), PROPOSAL_DONE);
  return finish(vm, done, done.action && !oneTime ? backTo(ctx, '/field/proposal', { id: String(done.action === 'copy-proposal' && done.result ? done.result.id : id), ...((ctx.req.body?.view === 'design' || qy.view === 'design') ? { view: 'design' } : {}) }) : null, PROPOSAL_DONE);
}, { cost: 'local' });

// Proposal Trash (915, Dec 20 2026): the per-project trash view for proposals — what was trashed, when,
// and the day each one is permanently deleted (its own trash date + 30 days). Restore brings a proposal
// back (a voided one stays voided); Delete permanently is owner-only, both through proposal-lists.
registerTool('field/proposal-trash', async (ctx) => {
  if (!ctx.project) return noProject;
  const gate = await moneyGate(ctx, 'The proposal trash'); if (gate) return gate;
  const done = await perform(ctx, {
    'restore-proposal': moneyEdit((b, s) => listStore.restoreProposal(s, b)),
    'purge-proposal': moneyEdit((b, s) => listStore.purgeProposal(s, b)),
  });
  const s = scopeOf(ctx);
  const proposals = await listStore.listProposalTrash(s);
  const vm = {
    state: 'ok', view: 'field-proposal-trash',
    head: { title: 'Proposal trash', actions: [{ label: 'Proposals', href: `/field/proposals?project=${ctx.project.id}` }] },
    kpis: [{ label: 'In the trash', value: proposals.length }],
    source: source('RankHub proposals (own records)'),
    extra: { proposals, is_owner: ctx.user.role === 'owner', perms: await teamStore.permFlags(s) },
  };
  return finish(vm, done, done.action ? backTo(ctx, '/field/proposal-trash') : null, PROPOSAL_DONE);
}, { cost: 'local' });

// ---------- material order (Roofr plan 3, contracts §8) ----------
// The signed option's material lines grouped by supplier. Read-only: no supplier API, no live pricing, no "Order now".
registerTool('field/order', async (ctx) => {
  if (!ctx.project) return noProject;
  const gate = await moneyGate(ctx, 'The material order'); if (gate) return gate;
  // r11 BUG-052 + BQ-29: the order as a record. POSTs (money.edit, checked in perform): start-order, save-lines, set-order-status.
  const qy0 = ctx.req.query;
  const done = await perform(ctx, {
    'start-order': (b, sc) => orderStore.startOrder(sc, { proposal_id: b.proposal || b.proposal_id }),
    'save-lines': (b, sc) => orderStore.saveOrderLines(sc, { ...b, proposal_id: b.proposal || b.proposal_id, order_id: b.order || b.order_id }),
    'set-order-status': (b, sc) => orderStore.setOrderStatus(sc, { ...b, proposal_id: b.proposal || b.proposal_id, order_id: b.order || b.order_id }),
  });
  const s = scopeOf(ctx); const id = Number(qy0.proposal || qy0.proposal_id || 0) || null;
  const orderId = Number(qy0.order || qy0.order_id || 0) || null;
  const jobId = Number(qy0.job || qy0.job_id || 0) || null;
  const canEdit = await teamStore.can(s, 'money.edit');
  const WORDS = { 'start-order': 'Order record started. Quantities are editable while it is a draft.', 'save-lines': 'Quantities saved.', 'set-order-status': 'Order status saved.' };
  if (!id && orderId) { // Roofr lane 2: an order that has no proposal
    let order;
    try { order = await orderStore.orderForRecord(s, orderId); } catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
    const vm = {
      state: 'ok', view: 'field-order',
      kpis: [{ label: 'Status', value: order.record.status }, { label: 'Items', value: order.totals.items }, { label: 'Known cost', value: usdR3(order.totals.known_cents) }, { label: 'Items without a cost', value: order.totals.unknown_items }],
      source: source('RankHub material orders (own records)'),
      tables: [{ title: `Material order ${order.proposal.number}`, columns: orderStore.ORDER_COLUMNS, rows: orderStore.orderRows(order), rowActions: false }],
      extra: { order, order_id: orderId, statuses: orderStore.ORDER_STATUSES, supplier_drafts: orderStore.supplierEmailDrafts(order), can_edit: canEdit },
    };
    return finish(vm, done, done.action ? backTo(ctx, '/field/order', { order: String(orderId) }) : null, WORDS);
  }
  if (!id && jobId) { // the job's own orders + a place to start one
    let orders; let measures = [];
    try { orders = await orderStore.listJobOrders(s, jobId); measures = await measureStore.listMeasures(s, { job_id: jobId }); } catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
    return finish({ state: 'ok', view: 'field-order', kpis: [{ label: 'Orders on this job', value: orders.length }], source: source('RankHub material orders (own records)'), extra: { order: null, job_start: { job_id: jobId, orders, measures }, can_edit: canEdit } }, done, null, WORDS);
  }
  if (!id) return { state: 'empty', view: 'field-order', message: 'Open a signed proposal and use its Material order link.', source: source('RankHub proposals (own records)'), extra: { order: null } };
  let order;
  try { order = await orderStore.orderFor(s, id); } catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  const vm = {
    state: 'ok', view: 'field-order',
    kpis: [{ label: 'Items', value: order.totals.items }, { label: 'Suppliers', value: order.groups.length }, { label: 'Known cost', value: usdR3(order.totals.known_cents) }, { label: 'Items without a cost', value: order.totals.unknown_items }],
    source: source('RankHub proposals (own records; catalog costs at send time)'),
    tables: [{ title: `Material order — ${order.proposal.number} (${order.proposal.option_label})`, columns: orderStore.ORDER_COLUMNS, rows: orderStore.orderRows(order), rowActions: false }],
    extra: { order, proposal_id: id, drive_note: proposalStore.DRIVE_NOTE, statuses: orderStore.ORDER_STATUSES, supplier_drafts: orderStore.supplierEmailDrafts(order), can_edit: canEdit },
  };
  return finish(vm, done, done.action ? backTo(ctx, '/field/order', { proposal: String(id) }) : null, WORDS);
}, { cost: 'local' });
