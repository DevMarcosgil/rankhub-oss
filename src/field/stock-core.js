// Trucks & Stock: pure quantity math and the standard repair-truck par seed. No database.
// Quantities are integer thousandths (milli) in BigInt, the same unit Books inventory uses.
import fs from 'node:fs';
import { fail } from '../crm/store.js';

export const TRANSFER_KINDS = ['restock', 'to_job', 'return', 'count', 'shrink'];

const MAX_QTY_MILLI = 100000000000000n;
const last = (v) => Array.isArray(v) ? v[v.length - 1] : v;

export function qtyMilli(v, label = 'Quantity') {
  const s = String(last(v) ?? '').trim().replace(/,/g, '');
  if (!/^\d+(?:\.\d{1,3})?$/.test(s)) fail(400, `${label} must be a non-negative quantity with up to 3 decimal places`);
  const [whole, fraction = ''] = s.split('.');
  const n = BigInt(whole) * 1000n + BigInt((fraction + '000').slice(0, 3));
  if (n > MAX_QTY_MILLI) fail(400, `${label} is too large`);
  return n;
}

export function fmtQty(milli) {
  const n = BigInt(milli); const a = n < 0n ? -n : n;
  const fraction = String(a % 1000n).padStart(3, '0').replace(/0+$/, '');
  return `${n < 0n ? '-' : ''}${a / 1000n}${fraction ? `.${fraction}` : ''}`;
}

// R2: which Books inventory movement a transfer posts. null = no Books movement (stock only changes place).
export function booksReasonFor(kind, { fromLocationId } = {}) {
  if (kind === 'restock') return fromLocationId == null ? 'in' : null;
  if (kind === 'to_job') return 'job';
  if (kind === 'shrink') return 'lost';
  return null;
}

// R1: a count sets the location level; Books moves only by the gap between the new total and the Books total.
export function countAdjustment(countedMilli, levelMilli, booksTotalMilli, sumOtherLevelsMilli) {
  const delta = countedMilli - (levelMilli ?? 0n);
  const gap = countedMilli + sumOtherLevelsMilli - booksTotalMilli;
  return { delta, booksReason: gap > 0n ? 'in' : gap < 0n ? 'lost' : null, booksQty: gap < 0n ? -gap : gap };
}

// R4: an item never counted on the truck is flagged, not treated as zero.
export function restockLines(parItems, levelsByItem) {
  return parItems.map(({ item_id, target_milli }) => {
    const onHand = levelsByItem.get(item_id);
    if (onHand === undefined || onHand === null) return { item_id, target_milli, on_hand_milli: null, short_milli: 0n, no_count: true };
    return { item_id, target_milli, on_hand_milli: onHand, short_milli: target_milli > onHand ? target_milli - onHand : 0n, no_count: false };
  });
}

export function readParSeed() {
  return JSON.parse(fs.readFileSync(new URL('../../data/truck-par-list.json', import.meta.url), 'utf8'));
}

export function seedSku(groupName, n) {
  return `TRK-${String(groupName).trim().charAt(0).toUpperCase()}${String(n).padStart(2, '0')}`;
}
