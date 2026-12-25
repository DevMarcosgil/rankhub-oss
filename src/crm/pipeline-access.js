// src/crm/pipeline-access.js — W1.3 GHL-103: who may use each pipeline. A leaf module (it imports only the database and the CRM error),
// so store.js can call it from the deal visibility rule without a cycle at load time.
//
// A pipeline has a sharing mode and a default level:
//   all       everyone gets default_level (view, edit or none); crm_pipeline_access rows refine it per person
//   selected  only the people named in crm_pipeline_access have access; everybody else gets none
//   exclude   everyone gets default_level except the people named, who get their own level (usually none)
// Levels: none (the pipeline and its deals are hidden), view (move and update deals; no stage or pipeline changes), edit (everything,
// including stages). An owner or admin always has edit. A call with no signed-in person (a workflow, the system) is not limited.
import { q, one } from '../db.js';
import { CrmError } from './store.js';

export const LEVELS = ['none', 'view', 'edit'];
export const SHARE_MODES = ['all', 'selected', 'exclude'];
const RANK = { none: 0, view: 1, edit: 2 };

// A call with no person behind it (userId null: a workflow, a job, the system) is not limited. A call with a person is limited unless the
// database says that user is an owner or admin of the workspace; the role in the scope is never trusted, because many page and API
// scopes do not carry one. A missing or unknown user fails closed (treated as a plain member).
const roleCache = new WeakMap();
export async function hasFullAccess(scope, db = null) {
  if (scope.userId == null) return true;
  if (roleCache.has(scope)) return roleCache.get(scope);
  const get = db ? (sql, p) => db.get(sql, p) : one;
  const u = await get('SELECT role FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]);
  const full = !!u && ['owner', 'admin'].includes(u.role);
  roleCache.set(scope, full);
  return full;
}
// Owner or admin only: the sharing panel (read and save). Fails closed.
export async function requireAdmin(scope, db = null) {
  if (scope.userId == null || !await hasFullAccess(scope, db)) throw new CrmError(403, 'Only an owner or admin can see or change who can use a pipeline.');
}

// Map pipeline id -> level for this project and this person. Two small reads; a full-access caller gets 'edit' on every pipeline.
export async function pipelineLevels(scope, db = null) {
  const all = db ? (sql, p) => db.all(sql, p) : q;
  const pipes = await all('SELECT id, share_mode, default_level FROM crm_pipelines WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  const out = new Map();
  if (await hasFullAccess(scope, db)) { for (const p of pipes) out.set(Number(p.id), 'edit'); return out; }
  const mine = new Map((await all('SELECT pipeline_id, level FROM crm_pipeline_access WHERE workspace_id=? AND project_id=? AND user_id=?', [scope.workspaceId, scope.projectId, scope.userId])).map(r => [Number(r.pipeline_id), r.level]));
  for (const p of pipes) {
    const own = mine.get(Number(p.id));
    out.set(Number(p.id), p.share_mode === 'selected' ? (own ?? 'none') : (own ?? (LEVELS.includes(p.default_level) ? p.default_level : 'view')));
  }
  return out;
}
export async function deniedPipelineIds(scope) {
  if (await hasFullAccess(scope)) return [];
  return [...(await pipelineLevels(scope)).entries()].filter(([, l]) => l === 'none').map(([id]) => id);
}
// Throws 404 (hidden) or 403 (visible but read-only for this action) unless the person has at least `need` on the pipeline.
export async function requireLevel(db, scope, pipelineId, need = 'view') {
  if (await hasFullAccess(scope, db)) return 'edit';
  const level = (await pipelineLevels(scope, db)).get(Number(pipelineId)) ?? 'none';
  if (level === 'none') throw new CrmError(404, 'Pipeline not found');
  if (RANK[level] < RANK[need]) throw new CrmError(403, need === 'edit' ? 'Your access to this pipeline is view only: you can move and update opportunities, not change its stages.' : 'No access to this pipeline.');
  return level;
}
export async function levelOnPipeline(scope, pipelineId) {
  return (await pipelineLevels(scope)).get(Number(pipelineId)) ?? 'none';
}

// The sharing settings of one pipeline for the permissions panel (owner or admin).
export async function readAccess(scope, pipelineId) {
  await requireAdmin(scope);
  const p = await one('SELECT id, name, share_mode, default_level FROM crm_pipelines WHERE id=? AND workspace_id=? AND project_id=?', [Number(pipelineId), scope.workspaceId, scope.projectId]);
  if (!p) throw new CrmError(404, 'Pipeline not found');
  const rows = await q('SELECT a.user_id, a.level, u.name, u.email, u.role FROM crm_pipeline_access a JOIN users u ON u.id=a.user_id AND u.workspace_id=a.workspace_id WHERE a.workspace_id=? AND a.project_id=? AND a.pipeline_id=? ORDER BY u.name, u.id', [scope.workspaceId, scope.projectId, p.id]);
  return { pipeline_id: Number(p.id), name: p.name, share_mode: p.share_mode, default_level: p.default_level, users: rows.map(r => ({ user_id: Number(r.user_id), level: r.level, name: r.name || r.email, role: r.role })) };
}

// ---------- D-A1-067: one open opportunity per contact in a pipeline (a project switch, off by default) ----------
// Stored in crm_contact_config (user_id 0 = the project) as allow_multi_deals = '0' when it is switched off. Only the screens and the
// API that make a deal by hand check it; a web form, the instant estimate and the job sync always keep making their deals.
export async function allowsMultiDeals(scope, db = null) {
  const get = db ? (sql, p) => db.get(sql, p) : one;
  const r = await get("SELECT v FROM crm_contact_config WHERE workspace_id=? AND project_id=? AND user_id=0 AND k='allow_multi_deals'", [scope.workspaceId, scope.projectId]);
  return !r || r.v !== '0';
}
export async function assertSingleDeal(db, scope, contactId, stageId) {
  if (await allowsMultiDeals(scope, db)) return;
  const dup = await db.get(`SELECT o.id, o.title FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id
    WHERE o.workspace_id=? AND o.project_id=? AND o.contact_id=? AND o.archived_at IS NULL AND o.status='open'
    AND s.pipeline_id=(SELECT pipeline_id FROM crm_stages WHERE id=? AND workspace_id=?) LIMIT 1`, [scope.workspaceId, scope.projectId, contactId, stageId, scope.workspaceId]);
  if (dup) throw new CrmError(409, `This contact already has an open opportunity in this pipeline ("${String(dup.title).slice(0, 80)}"). The setting "Allow several opportunities per contact" is off.`);
}

// SQL that leaves out deals sitting in a pipeline this login has no access to; col is the deal's stage_id column (e.g. 'o.stage_id').
export async function deniedStageSql(scope, col = 'stage_id') {
  const d = await deniedPipelineIds(scope);
  if (!d.length) return { sql: '', args: [] };
  return { sql: ` AND ${col} NOT IN (SELECT ds.id FROM crm_stages ds WHERE ds.workspace_id=? AND ds.pipeline_id IN (${d.map(() => '?').join(',')}))`, args: [scope.workspaceId, ...d] };
}
