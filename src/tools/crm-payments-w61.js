// W6.1 (GHL parity 6.1): the pieces of the Payments page that invoices, estimates and payments gained, kept in one place so
// crm-payments.js only gains a few hook lines. Logic: src/crm/pay-invoice-w61.js, pay-attach-w61.js, pay-contract-w61.js,
// pay-perm-w61.js and the layout and tax ID helpers in src/crm/doc-brand.js.
import * as inv from '../crm/pay-invoice-w61.js';
import * as att from '../crm/pay-attach-w61.js';
import * as contract from '../crm/pay-contract-w61.js';
import { saveLayout, readLayout, LAYOUT_LABELS, LOGO_POSITIONS } from '../crm/doc-brand.js';
import { PAY_PRESETS } from '../crm/pay-perm-w61.js';
import * as team from '../field/team.js';
import * as online from '../crm/online-pay.js';
import { publicStatus } from '../crm/online-pay.js';
import { listTemplates as contractTemplates } from '../crm/contracts.js';
import { q } from '../db.js';
import { fail } from '../crm/store.js';
import { listProducts } from '../crm/payments.js';
import { listPrices } from '../crm/catalog.js';

export const W61_WORDS = {
  'set-tip': 'Tip saved. It is a line on the invoice, so it is part of the total.',
  'link-deal': 'Deal link saved.', 'save-auto-link': 'Saved. New documents link to the customer\'s one open deal.',
  'save-contact-tax-id': 'Client tax ID saved. It prints on this customer\'s invoices and estimates from now on.',
  'preview-merge': 'This is what the text will print once the document is sent. Nothing was changed.',
  'revise-invoice': 'Invoice changed. Everything already paid stays on it; the change is in the history below.',
  'save-reminder-rule': 'Reminder saved.', 'delete-reminder-rule': 'Reminder deleted.', 'toggle-reminders': 'Saved.',
  'send-invoice': 'Message written. While Outbound email is off it is a draft in the conversation with the customer, and a text is always a draft. Nothing is sent.',
  'phone-charge': 'Done. The card number was typed only on the processor\'s own page; RankHub never saw it.',
  'add-doc-file': 'File attached.', 'remove-doc-file': 'File removed.', 'save-product-image': 'Picture saved.', 'remove-product-image': 'Picture removed.',
  'add-recipient': 'Recipient added. Copy their link now: it is shown once.', 'remove-recipient': 'Recipient removed. Their link stops working.',
  'save-layout': 'Invoice layout saved.', 'save-contract-items': 'Contract products saved.', 'add-pay-roles': 'Roles added on Team.',
};
// Owner or admin (or a role that holds pay.settings): these change how every customer paper looks, reads or is billed.
export const W61_OWNER = new Set(['save-layout', 'save-auto-link', 'save-reminder-rule', 'delete-reminder-rule', 'save-contract-items', 'add-pay-roles', 'save-product-image', 'remove-product-image']);
// Actions that stay on the page to show a one-time result (a link, a hosted card page, a preview).
export const W61_STAY = new Set(['phone-charge', 'add-recipient', 'preview-merge']);
export const W61_READS = ['invoice', 'payments-for'];

export const w61Actions = (s, b) => ({
  'set-tip': () => inv.setTip(s, b), 'link-deal': () => inv.linkDeal(s, b), 'save-auto-link': () => inv.setAutoLink(s, b),
  'save-contact-tax-id': () => inv.saveContactTaxId(s, b), 'preview-merge': () => inv.previewMerge(s, b), 'revise-invoice': () => inv.reviseInvoice(s, b),
  'save-reminder-rule': () => inv.saveRule(s, b), 'delete-reminder-rule': () => inv.deleteRule(s, b), 'toggle-reminders': () => inv.setInvoiceReminders(s, b),
  'send-invoice': () => inv.sendInvoice(s, b), 'phone-charge': () => inv.phoneCharge(s, b),
  'add-doc-file': () => att.addDocFile(s, b), 'remove-doc-file': () => att.removeDocFile(s, b), 'save-product-image': () => att.saveProductImage(s, b), 'remove-product-image': () => att.removeProductImage(s, b),
  'add-recipient': () => att.addRecipient(s, b), 'remove-recipient': () => att.removeRecipient(s, b),
  'save-layout': () => saveLayout(s.workspaceId, s.projectId, b), 'save-contract-items': () => contract.saveItems(s, b),
  'add-pay-roles': () => addPayRoles(s),
});

// Adds the presets that are not there yet, by name (an existing role of the same name is left exactly as it is).
export async function addPayRoles(s) {
  const have = new Set((await team.listRoles(s)).map((r) => r.name));
  const made = [];
  for (const p of PAY_PRESETS) {
    if (have.has(p.name)) continue;
    await team.createRole(s, { name: p.name, permissions: p.permissions });
    made.push(p.name);
  }
  return { made, kept: PAY_PRESETS.map((p) => p.name).filter((n) => !made.includes(n)) };
}

// GET read actions: one invoice by id, and the money of one contact or deal. Gated by money.view on the page.
export async function w61Read(s, b) {
  if (b.read_action === 'invoice') return { state: 'ok', invoice: await inv.readInvoice(s, b.document_id || b.id) };
  const contactId = b.contact_id ? Number(b.contact_id) : null; const dealId = b.deal_id ? Number(b.deal_id) : null;
  if (!contactId && !dealId) fail(400, 'Choose a contact_id or a deal_id');
  // paymentsFor applies the contact and deal visibility gates (assigned-only logins get 404).
  return { state: 'ok', payments: await inv.paymentsFor(s, { contactId, dealId }) };
}

// What the document editor, the Products tab and the new Layout and reminders tab need to render.
export async function w61Data(s, b, extra, tab) {
  if (extra.doc && extra.doc.kind !== 'credit') {
    const d = extra.doc;
    extra.recipients = d.status === 'draft' ? [] : await att.listRecipients(s, d.id);
    extra.fileLimits = { count: att.DOC_FILE_MAX_COUNT, mb: att.DOC_FILE_MAX_BYTES / 1048576, recipients: att.RECIPIENT_MAX };
    if (d.kind === 'invoice') {
      extra.revisions = await inv.listRevisions(s, d.id);
      if (['issued', 'partial'].includes(d.status)) {
        extra.phone = { gateway: await publicStatus(s, 'invoice'), cards: await online.listMethods(s, d.contact_id) };
      }
    }
  }
  if (tab === 'products') {
    const rows = await q('SELECT product_id FROM crm_product_images WHERE workspace_id=? AND project_id=?', [s.workspaceId, s.projectId]);
    extra.productImages = new Set(rows.map((r) => Number(r.product_id)));
  }
  if (tab === 'docs') {
    extra.layout = await readLayout(s.workspaceId, s.projectId);
    extra.layoutDefaults = LAYOUT_LABELS; extra.logoPositions = LOGO_POSITIONS;
    extra.rules = await inv.listRules(s);
    extra.ruleKinds = inv.KIND_LABELS; extra.ruleVars = inv.REMINDER_VARS; extra.ruleDefaults = inv.DEFAULT_REMINDER; extra.ruleMax = inv.REMINDER_MAX;
    extra.autoLink = await inv.autoLinkOn(s);
    extra.payPresets = PAY_PRESETS;
    extra.contractTemplates = await contractTemplates(s);
    extra.products = await listProducts(s);
    extra.prices = await listPrices(s);
    if (b.contract_template) extra.contractItems = await contract.listItems(s, 'template', b.contract_template);
    extra.contractTemplateId = Number(b.contract_template) || 0;
  }
}
