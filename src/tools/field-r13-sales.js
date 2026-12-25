// src/tools/field-r13-sales.js — round 13, track 5 (Roofr sales and estimating, 2026-10-06). Wraps the Roofr pages that
// src/tools/field-roofr.js registers (catalog, order, measure, proposal, proposals) the same way doc-signing wraps the job
// page: GET renders the original page and adds this track's data to vm.extra; a POST whose action belongs to this track
// runs here (permission checked first, like perform()), then the original page renders as a GET with the flash and the
// redirect. Every other request goes to the original handler untouched. Loaded from src/tools/index.js after field-roofr.
import { currentContext } from '../context.js';
import { priceHint, showPrices } from '../simple/prices.js';
import * as team from '../field/team.js';
import * as catalog from '../field/catalog.js';
import * as suppliers from '../field/suppliers.js'; // RX-w4-28
import * as orders from '../field/order.js';
import * as measure from '../field/measure.js';
import * as proposals from '../field/proposals.js';
import * as ai from '../field/proposal-ai.js';
import { listProposalTemplates } from '../field/templates.js';
import { TOTAL_LABEL, REPORT_PAGES, REPORT_PAGE_LABEL } from '../field/pdf.js';

const scopeOf = ctx => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id, role: ctx.user.role });
const asGet = (ctx) => ({ ...ctx, req: Object.create(ctx.req, { method: { value: 'GET', enumerable: true } }) });
const backTo = (ctx, path, extra = {}) => `${path}?${new URLSearchParams({ project: String(ctx.project.id), ...extra, saved: String(ctx.req.query.action || '1') })}`;

// One wrapper for the five pages. spec: { actions: { name: { perm, run(body, scope, ctx), back(ctx, result) } }, words, augment(vm, ctx, done) }.
export function extendTool({ registerTool, getTool }, key, spec) {
  const orig = getTool(key);
  if (!orig) return false;
  registerTool(key, async (ctx) => {
    const action = ctx.req.method === 'POST' ? String(ctx.req.query.action || '') : '';
    const mine = action ? spec.actions?.[action] : null;
    if (!mine) {
      const vm = await orig.handler(ctx);
      if (action && spec.after) await spec.after(vm, ctx, action);
      if (vm && ctx.project && vm.state !== 'error' && !vm.denied && spec.augment) await spec.augment(vm, ctx, {});
      return vm;
    }
    const gate = await orig.handler(asGet(ctx)); // project, view permission and record gates of the original page
    if (!ctx.project || !gate || gate.denied || gate.state === 'error' || (gate.statusCode && gate.statusCode >= 400)) return gate;
    let done;
    try {
      if (!(await team.can(scopeOf(ctx), mine.perm))) throw Object.assign(new Error(`This needs the "${mine.perm}" permission. Ask the workspace owner to change your role on Team.`), { crm: true, statusCode: 403 });
      done = { action, result: await mine.run(ctx.req.query, scopeOf(ctx), ctx) };
    } catch (e) { if (!e.crm) throw e; done = { action, error: e.message, statusCode: e.statusCode }; }
    const vm = done.error ? gate : await orig.handler(asGet(ctx));
    if (spec.augment) await spec.augment(vm, ctx, done);
    if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; delete vm.redirect; }
    else { vm.result = done.result; vm.flash = spec.words?.[action] || 'Saved.'; const b = mine.back ? mine.back(ctx, done.result) : null; if (b) vm.redirect = b; else delete vm.redirect; }
    return vm;
  }, orig.meta);
  return true;
}

// ---------- catalog: named tax rates, item taxes, category default suppliers, CSV file upload with mapping ----------
const CATALOG = {
  words: { 'tax-rate-save': 'Tax rate saved.', 'tax-rate-archive': 'Tax rate archived.', 'item-taxes': 'Named tax rates saved for this item.', 'supplier-default': 'Default supplier saved.', 'supplier-save': 'Supplier saved.', 'supplier-archive': 'Supplier updated.', 'branch-add': 'Branch added.', 'branch-remove': 'Branch removed.', 'csv-map': 'Columns read. Map them, then Preview.', 'csv-map-preview': 'Preview ready. Nothing was saved yet.', 'csv-map-apply': 'Import applied.' },
  actions: {
    'tax-rate-save': { perm: 'money.edit', run: (b, s) => catalog.saveTaxRate(s, b), back: ctx => backTo(ctx, '/field/catalog') },
    'tax-rate-archive': { perm: 'money.edit', run: (b, s) => catalog.archiveTaxRate(s, { tax_rate_id: b.tax_rate_id, restore: b.restore === '1' }), back: ctx => backTo(ctx, '/field/catalog') },
    'item-taxes': { perm: 'money.edit', run: (b, s) => catalog.setItemTaxRates(s, { item_id: b.item_id, tax_rate_ids: b.tax_rate_id ?? b.tax_rate_ids ?? [] }), back: (ctx, r) => backTo(ctx, '/field/catalog', { item: String(r.id) }) },
    'supplier-default': { perm: 'money.edit', run: (b, s) => catalog.setSupplierDefault(s, b), back: ctx => backTo(ctx, '/field/catalog') },
    // RX-w4-28: supplier records with an account number and pickup branches
    'supplier-save': { perm: 'money.edit', run: (b, s) => suppliers.saveSupplier(s, b), back: ctx => backTo(ctx, '/field/catalog') },
    'supplier-archive': { perm: 'money.edit', run: (b, s) => suppliers.archiveSupplier(s, { supplier_id: b.supplier_id, restore: b.restore === '1' }), back: ctx => backTo(ctx, '/field/catalog') },
    'branch-add': { perm: 'money.edit', run: (b, s) => suppliers.addBranch(s, b), back: ctx => backTo(ctx, '/field/catalog') },
    'branch-remove': { perm: 'money.edit', run: (b, s) => suppliers.removeBranch(s, b), back: ctx => backTo(ctx, '/field/catalog') },
    'csv-map': { perm: 'money.edit', run: (b) => { const text = catalog.csvTextOf(b); return { ...catalog.csvMapping(text), csv: text }; } },
    'csv-map-preview': { perm: 'money.edit', run: (b, s) => catalog.importCatalogCsv(s, { text: catalog.remapCsv(b.csv, mappingOf(b)), apply: false }) },
    'csv-map-apply': { perm: 'money.edit', run: (b, s) => catalog.importCatalogCsv(s, { text: catalog.remapCsv(b.csv, mappingOf(b)), apply: true }), back: ctx => backTo(ctx, '/field/catalog') },
  },
  async augment(vm, ctx, done) {
    const s = scopeOf(ctx);
    const x = vm.extra || (vm.extra = {});
    x.tax_rates = await catalog.listTaxRates(s);
    x.supplier_defaults = await catalog.listSupplierDefaults(s);
    x.suppliers = await suppliers.listSuppliers(s, { archived: true });
    x.categories = [...new Set((x.items || []).map(i => i.category).filter(Boolean))].sort();
    const t = vm.tables?.[0];
    if (t && !t.columns.some(c => c.key === 'category')) {
      const byId = new Map((x.items || []).map(i => [i.id, i]));
      t.columns.splice(t.columns.length - 1, 0, { key: 'category', label: 'Category' }, { key: 'taxes', label: 'Named taxes' });
      for (const r of t.rows) { const it = byId.get(r.id); r.category = it?.category || ''; r.taxes = (it?.tax_rates || []).map(tr => `${tr.name} ${(tr.rate_bp / 100).toFixed(2)}%`).join(', '); }
    }
    if (x.editing) x.editing_tax_ids = ((await catalog.itemTaxRates(s, [x.editing.id])).get(x.editing.id) || []).map(t => t.id);
    if (done.action === 'csv-map' && !done.error) x.csv_mapping = done.result;
    if (['csv-map-preview', 'csv-map-apply'].includes(done.action)) {
      const text = String(ctx.req.query.csv || '');
      try { x.csv_mapping = { ...catalog.csvMapping(text), csv: text, suggest: catalog.csvMapping(text).headers.map((_, i) => String(mappingOf(ctx.req.query)[i] || '')) }; } catch { /* the error flash says why */ }
      if (done.action === 'csv-map-preview' && !done.error) x.map_report = done.result;
    }
    x.csv_target_columns = catalog.CSV_COLUMNS;
  },
};
function mappingOf(b) {
  const out = {};
  for (const [k, v] of Object.entries(b || {})) { const m = /^map_(\d{1,3})$/.exec(k); if (m) out[Number(m[1])] = Array.isArray(v) ? v[v.length - 1] : v; }
  if (b && typeof b.mapping === 'object' && b.mapping) Object.assign(out, b.mapping);
  return out;
}

// ---------- material order: templates scaled by squares ----------
const ORDER = {
  words: { 'save-order-template': 'Saved as a material order template.', 'start-from-template': 'Order record started from the template, scaled to the measured squares.', 'archive-order-template': 'Template archived.', 'start-from-proposal-template': 'Order record started from the proposal template, quantities from the roof measure.' },
  actions: {
    'save-order-template': { perm: 'money.edit', run: (b, s) => orders.saveOrderTemplate(s, { proposal_id: b.proposal || b.proposal_id, name: b.name, waste_pct: b.waste_pct }), back: (ctx, r) => backTo(ctx, '/field/order', { proposal: String(ctx.req.query.proposal || ctx.req.query.proposal_id) }) },
    'start-from-template': { perm: 'money.edit', run: (b, s) => orders.startOrderFromTemplate(s, { proposal_id: b.proposal || b.proposal_id, job_id: b.job || b.job_id, measure_id: b.measure_id, template_id: b.template_id }), back: (ctx, r) => backTo(ctx, '/field/order', r.proposal_id ? { proposal: String(r.proposal_id) } : { order: String(r.order_id) }) },
    // RX-w3-34: the same proposal template feeds a material order (material lines, quantities from the job's measure)
    'start-from-proposal-template': { perm: 'money.edit', run: (b, s) => orders.startOrderFromProposalTemplate(s, { job_id: b.job || b.job_id, measure_id: b.measure_id, template_id: b.proposal_template_id || b.template_id, option: b.option }), back: (ctx, r) => backTo(ctx, '/field/order', { order: String(r.order_id) }) },
    'archive-order-template': { perm: 'money.edit', run: (b, s) => orders.archiveOrderTemplate(s, { template_id: b.template_id }), back: ctx => backTo(ctx, '/field/order', { proposal: String(ctx.req.query.proposal || '') }) },
  },
  async augment(vm, ctx) {
    const s = scopeOf(ctx);
    const x = vm.extra || (vm.extra = {});
    x.order_templates = await orders.listOrderTemplates(s);
    if (x.job_start) x.proposal_templates = (await listProposalTemplates(s).catch(() => [])).map(t => ({ id: t.id, name: t.name })); // RX-w3-34
    x.supplier_defaults = await catalog.listSupplierDefaults(s);
    const o = x.order;
    if (o && o.proposal.id) {
      const p = await proposals.readProposal(s, o.proposal.id).catch(() => null);
      x.squares = p ? await orders.squaresFor(s, p) : null;
      x.template_preview = x.squares ? x.order_templates.map(t => ({ id: t.id, name: t.name, lines: orders.scaleTemplate(t, x.squares.squares).slice(0, 6) })) : [];
    }
  },
};

// ---------- measure: per-structure subtotals, upload own image ----------
const MEASURE = {
  words: { 'import-xml': 'Imported. These are the vendor\'s figures: the measure is read-only and never counts toward the accuracy gate.', 'report-options': 'Report options saved.', 'image-upload': 'Image uploaded. Set the scale with two points, then trace each roof plane.', 'image-save': 'Saved. Every number is the server\'s, from your scale and tracing.',
    'delete': 'Draft measure deleted.', 'delete-empty': 'Empty draft measures deleted.' },
  actions: {
    // 2026-10-30 measure tracer fixes: a draft can go; a job's empty drafts (nothing drawn, nothing typed) go in one click.
    'delete': { perm: 'jobs.edit', run: (b, s) => measure.deleteMeasure(s, { id: b.measure_id }), back: (ctx, r) => backTo(ctx, '/field/measure', { job: String(r.job_id) }) },
    'delete-empty': { perm: 'jobs.edit', run: (b, s) => measure.deleteEmptyDrafts(s, { job_id: b.job_id || b.job, keep_id: b.keep_id }), back: (ctx, r) => backTo(ctx, '/field/measure', { job: String(r.job_id), ...(ctx.req.body?.keep_id ? { measure: String(ctx.req.body.keep_id) } : {}) }) },
    'image-upload': { perm: 'jobs.edit', run: (b, s) => measure.createImageMeasure(s, { job_id: b.job_id || b.job, image: b.image ?? b.file }), back: (ctx, r) => backTo(ctx, '/field/measure', { job: String(r.job_id), measure: String(r.id) }) },
    // Roofr lane 4: GAF QuickMeasure XML import (its own source, never gated) and the report's optional ventilation page.
    'import-xml': { perm: 'jobs.edit', run: (b, s) => measure.importMeasure(s, { job_id: b.job_id || b.job, vendor: b.vendor, file: b.file ?? b.xml }), back: (ctx, r) => backTo(ctx, '/field/measure', { job: String(r.job_id), measure: String(r.id) }) },
    'report-options': { perm: 'jobs.edit', run: (b, s) => measure.setReportOptions(s, { id: b.measure_id, ventilation: b.ventilation }), back: (ctx, r) => backTo(ctx, '/field/measure', { job: String(r.job_id), measure: String(r.id) }) },
    'image-save': { perm: 'jobs.edit', run: (b, s) => measure.saveImageMeasure(s, { ...b, id: b.measure_id }), back: (ctx, r) => backTo(ctx, '/field/measure', { job: String(r.job_id), measure: String(r.id) }) },
  },
  async augment(vm, ctx) {
    const x = vm.extra || (vm.extra = {});
    const m = x.measure;
    if (!m) return;
    const per = (m.facets || []).length ? measure.structureTotals(m.facets, m.edges) : [];
    x.structures = per;
    if (per.length > 1 && Array.isArray(vm.tables)) {
      vm.tables.push({ title: 'Per structure', columns: [{ key: 'name', label: 'Structure' }, { key: 'facets', label: 'Facets', align: 'right' }, { key: 'area_sqft', label: TOTAL_LABEL.area_sqft, align: 'right' }, { key: 'squares', label: 'Squares', align: 'right' }, { key: 'pitch', label: 'Predominant pitch' }, { key: 'eave_ft', label: 'Eave (ft)', align: 'right' }, { key: 'rake_ft', label: 'Rake (ft)', align: 'right' }, { key: 'ridge_ft', label: 'Ridge (ft)', align: 'right' }, { key: 'hip_ft', label: 'Hip (ft)', align: 'right' }, { key: 'valley_ft', label: 'Valley (ft)', align: 'right' }],
        rows: per.map(st => ({ name: st.name, facets: st.facets, area_sqft: Math.round(st.totals.area_sqft), squares: st.totals.squares, pitch: st.totals.predominant_pitch || '', eave_ft: st.totals.eave_ft, rake_ft: st.totals.rake_ft, ridge_ft: st.totals.ridge_ft, hip_ft: st.totals.hip_ft, valley_ft: st.totals.valley_ft })) });
    }
    const full = await measure.readMeasure(scopeOf(ctx), m.id).catch(() => null);
    if (full?.image_scale) {
      x.image_measure = { ...full.image_scale, url: `/field/measure/${m.id}/image?project=${ctx.project.id}`, origin: full.image_scale.origin || await measure.imageOrigin(scopeOf(ctx), full.job_id), label: measure.SELF_MEASURED };
      vm.verdict = { label: 'Self-measured', tone: 'warn', why: `${measure.SELF_MEASURED}: traced by hand on an uploaded plan or aerial with a two-point scale. Not KyFromAbove imagery and not checked against the benchmark roofs.` };
    }
  },
};

// ---------- proposal: attach File Manager documents, view tracking ----------
const PROPOSAL = {
  words: { 'attach-document': 'Document attached. It is added to the proposal PDF when you make it ready to share.', 'remove-document-photo': 'Photo removed from this proposal.' },
  actions: {
    'remove-document-photo': { perm: 'money.edit', run: (b, s) => proposals.removeDocumentPhoto(s, { id: b.id || b.proposal_id, document_id: b.document_id }), back: (ctx) => backTo(ctx, '/field/proposal', { id: String(ctx.req.query.id || ctx.req.query.proposal_id) }) }, // L5 RX-w2-46
    'attach-document': { perm: 'money.edit', run: (b, s) => proposals.attachDocument(s, { id: b.id || b.proposal_id, document_id: b.document_id }), back: (ctx) => backTo(ctx, '/field/proposal', { id: String(ctx.req.query.id || ctx.req.query.proposal_id) }) },
  },
  async augment(vm, ctx) {
    const x = vm.extra || (vm.extra = {});
    if (!x.p) return;
    x.report_page_choices = REPORT_PAGES.map(k => ({ key: k, label: REPORT_PAGE_LABEL[k] })); // Roofr lane 4: the page picker
    x.attachable_documents = x.p.status === 'draft' ? await proposals.attachableDocuments(scopeOf(ctx), x.p) : [];
    x.document_photos = await proposals.documentPhotoList(scopeOf(ctx), x.p); // L5 RX-w2-46: File Manager images used as photos
  },
};

// ---------- proposals list: view counts, AI proposal draft (priced POST Run) ----------
const PROPOSALS = {
  words: { 'ai-draft': 'AI draft ready. It is a draft: review every line before sharing.' },
  actions: {
    'ai-draft': {
      perm: 'money.edit',
      run: async (b, s, ctx) => {
        if (currentContext().allowPaid !== true) throw Object.assign(new Error('AI runs need the Run permission and an explicit Run.'), { crm: true, statusCode: 403 });
        return ai.runProposalDraft(s, { job_id: b.job_id || b.job, template_id: b.template_id, measure_id: b.measure_id, photo_ids: b.photo_id ?? b.photo_ids, transcript: b.transcript }, ctx.project);
      },
      back: (ctx, r) => backTo(ctx, '/field/proposal', { id: String(r.proposal_id) }),
    },
  },
  async augment(vm, ctx) {
    const s = scopeOf(ctx);
    const x = vm.extra || (vm.extra = {});
    const tbl = vm.tables?.[0];
    if (tbl && Array.isArray(x.proposals)) {
      const byId = new Map(x.proposals.map(p => [p.id, p]));
      if (!tbl.columns.some(c => c.key === 'views')) tbl.columns.splice(tbl.columns.length - 1, 0, { key: 'views', label: 'Views' });
      for (const r of tbl.rows) { const p = byId.get(r.id); const v = p?.views; r.views = !v || !v.count ? (p && p.status !== 'draft' ? 'not opened' : '') : `${v.count} · last ${v.last_at ? new Date(v.last_at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : ''}`; }
    }
    const jobId = Number(ctx.req.query.job || 0) || null;
    const cat = await catalog.listCatalog(s, { active: '1' }).catch(() => []);
    let photos = [];
    if (jobId) {
      const mod = await import('../field/photos.js').catch(() => null);
      if (mod?.listPhotos) { try { photos = ((await mod.listPhotos(s, { job_id: jobId, limit: 30 }))?.items || []).map(p => ({ id: Number(p.id), caption: p.caption || '', stage: p.stage || '' })); } catch { photos = []; } }
    }
    const est = ai.estimateDraft({ catalogItems: cat.length, photos: Math.min(ai.MAX_PHOTOS, photos.length), noteChars: ai.MAX_NOTE_CHARS });
    x.ai = { configured: ai.aiDraftDeps.configured(), job: jobId, photos, catalog_items: cat.length, estimate_usd: est.usd, show_price: showPrices(ctx.req.auth), price_hint: priceHint(est.usd, ctx.req.auth), runs: jobId ? await ai.listDraftRuns(s, jobId) : [], templates: x.templates || (await listProposalTemplates(s, { active: true })).map(t => ({ id: Number(t.id), name: t.name })) };
  },
};

// ---------- trash: a permanently deleted job takes its AI draft runs with it (BUG-015 rule: no row keeps its id) ----------
const TRASH = {
  async after(vm, ctx, action) {
    if (action !== 'purge' || !vm?.result?.deleted || !ctx.project) return;
    const { q } = await import('../db.js');
    try { await q('DELETE FROM field_proposal_ai_runs WHERE job_id=? AND workspace_id=? AND project_id=?', [Number(vm.result.id), ctx.workspace.id, ctx.project.id]); }
    catch (e) { if (e.errno !== 1146) throw e; }
  },
};

export function installSalesTools(reg) {
  return {
    trash: extendTool(reg, 'field/trash', TRASH),
    catalog: extendTool(reg, 'field/catalog', CATALOG),
    order: extendTool(reg, 'field/order', ORDER),
    measure: extendTool(reg, 'field/measure', MEASURE),
    proposal: extendTool(reg, 'field/proposal', PROPOSAL),
    proposals: extendTool(reg, 'field/proposals', PROPOSALS),
  };
}
