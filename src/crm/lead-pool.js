// src/crm/lead-pool.js - KW Wave 2 F5: lead pool, claim, pause & routing settings.
// What it is: the routing layer KW Command has and RankHub did not — new leads from the
// enrolled intake sources either sit in a pool for the team to claim, are dealt round-robin
// to the workspace's members, or keep the historical behaviour (mode 'direct', the default:
// the feature ships dark per project and nothing changes until someone turns it on).
// Claim is one atomic UPDATE guarded on claimed_by IS NULL, so two simultaneous claims
// produce exactly one owner; the loser is told the lead is already claimed, never queued.
// Pause is per user: a paused member is skipped by round-robin and shown as paused on the
// Leads page. Nothing here sends anything; claiming only sets crm_contacts.owner_id.
// Tables: crm_lead_pool + crm_lead_routing_settings (migration 935).
import { q, one } from '../db.js';
import { fail, idOf, tx, activity } from './store.js';

export const MODES = ['direct', 'pool', 'round_robin'];
// Intake sources enrolled by default when a project first turns routing on. 'manual'
// (a person typing a contact in) is deliberately not one of them.
export const DEFAULT_SOURCES = ['form', 'Google LSA', 'estimator', 'receptionist', 'webhook'];

const jsonList = (v, fallback) => {
  if (v == null) return [...fallback];
  try { const p = typeof v === 'string' ? JSON.parse(v) : v; return Array.isArray(p) ? p.map(String) : [...fallback]; } catch { return [...fallback]; }
};

export async function getRoutingSettings(scope) {
  const row = await one('SELECT * FROM crm_lead_routing_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  if (!row) return { mode: 'direct', paused: [], sources: [...DEFAULT_SOURCES] };
  return {
    mode: MODES.includes(row.mode) ? row.mode : 'direct',
    paused: jsonList(row.paused_json, []).map(Number).filter(Number.isFinite),
    sources: jsonList(row.sources_json, DEFAULT_SOURCES),
  };
}

export async function saveRoutingSettings(scope, input = {}) {
  const mode = String(input.mode || '');
  if (!MODES.includes(mode)) fail(400, 'Choose a routing mode: direct, pool or round_robin');
  const sources = input.sources === undefined ? undefined
    : [...new Set((Array.isArray(input.sources) ? input.sources : String(input.sources).split(',')).map((s) => String(s).trim()).filter(Boolean))].slice(0, 40);
  const cur = await getRoutingSettings(scope);
  const next = { mode, paused: cur.paused, sources: sources ?? cur.sources };
  await q(`INSERT INTO crm_lead_routing_settings (workspace_id, project_id, mode, paused_json, sources_json, updated_by) VALUES (?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE mode=VALUES(mode), sources_json=VALUES(sources_json), updated_by=VALUES(updated_by)`,
    [scope.workspaceId, scope.projectId, next.mode, JSON.stringify(next.paused), JSON.stringify(next.sources), scope.userId ?? null]);
  return next;
}

export async function setPaused(scope, userId, paused) {
  const uid = idOf(userId, 'User');
  const member = await one('SELECT user_id FROM workspace_members WHERE workspace_id=? AND user_id=?', [scope.workspaceId, uid]);
  if (!member) fail(404, 'That person is not a member of this workspace');
  const cur = await getRoutingSettings(scope);
  const set = new Set(cur.paused);
  if (paused) set.add(uid); else set.delete(uid);
  await q(`INSERT INTO crm_lead_routing_settings (workspace_id, project_id, mode, paused_json, sources_json, updated_by) VALUES (?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE paused_json=VALUES(paused_json), updated_by=VALUES(updated_by)`,
    [scope.workspaceId, scope.projectId, cur.mode, JSON.stringify([...set]), JSON.stringify(cur.sources), scope.userId ?? null]);
  return { user_id: uid, paused: !!paused };
}

export async function members(scope) {
  return q(`SELECT u.id, u.name, u.email FROM workspace_members m JOIN users u ON u.id=m.user_id
    WHERE m.workspace_id=? ORDER BY u.id`, [scope.workspaceId]);
}

// The next round-robin assignee: among members who are not paused, the one holding the
// fewest pool-era claimed/assigned leads in this project; ties break to the lowest user id,
// which makes the rotation deterministic and provable.
export async function nextAssignee(scope, settings = null) {
  const s = settings || (await getRoutingSettings(scope));
  const paused = new Set(s.paused);
  const team = (await members(scope)).filter((m) => !paused.has(Number(m.id)));
  if (!team.length) return null;
  const loads = await q(`SELECT owner_id, COUNT(*) AS n FROM crm_contacts WHERE workspace_id=? AND project_id=? AND owner_id IS NOT NULL GROUP BY owner_id`, [scope.workspaceId, scope.projectId]);
  const load = new Map(loads.map((r) => [Number(r.owner_id), Number(r.n)]));
  team.sort((a, b) => (load.get(Number(a.id)) || 0) - (load.get(Number(b.id)) || 0) || Number(a.id) - Number(b.id));
  return Number(team[0].id);
}

// Intake hook, called inside createContact's transaction for every new contact. Direct
// mode (the default) and non-enrolled sources return immediately — routing never changes
// what intake does until a project turns it on. Never throws: a routing failure must not
// lose a lead (createContact also guards the call).
export async function enrollOnCreate(db, scope, contact, source) {
  const s = await getRoutingSettings(scope);
  if (s.mode === 'direct') return { routed: 'direct' };
  if (!s.sources.includes(String(source || ''))) return { routed: 'not-enrolled' };
  if (s.mode === 'pool') {
    await db.run('INSERT IGNORE INTO crm_lead_pool (workspace_id, project_id, contact_id, source) VALUES (?,?,?,?)',
      [scope.workspaceId, scope.projectId, contact.id, String(source || '').slice(0, 60)]);
    return { routed: 'pool' };
  }
  // round_robin: assign now, unless every member is paused (then the lead waits in the pool).
  const assignee = await nextAssignee(scope, s);
  if (!assignee) {
    await db.run('INSERT IGNORE INTO crm_lead_pool (workspace_id, project_id, contact_id, source) VALUES (?,?,?,?)',
      [scope.workspaceId, scope.projectId, contact.id, String(source || '').slice(0, 60)]);
    return { routed: 'pool', reason: 'all-paused' };
  }
  await db.run('UPDATE crm_contacts SET owner_id=? WHERE id=? AND workspace_id=?', [assignee, contact.id, scope.workspaceId]);
  await activity(db, scope, 'lead.assigned', contact.id, `Round-robin to user ${assignee}`);
  return { routed: 'round_robin', assignee };
}

export async function listPool(scope, { open = true, limit = 200 } = {}) {
  const rows = await q(`SELECT p.*, c.name AS contact_name, c.email AS contact_email, c.phone AS contact_phone, c.source AS contact_source, c.created_at AS contact_created_at
    FROM crm_lead_pool p JOIN crm_contacts c ON c.id=p.contact_id AND c.workspace_id=p.workspace_id
    WHERE p.workspace_id=? AND p.project_id=? ${open ? 'AND p.claimed_by IS NULL' : ''} ORDER BY p.pooled_at, p.id LIMIT ?`,
    [scope.workspaceId, scope.projectId, Math.min(500, Math.max(1, Number(limit) || 200))]);
  return rows.map((r) => ({ ...r, id: Number(r.id), contact_id: Number(r.contact_id), claimed_by: r.claimed_by == null ? null : Number(r.claimed_by) }));
}

// First claim wins. The UPDATE is the lock: it only lands while claimed_by IS NULL.
export async function claimLead(scope, poolId) {
  const id = idOf(poolId, 'Pooled lead');
  if (!scope.userId) fail(401, 'Sign in to claim a lead');
  return tx(async (db) => {
    const row = await db.get('SELECT * FROM crm_lead_pool WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Pooled lead not found');
    const r = await db.run('UPDATE crm_lead_pool SET claimed_by=?, claimed_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND claimed_by IS NULL', [scope.userId, id, scope.workspaceId]);
    if (!r.affectedRows) fail(409, 'That lead was already claimed');
    await db.run('UPDATE crm_contacts SET owner_id=? WHERE id=? AND workspace_id=?', [scope.userId, row.contact_id, scope.workspaceId]);
    await activity(db, scope, 'lead.claimed', row.contact_id, `Claimed from the lead pool by user ${scope.userId}`);
    return { id, contact_id: Number(row.contact_id), claimed_by: scope.userId };
  });
}
