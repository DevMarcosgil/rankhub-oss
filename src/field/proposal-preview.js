// src/field/proposal-preview.js — Roofr lane L3 (RX-w8-30/31, RX-w3-41): what stops a proposal from being previewed or signed
// in person. Pure: no database. The reasons are plain sentences the builder shows where the button is.
export function previewGate(view) {
  const why = [];
  const name = String(view?.customer?.name || view?.job?.customer_name || '').trim();
  if (!name) why.push('The customer needs a name (Customer card above).');
  const options = view?.options || [];
  if (!options.length) why.push('The proposal has no options.');
  for (const o of options) if (!o.ready) why.push(`${o.label} is not priced yet: ${(o.incomplete || []).join(', ') || 'no price'}.`);
  return why;
}
