// Payment-provider seam for the agency lane (GHL-007, 121, 809, 810, 816-819). RankHub has NO Stripe, Twilio or other payment
// credential today (lane 17 owns the payment provider). Everything that would move money or read a provider catalog goes through
// the two small interfaces below. With nothing registered, charging and catalog import report "needs key" and change nothing.
//
//   chargeProvider  = { name, charge({ agencyWorkspaceId, subWorkspaceId, amountCents, ref, note }) -> { ok, providerRef, error? } }
//   catalogProvider = { name, listProducts({ agencyWorkspaceId }) -> { ok, products: [{ id, name, priceCents, intervalMonths, description }], error? } }
//
// Lane 17 (or a test) calls registerChargeProvider / registerCatalogProvider at startup. Never hard-code a key here.
let charge = null;
let catalog = null;

export function registerChargeProvider(p) {
  if (p && typeof p.charge !== 'function') throw new Error('A charge provider needs a charge() function.');
  charge = p || null;
}
export function registerCatalogProvider(p) {
  if (p && typeof p.listProducts !== 'function') throw new Error('A catalog provider needs a listProducts() function.');
  catalog = p || null;
}
export const chargeProvider = () => charge;
export const catalogProvider = () => catalog;

export const NEEDS_KEY = Object.freeze({ ok: false, needsKey: true, error: 'No payment provider is connected yet. Records are kept; nothing is charged.' });
