// GHL parity lane A (2026-11-13): the Payments page hooks for optional estimate items (D-A1-148), the service fee (GHL-170) and the
// redirect after paying (D-A1-147). Logic: src/crm/pay-extras-w64d.js. Each action answers 404 while its flag is off, and the page data
// gains its key only while a flag is on, so with every flag off the page is unchanged.
// Who: the document actions need money.edit like every write on this page; the two settings are owner/admin (W64D_OWNER).
import { config } from '../config.js';
import * as px from '../crm/pay-extras-w64d.js';

export const W64D_WORDS = {
  'set-line-optional': 'Line updated. The total counts an optional line only while it is ticked.',
  'apply-service-fee': 'Service fee line added. Press it again after changing the lines to work it out again.',
  'remove-service-fee': 'Service fee line removed.',
  'save-fee-rule': 'Service fee saved. It is added to a draft only when you press Add service fee.',
  'save-pay-redirect': 'Saved. Customers who pay an invoice online come back to this address.',
};
export const W64D_OWNER = new Set(['save-fee-rule', 'save-pay-redirect']);
export const w64dActions = (s, b) => ({
  'set-line-optional': () => px.setLineOptional(s, b),
  'apply-service-fee': () => px.applyServiceFee(s, b), 'remove-service-fee': () => px.removeServiceFee(s, b),
  'save-fee-rule': () => px.saveFeeRule(s, b), 'save-pay-redirect': () => px.savePayRedirect(s, b),
});
export async function w64dData(s, b, extra, tab) {
  const on = { optional: config.crm.estimateOptionalItems === true, fee: config.crm.invoiceServiceFee === true, redirect: config.crm.payRedirect === true };
  if (!on.optional && !on.fee && !on.redirect) return;
  const st = await px.laneSettings(s);
  extra.w64d = { ...on, settings: st, feeText: px.feeText(st), hasFee: px.hasFeeRule(st) };
}
