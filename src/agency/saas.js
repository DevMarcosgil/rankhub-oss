// SaaS configurator (GHL-809, 811-813, 824, 835; migration 305): an agency defines plans (apps + limits + an optional
// snapshot), puts sub-accounts on them, and reads recurring revenue from the RECORDED subscriptions. Nothing here collects
// money: price_cents is whatever the agency types, and MRR is "what the agency has recorded", not "what was paid".
import { q, one, getPool } from '../db.js';
import { APP_KEYS, setWorkspaceApps } from '../entitlements.js';
import { PLANS } from '../plans.js';
import { config } from '../config.js';
import { ownSub } from './core.js';
import { catalogProvider, NEEDS_KEY } from './providers.js';
import { fail, cleanText, cents, dollarsToCents, positiveInt } from './util.js';

export { seatState } from './seats.js';
const BASES = ['free', 'pro'];
const INTERVALS = [1, 3, 6, 12];

export async function listPlans(agencyId, { includeInactive = true } = {}) {
  return q(`SELECT p.id, p.name, p.description, p.price_cents, p.interval_months, p.base_plan, p.apps, p.max_users, p.max_projects, p.snapshot_id, p.provider_ref, p.active,
      (SELECT COUNT(*) FROM saas_subscriptions s WHERE s.plan_id = p.id AND s.workspace_id = p.workspace_id AND s.status = 'active') AS subscribers
    FROM saas_plans p WHERE p.workspace_id = ?${includeInactive ? '' : ' AND p.active = 1'} ORDER BY p.active DESC, p.name LIMIT 200`, [Number(agencyId)]);
}

function planInput(input) {
  const apps = [...new Set((Array.isArray(input.apps) ? input.apps : String(input.apps || 'seo,crm,field').split(',')).map((a) => String(a).trim().toLowerCase()).filter(Boolean))];
  const bad = apps.find((a) => !APP_KEYS.includes(a));
  if (bad) fail(400, `Unknown app "${bad}". Apps are ${APP_KEYS.join(', ')}.`);
  if (!apps.length) fail(400, 'Pick at least one app for the plan.');
  const base = String(input.base_plan || 'pro');
  if (!BASES.includes(base)) fail(400, 'Base plan must be free or pro. A plan can never grant agency power.');
  const interval = Number(input.interval_months || 1);
  if (!INTERVALS.includes(interval)) fail(400, 'Billing interval must be 1, 3, 6 or 12 months.');
  const price = input.price_cents !== undefined && input.price_cents !== '' && input.price_cents !== null ? cents(input.price_cents, { label: 'Price' })
    : input.price !== undefined && input.price !== '' ? dollarsToCents(input.price, { label: 'Price' }) : null;
  const limit = (v, label) => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n < 1 || n > 100000) fail(400, `${label} must be a whole number from 1 to 100000.`);
    return n;
  };
  return {
    name: cleanText(input.name, 80, { required: true, label: 'Name' }), description: cleanText(input.description, 300),
    price_cents: price, interval_months: interval, base_plan: base, apps: apps.join(','),
    max_users: limit(input.max_users, 'User limit'), max_projects: limit(input.max_projects, 'Project limit'),
  };
}

export async function savePlan(agencyId, input, planId = null) {
  const v = planInput(input);
  let snapshotId = null;
  if (input.snapshot_id) {
    const s = await one('SELECT id FROM agency_snapshots WHERE id = ? AND workspace_id = ?', [positiveInt(input.snapshot_id, 'Snapshot'), Number(agencyId)]);
    if (!s) fail(404, 'Snapshot not found.', 'not_found');
    snapshotId = s.id;
  }
  const dupe = await one('SELECT id FROM saas_plans WHERE workspace_id = ? AND name = ? AND id <> ?', [Number(agencyId), v.name, planId ? Number(planId) : 0]);
  if (dupe) fail(409, 'A plan with that name already exists.', 'conflict');
  if (planId) {
    const r = await q('UPDATE saas_plans SET name = ?, description = ?, price_cents = ?, interval_months = ?, base_plan = ?, apps = ?, max_users = ?, max_projects = ?, snapshot_id = ? WHERE id = ? AND workspace_id = ?',
      [v.name, v.description, v.price_cents, v.interval_months, v.base_plan, v.apps, v.max_users, v.max_projects, snapshotId, Number(planId), Number(agencyId)]);
    if (!r.affectedRows) fail(404, 'Plan not found.', 'not_found');
    return { id: Number(planId) };
  }
  const r = await q('INSERT INTO saas_plans (workspace_id, name, description, price_cents, interval_months, base_plan, apps, max_users, max_projects, snapshot_id) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [Number(agencyId), v.name, v.description, v.price_cents, v.interval_months, v.base_plan, v.apps, v.max_users, v.max_projects, snapshotId]);
  return { id: r.insertId };
}

export async function setPlanActive(agencyId, planId, active) {
  const r = await q('UPDATE saas_plans SET active = ? WHERE id = ? AND workspace_id = ?', [active ? 1 : 0, positiveInt(planId, 'Plan'), Number(agencyId)]);
  if (!r.affectedRows) fail(404, 'Plan not found.', 'not_found');
  return { ok: true };
}

export const monthlyCents = (priceCents, intervalMonths) => (priceCents == null ? 0 : Math.round(Number(priceCents) / Math.max(1, Number(intervalMonths) || 1)));

async function lockChild(conn, agencyId, subId) {
  const [[child]] = await conn.query('SELECT id FROM workspaces WHERE id=? AND parent_workspace_id=? FOR UPDATE', [subId, agencyId]);
  if (!child) fail(404, 'Client account not found.', 'not_found');
}

async function applyEntitlements(conn, subId, plan) {
  const keep = String(plan.apps).split(',').filter((a) => APP_KEYS.includes(a));
  await setWorkspaceApps(subId, keep, { status: 'active', source: 'billing', provider: 'agency' }, conn);
  const drop = APP_KEYS.filter((a) => !keep.includes(a));
  if (drop.length) await setWorkspaceApps(subId, drop, { status: 'canceled', source: 'billing', provider: 'agency' }, conn);
  await conn.query('UPDATE workspaces SET plan = ? WHERE id = ? AND parent_workspace_id IS NOT NULL', [plan.base_plan, subId]);
}

/** Puts one sub-account of THIS agency on a plan (create, change, or convert an existing account). */
export async function assignPlan(agency, actor, subId, planId, { specialPriceCents, specialNote, skipApps = false } = {}) {
  const sub = await ownSub(agency.id, subId);
  const plan = await one('SELECT id, base_plan, apps, price_cents, interval_months, active FROM saas_plans WHERE id = ? AND workspace_id = ?', [positiveInt(planId, 'Plan'), agency.id]);
  if (!plan || !plan.active) fail(404, 'Plan not found.', 'not_found');
  const special = specialPriceCents === undefined || specialPriceCents === null || specialPriceCents === '' ? null : cents(specialPriceCents, { label: 'Special price' });
  const note = cleanText(specialNote, 200);
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    await lockChild(conn, agency.id, sub.id);
    // The single current subscription row may belong to the previous agency after transfer.
    // Only an already canceled row can be reused. Historical plan events stay with their author.
    const [[prior]] = await conn.query('SELECT id,status FROM saas_subscriptions WHERE sub_workspace_id=? AND workspace_id=? FOR UPDATE', [sub.id, agency.id]);
    const [[other]] = await conn.query("SELECT id FROM saas_subscriptions WHERE sub_workspace_id=? AND workspace_id<>? AND status<>'canceled' FOR UPDATE", [sub.id, agency.id]);
    if (other) fail(409, 'This account has an active plan with another agency.', 'conflict');
    await conn.query("INSERT INTO saas_subscriptions (workspace_id, sub_workspace_id, plan_id, status, special_price_cents, special_note, started_at, canceled_at) VALUES (?,?,?,'active',?,?,NOW(),NULL) ON DUPLICATE KEY UPDATE workspace_id=VALUES(workspace_id), started_at = IF(status = 'active', started_at, NOW()), plan_id = VALUES(plan_id), status = 'active', special_price_cents = VALUES(special_price_cents), special_note = VALUES(special_note), canceled_at = NULL", [agency.id, sub.id, plan.id, special, note]);
    const price = special ?? plan.price_cents;
    await conn.query('INSERT INTO saas_events (workspace_id, sub_workspace_id, kind, plan_id, monthly_cents, created_by) VALUES (?,?,?,?,?,?)', [agency.id, sub.id, prior && prior.status === 'active' ? 'change' : 'start', plan.id, monthlyCents(price, plan.interval_months), actor.id]);
    if (!skipApps) await applyEntitlements(conn, sub.id, plan);
    else await conn.query('UPDATE workspaces SET plan = ? WHERE id = ? AND parent_workspace_id IS NOT NULL', [plan.base_plan, sub.id]);
    await conn.commit();
  } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally { conn.release(); }
  return { ok: true, plan_id: plan.id, monthly_cents: monthlyCents(special ?? plan.price_cents, plan.interval_months) };
}

/** GHL-813: a price for ONE account that differs from the plan's. Pass null to go back to the plan price. */
export async function setSpecialPrice(agency, actor, subId, priceCents, note) {
  const sub = await ownSub(agency.id, subId);
  const row = await one('SELECT s.plan_id, s.status, p.price_cents, p.interval_months FROM saas_subscriptions s JOIN saas_plans p ON p.id = s.plan_id AND p.workspace_id = s.workspace_id WHERE s.sub_workspace_id = ? AND s.workspace_id = ?', [sub.id, agency.id]);
  if (!row) fail(404, 'This account has no plan yet.', 'not_found');
  const special = priceCents === null || priceCents === undefined || priceCents === '' ? null : cents(priceCents, { label: 'Special price' });
  await q('UPDATE saas_subscriptions SET special_price_cents = ?, special_note = ? WHERE sub_workspace_id = ? AND workspace_id = ?', [special, cleanText(note, 200), sub.id, agency.id]);
  if (row.status === 'active') await q('INSERT INTO saas_events (workspace_id, sub_workspace_id, kind, plan_id, monthly_cents, created_by) VALUES (?,?,?,?,?,?)', [agency.id, sub.id, 'change', row.plan_id, monthlyCents(special ?? row.price_cents, row.interval_months), actor.id]);
  return { ok: true };
}

/** Cancels the recorded subscription and drops the account to the free base plan with the free app set. Data is untouched. */
export async function cancelSubscription(agency, actor, subId) {
  const sub = await ownSub(agency.id, subId);
  const row = await one("SELECT plan_id FROM saas_subscriptions WHERE sub_workspace_id = ? AND workspace_id = ? AND status = 'active'", [sub.id, agency.id]);
  if (!row) fail(404, 'This account has no active plan.', 'not_found');
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    await lockChild(conn, agency.id, sub.id);
    await conn.query("UPDATE saas_subscriptions SET status = 'canceled', canceled_at = NOW() WHERE sub_workspace_id = ? AND workspace_id = ?", [sub.id, agency.id]);
    await conn.query("INSERT INTO saas_events (workspace_id, sub_workspace_id, kind, plan_id, monthly_cents, created_by) VALUES (?,?,'cancel',?,0,?)", [agency.id, sub.id, row.plan_id, actor.id]);
    await applyEntitlements(conn, sub.id, { apps: PLANS.free.apps.join(','), base_plan: 'free' });
    await conn.commit();
  } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally { conn.release(); }
  return { ok: true };
}

/** GHL-812: the same plan for many accounts of this agency. Each id is re-checked; one bad id does not stop the rest. */
export async function bulkAssign(agency, actor, subIds, planId, opts = {}) {
  const ids = [...new Set((Array.isArray(subIds) ? subIds : String(subIds || '').split(',')).map((x) => Number(x)).filter((x) => Number.isSafeInteger(x) && x > 0))];
  if (!ids.length) fail(400, 'Pick at least one account.');
  if (ids.length > 200) fail(400, 'Pick 200 accounts or fewer at a time.');
  const results = [];
  for (const id of ids) {
    try { await assignPlan(agency, actor, id, planId, opts); results.push({ id, ok: true }); }
    catch (e) { results.push({ id, ok: false, error: e.message }); }
  }
  return { results, done: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
}

/** GHL-809: plans from a provider's product list. With no provider registered this says so and changes nothing. */
export async function providerProducts(agencyId) {
  const p = catalogProvider();
  if (!p) return NEEDS_KEY;
  try { return await p.listProducts({ agencyWorkspaceId: Number(agencyId) }); }
  catch (e) { return { ok: false, error: `The ${p.name || 'provider'} could not be read: ${e.message}` }; }
}

/** Creates plans from a list (a provider's products, or a pasted export). Names that already exist are skipped. */
export async function importPlans(agencyId, products) {
  const list = Array.isArray(products) ? products.slice(0, 100) : [];
  if (!list.length) fail(400, 'There are no products to import.');
  const created = []; const skipped = [];
  for (const p of list) {
    try {
      const name = cleanText(p.name, 80, { required: true, label: 'Name' });
      const exists = await one('SELECT id FROM saas_plans WHERE workspace_id = ? AND (name = ? OR (provider_ref IS NOT NULL AND provider_ref = ?))', [Number(agencyId), name, p.id ? String(p.id).slice(0, 120) : null]);
      if (exists) { skipped.push(name); continue; }
      const r = await savePlan(agencyId, { name, description: p.description, price_cents: p.priceCents ?? p.price_cents ?? null, interval_months: p.intervalMonths ?? p.interval_months ?? 1, base_plan: 'pro', apps: 'seo,crm,field' });
      if (p.id) await q('UPDATE saas_plans SET provider_ref = ? WHERE id = ? AND workspace_id = ?', [String(p.id).slice(0, 120), r.id, Number(agencyId)]);
      created.push(name);
    } catch (e) { skipped.push(`${cleanText(p?.name, 80) || 'unnamed'} (${e.message})`); }
  }
  return { created, skipped };
}

/** GHL-824: recurring revenue and churn from recorded subscriptions. All integer cents. */
export async function saasAnalytics(agencyId) {
  const aid = Number(agencyId);
  // W10.1 D-A6-066: with the agency-ops flag on, an agency-owned account is left out of this report (MRR, counts, churn).
  // The flag changes only this report: nothing is billed differently.
  const ownedFilter = config.crm?.agencyOps ? ' AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = s.sub_workspace_id AND w.agency_owned = 1)' : '';
  const ownedEvents = config.crm?.agencyOps ? ' AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = e.sub_workspace_id AND w.agency_owned = 1)' : '';
  const subs = await q(`SELECT s.plan_id, s.special_price_cents, p.name, p.price_cents, p.interval_months FROM saas_subscriptions s JOIN saas_plans p ON p.id = s.plan_id AND p.workspace_id = s.workspace_id WHERE s.workspace_id = ? AND s.status = 'active'${ownedFilter}`, [aid]);
  let mrr = 0; const byPlan = new Map();
  for (const s of subs) {
    const m = monthlyCents(s.special_price_cents ?? s.price_cents, s.interval_months);
    mrr += m;
    const row = byPlan.get(s.plan_id) || { plan_id: s.plan_id, name: s.name, accounts: 0, mrr_cents: 0 };
    row.accounts++; row.mrr_cents += m; byPlan.set(s.plan_id, row);
  }
  const window = async (kind) => Number((await one(`SELECT COUNT(*) AS n FROM saas_events e WHERE e.workspace_id = ? AND e.kind = ? AND e.created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)${ownedEvents}`, [aid, kind]))?.n || 0);
  const [started, canceled] = [await window('start'), await window('cancel')];
  const atStart = Math.max(0, subs.length - started + canceled);
  return {
    active_accounts: subs.length, mrr_cents: mrr, arr_cents: mrr * 12,
    arpa_cents: subs.length ? Math.round(mrr / subs.length) : 0,
    started_30d: started, canceled_30d: canceled,
    churn_pct_30d: atStart > 0 ? Math.round((canceled / atStart) * 1000) / 10 : null,
    by_plan: [...byPlan.values()].sort((a, b) => b.mrr_cents - a.mrr_cents),
    basis: 'recorded subscriptions, not collected payments',
  };
}
