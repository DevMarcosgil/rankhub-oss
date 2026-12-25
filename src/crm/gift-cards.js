// Gift cards as a balance ledger (GHL parity lane 6, migration 273). No money moves here and nothing is charged: a card is
// a code with a balance in integer cents that a person issues (for example after the customer paid by check or cash) and
// later redeems against an invoice. Redeeming writes an ordinary manual payment with method `giftcard` through
// payments.postPayment, so the invoice, its status, Books and the workflow triggers all see it like any other payment.
//   crm_gift_cards        the card: code, holder (optional), issued and current balance, last day, status active | void
//   crm_gift_card_ledger  every change to the balance (issue, redeem, restore, void), with the balance after it
// Rules: a redeem can never take the balance below zero or pay an invoice past its balance; a repeated click with the
// same request key does nothing; reversing the gift card payment on the invoice puts the money back on the card.
import crypto from 'node:crypto';
import { q } from '../db.js';
import { tx, txRetry, fail, str, idOf, activity } from './store.js';
import { centsOf, money, ownedDoc, postPayment } from './payments.js';
import { businessDay } from '../field/store.js';
import { giftCode, normalizeGiftCode, redeemMath, validDate } from './pay-math.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const MAX_CARD_CENTS = 1000000000n; // $10 million
const mask = (code) => `Gift card ...${String(code).slice(-4)}`;

export async function listGiftCards(scope, { status = '' } = {}) {
  const args = [scope.workspaceId, scope.projectId]; let w = '';
  if (status) { w = ' AND g.status=?'; args.push(String(status)); }
  return q(`SELECT g.*, c.name AS contact_name FROM crm_gift_cards g LEFT JOIN crm_contacts c ON c.id=g.contact_id AND c.workspace_id=g.workspace_id
    WHERE g.workspace_id=? AND g.project_id=?${w} ORDER BY g.id DESC LIMIT 500`, args);
}
export async function readGiftCard(scope, id) {
  const [card] = await q('SELECT * FROM crm_gift_cards WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Gift card'), scope.workspaceId, scope.projectId]);
  if (!card) fail(404, 'Gift card not found');
  const ledger = await q(`SELECT l.*, d.number AS document_number FROM crm_gift_card_ledger l LEFT JOIN crm_documents d ON d.id=l.document_id AND d.workspace_id=l.workspace_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.card_id=? ORDER BY l.id`, [scope.workspaceId, scope.projectId, card.id]);
  return { ...card, ledger };
}
export async function issueGiftCard(scope, input) {
  const amount = centsOf(input.amount, 'Amount');
  if (amount <= 0n) fail(400, 'Amount must be more than zero');
  if (amount > MAX_CARD_CENTS) fail(400, 'Amount is too large for a gift card');
  const expires = input.expires_on ? (validDate(input.expires_on) ? String(input.expires_on) : fail(400, 'Last day must be a valid date')) : null;
  if (expires && expires < businessDay().date) fail(400, 'The last day is already past');
  const note = str(input.note, { max: 200, label: 'Note' });
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = input.code && attempt === 0 ? normalizeGiftCode(input.code) : giftCode(crypto.randomBytes(12));
    try {
      return await tx(async (db) => {
        let holder = null;
        if (input.contact_id) {
          holder = await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL', [idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]);
          if (!holder) fail(404, 'Contact not found');
        }
        const r = await db.run('INSERT INTO crm_gift_cards (workspace_id, project_id, code, contact_id, note, issued_cents, balance_cents, expires_on, created_by) VALUES (?,?,?,?,?,?,?,?,?)',
          [scope.workspaceId, scope.projectId, code, holder?.id ?? null, note, amount.toString(), amount.toString(), expires, scope.userId ?? null]);
        await db.run('INSERT INTO crm_gift_card_ledger (workspace_id, project_id, card_id, kind, amount_cents, balance_after_cents, created_by) VALUES (?,?,?,?,?,?,?)',
          [scope.workspaceId, scope.projectId, r.insertId, 'issue', amount.toString(), amount.toString(), scope.userId ?? null]);
        await activity(db, scope, 'giftcard.issued', r.insertId, `${mask(code)} ${money(amount)}`);
        return { id: r.insertId, code, balance_cents: Number(amount) };
      });
    } catch (e) {
      if (e?.code === 'ER_DUP_ENTRY' && !(input.code && attempt === 0)) continue; // a random code collided: draw another
      if (e?.code === 'ER_DUP_ENTRY') fail(409, 'A gift card with that code already exists');
      throw e;
    }
  }
  return fail(500, 'Could not make a unique gift card code; try again');
}
async function lockCard(db, scope, input) {
  const card = input.card_id
    ? await db.get('SELECT * FROM crm_gift_cards WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.card_id, 'Gift card'), scope.workspaceId, scope.projectId])
    : await db.get('SELECT * FROM crm_gift_cards WHERE code=? AND workspace_id=? AND project_id=? FOR UPDATE', [normalizeGiftCode(input.code), scope.workspaceId, scope.projectId]);
  if (!card) fail(404, 'Gift card not found');
  return card;
}
// Redeem `amount` of a card against an issued or partly paid invoice (any customer's: the holder is only a note).
export async function redeemGiftCard(scope, input) {
  if (!UUID.test(String(input.request_key || ''))) fail(400, 'Missing redeem key');
  const amount = centsOf(input.amount, 'Amount');
  return txRetry(async (db) => {
    const d = await ownedDoc(db, scope, input.document_id, true); // invoice first, then card: the same order a reversal takes
    const card = await lockCard(db, scope, input);
    const prior = await db.get('SELECT payment_id, balance_after_cents FROM crm_gift_card_ledger WHERE workspace_id=? AND project_id=? AND card_id=? AND request_key=?', [scope.workspaceId, scope.projectId, card.id, input.request_key]);
    if (prior) return { card_id: Number(card.id), balance_cents: Number(card.balance_cents), payment_id: Number(prior.payment_id), replay: true };
    if (d.kind !== 'invoice') fail(400, 'Gift cards are redeemed against invoices');
    if (await db.get('SELECT s.id FROM crm_gift_card_sales s JOIN crm_orders o ON o.id=s.order_id AND o.workspace_id=s.workspace_id WHERE o.document_id=? AND o.workspace_id=? LIMIT 1', [d.id, scope.workspaceId])) fail(400, 'A gift card cannot pay for an order that contains a gift card'); // wave 2 lane 17: no minting value from value
    const today = businessDay().date;
    const balance = BigInt(d.total_cents) - BigInt(d.paid_cents) - BigInt(d.credited_cents ?? 0);
    const m = redeemMath(card, amount, balance, today);
    const paid = await postPayment(db, scope, d, { amount, method: 'giftcard', reference: mask(card.code), on: today, requestKey: input.request_key });
    await db.run('UPDATE crm_gift_cards SET balance_cents=? WHERE id=? AND workspace_id=? AND project_id=?', [m.balance_cents.toString(), card.id, scope.workspaceId, scope.projectId]);
    await db.run('INSERT INTO crm_gift_card_ledger (workspace_id, project_id, card_id, kind, amount_cents, balance_after_cents, document_id, payment_id, request_key, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, card.id, 'redeem', amount.toString(), m.balance_cents.toString(), d.id, paid.payment_id, input.request_key, scope.userId ?? null]);
    await activity(db, scope, 'giftcard.redeemed', card.id, `${mask(card.code)} ${money(amount)} on ${d.number}`);
    return { card_id: Number(card.id), balance_cents: Number(m.balance_cents), payment_id: paid.payment_id, invoice_status: paid.status, paid_cents: paid.paid_cents };
  });
}
export async function voidGiftCard(scope, input) {
  return tx(async (db) => {
    const card = await lockCard(db, scope, input);
    if (card.status === 'void') return { card_id: Number(card.id), status: 'void' };
    await db.run("UPDATE crm_gift_cards SET status='void', balance_cents=0 WHERE id=? AND workspace_id=? AND project_id=?", [card.id, scope.workspaceId, scope.projectId]);
    await db.run('INSERT INTO crm_gift_card_ledger (workspace_id, project_id, card_id, kind, amount_cents, balance_after_cents, created_by) VALUES (?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, card.id, 'void', String(card.balance_cents), '0', scope.userId ?? null]);
    await activity(db, scope, 'giftcard.voided', card.id, `${mask(card.code)} ${money(card.balance_cents)} left`);
    return { card_id: Number(card.id), status: 'void' };
  });
}
// A gift card payment was reversed on its invoice: the money goes back on the card (once per payment).
export async function onPaymentReversed(db, scope, payment) {
  if (payment.method !== 'giftcard') return null;
  const redeem = await db.get("SELECT * FROM crm_gift_card_ledger WHERE workspace_id=? AND project_id=? AND payment_id=? AND kind='redeem' LIMIT 1", [scope.workspaceId, scope.projectId, payment.id]);
  if (!redeem) return null;
  const card = await db.get('SELECT * FROM crm_gift_cards WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [redeem.card_id, scope.workspaceId, scope.projectId]);
  if (!card) return null;
  if (await db.get("SELECT id FROM crm_gift_card_ledger WHERE workspace_id=? AND project_id=? AND payment_id=? AND kind='restore' LIMIT 1", [scope.workspaceId, scope.projectId, payment.id])) return null;
  const back = BigInt(redeem.amount_cents);
  const next = card.status === 'void' ? BigInt(card.balance_cents) : BigInt(card.balance_cents) + back; // a voided card stays at zero
  await db.run('UPDATE crm_gift_cards SET balance_cents=? WHERE id=? AND workspace_id=? AND project_id=?', [next.toString(), card.id, scope.workspaceId, scope.projectId]);
  await db.run('INSERT INTO crm_gift_card_ledger (workspace_id, project_id, card_id, kind, amount_cents, balance_after_cents, document_id, payment_id, created_by) VALUES (?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, card.id, 'restore', back.toString(), next.toString(), redeem.document_id, payment.id, scope.userId ?? null]);
  await activity(db, scope, 'giftcard.restored', card.id, `${mask(card.code)} +${money(back)}`);
  return { card_id: Number(card.id), balance_cents: Number(next) };
}
