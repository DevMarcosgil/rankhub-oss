// src/tools/field-roofr-c.js — Roofr lane C (2026-10-30): wraps field/order (RF-09 material orders from any proposal
// option, with PO / delivery / contact / notes / customer-safe details and template imports) and field/work-orders
// (RF-10 work orders sent to a crew lead: items, instruction templates, attachments, send with a public link, approval).
// Installed from src/tools/index.js after field-r13-sales.js (extendTool: a later registration wins, every action it
// does not own passes through to the handler underneath). Logic: src/field/order.js, src/field/work-orders.js.
import { extendTool } from './field-r13-sales.js';
import { scopeOf, backTo } from './field-roofr.js';
import { config } from '../config.js';
import * as orders from '../field/order.js';
import * as wo from '../field/work-orders.js';
import * as signer from '../field/pdf-signer.js'; // L6 PDF Signer
import * as jobContacts from '../field/job-contacts.js'; // RX-w1-41
import * as suppliers from '../field/suppliers.js'; // RX-w4-28
import * as team from '../field/team.js';
import { choices as peopleChoices } from '../field/job-people.js';
import { listTaxRates } from '../field/catalog.js';
import { features } from '../field/settings.js';
import { randomUUID } from 'node:crypto';
import { convertMaterialOrder } from '../field/order-conversion.js';

const q = ctx => ctx.req.query;
const orderBack = (ctx, r) => backTo(ctx, '/field/order', q(ctx).order || q(ctx).order_id ? { order: String(q(ctx).order || q(ctx).order_id) } : (r && r.proposal_id) || q(ctx).proposal || q(ctx).proposal_id ? { proposal: String((r && r.proposal_id) || q(ctx).proposal || q(ctx).proposal_id), ...(q(ctx).option ? { option: String(q(ctx).option) } : {}) } : { order: String((r && r.order_id) || q(ctx).order || q(ctx).order_id) });
const ORDER = {
  words: {
    'convert-material-order': 'Draft created from the material order.',
    'start-order': 'Order record started. Quantities, delivery and contact details are editable while it is a draft.',
    'save-order-details': 'Order details saved.',
    'import-template-lines': 'Template lines added to the order.',
  },
  actions: {
    'convert-material-order': { perm: 'money.edit', run: (b, s) => convertMaterialOrder(s, b), back: (ctx, r) => r.target === 'work_order'
      ? backTo(ctx, '/field/work-orders', { wo: String(r.id) })
      : backTo(ctx, '/field/payments', { tab: r.target === 'invoice' ? 'invoices' : 'estimates', doc: String(r.id) }) },
    // lane C start: any option, zero-quantity lines out unless asked, the unwon warning acknowledged with continue_anyway
    'start-order': { perm: 'money.edit', run: (b, s) => orders.startOrder(s, { proposal_id: b.proposal || b.proposal_id, option: b.option, exclude_zero: b.exclude_zero, continue_anyway: b.continue_anyway }), back: orderBack },
    'save-order-details': { perm: 'money.edit', run: (b, s) => orders.saveOrderDetails(s, { ...b, proposal_id: b.proposal || b.proposal_id, order_id: b.order || b.order_id }), back: orderBack },
    'import-template-lines': { perm: 'money.edit', run: (b, s) => orders.importTemplateLines(s, { ...b, proposal_id: b.proposal || b.proposal_id, order_id: b.order || b.order_id }), back: orderBack },
  },
  async augment(vm, ctx) {
    const s = scopeOf(ctx); const qy = q(ctx);
    const x = vm.extra || (vm.extra = {});
    x.delivery_modes = orders.DELIVERY_MODES; x.delivery_labels = orders.DELIVERY_LABELS; x.contact_methods = orders.CONTACT_METHODS; x.contact_labels = orders.CONTACT_LABELS; x.status_labels = orders.STATUS_LABELS;
    const pid = Number(qy.proposal || qy.proposal_id || 0) || null;
    // ?option= picks the option the page shows (and the order record of that option); ?zero=1 keeps zero-quantity lines in the preview
    if (pid && (qy.option || qy.zero)) {
      try {
        x.order = await orders.orderFor(s, pid, { option: qy.option || null, exclude_zero: qy.zero !== '1' });
        if (vm.tables && vm.tables[0]) vm.tables[0] = { ...vm.tables[0], title: `Material order — ${x.order.proposal.number} (${x.order.proposal.option_label})`, rows: orders.orderRows(x.order) };
        x.supplier_drafts = orders.supplierEmailDrafts(x.order);
      } catch (e) { if (!e.crm) throw e; vm.statusCode = e.statusCode; vm.flash = e.message; vm.error = e.message; }
    }
    x.show_zero = qy.zero === '1';
    const o = x.order;
    if (o) {
      if (o.record && x.can_edit) {
        const flags = await features(s.workspaceId);
        if (flags['jobs.material_order_conversion']) {
          x.conversion_key = randomUUID();
          x.convert_work_order = await team.can(s, 'jobs.edit');
        }
        if (o.record.status !== 'invoiced') {
          x.charges_enabled = flags['jobs.material_order_charges'];
          x.purchase_tax_rates = x.charges_enabled ? await listTaxRates(s) : [];
        }
      }
      x.logins = (await peopleChoices(s).catch(() => ({ logins: [] }))).logins || [];
      if (o.record && o.record.contact_user_id) { const u = x.logins.find(l => Number(l.id) === Number(o.record.contact_user_id)); o.record.contact_name = u ? u.label : ''; }
      if (o.record && o.record.editable && !x.order_templates) x.order_templates = await orders.listOrderTemplates(s);
      // RX-w4-28: supplier records fill the draft To and account number; their branches feed the pickup picker
      const sups = await suppliers.listSuppliers(s);
      if (sups.length) x.supplier_drafts = orders.supplierEmailDrafts(o, sups);
      x.branch_choices = sups.flatMap(sup => sup.branches.map(br => suppliers.branchChoice(sup, br)));
    }
  },
};

const moneyViewed = async (s, fn) => { await team.requirePerm(s, 'money.view', 'Work order item costs'); return fn(); };
// A role without money.view gets no cost values: null them wherever the page and the JSON carry them.
function stripCosts(vm) {
  const x = vm.extra || {};
  const row = r => { if (r && 'total_cents' in r) r.total_cents = null; };
  (x.rows || []).forEach(row); row(x.wo);
  for (const t of vm.tables || []) (t.rows || []).forEach(row);
  const item = i => ({ ...i, unit_cost_cents: null, total_cents: null });
  if (x.items) x.items = x.items.map(item);
  if (x.item_totals) x.item_totals = { ...x.item_totals, items: (x.item_totals.items || []).map(item), total_cents: null, by_type: null };
  if (x.crew_copy) x.crew_copy = { ...x.crew_copy, show_costs: false, total_cents: null, items: (x.crew_copy.items || []).map(item) };
  if (vm.result && typeof vm.result === 'object') { row(vm.result); }
}
const woBack = (ctx, r) => `/field/work-orders?${new URLSearchParams({ project: String(ctx.project.id), wo: String(q(ctx).work_order_id || q(ctx).wo || (r && r.id) || ''), ...(q(ctx).mine === '1' ? { mine: '1' } : {}), saved: String(q(ctx).action || '1') })}`;
const woList = (ctx) => `/field/work-orders?${new URLSearchParams({ project: String(ctx.project.id), ...(q(ctx).wo ? { wo: String(q(ctx).wo) } : {}), saved: String(q(ctx).action || '1') })}`;
const WORK = {
  words: {
    'save-wo-items': 'Items saved.', 'import-wo-items': 'Items imported.', 'send-wo': 'Work order sent. Copy the crew link below: it shows once.',
    'save-instruction-template': 'Instruction template saved.', 'archive-instruction-template': 'Instruction template archived.', 'apply-instruction-template': 'Template inserted into the instructions.',
    'attach-wo-photos': 'Photos attached.', 'attach-wo-reports': 'Reports attached.', 'create-crew-lead': 'Crew lead added.',
  },
  actions: {
    // Item lines carry unit costs, so a save or an import is a money write: money.edit, and money.view so the result reads back.
    'save-wo-items': { perm: 'money.edit', run: (b, s) => moneyViewed(s, () => wo.setItems(s, b)), back: woBack },
    'import-wo-items': { perm: 'money.edit', run: (b, s) => moneyViewed(s, () => wo.importItems(s, b)), back: woBack },
    'send-wo': { perm: 'jobs.edit', run: (b, s) => wo.sendWorkOrder(s, b), back: () => null }, // the link is in the response, shown once: no redirect
    'save-instruction-template': { perm: 'jobs.edit', run: (b, s) => wo.saveInstructionTemplate(s, b), back: woList },
    'archive-instruction-template': { perm: 'jobs.edit', run: (b, s) => wo.archiveInstructionTemplate(s, b), back: woList },
    'apply-instruction-template': { perm: 'jobs.edit', run: (b, s) => wo.applyInstructionTemplate(s, b), back: woBack },
    'attach-wo-photos': { perm: 'jobs.edit', run: (b, s) => wo.attachPhotos(s, b), back: woBack },
    'attach-wo-reports': { perm: 'jobs.edit', run: (b, s) => wo.attachReports(s, b), back: woBack },
    'create-crew-lead': { perm: 'jobs.edit', run: (b, s) => wo.createCrewLead(s, b), back: woList },
  },
  async augment(vm, ctx, done) {
    const s = scopeOf(ctx);
    const x = vm.extra || (vm.extra = {});
    x.can_money = await team.can(s, 'money.view');
    x.can_money_edit = x.can_money && await team.can(s, 'money.edit');
    try { await augmentWork(vm, ctx, done, s, x); } finally { if (!x.can_money) stripCosts(vm); }
  },
};
async function augmentWork(vm, ctx, done, s, x) {
    x.item_types = wo.ITEM_TYPES; x.item_type_labels = wo.ITEM_TYPE_LABELS;
    x.note = 'A work order tells a crew what to do on a job and when. Send it to the crew lead: they open it from a private link (no login), accept or decline it, and see the photos, reports and items you chose. Costs show on their copy only when "Show costs" is on.';
    // the link comes from the send itself, so it must not depend on a work order being open in the query
    if (done && done.action === 'send-wo' && done.result && !done.statusCode) x.new_link = { url: `${config.appUrl || ''}${done.result.url}`, hint: done.result.hint, translation: done.result.translation, calendar: done.result.calendar };
    if (x.sub) return;
    x.crew_leads = x.can_edit ? await wo.listCrewLeads(s).catch(() => []) : [];
    x.instruction_templates = x.can_edit ? await wo.listInstructionTemplates(s).catch(() => []) : [];
    const w = x.wo;
    if (!w) return;
    x.items = await wo.listItems(s, w.id).catch(() => []);
    x.item_totals = wo.itemTotals(x.items);
    x.checklist = wo.sendChecklist(w);
    if (x.can_edit) {
      x.attachable = await wo.attachableFor(s, w).catch(() => ({ photos: [], measures: [] }));
      const [proposals, jobOrders] = await Promise.all([
        import('../field/proposals.js').then(m => m.listProposals(s, { job_id: w.job_id })).catch(() => []),
        orders.listJobOrders(s, w.job_id).catch(() => []),
      ]);
      x.job_proposals = (Array.isArray(proposals) ? proposals : proposals.rows || []).map(p => ({ id: p.id, number: p.number, status: p.status, options: (p.options || []).map(o => ({ key: o.key, label: o.label })) }));
      x.job_orders = jobOrders;
      x.crew_copy = await wo.crewCopy(s, w).catch(() => null);
    }
}

// L6 PDF Signer (RX-w3-42, 43, 44): signing templates on the Documents page.
const docsBack = ctx => backTo(ctx, '/field/documents');
const PDFS = {
  words: { 'sign-template-save': 'Signing template saved.', 'sign-template-archive': 'Signing template archived.', 'sign-template-use': 'Ready to sign: the job copy is in Documents. Use "Request signature" on it.' },
  actions: {
    'sign-template-save': { perm: 'documents.edit', run: (b, s) => signer.saveSignTemplate(s, b), back: docsBack },
    'sign-template-archive': { perm: 'documents.edit', run: (b, s) => signer.archiveSignTemplate(s, { template_id: b.template_id, restore: b.restore === '1' }), back: docsBack },
    'sign-template-use': { perm: 'documents.edit', run: (b, s) => signer.useOnJob(s, b), back: docsBack },
  },
  async augment(vm, ctx) {
    if (vm.state !== 'ok') return;
    const s = scopeOf(ctx);
    const x = vm.extra || (vm.extra = {});
    x.sign_templates = await signer.listSignTemplates(s);
    x.sign_pdfs = (x.documents || []).filter(d => d.mime === 'application/pdf' && !d.archived_at).map(d => ({ id: d.id, name: d.name, job_code: d.job_code || '' }));
    x.sign_fields_text = signer.fieldsText;
  },
};
// RX-w1-41: extra contacts on the job page (an adjuster, a supplier, a crew lead), each with a label.
const jobBack = (ctx, r) => backTo(ctx, '/field/job', { job: String((r && r.job_id) || q(ctx).job || '') });
const JOBC = {
  words: { 'job-contact-add': 'Contact added to the job.', 'job-contact-remove': 'Contact removed from the job.' },
  actions: {
    'job-contact-add': { perm: 'jobs.edit', run: (b, s) => jobContacts.addJobContact(s, { ...b, job_id: b.job_id || b.job }), back: jobBack },
    'job-contact-remove': { perm: 'jobs.edit', run: (b, s) => jobContacts.removeJobContact(s, { ...b, job_id: b.job_id || b.job }), back: jobBack },
  },
  async augment(vm, ctx) {
    const id = Number(q(ctx).job || 0);
    if (!id || vm.state !== 'ok') return;
    const x = vm.extra || (vm.extra = {});
    x.job_contacts = await jobContacts.listJobContacts(scopeOf(ctx), id).catch(() => []);
  },
};
export function installLaneCTools(reg) {
  extendTool(reg, 'field/documents', PDFS);
  extendTool(reg, 'field/order', ORDER);
  extendTool(reg, 'field/work-orders', WORK);
  extendTool(reg, 'field/job', JOBC);
}
export { ORDER as LANE_C_ORDER, WORK as LANE_C_WORK };
