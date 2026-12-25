// Platform IT Dashboard reads: operational health only (D10). No jobs, customers, money
// or Brain content in any list/detail view — business content exists only inside a
// platform session. Flags are display-only env booleans (D8). Host and mail state come
// from the D9 in-app probes (probes.js), which report real measured values or the real
// probe error — never a guess.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { appendPlatformAudit, listPlatformAudit } from './audit.js';
import { pfFail } from './session.js';
import { liveHealth } from './probes.js';

const page = (v) => Math.min(Math.max(Number(v) || 1, 1), 1000);

export async function tenantList(auth, { p = 1 } = {}) {
  const per = 50;
  const offset = (page(p) - 1) * per;
  const rows = await q(
    `SELECT w.id, w.name, w.plan, w.created_at,
       (SELECT COUNT(*) FROM workspace_members m WHERE m.workspace_id = w.id) AS member_count,
       (SELECT COUNT(*) FROM projects pr WHERE pr.workspace_id = w.id) AS project_count,
       (SELECT MAX(u.last_login_at) FROM users u WHERE u.workspace_id = w.id) AS last_login_at
     FROM workspaces w
     WHERE w.plan <> 'internal' AND w.delete_requested_at IS NULL
     ORDER BY w.id ASC LIMIT ${per} OFFSET ${offset}`);
  await appendPlatformAudit({ adminUserId: auth.user.id, action: 'view.tenant_list', detail: { page: page(p), count: rows.length } });
  return rows;
}

export async function tenantDetail(auth, workspaceId) {
  const ws = await one(
    `SELECT id, name, plan, created_at FROM workspaces WHERE id = ? AND plan <> 'internal' AND delete_requested_at IS NULL`,
    [workspaceId]);
  if (!ws) pfFail(404, 'Workspace not found.');
  const members = await q(
    `SELECT u.id, u.name, u.role, u.email_verified_at, u.totp_enabled_at, u.last_login_at, u.deactivated_at
     FROM workspace_members m JOIN users u ON u.id = m.user_id
     WHERE m.workspace_id = ? ORDER BY u.id ASC LIMIT 100`, [workspaceId]);
  const countOr = async (sql) => (await one(sql, [workspaceId]).catch(() => null))?.n ?? null;
  const counts = {
    project_count: await countOr('SELECT COUNT(*) AS n FROM projects WHERE workspace_id = ?'),
    open_ingests: await countOr("SELECT COUNT(*) AS n FROM brain_ingest_jobs WHERE workspace_id = ? AND status NOT IN ('done','failed','cancelled')"),
    open_collisions: await countOr("SELECT COUNT(*) AS n FROM brain_collisions WHERE workspace_id = ? AND status = 'open'"),
    pending_approvals: await countOr("SELECT COUNT(*) AS n FROM harness_approvals WHERE workspace_id = ? AND status = 'pending'"),
  };
  const subscriptions = await q(
    'SELECT provider, plan, status, current_period_end FROM billing_subscriptions WHERE workspace_id = ? ORDER BY last_event_at DESC LIMIT 8',
    [workspaceId]).catch(() => []);
  const sessions = await q(
    'SELECT id, level, reason_code, started_at, expires_at, ended_at, ended_reason FROM platform_sessions WHERE target_workspace_id = ? ORDER BY id DESC LIMIT 10',
    [workspaceId]);
  await appendPlatformAudit({ adminUserId: auth.user.id, targetWorkspaceId: workspaceId, action: 'view.tenant_detail', detail: {} });
  return {
    workspace: ws,
    members: members.map((m) => ({
      id: m.id, name: m.name, role: m.role,
      email_verified: !!m.email_verified_at, mfa: !!m.totp_enabled_at,
      last_login_at: m.last_login_at, deactivated: !!m.deactivated_at,
    })),
    counts, subscriptions, sessions,
    mail: await (async () => { const h = await liveHealth(); return { smtp_configured: h.mail.smtp_configured, delivery: h.mail.delivery }; })(),
    stripe: { enabled: process.env.CRM_STRIPE_ENABLED === '1', connect: 'not wired (no Connect code exists)' },
  };
}

export function flagPanel() {
  const keys = Object.keys(process.env).filter((k) => /^(CRM_|HARNESS_|NET_LIFE|MERCH|PAID_SIGNUP|PLATFORM_ADMIN|WEBSITE_BUILDER)/.test(k)).sort();
  const flags = {};
  for (const k of keys) flags[k] = process.env[k] === '1';
  flags.PLATFORM_ADMIN = config.platformAdmin === true;
  return flags;
}

export async function failureQueue(auth) {
  const safe = async (sql, params = []) => q(sql, params).catch(() => []);
  const [ingests, approvals, unverified, subscriptions, resetActivity, signInBursts] = await Promise.all([
    safe(`SELECT workspace_id, COUNT(*) AS n FROM brain_ingest_jobs WHERE status NOT IN ('done','failed','cancelled') GROUP BY workspace_id ORDER BY n DESC LIMIT 20`),
    safe(`SELECT workspace_id, COUNT(*) AS n, MIN(expires_at) AS soonest FROM harness_approvals WHERE status = 'pending' GROUP BY workspace_id ORDER BY soonest ASC LIMIT 20`),
    safe(`SELECT w.id AS workspace_id, COUNT(*) AS n FROM workspaces w JOIN users u ON u.workspace_id = w.id WHERE w.plan <> 'internal' AND u.email_verified_at IS NULL GROUP BY w.id LIMIT 20`),
    safe(`SELECT workspace_id, status, COUNT(*) AS n FROM billing_subscriptions GROUP BY workspace_id, status ORDER BY n DESC LIMIT 20`),
    // P22: user-lifecycle bursts (resets, force-changes, suspends, offboards —
    // successes AND refusals are audited under the same action names) surface
    // here within the hour they happen.
    safe(`SELECT admin_user_id, action, COUNT(*) AS n FROM platform_audit_log WHERE action IN ('user.reset','user.force_change','user.suspend','user.restore','user.offboard') AND created_at > DATE_SUB(NOW(3), INTERVAL 1 HOUR) GROUP BY admin_user_id, action ORDER BY n DESC LIMIT 20`),
    safe(`SELECT workspace_id, COUNT(*) AS n FROM sign_in_events WHERE outcome IN ('failed','refused') AND created_at > DATE_SUB(NOW(3), INTERVAL 1 HOUR) AND workspace_id IS NOT NULL GROUP BY workspace_id ORDER BY n DESC LIMIT 20`),
  ]);
  await appendPlatformAudit({ adminUserId: auth.user.id, action: 'view.failure_queue', detail: {} });
  const health = await liveHealth();
  return {
    ingests, approvals, unverified, subscriptions,
    user_lifecycle: { reset_activity: resetActivity, sign_in_bursts: signInBursts },
    host: health.host,
    mail: health.mail,
    stripe: { enabled: process.env.CRM_STRIPE_ENABLED === '1', connect: 'not wired' },
  };
}

export async function liveSessions(auth) {
  return q(
    `SELECT s.id, s.target_workspace_id, w.name AS target_name, s.level, s.reason_code, s.started_at, s.expires_at
     FROM platform_sessions s JOIN workspaces w ON w.id = s.target_workspace_id
     WHERE s.admin_user_id = ? AND s.ended_at IS NULL AND s.expires_at > NOW(3) ORDER BY s.id DESC LIMIT 25`,
    [auth.user.id]);
}

export { listPlatformAudit };
