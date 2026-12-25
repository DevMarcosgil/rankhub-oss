// Roofr walk lane K (2026-10-30): the pieces of the Payments page that the invoice list and invoice settings add, kept in one
// place so crm-payments.js only gains a few hook lines. Logic: src/crm/invoice-list.js and src/crm/invoice-defaults.js.
import * as list from '../crm/invoice-list.js';
import * as defaults from '../crm/invoice-defaults.js';
import { invoiceRowActions } from '../crm/pay-list-actions.js';
import { fail } from '../crm/store.js';

export const K_WORDS = {
  'save-invoice-defaults': 'Invoice defaults saved. New invoices start with this memo and footer; the next invoice number is updated.',
  'save-invoice-view': 'Customer copy updated. The PDF now follows these choices.',
};

// admin = the signed-in login is an owner or admin (defaults are settings, like Payment settings).
export function kActions(s, b, admin) {
  return {
    'save-invoice-defaults': () => { if (!admin) fail(403, 'Only an owner or admin can do this.'); return defaults.saveDefaults(s, b); },
    'save-invoice-view': () => defaults.saveView(s, b),
  };
}

// Adds what the Invoices tab, an invoice page and the Settings tab need to render.
export async function kData(s, b, extra, tab) {
  if (tab === 'invoices' && !extra.doc) {
    extra.invList = await list.invoiceList(s, b);
    // The list menu already carried View / PDF / Open job / Void / Delete; attach the missing
    // state-gated actions (Edit, Issue, Record payment, Duplicate, Copy to estimate) per row.
    for (const r of extra.invList.rows) r.actions = invoiceRowActions(r, { canEdit: extra.canEdit });
    extra.invListQuery = { invs: extra.invList.statuses.join(','), invq: extra.invList.search, invsort: `${extra.invList.sort.key}:${extra.invList.sort.dir}` };
  }
  if (extra.doc?.kind === 'invoice') extra.invView = defaults.lineColumns(extra.doc);
  if (tab === 'settings') extra.invDefaults = await defaults.readDefaults(s);
}
