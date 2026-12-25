// Agency operations (GHL parity W10.1: D-A6-042 setup checklist, D-A6-047 agency audit log, D-A6-066 agency-owned accounts).
// Every function takes the agency id from the caller's gated context (core.requireAgency), never from a request body, and
// every query is scoped to that agency and its own children. Everything here is behind config.crm.agencyOps (default off);
// the routes check the flag, these functions do not read it.
import { q, one } from '../db.js';
import { ownSub } from './core.js';
import { fail } from './util.js';

// ------------------------------------------------------------------------------------------------ D-A6-042 checklist

/** The five first-run steps for an agency. A step is done when the agency has the thing, read from the rows, never stored. */
export async function setupChecklist(agencyId) {
  const aid = Number(agencyId);
  const [brand, domain, plan, snapshot, client] = await Promise.all([
    one("SELECT COUNT(*) AS n FROM agency_brand WHERE workspace_id = ? AND (brand_name <> '' OR logo_url <> '' OR primary_color <> '' OR accent_color <> '')", [aid]),
    one('SELECT COUNT(*) AS n FROM workspace_domains WHERE workspace_id = ? AND verified_at IS NOT NULL', [aid]),
    one('SELECT COUNT(*) AS n FROM saas_plans WHERE workspace_id = ? AND active = 1', [aid]),
    one('SELECT COUNT(*) AS n FROM agency_snapshots WHERE workspace_id = ?', [aid]),
    one('SELECT COUNT(*) AS n FROM workspaces WHERE parent_workspace_id = ?', [aid]),
  ]);
  const steps = [
    { key: 'brand', label: 'Save your brand name, logo or colours', tab: 'brand', done: Number(brand?.n) > 0 },
    { key: 'domain', label: 'Connect and verify a domain', tab: 'brand', done: Number(domain?.n) > 0 },
    { key: 'plan', label: 'Create your first plan', tab: 'plans', done: Number(plan?.n) > 0 },
    { key: 'snapshot', label: 'Save your first setup snapshot', tab: 'snapshots', done: Number(snapshot?.n) > 0 },
    { key: 'client', label: 'Add your first client account', tab: 'sub-accounts', done: Number(client?.n) > 0 },
  ];
  return { steps, done: steps.filter((s) => s.done).length, total: steps.length };
}

// ------------------------------------------------------------------------------------------------ D-A6-066 agency-owned

/** Marks or unmarks one of this agency's sub-accounts as agency-owned. Owner only (the route enforces it). Nothing else changes. */
export async function setAgencyOwned(agencyId, subId, on) {
  const sub = await ownSub(agencyId, subId);
  const value = on ? 1 : 0;
  await q('UPDATE workspaces SET agency_owned = ? WHERE id = ? AND parent_workspace_id = ?', [value, sub.id, Number(agencyId)]);
  // An offer already out for this account is cancelled when it is marked, so it cannot move later.
  if (value) await q("UPDATE agency_transfers SET status = 'canceled', resolved_at = NOW() WHERE sub_workspace_id = ? AND workspace_id = ? AND status = 'offered'", [sub.id, Number(agencyId)]);
  return { ok: true, id: sub.id, agency_owned: value === 1, message: value ? `${sub.name} is now an agency-owned account. It cannot be transferred or detached.` : `${sub.name} is a normal client account again.` };
}

// ------------------------------------------------------------------------------------------------ D-A6-047 audit log

export const AUDIT_TYPES = ['account', 'plan', 'snapshot', 'transfer', 'security'];
const ACTION_FOR_TYPE = { account: "a.action LIKE 'agency.%'", security: "(a.action LIKE 'security.%' OR a.action LIKE 'field.member.%' OR a.action LIKE 'field.role.%')" };

/**
 * One list of what happened across the agency and its sub-accounts, newest first. It reads the existing records (CRM activity,
 * plan events, snapshot loads, transfers) and never copies customer data: CRM rows are read only for agency actions and member
 * or security events, never for records or messages. `type` narrows the list to one kind.
 */
export async function agencyAuditLog(agencyId, { type = '', limit = 200 } = {}) {
  const aid = Number(agencyId);
  const kind = AUDIT_TYPES.includes(type) ? type : '';
  const max = Math.min(Math.max(Number(limit) || 200, 1), 500);
  const rows = [];
  if (!kind || kind === 'account' || kind === 'security') {
    const kinds = kind ? [kind] : ['account', 'security'];
    const cond = kinds.map((k) => ACTION_FOR_TYPE[k]).join(' OR ');
    const act = await q(`SELECT a.workspace_id, a.actor_id, a.action, a.detail, a.created_at FROM crm_activity a
      WHERE ((a.workspace_id = ? AND a.action LIKE 'agency.%') OR (a.workspace_id IN (SELECT id FROM workspaces WHERE parent_workspace_id = ?) AND ${ACTION_FOR_TYPE.security}))
        AND (${cond}) ORDER BY a.created_at DESC, a.id DESC LIMIT ?`, [aid, aid, max]);
    // Member and security rows inside client accounts show the action only: their detail text is never shown to agency admins.
    for (const r of act) {
      const agencyRow = r.action.startsWith('agency.');
      rows.push({ at: r.created_at, kind: agencyRow ? 'account' : 'security', workspace_id: Number(r.workspace_id), actor_id: r.actor_id,
        text: agencyRow ? `${r.action}${r.detail ? `: ${r.detail}` : ''}` : r.action });
    }
  }
  if (!kind || kind === 'plan') {
    const ev = await q('SELECT sub_workspace_id, kind, plan_id, monthly_cents, created_by, created_at FROM saas_events WHERE workspace_id = ? ORDER BY created_at DESC, id DESC LIMIT ?', [aid, max]);
    for (const r of ev) rows.push({ at: r.created_at, kind: 'plan', workspace_id: Number(r.sub_workspace_id), actor_id: r.created_by, text: `Plan ${r.kind}${r.plan_id ? ` (plan ${r.plan_id})` : ''}, ${Number(r.monthly_cents || 0)} cents a month` });
  }
  if (!kind || kind === 'snapshot') {
    const ld = await q('SELECT snapshot_id, snapshot_version, target_workspace_id, via, loaded_by, created_at FROM agency_snapshot_loads WHERE workspace_id = ? ORDER BY created_at DESC, id DESC LIMIT ?', [aid, max]);
    for (const r of ld) rows.push({ at: r.created_at, kind: 'snapshot', workspace_id: Number(r.target_workspace_id), actor_id: r.loaded_by, text: `Snapshot ${r.snapshot_id} version ${r.snapshot_version} loaded (${r.via})` });
  }
  if (!kind || kind === 'transfer') {
    const tr = await q('SELECT sub_workspace_id, status, offered_by, created_at FROM agency_transfers WHERE workspace_id = ? ORDER BY created_at DESC, id DESC LIMIT ?', [aid, max]);
    for (const r of tr) rows.push({ at: r.created_at, kind: 'transfer', workspace_id: Number(r.sub_workspace_id), actor_id: r.offered_by, text: `Transfer offered, now ${r.status}` });
  }
  rows.sort((x, y) => new Date(y.at) - new Date(x.at));
  const top = rows.slice(0, max);
  const ids = [...new Set(top.map((r) => r.workspace_id))];
  const actors = [...new Set(top.map((r) => r.actor_id).filter(Boolean))];
  const names = new Map(); const people = new Map(); const roles = new Map();
  if (ids.length) for (const w of await q('SELECT id, name FROM workspaces WHERE id IN (?) AND (id=? OR parent_workspace_id=?)', [ids, aid, aid])) names.set(Number(w.id), w.name);
  if (actors.length) for (const u of await q('SELECT id, email, role FROM users WHERE id IN (?) AND workspace_id IN (SELECT w.id FROM workspaces w WHERE w.id = ? OR w.parent_workspace_id = ?)', [actors, aid, aid])) { people.set(Number(u.id), u.email); roles.set(Number(u.id), u.role); }
  return top.map((r) => {
    // Security and member rows: the action, the actor's role and the time. No account name, no email.
    if (r.kind === 'security') return { at: r.at, kind: r.kind, account: '', account_id: null, by: r.actor_id ? `role: ${roles.get(Number(r.actor_id)) || 'unknown'}` : 'System', text: r.text };
    return { at: r.at, kind: r.kind, account: names.get(r.workspace_id) || `Account ${r.workspace_id}`, account_id: r.workspace_id, by: r.actor_id ? (people.get(Number(r.actor_id)) || `User ${r.actor_id}`) : 'System', text: r.text };
  });
}

/** Writes one agency-level audit row under the agency workspace (project 0, the same convention as the login-as rows). */
export async function logAgencyEvent(agencyId, actorId, action, detail, entityId = null) {
  if (!/^agency\.[a-z_.]{1,30}$/.test(action)) fail(500, 'Unknown agency audit action.');
  await q('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,0,?,?,?,?)', [Number(agencyId), actorId || null, action, entityId, String(detail || '').slice(0, 500)]);
}
