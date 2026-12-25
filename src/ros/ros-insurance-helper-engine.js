/**
 * RankHub ROS — Plain-English Insurance Claim Summary Helper
 * Node 22 ESM | Zero external dependencies | Zero invented prices or legal/adjusting advice
 *
 * Translates RCV / ACV / Depreciation / Deductible into plain contractor English
 * so a 55-year-old contractor and homeowner understand the exact numbers.
 */

import { formatNullHonestMoney } from './ros-universal-schema.js';

export function computeInsuranceClaimSummary({
  rcv_cents = null,
  acv_cents = null,
  deductible_cents = null,
} = {}) {
  const hasRcv = Number.isInteger(rcv_cents) && rcv_cents > 0;
  const hasAcv = Number.isInteger(acv_cents) && acv_cents >= 0;
  const hasDed = Number.isInteger(deductible_cents) && deductible_cents >= 0;

  const depreciationCents = hasRcv && hasAcv ? Math.max(0, rcv_cents - acv_cents) : null;
  const firstCheckCents = hasAcv && hasDed ? Math.max(0, acv_cents - deductible_cents) : null;

  return {
    full_replacement_value_display: formatNullHonestMoney(hasRcv ? rcv_cents : null),
    actual_cash_value_display: formatNullHonestMoney(hasAcv ? acv_cents : null),
    recoverable_depreciation_display: formatNullHonestMoney(depreciationCents),
    deductible_display: formatNullHonestMoney(hasDed ? deductible_cents : null),
    estimated_first_check_display: formatNullHonestMoney(firstCheckCents),
    plain_note: 'Numbers come directly from the homeowner insurance scope — RankHub never invents claim amounts.',
  };
}
