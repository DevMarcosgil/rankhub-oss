// Harness Stage 8 — Market Transactability (flag HARNESS_MARKET_TXN,
// migration 913): the money rail the W7 Stage 3 market deliberately shipped
// without. Stage 3 records a paid sale as payment_status
// 'pending_collection' because money movement was not wired; this module
// wires it — Stripe Connect destination charges on the PLATFORM account:
//
//   seller onboards a Connect (Express) account → the buyer pays through a
//   hosted Checkout session → Stripe moves the gross to the seller's
//   connected account and the platform's 5% (the split Stage 3 already
//   records on every sale) as the application fee → webhooks move the sale
//   off pending_collection.
//
// Env-driven, fail-closed: the rail reads MARKET_STRIPE_SECRET_KEY /
// MARKET_STRIPE_WEBHOOK_SECRET (deliberately NOT the billing module's
// BILLING_STRIPE_* keys — the market rail never touches subscription
// money). With no usable key configured, every money surface refuses with
// market_stripe_not_configured. Nothing here fakes a collection: a sale is
// 'collected' only when a signature-verified Stripe webhook says the
// checkout completed paid. The HTTP layer reuses the CRM processor's form
// encoder and webhook signature verifier (src/crm/processor/) — there is
// no second Stripe stack.
//
// Ship dark: routes mount only while HARNESS_MARKET_TXN is on, the flag
// stays out of production secrets until the owner's live keys land, and
// this module is never imported by Stage 3 code paths.

import { config } from '../config.js';
import { q } from '../db.js';
import { API_BASE, API_VERSION, formBody } from '../crm/processor/stripe.js';
import { verifySignature, ProcessorError } from '../crm/processor/signature.js';

export function marketTxnEnabled() {
  return Boolean(config.harness?.marketTxn);
}

// The market rail's settings, read from env at call time (tests and the
// flag-flip lane both depend on late binding). A malformed key reads as
// not configured — the rail refuses rather than guessing.
export function marketStripeSettings(env = process.env) {
  const secretKey = String(env?.MARKET_STRIPE_SECRET_KEY || '');
  if (!/^(sk|rk)_(test|live)_[A-Za-z0-9]{8,}$/.test(secretKey)) return null;
  const wh = String(env?.MARKET_STRIPE_WEBHOOK_SECRET || '');
  return { secretKey, webhookSecret: /^whsec_[A-Za-z0-9]{12,}$/.test(wh) ? wh : '' };
}

function fail(code, message, statusCode = 400) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}
const notConfigured = () => fail('market_stripe_not_configured',
  'market payments are not configured on this server (MARKET_STRIPE_SECRET_KEY is not set) — no charge was attempted', 503);

// ---------------------------------------------------------------------------
// The Connect client: the processor module's request discipline (form
// encoding, Stripe-Version pin, Idempotency-Key on every write, injected
// fetch so suites assert exact requests with no network) aimed at the
// Connect endpoints the market needs.
// ---------------------------------------------------------------------------
export function createStripeConnectClient({ secretKey, fetchImpl = globalThis.fetch } = {}) {
  if (!/^(sk|rk)_(test|live)_[A-Za-z0-9]{8,}$/.test(String(secretKey || ''))) {
    throw new ProcessorError('bad_key', 'The Stripe secret key is not in the expected format');
  }
  async function call(method, path, params, { idempotencyKey } = {}) {
    const headers = { Authorization: `Bearer ${secretKey}`, 'Stripe-Version': API_VERSION };
    let url = `${API_BASE}${path}`;
    let body;
    if (method === 'GET') { const qs = formBody(params); if (qs) url += `?${qs}`; }
    else { headers['Content-Type'] = 'application/x-www-form-urlencoded'; body = formBody(params); if (idempotencyKey) headers['Idempotency-Key'] = String(idempotencyKey).slice(0, 255); }
    let res;
    try { res = await fetchImpl(url, { method, headers, body, signal: AbortSignal.timeout(20000) }); }
    catch (e) { throw new ProcessorError('network', `Could not reach Stripe: ${e.message}`, { statusCode: 502, retryable: true }); }
    let json = null; try { json = await res.json(); } catch { json = null; }
    if (!res.ok) {
      const err = json?.error || {};
      throw new ProcessorError(err.code || err.type || 'stripe_error', String(err.message || `Stripe answered ${res.status}`).slice(0, 300), { statusCode: res.status >= 500 ? 502 : 402 });
    }
    return json;
  }
  const metaOf = (m = {}) => Object.fromEntries(Object.entries(m).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [String(k).slice(0, 40), String(v).slice(0, 400)]));
  return {
    name: 'stripe-connect',
    async createAccount({ email, metadata, idempotencyKey } = {}) {
      return call('POST', '/accounts', {
        type: 'express',
        email: email || undefined,
        capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
        metadata: metaOf(metadata),
      }, { idempotencyKey });
    },
    async createAccountLink({ account, refreshUrl, returnUrl } = {}) {
      return call('POST', '/account_links', { account, refresh_url: refreshUrl, return_url: returnUrl, type: 'account_onboarding' });
    },
    async retrieveAccount(id) {
      return call('GET', `/accounts/${encodeURIComponent(id)}`, {});
    },
    // A destination charge: the buyer pays the platform account, the gross
    // (minus the application fee) transfers to the seller's connected
    // account. The fee is the sale record's own platform_fee_cents — this
    // layer never recomputes the split.
    async createCheckoutSession({ title, grossCents, feeCents, destinationAccountId, saleId, successUrl, cancelUrl, idempotencyKey } = {}) {
      const meta = metaOf({ sale_id: saleId, kind: 'rankhub_market_sale' });
      return call('POST', '/checkout/sessions', {
        mode: 'payment',
        success_url: successUrl, cancel_url: cancelUrl,
        metadata: meta,
        line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: grossCents, product_data: { name: String(title || 'Agent market purchase').slice(0, 120) } } }],
        payment_intent_data: {
          application_fee_amount: feeCents,
          transfer_data: { destination: destinationAccountId },
          metadata: meta,
        },
      }, { idempotencyKey });
    },
  };
}

// Connect account status, from Stripe's own flags — never assumed.
function statusFromStripe(acct, prior) {
  if (!acct) return prior || 'not_started';
  if (acct.charges_enabled) return 'active';
  if (acct.details_submitted) return 'pending_review';
  return 'onboarding';
}

const connectOut = (rec) => (rec ? {
  workspace_id: Number(rec.workspace_id),
  stripe_account_id: rec.stripe_account_id || null,
  status: rec.status || 'not_started',
  charges_enabled: Boolean(rec.charges_enabled),
  payouts_enabled: Boolean(rec.payouts_enabled),
  details_submitted: Boolean(rec.details_submitted),
} : { workspace_id: null, stripe_account_id: null, status: 'not_started', charges_enabled: false, payouts_enabled: false, details_submitted: false });

// ---------------------------------------------------------------------------
// The store (migration 913). Connect accounts are one per workspace; sale
// collection state rides the Stage 3 sale row through an injected sales
// adapter (SQL in production, a map in suites) so the transition rules are
// testable without a database and the Stage 3 store stays untouched.
// ---------------------------------------------------------------------------
export function createMarketTxnStore({ pool = null, inMemory = false, sales = null, stripe = null, env = process.env, workLog = null } = {}) {
  if (!pool && !inMemory) {
    const err = new Error('market_txn_store_requires_mysql_pool_or_explicit_in_memory_flag');
    err.code = 'MARKET_TXN_STORE_POOL_REQUIRED';
    throw err;
  }
  const events = [];
  const emit = async (entry) => { events.push(entry); if (workLog) { try { await workLog(entry); } catch { /* never blocks */ } } };

  const settings = () => marketStripeSettings(env);
  const client = () => {
    if (stripe) return stripe;
    const s = settings();
    if (!s) throw notConfigured();
    return createStripeConnectClient({ secretKey: s.secretKey });
  };

  // ---- connect accounts backend ----
  let connectBackend;
  if (inMemory && !pool) {
    const byWs = new Map();
    connectBackend = {
      async get(ws) { const r = byWs.get(Number(ws)); return r ? { ...r } : null; },
      async save(rec) { byWs.set(Number(rec.workspace_id), { ...rec }); return { ...rec }; },
      async byAccountId(acctId) { for (const r of byWs.values()) if (r.stripe_account_id === acctId) return { ...r }; return null; },
    };
  } else {
    connectBackend = {
      async get(ws) {
        const rows = await q('SELECT * FROM va_market_connect_accounts WHERE workspace_id = ? LIMIT 1', [Number(ws)]);
        return rows[0] || null;
      },
      async save(rec) {
        await q(
          `INSERT INTO va_market_connect_accounts (workspace_id, user_id, stripe_account_id, status, charges_enabled, payouts_enabled, details_submitted)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), stripe_account_id = VALUES(stripe_account_id),
             status = VALUES(status), charges_enabled = VALUES(charges_enabled),
             payouts_enabled = VALUES(payouts_enabled), details_submitted = VALUES(details_submitted)`,
          [Number(rec.workspace_id), rec.user_id ?? null, rec.stripe_account_id, rec.status,
            rec.charges_enabled ? 1 : 0, rec.payouts_enabled ? 1 : 0, rec.details_submitted ? 1 : 0]);
        return this.get(rec.workspace_id);
      },
      async byAccountId(acctId) {
        const rows = await q('SELECT * FROM va_market_connect_accounts WHERE stripe_account_id = ? LIMIT 1', [acctId]);
        return rows[0] || null;
      },
    };
  }

  // ---- sales adapter ----
  let salesAdapter = sales;
  if (!salesAdapter && pool) {
    const saleRow = (r) => (r ? {
      id: Number(r.id), listing_id: Number(r.listing_id),
      seller_workspace_id: Number(r.seller_workspace_id), buyer_workspace_id: Number(r.buyer_workspace_id),
      buyer_user_id: r.buyer_user_id == null ? null : Number(r.buyer_user_id), buyer_project_id: Number(r.buyer_project_id),
      gross_cents: Number(r.gross_cents), platform_fee_cents: Number(r.platform_fee_cents), seller_net_cents: Number(r.seller_net_cents),
      payment_status: r.payment_status, collection_status: r.collection_status || null,
      stripe_checkout_session_id: r.stripe_checkout_session_id || null,
      stripe_payment_intent_id: r.stripe_payment_intent_id || null,
      collected_at: r.collected_at || null,
    } : null);
    salesAdapter = {
      async getSale(id) { const rows = await q('SELECT * FROM va_market_sales WHERE id = ? LIMIT 1', [Number(id)]); return saleRow(rows[0]); },
      async updateSale(id, patch) {
        const cols = {
          payment_status: patch.payment_status, collection_status: patch.collection_status,
          stripe_checkout_session_id: patch.stripe_checkout_session_id,
          stripe_payment_intent_id: patch.stripe_payment_intent_id,
          stripe_charge_id: patch.stripe_charge_id, collected_at: patch.collected_at,
        };
        const sets = []; const vals = [];
        for (const [c, v] of Object.entries(cols)) if (v !== undefined) { sets.push(`${c} = ?`); vals.push(v); }
        if (sets.length) await q(`UPDATE va_market_sales SET ${sets.join(', ')} WHERE id = ?`, [...vals, Number(id)]);
        return this.getSale(id);
      },
    };
  }
  if (!salesAdapter) {
    const map = new Map();
    salesAdapter = {
      async getSale(id) { const r = map.get(Number(id)); return r ? { ...r } : null; },
      async updateSale(id, patch) { const r = map.get(Number(id)); if (!r) return null; Object.assign(r, patch); return { ...r }; },
    };
  }

  async function saveConnectFromStripe(scope, acct) {
    const prior = await connectBackend.get(scope.workspaceId);
    const rec = {
      workspace_id: Number(scope.workspaceId),
      user_id: scope.userId ?? prior?.user_id ?? null,
      stripe_account_id: acct.id,
      status: statusFromStripe(acct, prior?.status),
      charges_enabled: Boolean(acct.charges_enabled),
      payouts_enabled: Boolean(acct.payouts_enabled),
      details_submitted: Boolean(acct.details_submitted),
    };
    await connectBackend.save(rec);
    return connectOut(rec);
  }

  return {
    isInMemory: Boolean(inMemory && !pool),
    workLogEvents: events,
    salesAdapter,

    stripeConfigured() { return Boolean(stripe || settings()); },

    async getConnect(scope) {
      const rec = await connectBackend.get(scope.workspaceId);
      return connectOut(rec ? { ...rec, workspace_id: Number(scope.workspaceId) } : null);
    },

    // Onboarding: create the connected account once (idempotent per
    // workspace), then hand back a fresh hosted onboarding link. The link
    // is the only credential-shaped thing here and it is Stripe's own
    // short-lived URL, returned to the seller's owner session only.
    async beginOnboarding(scope, { email = null, returnUrl, refreshUrl } = {}) {
      const c = client(); // throws market_stripe_not_configured before any row exists
      let rec = await connectBackend.get(scope.workspaceId);
      if (!rec?.stripe_account_id) {
        const acct = await c.createAccount({
          email: email || undefined,
          metadata: { workspace_id: scope.workspaceId },
          idempotencyKey: `market-connect-${scope.workspaceId}`,
        });
        rec = await saveConnectFromStripe(scope, acct);
      }
      const link = await c.createAccountLink({ account: rec.stripe_account_id, refreshUrl, returnUrl });
      const current = await connectBackend.get(scope.workspaceId);
      return { account_id: rec.stripe_account_id, url: link.url, status: current?.status || 'onboarding' };
    },

    async refreshConnect(scope) {
      const rec = await connectBackend.get(scope.workspaceId);
      if (!rec?.stripe_account_id) return connectOut(null);
      const acct = await client().retrieveAccount(rec.stripe_account_id);
      return saveConnectFromStripe(scope, acct);
    },

    // The buyer opens payment for THEIR OWN pending sale. The seller must
    // be payout-ready; the amounts come from the sale record's recorded
    // split — never recomputed, never taken from the request.
    async startCheckout({ buyerScope, saleId, successUrl, cancelUrl, title = null } = {}) {
      const sale = await salesAdapter.getSale(saleId);
      if (!sale || sale.buyer_workspace_id !== Number(buyerScope.workspaceId)) {
        throw fail('sale_not_found', 'sale not found in this workspace', 404);
      }
      if (sale.payment_status !== 'pending_collection') {
        throw fail('sale_not_collectible', `a sale in payment_status '${sale.payment_status}' cannot be checked out`);
      }
      const c = client(); // configuration gate: no keys, no checkout — before any Stripe-shaped step
      const seller = await connectBackend.get(sale.seller_workspace_id);
      if (!seller?.stripe_account_id || seller.status !== 'active' || !seller.charges_enabled) {
        throw fail('seller_payouts_not_ready', 'the seller has not finished payout onboarding — the sale stays pending_collection until they do', 409);
      }
      const session = await c.createCheckoutSession({
        title: title || `Market sale #${sale.id}`,
        grossCents: sale.gross_cents, feeCents: sale.platform_fee_cents,
        destinationAccountId: seller.stripe_account_id, saleId: sale.id,
        successUrl, cancelUrl, idempotencyKey: `market-sale-${sale.id}-checkout`,
      });
      const updated = await salesAdapter.updateSale(sale.id, {
        collection_status: 'checkout_open', stripe_checkout_session_id: session.id,
      });
      await emit({
        workspace_id: sale.buyer_workspace_id, project_id: sale.buyer_project_id, actor_label: 'Agent Market',
        category: 'market_checkout_opened',
        summary_text: `Market checkout opened for sale #${sale.id}: ${sale.gross_cents} cents (platform fee ${sale.platform_fee_cents})`.slice(0, 255),
        verified: ['amounts read from the recorded sale split', 'seller Connect account active'],
        not_checked: ['payment has not completed — the sale is collected only on the Stripe webhook'],
        refs: { sale_id: sale.id, listing_id: sale.listing_id },
      });
      return { url: session.url, session_id: session.id, sale: updated };
    },

    // One event in, one recorded transition out. Unknown events are
    // acknowledged and ignored; a transition that does not apply (a replay,
    // a stale session) reports why instead of writing.
    async applyStripeEvent(evt) {
      const obj = evt?.data?.object || {};
      switch (evt?.type) {
        case 'checkout.session.completed': {
          const saleId = Number(obj.metadata?.sale_id || 0);
          const sale = saleId ? await salesAdapter.getSale(saleId) : null;
          if (!sale) return { applied: false, reason: 'sale_not_found' };
          if (sale.payment_status === 'collected') return { applied: false, reason: 'already_collected' };
          if (sale.payment_status !== 'pending_collection') return { applied: false, reason: `sale_in_status_${sale.payment_status}` };
          if (obj.payment_status && obj.payment_status !== 'paid' && obj.payment_status !== 'no_payment_required') {
            return { applied: false, reason: 'session_not_paid' };
          }
          const updated = await salesAdapter.updateSale(sale.id, {
            payment_status: 'collected', collection_status: 'collected',
            stripe_payment_intent_id: typeof obj.payment_intent === 'string' ? obj.payment_intent : sale.stripe_payment_intent_id,
            collected_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
          });
          await emit({
            workspace_id: sale.seller_workspace_id, project_id: 0, actor_label: 'Agent Market',
            category: 'market_sale_collected',
            summary_text: `Market sale #${sale.id} collected: ${sale.gross_cents} cents (platform fee ${sale.platform_fee_cents}, seller net ${sale.seller_net_cents})`.slice(0, 255),
            verified: ['Stripe webhook signature verified', 'checkout session reported paid'],
            not_checked: ['payout timing is Stripe\u2019s schedule, not recorded here'],
            refs: { sale_id: sale.id, listing_id: sale.listing_id },
          });
          return { applied: true, sale: updated };
        }
        case 'checkout.session.expired': {
          const saleId = Number(obj.metadata?.sale_id || 0);
          const sale = saleId ? await salesAdapter.getSale(saleId) : null;
          if (!sale) return { applied: false, reason: 'sale_not_found' };
          if (sale.payment_status === 'collected') return { applied: false, reason: 'already_collected' };
          const updated = await salesAdapter.updateSale(sale.id, { collection_status: 'expired' });
          return { applied: true, sale: updated };
        }
        case 'payment_intent.payment_failed': {
          const saleId = Number(obj.metadata?.sale_id || 0);
          const sale = saleId ? await salesAdapter.getSale(saleId) : null;
          if (!sale) return { applied: false, reason: 'sale_not_found' };
          if (sale.payment_status === 'collected') return { applied: false, reason: 'already_collected' };
          const updated = await salesAdapter.updateSale(sale.id, { collection_status: 'payment_failed' });
          return { applied: true, sale: updated };
        }
        case 'account.updated': {
          const rec = obj.id ? await connectBackend.byAccountId(obj.id) : null;
          if (!rec) return { applied: false, reason: 'account_not_tracked' };
          const saved = await saveConnectFromStripe({ workspaceId: rec.workspace_id, userId: rec.user_id }, obj);
          return { applied: true, connect: saved };
        }
        default:
          return { applied: false, reason: 'ignored' };
      }
    },

    // The webhook entry: settings first (no secret, no service), signature
    // second (the processor verifier, replay window included), then the
    // transition. A verification failure throws and writes nothing.
    async handleWebhook(rawBody, signatureHeader) {
      const s = settings();
      if (!s || !s.webhookSecret) throw notConfigured();
      verifySignature(rawBody, signatureHeader, s.webhookSecret);
      let evt;
      try { evt = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody)); }
      catch { throw new ProcessorError('bad_body', 'The event body is not JSON'); }
      if (!evt?.id || !evt?.type) throw new ProcessorError('bad_body', 'The event has no id or type');
      return this.applyStripeEvent(evt);
    },
  };
}
