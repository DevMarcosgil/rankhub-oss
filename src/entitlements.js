// Entitlements (program P1, 2026-10-07): which apps a workspace has. One table (workspace_apps, migration 148), one
// reader. Rows are written by billing (src/billing.js), signup (src/auth.js) and an internal workspace's owner
// (/settings/apps). A workspace with no rows at all (created in the seconds between deploy and the back-fill, or
// rows removed by hand) falls back to its plan's bundle (PLANS in src/plans.js) so nobody is locked out by an
// empty table. PLANS is the one source of truth for plan bundles (Phase 0, Dec 2026: the products are priced —
// flat $49/$149 — and the pre-pricing LEGACY_APPS grant is retired; 'legacy' survives only as a historical
// source label on rows written before the flip and by migration 148's back-fill).
// Spec: docs/superpowers/specs/2026-10-07-platform-apps-verticals-design.md ("Entitlements").
import { q, one } from './db.js';
import { PLANS } from './plans.js';
import { config } from './config.js';
import { wantsJson } from './security.js';

// Six apps (program P1 2026-10-07; Property Management 'pm' added 2026-10-12, Marcos: its own app with its own price).
export const APP_KEYS = ['seo', 'crm', 'field', 'concierge', 'books', 'pm'];
export const APP_LABELS = { seo: 'SEO', crm: 'CRM', field: 'Field', concierge: 'Concierge', books: 'Books', pm: 'Property Management' };
const STATUSES = new Set(['active', 'canceled', 'past_due']);
const SOURCES = new Set(['billing', 'internal', 'legacy', 'owner']);

export async function appRows(workspaceId, db = null) {
  // A support grant cannot supersede an explicit denial. Keep expired rows in the result
  // so they never trigger the empty-workspace fallback. Use the database clock throughout.
  if (config.platformAdminUserIds.length) {
    const read = db ? (sql, args) => db.all(sql, args) : q;
    return read(`SELECT a.workspace_id,a.app,a.status,a.source,a.provider,a.subscription_id,a.started_at,a.ends_at,a.updated_at,
      CASE WHEN a.status='past_due' OR s.status='past_due' THEN 'past_due'
           WHEN a.status='canceled' OR s.status='canceled' THEN 'canceled'
           WHEN a.ends_at<=NOW(3) OR s.current_period_end<=NOW(3) THEN 'expired'
           ELSE NULL END AS billing_lock
      FROM workspace_apps a LEFT JOIN billing_subscriptions s
        ON s.workspace_id=a.workspace_id AND s.provider=a.provider AND s.subscription_id=BINARY a.subscription_id
      WHERE a.workspace_id=? ORDER BY FIELD(a.app, ${APP_KEYS.map(() => '?').join(', ')})`, [Number(workspaceId), ...APP_KEYS]);
  }
  return q(`SELECT workspace_id, app, status, source, provider, subscription_id, started_at, ends_at, updated_at FROM workspace_apps WHERE workspace_id = ? ORDER BY FIELD(app, ${APP_KEYS.map(() => '?').join(', ')})`, [Number(workspaceId), ...APP_KEYS]);
}

// Preserve provider rows. A support exception can expire or be reset at any time,
// revealing the latest billing decision, including changes received during the exception.
export async function temporaryAppAccess(workspaceId) {
  if (!config.platformAdminUserIds.length) return [];
  return q(`SELECT app, decision, expires_at FROM platform_app_overrides WHERE workspace_id=?
    AND decision IN ('allow','pause') AND expires_at>NOW(3)`, [Number(workspaceId)]);
}

// The enabled set. {plan} lets a caller that already holds the workspace row skip a query for the fallback.
export async function appsFor(workspaceId, { plan } = {}) {
  const rows = config.platformAdminUserIds.length ? await appRows(workspaceId)
    : await q('SELECT app, status FROM workspace_apps WHERE workspace_id = ?', [Number(workspaceId)]);
  const enabled = rows.length ? new Set(rows.filter((r) => r.status === 'active' && !r.billing_lock).map((r) => r.app))
    : fallbackApps(plan ?? (await one('SELECT plan FROM workspaces WHERE id = ?', [Number(workspaceId)]))?.plan);
  if (config.platformAdminUserIds.length) {
    for (const row of await temporaryAppAccess(workspaceId)) {
      if (!APP_KEYS.includes(row.app)) continue;
      if (row.decision === 'allow' && !rows.some(r => r.app === row.app && r.billing_lock)) enabled.add(row.app);
      else enabled.delete(row.app);
    }
  }
  return enabled;
}

// No rows (deploy race, rows deleted, rollback-then-forward): the plan's bundle from PLANS — internal gets all
// six through PLANS.internal.apps like everyone else gets theirs.
export function fallbackApps(plan) {
  return new Set((PLANS[plan] || PLANS.free).apps);
}

// Cached on the request so the layout, the gate and the nav ask once per page.
export async function appsForRequest(req) {
  if (!req?.auth?.workspace) return new Set();
  if (!req._rhApps) req._rhApps = await appsFor(req.auth.workspace.id, { plan: req.auth.workspace.plan });
  return req._rhApps;
}

export async function hasApp(auth, app) {
  if (!auth?.workspace || !APP_KEYS.includes(app)) return false;
  return (await appsFor(auth.workspace.id, { plan: auth.workspace.plan })).has(app);
}

// Upsert one row per app. Never deletes: a canceled app keeps its row (and its history) with status 'canceled'.
export async function setWorkspaceApps(workspaceId, apps, { status = 'active', source = 'billing', provider = null, subscriptionId = null } = {}, conn = null) {
  const list = [...new Set((apps || []).map((a) => String(a).trim().toLowerCase()))];
  for (const a of list) if (!APP_KEYS.includes(a)) throw Object.assign(new Error(`Unknown app "${a}". Apps are ${APP_KEYS.join(', ')}.`), { code: 'bad_request' });
  if (!STATUSES.has(status)) throw Object.assign(new Error(`Unknown status "${status}".`), { code: 'bad_request' });
  if (!SOURCES.has(source)) throw Object.assign(new Error(`Unknown source "${source}".`), { code: 'bad_request' });
  const run = conn ? (sql, v) => conn.query(sql, v) : (sql, v) => q(sql, v);
  for (const app of list) {
    await run('INSERT INTO workspace_apps (workspace_id, app, status, source, provider, subscription_id, ends_at) VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE status = VALUES(status), source = VALUES(source), provider = VALUES(provider), subscription_id = VALUES(subscription_id), ends_at = VALUES(ends_at)',
      [Number(workspaceId), app, status, source, provider, subscriptionId, status === 'active' ? null : new Date()]);
  }
}

// Fastify preHandler for a route that belongs to one app. A page gets the locked page (403); JSON callers get 403 JSON.
export function requireApp(app) {
  return async (req, reply) => {
    if (!req.auth) return; // requireAuth answers first
    if (await appsForRequest(req).then((s) => s.has(app))) return;
    return lockedReply(req, reply, app);
  };
}

export function lockedReply(req, reply, app) {
  const label = APP_LABELS[app] || app;
  if (wantsJson(req)) return reply.code(403).send({ error: 'app_not_enabled', app, message: `${label} is not enabled for this workspace. Settings › Apps lists what is on.` });
  return reply.code(403).page('errors/locked-app.ejs', { title: `${label} is not enabled`, auth: req.auth, projects: [], project: null, embed: false, lockedApp: app, lockedLabel: label });
}
