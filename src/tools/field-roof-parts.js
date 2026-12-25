// src/tools/field-roof-parts.js - roof parts (Marcos 2026-10-31): every part of a roof job selectable, priced now or later.
// Wraps three pages the same way field-r13-sales.js does (extendTool: GET renders the original page and adds data to vm.extra;
// a POST whose action belongs here runs after the permission check, then the page renders again with the flash):
//   field/catalog    load-parts    "Load all roof parts" (idempotent; never touches an item that exists)
//                    jumpstart-save  the Jumpstart wizard's last step (RX-w6-42): the picked brands' items, every price empty; the wizard's first two
//                                    steps are a GET (?jbrand=GAF&jbrand=IKO) that previews them, so nothing is written until Save
//   field/templates  parts         tick or untick catalog items on one option of a template
//   field/proposal   set-parts     tick or untick items on one option of a draft proposal
//                    price-part    type the missing price on a line: writes the catalog cost (money.edit, logged) and reprices this draft
//                    qty-part      type the missing quantity on a line (kept in the proposal's option edits)
// The three pages already need money.view, so a role without it sees none of this; every write needs money.edit.
import { extendTool } from './field-r13-sales.js';
import * as catalog from '../field/catalog.js';
import * as proposals from '../field/proposals.js';
import * as parts from '../field/parts.js';
import { jobOffice } from '../field/catalog-offices.js';
import { ROOF_PARTS, groupParts, brandsOf, brandsFromInput, jumpstartBrandList, jumpstartPlan, JUMPSTART_ITEMS } from '../field/roof-parts.js';
import * as team from '../field/team.js';
import { fail } from '../crm/store.js';
import { money } from '../field/store.js';

const scopeOf = ctx => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id, role: ctx.user.role });
const backTo = (ctx, path, extra = {}) => `${path}?${new URLSearchParams({ project: String(ctx.project.id), ...extra, saved: String(ctx.req.query.action || '1') })}`;

// What the Roof parts panel draws: every live catalog item, grouped by category (nothing is filtered on the server, so a
// save can never drop an item that was only hidden by a search); the search box and brand filter hide rows in the browser.
async function panelFor(scope, ids, { options = [], option = '', jobId } = {}) {
  const canEdit = await team.can(scope, 'money.edit');
  const items = await parts.pickerItems(scope, jobId === undefined ? undefined : await jobOffice(scope, jobId));
  const ticked = new Set(ids);
  return {
    options, option, can_edit: canEdit, total: items.length, ticked: ticked.size, unpriced: items.filter(i => i.cost_cents == null).length,
    brands: brandsOf(items), groups: groupParts(items, { ticked }), empty: !items.length, parts_count: ROOF_PARTS.length,
  };
}
export const partialText = (o) => {
  if (!o || o.ready) return '';
  const n = Number(o.unpriced_count || 0);
  const bits = [];
  if (o.partial_price_cents != null) bits.push(`${money(o.partial_price_cents)} so far`);
  else if (o.partial_cost_cents != null) bits.push(`${money(o.partial_cost_cents)} cost so far (no margin set)`);
  if (n) bits.push(`${n} ${n === 1 ? 'item needs' : 'items need'} a price`);
  const q = (o.unquantified || []).filter(u => !u.zero).length;
  if (q) bits.push(`${q} ${q === 1 ? 'item needs' : 'items need'} a quantity`);
  return bits.join(', ');
};

const CATALOG = {
  words: { 'load-parts': 'Roof parts loaded. Every price is empty until you type it.', 'jumpstart-preview': 'Supplier costs previewed.', 'jumpstart-save': 'Jumpstart items saved to the catalog.' },
  actions: {
    'load-parts': { perm: 'money.edit', run: (b, s) => parts.loadAllRoofParts(s), back: ctx => backTo(ctx, '/field/catalog') },
    'jumpstart-preview': { perm: 'money.view', run: async (b, s) => parts.pricedJumpstart(b, await parts.catalogNames(s)) },
    'jumpstart-save': { perm: 'money.edit', run: (b, s) => parts.loadJumpstartBrands(s, { brands: b.brands ?? b.jbrand, supplier: b.supplier, price_csv: b.price_csv }), back: ctx => backTo(ctx, '/field/catalog') },
  },
  async augment(vm, ctx, done) {
    const x = vm.extra || (vm.extra = {});
    x.roof_parts_count = ROOF_PARTS.length;
    // RX-w6-42: the Jumpstart wizard. Step 1 lists the brands, step 2 previews the picked ones (?jbrand=...), both read only.
    const have = await parts.catalogNames(scopeOf(ctx));
    const pricing = done.action === 'jumpstart-preview';
    const picked = brandsFromInput(pricing ? ctx.req.query.brands : ctx.req.query?.jbrand);
    x.jumpstart = { brands: jumpstartBrandList(have), selected: picked, preview: pricing && done.result ? done.result : (picked.length ? jumpstartPlan(picked, have) : null),
      price_csv: pricing ? String(ctx.req.query.price_csv || '').slice(0, 100000) : '', supplier: pricing ? String(ctx.req.query.supplier || '') : '',
      price_error: pricing && !!done.error, items_total: JUMPSTART_ITEMS.length };
  },
};

const TEMPLATES = {
  words: { parts: 'Roof parts saved.' },
  actions: {
    parts: { perm: 'money.edit', run: (b, s) => parts.setTemplatePicks(s, { ...b, template_id: b.template_id || 0 }), back: (ctx, r) => backTo(ctx, '/field/templates', { template: String(r.id), parts_option: r.option }) },
  },
  async augment(vm, ctx) {
    const x = vm.extra || (vm.extra = {});
    if (!x.editing || x.editing.active === 0) return;
    const keys = ['good', 'better', 'best'];
    const want = String(ctx.req.query.parts_option || '');
    const option = keys.includes(want) ? want : 'good';
    const ids = (x.editing.items || []).filter(i => i.option === option).map(i => Number(i.catalog_id));
    x.roof_parts = await panelFor(scopeOf(ctx), ids, { option, options: keys.map(k => ({ key: k, label: x.option_labels?.[k] || k, count: (x.editing.items || []).filter(i => i.option === k).length })) });
  },
};

const PROPOSAL = {
  words: { 'set-parts': 'Roof parts saved and repriced.', 'price-part': 'Price saved on the catalog item and the draft repriced.', 'qty-part': 'Quantity saved and repriced.' },
  actions: {
    'set-parts': { perm: 'money.edit', run: (b, s) => proposals.setPartPicks(s, { ...b, id: b.id || b.proposal_id }), back: (ctx) => backTo(ctx, '/field/proposal', { id: String(ctx.req.query.id || ctx.req.query.proposal_id || ''), parts_option: String(ctx.req.query.option || '') }) },
    'price-part': {
      perm: 'money.edit',
      run: async (b, s) => {
        const id = b.id || b.proposal_id;
        const p = await proposals.readProposal(s, id); // scope and job access first; nothing is written for a frozen proposal
        if (p.status !== 'draft') fail(409, 'This proposal was sent. Sent proposals are frozen; create a new one to change it.');
        if (b.revision != null && b.revision !== '' && Number(b.revision) !== Number(p.revision)) fail(409, 'This proposal changed. Refresh before saving.');
        const cost = await catalog.setItemCost(s, { catalog_id: b.catalog_id, cost: b.cost, job_id: p.job.id });
        const repriced = await proposals.updateProposal(s, { id, revision: p.revision });
        return { ...cost, proposal_id: Number(id), revision: repriced.revision, options: repriced.options };
      },
      back: (ctx) => backTo(ctx, '/field/proposal', { id: String(ctx.req.query.id || ctx.req.query.proposal_id || ''), parts_option: String(ctx.req.query.option || '') }),
    },
    'qty-part': { perm: 'money.edit', run: (b, s) => proposals.setPartQty(s, { ...b, id: b.id || b.proposal_id }), back: (ctx) => backTo(ctx, '/field/proposal', { id: String(ctx.req.query.id || ctx.req.query.proposal_id || ''), parts_option: String(ctx.req.query.option || '') }) },
  },
  async augment(vm, ctx) {
    const x = vm.extra || (vm.extra = {});
    const p = x.p;
    if (!p) return;
    // The staff total of an option that is not ready: "$X so far, N items need a price". The customer pages never see it.
    for (const o of p.options || []) {
      o.partial_text = partialText(o);
      const k = (vm.kpis || []).find(e => e.label === o.label);
      if (k && !o.ready && o.partial_text) k.sub = o.partial_text;
    }
    x.perms = { ...(x.perms || {}), money_edit: await team.can(scopeOf(ctx), 'money.edit') }; // the page's own edit boxes follow the permission
    if (p.status !== 'draft') return;
    const st = await proposals.partsState(scopeOf(ctx), p.id, String(ctx.req.query.parts_option || ''));
    x.roof_parts = st ? await panelFor(scopeOf(ctx), st.ids, { option: st.key, options: st.options, jobId: p.job.id }) : { unavailable: true };
  },
};

export function installRoofPartsTools(reg) {
  return {
    catalog: extendTool(reg, 'field/catalog', CATALOG),
    templates: extendTool(reg, 'field/templates', TEMPLATES),
    proposal: extendTool(reg, 'field/proposal', PROPOSAL),
  };
}
