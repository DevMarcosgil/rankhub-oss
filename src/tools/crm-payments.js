// Payments app (GHL lane batch B5), laid out like GoHighLevel with our own words: Invoices | Estimates | Products |
// Transactions | Settings, and a document editor. No payment provider: staff record payments; nothing is charged,
// emailed or texted. Members create and edit documents and record payments; owner/admin change settings and void.
import { composeInvoiceEmail, composeInvoiceText, templatesFor, dialogChoices, textDialogChoices } from '../field/email-compose.js'; // L4 (RX-w4-15); Roofr L5: Cc / Bcc, templates, files, Preview; RX-w4-16: invoice by text
import { randomUUID } from 'node:crypto';
import { registerTool } from './registry.js';
import { can } from '../security.js';
import * as pay from '../crm/payments.js';
import * as payx from '../crm/payments-extra.js'; // 109: credits, reversal, move, tax rates, financing
import * as crm from '../crm/store.js';
import { q, one } from '../db.js';
import { documentOffice, pickerOffice } from '../crm/product-locations.js';
import { notTrashed } from '../field/boards.js'; // jn104
import * as team from '../field/team.js'; // #83 money permissions
import { docSettings, saveDocSettings } from '../crm/doc-brand.js'; // branded documents: contact name + checks payable to
import { estimateRowActions } from '../crm/pay-list-actions.js'; // estimates list: full state-gated row actions
import * as tpl from '../crm/estimate-templates.js'; // 145: estimate templates, scope, spec library
import * as items from '../crm/line-items.js'; // field quick wins (A): line-item picker and the roofing price list
import * as catalog from '../crm/catalog.js'; // GHL lane 6 (272): price catalog and coupon codes
import * as gifts from '../crm/gift-cards.js'; // GHL lane 6 (273): gift card balances
import * as sched from '../crm/recurring-invoices.js'; // GHL lane 6 (273): recurring invoice schedules
import { ONLINE_TABS, ONLINE_TAB_KEYS, ONLINE_OWNER, ONLINE_DONE, ONLINE_STAY, onlineActions, onlineTabData } from './crm-payments-online.js'; // wave 2 lane 17: online payments tabs
import { publicStatus } from '../crm/online-pay.js';
import * as prefs from '../crm/pay-prefs.js'; // Lane 1: receipts, notifications, tax wording
import * as lists from '../crm/pay-lists.js'; // Lane 1: shared list filters
import * as invLines from '../crm/invoice-lines.js'; // roofr-d (325): costed invoice lines, named discount, adjusted subtotal, memo/footer
import * as payReq from '../crm/payment-requests.js'; // roofr-d (325): payment requests apart from recorded payments
import * as qbo from '../crm/quickbooks-link.js'; // roofr-d (325): QuickBooks link state (sync stub, no credential yet)
import { K_WORDS, kActions, kData } from './crm-payments-k.js'; // roofr-k (333): invoice list, defaults, customer-copy choices
import { W61_WORDS, W61_OWNER, W61_STAY, W61_READS, w61Actions, w61Read, w61Data } from './crm-payments-w61.js'; // W6.1: attachments, recipients, tips, reminders, revisions, layout, contract products
import { areaDecision, TAB_AREA, ACTION_AREA } from '../crm/pay-perm-w61.js'; // W6.1 D-A6-001: six payment permissions
import { bulkProducts } from '../crm/pay-bulk-w62.js'; // W6.2 D-A6-037: bulk actions on the product list
import { marginOf, percentText } from '../crm/pay-w62-math.js'; // W6.2 D-A6-036
import { giftCardAnalytics } from '../crm/pay-gift-w62.js'; // W6.2 GHL-191
import { giftDecision, GIFT_ACTION_NEEDS } from '../crm/pay-perm-w62.js'; // W6.2 D-A6-038: gift card keys, deny by default
import { W63_WORDS, W63_OWNER, w63Actions, w63Data } from './crm-payments-w63.js'; // W6.3: tax categories, own rate table, tax-inclusive prices, Automatic tax
import { W64D_WORDS, W64D_OWNER, w64dActions, w64dData } from './crm-payments-w64d.js'; // lane A: optional estimate items, service fee, redirect after paying (flags off)

// Processor credentials decide where customer money lands: only an owner or admin may set, swap or remove them, whatever pay.* keys a role holds.
const OWNER_ONLY_KEYS = new Set(['save-pay-account', 'remove-pay-keys', 'set-pay-channel']);
const OWNER = new Set(['save-coupon', 'issue-gift-card', 'void-gift-card' /* 272-273: discounts and stored value */, 'save-settings', 'void', 'reverse-payment', 'move-payment', 'save-tax-rate', 'save-financing', 'load-specs' /* 145: rewrites the shared library */]);
const DONE = {
  'email-invoice': 'Email written. While Outbound email is off in Settings it is a draft in the conversation with the customer and nothing is sent.',
  'text-invoice': 'Text drafted in the conversation with the customer. The phone send gate decides whether it goes out; a blocked text was not sent.',
  'doc-link': 'Customer link made. Copy it below: it is shown once. Links already sent keep working.',
  'create-document': 'Draft created.', 'add-line': 'Line added.', 'remove-line': 'Line removed.', 'update-document': 'Saved.', 'set-due-date': 'Due date saved.', 'finalize': 'Numbered and ready to share. Nothing was emailed.',
  'respond': 'Estimate updated.', 'convert': 'Draft invoice created from the estimate.', 'convert-to-estimate': 'Draft estimate created from the invoice. The invoice is unchanged.', 'record-payment': 'Payment recorded.', 'void': 'Voided. It stays on file at zero for reporting.',
  'save-product': 'Product saved.', 'save-settings': 'Settings saved.',
  // 109
  'apply-credit': 'Credit applied to the invoice.', 'reverse-payment': 'Payment reversed. A negative row records it; nothing was refunded by card.', 'move-payment': 'Payment moved and logged on both invoices.',
  'set-tax-rate': 'Tax rate set.', 'save-tax-rate': 'Tax rate saved.', 'save-financing': 'Financing option saved.',
  'invoice-from-proposal': 'Draft invoice created from the signed proposal. Check it, then issue it. Nothing was emailed.', // r11-crm BQ-04
  // 145: templates, scope, spec library
  'apply-template': 'Template applied. The lines are now this document\'s own; add or remove freely.', 'add-template-lines': 'Template lines added.', 'next-template': 'Next template applied.', 'prev-template': 'Previous template applied.',
  'save-as-template': 'Saved as a template. Find it on the Templates tab.', 'build-scope': 'Scope rebuilt from the lines. Bullets you typed yourself were kept.', 'duplicate': 'Copied into a new draft.',
  'save-template': 'Template saved.', 'archive-template': 'Template archived.', 'restore-template': 'Template restored.', 'duplicate-template': 'Template duplicated.', 'load-starters': 'Starter templates loaded.',
  'load-specs': 'Spec library loaded.', 'save-spec': 'Spec sheet saved.', 'save-notepad': 'Notepad saved.',
  'load-price-list': 'Roofing price list loaded into Products. The starter list ships unpriced; add your own prices.', // field quick wins (A)
  // GHL lane 6 (272-273)
  'save-price': 'Price saved.', 'save-coupon': 'Coupon saved.', 'apply-coupon': 'Coupon applied. The discount comes off before tax.', 'remove-coupon': 'Coupon removed.',
  'bulk-products': 'Done. The result shows how many products changed and which were kept.',
  'issue-gift-card': 'Gift card issued. Nothing was charged; record how the customer paid on your own books.', 'redeem-gift-card': 'Gift card redeemed. It is recorded as a payment on this invoice.', 'void-gift-card': 'Gift card voided. Its balance is now zero.',
  'create-schedule': 'Schedule saved. The first draft is made on its start date.', 'update-schedule': 'Schedule updated.', 'set-schedule-status': 'Schedule updated.', 'run-schedule': 'Next draft invoice made. Check it, then issue it.',
  // roofr-d (325): invoice items with cost and margin, discount, adjusted subtotal, memo/footer, payment requests, QuickBooks
  'save-invoice-lines': 'Items saved.', 'set-profit-type': 'Profit rule changed; every costed line was priced again.', 'set-discount': 'Discount saved.', 'set-adjusted-total': 'Subtotal adjustment saved.', 'save-invoice-text': 'Memo and footer saved.',
  'add-payment-request': 'Payment request added. Nothing was sent to the customer.', 'cancel-payment-request': 'Payment request cancelled.', 'update-payment-request': 'Payment request updated.', 'record-request-payment': 'Payment recorded against the request.',
  'quickbooks-sync': 'QuickBooks checked. See the link state below.',
  ...K_WORDS, // roofr-k (333)
  ...W61_WORDS, // W6.1
  ...W63_WORDS, // W6.3
  ...W64D_WORDS, // lane A
};
// 145 (Marcos 10/07): the same page is registered as crm/payments AND field/payments, so Invoices & Estimates sit inside
// the Field app too (Jobs > Money). Every link and redirect stays on the app the request came in on.
const baseOf = (ctx) => (String(ctx.req?.url || '').startsWith('/field/') ? '/field/payments' : '/crm/payments');
const link = (ctx, extra = {}) => `${baseOf(ctx)}?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const TABS = [['invoices', 'Invoices'], ['estimates', 'Estimates'], ['credits', 'Credits'] /* 109 */, ['recurring', 'Recurring'] /* 273 */, ['templates', 'Templates'], ['specs', 'Spec library'] /* 145 */, ['requests', 'Pending requests'] /* L4 RX-w4-21 */, ['products', 'Products'], ['coupons', 'Coupons'] /* 272 */, ['giftcards', 'Gift cards'] /* 273 */, ['transactions', 'Transactions'], ...ONLINE_TABS /* wave 2 lane 17 */, ['docs', 'Layout & reminders'] /* W6.1 */, ['taxes', 'Taxes'] /* W6.3 */, ['settings', 'Settings']];
const KIND_OF = { invoices: 'invoice', estimates: 'estimate', credits: 'credit' };
const tabAreaOf = tab => tab === 'docs' ? 'settings' : tab === 'giftcards' ? null : TAB_AREA[tab];

// W6.2 D-A6-036: a product or price row with its margin text (null cost = no margin shown).
function withMargin(row, priceKey = 'price_cents') {
  const m = marginOf(row[priceKey], row.cost_cents);
  return m ? { ...row, margin_cents: Number(m.margin_cents), margin_bp: Number(m.margin_bp), margin_text: percentText(m.margin_bp) } : { ...row, margin_text: '' };
}
async function paymentsPage(ctx) {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Payments belong to a project (one per brand or business).' };
  const req = ctx.req; const b = req.query;
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id };
  const tab = TABS.some(([k]) => k === b.tab) ? b.tab : 'invoices';
  let costView = (row, key) => withMargin(row, key); // W6.2 D-A6-036: replaced below for a role without the products part: it never sees what a product costs
  // #83 (PR #97 review): every figure on this page is money, so the page (HTML, JSON, CSV, REST/MCP) needs money.view,
  // and every write here changes money (prices, payments, credits, tax), so each action needs money.edit too.
  if (!(await team.can(s, 'money.view'))) return team.denied('money.view', 'Payments');
  // W6.1 D-A6-001: a role that holds any of the six pay.* keys only sees the parts it holds; a role with none of them is unchanged.
  const perms = await team.permissionsFor(s);
  if (areaDecision(perms, 'products') === false) costView = ({ cost_cents, ...row }) => ({ ...row, margin_text: '' });
  const tabArea = tabAreaOf(tab); // W6.2: gift cards have their own keys, not pay.products
  if (tabArea && areaDecision(perms, tabArea) === false) return team.denied(`pay.${tabArea}`, 'This part of Payments');
  if (tab === 'giftcards' && !giftDecision(perms, 'view')) return team.denied('pay.giftcards.view', 'Gift cards');
  // W6.1 GHL-147, D-A6-021: one invoice by id, and the money of one contact or deal (reads; money.view was checked above).
  if (req.method !== 'POST' && W61_READS.includes(b.read_action)) {
    try { return await w61Read(s, b); } catch (e) { if (!e.crm) throw e; return { state: 'error', statusCode: e.statusCode, message: e.message }; }
  }
  // Field quick wins (A): the picker's search, a GET read (app.js keeps it as read_action because meta.readActions names it).
  if (req.method !== 'POST' && b.read_action === 'item-search') {
    return { state: 'ok', items: await items.itemSearch(s, { q: b.q, category: b.cat, office: await pickerOffice(s, b.document_id) }), categories: items.PICK_CATEGORIES };
  }
  // roofr-d (325): the invoice item grid searches both catalogs (Field catalog with cost, CRM products with list price).
  if (req.method !== 'POST' && b.read_action === 'invoice-item-search') return { state: 'ok', items: await invLines.searchItems(s, { q: b.q, office: await pickerOffice(s, b.document_id) }) };
  const vm = { state: 'ok', view: 'crm-payments', headStyle: 'crm', source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 } };
  if (req.method === 'POST' && !(await team.can(s, 'money.edit'))) {
    vm.statusCode = 403; vm.flash = vm.error = 'Changing estimates, invoices, payments, credits or tax rates needs the "money.edit" permission. Ask the workspace owner to change your role on Team.';
  } else if (req.method === 'POST') {
    const action = String(b.action || '');
    const actions = {
      'create-document': () => pay.createDocument(s, b), 'add-line': () => pay.addLine(s, b), 'remove-line': () => pay.removeLine(s, b),
      'update-document': () => pay.updateDocument(s, b), 'finalize': () => pay.finalize(s, { ...b, require_due: true }), 'set-due-date': () => pay.setDueDate(s, b), 'respond': () => pay.respondEstimate(s, b),
      'convert': () => pay.convertEstimate(s, b), 'convert-to-estimate': () => pay.convertInvoice(s, b), 'record-payment': () => pay.recordPayment(s, b), 'void': () => pay.voidInvoice(s, b),
      'save-product': () => pay.saveProduct(s, b), 'save-settings': async () => { const r = await pay.saveSettings(s, b); await saveDocSettings(s.workspaceId, s.projectId, b); return r; },
      // 109
      'apply-credit': () => payx.applyCredit(s, b), 'reverse-payment': () => payx.reversePayment(s, b), 'move-payment': () => payx.movePayment(s, b),
      'set-tax-rate': () => payx.setDocumentTaxRate(s, b), 'save-tax-rate': () => payx.saveTaxRate(s, b), 'save-financing': () => payx.saveFinancing(s, b),
      'invoice-from-proposal': () => pay.invoiceFromProposal(s, b), // r11-crm BQ-04 (money.edit, like every write here)
      'delete-estimate': () => pay.deleteEstimate(s, b), // r12-crm BUG-057
      'delete-invoice': () => pay.deleteInvoice(s, b), 'rename-document': () => pay.renameDocument(s, b), // 145 (Marcos 10/07)
      'rename-customer': () => pay.renameCustomer(s, b), // Marcos 10/27: fix the customer name from the document
      // 145: templates on the document, the Templates tab and the Spec library tab
      'apply-template': () => tpl.applyTemplate(s, { ...b, mode: 'replace' }), 'add-template-lines': () => tpl.applyTemplate(s, { ...b, mode: 'lines' }),
      'next-template': () => cycle('next'), 'prev-template': () => cycle('prev'),
      'save-as-template': () => tpl.saveDocumentAsTemplate(s, b), 'build-scope': () => tpl.buildScope(s, b), 'duplicate': () => tpl.duplicateDocument(s, b),
      'save-template': () => tpl.upsertTemplate(s, b), 'archive-template': () => tpl.archiveTemplate(s, b), 'restore-template': () => tpl.archiveTemplate(s, { ...b, restore: '1' }),
      'duplicate-template': () => tpl.duplicateTemplate(s, b), 'load-starters': () => tpl.loadStarterTemplates(s), 'load-specs': () => tpl.loadSpecLibrary(), 'save-spec': () => tpl.upsertSpecSheet(s, b), 'save-notepad': () => tpl.saveNotepad(s, b),
      'doc-link': () => pay.documentLink(s, b), // hashed customer link, shown once
      'email-invoice': () => composeInvoiceEmail(s, b), // L4 (RX-w4-15): typed email through the gated mail door; a blocked draft while Outbound email is off
      'text-invoice': () => composeInvoiceText(s, b), // RX-w4-16: typed text (or a text template) drafted through the phone send gate; refused while texting is not configured
      'load-price-list': () => items.loadRoofingPriceList(s), // field quick wins (A): idempotent per project
      // GHL lane 6 (272-273): money.edit for the document-level actions, owner/admin (OWNER set) for coupons and gift card stock
      'save-price': () => catalog.savePrice(s, b), 'save-coupon': () => catalog.saveCoupon(s, b), 'apply-coupon': () => catalog.applyCoupon(s, b), 'remove-coupon': () => catalog.removeCoupon(s, b),
      'issue-gift-card': () => gifts.issueGiftCard(s, b), 'redeem-gift-card': () => gifts.redeemGiftCard(s, b), 'void-gift-card': () => gifts.voidGiftCard(s, b),
      ...onlineActions(s, b), // wave 2 lane 17 (312-313): keys and switches, payment links, text to pay, orders, subscriptions, refunds, store settings
      'create-schedule': () => sched.createSchedule(s, b), 'update-schedule': () => sched.updateSchedule(s, b), 'set-schedule-status': () => sched.setScheduleStatus(s, b), 'run-schedule': () => sched.runScheduleNow(s, b),
      // roofr-d (325): all money.edit like every write here
      'save-invoice-lines': () => invLines.saveLines(s, b), 'set-profit-type': () => invLines.setProfitType(s, b), 'set-discount': () => invLines.setDiscount(s, b), 'set-adjusted-total': () => invLines.setAdjustedTotal(s, b), 'save-invoice-text': () => invLines.saveText(s, b),
      'add-payment-request': () => payReq.createRequest(s, b), 'cancel-payment-request': () => payReq.cancelRequest(s, b), 'update-payment-request': () => payReq.updateRequest(s, b), 'record-request-payment': () => payReq.recordRequestPayment(s, b),
      'quickbooks-sync': () => qbo.syncInvoice(s, b),
      ...kActions(s, b, can(req.auth, 'admin')), // roofr-k (333)
      ...w61Actions(s, b), // W6.1
      'bulk-products': () => bulkProducts(s, b), // W6.2 D-A6-037 (area: products)
      ...w63Actions(s, b), // W6.3 (area: taxes)
      ...w64dActions(s, b), // lane A (each 404 while its flag is off)
    };
    // Previous / Next: the template before or after the one this draft came from (inside the chosen category), applied with Replace.
    async function cycle(dir) {
      const d = await pay.readDocument(s, b.document_id);
      const nxt = await tpl.nextTemplate(s, { category: b.category || '', current_id: d.template_id, dir, kind: d.kind === 'credit' ? '' : d.kind });
      if (!nxt) { const e = new Error('No templates yet. Create one on the Templates tab or load the starters.'); e.crm = true; e.statusCode = 404; throw e; }
      return tpl.applyTemplate(s, { document_id: d.id, template_id: nxt.id, mode: 'replace' });
    }
    if (!actions[action]) { vm.statusCode = 400; vm.flash = vm.error = 'Unknown action'; }
    else if (GIFT_ACTION_NEEDS[action] && !giftDecision(perms, GIFT_ACTION_NEEDS[action])) { vm.statusCode = 403; vm.flash = vm.error = `Gift cards are deny-by-default: this needs pay.${'giftcards.' + GIFT_ACTION_NEEDS[action]}, or an owner or admin. Ask the workspace owner to change your role on Team.`; } // W6.2 D-A6-038
    else if (action === 'import-csv' && b.kind === 'invoices' && areaDecision(perms, 'transactions') === false) { vm.statusCode = 403; vm.flash = vm.error = 'Importing invoices needs pay.transactions. Ask the workspace owner to change your role on Team.'; } // W6.2 D-A6-029
    else if (action === 'bulk-products' && (b.bulk || b.bulk_action) === 'delete' && !perms.has('admin') && !perms.has('pay.products')) { vm.statusCode = 403; vm.flash = vm.error = 'Deleting products in bulk needs an owner, an admin, or pay.products. Archive them instead.'; } // W6.2
    else if (action === 'redeem-gift-card' && b.card_id && !giftDecision(perms, 'view')) { vm.statusCode = 403; vm.flash = vm.error = 'Redeeming by card number needs pay.giftcards.view. Type the gift card code instead.'; } // W6.2: card numbers are sequential, codes are not
    else if (!GIFT_ACTION_NEEDS[action] && ACTION_AREA[action] && areaDecision(perms, ACTION_AREA[action]) === false) { vm.statusCode = 403; vm.flash = vm.error = `Your role does not include this part of Payments (it needs pay.${ACTION_AREA[action]}). Ask the workspace owner to change your role on Team.`; }
    else if (!GIFT_ACTION_NEEDS[action] && (OWNER.has(action) || ONLINE_OWNER.has(action) || W61_OWNER.has(action) || W63_OWNER.has(action) || W64D_OWNER.has(action)) && !can(req.auth, 'admin') && !(ACTION_AREA[action] && !OWNER_ONLY_KEYS.has(action) && perms.has(`pay.${ACTION_AREA[action]}`) && areaDecision(perms, ACTION_AREA[action]) === true && !perms.has('admin')) && !(action === 'save-coupon' && couponKeyAllowed(req.auth))) { vm.statusCode = 403; vm.flash = vm.error = 'Only an owner or admin can do this.'; }
    else if ((action === 'delete-estimate' || action === 'delete-invoice') && !estimateDeleteAllowed(req.auth)) { vm.statusCode = 403; vm.flash = vm.error = `Only an owner or admin can delete ${action === 'delete-invoice' ? 'an invoice' : 'an estimate'}.`; }
    else {
      try {
        vm.result = await actions[action]();
        vm.flash = (action === 'email-invoice' || action === 'text-invoice') && vm.result?.preview ? (action === 'text-invoice' ? 'Invoice text preview.' : 'Invoice email preview.') : DONE[action];
        const TPL_TAB = new Set(['save-template', 'archive-template', 'restore-template', 'duplicate-template', 'load-starters']);
        const SPEC_TAB = new Set(['load-specs', 'save-spec']);
        const doc = action === 'delete-estimate' || action === 'delete-invoice' || TPL_TAB.has(action) || SPEC_TAB.has(action) ? null : action === 'create-document' || action === 'convert' || action === 'convert-to-estimate' || action === 'invoice-from-proposal' || action === 'duplicate' ? vm.result.id : action === 'apply-credit' ? (b.credit_id || b.document_id) : action === 'move-payment' ? vm.result.from_id : b.document_id;
        const toTab = action === 'convert-to-estimate' ? 'estimates' : action === 'convert' || action === 'invoice-from-proposal' ? 'invoices' : action === 'duplicate' ? `${vm.result.kind}s` : TPL_TAB.has(action) ? 'templates' : SPEC_TAB.has(action) ? 'specs' : tab;
        const tplQ = (action === 'save-template' || action === 'duplicate-template') && vm.result?.id ? { template: String(vm.result.id) } : {};
        if (action !== 'doc-link' && !(action === 'email-invoice' && vm.result?.preview) && !(action === 'text-invoice' && vm.result?.preview) && !ONLINE_STAY.has(action) && !W61_STAY.has(action)) vm.redirect = link(ctx, { tab: toTab, ...(doc ? { doc: String(doc) } : {}), ...tplQ, saved: action });
      } catch (e) {
        if (!e.crm) throw e;
        vm.statusCode = e.statusCode; vm.flash = vm.error = e.message;
      }
    }
  }
  const extra = { tab, base: baseOf(ctx), canManage: can(req.auth, 'admin'), giftCan: { view: giftDecision(perms, 'view'), issue: giftDecision(perms, 'issue'), void: giftDecision(perms, 'void') }, canEdit: await team.can(s, 'money.edit'), units: pay.UNITS, methods: pay.METHODS, saved: b.saved || '', newDocLink: b.action === 'doc-link' && vm.result?.public_path ? vm.result.public_path : null, newPayLink: ONLINE_STAY.has(b.action) && vm.result?.public_path ? vm.result.public_path : null, payResult: ONLINE_STAY.has(b.action) ? vm.result : null, w61Result: W61_STAY.has(b.action) && !vm.error ? vm.result : null, adding: b.add === '1', preContact: Number(b.contact_id) || 0, preOpp: Number(b.opportunity_id) || 0, requestKey: randomUUID() };
  extra.canRebalance = extra.canEdit && req.apps?.has('field');
  const keepInvoicePreview = (b.action === 'email-invoice' || b.action === 'text-invoice') && vm.result?.preview;
  const shownDoc = b.doc || ((vm.error || keepInvoicePreview) && /^\d+$/.test(String(b.document_id || '')) ? b.document_id : null); // P14b: a refused action leaves the document on screen so it can be fixed
  if (shownDoc) { try { extra.doc = await pay.readDocument(s, shownDoc); } catch (e) { if (!e.crm) throw e; } }
  // r11-crm BQ-04: the proposal an invoice came from (link back), a PDF link for every document, and the signed
  // proposals ready to invoice (Invoices tab).
  if (extra.doc) { extra.doc.source_proposal = await pay.sourceProposal(s, extra.doc); extra.doc.source_doc = extra.doc.source_proposal ? null : await pay.sourceDocument(s, extra.doc); extra.doc.pdf_path = `/crm/export/document.pdf?project=${s.projectId}&doc=${extra.doc.id}`; }
  // roofr-d (325): the invoice editor's item grid, customer totals, payment requests and QuickBooks link state.
  if (extra.doc?.kind === 'invoice') {
    extra.invoice = await invLines.editorState(s, extra.doc);
    extra.requests = await payReq.listRequests(s, extra.doc.id, extra.doc);
    extra.requestSummary = payReq.requestSummary(extra.requests, extra.doc);
    extra.paymentReady = await payReq.readinessOf(s, extra.doc);
    extra.paymentGateMessage = extra.paymentReady.ready || Number(extra.doc.paid_cents) > 0 ? null : payReq.incompleteMessage(extra.paymentReady.missing); // Roofr RX-w4-13: the same words the server refuses with
    extra.quickbooks = await qbo.readLink(s, extra.doc.id);
    extra.emailTemplates = await templatesFor(s, 'invoice').catch(() => []); // Roofr L5 (RX-w5-28): Invoices templates in the invoice email
    extra.emailDialog = await dialogChoices(s, 'invoice', { jobId: extra.doc.field_job_id ?? null }).catch(() => ({ templates: [], files: [] })); // Roofr L5 (RX-w4-15): saved templates, snippets and the job's files
    extra.emailPreview = b.action === 'email-invoice' && vm.result?.preview ? vm.result : null;
    if (b.action === 'email-invoice' && (extra.emailPreview || vm.error)) {
      extra.emailForm = Object.fromEntries(['subject', 'body', 'cc', 'bcc', 'button_label', 'email_style', 'template'].map(key => [key, String(b[key] ?? '')]));
      extra.emailForm.attach = [].concat(b.attach || []).map(String);
    }
    extra.textDialog = await textDialogChoices(s).catch(() => ({ templates: [] })); // RX-w4-16: the project's text templates
    extra.textPreview = b.action === 'text-invoice' && vm.result?.preview ? vm.result : null;
    if (b.action === 'text-invoice' && (extra.textPreview || vm.error)) {
      extra.textForm = Object.fromEntries(['body', 'template'].map(key => [key, String(b[key] ?? '')]));
    }
  }
  await kData(s, b, extra, tab); // roofr-k (333): invoice list page, customer-copy choices, invoice defaults
  await w63Data(s, b, extra, tab); // W6.3
  await w64dData(s, b, extra, tab); // lane A (no key while every flag is off)
  await w61Data(s, b, extra, tab); // W6.1: recipients, revisions, the phone-charge panel, product pictures, the Layout and reminders tab
  if (tab === 'invoices') extra.signedProposals = await pay.signedProposals(s);
  if (KIND_OF[tab]) {
    const all = await pay.listDocuments(s, KIND_OF[tab]);
    extra.docStatuses = [...new Set(all.map((d) => d.status))].sort();
    extra.docFilter = { q: lists.clean(b.q), status: extra.docStatuses.includes(b.status) ? b.status : '' };
    extra.documents = lists.textFilter(lists.valueFilter(all, 'status', extra.docFilter.status, extra.docStatuses), extra.docFilter.q, ['number', 'contact_name', 'title']);
    extra.docTotal = all.length;
    // Estimates & credits list rebuild: rows name their job and carry the full state-gated action
    // menu the document page already allows (the estimates list used to offer Delete and nothing else).
    const jobIds = [...new Set(extra.documents.map((d) => d.field_job_id).filter(Boolean))];
    if (jobIds.length) {
      const jobRows = await q(`SELECT id, job_code FROM field_jobs WHERE workspace_id=? AND project_id=? AND id IN (${jobIds.map(() => '?').join(',')})`, [s.workspaceId, s.projectId, ...jobIds]).catch(() => []);
      const codeOf = new Map(jobRows.map((j) => [Number(j.id), j.job_code]));
      for (const d of extra.documents) d.job_code = codeOf.get(Number(d.field_job_id)) || '';
    }
    if (KIND_OF[tab] === 'estimate') for (const d of extra.documents) d.actions = estimateRowActions(d, { canEdit: extra.canEdit, canManage: extra.canManage });
    // Outstanding provenance: the KPI total comes from Books open items (Job A/R plus issued
    // invoices), so Job A/R rows with no invoice never appeared under it and the tile could not
    // be tied out from this page. Surface them, with their aging bucket, as the breakdown.
    if (['invoices', 'estimates'].includes(tab)) {
      try {
        const { listOpenItems } = await import('../books/open-items.js');
        const ar = await listOpenItems(s, 'ar', { state: 'open' });
        extra.openAr = (ar.rows || []).filter((r) => r.kind === 'ar');
        extra.openArTotal = extra.openAr.reduce((sum, r) => sum + Number(r.balance_cents || 0), 0);
      } catch { extra.openAr = null; }
    }
  }
  extra.gateway = await publicStatus(s, 'invoice'); // Lane 1: the Integrate Payment Gateway banner and the KPI below
  // 109: credits applied, invoices a credit or a payment can go to, named tax rates, financing terms.
  if (extra.doc) {
    extra.doc.credits = await payx.creditsForDocument(s, extra.doc);
    if (extra.doc.kind !== 'estimate') extra.openInvoices = await payx.openInvoicesFor(s, extra.doc.contact_id, extra.doc.id);
  }
  extra.taxRates = await payx.listTaxRates(s).catch(() => []);
  if (tab === 'settings') extra.docSettings = await docSettings(s.workspaceId, s.projectId); // branded documents
  if (tab === 'settings') { // Lane 1: receipts, per-event customer notifications, team notifications, tax wording
    extra.prefs = await prefs.getPrefs(s);
    extra.notifyTemplates = await prefs.listTemplates(s);
    extra.teamChoices = await prefs.teamChoices(s);
    extra.teamEvents = prefs.TEAM_EVENTS;
  }
  if (tab === 'settings') extra.allTaxRates = await payx.listTaxRates(s, { archived: true }).catch(() => []); // archived ones can be unarchived
  if (tab === 'settings' || extra.doc?.kind === 'estimate') extra.financing = await payx.listFinancing(s).catch(() => []);
  if (extra.doc?.kind === 'estimate') extra.financingLines = payx.financingLines(Number(extra.doc.total_cents), extra.financing || []);
  const productFilter = extra.doc ? { office: await documentOffice(s, extra.doc) } : {};
  if (tab === 'products' || extra.doc) extra.products = (await pay.listProducts(s, productFilter)).map((p) => costView(p));
  if (tab === 'products' && extra.products) {
    extra.offices = await q('SELECT id,name,active FROM workspace_locations WHERE workspace_id=? ORDER BY name,id', [s.workspaceId]);
    const editId = b.product || b.duplicate_product || b.product_id;
    extra.duplicateProduct = Boolean(b.duplicate_product && !b.product);
    extra.editProduct = editId ? extra.products.find((p) => String(p.id) === String(editId)) || null : null;
    extra.productTotal = extra.products.length;
    extra.bulkCollections = (await q("SELECT id, name FROM crm_store_collections WHERE workspace_id=? AND project_id=? AND kind='manual' ORDER BY name LIMIT 100", [s.workspaceId, s.projectId])).map((c) => ({ id: Number(c.id), name: c.name })); // W6.2 D-A6-037
    extra.productFilter = { q: lists.clean(b.q), taxable: ['yes', 'no'].includes(b.taxable) ? b.taxable : '' };
    extra.products = lists.textFilter(extra.products, extra.productFilter.q, ['name', 'description']);
    if (extra.productFilter.taxable) extra.products = extra.products.filter((p) => (Number(p.taxable) ? 'yes' : 'no') === extra.productFilter.taxable);
  }
  extra.pickCategories = items.PICK_CATEGORIES; // field quick wins (A)
  if (tab === 'products' || extra.doc) extra.priceList = await items.priceListState(s);
  // 145: templates for "Start from" and the editor's template bar; previous documents to start from; the spec library.
  extra.categories = tpl.CATEGORIES;
  if (KIND_OF[tab] || extra.doc) {
    extra.templates = await tpl.listTemplates(s, { kind: KIND_OF[tab] || '' });
    extra.previousDocs = await q(`SELECT d.id, d.kind, d.number, d.title, d.total_cents, c.name AS contact_name FROM crm_documents d JOIN crm_contacts c ON c.id=d.contact_id WHERE d.workspace_id=? AND d.project_id=? AND d.kind IN ('estimate','invoice') AND d.status NOT IN ('draft','void') ORDER BY d.id DESC LIMIT 60`, [s.workspaceId, s.projectId]);
  }
  if (extra.doc) {
    extra.doc.template = extra.doc.template_id ? await tpl.readTemplate(s, extra.doc.template_id).catch(() => null) : null;
    extra.doc.scope_text = tpl.scopeToText(extra.doc.scope);
    extra.specCount = await tpl.specCount();
    extra.specQ = String(b.spec_q || '').slice(0, 60);
    extra.specPick = extra.specCount ? await tpl.specPickFor(s, { search: b.spec_q || '', chosen: extra.doc.spec_refs }) : [];
  }
  if (tab === 'templates') {
    extra.templateFilter = { category: tpl.CATEGORY_KEYS.includes(b.category) ? b.category : '', search: String(b.q || '').slice(0, 60), archived: b.archived === '1' };
    extra.templateList = await tpl.listTemplates(s, { ...extra.templateFilter });
    extra.starterCount = tpl.readSeed('estimate-templates.json').length;
    if (b.template) { try { extra.template = await tpl.readTemplate(s, b.template); extra.template.scope_text = tpl.scopeToText(extra.template.scope); } catch (e) { if (!e.crm) throw e; } }
    extra.specCount = await tpl.specCount();
    extra.specPick = extra.specCount ? await tpl.listSpecSheets(s, { limit: 400, plus: extra.template?.spec_refs || [] }) : [];
  }
  if (tab === 'specs') {
    extra.specFilter = { search: String(b.q || '').slice(0, 60), manufacturer: String(b.manufacturer || '').slice(0, 80), category: tpl.SPEC_CATEGORIES.includes(b.category) ? b.category : '' };
    extra.specs = await tpl.listSpecSheets(s, { ...extra.specFilter, limit: 300 });
    extra.specCount = await tpl.specCount();
    extra.specManufacturers = await tpl.specManufacturers();
    extra.specCategories = tpl.SPEC_CATEGORIES;
    extra.specSeedCount = tpl.readSeed('spec-sheets.json').length;
  }
  if (tab === 'transactions') extra.transactions = await pay.transactions(s);
  if (tab === 'requests') extra.pendingRequests = await payReq.listPending(s, { page: b.page }); // L4 (RX-w4-21)
  if (ONLINE_TAB_KEYS.has(tab) || tab === 'transactions') Object.assign(extra, await onlineTabData(s, tab, b)); // wave 2 lane 17
  // GHL lane 6: catalog prices on the Products tab and the line picker, coupons, gift cards and recurring schedules.
  if (tab === 'products' || tab === 'coupons' || extra.doc) extra.prices = (await catalog.listPrices(s, productFilter)).map((p) => costView(p, 'amount_cents'));
  if (tab === 'coupons') { extra.couponFilter = ['active', 'scheduled', 'expired', 'archived'].includes(b.status) ? b.status : ''; extra.coupons = await catalog.listCoupons(s, { status: extra.couponFilter }); extra.products = extra.products || await pay.listProducts(s); }
  if (tab === 'coupons' && (b.coupon || b.coupon_id)) extra.editCoupon = (await catalog.listCoupons(s)).find((c) => String(c.id) === String(b.coupon || b.coupon_id)) || null;
  if (tab === 'giftcards') {
    extra.giftCards = await gifts.listGiftCards(s);
    extra.giftAnalytics = await giftCardAnalytics(s); // W6.2 GHL-191
    if (b.card) { try { extra.giftCard = await gifts.readGiftCard(s, b.card); } catch (e) { if (!e.crm) throw e; } }
  }
  if (tab === 'recurring') {
    const allSchedules = await sched.listSchedules(s);
    extra.scheduleStatuses = ['active', 'paused', 'ended'];
    extra.scheduleFilter = { q: lists.clean(b.q), status: extra.scheduleStatuses.includes(b.status) ? b.status : '' };
    extra.schedules = lists.textFilter(lists.valueFilter(allSchedules, 'status', extra.scheduleFilter.status, extra.scheduleStatuses), extra.scheduleFilter.q, ['name', 'contact_name', 'template_title']);
    extra.scheduleTotal = allSchedules.length;
    extra.scheduleUnits = ['week', 'month'];
    extra.templateInvoices = await q("SELECT d.id, d.number, d.title, d.total_cents, c.name AS contact_name FROM crm_documents d JOIN crm_contacts c ON c.id=d.contact_id AND c.workspace_id=d.workspace_id WHERE d.workspace_id=? AND d.project_id=? AND d.kind='invoice' AND d.status<>'void' ORDER BY d.id DESC LIMIT 200", [s.workspaceId, s.projectId]);
    await sched.ensureScheduleJob();
  }
  extra.settings = await pay.settings(s);
  extra.contacts = (await crm.listContacts(s, { limit: 100 })).items.map((c) => ({ id: c.id, name: c.name }));
  extra.opportunities = await q('SELECT id, title, contact_id FROM crm_opportunities WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY id DESC LIMIT 200', [s.workspaceId, s.projectId]);
  // Direct job actions open the same draft composer. The bounded picker may omit older jobs.
  const onlyJobs = await team.jobFilterSql(s, 'j.id'); // r11: assigned-only roles pick only their jobs
  const jobPicker = `SELECT j.id, j.job_code, j.contact_id, c.name AS customer_name FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id WHERE j.workspace_id=? AND j.project_id=? AND j.archived_at IS NULL${await notTrashed('j')}${onlyJobs.sql}`;
  const jobArgs = [s.workspaceId, s.projectId, ...onlyJobs.args];
  extra.jobs = await q(`${jobPicker} ORDER BY j.id DESC LIMIT 300`, jobArgs);
  extra.job = b.job ? extra.jobs.find((jb) => String(jb.id) === String(b.job)) || null : null;
  const fromJob = req.method === 'GET' && extra.base === '/field/payments' && extra.adding && b.from_job === '1' && ['invoices', 'estimates'].includes(tab);
  if (fromJob) {
    const requestedJob = Number(b.job);
    if (!extra.job && typeof b.job === 'string' && /^[1-9]\d*$/.test(b.job) && Number.isSafeInteger(requestedJob)) {
      extra.job = await one(`${jobPicker} AND j.id=? LIMIT 1`, [...jobArgs, requestedJob]);
      if (extra.job) extra.jobs.unshift(extra.job);
    }
    // If the job was removed, reassigned, archived or lost its customer, do not silently open an unlinked draft.
    extra.jobDraftUnavailable = !extra.job?.contact_id;
  }
  // The customer list stops at 100 contacts. A job's customer (and a ?contact_id= link) must still be pickable, or the
  // form falls back to the first contact and the draft is refused as "That job belongs to another customer".
  const listed = new Set(extra.contacts.map((c) => Number(c.id)));
  for (const jb of extra.jobs) if (jb.contact_id && !listed.has(Number(jb.contact_id))) { listed.add(Number(jb.contact_id)); extra.contacts.push({ id: jb.contact_id, name: jb.customer_name || `Contact ${jb.contact_id}` }); }
  if (extra.preContact && !listed.has(extra.preContact)) {
    const pc = await one('SELECT id, name FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [extra.preContact, s.workspaceId, s.projectId]);
    if (pc) extra.contacts.push({ id: pc.id, name: pc.name });
  }
  const sum = await pay.summary(s);
  // Fix loop Dec 8 2026 (stress test #2): draft invoices are excluded from Outstanding, so a company
  // whose open invoices are all drafts saw $0.00 while real money sat in drafts. Surface the draft
  // total as its own honestly-labelled tile instead of hiding it.
  const draftKind = KIND_OF[tab] || 'invoice'; // F1/B7: the drafts tile follows the tab's own kind, so it equals the sum of the draft rows listed on that tab
  const draftRow = await one("SELECT COALESCE(SUM(total_cents),0) AS drafts FROM crm_documents WHERE workspace_id=? AND project_id=? AND kind=? AND status='draft'", [s.workspaceId, s.projectId, draftKind]).catch(() => null);
  vm.kpis = [{ label: 'Outstanding', value: pay.money(sum.outstanding) }, { label: 'Overdue', value: pay.money(sum.overdue) }, { label: 'Collected (recorded)', value: pay.money(sum.collected) }, ...(draftRow && Number(draftRow.drafts) > 0 ? [{ label: 'In drafts (not sent)', value: pay.money(Number(draftRow.drafts)) }] : []), { label: 'Online payment', value: extra.gateway.ready ? 'On' : 'Off' }];
  const canOpenTab = (key) => {
    if (key === 'giftcards') return giftDecision(perms, 'view');
    const area = tabAreaOf(key);
    return !area || areaDecision(perms, area) !== false;
  };
  const documentAction = KIND_OF[tab] ? `+ New ${KIND_OF[tab]}` : null;
  const addAction = documentAction || { products: '+ Add product', templates: '+ New template', specs: '+ Add spec sheet' }[tab];
  const actions = [];
  if (extra.canEdit && !extra.doc && !extra.adding && addAction) {
    actions.push({ label: addAction, href: link(ctx, { tab, add: '1' }) + (documentAction ? '#document-draft-form' : ''), primary: true });
    if (tab === 'estimates') actions.push({ label: '+ New invoice', href: link(ctx, { tab: 'invoices', add: '1' }) + '#document-draft-form' });
  }
  vm.head = {
    title: 'Payments',
    tabs: TABS.filter(([k]) => canOpenTab(k)).map(([k, l]) => ({ label: l, href: link(ctx, { tab: k }), active: tab === k })),
    actions,
  };
  vm.extra = extra;
  return vm;
}
registerTool('crm/payments', paymentsPage, { cost: 'local', readActions: ['item-search', 'invoice-item-search', ...W61_READS] });
registerTool('field/payments', paymentsPage, { cost: 'local', readActions: ['item-search', 'invoice-item-search', ...W61_READS] }); // 145: the same page inside the Field app

// ---- r12-crm ----
// BUG-057: deleting an estimate is owner/admin (plus money.edit, like every write here). Editing estimates already takes
// an API key with the write scope, so a key whose user is an owner or admin may delete one too.
// W6.1 GHL-161: an API key may save coupons when the key has the write scope AND belongs to an owner or admin (a key never holds admin
// itself, src/security.js can()). The coupon rules (dates, limits, one use per customer) are the same code as the page's.
function couponKeyAllowed(auth) {
  return !!auth && auth.kind === 'api-key' && ['owner', 'admin'].includes(auth.user?.role) && can(auth, 'write');
}
function estimateDeleteAllowed(auth) {
  if (!auth) return false;
  if (auth.kind === 'api-key') return ['owner', 'admin'].includes(auth.user?.role) && can(auth, 'write');
  return can(auth, 'admin');
}
DONE['delete-estimate'] = 'Estimate deleted.';
DONE['delete-invoice'] = 'Deleted. It is gone from the books; nothing was emailed.'; // 145
DONE['rename-document'] = 'Renamed. The PDF downloads under the new name.';
DONE['rename-customer'] = 'Customer name saved. The contact, the job and this PDF show it.';
Object.assign(DONE, ONLINE_DONE); // wave 2 lane 17
