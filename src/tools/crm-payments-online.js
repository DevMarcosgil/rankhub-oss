// The staff side of online payments (GHL parity wave 2, lane 17), mounted on the Payments page (src/tools/crm-payments.js) as the tabs
// Online, Payment links, Orders, Subscriptions and Store. This file only wires page actions to the services in src/crm/ and reads the
// data each tab shows; the rules live in the services. Owner or admin: keys, switches, shipping, tax, fees, refunds. money.edit: the rest.
import * as online from '../crm/online-pay.js';
import * as links from '../crm/pay-links.js';
import * as orders from '../crm/pay-orders.js';
import * as subs from '../crm/pay-subscriptions.js';
import * as store from '../crm/pay-store.js';
import * as booking from '../crm/booking-pay.js';
import * as docRec from '../crm/pay-doc-recurring.js';
import * as sweeps from '../crm/pay-sweeps.js';
import { q } from '../db.js';
import { config } from '../config.js';
import { listProducts } from '../crm/payments.js';
import { listPrices } from '../crm/catalog.js';
import * as prefs from '../crm/pay-prefs.js'; // Lane 1: receipts, notifications, tax wording
import * as lists from '../crm/pay-lists.js'; // Lane 1: abandoned checkouts and the shared list filters
import * as imports from '../crm/pay-import.js'; // Lane 1: CSV import of products, orders and transactions

export const ONLINE_TABS = [['online', 'Online payments'], ['links', 'Payment links'], ['orders', 'Orders'], ['abandoned', 'Abandoned checkouts'], ['subscriptions', 'Subscriptions'], ['store', 'Store']];
export const ONLINE_TAB_KEYS = new Set(ONLINE_TABS.map(([k]) => k));
// Actions only an owner or admin may run (keys and switches, what the store charges, and giving money back).
export const ONLINE_OWNER = new Set(['save-pay-account', 'remove-pay-keys', 'set-pay-channel', 'save-pay-options', 'save-store-settings', 'save-zone', 'remove-zone', 'save-tax-region', 'remove-tax-region', 'save-fee', 'remove-fee', 'refund-transaction', 'save-booking-rule', 'save-late-fees', 'save-affiliate', 'approve-commissions', 'pay-commissions', 'import-processor-catalog', 'save-pay-prefs', 'save-notify-template', 'save-team-notify', 'save-tax-zone', 'remove-tax-zone']);
export const ONLINE_DONE = {
  'save-pay-account': 'Saved. Keys are stored sealed and are never shown again. Online payments stay off until the server flag CRM_STRIPE_ENABLED is set as well.',
  'remove-pay-keys': 'Keys removed and online payments switched off.', 'set-pay-channel': 'Saved.', 'save-pay-options': 'Saved.',
  'save-link': 'Link saved.', 'rotate-link': 'New address made. The old address no longer works. Copy the new one below: it is shown once.', 'set-link-status': 'Saved.',
  'text-to-pay': 'Pay link made. Copy it below: it is shown once. A message was drafted; nothing is sent while sending is off.',
  'refund-transaction': 'Refund sent to the processor and recorded. The payment on the invoice was reversed.',
  'fulfill-order': 'Order marked fulfilled.', 'mark-order-paid': 'Payment recorded on the invoice and the order is marked paid.', 'cancel-order': 'Order canceled and its invoice voided.',
  'create-subscription': 'Subscription started. The first payment is recorded when the processor confirms it.', 'modify-subscription': 'Subscription changed.',
  'remove-pay-method': 'Saved card removed.', 'set-default-pay-method': 'Default card set.',
  'save-store-product': 'Product saved.', 'adjust-stock': 'Stock changed.', 'save-collection': 'Collection saved.', 'remove-collection': 'Collection removed.', 'set-collection-products': 'Collection products saved.',
  'moderate-review': 'Review updated.', 'import-processor-catalog': 'Imported from the processor.', 'save-affiliate': 'Affiliate saved.', 'approve-commissions': 'Commissions approved.', 'pay-commissions': 'Payout recorded. Nothing was paid from here: this records what you paid by other means.',
  'save-booking-rule': 'Booking payment rule saved.', 'save-late-fees': 'Late fee rules saved.', 'retry-doc-recurring': 'Tried again.', 'run-sweeps': 'Checked now.',
  'save-pay-prefs': 'Receipt and tax settings saved.', 'save-notify-template': 'Notification saved.', 'save-team-notify': 'Team notifications saved.', 'save-tax-zone': 'Tax zone saved.', 'remove-tax-zone': 'Tax zone removed.',
  'import-csv': 'Read the file. The summary is below.',
  'save-store-settings': 'Saved.', 'save-zone': 'Shipping zone saved.', 'remove-zone': 'Shipping zone removed.', 'save-tax-region': 'Tax rate saved.', 'remove-tax-region': 'Tax rate removed.', 'save-fee': 'Fee saved.', 'remove-fee': 'Fee removed.',
};
// Actions that show a one-time address and so stay on the page instead of redirecting.
export const ONLINE_STAY = new Set(['save-link', 'rotate-link', 'text-to-pay', 'import-csv']);

export const onlineActions = (s, b) => ({
  'save-pay-account': () => online.saveAccount(s, b), 'remove-pay-keys': () => online.removeKeys(s, b), 'set-pay-channel': () => online.setChannel(s, b), 'save-pay-options': () => orders.saveOptions(s, b),
  'save-link': () => links.saveLink(s, b), 'rotate-link': () => links.rotateLink(s, b), 'set-link-status': () => links.setLinkStatus(s, b), 'text-to-pay': () => links.createTextToPay(s, b),
  'refund-transaction': () => online.refundTransaction(s, b),
  'fulfill-order': () => orders.fulfillOrder(s, b), 'cancel-order': () => orders.cancelOrder(s, b), 'mark-order-paid': () => orders.markOrderPaid(s, b), // W6.2 D-A6-018
  'create-subscription': () => subs.createSubscription(s, b), 'modify-subscription': () => subs.modifySubscription(s, b),
  'remove-pay-method': () => online.removeMethod(s, b), 'set-default-pay-method': () => online.setDefaultMethod(s, b),
  'save-store-product': () => store.saveStoreProduct(s, b), 'adjust-stock': () => store.adjustStock(s, b), 'save-collection': () => store.saveCollection(s, b), 'remove-collection': () => store.removeCollection(s, b), 'set-collection-products': () => store.setCollectionProducts(s, b),
  'moderate-review': () => store.moderateReview(s, b), 'import-processor-catalog': () => store.importFromProcessor(s), 'save-affiliate': () => store.saveAffiliate(s, b), 'approve-commissions': () => store.approveCommissions(s, b), 'pay-commissions': () => store.payCommissions(s, b),
  'save-booking-rule': () => booking.saveRule(s, b), 'save-late-fees': () => orders.saveLateFees(s, b), 'retry-doc-recurring': () => docRec.retry(s, b), 'run-sweeps': () => sweeps.runSweeps(),
  'save-store-settings': () => orders.saveStoreSettings(s, b), 'save-zone': () => orders.saveZone(s, b), 'remove-zone': () => orders.removeZone(s, b),
  'save-pay-prefs': () => prefs.savePrefs(s, b), 'save-notify-template': () => prefs.saveTemplate(s, b), 'save-team-notify': () => prefs.saveTeamNotify(s, { ...b, user_ids: b.user_ids, events: b.events }),
  'save-tax-zone': () => orders.saveTaxZone(s, b), 'remove-tax-zone': () => orders.removeTaxZone(s, b), 'import-csv': () => imports.importCsv(s, b),
  'save-tax-region': () => orders.saveTaxRegion(s, b), 'remove-tax-region': () => orders.removeTaxRegion(s, b), 'save-fee': () => orders.saveFee(s, b), 'remove-fee': () => orders.removeFee(s, b),
});

// The data one tab shows. `x` already holds products, prices, contacts and requestKey from the page.
export async function onlineTabData(s, tab, b) {
  const out = {};
  if (tab === 'online') { out.payAccount = await online.accountView(s); out.payOptions = await orders.getOptions(s); }
  out.filters = { q: lists.clean(b.q), status: lists.clean(b.status), view: lists.clean(b.view), review_status: lists.clean(b.review_status) };
  if (tab === 'links' || tab === 'subscriptions') { out.products = await listProducts(s); out.prices = await listPrices(s); }
  if (tab === 'links') {
    const all = await links.listLinks(s);
    out.linkStatuses = ['active', 'paused', 'archived'];
    out.payLinks = lists.textFilter(lists.valueFilter(all, 'status', out.filters.status, out.linkStatuses), out.filters.q, ['title']);
    if (b.link) { try { out.editLink = await links.readLink(s, b.link); } catch (e) { if (!e.crm) throw e; } }
    out.recurringPrices = await q("SELECT p.id, p.product_id, p.label, p.amount_cents, p.interval_unit, p.interval_count FROM crm_prices p WHERE p.workspace_id=? AND p.project_id=? AND p.kind='recurring' AND p.archived_at IS NULL ORDER BY p.id DESC LIMIT 200", [s.workspaceId, s.projectId]);
    out.openInvoices = await q("SELECT d.id, d.number, d.title, d.contact_id, d.total_cents, d.paid_cents, d.credited_cents, c.name AS contact_name FROM crm_documents d JOIN crm_contacts c ON c.id=d.contact_id AND c.workspace_id=d.workspace_id WHERE d.workspace_id=? AND d.project_id=? AND d.kind='invoice' AND d.status IN ('issued','partial') ORDER BY d.id DESC LIMIT 200", [s.workspaceId, s.projectId]);
  }
  if (tab === 'orders') {
    out.orders = lists.textFilter(await orders.listOrders(s, { status: b.status, fulfillment: b.fulfillment }), out.filters.q, ['number', 'contact_name']);
    out.importedOrders = await imports.listImportedOrders(s);
    if (b.order) { try { out.order = await orders.readOrder(s, b.order); } catch (e) { if (!e.crm) throw e; } }
  }
  if (tab === 'subscriptions') {
    out.subscriptions = lists.textFilter(await subs.listSubscriptions(s, { status: b.status }), out.filters.q, ['contact_name', 'description']);
    out.subscriptionStatuses = subs.SUB_STATUSES;
    out.recurringPrices = await q("SELECT p.id, p.product_id, p.label, p.amount_cents, p.interval_unit, p.interval_count, pr.name AS product_name FROM crm_prices p JOIN crm_products pr ON pr.id=p.product_id AND pr.workspace_id=p.workspace_id WHERE p.workspace_id=? AND p.project_id=? AND p.kind='recurring' AND p.archived_at IS NULL ORDER BY p.id DESC LIMIT 200", [s.workspaceId, s.projectId]);
    if (b.cards_contact) { try { out.cards = await online.listMethods(s, b.cards_contact); out.cardsContact = Number(b.cards_contact); } catch (e) { if (!e.crm) throw e; } }
    if (b.subscription) { try { out.subscription = await subs.readSubscription(s, b.subscription); } catch (e) { if (!e.crm) throw e; } }
    if (config.crm?.subChangePrice === true) out.subChangePrice = true; // Batch R4 D-A3-108: the Change price form (flag off: no key)
  }
  if (tab === 'abandoned') {
    const view = lists.ABANDONED_VIEWS.some(([k]) => k === out.filters.view) ? out.filters.view : '';
    out.filters.view = view;
    out.abandoned = await lists.listAbandoned(s, { view });
    out.abandonedTotals = await lists.abandonedTotals(s);
    out.abandonedViews = lists.ABANDONED_VIEWS;
    out.abandonMinutes = sweeps.ABANDON_MINUTES;
  }
  if (tab === 'store') {
    out.storeCfg = await orders.loadStore(s);
    out.inventory = await store.listInventory(s); out.collections = await store.listCollections(s);
    out.reviews = lists.textFilter(await store.listReviews(s, { status: ['pending', 'published', 'hidden'].includes(out.filters.review_status) ? out.filters.review_status : '' }), b.review_q, ['product_name', 'title', 'body', 'contact_name']); out.giftStats = await store.giftCardStats(s);
    out.affiliates = await store.listAffiliates(s); out.payouts = await store.listPayouts(s);
    out.couponChoices = await q('SELECT id, code FROM crm_coupons WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY id DESC LIMIT 200', [s.workspaceId, s.projectId]);
    if (b.collection) { try { out.collectionItems = await store.collectionProducts(s, b.collection); out.collectionId = Number(b.collection); } catch (e) { if (!e.crm) throw e; } }
    if (b.affiliate) { try { out.commissions = await store.listCommissions(s, b.affiliate); out.affiliateId = Number(b.affiliate); } catch (e) { if (!e.crm) throw e; } }
  }
  if (tab === 'online') { out.bookingRules = await booking.listRules(s); out.bookingPayments = await booking.listBookingPayments(s); out.docRecurring = await docRec.listDocRecurring(s); }
  if (tab === 'transactions') {
    out.unified = lists.textFilter(await online.unifiedTransactions(s, { status: b.status, source: b.source }), out.filters.q, ['contact_name', 'document_number']);
    out.importedTxns = await imports.listImportedTxns(s);
    if (b.tx) { try { out.tx = await online.readTransaction(s, b.tx); } catch (e) { if (!e.crm) throw e; } }
  }
  return out;
}
