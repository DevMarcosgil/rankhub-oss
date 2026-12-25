// W6.3 (GHL parity 6.3): the taxes part of the Payments page, kept in one place so crm-payments.js only gains a few hook lines.
// Logic: src/crm/tax-db-w63.js (database) and src/crm/tax-w63.js (pure rules). Permission: the pay.taxes key (src/crm/pay-perm-w61.js);
// a role with no pay.* key needs an owner or admin for the settings-type actions, like every tax action before it.
import * as tax from '../crm/tax-db-w63.js';

export const W63_WORDS = {
  'save-tax-category': 'Tax category saved. Lines added from a product with this category follow its rule from now on; lines already on a document keep theirs.',
  'save-tax-location': 'Rate saved.', 'remove-tax-location': 'Rate removed.', 'import-tax-locations': 'Rates imported.',
  'save-tax-options': 'Tax options saved. They apply to documents made from now on; a document that already exists keeps how it was priced.',
  'apply-auto-tax': 'Rate picked from the customer\'s address.',
};
export const W63_OWNER = new Set(['save-tax-category', 'save-tax-location', 'remove-tax-location', 'import-tax-locations', 'save-tax-options']);
export const w63Actions = (s, b) => ({
  'save-tax-category': () => tax.saveCategory(s, b), 'save-tax-location': () => tax.saveLocation(s, b), 'remove-tax-location': () => tax.removeLocation(s, b),
  'import-tax-locations': () => tax.importLocations(s, b), 'save-tax-options': () => tax.saveTaxOptions(s, b), 'apply-auto-tax': () => tax.applyAutoTax(s, b),
});
export async function w63Data(s, b, extra, tab) {
  if (tab === 'taxes') {
    extra.taxCategories = await tax.listCategories(s, { archived: true });
    extra.taxLocations = await tax.listLocations(s, { limit: 200 });
  }
  if (tab === 'products' || extra.doc) extra.taxCategoryChoices = await tax.listCategories(s);
}
