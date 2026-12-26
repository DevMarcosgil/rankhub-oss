// Referrals (Referral pilot Phase B, Dec 26, 2026): the two-sided free-month
// loop for the hosted $37 tier, behind the REFERRALS flag (config.referrals,
// default OFF and never in deploy.py FEATURES_ON).
//
// Terms, exactly as implemented:
//   - Every hosted workspace has one stable referral code and link
//     (<appUrl>/signup?ref=CODE). The code is attribution only — presenting it
//     changes nothing about the referred signup's price or terms.
//   - A NEW workspace that signs up with a code AND pays its first invoice
//     converts the referral: BOTH sides earn one free month, $37 = 3700 cents.
//   - The credit mechanism is a Stripe customer balance transaction of -3700
//     on each side's Stripe customer. Stripe applies a customer's balance to
//     their next invoice automatically, so the referrer's credit lands on
//     their next invoice; the referred workspace's credit lands on its SECOND
//     invoice, because its first invoice is already paid at provisioning time
//     (provisioning itself only fires on that paid first invoice —
//     src/signup-billing.js). Coupons/promotion codes were rejected: they
//     discount a future checkout, not an existing subscription's next invoice.
//   - A bare signup earns nothing. Conversion runs inside provisioning, after
//     the workspace exists and its first invoice is verified paid.
//   - Self-referral is blocked: a conversion whose referrer workspace IS the
//     referred workspace is recorded blocked_self and credits nothing. (The
//     same-email case never reaches conversion at all: createSignupCheckout
//     refuses an email that already has an account.)
//   - Exactly once per referred workspace (UNIQUE key) and per side: the
//     conversion row is claimed 'pending' before any Stripe call, and each
//     Stripe POST carries an idempotency key derived from the conversion id,
//     so a webhook redelivery or a retry can never double-credit.
// Known pilot limits (accepted, recorded in the gate pack): two accounts with
// different emails controlled by the same person are not detectable here, and
// no payment-method fingerprint comparison is made; a conversion whose Stripe
// call fails stays 'failed' with the error on the row for an operator retry —
// credits are never silently dropped or silently duplicated.
import { randomBytes } from 'node:crypto';
import { config } from './config.js';
import { one, q } from './db.js';
import { PLANS } from './plans.js';
import { stripeApiRequest } from './stripe-billing.js';

export const REFERRAL_CREDIT_CENTS = PLANS.hosted.priceUsd * 100; // one free month of the hosted tier: 3700
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const checked = (value, regex) => typeof value === 'string' && regex.test(value);

export function sanitiseRefCode(value) {
  const code = String(value || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 32);
  return code || null;
}

function mintCode() {
  const bytes = randomBytes(10);
  let out = '';
  for (let i = 0; i < 10; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

// The workspace's stable code, minted on first read. Safe to call with the flag
// off (the panels simply never call it then); the row is attribution data only.
export async function referralCodeFor(workspaceId) {
  const ws = Number(workspaceId);
  if (!Number.isSafeInteger(ws) || ws <= 0) return null;
  const existing = await one('SELECT code FROM referral_codes WHERE workspace_id = ?', [ws]);
  if (existing?.code) return existing.code;
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = mintCode();
    try {
      await q('INSERT INTO referral_codes (workspace_id, code) VALUES (?, ?)', [ws, code]);
      return code;
    } catch (e) {
      // Another read minted first (workspace PK) or a code collision (UNIQUE):
      // re-read; only a genuine collision needs a fresh mint.
      const now = await one('SELECT code FROM referral_codes WHERE workspace_id = ?', [ws]);
      if (now?.code) return now.code;
      if (attempt === 4) throw e;
    }
  }
  return null;
}

export async function workspaceForReferralCode(code) {
  const clean = sanitiseRefCode(code);
  if (!clean) return null;
  const row = await one('SELECT workspace_id FROM referral_codes WHERE code = ?', [clean]);
  return row ? Number(row.workspace_id) : null;
}

export function referralLink(code, appUrl = config.appUrl) {
  return code ? `${String(appUrl).replace(/\/$/, '')}/signup?ref=${encodeURIComponent(code)}` : null;
}

// Panel data for one workspace: its code/link, how many referrals converted,
// the credits it earned as referrer, and the credit it received as a referred
// workspace (if any). All reads; the only write is the lazy code mint.
export async function referralSummary(workspaceId) {
  const ws = Number(workspaceId);
  const code = await referralCodeFor(ws);
  const asReferrer = await q(
    "SELECT id, referred_workspace_id, status, credit_cents, created_at, converted_at FROM referral_conversions WHERE referrer_workspace_id = ? ORDER BY id DESC LIMIT 25", [ws]);
  const asReferred = await one(
    'SELECT id, referrer_workspace_id, status, credit_cents, converted_at FROM referral_conversions WHERE referred_workspace_id = ?', [ws]);
  const converted = asReferrer.filter((r) => r.status === 'converted');
  return {
    code,
    link: referralLink(code),
    credit_cents_each: REFERRAL_CREDIT_CENTS,
    referrals: asReferrer,
    converted_count: converted.length,
    earned_cents: converted.reduce((sum, r) => sum + Number(r.credit_cents || 0), 0),
    received: asReferred
      ? { status: asReferred.status, credit_cents: Number(asReferred.credit_cents || 0), converted_at: asReferred.converted_at }
      : null,
  };
}

async function stripeCustomerFor(workspaceId) {
  const row = await one(
    "SELECT customer_id FROM billing_accounts WHERE provider = 'stripe' AND workspace_id = ?", [Number(workspaceId)]);
  return checked(row?.customer_id, /^cus_[A-Za-z0-9]+$/) ? row.customer_id : null;
}

// The conversion itself. Called from provisioning (src/signup-billing.js) once
// the referred workspace exists and its first invoice is verified paid. Never
// throws into the caller: every outcome is recorded on the conversion row.
// `settings` is the signup lane's Stripe settings (the same key/mode that
// provisioned the workspace); the Stripe calls reuse stripeApiRequest, so a
// test-mode signup produces test-mode credits and live produces live — never
// mixed.
export async function convertReferralForWorkspace({ referredWorkspaceId, signupIntent, settings }) {
  if (!config.referrals) return { status: 'dark' };
  const code = sanitiseRefCode(signupIntent?.ref_code);
  if (!code) return { status: 'no_code' };
  const referrerWorkspaceId = await workspaceForReferralCode(code);
  if (!referrerWorkspaceId) return { status: 'unknown_code' };
  const referred = Number(referredWorkspaceId);
  // Claim the row first: UNIQUE(referred_workspace_id) makes a redelivery find
  // the existing row and stop, whatever state it is in.
  let claim;
  try {
    claim = await q(
      `INSERT INTO referral_conversions (referrer_workspace_id, referred_workspace_id, signup_intent_id, code, status, credit_cents)
       VALUES (?, ?, ?, ?, 'pending', ?)`,
      [referrerWorkspaceId, referred, signupIntent?.id || null, code, REFERRAL_CREDIT_CENTS]);
  } catch {
    const existing = await one('SELECT id, status FROM referral_conversions WHERE referred_workspace_id = ?', [referred]);
    return { status: existing?.status || 'exists', conversion_id: existing?.id || null };
  }
  const conversionId = Number(claim.insertId);
  const finish = async (status, patch = {}) => {
    await q('UPDATE referral_conversions SET status = ?, error = ?, referrer_balance_txn_id = ?, referred_balance_txn_id = ?, converted_at = ? WHERE id = ?',
      [status, patch.error || null, patch.referrerTxn || null, patch.referredTxn || null,
       status === 'converted' ? new Date() : null, conversionId]);
    return { status, conversion_id: conversionId };
  };
  try {
    if (referrerWorkspaceId === referred) return await finish('blocked_self');
    const referrerCustomer = await stripeCustomerFor(referrerWorkspaceId);
    const referredCustomer = await stripeCustomerFor(referred);
    if (!referrerCustomer || !referredCustomer) {
      return await finish('failed', { error: !referrerCustomer ? 'Referrer workspace has no Stripe customer on file.' : 'Referred workspace has no Stripe customer on file.' });
    }
    const body = (label) => ({
      amount: -REFERRAL_CREDIT_CENTS, currency: 'usd',
      description: label === 'referrer'
        ? 'RankHub referral credit: one free month — a workspace you referred paid its first invoice.'
        : 'RankHub referral credit: one free month for joining through a referral link.',
      metadata: { purpose: 'referral_credit', conversion_id: String(conversionId), side: label },
    });
    const referrerTxn = await stripeApiRequest(settings, `/customers/${encodeURIComponent(referrerCustomer)}/balance_transactions`,
      body('referrer'), `rh:referral:${conversionId}:referrer`);
    const referredTxn = await stripeApiRequest(settings, `/customers/${encodeURIComponent(referredCustomer)}/balance_transactions`,
      body('referred'), `rh:referral:${conversionId}:referred`);
    if (!checked(referrerTxn?.id, /^cbtxn_[A-Za-z0-9]+$/) || !checked(referredTxn?.id, /^cbtxn_[A-Za-z0-9]+$/)) {
      return await finish('failed', { error: 'Stripe did not confirm both balance transactions.', referrerTxn: referrerTxn?.id || null, referredTxn: referredTxn?.id || null });
    }
    return await finish('converted', { referrerTxn: referrerTxn.id, referredTxn: referredTxn.id });
  } catch (e) {
    // stripeApiRequest throws BillingError(502) without provider detail by
    // design; the row keeps the status so an operator can retry the pair (the
    // idempotency keys make a retry safe — a side that already landed returns
    // its original transaction).
    return await finish('failed', { error: String(e?.message || 'Stripe credit failed.').slice(0, 500) });
  }
}
