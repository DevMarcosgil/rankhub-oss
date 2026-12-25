// W6.2 gift cards at checkout and gift card analytics (D-A6-039, GHL-191).
//
// Checkout: a customer types a gift card code on the order form, the store checkout or the invoice pay page. The code is the only
// proof. Every failure a stranger could cause (a code that does not exist, belongs to another business, is void, expired, empty, or
// is not the right shape) gets ONE message, so a guess learns nothing about which cards exist. The page never lists cards or shows a
// code back. A hit is applied as an ordinary `giftcard` payment on the order's invoice through redeemGiftCard (src/crm/gift-cards.js),
// which locks the card row, refuses to take more than the balance, and replays safely on the same request key: two checkouts racing
// for one balance cannot both win, and the balance can never go below zero. What the card cannot cover goes to the processor.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { fail } from './store.js';
import { normalizeGiftCode } from './pay-math.js';
import { businessDay } from '../field/store.js';
import { redeemGiftCard } from './gift-cards.js';
import { dollarsText } from './order-math.js';
import { MIN_ONLINE_CENTS } from './online-pay.js';
import { giftSplit } from './pay-w62-math.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const GIFT_NOPE = 'That gift card code cannot be used.';
// A UUID made from a request key, so one checkout always redeems with the same key and a retry replays instead of spending twice.
export function giftKeyFor(requestKey) {
  const h = crypto.createHash('sha256').update(`giftcard:${requestKey}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
// The usable card for a typed code in this project, or the one generic refusal.
async function usableCard(scope, code) {
  let norm;
  try { norm = normalizeGiftCode(code); } catch { fail(400, GIFT_NOPE); }
  const card = await one('SELECT id, balance_cents, status, expires_on FROM crm_gift_cards WHERE workspace_id=? AND project_id=? AND code=?', [scope.workspaceId, scope.projectId, norm]);
  const exp = card?.expires_on ? String(card.expires_on instanceof Date ? card.expires_on.toISOString() : card.expires_on).slice(0, 10) : null;
  if (!card || card.status !== 'active' || BigInt(card.balance_cents) <= 0n || (exp && businessDay().date > exp)) fail(400, GIFT_NOPE);
  return card;
}
// Read-only: what the card would pay of `dueCents`. Used by the price quote before the customer presses pay.
export async function previewGift(scope, code, dueCents) {
  const card = await usableCard(scope, code);
  const s = giftSplit({ balance: card.balance_cents, due: dueCents, minOnline: MIN_ONLINE_CENTS });
  if (s.apply <= 0n) fail(400, GIFT_NOPE);
  return { gift_cents: Number(s.apply), due_cents: Number(s.rest) };
}
// Applies the card to an issued invoice. Safe to call again with the same request key: a second call returns the first result.
export async function applyGiftToInvoice(scope, { documentId, code, requestKey }) {
  if (!UUID.test(String(requestKey || ''))) fail(400, 'Missing payment key'); // an empty or shared key would let one checkout replay another's redeem
  const key = giftKeyFor(`${documentId}:${requestKey}`);
  const prior = await one("SELECT payment_id, amount_cents FROM crm_gift_card_ledger WHERE workspace_id=? AND project_id=? AND document_id=? AND request_key=? AND kind='redeem' LIMIT 1", [scope.workspaceId, scope.projectId, documentId, key]);
  const doc = await one('SELECT id, kind, total_cents, paid_cents, credited_cents, status FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [documentId, scope.workspaceId, scope.projectId]);
  if (!doc || doc.kind !== 'invoice') fail(404, 'Invoice not found');
  const due = () => BigInt(doc.total_cents) - BigInt(doc.paid_cents) - BigInt(doc.credited_cents ?? 0);
  if (prior) return { applied_cents: Number(prior.amount_cents), rest_cents: Number(due()), payment_id: Number(prior.payment_id), replay: true };
  if (!['issued', 'partial'].includes(doc.status)) fail(409, 'This invoice cannot take a gift card now');
  const card = await usableCard(scope, code);
  const s = giftSplit({ balance: card.balance_cents, due: due(), minOnline: MIN_ONLINE_CENTS });
  if (s.apply <= 0n) fail(400, GIFT_NOPE);
  let r;
  try { r = await redeemGiftCard(scope, { document_id: doc.id, card_id: card.id, amount: dollarsText(s.apply), request_key: key }); }
  catch (e) {
    if (!e.crm) throw e;
    if (/contains a gift card/.test(e.message)) fail(400, e.message); // a message that is about the order, not about any card
    fail(409, 'That gift card could not be applied. Try again, or pay without it.');
  }
  return { applied_cents: Number(s.apply), rest_cents: Number(s.rest), payment_id: r.payment_id, replay: !!r.replay };
}
// Reverses the gift card payments still standing on an invoice (the money goes back on the card, once per payment). Used when an
// unpaid order is canceled or its card page could not be started.
export async function reverseGiftPayments(scope, documentId) {
  const { reversePayment } = await import('./payments-extra.js');
  const rows = await q("SELECT id FROM crm_manual_payments WHERE workspace_id=? AND project_id=? AND document_id=? AND method='giftcard' AND reversal_of IS NULL AND reversed_at IS NULL", [scope.workspaceId, scope.projectId, documentId]);
  for (const p of rows) await reversePayment(scope, { payment_id: p.id, reason: 'Checkout not completed' });
  return rows.length;
}

// GHL-191. Numbers for the gift card dashboard: what gift card orders are worth, how many different customers bought, and which
// amounts are issued most. Reads only, workspace- and project-scoped. Sales come from paid orders; manual cards count as issued.
export async function giftCardAnalytics(scope) {
  const sales = await one(`SELECT COUNT(DISTINCT o.id) AS orders, COUNT(DISTINCT o.contact_id) AS customers, COALESCE(SUM(o.total_cents),0) AS order_total
    FROM crm_gift_card_sales s JOIN crm_orders o ON o.id=s.order_id AND o.workspace_id=s.workspace_id AND o.project_id=s.project_id
    WHERE s.workspace_id=? AND s.project_id=? AND o.status IN ('paid','refunded')`, [scope.workspaceId, scope.projectId]);
  const orders = Number(sales.orders); const total = BigInt(sales.order_total ?? 0);
  const top = await q('SELECT issued_cents, COUNT(*) AS n FROM crm_gift_cards WHERE workspace_id=? AND project_id=? GROUP BY issued_cents ORDER BY n DESC, issued_cents DESC LIMIT 6', [scope.workspaceId, scope.projectId]);
  const maxN = top.reduce((m, r) => Math.max(m, Number(r.n)), 0);
  return {
    orders, unique_customers: Number(sales.customers),
    average_order_cents: orders ? Number((total * 2n + BigInt(orders)) / (2n * BigInt(orders))) : 0,
    top_denominations: top.map((r) => ({ amount_cents: Number(r.issued_cents), count: Number(r.n), share: maxN ? Math.round((Number(r.n) / maxN) * 100) : 0 })),
  };
}
