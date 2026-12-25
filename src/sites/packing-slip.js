// GHL parity W6.4 D-A4-043: the printable packing slip for one store order. Pure: takes the facts from C.packingSlip (commerce.js)
// and returns HTML. Every value that came from a shopper or the store's own product text is escaped before it is written.
const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const dimText = (it) => {
  const parts = [it.length_mm, it.width_mm, it.height_mm].map((v) => (v == null ? '-' : String(Number(v))));
  return parts.every((p) => p === '-') ? '' : parts.join(' x ') + ' mm';
};
export function packingSlipHtml(s) {
  const items = Array.isArray(s.items) ? s.items : [];
  const anyDims = items.some((it) => dimText(it) !== '');
  const anyWeight = items.some((it) => Number(it.weight_g) > 0);
  const ship = s.ship_to;
  const addr = ship
    ? [ship.addr1, ship.city, [ship.region, ship.postal].filter(Boolean).join(' '), ship.country].filter(Boolean).map(esc).join('<br>')
    : 'No shipping address (pickup or digital order)';
  const rows = items.map((it) => `<tr><td class="n">${esc(it.quantity)}</td><td>${esc(it.name)}</td><td>${esc(it.sku || '')}</td>${anyWeight ? `<td class="n">${it.weight_g ? esc(Number(it.weight_g) * Number(it.quantity)) + ' g' : ''}</td>` : ''}${anyDims ? `<td>${esc(dimText(it))}</td>` : ''}</tr>`).join('');
  const totalQty = items.reduce((a, it) => a + Number(it.quantity || 0), 0);
  const when = s.created_at ? new Date(s.created_at).toISOString().slice(0, 10) : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Packing slip, order ${esc(s.id)}</title>
<style>
body{font-family:system-ui,sans-serif;color:#111;margin:24px;font-size:14px}
h1{font-size:20px;margin:0 0 4px}.muted{color:#555}.grid{display:flex;gap:32px;flex-wrap:wrap;margin:16px 0}.box{min-width:200px}
table{border-collapse:collapse;width:100%;margin-top:12px}th,td{border-bottom:1px solid #ccc;padding:6px 8px;text-align:left;vertical-align:top}th{font-size:12px;text-transform:uppercase;color:#444}
td.n,th.n{text-align:right;white-space:nowrap}.note{margin-top:16px;white-space:pre-wrap}
@media print{body{margin:12mm}button,.noprint{display:none}}
@media (max-width:480px){body{margin:16px}}
</style></head><body>
<h1>Packing slip</h1>
<p class="muted">${esc(s.store_name || 'Store')} · Order ${esc(s.id)}${when ? ` · ${esc(when)}` : ''}${s.shipping_label ? ` · ${esc(s.shipping_label)}` : ''}</p>
<div class="grid"><div class="box"><strong>Ship to</strong><br>${esc(s.customer || '')}<br>${addr}</div>
<div class="box"><strong>Customer</strong><br>${esc(s.email || 'no email')}</div></div>
<table><thead><tr><th class="n">Qty</th><th>Item</th><th>SKU</th>${anyWeight ? '<th class="n">Weight</th>' : ''}${anyDims ? '<th>Size</th>' : ''}</tr></thead>
<tbody>${rows || `<tr><td colspan="5" class="muted">No items</td></tr>`}</tbody>
<tfoot><tr><td class="n"><strong>${esc(totalQty)}</strong></td><td colspan="${3 + (anyWeight ? 1 : 0) + (anyDims ? 1 : 0) - 1}">Items in this order</td></tr></tfoot></table>
${s.note ? `<p class="note"><strong>Note from the customer:</strong> ${esc(s.note)}</p>` : ''}
</body></html>`;
}
