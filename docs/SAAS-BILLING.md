# SaaS billing and metered usage

This implementation is local application code. No payment products, checkout,
portal, webhook workflows, keys, provider balance, or VPS service is created by it.
The operator must configure and exercise those integrations in staging first.

## Optional platform Stripe payments

Migration 741 adds checkout intents. The code creates no products or keys and
runs no provider setup. The owner uses the web page at `/billing`. Every payment
action requires a session and CSRF protection. Existing GHL workspaces retain
their provider. Only an independent Free workspace without a current paid or
past-due subscription can start checkout. There is no automatic GHL migration.
Use a single subscription provider for each workspace.

### Staging configuration

1. Use a separate non-production database, dedicated platform Stripe test key,
   endpoint signing secret, portal configuration and test products. Keep CRM
   payment credentials separate. Set `APP_URL` to an HTTPS origin without a
   trailing slash. HTTP loopback works in test mode.
2. Set `BILLING_STRIPE_SECRET_KEY` and `BILLING_STRIPE_WEBHOOK_SECRET`. Use
   monthly USD prices for one workspace with `BILLING_STRIPE_PRO_PRICE` ($49)
   and `BILLING_STRIPE_AGENCY_PRICE` ($149). These match `src/plans.js`.
   Allow only those prices in the portal. Disable quantity changes, trials
   and free discounts. Prefer plan changes that require payment immediately.
3. Register the platform webhook `POST /api/stripe/webhook` using Stripe API
   version `2024-06-20`. Subscribe to these events.
   - `customer.subscription.created`, `updated`, `paused`, `resumed`, `deleted`
   - `invoice.paid`, `payment_succeeded`, `payment_failed`, `payment_action_required`
   - `checkout.session.completed`, `checkout.session.async_payment_succeeded`
4. Set `BILLING_STRIPE_ENABLED=1` with `BILLING_STRIPE_LIVE=0` in staging.
   Test mode refuses a production process. Live mode requires an explicit
   live switch, matching live credentials, prices and endpoint. Keep test
   and live databases separate. Webhooks and hosted links require the billing
   switch to remain enabled. Disable new sales at Stripe before retiring a provider.

### Confirmation and recovery

Stripe checkout reuses one open attempt per workspace. The owner can return
to it, or close an unpaid attempt to choose a different plan. Only a signed
event can change access. An event must map to the Stripe customer, intent and
subscription created for that workspace. RankHub retrieves the latest state
under a workspace lock, checks the price, interval, quantity and paid invoice,
then updates billing and apps together. The redirect itself grants nothing.
A failed payment switches access to Free until the provider confirms recovery.
A scheduled cancellation takes effect when Stripe actually cancels the subscription.

Check provider delivery failures and reconcile unknown prices or attempts stuck
in `opening` for over 23 hours before allowing another payment. Check the
original provider session before retrying an ambiguous result. Refunds,
chargebacks, taxes and account closure require operator handling. Never swap
live and test credentials on the same set of customer bindings.

A receptionist trial can start once per project. An unexpired trial carries
into a qualifying paid plan. Expired trials require an explicit choice in Field.
Optional `BILLING_EMAIL_ENABLED=1` plus SMTP and the job worker sends trial
reminders, payment failures, recovery and cancellation notices to a verified
owner. The worker checks the latest state and reserves each send first.
Review unconfirmed sends manually to avoid duplicates. SMS and marketing
require their own consent and are outside this workflow.

### Agency usage

For each completed UTC month, an agency owner can record an agreed included
quantity against an enabled fixed rate in cents. SMS counts sent or delivered
outbound segments, voice rounds each completed call up to minutes, and AI
counts successful CRM usage events. Phone cost estimates use configured USD
project rates at calculation time. Validate those rates against historical
provider bills. Only the excess is billable. Already requested or settled
lines cannot be recomputed.

Optionally map approved agency workspace IDs to verified Stripe Connect
destination accounts via `BILLING_STRIPE_CONNECT_ACCOUNTS` (a JSON object).
The agency requests a recorded line and the client owner pays it from
`/billing` in a separate card checkout. Destination charges place fees and
dispute liability on the platform. Confirm the merchant agreement and
destination before enabling each account. Minimum $0.50. The signed paid
session must match the line, USD amount and stored checkout. No automatic
card collection or wallet top-ups occur.

### Local evidence and remaining checks

`test/saas.stripe.db.test.js` exercises owner, CSRF and tenant isolation,
signed events, replay and out-of-order delivery, plan changes, billing
notices, trial conversion, metering and client-approved Connect payments
against MariaDB with simulated provider responses. Staging still needs a
real test-mode checkout, portal change, invoice retry, Connect destination,
email receipt and webhook redelivery before production use.

## GoHighLevel workflow contract

Send POST `/api/ghl/webhook` with the `X-RankHub-Secret` header matching the
server's `GHL_WEBHOOK_SECRET`. The server requires these fields:

```json
{
  "eventId": "unique-provider-event-id",
  "customerId": "stable-provider-customer-id",
  "subscriptionId": "stable-provider-subscription-id",
  "occurredAt": "2026-10-02T10:15:30.123Z",
  "email": "owner@example.com",
  "plan": "pro",
  "action": "purchase",
  "currentPeriodEnd": "2026-11-02T10:15:30.123Z"
}
```

Preserve the original ID, timestamp and payload across deliveries. Do not use
workflow execution IDs or delivery time for retries. A repeated ID with different
data returns a conflict. Historical payloads without event/customer/subscription
IDs are deliberately rejected; upgrade the workflow before deploying this code.
Map the plan from the provider's verified purchased product and payment status;
never forward a customer's requested plan or editable lead field as proof of payment.

Plans are `free`, `pro`, `agency`. Active actions: `provision`, `purchase`, `upgrade`,
`downgrade`, `renew`, `renewal`, `payment_succeeded`, `reactivate`. Cancellation:
`cancel`, `cancelled`, `canceled`, `refund`, `churn`, `downgrade_free`. Payment
failure: `payment_failed`, `past_due`, `unpaid`. Failures and cancellation switch
entitlements to Free immediately; there is no implicit grace period. A request
to cancel at period end must become a cancellation event when access actually
ends. `currentPeriodEnd` is displayed information, not a scheduler.

The transaction records the event, binds customer and subscription IDs, and
changes the plan atomically. Older events and superseded subscriptions cannot
restore access. Equal timestamps retain the first applied event; configure a
provider timestamp with adequate resolution and manually inspect ties. Customer
email cannot transfer an established subscription to another workspace.
A replacement subscription must arrive as a new `purchase` or `provision` event;
an unrelated renewal cannot silently replace the current subscription.

The billing event ledger is the entitlement audit trail. CRM tags and welcome
emails are best effort after commit and do not determine billing state. Replays
do not send another email or regenerate sign-in tokens. Missing SMTP does not
create, log or return a sign-in token; the owner uses normal account recovery.
If the app crashes after commit and before delivery, resend account recovery
through the normal auth flow. Payment alone does not mark email as verified.

### App entitlements (`apps`, `product`, `workspace_apps`)

The webhook accepts an optional `apps` list (keys `seo`, `crm`, `field`, `concierge`, `books`, `pm`) or `products` of the shape `rankhub-<app>` (a single `product` is also read). `plan` is optional on a per-app product event: when the event names at least one app and no plan, the workspace keeps its current plan (free for a brand-new workspace); a `product` is read as the plan only when it is a plan name (`free`, `pro`, `agency`, any case). An activation with neither a plan nor an app is still refused. A plan-only event, with neither `apps` nor an app product, maps to `PLANS[plan].apps`, unless the subscription already stores an apps list: a plan-only renewal or activation keeps that stored list. Each applied event writes rows to the `workspace_apps` table (migration 148), one per app, tied to the event's subscription; a newer subscription that names an app re-points that row at itself. A `cancel` or payment failure locks (canceled / past_due, `ends_at` stamped) only the rows whose `subscription_id` is that subscription, among the apps it carries (the event's list, else the one stored on the subscription): a row another subscription now pays for is never touched. An ignored superseded cancel or failure (an older subscription after an upgrade) keeps the plan but still locks that subscription's own rows. After a lock, the system reasserts the workspace's current plan bundle for apps without active rows. Workspaces with zero rows read the current plan bundle. Free includes SEO, Pro and Agency include SEO, CRM and Field, and Internal includes all six. There is no grace period: a locked app is refused at once (locked page 403, REST and MCP `app_not_enabled`). Internal workspaces are not touched by billing events. Property Management (`pm`, since 2026-10-12) is the sixth app: GHL product `rankhub-pm`, checkout link from env `BILLING_PM_CHECKOUT_URL` (https only, unset = no link on Settings › Apps). The public plan bundles exclude Property Management. The GHL product supplies its price.

## Customer billing page

`/billing` is available to a signed-in workspace owner. The page shows subscription
status, allowance, actual data/AI spend, pending reservations and recent updates.
Set `BILLING_PRO_CHECKOUT_URL`, `BILLING_AGENCY_CHECKOUT_URL` and
`BILLING_PORTAL_URL` to HTTPS provider URLs. Checkout must collect the same owner
email and emit the workflow contract above. The portal must authenticate the
customer itself; never use a static URL containing another customer's token.
If URLs are absent, the UI accurately says that checkout/management is unconfigured.

`node scripts/reconcile-billing.mjs` is a read-only comparison of stored
subscription status and workspace entitlements. Resolve mismatches against
provider records and re-deliver a verified provider event through the webhook.

## Spend reservations

DataForSEO and Claude share tenant calendar-month allowances and a service-wide
UTC-day allowance. Defaults: internal $100/month and all tenants $25/day. Override
with `DATA_INTERNAL_MONTHLY_LIMIT_USD` and `DATA_GLOBAL_DAILY_LIMIT_USD` using finite
nonnegative amounts. Subscription allowances are in `src/plans.js`.

Before HTTP, `reserveSpend` obtains database row locks shared by all workers and
checks settled usage plus outstanding reservations. It resolves the workspace's
current plan from the database. Callers cannot supply an unlimited plan. The lock
is released before HTTP. `settleSpend` atomically records one charge and its
provenance. Microdollar arithmetic avoids floating-point threshold races.
Allowance is a guard based on estimated cost: provider charges can exceed an
estimate. Actual overages are recorded honestly and block subsequent calls.
Tune the estimates against real invoices before selling fixed allowances.

Cache-only clients return saved data, including clearly flagged stale data,
without HTTP. Cache hits cost zero but retain the original fetched time and
source cost in `usage_provenance`. Cache misses require an explicit Run.

Timeouts, transport errors and missing provider charge data leave an `uncertain`
reservation. Paid POSTs are never automatically retried. Identical DataForSEO
requests are blocked while their reservation is unresolved. Other providers
should pass a stable request fingerprint as `dedupeKey` too.

`review_after` (24 hours) is an operator review reminder, not automatic expiry.
Reservations remain charged against their original UTC period until reconciled.
No provider request is sent by these commands:

```text
node scripts/reconcile-spend.mjs list
node scripts/reconcile-spend.mjs settle RESERVATION_ID VERIFIED_USD "invoice reference"
node scripts/reconcile-spend.mjs release RESERVATION_ID "provider confirmed no charge reference"
```

Point `DATABASE_URL` at the intended database; run migrations first. Compare
uncertain requests with the provider's task records/invoice before choosing an
amount or releasing funds. Do not release simply because a timeout elapsed.

## Verification

`test/saas.billing.test.js` covers concurrent duplicate events, identity binding,
out-of-order cancellation, payment failure/recovery, superseded subscriptions,
missing SMTP, finite tenant/global budgets under concurrent providers, settlement
idempotency, unresolved request deduplication, read-only caches and provenance.
Tests inject provider replies and send no paid API/payment requests.

### Checking a client overage

Use a dedicated staging account with test credentials. Hosting passes the explicit BILLING_STRIPE variables above, including the optional Connect map. No payment provider or live mode is activated by default. Keep platform and CRM credentials separate.

The meter counts project rows whose recorded workspace owns that project. Unassigned AI events and mismatched records are excluded from customer collection. They still need internal reconciliation. A manually recorded reference cannot reprice another customer's line or use the reserved overage prefix. Amounts use integer cents, decimal units up to three places, and percentage values up to two places. Round once, half up.

The child workspace owner sees measured units, included units, extra units, unit price and total. The server reconstructs only the measured formula. It never presents arbitrary internal ledger notes. If the calculation cannot be verified, investigate the recorded source before issuing another payment request. An existing Stripe session must match the client, agency, line, mode, USD amount and saved nonce before returning its link. Confirm payment only after the signed callback and matched database readback. No card is charged by the meter.
