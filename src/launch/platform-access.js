// Platform privileges are deliberately independent of a customer's roles and grants.
// Cross-workspace queries only run after locking a verified, allowlisted home operator.
// Customer record access still uses the ordinary, expiring support-grant route.
import { config } from '../config.js';
import { txRetry, activity, fail } from '../crm/store.js';
import { APP_KEYS, APP_LABELS, appRows, fallbackApps } from '../entitlements.js';
import { guardSession } from '../access-w16.js';

export const OVERRIDE_HOURS = [1, 24, 72];

export function platformOperator(auth) {
  return auth?.kind === 'session' && !auth.internal && !auth.impersonator && !auth.support &&
    auth.workspace?.plan === 'internal' && auth.mfa === true && !!auth.user?.email_verified_at &&
    ['owner', 'admin'].includes(auth.user.role) && config.platformAdminUserIds.includes(auth.user.id) &&
    (auth.user.home_workspace_id == null || auth.user.home_workspace_id === auth.workspace.id);
}

async function operator(db, auth) {
  guardSession(auth, 'use platform support');
  if (!platformOperator(auth)) fail(403, 'Platform administrator access required.');
  const actor = await db.get(`SELECT u.id, u.workspace_id, u.email FROM users u JOIN workspaces w ON w.id=u.workspace_id
    WHERE u.id=? AND u.workspace_id=? AND COALESCE(u.home_workspace_id,u.workspace_id)=u.workspace_id
    AND w.plan='internal' AND u.role IN ('owner','admin') AND u.session_version=?
    AND u.totp_enabled_at IS NOT NULL AND u.email_verified_at IS NOT NULL AND u.deactivated_at IS NULL FOR UPDATE`,
  [auth.user.id, auth.workspace.id, auth.user.session_version]);
  if (!actor) fail(403, 'Sign in with two-factor authentication to use platform support.');
  return actor;
}

function integer(value, label, zero = false) {
  if (!['string', 'number'].includes(typeof value) || !/^(0|[1-9]\d*)$/.test(String(value)) ||
    !Number.isSafeInteger(Number(value)) || (!zero && Number(value) === 0)) fail(400, 'Invalid ' + label + '.');
  return Number(value);
}

function audit(db, actor, action, target = null, change = {}) {
  return db.run(`INSERT INTO platform_access_events
    (workspace_id, actor_id, target_workspace_id, action, app, previous_decision, expires_at, reason)
    VALUES (?,?,?,?,?,?,?,?)`, [actor.workspace_id, actor.id, target, action,
    change.app ?? null, change.previous ?? null, change.expiresAt ?? null, change.reason ?? null]);
}

async function customer(db, id, write = false) {
  const select = `SELECT id, name, plan FROM workspaces WHERE id=? AND plan <> 'internal' AND delete_requested_at IS NULL`;
  const row = await db.get(write ? select + ' FOR UPDATE' : select, [id]);
  if (!row) fail(404, 'Customer workspace not found.');
  return row;
}

async function directory(db, actor, input) {
  const term = typeof input === 'string' ? input.trim() : '';
  if (term.length < 3 || term.length > 191 || /[\u0000-\u001f]/.test(term)) fail(400, 'Enter 3 to 191 characters to search.');
  // No broad wildcard matching, customer email addresses in URLs, or directory export.
  // Include an owner currently switched into a different membership, never a visiting support user.
  const matches = await db.all(`SELECT DISTINCT w.id, w.name, w.plan FROM workspaces w
    LEFT JOIN workspace_members m ON m.workspace_id=w.id AND m.role='owner'
    LEFT JOIN users u ON u.id=m.user_id AND u.deactivated_at IS NULL
    WHERE w.plan <> 'internal' AND w.delete_requested_at IS NULL AND
    (LOCATE(LOWER(?),LOWER(w.name))>0 OR LOCATE(LOWER(?),LOWER(u.name))>0 OR LOWER(u.email)=LOWER(?))
    ORDER BY w.name, w.id LIMIT 21`, [term, term, term]);
  await audit(db, actor, 'search');
  return { results: matches.slice(0, 20), more: matches.length > 20 };
}

async function detail(db, actor, workspaceId) {
  const workspace = await customer(db, workspaceId);
  const rows = await appRows(workspace.id, db);
  const overrides = await db.all(`SELECT app,decision,revision,expires_at,(expires_at>NOW(3)) AS live
    FROM platform_app_overrides WHERE workspace_id=?`, [workspace.id]);
  const defaults = fallbackApps(workspace.plan);
  const apps = APP_KEYS.map(key => {
    const row = rows.find(r => r.app === key);
    const status = row?.status || (!rows.length && defaults.has(key) ? 'active' : 'off');
    const override = overrides.find(r => r.app === key);
    const decision = override?.live ? override.decision : null;
    return { key, label: APP_LABELS[key], status, source: row?.source || (!rows.length ? 'plan' : null),
      decision, revision: override?.revision || 0, expiresAt: decision ? override.expires_at : null,
      billingLock: row?.billing_lock || null,
      enabled: !row?.billing_lock && (decision ? decision === 'allow' : status === 'active') };
  });
  const subscriptions = await db.all(`SELECT provider,plan,status,current_period_end FROM billing_subscriptions
    WHERE workspace_id=? ORDER BY last_event_at DESC LIMIT 8`, [workspace.id]);
  const grant = config.supportAccessEmails.includes(actor.email.toLowerCase()) ? await db.get(`SELECT level,expires_at
    FROM support_access_grants WHERE workspace_id=? AND grantee_user_id=? AND revoked_at IS NULL
    AND expires_at>NOW(3) ORDER BY expires_at DESC LIMIT 1`, [workspace.id, actor.id]) : null;
  const visits = await db.all(`SELECT created_at,action,actor_id FROM crm_activity WHERE workspace_id=? AND project_id=0
    AND action IN ('security.support.grant','security.support.revoke','security.support.enter') ORDER BY id DESC LIMIT 10`,
  [workspace.id]);
  await audit(db, actor, 'inspect', workspace.id);
  return { workspace, apps, subscriptions, grant, visits };
}

export async function platformView(auth, { search, workspaceId, before } = {}) {
  return txRetry(async db => {
    const actor = await operator(db, auth);
    const target = workspaceId === undefined ? null : integer(workspaceId, 'workspace');
    const cursor = before === undefined ? null : integer(before, 'history cursor');
    const found = search === undefined ? {} : await directory(db, actor, search);
    const selected = target ? await detail(db, actor, target) : {};
    const events = await db.all(`SELECT id, actor_id, target_workspace_id, action, app, previous_decision, expires_at, reason, created_at
      FROM platform_access_events WHERE workspace_id=? AND (? IS NULL OR target_workspace_id=?)
      AND (? IS NULL OR id<?) ORDER BY id DESC LIMIT 26`, [actor.workspace_id, target, target, cursor, cursor]);
    return { ...found, ...selected, events: events.slice(0, 25), next: events.length > 25 ? events[24].id : null };
  });
}

export async function changeAppAccess(auth, body = {}) {
  return txRetry(async db => {
    const actor = await operator(db, auth);
    const target = integer(body.workspace_id, 'workspace');
    const revision = integer(body.revision, 'revision', true);
    const { app, decision } = body;
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!APP_KEYS.includes(app) || !['allow', 'pause', 'reset'].includes(decision)) fail(400, 'Choose an app and an access change.');
    if (body.confirm !== '1' || reason.length < 5 || reason.length > 160 || /[\u0000-\u001f]/.test(reason)) {
      fail(400, 'Confirm the change and enter a short reason or ticket reference.');
    }
    const hours = decision === 'reset' ? null : integer(body.hours, 'duration');
    if (hours && !OVERRIDE_HOURS.includes(hours)) fail(400, 'Choose a listed duration.');
    await customer(db, target, true);
    if (decision === 'allow' && (await appRows(target, db)).some(row => row.app === app && row.billing_lock)) {
      fail(409, 'Resolve the billing lock before granting access.');
    }
    const read = () => db.get(`SELECT decision, revision, expires_at, (expires_at>NOW(3)) AS live
      FROM platform_app_overrides WHERE workspace_id=? AND app=? FOR UPDATE`, [target, app]);
    const current = await read();
    const previous = current?.live ? current.decision : 'reset';
    if (revision !== (current?.revision || 0) || previous === decision) fail(409, 'Access changed or already matches. Reload this customer.');
    await db.run(`INSERT INTO platform_app_overrides (workspace_id, app, decision, expires_at, revision)
      VALUES (?,?,?,DATE_ADD(NOW(3), INTERVAL ? HOUR),?)
      ON DUPLICATE KEY UPDATE decision=VALUES(decision), expires_at=VALUES(expires_at), revision=VALUES(revision)`,
    [target, app, decision, hours, revision + 1]);
    const saved = await read();
    if (saved?.revision !== revision + 1 || saved.decision !== decision ||
      (decision === 'reset' ? saved.expires_at !== null : !saved.live)) fail(409, 'Access change could not be verified.');
    await audit(db, actor, decision, target, { app, previous, expiresAt: saved.expires_at, reason });
    // Customer-visible history gets the outcome. Internal ticket notes stay with the operator.
    await activity(db, { workspaceId: target, projectId: 0, userId: actor.id }, 'security.platform.access', target,
      JSON.stringify({ app, decision, expiresAt: saved.expires_at }));
    return target;
  });
}
