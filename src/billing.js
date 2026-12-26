import crypto from 'node:crypto';
import { getPool, one, q } from './db.js';
import { hashPassword, randomPassword } from './auth.js';
import { PLANS } from './plans.js';
import { convertRunningTrials } from './field/receptionist-plan.js';
import { setWorkspaceApps, APP_KEYS } from './entitlements.js';
import { stampActivationEvent } from './activation-events.js';

const ACTIVATIONS = new Set(['provision', 'purchase', 'upgrade', 'downgrade', 'renew', 'renewal', 'payment_succeeded', 'reactivate']);
const CANCELLATIONS = new Set(['cancel', 'cancelled', 'canceled', 'refund', 'churn', 'downgrade_free']);
const FAILURES = new Set(['payment_failed', 'past_due', 'unpaid']);
const json = (value) => typeof value === 'string' ? JSON.parse(value) : value;
// program P1: the apps a billing event carries. `apps` (array or comma list) wins; else `product` names of the shape
// rankhub-<app> (one or many); else the plan bundle for an activation. A cancellation or failure with none names
// none: applyBillingEvent then uses the apps stored on that subscription row. `source` says which: 'event' | 'product'
// | 'plan' (nothing named; the bundle) | 'none' (nothing named, not an activation).
function appsOf(input, action, plan) {
  const fromList = (v) => [].concat(v ?? []).flatMap((x) => String(x).split(',')).map((x) => x.trim().toLowerCase()).filter(Boolean);
  let apps = fromList(input.apps);
  let source = apps.length ? 'event' : 'none';
  if (!apps.length) {
    apps = fromList(input.product).map((p) => p.replace(/^rankhub[-_ ]/, '')).filter((p) => p !== plan && !PLANS[p]); // "rankhub-pro" is a plan name, not an app
    if (apps.length) source = 'product';
  }
  for (const a of apps) if (!APP_KEYS.includes(a)) throw bad(`Unknown app "${a}". Apps are ${APP_KEYS.join(', ')}.`);
  if (!apps.length && ACTIVATIONS.has(action) && plan) { apps = [...(PLANS[plan]?.apps || PLANS.free.apps)]; source = 'plan'; }
  return { apps: [...new Set(apps)], source };
}
// The webhook's plan: body.plan / customData.plan, else `product` only when it is a plan name (free, pro, agency,
// any case). A product like "rankhub-crm" is an app purchase, not a plan; normaliseBillingEvent then takes no plan.
const BILLING_PLANS = ['free', 'pro', 'agency'];
export function webhookPlan(body = {}) {
  const named = body.plan || body.customData?.plan;
  if (named) return named;
  const product = typeof body.product === 'string' ? body.product.trim().toLowerCase() : '';
  return BILLING_PLANS.includes(product) ? product : undefined;
}
function bad(message, code = 'bad_request') { return Object.assign(new Error(message), { code }); }
function identifier(value, name) {
  const str = String(value || '').trim();
  if (!str || str.length > 191 || /[\x00-\x1f]/.test(str)) throw bad(`${name} is required (maximum 191 characters).`);
  return str;
}

export function normaliseBillingEvent(input = {}) {
  const email = String(input.email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 191) throw bad('A valid email is required.');
  const action = String(input.action || 'provision').trim().toLowerCase();
  if (![...ACTIVATIONS, ...CANCELLATIONS, ...FAILURES].includes(action)) throw bad('Unsupported billing action.');
  // An activation with no plan is accepted when it names at least one app (a per-app product event): plan stays null
  // and applyBillingEvent keeps the workspace's current plan.
  let plan = input.plan ? String(input.plan).trim().toLowerCase() : (ACTIVATIONS.has(action) ? null : 'free');
  if (plan !== null && (!PLANS[plan] || plan === 'internal')) throw bad('The billing plan must be free, pro, agency, or brain.');
  const { apps, source: appsSource } = appsOf(input, action, plan);
  if (plan === null && !apps.length) throw bad('A plan is required for an active subscription event.');
  const occurredAt = new Date(input.occurredAt);
  if (!input.occurredAt || Number.isNaN(occurredAt.getTime()) || occurredAt.getTime() > Date.now() + 300000) throw bad('occurredAt must be a valid provider event timestamp, no more than five minutes in the future.');
  const currentPeriodEnd = input.currentPeriodEnd ? new Date(input.currentPeriodEnd) : null;
  if (currentPeriodEnd && Number.isNaN(currentPeriodEnd.getTime())) throw bad('currentPeriodEnd must be a valid timestamp.');
  const status = CANCELLATIONS.has(action) ? 'canceled' : FAILURES.has(action) ? 'past_due' : 'active';
  if (status === 'canceled') plan = 'free';
  return {
    provider: 'ghl', eventId: identifier(input.eventId, 'eventId'), customerId: identifier(input.customerId, 'customerId'),
    subscriptionId: identifier(input.subscriptionId, 'subscriptionId'), email, action, plan, status,
    name: String(input.name || '').slice(0,191) || null, occurredAt: occurredAt.toISOString(), currentPeriodEnd: currentPeriodEnd?.toISOString() || null, apps, appsSource,
  };
}

async function first(conn, sql, values = []) { const [rows] = await conn.query(sql, values); return rows[0] || null; }

// program P1: a cancel / failure moves only the rows THAT subscription still pays for (rows are per workspace+app and
// an activation re-points a row at the newest subscription) to canceled / past_due, among the apps it carries (the
// event's, else the list stored on the subscription row). A plain UPDATE scoped by subscription_id, never the upsert:
// a row another subscription now pays for, a legacy row and an internal row are not touched.
export async function lockSubscriptionRows(conn, event, workspaceId) {
  const subRow = await first(conn, 'SELECT apps FROM billing_subscriptions WHERE provider = ? AND subscription_id = ?', [event.provider, event.subscriptionId]);
  const carried = event.apps.length ? event.apps : (subRow?.apps ? json(subRow.apps) : []);
  if (!carried.length) return;
  await conn.query(`UPDATE workspace_apps SET status = ?, ends_at = NOW() WHERE workspace_id = ? AND provider = ? AND subscription_id = ? AND app IN (${carried.map(() => '?').join(',')})`,
    [event.status, Number(workspaceId), event.provider, event.subscriptionId, ...carried]);
}
// Then the workspace's plan bundle (PLANS — the one source of truth since the products were priced, Phase 0,
// Dec 2026) is re-asserted (active, billing, no subscription) only for apps with no active row, so a canceled
// workspace drops to exactly its new plan's bundle (free after a cancel: the caller has already written the new
// plan) and an app still paid by another subscription is never taken over.
export async function reassertPlanApps(conn, workspaceId) {
  const ws = await first(conn, 'SELECT plan FROM workspaces WHERE id = ?', [workspaceId]);
  const bundle = (PLANS[ws?.plan] || PLANS.free).apps;
  const [live] = await conn.query('SELECT app FROM workspace_apps WHERE workspace_id = ? AND status = "active"', [workspaceId]);
  const missing = bundle.filter((a) => !live.some((r) => r.app === a));
  if (missing.length) await setWorkspaceApps(workspaceId, missing, { status: 'active', source: 'billing' }, conn);
}
async function lockSubscriptionApps(conn, event, workspaceId) {
  await lockSubscriptionRows(conn, event, workspaceId);
  await reassertPlanApps(conn, workspaceId);
}

// An event, customer binding, subscription and workspace entitlement change commit
// together. The small mutex also serializes first-time email/customer provisioning.
// Side effects (tags/email) happen only after commit and never replay on duplicates.
// Only the signed Stripe adapter supplies the second argument. The public GHL
// contract cannot select a provider or a workspace by adding fields to its payload.
export async function applyBillingEvent(input, { stripe = null } = {}) {
  let owner;
  if (stripe) {
    owner = await first(stripe.conn, `SELECT u.id, u.email, m.workspace_id FROM workspace_members m JOIN users u ON u.id=m.user_id
      WHERE m.workspace_id=? AND m.role='owner' AND u.deactivated_at IS NULL ORDER BY u.id LIMIT 1`, [stripe.workspaceId]);
    if (!owner) throw bad('No billing owner.', 'mapping_conflict');
  }
  const event = normaliseBillingEvent(stripe ? { ...input, email: owner.email } : input);
  if (stripe) event.provider = 'stripe';
  const { appsSource, ...hashed } = event; // appsSource is derived, not provider data: keep it out of the replay hash
  const payload = JSON.stringify(hashed);
  const hash = stripe?.hash || crypto.createHash('sha256').update(payload).digest('hex');
  const conn = stripe?.conn || await getPool().getConnection();
  try {
    await conn.beginTransaction();
    await conn.query('INSERT INTO billing_mutex (id) VALUES (1) ON DUPLICATE KEY UPDATE id = VALUES(id)');
    await first(conn, 'SELECT id FROM billing_mutex WHERE id = 1 FOR UPDATE');
    const old = await first(conn, 'SELECT payload_hash, result FROM billing_events WHERE provider = ? AND event_id = ?', [event.provider, event.eventId]);
    if (old) {
      if (old.payload_hash !== hash) throw bad('This eventId was already used with different data.', 'mapping_conflict');
      await conn.commit(); return { ...json(old.result), duplicate: true };
    }
    const at = new Date(event.occurredAt);
    await conn.query('INSERT INTO billing_events (provider,event_id,payload_hash,payload,status,occurred_at) VALUES (?,?,?,?,"processing",?)', [event.provider,event.eventId,hash,payload,at]);
    let account = await first(conn, 'SELECT * FROM billing_accounts WHERE provider = ? AND customer_id = ?', [event.provider,event.customerId]);
    let user = owner || await first(conn, 'SELECT * FROM users WHERE email = ?', [event.email]);
    let created = false;
    if (stripe) {
      if (!account || Number(account.workspace_id) !== Number(stripe.workspaceId)) throw bad('Unbound Stripe customer.', 'mapping_conflict');
    } else if (account) {
      // Email may change at the provider. Established customer identity is canonical;
      // refuse emails belonging to another tenant rather than transferring it.
      if (user && Number(user.workspace_id) !== Number(account.workspace_id)) throw bad('Customer belongs to a different workspace.', 'mapping_conflict');
      user = await first(conn, 'SELECT * FROM users WHERE workspace_id = ? AND role = "owner" ORDER BY id LIMIT 1', [account.workspace_id]);
      if (!user) throw bad('Billing workspace has no owner.', 'mapping_conflict');
    } else {
      if (user && user.role !== 'owner') throw bad('Only a workspace owner can establish a subscription.', 'mapping_conflict');
      if (!user) {
        // A cancellation may arrive before its purchase. Create a free account
        // tombstone so a delayed purchase cannot incorrectly activate access.
        const [ws] = await conn.query('INSERT INTO workspaces (name,slug,plan) VALUES (?,?,"free")', [event.name || `${event.email}'s workspace`, `billing-${crypto.randomBytes(10).toString('hex')}`]);
        const [inserted] = await conn.query('INSERT INTO users (workspace_id,email,password_hash,name,role) VALUES (?,?,?,?,"owner")', [ws.insertId,event.email,hashPassword(randomPassword(40)),event.name]);
        await conn.query('INSERT IGNORE INTO workspace_members (user_id,workspace_id,role) VALUES (?,?,"owner")', [inserted.insertId, ws.insertId]); // 109
        user = { id: inserted.insertId, workspace_id: ws.insertId, email: event.email, name: event.name, role: 'owner' };
        created = true;
      }
      const binding = await first(conn, 'SELECT customer_id FROM billing_accounts WHERE provider = ? AND workspace_id = ?', [event.provider,user.workspace_id]);
      if (binding) throw bad('Workspace already has a different billing customer.', 'mapping_conflict');
      await conn.query('INSERT INTO billing_accounts (provider,customer_id,workspace_id) VALUES (?,?,?)', [event.provider,event.customerId,user.workspace_id]);
      account = { workspace_id: user.workspace_id, active_subscription_id: null, last_event_at: null };
    }
    const subscription = await first(conn, 'SELECT * FROM billing_subscriptions WHERE provider = ? AND subscription_id = ?', [event.provider,event.subscriptionId]);
    if (subscription && (subscription.customer_id !== event.customerId || Number(subscription.workspace_id) !== Number(user.workspace_id))) throw bad('Subscription belongs to a different customer.', 'mapping_conflict');
    // Never let a delayed notification from a previous provider displace the
    // workspace's current paid subscription, including during a recovery.
    const otherProvider = await first(conn, "SELECT provider FROM billing_subscriptions WHERE workspace_id=? AND provider<>? AND status IN ('active','past_due') LIMIT 1", [user.workspace_id,event.provider]);
    if (otherProvider) throw bad('Another billing provider owns this workspace.', 'mapping_conflict');
    // Stripe reconciles current provider state while holding the workspace lock.
    // GHL uses the event snapshot and therefore requires strictly increasing time.
    const staleSubscription = !stripe && subscription && new Date(subscription.last_event_at).getTime() >= at.getTime();
    const staleAccount = !stripe && account.last_event_at && new Date(account.last_event_at).getTime() >= at.getTime();
    const oldSubscriptionStatus = account.active_subscription_id && account.active_subscription_id !== event.subscriptionId && (subscription || event.status !== 'active' || !['purchase','provision'].includes(event.action));
    const ignored = !!(staleSubscription || staleAccount || oldSubscriptionStatus);
    if (stripe && !ignored) {
      await conn.query("UPDATE billing_checkout_sessions SET state='complete',subscription_id=? WHERE workspace_id=? AND nonce=?", [event.subscriptionId, user.workspace_id, stripe.nonce]);
    }
    const currentPlan = (await first(conn, 'SELECT plan FROM workspaces WHERE id = ?', [user.workspace_id])).plan;
    const internal = currentPlan === 'internal';
    // A per-app product event names no plan: keep the workspace's current one (free for a brand-new workspace).
    // Trial conversion below may only use an event that actually named a plan (the branch's hashed.plan gate).
    const planNamed = event.plan !== null;
    if (event.plan === null) event.plan = BILLING_PLANS.includes(currentPlan) ? currentPlan : 'free';
    let effectivePlan = event.status === 'active' ? event.plan : 'free';
    if (!ignored) {
      await conn.query('INSERT INTO billing_subscriptions (provider,subscription_id,customer_id,workspace_id,plan,status,current_period_end,last_event_at,last_event_id) VALUES (?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE plan=VALUES(plan),status=VALUES(status),current_period_end=VALUES(current_period_end),last_event_at=VALUES(last_event_at),last_event_id=VALUES(last_event_id)', [event.provider,event.subscriptionId,event.customerId,user.workspace_id,event.plan,event.status,event.currentPeriodEnd ? new Date(event.currentPeriodEnd) : null,at,event.eventId]);
      await conn.query('UPDATE billing_accounts SET active_subscription_id = ?, last_event_at = ? WHERE provider = ? AND customer_id = ?', [event.subscriptionId,at,event.provider,event.customerId]);
      await conn.query('UPDATE workspaces SET plan = ? WHERE id = ? AND plan <> "internal"', [effectivePlan,user.workspace_id]);
      // program P1: entitlements per app (never for an internal workspace: its five apps are not for sale).
      if (!internal && event.status === 'active') {
        // A plan-only renewal/activation (nothing named) on a subscription that already stores its apps keeps that
        // list; the plan bundle applies only when nothing is stored.
        const storedApps = subscription?.apps ? json(subscription.apps) : null;
        if (!stripe && event.appsSource === 'plan' && Array.isArray(storedApps) && storedApps.length) event.apps = storedApps;
        await conn.query('UPDATE billing_subscriptions SET apps = ? WHERE provider = ? AND subscription_id = ?', [JSON.stringify(event.apps), event.provider, event.subscriptionId]);
        await setWorkspaceApps(user.workspace_id, event.apps, { status: 'active', source: 'billing', provider: event.provider, subscriptionId: event.subscriptionId }, conn);
        // A trial that was explicitly started and is still answering carries
        // over. Never restart a switched-off or expired phone line. This REPLACES
        // the former inline conversion: convertRunningTrials is the single
        // implementation — it additionally requires a real payment action, a
        // future period end and a valid (≤30-day, still-running) trial window.
        if (planNamed) await convertRunningTrials(conn, user.workspace_id, event);
      } else if (!internal) await lockSubscriptionApps(conn, event, user.workspace_id);
      if (!internal && event.status !== subscription?.status && process.env.BILLING_EMAIL_ENABLED === '1') {
        const kind = event.status === 'past_due' ? 'failed' : event.status === 'canceled' ? 'ended' : subscription?.status === 'past_due' ? 'recovered' : null;
        if (kind) await conn.query("INSERT INTO jobs(workspace_id,type,payload,run_after) VALUES (?, 'billing_notice', ?, NOW())",
          [user.workspace_id, JSON.stringify({ kind, provider: event.provider, subscriptionId: event.subscriptionId, eventId: event.eventId })]);
      }
    }
    // program P1: per-app rows are per subscription; the plan is per workspace. A cancel / failure for a superseded
    // subscription keeps the plan (ignored) but still locks the apps that subscription carries.
    const supersededLock = ignored && oldSubscriptionStatus && !staleSubscription && !staleAccount && event.status !== 'active' && !internal;
    if (supersededLock) await lockSubscriptionApps(conn, event, user.workspace_id);
    const workspace = await first(conn, 'SELECT plan FROM workspaces WHERE id = ?', [user.workspace_id]);
    effectivePlan = workspace.plan;
    const [appRowsList] = await conn.query('SELECT app FROM workspace_apps WHERE workspace_id = ? AND status = "active" ORDER BY app', [user.workspace_id]);
    const appRowsNow = appRowsList.map((x) => x.app);
    const result = { ok: true, eventId: event.eventId, action: event.action, created, workspaceId: user.workspace_id, userId: user.id, email: user.email, plan: effectivePlan, apps: appRowsNow, status: event.status, ignored, reason: ignored ? (supersededLock ? "Superseded subscription; plan retained, that subscription's apps locked." : 'Stale event or superseded subscription; entitlement retained.') : null };
    await conn.query('UPDATE billing_events SET status = ?, workspace_id = ?, result = ?, processed_at = NOW() WHERE provider = ? AND event_id = ?', [ignored ? 'ignored' : 'applied',user.workspace_id,JSON.stringify(result),event.provider,event.eventId]);
    await conn.commit();
    // Phase A activation funnel: the first successful subscription payment —
    // an applied (not ignored, not duplicate) activation event. The stamp is
    // first-occurrence and best-effort; renewals and replays change nothing.
    if (!ignored && result.status === 'active' && ACTIVATIONS.has(result.action)) {
      await stampActivationEvent(result.workspaceId, 'paid');
    }
    return result;
  } catch (e) { await conn.rollback(); throw e; } finally { if (!stripe) conn.release(); }
}

function safeExternalUrl(value) {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password ? url.href : null; } catch { return null; }
}

export function billingLinks() {
  return {
    checkout: { pro: safeExternalUrl(process.env.BILLING_PRO_CHECKOUT_URL), agency: safeExternalUrl(process.env.BILLING_AGENCY_CHECKOUT_URL) },
    // program P1: one checkout link per app, env only (BILLING_<APP>_CHECKOUT_URL); unset = no link on /settings/apps.
    apps: Object.fromEntries(APP_KEYS.map((a) => [a, safeExternalUrl(process.env[`BILLING_${a.toUpperCase()}_CHECKOUT_URL`])])),
    portal: safeExternalUrl(process.env.BILLING_PORTAL_URL),
  };
}

export async function billingSummary(workspaceId) {
  const subscription = await one(`SELECT s.* FROM billing_accounts a JOIN billing_subscriptions s ON s.provider=a.provider AND s.subscription_id=a.active_subscription_id
    AND s.workspace_id=a.workspace_id WHERE a.workspace_id=? ORDER BY s.status='canceled', s.last_event_at DESC LIMIT 1`, [workspaceId]);
  const events = await q('SELECT event_id, status, occurred_at, processed_at FROM billing_events WHERE workspace_id = ? ORDER BY occurred_at DESC LIMIT 10', [workspaceId]);
  return { subscription, events, links: billingLinks() };
}
