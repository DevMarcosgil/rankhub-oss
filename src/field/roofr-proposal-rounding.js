// src/field/roofr-proposal-rounding.js — Late-2026 Roofr parity:
// Per-line adjustable material quantity rounding toggle on proposals:
// 'exact' (2-decimal quantity) vs 'round_up_whole' (ceil to whole bundle/roll/sheet)
// vs 'round_nearest_whole'. All money calculations stay in integer cents.

export const ROUNDING_MODES = Object.freeze(['exact', 'round_up_whole', 'round_nearest_whole', 'ceil_whole', 'nearest_whole']);

export function normalizeRoundingMode(raw) {
  const m = String(raw || 'exact').trim().toLowerCase();
  return ROUNDING_MODES.includes(m) ? m : 'exact';
}

export function adjustProposalLineQuantity(rawQty, mode = 'exact') {
  const q = Number(rawQty);
  if (!Number.isFinite(q) || q <= 0) return 0;
  const m = normalizeRoundingMode(mode);
  if (m === 'round_up_whole' || m === 'ceil_whole') return Math.ceil(Number(q.toFixed(6)));
  if (m === 'nearest_whole') return Math.round(q); // Preserve the original helper's zero for sub-half-unit quantities.
  if (m === 'round_nearest_whole') return Math.max(1, Math.round(q));
  return Math.round(q * 100) / 100;
}

export function computeProposalLineTotalCents({ rawQty, unitPriceCents, roundingMode = 'exact' }) {
  const qty = adjustProposalLineQuantity(rawQty, roundingMode);
  const unit = Math.round(Number(unitPriceCents || 0));
  const totalCents = Math.round(qty * unit);
  return {
    raw_qty: Number(rawQty) || 0,
    billed_qty: qty,
    rounding_mode: normalizeRoundingMode(roundingMode),
    unit_price_cents: unit,
    total_cents: totalCents,
  };
}

// Earlier callers use these names and keep their selected mode in the stored line.
export const applyQuantityRounding = adjustProposalLineQuantity;
export function recalculateProposalLines(lines = []) {
  const recalculated = lines.map(line => {
    const result = computeProposalLineTotalCents({
      rawQty: line.source_qty ?? line.qty,
      unitPriceCents: line.unit_price_cents,
      roundingMode: line.rounding_mode,
    });
    return { ...line, source_qty: result.raw_qty, effective_qty: result.billed_qty,
      rounding_mode: result.rounding_mode, line_total_cents: result.total_cents };
  });
  return { lines: recalculated, subtotal_cents: recalculated.reduce((sum, line) => sum + line.line_total_cents, 0) };
}
