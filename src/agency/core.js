// Agency core (GHL parity wave 2, lane 15, migration 304): agency mode, sub-accounts, agency staff access, white-label
// brand, domains, transfers and the per-account report. Every function takes the agency workspace id from the CALLER'S
// session (never from a request body) and re-checks that a target sub-account really is that agency's child.
import dns from 'node:dns/promises';
import crypto from 'node:crypto';
import { q, one, getPool } from '../db.js';
import { config } from '../config.js';
import { TRUE_PLAN_BUNDLE } from '../launch/phase0-core.js';
import { PLANS } from '../plans.js';
import { setWorkspaceApps, APP_KEYS } from '../entitlements.js';
import { createInvitation } from '../accounts.js';
import { AgencyError, fail, cleanText, hexColor, safeUrl, hostname, sha256, randomToken, positiveInt } from './util.js';

export const deps = { resolveTxt: (name) => dns.resolveTxt(name), createInvitation };

// ---------------------------------------------------------------------------------------------------------------- access

/** Agency mode is allowed only on a plan that includes white-label (src/plans.js): Agency and Internal. */
export const planAllowsAgency = (plan) => !!PLANS[plan]?.whiteLabel;

export async function agencyRow(workspaceId) {
  return one('SELECT id, name, slug, plan, is_agency, parent_workspace_id FROM workspaces WHERE id = ?', [Number(workspaceId)]);
}

/**
 * The one gate for every agency action. Browser session only (never an API key, device token or OAuth token), owner or admin,
 * and a workspace that switched agency mode on. Returns { agency, user } or throws AgencyError.
 */
export async function requireAgency(auth, { ownerOnly = false } = {}) {
  if (!auth?.workspace || auth.kind !== 'session') fail(403, 'Agency tools need a signed-in browser session.', 'session_required');
  if (!['owner', 'admin'].includes(auth.user?.role)) fail(403, 'Only an owner or admin can use the agency tools.', 'forbidden');
  if (ownerOnly && auth.user.role !== 'owner') fail(403, 'Only the workspace owner can do this.', 'owner_required');
  const agency = await agencyRow(auth.workspace.id);
  if (!agency || !Number(agency.is_agency)) fail(403, 'Agency mode is not switched on for this workspace.', 'not_agency');
  return { agency, user: auth.user };
}

export async function enableAgency(auth) {
  if (!auth?.workspace || auth.kind !== 'session' || auth.user?.role !== 'owner') fail(403, 'Only the workspace owner can switch agency mode on.', 'owner_required');
  const ws = await agencyRow(auth.workspace.id);
  if (!ws) fail(404, 'Workspace not found.', 'not_found');
  if (ws.parent_workspace_id) fail(409, 'A sub-account cannot be an agency.', 'conflict');
  if (!planAllowsAgency(ws.plan)) fail(402, 'Agency mode needs the Agency plan.', 'plan_required');
  await q('UPDATE workspaces SET is_agency = 1 WHERE id = ?', [ws.id]);
  return { ok: true };
}

/** A sub-account of THIS agency, or an AgencyError that looks the same whether it is missing or belongs to someone else. */
export async function ownSub(agencyId, subId) {
  const id = positiveInt(subId, 'Sub-account');
  const sub = await one('SELECT id, name, slug, plan, is_agency, parent_workspace_id, created_at, agency_owned FROM workspaces WHERE id = ? AND parent_workspace_id = ?', [id, Number(agencyId)]);
  if (!sub) fail(404, 'Sub-account not found.', 'not_found');
  return sub;
}

// ---------------------------------------------------------------------------------------------------------------- brand

const brandCache = new Map();
const BRAND_TTL_MS = 60_000;
export function clearBrandCache() { brandCache.clear(); }

export function brandCss(brand) {
  if (!brand) return '';
  const rules = [];
  if (/^#[0-9a-f]{6}$/i.test(brand.primary_color || '')) rules.push(`--accent:${brand.primary_color}`);
  if (/^#[0-9a-f]{6}$/i.test(brand.accent_color || '')) rules.push(`--brand-2:${brand.accent_color}`);
  return rules.length ? `:root{${rules.join(';')}}` : '';
}

/** The brand a workspace shows: its own when it is an agency, else its parent agency's. Cached for a minute. */
export async function brandFor(workspaceId) {
  const id = Number(workspaceId);
  if (config.agencySelfServe) {
    const row = await one('SELECT b.workspace_id FROM workspaces w JOIN agency_brand b ON b.workspace_id=COALESCE(w.parent_workspace_id,w.id) WHERE w.id=?', [id]);
    if (!row || !Number((await (await import('./self-serve.js')).agencyAccess(row.workspace_id))?.is_agency)) return null;
    return getBrand(row.workspace_id);
  }
  const hit = brandCache.get(id);
  if (hit && hit.at > Date.now()) return hit.value;
  const row = await one('SELECT b.brand_name, b.logo_url, b.primary_color, b.accent_color, b.support_email, b.hide_powered_by FROM workspaces w JOIN agency_brand b ON b.workspace_id = COALESCE(w.parent_workspace_id, w.id) WHERE w.id = ?', [id]);
  const value = row && (row.brand_name || row.logo_url || row.primary_color || row.accent_color) ? row : null;
  brandCache.set(id, { at: Date.now() + BRAND_TTL_MS, value });
  return value;
}

/** The brand served on a verified white-label domain (the Host header), for pages with no session. */
export async function brandForHost(host) {
  const h = String(host || '').toLowerCase().split(':')[0];
  if (!h || h.length > 190 || h === new URL(config.appUrl || 'http://localhost').hostname) return null;
  if (config.agencySelfServe) {
    const binding = await one(`SELECT d.workspace_id FROM workspace_domains d
      JOIN workspaces w ON w.id=d.workspace_id AND w.is_agency=1
      WHERE d.domain=? AND d.purpose='app' AND d.verified_at IS NOT NULL`, [h]);
    if (!binding || !Number((await (await import('./self-serve.js')).agencyAccess(binding.workspace_id))?.is_agency)) return null;
    return one(`SELECT b.brand_name,b.logo_url,b.primary_color,b.accent_color,b.support_email,b.hide_powered_by
      FROM workspace_domains d JOIN agency_brand b ON b.workspace_id=d.workspace_id
      WHERE d.workspace_id=? AND d.domain=? AND d.purpose='app' AND d.verified_at IS NOT NULL`,[binding.workspace_id,h]);
  }
  const hit = brandCache.get(`h:${h}`);
  if (hit && hit.at > Date.now()) return hit.value;
  const row = await one("SELECT b.brand_name, b.logo_url, b.primary_color, b.accent_color, b.support_email, b.hide_powered_by FROM workspace_domains d JOIN agency_brand b ON b.workspace_id = d.workspace_id WHERE d.domain = ? AND d.purpose = 'app' AND d.verified_at IS NOT NULL", [h]);
  brandCache.set(`h:${h}`, { at: Date.now() + BRAND_TTL_MS, value: row || null });
  return row || null;
}

export async function getBrand(agencyId) {
  return (await one('SELECT brand_name, logo_url, primary_color, accent_color, support_email, hide_powered_by FROM agency_brand WHERE workspace_id = ?', [Number(agencyId)]))
    || { brand_name: '', logo_url: '', primary_color: '', accent_color: '', support_email: '', hide_powered_by: 0 };
}

export async function saveBrand(agencyId, userId, input) {
  const v = {
    brand_name: cleanText(input.brand_name, 60),
    logo_url: safeUrl(input.logo_url, { label: 'Logo URL' }),
    primary_color: hexColor(input.primary_color, { label: 'Primary colour' }),
    accent_color: hexColor(input.accent_color, { label: 'Accent colour' }),
    support_email: cleanText(input.support_email, 191),
    hide_powered_by: input.hide_powered_by === true || input.hide_powered_by === '1' || input.hide_powered_by === 1 ? 1 : 0,
  };
  if (v.support_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.support_email)) fail(400, 'Support email is not valid.');
  await q('INSERT INTO agency_brand (workspace_id, brand_name, logo_url, primary_color, accent_color, support_email, hide_powered_by, updated_by) VALUES (?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE brand_name = VALUES(brand_name), logo_url = VALUES(logo_url), primary_color = VALUES(primary_color), accent_color = VALUES(accent_color), support_email = VALUES(support_email), hide_powered_by = VALUES(hide_powered_by), updated_by = VALUES(updated_by)',
    [Number(agencyId), v.brand_name, v.logo_url, v.primary_color, v.accent_color, v.support_email, v.hide_powered_by, userId || null]);
  clearBrandCache();
  return v;
}

// ---------------------------------------------------------------------------------------------------------------- domains

export const VERIFY_PREFIX = '_rankhub-verify.';
const PURPOSES = ['app', 'site', 'email'];

export async function listDomains(workspaceId) {
  return q('SELECT id, domain, purpose, verify_token, verified_at, last_check_at, last_check_note, created_at FROM workspace_domains WHERE workspace_id = ? ORDER BY id DESC LIMIT 100', [Number(workspaceId)]);
}

export async function addDomain(workspaceId, userId, { domain, purpose = 'app' }) {
  const host = hostname(domain, { blocked: [new URL(config.appUrl || 'http://localhost').hostname] });
  if (!PURPOSES.includes(purpose)) fail(400, 'Purpose must be app, site or email.');
  const token = crypto.randomBytes(16).toString('hex');
  // The unique key on domain is the cross-workspace check: one address belongs to one workspace.
  const r = await q('INSERT INTO workspace_domains (workspace_id, domain, purpose, verify_token, created_by) VALUES (?,?,?,?,?)', [Number(workspaceId), host, purpose, token, userId || null])
    .catch((e) => (e.code === 'ER_DUP_ENTRY' ? fail(409, 'That domain is already connected to a workspace.', 'conflict') : Promise.reject(e)));
  return { id: r.insertId, domain: host, purpose, verify_token: token, record: { type: 'TXT', name: `${VERIFY_PREFIX}${host}`, value: token } };
}

/** Looks the TXT record up. verified_at is set only when the exact token is published; nothing else marks a domain verified. */
export async function verifyDomain(workspaceId, domainId) {
  const row = await one('SELECT id, domain, verify_token, verified_at FROM workspace_domains WHERE id = ? AND workspace_id = ?', [positiveInt(domainId, 'Domain'), Number(workspaceId)]);
  if (!row) fail(404, 'Domain not found.', 'not_found');
  let values = []; let note = '';
  try { values = (await deps.resolveTxt(`${VERIFY_PREFIX}${row.domain}`)).map((chunks) => chunks.join('')); }
  catch (e) { note = e.code === 'ENOTFOUND' || e.code === 'ENODATA' ? 'No TXT record found yet.' : `DNS lookup failed (${e.code || 'error'}).`; }
  const ok = values.some((v) => v.trim() === row.verify_token);
  if (!ok && !note) note = 'A TXT record exists but does not carry the token.';
  await q('UPDATE workspace_domains SET last_check_at = NOW(), last_check_note = ?, verified_at = CASE WHEN ? THEN COALESCE(verified_at, NOW()) ELSE NULL END WHERE id = ? AND workspace_id = ?', [ok ? 'Verified.' : note.slice(0, 190), ok ? 1 : 0, row.id, Number(workspaceId)]);
  clearBrandCache();
  return { verified: ok, note: ok ? 'Verified.' : note };
}

export async function removeDomain(workspaceId, domainId) {
  const r = await q('DELETE FROM workspace_domains WHERE id = ? AND workspace_id = ?', [positiveInt(domainId, 'Domain'), Number(workspaceId)]);
  clearBrandCache();
  return r.affectedRows > 0;
}

// ---------------------------------------------------------------------------------------------------------------- sub-accounts

/// W10.1 D-A6-051: the list can be filtered and sorted. Filters are optional and all scoped to this agency's children:
//   plan_id (an agency plan id, or 'none'), status ('active' | 'canceled' | 'none'), active_days (activity in the last N days),
//   idle_days (no activity in the last N days, or never), sort (name | plan | created | activity), dir (asc | desc).
// With config.crm.agencyOps off the query is exactly the one on main: no filters, no agency_owned, no last_activity.
// With it on, last_activity is selected only when the request sorts or filters by activity (it is an extra subquery over crm_activity).
const lastAct = '(SELECT MAX(a.created_at) FROM crm_activity a WHERE a.workspace_id = w.id)';
const SORTS = { name: 'w.name', plan: 'p.name', created: 'w.created_at', activity: lastAct };
export async function listSubAccounts(agencyId, filters = {}) {
  const aid = Number(agencyId);
  if (!config.crm?.agencyOps) {
    return q(`SELECT w.id, w.name, w.slug, w.plan, w.created_at, s.status AS saas_status, s.special_price_cents, p.name AS plan_name, p.id AS saas_plan_id,
      (SELECT COUNT(*) FROM workspace_members m WHERE m.workspace_id = w.id AND NOT EXISTS (SELECT 1 FROM workspace_members a WHERE a.user_id = m.user_id AND a.workspace_id = w.parent_workspace_id)) AS users
    FROM workspaces w
    LEFT JOIN saas_subscriptions s ON s.sub_workspace_id = w.id AND s.workspace_id = ?
    LEFT JOIN saas_plans p ON p.id = s.plan_id AND p.workspace_id = ?
    WHERE w.parent_workspace_id = ? ORDER BY w.name LIMIT 500`, [aid, aid, aid]);
  }
  const where = ['w.parent_workspace_id = ?']; const args = [aid, aid, aid];
  const planId = filters.plan_id === undefined || filters.plan_id === '' ? null : filters.plan_id;
  if (planId === 'none') where.push('s.plan_id IS NULL');
  else if (planId !== null) { where.push('s.plan_id = ?'); args.push(positiveInt(planId, 'Plan')); }
  if (filters.status) {
    if (!['active', 'canceled', 'none'].includes(filters.status)) fail(400, 'Status must be active, canceled or none.');
    if (filters.status === 'none') where.push('s.status IS NULL');
    else { where.push('s.status = ?'); args.push(filters.status); }
  }
  const activeDays = filters.active_days ? positiveInt(filters.active_days, 'Active days') : 0;
  const idleDays = filters.idle_days ? positiveInt(filters.idle_days, 'Idle days') : 0;
  if (activeDays) { where.push(`${lastAct} >= DATE_SUB(NOW(), INTERVAL ? DAY)`); args.push(activeDays); }
  if (idleDays) { where.push(`(${lastAct} IS NULL OR ${lastAct} < DATE_SUB(NOW(), INTERVAL ? DAY))`); args.push(idleDays); }
  const sortKey = SORTS[filters.sort] || SORTS.name;
  const dir = filters.dir === 'desc' ? 'DESC' : 'ASC';
  const needsActivity = !!(activeDays || idleDays || filters.sort === 'activity');
  const activityCol = needsActivity ? `, ${lastAct} AS last_activity` : '';
  return q(`SELECT w.id, w.name, w.slug, w.plan, w.created_at, w.agency_owned, s.status AS saas_status, s.special_price_cents, p.name AS plan_name, p.id AS saas_plan_id${activityCol},
      (SELECT COUNT(*) FROM workspace_members m WHERE m.workspace_id = w.id AND NOT EXISTS (SELECT 1 FROM workspace_members a WHERE a.user_id = m.user_id AND a.workspace_id = w.parent_workspace_id)) AS users
    FROM workspaces w
    LEFT JOIN saas_subscriptions s ON s.sub_workspace_id = w.id AND s.workspace_id = ?
    LEFT JOIN saas_plans p ON p.id = s.plan_id AND p.workspace_id = ?
    WHERE ${where.join(' AND ')} ORDER BY ${sortKey} ${dir}, w.name ASC LIMIT 500`, args);
}

function slugFor(name) {
  const base = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'ws';
  return `${base}-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * Creates a sub-account under an agency. `load` is injected by the caller (src/agency/snapshots.js) so this file does not
 * import it (it imports this one for permissions). Plan, snapshot and affiliate must all belong to the same agency.
 */
export async function createSubAccount(agency, actor, input, { loadSnapshot = null, requestId = null, recordReferral = null, mailer } = {}) {
  const name = cleanText(input.name, 191, { required: true, label: 'Name' });
  const domain = hostname(input.domain, { label: 'Business website' });
  const ownerEmail = cleanText(input.owner_email, 191).toLowerCase();
  if (ownerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ownerEmail)) fail(400, 'Owner email is not valid.');
  const planId = input.plan_id ? positiveInt(input.plan_id, 'Plan') : null;
  const requestHash = requestId ? sha256(requestId) : null;
  const payloadHash = requestId ? sha256(JSON.stringify([name, domain, planId])) : null;
  const conn = await getPool().getConnection();
  let wsId; let projectId; let snapshotId; let subscription = null;
  try {
    await conn.beginTransaction();
    // Serialize all new clients with intake changes and simultaneous browser or API retries.
    const [[parent]] = await conn.query('SELECT plan FROM workspaces WHERE id=? AND is_agency=1 AND parent_workspace_id IS NULL AND delete_requested_at IS NULL FOR UPDATE', [agency.id]);
    if (!parent || !planAllowsAgency(parent.plan)) fail(402, 'New client accounts require an active agency plan.', 'plan_required');
    if (requestHash) {
      const [[prior]] = await conn.query(`SELECT p.payload_hash,p.sub_workspace_id,p.project_id,w.id,w.name
        FROM agency_provisions p LEFT JOIN workspaces w ON w.id=p.sub_workspace_id AND w.parent_workspace_id=p.workspace_id
        WHERE p.workspace_id=? AND p.request_hash=?`, [agency.id, requestHash]);
      if (prior) {
        if (!prior.id || prior.payload_hash !== payloadHash) fail(409, 'Use a new request ID for this client.', 'request_conflict');
        await conn.commit();
        return { id: prior.id, project_id: prior.project_id, name: prior.name, replayed: true };
      }
    }
    const [[intake]] = await conn.query('SELECT paused FROM agency_intake WHERE workspace_id=?', [agency.id]);
    if (intake?.paused) fail(409, 'New client accounts are paused. An owner can reopen intake in Agency setup.', 'intake_paused');
    if (parent.plan === 'agency') {
      const [[count]] = await conn.query('SELECT COUNT(*) AS n FROM workspaces WHERE parent_workspace_id=?', [agency.id]);
      if (Number(count.n) >= TRUE_PLAN_BUNDLE.agency.max_child_workspaces) fail(409, 'The client account limit for this plan has been reached.', 'client_limit');
    }
    const plan = planId ? (await conn.query('SELECT id, base_plan, apps, snapshot_id, active, price_cents, interval_months FROM saas_plans WHERE id=? AND workspace_id=? FOR UPDATE', [planId, agency.id]))[0][0] : null;
    if (planId && (!plan || !plan.active)) fail(404, 'Plan not found.', 'not_found');
    snapshotId = input.snapshot_id ? positiveInt(input.snapshot_id, 'Snapshot') : (plan?.snapshot_id ? Number(plan.snapshot_id) : null);
    if (requestHash) {
      const [[brand]] = await conn.query('SELECT brand_name FROM agency_brand WHERE workspace_id=?', [agency.id]);
      if (!brand?.brand_name) fail(409, 'Save a brand name before opening client accounts through setup.', 'brand_required');
    }
    const base = plan ? plan.base_plan : 'free';
    if (!['free', 'pro'].includes(base)) fail(400, 'A plan can only sit on the free or pro base plan.');
    const [ws] = await conn.query('INSERT INTO workspaces (name, slug, plan, parent_workspace_id) VALUES (?,?,?,?)', [name, slugFor(name), base, agency.id]);
    wsId = ws.insertId;
    const apps = plan ? String(plan.apps).split(',').filter((a) => APP_KEYS.includes(a)) : PLANS[base].apps;
    await setWorkspaceApps(wsId, apps, plan ? { status: 'active', source: 'billing', provider: 'agency' } : { status: 'active', source: 'billing' }, conn);
    const [pr] = await conn.query('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [wsId, name, domain]);
    projectId = pr.insertId;
    await conn.query('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [actor.id, wsId, 'admin']);
    if (plan) {
      // Initial subscription and grants commit together. A failure cannot leave paid access without a plan.
      const monthly = Math.round(Number(plan.price_cents || 0) / Math.max(1, Number(plan.interval_months)));
      await conn.query("INSERT INTO saas_subscriptions (workspace_id, sub_workspace_id, plan_id, status) VALUES (?,?,?,'active')", [agency.id, wsId, plan.id]);
      await conn.query("INSERT INTO saas_events (workspace_id, sub_workspace_id, kind, plan_id, monthly_cents, created_by) VALUES (?,?,'start',?,?,?)", [agency.id, wsId, plan.id, monthly, actor.id]);
      subscription = { ok: true, plan_id: plan.id, monthly_cents: monthly };
    }
    if (requestHash) await conn.query('INSERT INTO agency_provisions (workspace_id,request_hash,payload_hash,sub_workspace_id,project_id,created_by) VALUES (?,?,?,?,?,?)', [agency.id, requestHash, payloadHash, wsId, projectId, actor.id]);
    await conn.query("INSERT INTO crm_activity (workspace_id,project_id,actor_id,action,entity_id,detail) VALUES (?,0,?,'agency.sub.create',?,?)", [agency.id, actor.id, wsId, 'Created ' + name]);
    await conn.commit();
  } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally { conn.release(); }
  const out = { id: wsId, project_id: projectId, name, snapshot: null, plan: subscription, invite: null };
  if (input.affiliate_id && recordReferral) await recordReferral(agency.id, wsId, positiveInt(input.affiliate_id, 'Affiliate'));
  if (snapshotId && loadSnapshot) {
    try { out.snapshot = await loadSnapshot(agency, actor, snapshotId, { workspaceId: wsId, projectId }, { via: 'agency' }); }
    catch (e) { out.snapshot = { ok: false, error: e.message }; }
  }
  if (ownerEmail) {
    const r = await deps.createInvitation({ workspaceId: wsId, invitedBy: actor.id, email: ownerEmail, role: 'owner' }, { ...(mailer ? { mailer } : {}), allowOwner: true, agencyId: agency.id }).catch((e) => ({ ok: false, error: e.message }));
    out.invite = r.ok === false ? { ok: false, error: r.error } : { ok: true };
  }
  return out;
}

/** The agency's own staff: members of the agency workspace. They are the only people who can be granted into a sub-account. */
export async function listStaff(agencyId) {
  return q('SELECT u.id, u.email, u.name, m.role FROM workspace_members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.deactivated_at IS NULL ORDER BY u.email LIMIT 200', [Number(agencyId)]);
}

export async function subStaffAccess(agencyId, subId) {
  await ownSub(agencyId, subId);
  return q('SELECT u.id, u.email, m.role FROM workspace_members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND EXISTS (SELECT 1 FROM workspace_members a WHERE a.user_id = m.user_id AND a.workspace_id = ?) ORDER BY u.email', [Number(subId), Number(agencyId)]);
}

const STAFF_ROLES = ['admin', 'member', 'viewer'];
export async function setStaffAccess(agencyId, subId, userId, action, role = 'member') {
  const sub = await ownSub(agencyId, subId);
  const uid = positiveInt(userId, 'User');
  const staff = await one('SELECT m.role FROM workspace_members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND m.user_id = ? AND u.deactivated_at IS NULL', [Number(agencyId), uid]);
  if (!staff) fail(404, 'That person is not on the agency team.', 'not_found');
  if (action === 'grant') {
    if (!STAFF_ROLES.includes(role)) fail(400, 'Role must be admin, member or viewer.');
    await q('INSERT INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?) ON DUPLICATE KEY UPDATE role = VALUES(role)', [uid, sub.id, role]);
    return { ok: true, role };
  }
  if (action === 'revoke') { await removeStaffFrom(sub.id, Number(agencyId), [uid]); return { ok: true }; }
  return fail(400, 'Action must be grant or revoke.');
}

// Removes agency staff from a sub-account. A person currently working inside it is moved back to the agency first, so no
// login is left active in a workspace it is no longer a member of.
async function removeStaffFrom(subId, agencyId, userIds, conn = null) {
  const run = conn ? (sql, v) => conn.query(sql, v).then(([r]) => r) : q;
  for (const uid of userIds) {
    const home = await run('SELECT role FROM workspace_members WHERE user_id = ? AND workspace_id = ?', [uid, agencyId]);
    if (home[0]) await run('UPDATE users SET workspace_id = ?, role = ?, session_version = session_version + 1 WHERE id = ? AND workspace_id = ?', [agencyId, home[0].role, uid, subId]);
    await run('DELETE FROM workspace_members WHERE user_id = ? AND workspace_id = ?', [uid, subId]);
  }
}

// ---------------------------------------------------------------------------------------------------------------- eject / transfer

// An account leaving an agency (eject or transfer) loses what the agency's plan gave it: base plan back to free, apps back to
// the free set. Its data is untouched. Runs inside the caller's transaction.
async function dropAgencyEntitlements(conn, subId) {
  await conn.query("UPDATE workspace_invitations SET revoked_at=NOW() WHERE workspace_id=? AND role='owner' AND accepted_at IS NULL AND revoked_at IS NULL", [subId]);
  const keep = PLANS.free.apps.filter((a) => APP_KEYS.includes(a));
  await setWorkspaceApps(subId, keep, { status: 'active', source: 'legacy' }, conn);
  const drop = APP_KEYS.filter((a) => !keep.includes(a));
  await setWorkspaceApps(subId, drop, { status: 'canceled', source: 'legacy' }, conn);
  await conn.query("UPDATE workspaces SET plan = 'free' WHERE id = ?", [subId]);
}

/** Detaches a sub-account: it keeps its data and its own users and becomes a stand-alone workspace. Agency staff lose access. */
export async function ejectSub(agencyId, subId) {
  const sub = await ownSub(agencyId, subId);
  if (Number(sub.agency_owned)) fail(409, 'This account is kept by the agency and cannot be detached.', 'agency_owned');
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const [[current]] = await conn.query('SELECT id FROM workspaces WHERE id=? AND parent_workspace_id=? AND agency_owned=0 FOR UPDATE', [sub.id, Number(agencyId)]);
    if (!current) fail(409, 'Account ownership changed. Reload before detaching.', 'conflict');
    const [staff] = await conn.query('SELECT m.user_id FROM workspace_members m WHERE m.workspace_id = ? AND EXISTS (SELECT 1 FROM workspace_members a WHERE a.user_id = m.user_id AND a.workspace_id = ?)', [sub.id, Number(agencyId)]);
    await removeStaffFrom(sub.id, Number(agencyId), staff.map((r) => r.user_id), conn);
    await conn.query("UPDATE saas_subscriptions SET status = 'canceled', canceled_at = NOW() WHERE sub_workspace_id = ? AND workspace_id = ? AND status <> 'canceled'", [sub.id, Number(agencyId)]);
    await dropAgencyEntitlements(conn, sub.id);
    await conn.query('UPDATE workspaces SET parent_workspace_id = NULL WHERE id = ? AND parent_workspace_id = ?', [sub.id, Number(agencyId)]);
    await conn.commit();
  } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally { conn.release(); }
  clearBrandCache();
  return { ok: true };
}

/** Offers a sub-account to another agency. The token goes to the receiving agency's owner out of band; only its hash is stored. */
export async function offerTransfer(agencyId, userId, subId, toAgencyId) {
  const sub = await ownSub(agencyId, subId);
  if (Number(sub.agency_owned)) fail(409, 'This account is kept by the agency and cannot be transferred.', 'agency_owned');
  const to = await one('SELECT id, is_agency FROM workspaces WHERE id = ?', [positiveInt(toAgencyId, 'Receiving agency')]);
  if (!to || !Number(to.is_agency) || to.id === Number(agencyId)) fail(404, 'Receiving agency not found.', 'not_found');
  const token = randomToken(`rhx_${Number(agencyId)}.`, 32);
  await q("UPDATE agency_transfers SET status = 'canceled', resolved_at = NOW() WHERE sub_workspace_id = ? AND workspace_id = ? AND status = 'offered'", [sub.id, Number(agencyId)]);
  await q('INSERT INTO agency_transfers (sub_workspace_id, workspace_id, to_agency_id, token_hash, offered_by, expires_at) VALUES (?,?,?,?,?, DATE_ADD(NOW(), INTERVAL 7 DAY))', [sub.id, Number(agencyId), to.id, sha256(token), userId || null]);
  return { token };
}

/**
 * W10.1 D-A6-057: one transfer request for several sub-accounts. Every account is checked first (all must be this agency's and
 * none agency-owned), so a bad id refuses the whole request and nothing is offered. Each account gets its own row, all sharing
 * one batch token (only its hash is stored); the receiving owner accepts or rejects the batch with that one token.
 */
export async function offerTransferBatch(agencyId, userId, subIds, toAgencyId) {
  const ids = [...new Set((Array.isArray(subIds) ? subIds : String(subIds || '').split(',')).map((v) => String(v).trim()).filter(Boolean))];
  if (!ids.length) fail(400, 'Choose at least one sub-account.', 'invalid');
  if (ids.length > 50) fail(400, 'A transfer can carry at most 50 sub-accounts.', 'invalid');
  const subs = [];
  for (const id of ids) {
    const sub = await ownSub(agencyId, id);
    if (Number(sub.agency_owned)) fail(409, `${sub.name} is kept by the agency and cannot be transferred.`, 'agency_owned');
    subs.push(sub);
  }
  const to = await one('SELECT id, is_agency FROM workspaces WHERE id = ?', [positiveInt(toAgencyId, 'Receiving agency')]);
  if (!to || !Number(to.is_agency) || to.id === Number(agencyId)) fail(404, 'Receiving agency not found.', 'not_found');
  const token = randomToken(`rhx_${Number(agencyId)}.`, 32);
  const batchHash = sha256(token);
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    for (const sub of subs) {
      await conn.query("UPDATE agency_transfers SET status = 'canceled', resolved_at = NOW() WHERE sub_workspace_id = ? AND workspace_id = ? AND status = 'offered'", [sub.id, Number(agencyId)]);
      await conn.query('INSERT INTO agency_transfers (sub_workspace_id, workspace_id, to_agency_id, token_hash, batch_token_hash, offered_by, expires_at) VALUES (?,?,?,?,?,?, DATE_ADD(NOW(), INTERVAL 7 DAY))',
        [sub.id, Number(agencyId), to.id, sha256(`${token}#${sub.id}`), batchHash, userId || null]);
    }
    await conn.commit();
  } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally { conn.release(); }
  return { token, count: subs.length, names: subs.map((s) => s.name) };
}

/**
 * Moves one offered sub-account to the receiving agency. Shared by the single and the batch accept.
 * Runs inside the caller's transaction. Returns { ok: true } or { ok: false, reason } and changes nothing when refused:
 * 'gone' (no longer this agency's child) or 'agency_owned' (the sending agency kept it after the offer was made).
 */
async function applyTransferRow(conn, offer, receiver, actor) {
  const [subs] = await conn.query('SELECT id, name, agency_owned FROM workspaces WHERE id = ? AND parent_workspace_id = ? FOR UPDATE', [offer.sub_workspace_id, offer.workspace_id]);
  if (!subs[0]) return { ok: false, reason: 'gone', name: '' };
  if (Number(subs[0].agency_owned)) return { ok: false, reason: 'agency_owned', name: subs[0].name };
  const [staff] = await conn.query('SELECT m.user_id FROM workspace_members m WHERE m.workspace_id = ? AND EXISTS (SELECT 1 FROM workspace_members a WHERE a.user_id = m.user_id AND a.workspace_id = ?)', [offer.sub_workspace_id, offer.workspace_id]);
  await removeStaffFrom(offer.sub_workspace_id, offer.workspace_id, staff.map((r) => r.user_id), conn);
  await conn.query("UPDATE saas_subscriptions SET status = 'canceled', canceled_at = NOW() WHERE sub_workspace_id = ? AND workspace_id = ? AND status <> 'canceled'", [offer.sub_workspace_id, offer.workspace_id]);
  await dropAgencyEntitlements(conn, offer.sub_workspace_id);
  await conn.query('UPDATE workspaces SET parent_workspace_id = ? WHERE id = ?', [receiver.id, offer.sub_workspace_id]);
  await conn.query('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [actor.id, offer.sub_workspace_id, 'admin']);
  await conn.query("UPDATE agency_transfers SET status = 'accepted', resolved_at = NOW() WHERE id = ? AND workspace_id = ?", [offer.id, offer.workspace_id]);
  return { ok: true, name: subs[0].name };
}

// The offered rows a token names: one row for a single offer, every row of the batch for a bulk offer. Scoped to the receiver.
async function offeredRowsFor(conn, receiver, token) {
  const t = String(token || '');
  const tm = /^rhx_(\d{1,12})\.[A-Za-z0-9_-]{43}$/.exec(t);
  if (!tm) return { agencyId: null, rows: [] };
  const [rows] = await conn.query("SELECT * FROM agency_transfers WHERE workspace_id = ? AND (token_hash = ? OR batch_token_hash = ?) AND to_agency_id = ? AND status = 'offered' AND expires_at > NOW() FOR UPDATE",
    [Number(tm[1]), sha256(t), sha256(t), receiver.id]);
  return { agencyId: Number(tm[1]), rows };
}

/**
 * W10.1 two-step accept, step one: what the code would move, with names only and what happens on accept. Changes nothing.
 * Refuses the same way accept does for a code that is not live. Accounts the sender has since kept are left out of the list.
 */
export async function previewTransfer(receiver, token) {
  const conn = await getPool().getConnection();
  let rows;
  try { ({ rows } = await offeredRowsFor(conn, receiver, token)); } finally { conn.release(); }
  if (!rows.length) return fail(404, 'This transfer is not available.', 'not_found');
  {
    const names = []; const kept = [];
    for (const offer of rows) {
      const [s] = await q('SELECT name, agency_owned FROM workspaces WHERE id = ? AND parent_workspace_id = ?', [offer.sub_workspace_id, offer.workspace_id]);
      if (!s) continue;
      if (Number(s.agency_owned)) kept.push(s.name); else names.push(s.name);
    }
    return {
      count: names.length, names, kept,
      effects: [
        'The sending agency\'s staff lose access to these accounts.',
        'Their plan records are cancelled and their apps go back to the free set. Their data is kept.',
        'You become their admin.',
      ],
    };
  }
}

/**
 * The receiving agency's owner accepts. The token AND the receiving agency's session must both match. A batch token moves every
 * account it names. An account the sender marked agency-owned after the offer is skipped, with its name and reason, and nothing
 * moves for it.
 */
export async function acceptTransfer(receiver, actor, token) {
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const { rows } = await offeredRowsFor(conn, receiver, token);
    if (!rows.length) { await conn.rollback(); return fail(404, 'This transfer is not available.', 'not_found'); }
    const moved = []; const skipped = [];
    for (const offer of rows) {
      const r = await applyTransferRow(conn, offer, receiver, actor);
      if (r.ok) { moved.push({ id: offer.sub_workspace_id, name: r.name }); continue; }
      skipped.push({ id: offer.sub_workspace_id, name: r.name, reason: r.reason });
      await conn.query("UPDATE agency_transfers SET status = 'canceled', resolved_at = NOW() WHERE id = ? AND workspace_id = ?", [offer.id, offer.workspace_id]);
    }
    if (!moved.length) {
      await conn.rollback();
      if (skipped.some((s) => s.reason === 'agency_owned')) fail(409, `${skipped.map((s) => s.name).join(', ')} ${skipped.length === 1 ? 'was' : 'were'} kept by the sending agency after the offer. Nothing moved.`, 'agency_owned');
      return fail(404, 'This transfer is not available.', 'not_found');
    }
    await conn.commit();
    clearBrandCache();
    return { ok: true, sub_workspace_id: moved[0].id, moved: moved.map((m) => m.id), moved_names: moved.map((m) => m.name), skipped };
  } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally { conn.release(); }
}

/** W10.1 D-A6-057: the receiving agency's owner rejects a single or a batch offer. Nothing moves; the rows are closed. */
export async function rejectTransfer(receiver, token) {
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const { rows } = await offeredRowsFor(conn, receiver, token);
    if (!rows.length) { await conn.rollback(); return fail(404, 'This transfer is not available.', 'not_found'); }
    await conn.query("UPDATE agency_transfers SET status = 'rejected', resolved_at = NOW() WHERE workspace_id = ? AND id IN (?) AND status = 'offered'", [rows[0].workspace_id, rows.map((r) => r.id)]);
    await conn.commit();
    return { ok: true, rejected: rows.length };
  } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally { conn.release(); }
}

// ---------------------------------------------------------------------------------------------------------------- reporting

/**
 * One row per sub-account: counts only (people, contacts, open opportunities, appointments in the last 30 days, last
 * activity). No contact names, no message text, no money. Each count is a single grouped query scoped to the child ids.
 */
export async function locationReport(agencyId) {
  const subs = await q('SELECT id, name FROM workspaces WHERE parent_workspace_id = ? ORDER BY name LIMIT 500', [Number(agencyId)]);
  if (!subs.length) return [];
  const ids = subs.map((s) => s.id);
  const grouped = async (sql) => new Map((await q(sql, [ids])).map((r) => [Number(r.workspace_id), Number(r.n)]));
  const [contacts, opps, appts, users, activity] = await Promise.all([
    grouped('SELECT workspace_id, COUNT(*) AS n FROM crm_contacts WHERE workspace_id IN (?) GROUP BY workspace_id'),
    grouped("SELECT o.workspace_id, COUNT(*) AS n FROM crm_opportunities o JOIN crm_stages s ON s.id = o.stage_id AND s.workspace_id = o.workspace_id WHERE o.workspace_id IN (?) AND s.kind = 'open' GROUP BY o.workspace_id"),
    grouped('SELECT workspace_id, COUNT(*) AS n FROM crm_appointments WHERE workspace_id IN (?) AND created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY) GROUP BY workspace_id'),
    grouped('SELECT workspace_id, COUNT(*) AS n FROM workspace_members WHERE workspace_id IN (?) GROUP BY workspace_id'),
    q('SELECT workspace_id, MAX(created_at) AS at FROM crm_activity WHERE workspace_id IN (?) GROUP BY workspace_id', [ids]).then((rows) => new Map(rows.map((r) => [Number(r.workspace_id), r.at]))).catch(() => new Map()),
  ]);
  const rows = subs.map((s) => ({ id: s.id, name: s.name, contacts: contacts.get(s.id) || 0, open_opportunities: opps.get(s.id) || 0, appointments_30d: appts.get(s.id) || 0, members: users.get(s.id) || 0, last_activity: activity.get(s.id) || null }));
  if (config.crm?.agencyRollupTotals) await addRollupTotals(rows, ids); // GHL parity lane D GHL-382
  return rows;
}

/**
 * GHL parity lane D GHL-382 (CRM_AGENCY_ROLLUP_TOTALS): review and ad totals per sub-account for the last 30 days, from rows the
 * accounts already hold (own reviews, Google reviews fetched on Local, the synced ad cache). Counts only, like the rest of this
 * report: no ad spend, no review text, nothing from a provider at render time. Every query names the agency's own child accounts.
 */
async function addRollupTotals(rows, ids) {
  if (!rows.length) return;
  const since = new Date(Date.now() - 30 * 86400000);
  const day = since.toISOString().slice(0, 10);
  const own = new Map((await q('SELECT workspace_id, COUNT(*) AS n, COALESCE(SUM(rating),0) AS s FROM crm_reviews WHERE workspace_id IN (?) AND reviewed_at >= ? GROUP BY workspace_id', [ids, day])).map((r) => [Number(r.workspace_id), r]));
  const { GOOGLE_STARS } = await import('../crm/reputation.js');
  const google = new Map((await q(`SELECT p.workspace_id, COUNT(*) AS n, COALESCE(SUM(x.stars),0) AS s FROM (SELECT project_id, ${GOOGLE_STARS} AS stars FROM reviews WHERE rating IS NOT NULL AND review_time >= ? AND project_id IN (SELECT id FROM projects WHERE workspace_id IN (?))) x JOIN projects p ON p.id = x.project_id GROUP BY p.workspace_id`, [since, ids]).catch(() => [])).map((r) => [Number(r.workspace_id), r]));
  const ads = new Map((await q('SELECT workspace_id, COALESCE(SUM(clicks),0) AS clicks, COALESCE(SUM(conversions),0) AS conversions, COUNT(DISTINCT CONCAT(provider, \':\', campaign_id)) AS campaigns FROM crm_ad_stats WHERE workspace_id IN (?) AND day >= ? GROUP BY workspace_id', [ids, day])).map((r) => [Number(r.workspace_id), r]));
  for (const row of rows) {
    const a = own.get(row.id); const g = google.get(row.id); const ad = ads.get(row.id);
    const nRev = Number(a?.n || 0) + Number(g?.n || 0);
    row.reviews_30d = nRev;
    row.rating_30d = nRev ? Math.round(((Number(a?.s || 0) + Number(g?.s || 0)) / nRev) * 100) / 100 : null;
    row.ad_campaigns_30d = Number(ad?.campaigns || 0);
    row.ad_clicks_30d = Number(ad?.clicks || 0);
    row.ad_conversions_30d = Math.round(Number(ad?.conversions || 0) * 100) / 100;
  }
}
/** The all-accounts line of the rolled-up report: sums of the counts, and the review average weighted by review count. */
export function rollupTotalsRow(rows) {
  const sum = (k) => rows.reduce((t, r) => t + Number(r[k] || 0), 0);
  const rated = rows.filter((r) => r.rating_30d != null && r.reviews_30d);
  const nRated = rated.reduce((t, r) => t + r.reviews_30d, 0);
  return {
    name: 'All accounts', members: sum('members'), contacts: sum('contacts'), open_opportunities: sum('open_opportunities'), appointments_30d: sum('appointments_30d'),
    reviews_30d: sum('reviews_30d'), rating_30d: nRated ? Math.round((rated.reduce((t, r) => t + r.rating_30d * r.reviews_30d, 0) / nRated) * 100) / 100 : null,
    ad_campaigns_30d: sum('ad_campaigns_30d'), ad_clicks_30d: sum('ad_clicks_30d'), ad_conversions_30d: Math.round(sum('ad_conversions_30d') * 100) / 100,
  };
}

export { AgencyError };
