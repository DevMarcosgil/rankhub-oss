// W6.1 D-A6-001: six payment permissions that can be given one by one, with role presets. Pure: no database, no imports, so
// src/field/team.js can list the keys and the Payments page can ask one question: may this login use this part of Payments?
//
// How it composes with what exists. A role that holds none of the six keys behaves exactly as before: money.view sees Payments,
// money.edit changes documents and payments, and keys, switches, tax rates, refunds and coupons stay with owners and admins. The moment a
// role holds ANY of the six keys it is "granular": it gets only the parts it holds (and money.view / money.edit still open the page and
// the writes), and holding the key for a part lifts that part's owner-only actions for it (so a role with pay.settings can save the
// payment settings without being an admin). Owners and admins hold everything. Nothing here widens an existing role.
export const PAY_AREAS = ['orders', 'subscriptions', 'transactions', 'taxes', 'products', 'settings'];
export const PAY_PERMISSIONS = PAY_AREAS.map((a) => `pay.${a}`);
export const PAY_LABELS = {
  'pay.orders': 'Payments: orders (see them, fulfil, cancel)',
  'pay.subscriptions': 'Payments: subscriptions and saved cards',
  'pay.transactions': 'Payments: transactions (record, reverse and move payments, refunds, charge a card)',
  'pay.taxes': 'Payments: tax rates and zones',
  'pay.products': 'Payments: products, prices, coupons, gift cards, payment links, store stock',
  'pay.settings': 'Payments: settings (keys, switches, invoice layout, reminders, notifications)',
};
// Role presets: names and permission lists an owner can apply from the Payments settings.
export const PAY_PRESETS = [
  { name: 'Billing clerk', permissions: ['jobs.view', 'money.view', 'money.edit', 'documents.view', 'pay.orders', 'pay.subscriptions', 'pay.transactions'] },
  { name: 'Catalog manager', permissions: ['jobs.view', 'money.view', 'money.edit', 'documents.view', 'pay.products'] },
  { name: 'Payments admin', permissions: ['jobs.view', 'money.view', 'money.edit', 'documents.view', ...PAY_PERMISSIONS] },
];
// The part of Payments a tab belongs to (a tab not listed is open to anyone with money.view).
export const TAB_AREA = { orders: 'orders', abandoned: 'orders', subscriptions: 'subscriptions', transactions: 'transactions', products: 'products', coupons: 'products', giftcards: 'products', links: 'products', store: 'products', taxes: 'taxes', settings: 'settings', online: 'settings' };
// The part of Payments an action belongs to (an action not listed is a plain document edit: money.edit as before).
export const ACTION_AREA = {
  'fulfill-order': 'orders', 'mark-order-paid': 'orders', 'cancel-order': 'orders', 'import-csv': 'orders',
  'create-subscription': 'subscriptions', 'modify-subscription': 'subscriptions', 'remove-pay-method': 'subscriptions', 'set-default-pay-method': 'subscriptions',
  'record-payment': 'transactions', 'reverse-payment': 'transactions', 'move-payment': 'transactions', 'refund-transaction': 'transactions', 'record-request-payment': 'transactions', 'apply-credit': 'transactions', 'phone-charge': 'transactions',
  'save-tax-rate': 'taxes', 'set-tax-rate': 'taxes', 'save-tax-category': 'taxes', 'save-tax-location': 'taxes', 'remove-tax-location': 'taxes', 'import-tax-locations': 'taxes', 'save-tax-options': 'taxes', 'apply-auto-tax': 'taxes', 'save-tax-region': 'taxes', 'remove-tax-region': 'taxes', 'save-tax-zone': 'taxes', 'remove-tax-zone': 'taxes',
  'save-product': 'products', 'bulk-products': 'products', 'save-price': 'products', 'load-price-list': 'products', 'save-coupon': 'products', 'issue-gift-card': 'products', 'void-gift-card': 'products', 'save-link': 'products', 'rotate-link': 'products', 'set-link-status': 'products',
  'save-store-product': 'products', 'adjust-stock': 'products', 'save-collection': 'products', 'remove-collection': 'products', 'set-collection-products': 'products', 'moderate-review': 'products', 'save-product-image': 'products', 'remove-product-image': 'products',
  'save-settings': 'settings', 'save-pay-account': 'settings', 'remove-pay-keys': 'settings', 'set-pay-channel': 'settings', 'save-pay-options': 'settings', 'save-store-settings': 'settings', 'save-zone': 'settings', 'remove-zone': 'settings', 'save-fee': 'settings', 'remove-fee': 'settings',
  'save-booking-rule': 'settings', 'save-late-fees': 'settings', 'save-pay-prefs': 'settings', 'save-notify-template': 'settings', 'save-team-notify': 'settings', 'save-invoice-defaults': 'settings', 'save-layout': 'settings', 'save-reminder-rule': 'settings', 'delete-reminder-rule': 'settings', 'save-auto-link': 'settings',
};
// perms: the login's permission names (a Set or an array; 'admin' = a manager). Returns:
//   true       use this part (a manager, or a granular role that holds the key)
//   false      a granular role without the key: refused
//   'legacy'   a role with none of the six keys: the older rules apply unchanged
export function areaDecision(perms, area) {
  const set = perms instanceof Set ? perms : new Set(perms || []);
  if (set.has('admin')) return true;
  if (!PAY_PERMISSIONS.some((p) => set.has(p))) return 'legacy';
  return set.has(`pay.${area}`);
}
