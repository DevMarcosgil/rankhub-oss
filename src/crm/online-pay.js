// Online payments (GHL parity wave 2, lane 17; migration 312). The service layer over the processor interface
// (src/crm/processor/index.js): the project's account and switches, paying an invoice online, saved cards, refunds, the webhook,
// and the unified transactions list. Nothing is charged unless ALL of these hold: keys saved for the project, the project's
// online switch on, the channel on, and the server flag CRM_STRIPE_ENABLED set (tests install a fake instead, see index.js).
//
// Money rules
//   Integer cents. A sale is always a payment on one of OUR invoices (orders, links, subscriptions and booking deposits make an
//   invoice first), so Books sees it through the existing posting functions only: invoiceIssued when the invoice is issued,
//   paymentRecorded inside payments.postPayment when the money arrives, paymentReversed inside the refund. Nothing here writes
//   a journal line itself.
//   A refund reverses the online payment on its invoice. A partial refund reverses it and records the part that was kept as a
//   new payment, so the invoice's balance is exactly what the customer still owes and the books net to the money really held.
//   Idempotency: every processor write carries a key built from our own row ids; crm_pay_transactions.idem_key, crm_pay_refunds
//   .request_key and crm_pay_events (project, provider, event id) are unique, so a repeated click, retry or redelivered webhook
//   changes nothing the second time.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { seal, unseal } from '../vault.js';
import { tx, txRetry, fail, str, idOf, activity } from './store.js';
import { emitEvent } from './events.js';
import { businessDay } from '../field/store.js';
import { ownedDoc, postPayment, centsOf, money } from './payments.js';
import { reversePaymentIn } from './payments-extra.js';
import { PROVIDERS, SALE_CHANNELS, providerInfo, createProcessor, stripeKeyShape, webhookSecretShape, paypalKeyShape, processorOverride, uuidFrom, ProcessorError } from './processor/index.js';
import { STRIPE_METHODS } from './processor/stripe.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const MIN_ONLINE_CENTS = 50; // Stripe will not take less than 50 cents in USD
export const MAX_ONLINE_CENTS = 99999999n; // $999,999.99 per online payment
export const CHANNEL_LABELS = { invoice: 'Invoice pay page', payment_link: 'Payment links', order_form: 'Order forms', booking: 'Booking deposits', subscription: 'Subscriptions', text_to_pay: 'Text to pay', store: 'Store checkout' };
const bind = (scope, provider) => `${scope.workspaceId}:${scope.projectId}:pay:${provider}`;
// The webhook address is the credential and names its own project, so this one lookup cannot be scoped by the request.
const HOOK_LOOKUP = 'SELECT workspace_id, project_id, provider FROM crm_pay_accounts WHERE hook_token=?';
const day = (v) => (v == null ? null : String(v instanceof Date ? v.toISOString() : v).slice(0, 10));
const flag = (v) => (['1', 'true', 'on', 'yes', true, 1].includes(v) ? 1 : 0);

// ---------------------------------------------------------------------------------------------- account
export async function getAccount(scope, provider = 'stripe') {
  return one('SELECT * FROM crm_pay_accounts WHERE workspace_id=? AND project_id=? AND provider=?', [scope.workspaceId, scope.projectId, provider]);
}
function keysOf(scope, acct) {
  if (!acct?.sealed_keys) return null;
  try { return unseal(acct.sealed_keys, bind(scope, acct.provider)); } catch { return null; }
}
const cleanMethods = (v, allowed) => {
  const list = (Array.isArray(v) ? v : String(v ?? 'card').split(',')).map((m) => String(m).trim()).filter((m) => allowed.includes(m));
  return [...new Set(list.length ? list : ['card'])].join(',');
};
// Save keys and options. Blank key fields keep what is saved. The keys are sealed with the vault key and never sent back.
export async function saveAccount(scope, input) {
  const provider = String(input.provider || 'stripe');
  const info = providerInfo(provider);
  if (!info) fail(400, 'Unknown payment provider');
  if (!info.implemented) fail(409, `${info.label} is not built yet. Stripe is the one provider that works today.`);
  const descriptor = String(input.statement_descriptor ?? '').trim();
  if (descriptor && !/^[A-Za-z0-9 .\-]{5,22}$/.test(descriptor)) fail(400, 'The statement text is 5 to 22 letters, digits, spaces, dots or dashes');
  return tx(async (db) => {
    const cur = await db.get('SELECT * FROM crm_pay_accounts WHERE workspace_id=? AND project_id=? AND provider=? FOR UPDATE', [scope.workspaceId, scope.projectId, provider]);
    const keys = { ...(cur?.sealed_keys ? (keysOf(scope, cur) || {}) : {}) };
    let mode = cur?.mode || 'test'; let hint = cur?.key_hint || '';
    try {
      if (provider === 'paypal') { // Batch R2 GHL-071: PayPal's own key fields; the mode (sandbox/live) rides in the sealed keys
        if (String(input.client_id || '').trim() || String(input.client_secret || '').trim()) { const k = paypalKeyShape(input.client_id || keys.client_id, input.client_secret || keys.client_secret); keys.client_id = k.clientId; keys.client_secret = k.clientSecret; hint = k.hint; }
        if (String(input.webhook_id || '').trim()) keys.webhook_id = String(input.webhook_id).trim().slice(0, 80);
        if (['test', 'live'].includes(String(input.mode || ''))) { keys.mode = String(input.mode); mode = keys.mode; }
      } else {
        if (String(input.secret_key || '').trim()) { const k = stripeKeyShape(input.secret_key); keys.secret_key = k.secretKey; mode = k.mode; hint = k.hint; }
        if (String(input.webhook_secret || '').trim()) keys.webhook_secret = webhookSecretShape(input.webhook_secret);
      }
    } catch (e) { if (e instanceof ProcessorError) fail(400, e.message); throw e; }
    const enable = flag(input.online_enabled);
    if (enable && (provider === 'paypal' ? !(keys.client_id && keys.client_secret) : !(keys.secret_key && keys.webhook_secret))) fail(409, provider === 'paypal' ? 'Save the PayPal client id and secret before switching online payments on' : 'Save the secret key and the webhook signing secret before switching online payments on');
    const methods = cleanMethods(input.methods ?? cur?.methods, info.methods);
    const sealed = JSON.stringify(seal(keys, bind(scope, provider)));
    if (cur) {
      await db.run('UPDATE crm_pay_accounts SET sealed_keys=?, key_hint=?, mode=?, online_enabled=?, methods=?, save_cards=?, statement_descriptor=?, updated_by=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?',
        [sealed, hint, mode, enable, methods, flag(input.save_cards), descriptor, scope.userId ?? null, cur.id, scope.workspaceId]);
    } else {
      await db.run('INSERT INTO crm_pay_accounts (workspace_id, project_id, provider, hook_token, sealed_keys, key_hint, mode, online_enabled, methods, save_cards, statement_descriptor, updated_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, provider, crypto.randomBytes(16).toString('hex'), sealed, hint, mode, enable, methods, flag(input.save_cards), descriptor, scope.userId ?? null]);
    }
    await activity(db, scope, 'payaccount.saved', null, `${info.label} ${mode} mode, online payments ${enable ? 'on' : 'off'}`);
    return { provider, mode, online_enabled: enable, has_keys: provider === 'paypal' ? !!(keys.client_id && keys.client_secret) : !!(keys.secret_key && keys.webhook_secret) };
  });
}
export async function removeKeys(scope, input = {}) {
  const provider = String(input.provider || 'stripe');
  return tx(async (db) => {
    const cur = await db.get('SELECT id FROM crm_pay_accounts WHERE workspace_id=? AND project_id=? AND provider=? FOR UPDATE', [scope.workspaceId, scope.projectId, provider]);
    if (!cur) fail(404, 'No account saved');
    await db.run("UPDATE crm_pay_accounts SET sealed_keys=NULL, key_hint='', online_enabled=0, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [cur.id, scope.workspaceId]);
    await activity(db, scope, 'payaccount.keys_removed', cur.id, provider);
    return { removed: true };
  });
}
export async function setChannel(scope, input) {
  const channel = SALE_CHANNELS.includes(input.channel) ? input.channel : fail(400, 'Unknown channel');
  const provider = providerInfo(input.provider || 'stripe') ? String(input.provider || 'stripe') : fail(400, 'Unknown provider');
  const info = providerInfo(provider);
  if (!info.implemented) fail(409, `${info.label} is not built yet`);
  if (!info.covers.includes(channel)) fail(409, `${info.label} does not take ${CHANNEL_LABELS[channel]}`);
  await q('INSERT INTO crm_pay_channels (workspace_id, project_id, channel, provider, enabled) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE provider=VALUES(provider), enabled=VALUES(enabled), updated_at=CURRENT_TIMESTAMP(3)',
    [scope.workspaceId, scope.projectId, channel, provider, flag(input.enabled ?? 1)]);
  return { channel, provider, enabled: flag(input.enabled ?? 1) };
}
export async function listChannels(scope) {
  const rows = await q('SELECT channel, provider, enabled FROM crm_pay_channels WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return SALE_CHANNELS.map((c) => { const r = rows.find((x) => x.channel === c); return { channel: c, label: CHANNEL_LABELS[c], provider: r?.provider || 'stripe', enabled: r ? Number(r.enabled) === 1 : true }; });
}

// Why a sale can or cannot start right now, and the processor to use. `needEnabled`: the project switch and the channel must be on.
// `needFlag`: the server flag must be set (a test fake stands in for it). A webhook needs neither: a payment that really happened
// must still be recorded after someone switches online payments off.
export async function resolveStatus(scope, { channel = null, needEnabled = true, needFlag = true } = {}) {
  let provider = 'stripe';
  if (channel && needEnabled) {
    const ch = await one('SELECT provider, enabled FROM crm_pay_channels WHERE workspace_id=? AND project_id=? AND channel=?', [scope.workspaceId, scope.projectId, channel]);
    if (ch) { if (!Number(ch.enabled)) return { ready: false, reason: `${CHANNEL_LABELS[channel] || channel} is switched off` }; provider = ch.provider; }
  }
  const info = providerInfo(provider);
  if (!info?.implemented) return { ready: false, reason: `${info?.label || provider} is not built yet` };
  const acct = await getAccount(scope, provider);
  const keys = keysOf(scope, acct);
  const hasKeys = provider === 'paypal' ? !!(keys?.client_id && keys?.client_secret) : !!keys?.secret_key; // Batch R2 GHL-071: each provider's own key fields
  if (!acct || !hasKeys) return { ready: false, reason: `No ${info.label} keys are saved for this project` };
  if (needEnabled && !Number(acct.online_enabled)) return { ready: false, reason: 'Online payments are switched off for this project' };
  if (needFlag && !processorOverride() && (provider === 'paypal' ? !config.crm?.paypalEnabled : !config.crm?.stripeEnabled)) return { ready: false, reason: provider === 'paypal' ? 'PayPal payments are not enabled on this server (CRM_PAYPAL is not set)' : 'Online payments are not enabled on this server (CRM_STRIPE_ENABLED is not set)' };
  let processor;
  try { processor = createProcessor(provider, keys); } catch (e) { return { ready: false, reason: e.message }; }
  return { ready: true, processor, account: acct, provider, methods: String(acct.methods || 'card').split(',').filter(Boolean), saveCards: Number(acct.save_cards) === 1, descriptor: acct.statement_descriptor || '' };
}
// The same answer without the processor object, for pages.
export async function publicStatus(scope, channel) {
  const s = await resolveStatus(scope, { channel });
  return s.ready ? { ready: true } : { ready: false, reason: s.reason };
}
export async function accountView(scope) {
  const acct = await getAccount(scope, 'stripe');
  const keys = keysOf(scope, acct);
  const st = await resolveStatus(scope, { needEnabled: false });
  return {
    providers: PROVIDERS.map((p) => ({ key: p.key, label: p.label, implemented: p.implemented, needs: p.needs, covers: p.covers })),
    server_flag: !!config.crm?.stripeEnabled || !!processorOverride(),
    account: acct ? { provider: acct.provider, mode: acct.mode, key_hint: acct.key_hint, has_secret_key: !!keys?.secret_key, has_webhook_secret: !!keys?.webhook_secret, online_enabled: Number(acct.online_enabled) === 1, methods: String(acct.methods).split(','), save_cards: Number(acct.save_cards) === 1, statement_descriptor: acct.statement_descriptor, hook_path: `/hooks/pay/${acct.hook_token}`, hook_url: `${config.appUrl}/hooks/pay/${acct.hook_token}` } : null,
    method_choices: STRIPE_METHODS,
    channels: await listChannels(scope),
    ready: st.ready, reason: st.ready ? '' : st.reason,
  };
}

// ---------------------------------------------------------------------------------------------- customers and cards
export async function customerRefFor(processor, scope, provider, contact) {
  const have = await one('SELECT customer_ref FROM crm_pay_customers WHERE workspace_id=? AND project_id=? AND contact_id=? AND provider=?', [scope.workspaceId, scope.projectId, contact.id, provider]);
  if (have) return have.customer_ref;
  const made = await processor.ensureCustomer({ contact, idempotencyKey: `cus:${scope.projectId}:${contact.id}` });
  await q('INSERT IGNORE INTO crm_pay_customers (workspace_id, project_id, contact_id, provider, customer_ref) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, contact.id, provider, made.ref]);
  const row = await one('SELECT customer_ref FROM crm_pay_customers WHERE workspace_id=? AND project_id=? AND contact_id=? AND provider=?', [scope.workspaceId, scope.projectId, contact.id, provider]);
  return row.customer_ref;
}
export async function listMethods(scope, contactId) {
  return q('SELECT id, provider, brand, last4, exp_month, exp_year, is_default, created_at FROM crm_pay_methods WHERE workspace_id=? AND project_id=? AND contact_id=? AND removed_at IS NULL ORDER BY is_default DESC, id DESC', [scope.workspaceId, scope.projectId, idOf(contactId, 'Contact')]);
}
export async function removeMethod(scope, input) {
  const m = await one('SELECT * FROM crm_pay_methods WHERE id=? AND workspace_id=? AND project_id=? AND removed_at IS NULL', [idOf(input.method_id, 'Saved card'), scope.workspaceId, scope.projectId]);
  if (!m) fail(404, 'Saved card not found');
  const st = await resolveStatus(scope, { needEnabled: false });
  if (st.ready) { try { await st.processor.detachPaymentMethod({ methodRef: m.method_ref, idempotencyKey: `detach:${m.id}` }); } catch (e) { fail(502, `The processor would not remove the card: ${e.message}`); } }
  await q('UPDATE crm_pay_methods SET removed_at=NOW(), is_default=0 WHERE id=? AND workspace_id=?', [m.id, scope.workspaceId]);
  return { removed: true };
}
export async function setDefaultMethod(scope, input) {
  return tx(async (db) => {
    const m = await db.get('SELECT * FROM crm_pay_methods WHERE id=? AND workspace_id=? AND project_id=? AND removed_at IS NULL FOR UPDATE', [idOf(input.method_id, 'Saved card'), scope.workspaceId, scope.projectId]);
    if (!m) fail(404, 'Saved card not found');
    await db.run('UPDATE crm_pay_methods SET is_default=0 WHERE workspace_id=? AND project_id=? AND contact_id=?', [scope.workspaceId, scope.projectId, m.contact_id]);
    await db.run('UPDATE crm_pay_methods SET is_default=1 WHERE id=? AND workspace_id=?', [m.id, scope.workspaceId]);
    return { default: Number(m.id) };
  });
}
async function noteMethod(db, scope, provider, customerRef, method) {
  const c = await db.get('SELECT contact_id FROM crm_pay_customers WHERE workspace_id=? AND project_id=? AND provider=? AND customer_ref=?', [scope.workspaceId, scope.projectId, provider, customerRef]);
  if (!c || !method?.ref) return null;
  const have = await db.get('SELECT COUNT(*) AS n FROM crm_pay_methods WHERE workspace_id=? AND project_id=? AND contact_id=? AND removed_at IS NULL', [scope.workspaceId, scope.projectId, c.contact_id]);
  await db.run('INSERT INTO crm_pay_methods (workspace_id, project_id, contact_id, provider, method_ref, brand, last4, exp_month, exp_year, is_default) VALUES (?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE removed_at=NULL, brand=VALUES(brand), last4=VALUES(last4), exp_month=VALUES(exp_month), exp_year=VALUES(exp_year)',
    [scope.workspaceId, scope.projectId, c.contact_id, provider, method.ref, String(method.brand || '').slice(0, 20), String(method.last4 || '').slice(-4), method.exp_month ?? null, method.exp_year ?? null, Number(have.n) === 0 ? 1 : 0]);
  return Number(c.contact_id);
}

// ---------------------------------------------------------------------------------------------- paying an invoice
const balanceOf = (d) => BigInt(d.total_cents) - BigInt(d.paid_cents) - BigInt(d.credited_cents ?? 0);
const origin = () => String(config.appUrl || '').replace(/\/+$/, '');

// Starts a hosted payment for (part of) one issued invoice and returns where to send the customer. Safe to repeat: the same
// request key and amount gives the same transaction and the same hosted page.
export async function startInvoicePayment(scope, input, { successUrl, cancelUrl, channel = 'invoice', source = 'invoice', linkId = null, orderId = null, extraMethods = [], saveCard = null } = {}) {
  const st = await resolveStatus(scope, { channel });
  if (!st.ready) fail(409, st.reason);
  const requestKey = String(input.request_key || '');
  if (!UUID.test(requestKey)) fail(400, 'Missing payment key');
  const made = await tx(async (db) => {
    const d = await ownedDoc(db, scope, input.document_id, true);
    if (d.kind !== 'invoice') fail(400, 'Online payment is for invoices');
    if (!['issued', 'partial'].includes(d.status)) fail(409, d.status === 'paid' ? 'This invoice is already paid' : `This invoice is ${d.status === 'draft' ? 'not issued yet' : d.status}`);
    const balance = balanceOf(d);
    const amount = input.amount !== undefined && input.amount !== null && input.amount !== '' ? centsOf(input.amount, 'Amount') : balance;
    if (amount < BigInt(MIN_ONLINE_CENTS)) fail(400, `The smallest online payment is ${money(MIN_ONLINE_CENTS)}`);
    if (amount > balance) fail(400, `Amount is more than the balance of ${money(balance)}`);
    if (amount > MAX_ONLINE_CENTS) fail(400, 'That is more than one online payment can take');
    const contact = await db.get('SELECT id, name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=?', [d.contact_id, scope.workspaceId]);
    const idem = `inv:${d.id}:${amount}:${requestKey}`;
    let row = await db.get('SELECT * FROM crm_pay_transactions WHERE project_id=? AND idem_key=?', [scope.projectId, idem]);
    if (!row) {
      const ins = await db.run('INSERT INTO crm_pay_transactions (workspace_id, project_id, contact_id, document_id, order_id, link_id, source, provider, idem_key, amount_cents, currency, status, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, d.contact_id, d.id, orderId, linkId, source, st.provider, idem, amount.toString(), d.currency, 'pending', scope.userId ?? null]);
      row = await db.get('SELECT * FROM crm_pay_transactions WHERE id=? AND workspace_id=?', [ins.insertId, scope.workspaceId]);
      await activity(db, scope, 'onlinepay.started', row.id, `${d.number}: ${money(amount)}`);
    }
    return { row, d, contact };
  });
  const { row, d, contact } = made;
  if (row.status === 'succeeded') fail(409, 'This payment already went through');
  if (row.status !== 'pending') fail(409, 'That payment attempt ended. Reload the page and try again.');
  let session;
  try {
    session = await st.processor.createCheckoutSession({
      mode: 'payment', name: `Invoice ${d.number}`, amount_cents: Number(row.amount_cents), currency: d.currency,
      customerRef: (saveCard ?? st.saveCards) ? await customerRefFor(st.processor, scope, st.provider, contact) : undefined, customerEmail: contact.email || undefined,
      successUrl: successUrl || `${origin()}/pay/done`, cancelUrl: cancelUrl || `${origin()}/pay/done`, methods: [...st.methods, ...extraMethods], saveCard: saveCard ?? st.saveCards,
      clientReference: `tx${row.id}`, idempotencyKey: row.idem_key, expiresInMinutes: 60 * 24,
      metadata: { rh_tx: row.id, rh_ws: scope.workspaceId, rh_project: scope.projectId, rh_doc: d.id },
    });
  } catch (e) {
    await q("UPDATE crm_pay_transactions SET status='failed', failure=? WHERE id=? AND workspace_id=? AND status='pending'", [String(e.message).slice(0, 300), row.id, scope.workspaceId]);
    fail(e.statusCode === 402 ? 402 : 502, `Payment could not be started: ${e.message}`);
  }
  await q('UPDATE crm_pay_transactions SET checkout_ref=?, provider_ref=COALESCE(?, provider_ref) WHERE id=? AND workspace_id=?', [session.ref, session.paymentRef || null, row.id, scope.workspaceId]);
  await (await import('./pay-pixel-w61.js')).firePayEvent(scope, { event: 'InitiateCheckout', contactId: d.contact_id, valueCents: Number(row.amount_cents), transactionId: row.id }); // W6.1 D-A6-010: queued only when CRM_PAY_PIXEL is on and the project has a Meta pixel; never throws
  return { transaction_id: Number(row.id), url: session.url, amount_cents: Number(row.amount_cents) };
}

// Charge a saved card with no customer present (autopay, the workflow charge step, late fees). Needs a default saved card.
export async function chargeSavedCard(scope, { documentId, amountCents = null, requestKey, methodId = null, source = 'autopay', channel = 'invoice' }) {
  const st = await resolveStatus(scope, { channel });
  if (!st.ready) return { charged: false, reason: st.reason };
  if (!requestKey) fail(400, 'Missing payment key');
  const prep = await tx(async (db) => {
    const d = await ownedDoc(db, scope, documentId, true);
    if (d.kind !== 'invoice' || !['issued', 'partial'].includes(d.status)) return { skip: `Invoice ${d.number || d.id} is not open` };
    const balance = balanceOf(d);
    const amount = amountCents != null ? BigInt(amountCents) : balance;
    if (amount < BigInt(MIN_ONLINE_CENTS) || amount > balance) return { skip: 'The amount is not payable online' };
    const method = methodId
      ? await db.get('SELECT * FROM crm_pay_methods WHERE id=? AND workspace_id=? AND project_id=? AND contact_id=? AND removed_at IS NULL', [idOf(methodId, 'Saved card'), scope.workspaceId, scope.projectId, d.contact_id])
      : await db.get('SELECT * FROM crm_pay_methods WHERE workspace_id=? AND project_id=? AND contact_id=? AND removed_at IS NULL ORDER BY is_default DESC, id DESC LIMIT 1', [scope.workspaceId, scope.projectId, d.contact_id]);
    if (!method) return { skip: 'The customer has no saved card' };
    const contact = await db.get('SELECT id, name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=?', [d.contact_id, scope.workspaceId]);
    const idem = `auto:${d.id}:${amount}:${requestKey}`;
    let row = await db.get('SELECT * FROM crm_pay_transactions WHERE project_id=? AND idem_key=?', [scope.projectId, idem]);
    if (!row) {
      const ins = await db.run('INSERT INTO crm_pay_transactions (workspace_id, project_id, contact_id, document_id, source, provider, idem_key, amount_cents, currency, status, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, d.contact_id, d.id, source, st.provider, idem, amount.toString(), d.currency, 'pending', scope.userId ?? null]);
      row = await db.get('SELECT * FROM crm_pay_transactions WHERE id=? AND workspace_id=?', [ins.insertId, scope.workspaceId]);
    }
    return { row, d, method, contact };
  });
  if (prep.skip) return { charged: false, reason: prep.skip };
  if (prep.row.status === 'succeeded') return { charged: true, replay: true, transaction_id: Number(prep.row.id) };
  let pi;
  try {
    const customerRef = await customerRefFor(st.processor, scope, st.provider, prep.contact);
    pi = await st.processor.createPaymentIntent({ amount_cents: Number(prep.row.amount_cents), currency: prep.d.currency, customerRef, paymentMethodRef: prep.method.method_ref, offSession: true, confirm: true,
      description: `Invoice ${prep.d.number}`, idempotencyKey: prep.row.idem_key, metadata: { rh_tx: prep.row.id, rh_ws: scope.workspaceId, rh_project: scope.projectId, rh_doc: prep.d.id }, statementDescriptor: st.descriptor || undefined });
  } catch (e) {
    await q("UPDATE crm_pay_transactions SET status='failed', failure=? WHERE id=? AND workspace_id=? AND status='pending'", [String(e.message).slice(0, 300), prep.row.id, scope.workspaceId]);
    return { charged: false, reason: e.message, transaction_id: Number(prep.row.id) };
  }
  if (pi.status === 'succeeded') {
    await q('UPDATE crm_pay_transactions SET provider_ref=? WHERE id=? AND workspace_id=?', [pi.ref, prep.row.id, scope.workspaceId]);
    await settleTransaction(scope, prep.row.id, { providerRef: pi.ref, amountCents: pi.amount_cents });
    return { charged: true, transaction_id: Number(prep.row.id) };
  }
  await q("UPDATE crm_pay_transactions SET status='failed', provider_ref=?, failure=? WHERE id=? AND workspace_id=? AND status='pending'", [pi.ref, String(pi.failure || (pi.status === 'requires_action' ? 'The card needs the customer to confirm' : 'Payment failed')).slice(0, 300), prep.row.id, scope.workspaceId]);
  return { charged: false, reason: pi.failure || 'The payment did not go through', transaction_id: Number(prep.row.id) };
}

// The money arrived. Idempotent: a settled transaction answers { replay: true }. The payment is posted to the invoice through
// payments.postPayment (which posts to Books). A payment that arrives for an invoice that is no longer payable (it was paid by
// check meanwhile, or voided) is kept as a succeeded transaction with a note, never posted twice.
export async function settleTransaction(scope, transactionId, { providerRef = null, amountCents = null } = {}) {
  return txRetry(async (db) => {
    const t = await db.get('SELECT * FROM crm_pay_transactions WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(transactionId, 'Transaction'), scope.workspaceId, scope.projectId]);
    if (!t) fail(404, 'Transaction not found');
    if (t.status === 'succeeded' || t.status === 'refunded' || t.status === 'part_refund') return { id: Number(t.id), replay: true };
    if (amountCents != null && Number(amountCents) > 0 && BigInt(amountCents) !== BigInt(t.amount_cents)) {
      await db.run("UPDATE crm_pay_transactions SET status='review', failure=? WHERE id=? AND workspace_id=?", [`The processor reported ${money(amountCents)} but ${money(t.amount_cents)} was expected. Nothing was recorded.`, t.id, scope.workspaceId]);
      return { id: Number(t.id), mismatch: true };
    }
    let paymentId = null; let note = ''; let doc = null;
    if (t.document_id) {
      doc = await ownedDoc(db, scope, t.document_id, true);
      const amount = BigInt(t.amount_cents);
      if (doc.kind === 'invoice' && ['issued', 'partial'].includes(doc.status) && amount <= balanceOf(doc)) {
        const r = await postPayment(db, scope, doc, { amount, method: 'card', reference: `${t.provider} ${providerRef || t.provider_ref || ''}`.trim().slice(0, 120), on: businessDay().date, requestKey: uuidFrom(`settle:${t.id}`) });
        paymentId = r.payment_id;
      } else note = 'Paid online after the invoice could no longer take it. Refund this payment or apply it by hand.';
    }
    await db.run("UPDATE crm_pay_transactions SET status='succeeded', succeeded_at=NOW(), provider_ref=COALESCE(?, provider_ref), manual_payment_id=?, failure=? WHERE id=? AND workspace_id=?", [providerRef, paymentId, note, t.id, scope.workspaceId]);
    await activity(db, scope, 'onlinepay.succeeded', t.id, `${doc?.number || ''} ${money(t.amount_cents)}${note ? ' (needs review)' : ''}`.trim());
    const fresh = { ...t, status: 'succeeded', manual_payment_id: paymentId };
    if (typeof db.after === 'function' && t.contact_id) db.after(async () => { await (await import('./pay-pixel-w61.js')).firePayEvent(scope, { event: 'AddPaymentInfo', contactId: t.contact_id, valueCents: Number(t.amount_cents), transactionId: t.id }); }); // W6.1 D-A6-010: the processor confirmed the payment details
    if (!note) {
      if (t.order_id) await (await import('./pay-orders.js')).orderPaid(db, scope, fresh, doc);
      if (t.source === 'booking') await (await import('./booking-pay.js')).bookingPaid(db, scope, fresh, doc);
      if (doc && !t.order_id && t.source !== 'booking') await (await import('./pay-receipts.js')).invoiceReceipt(db, scope, t, doc);
    }
    return { id: Number(t.id), payment_id: paymentId, needs_review: !!note };
  });
}

// ---------------------------------------------------------------------------------------------- refunds
// Refund (part of) a succeeded online payment. The processor refund is sent first with a key built from the request key; the
// books step runs in one transaction afterwards and is retried by sending the same request again.
export async function refundTransaction(scope, input) {
  const requestKey = String(input.request_key || '');
  if (!UUID.test(requestKey)) fail(400, 'Missing refund key');
  const reason = str(input.reason, { max: 80, label: 'Reason' });
  const prep = await tx(async (db) => {
    const t = await db.get('SELECT * FROM crm_pay_transactions WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.transaction_id, 'Transaction'), scope.workspaceId, scope.projectId]);
    if (!t) fail(404, 'Transaction not found');
    const prior = await db.get('SELECT * FROM crm_pay_refunds WHERE project_id=? AND request_key=?', [scope.projectId, requestKey]);
    if (prior) { if (String(prior.transaction_id) !== String(t.id)) fail(409, 'That refund key belongs to another payment'); return { t, refund: prior, replay: true }; }
    if (!['succeeded', 'part_refund'].includes(t.status)) fail(409, `This payment is ${t.status}; only a succeeded payment can be refunded`);
    if (!t.provider_ref) fail(409, 'This payment has no processor reference to refund');
    const left = BigInt(t.amount_cents) - BigInt(t.refunded_cents);
    const amount = input.amount !== undefined && input.amount !== null && input.amount !== '' ? centsOf(input.amount, 'Amount') : left;
    if (amount <= 0n) fail(400, 'Amount must be more than zero');
    if (amount > left) fail(400, `Only ${money(left)} is left to refund`);
    const ins = await db.run('INSERT INTO crm_pay_refunds (workspace_id, project_id, transaction_id, amount_cents, reason, status, request_key, created_by) VALUES (?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, t.id, amount.toString(), reason, 'pending', requestKey, scope.userId ?? null]);
    return { t, refund: await db.get('SELECT * FROM crm_pay_refunds WHERE id=? AND workspace_id=?', [ins.insertId, scope.workspaceId]) };
  });
  if (prep.refund.status === 'done') return { refund_id: Number(prep.refund.id), amount_cents: Number(prep.refund.amount_cents), replay: true };
  const st = await resolveStatus(scope, { needEnabled: false });
  if (!st.ready) fail(409, st.reason);
  let r;
  try { r = await st.processor.refund({ paymentRef: prep.t.provider_ref, amount_cents: Number(prep.refund.amount_cents), reason, idempotencyKey: `refund:${requestKey}` }); }
  catch (e) {
    await q("UPDATE crm_pay_refunds SET status='failed' WHERE id=? AND workspace_id=? AND status='pending'", [prep.refund.id, scope.workspaceId]);
    fail(e.statusCode === 402 ? 402 : 502, `The refund was not accepted: ${e.message}`);
  }
  await applyRefundBooks(scope, prep.refund.id, r.ref);
  await (await import('./pay-prefs.js')).teamAlert(null, scope, 'refund', { title: `Refund of ${money(prep.refund.amount_cents)} sent`, body: reason, url: `/crm/payments?project=${scope.projectId}&tab=transactions&tx=${prep.t.id}` });
  return { refund_id: Number(prep.refund.id), amount_cents: Number(prep.refund.amount_cents) };
}
// Books and workflow side of a refund the processor has accepted. Once per refund row (books_applied).
async function applyRefundBooks(scope, refundId, providerRef) {
  return txRetry(async (db) => {
    const rf = await db.get('SELECT * FROM crm_pay_refunds WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [refundId, scope.workspaceId, scope.projectId]);
    if (!rf || Number(rf.books_applied) === 1) return { replay: true };
    const t = await db.get('SELECT * FROM crm_pay_transactions WHERE id=? AND workspace_id=? FOR UPDATE', [rf.transaction_id, scope.workspaceId]);
    const refundedNow = BigInt(t.refunded_cents) + BigInt(rf.amount_cents);
    const kept = BigInt(t.amount_cents) - refundedNow;
    let newPayment = t.manual_payment_id;
    if (t.manual_payment_id) {
      const live = await db.get('SELECT id, reversed_at FROM crm_manual_payments WHERE id=? AND workspace_id=?', [t.manual_payment_id, scope.workspaceId]);
      if (live && !live.reversed_at) {
        const { doc } = await reversePaymentIn(db, scope, live.id, `online refund ${money(rf.amount_cents)}`);
        newPayment = null;
        if (kept > 0n) {
          const again = await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=? FOR UPDATE', [doc.id, scope.workspaceId]);
          const r = await postPayment(db, scope, again, { amount: kept, method: 'card', reference: `${t.provider} ${t.provider_ref} after refund`.slice(0, 120), on: businessDay().date, requestKey: uuidFrom(`keep:${rf.id}`) });
          newPayment = r.payment_id;
        }
      }
    }
    const status = kept === 0n ? 'refunded' : 'part_refund';
    await db.run('UPDATE crm_pay_transactions SET refunded_cents=?, status=?, manual_payment_id=? WHERE id=? AND workspace_id=?', [refundedNow.toString(), status, newPayment, t.id, scope.workspaceId]);
    await db.run("UPDATE crm_pay_refunds SET status='done', books_applied=1, provider_ref=? WHERE id=? AND workspace_id=?", [providerRef || null, rf.id, scope.workspaceId]);
    await activity(db, scope, 'onlinepay.refunded', t.id, `${money(rf.amount_cents)} of ${money(t.amount_cents)}${rf.reason ? ` (${rf.reason})` : ''}`);
    if (t.order_id) await (await import('./pay-orders.js')).orderRefunded(db, scope, t, status);
    await emitEvent(db, scope, 'refund', t.contact_id, { transaction_id: Number(t.id), document_id: t.document_id ? Number(t.document_id) : null, order_id: t.order_id ? Number(t.order_id) : null, amount_cents: Number(rf.amount_cents), full: status === 'refunded' });
    return { applied: true };
  });
}
// A refund made at the processor (its dashboard): bring our side up to the processor's total, once per event.
async function reconcileExternalRefund(scope, ev) {
  const t = await one('SELECT * FROM crm_pay_transactions WHERE workspace_id=? AND project_id=? AND provider_ref=?', [scope.workspaceId, scope.projectId, ev.paymentRef]);
  if (!t) return { ignored: true };
  const diff = BigInt(ev.refunded_total_cents) - BigInt(t.refunded_cents);
  if (diff <= 0n) return { ignored: true };
  const key = uuidFrom(`ext:${ev.id}`);
  const ins = await q('INSERT IGNORE INTO crm_pay_refunds (workspace_id, project_id, transaction_id, amount_cents, reason, status, request_key) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, t.id, diff.toString(), 'refunded at the processor', 'pending', key]);
  const row = await one('SELECT id FROM crm_pay_refunds WHERE project_id=? AND request_key=?', [scope.projectId, key]);
  if (!ins.affectedRows && !row) return { ignored: true };
  return applyRefundBooks(scope, row.id, null);
}

// ---------------------------------------------------------------------------------------------- webhook
// POST /hooks/pay/<hook token>. Returns { status, body }. A bad signature is a 400 and nothing is stored. A good event is stored
// once; a redelivery of a finished event answers 200 and does nothing. A failure while applying answers 500 so the processor retries.
export async function handleWebhook(hookToken, rawBody, signatureHeader, { now } = {}) {
  if (!/^[a-f0-9]{32}$/.test(String(hookToken))) return { status: 404, body: { error: 'not_found' } };
  const acct = await one(HOOK_LOOKUP, [hookToken]); // the address itself names the project: there is no scope to filter by yet
  if (!acct) return { status: 404, body: { error: 'not_found' } };
  const scope = { workspaceId: acct.workspace_id, projectId: acct.project_id, userId: null };
  const st = await resolveStatus(scope, { needEnabled: false, needFlag: false });
  if (!st.ready) return { status: 409, body: { error: 'not_configured' } };
  let raw; let ev;
  try { raw = await st.processor.verifyWebhook(rawBody, signatureHeader, { now }); ev = st.processor.parseEvent(raw); } // awaited: PayPal verifies by calling back (Batch R2 GHL-071); a plain return value awaits to itself
  catch (e) { if (e instanceof ProcessorError) return { status: 400, body: { error: e.code || 'bad_request' } }; throw e; }
  // Batch R2 GHL-071: a PayPal order the buyer approved is not yet money — the capture call makes it so, and the
  // event then continues as the capture's own success (the later CAPTURE.COMPLETED delivery finds the transaction
  // already settled by its provider reference and does nothing twice).
  if (ev.type === 'checkout.approved' && typeof st.processor.captureOrder === 'function') {
    try { const cap = await st.processor.captureOrder(ev.ref); ev = { ...ev, type: 'payment.succeeded', ref: cap.ref, paymentRef: cap.ref, amount_cents: cap.amount_cents }; }
    catch (e) { if (e instanceof ProcessorError) return { status: 500, body: { error: 'capture_failed' } }; throw e; }
  }
  if (!ev.id) return { status: 400, body: { error: 'bad_body' } };
  const ins = await q('INSERT IGNORE INTO crm_pay_events (workspace_id, project_id, provider, event_id, event_type, body) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, acct.provider, String(ev.id).slice(0, 80), String(ev.type).slice(0, 60), Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody)]);
  if (!ins.affectedRows) {
    const prior = await one('SELECT status FROM crm_pay_events WHERE project_id=? AND provider=? AND event_id=?', [scope.projectId, acct.provider, String(ev.id).slice(0, 80)]);
    if (prior && prior.status !== 'error' && prior.status !== 'received') return { status: 200, body: { received: true, duplicate: true } };
  }
  try {
    const out = await applyEvent(scope, acct.provider, ev);
    await q('UPDATE crm_pay_events SET status=?, processed_at=NOW(), error=? WHERE project_id=? AND provider=? AND event_id=?', [ev.type === 'ignored' || out?.ignored ? 'ignored' : 'done', '', scope.projectId, acct.provider, String(ev.id).slice(0, 80)]);
    return { status: 200, body: { received: true } };
  } catch (e) {
    await q("UPDATE crm_pay_events SET status='error', error=? WHERE project_id=? AND provider=? AND event_id=?", [String(e.message).slice(0, 300), scope.projectId, acct.provider, String(ev.id).slice(0, 80)]);
    return { status: 500, body: { error: 'apply_failed' } };
  }
}
async function txFor(scope, { rhTx, providerRef, checkoutRef }) {
  const byId = rhTx && /^\d{1,15}$/.test(String(rhTx)) ? await one('SELECT * FROM crm_pay_transactions WHERE id=? AND workspace_id=? AND project_id=?', [rhTx, scope.workspaceId, scope.projectId]) : null;
  if (byId) return byId;
  if (checkoutRef) { const r = await one('SELECT * FROM crm_pay_transactions WHERE workspace_id=? AND project_id=? AND checkout_ref=?', [scope.workspaceId, scope.projectId, checkoutRef]); if (r) return r; }
  if (providerRef) return one('SELECT * FROM crm_pay_transactions WHERE workspace_id=? AND project_id=? AND provider_ref=?', [scope.workspaceId, scope.projectId, providerRef]);
  return null;
}
async function applyEvent(scope, provider, ev) {
  switch (ev.type) {
    case 'payment.succeeded': {
      const t = await txFor(scope, { rhTx: ev.metadata?.rh_tx, providerRef: ev.ref });
      if (!t) return (await (await import('./pay-subscriptions.js')).onPaymentEvent(scope, ev)) || { ignored: true };
      return settleTransaction(scope, t.id, { providerRef: ev.ref, amountCents: ev.amount_cents });
    }
    case 'checkout.completed': {
      const t = await txFor(scope, { rhTx: ev.metadata?.rh_tx, checkoutRef: ev.ref });
      if (ev.subscriptionRef) return (await import('./pay-subscriptions.js')).onCheckoutCompleted(scope, provider, ev, t);
      if (!t) return { ignored: true };
      if (ev.paymentRef) await q('UPDATE crm_pay_transactions SET provider_ref=? WHERE id=? AND workspace_id=? AND provider_ref IS NULL', [ev.paymentRef, t.id, scope.workspaceId]);
      if (!ev.paid) return { ignored: true };
      return settleTransaction(scope, t.id, { providerRef: ev.paymentRef, amountCents: ev.amount_cents });
    }
    case 'checkout.expired': {
      const t = await txFor(scope, { rhTx: ev.metadata?.rh_tx, checkoutRef: ev.ref });
      if (t) await q("UPDATE crm_pay_transactions SET status='canceled' WHERE id=? AND workspace_id=? AND status='pending'", [t.id, scope.workspaceId]);
      return { ok: true };
    }
    case 'payment.failed': {
      const t = await txFor(scope, { rhTx: ev.metadata?.rh_tx, providerRef: ev.ref });
      if (t) await q("UPDATE crm_pay_transactions SET status='failed', failure=? WHERE id=? AND workspace_id=? AND status='pending'", [ev.failure, t.id, scope.workspaceId]);
      return { ok: true };
    }
    case 'charge.refunded': return reconcileExternalRefund(scope, ev);
    case 'method.attached': { await tx((db) => noteMethod(db, scope, provider, ev.customerRef, ev.method)); return { ok: true }; }
    case 'subscription.updated': case 'subscription.canceled': case 'subscription.invoice_paid': case 'subscription.invoice_failed':
      return (await import('./pay-subscriptions.js')).onSubscriptionEvent(scope, provider, ev);
    default: return { ignored: true };
  }
}

// ---------------------------------------------------------------------------------------------- lists
export async function listTransactions(scope, { status = '', source = '', contact_id = null, from = '', to = '', limit = 100, offset = 0 } = {}) {
  const args = [scope.workspaceId, scope.projectId]; let w = '';
  if (status) { w += ' AND t.status=?'; args.push(String(status)); }
  if (source) { w += ' AND t.source=?'; args.push(String(source)); }
  if (contact_id) { w += ' AND t.contact_id=?'; args.push(idOf(contact_id, 'Contact')); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(from))) { w += ' AND t.created_at>=?'; args.push(`${from} 00:00:00`); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(to))) { w += ' AND t.created_at<=?'; args.push(`${to} 23:59:59.999`); }
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 500); const off = Math.max(Number(offset) || 0, 0);
  return q(`SELECT t.*, c.name AS contact_name, d.number AS document_number, o.number AS order_number FROM crm_pay_transactions t
    LEFT JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id LEFT JOIN crm_documents d ON d.id=t.document_id AND d.workspace_id=t.workspace_id
    LEFT JOIN crm_orders o ON o.id=t.order_id AND o.workspace_id=t.workspace_id
    WHERE t.workspace_id=? AND t.project_id=?${w} ORDER BY t.id DESC LIMIT ${lim} OFFSET ${off}`, args);
}
// Online transactions and recorded (manual) payments in one newest-first list, so the page shows all the money that came in.
export async function unifiedTransactions(scope, filters = {}) {
  const online = (await listTransactions(scope, filters)).map((t) => ({ kind: 'online', id: Number(t.id), at: t.succeeded_at || t.created_at, contact_id: t.contact_id, contact_name: t.contact_name, document_id: t.document_id, document_number: t.document_number, order_number: t.order_number, method: t.provider, source: t.source, amount_cents: Number(t.amount_cents), refunded_cents: Number(t.refunded_cents), status: t.status, note: t.failure }));
  const manual = filters.status || filters.source ? [] : (await q(`SELECT p.id, p.amount_cents, p.method, p.reference, p.received_on, p.created_at, p.reversal_of, p.reversed_at, d.id AS document_id, d.number, d.contact_id, c.name AS contact_name FROM crm_manual_payments p
    JOIN crm_documents d ON d.id=p.document_id AND d.workspace_id=p.workspace_id LEFT JOIN crm_contacts c ON c.id=d.contact_id AND c.workspace_id=d.workspace_id
    WHERE p.workspace_id=? AND p.project_id=? ORDER BY p.id DESC LIMIT 300`, [scope.workspaceId, scope.projectId]))
    .filter((p) => !filters.contact_id || String(p.contact_id) === String(filters.contact_id))
    .map((p) => ({ kind: 'recorded', id: Number(p.id), at: p.created_at, contact_id: p.contact_id, contact_name: p.contact_name, document_id: p.document_id, document_number: p.number, method: p.method, source: 'recorded', amount_cents: Number(p.amount_cents), refunded_cents: 0, status: p.reversal_of ? 'reversal' : p.reversed_at ? 'reversed' : 'recorded', note: p.reference }));
  return [...online, ...manual].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 500);
}
export async function readTransaction(scope, id) {
  const t = await one('SELECT * FROM crm_pay_transactions WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Transaction'), scope.workspaceId, scope.projectId]);
  if (!t) fail(404, 'Transaction not found');
  const refunds = await q('SELECT * FROM crm_pay_refunds WHERE workspace_id=? AND project_id=? AND transaction_id=? ORDER BY id', [scope.workspaceId, scope.projectId, t.id]);
  return { ...t, refunds };
}
export { day };
