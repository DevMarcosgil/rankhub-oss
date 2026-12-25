import { one, q } from '../db.js';
import { config } from '../config.js';
import { allTools, canonicalKey, findTool } from '../ia.js';
import { humanOwner, trustedRole } from './approval-identity.js';
import { writeEntry, worklogEnabled } from './worklog.js';

const error = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });
const invalid = () => error(400, 'invalid_control', 'Choose a valid control and target.');
const positive = v => ['number', 'string'].includes(typeof v) && /^[1-9]\d*$/.test(String(v)) && Number.isSafeInteger(Number(v));

export function requireControlOwner(auth) {
  if (!humanOwner(auth, auth?.workspace?.id) || !positive(auth.user.id) || !positive(auth.workspace.id)) {
    throw error(403, 'owner_only', 'Only the signed-in business owner can change AI controls.');
  }
}

export function controlTarget(kind, value = '') {
  if (typeof value !== 'string' && typeof value !== 'number') throw invalid();
  const id = String(value).trim();
  if (kind === 'all' && !id) return '';
  if ((kind === 'run' || kind === 'key') && positive(id)) return id;
  if (kind === 'role' && /^[a-z0-9._-]{1,80}$/i.test(id)) return id.toLowerCase();
  if (kind === 'tool' && /^[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(id) && id.length <= 160) {
    const canonical = canonicalKey(id);
    if (canonical === 'crm/email-out' || canonical === 'harness/goal' || canonical.startsWith('custom/') || findTool(...canonical.split('/'))) return canonical;
  }
  throw invalid();
}

export function enforceControls(ctx, rows) {
  const targets = {
    all: '', key: ctx.apiKeyId, role: ctx.roleId == null ? null : String(ctx.roleId).toLowerCase(),
    run: ctx.runId, tool: ctx.tool ? canonicalKey(String(ctx.tool).split('/').slice(0, 2).join('/')) : null,
  };
  let paused = false;
  for (const row of rows) {
    if (Number(row.workspace_id) !== Number(ctx.workspaceId)) continue;
    if (row.kind === 'run' ? Number(row.project_id) !== Number(ctx.projectId) : Number(row.project_id) !== 0) continue;
    if (targets[row.kind] == null || String(targets[row.kind]) !== row.target) continue;
    const old = row.stop_ms != null && ctx.startedAt != null && !(new Date(ctx.startedAt).getTime() > Number(row.stop_ms));
    if (row.mode === 'stop' || old) {
      throw Object.assign(error(423, 'harness_paused', 'The owner stopped this work. Start a new request.'), { permanent:true });
    }
    if (row.mode !== 'resume') paused = true;
  }
  if (paused) throw Object.assign(error(423, 'harness_paused', 'The owner paused this operation.'), { permanent:false });
}

export async function assertHarnessActive(ctx) {
  if (!positive(ctx?.workspaceId) || (ctx.runId != null && (!positive(ctx.projectId) || !positive(ctx.runId)))) throw invalid();
  // A failed read must block execution. Never cache this check across operations.
  const rows = await q(`SELECT workspace_id, project_id, kind, target, mode,
      UNIX_TIMESTAMP(stopped_at) * 1000 AS stop_ms
    FROM harness_controls WHERE workspace_id = ? AND project_id IN (0, ?)
      AND (mode <> 'resume' OR stopped_at IS NOT NULL)
      AND (kind <> 'run' OR target = ?)`, [Number(ctx.workspaceId), Number(ctx.projectId || 0), String(ctx.runId ?? '')]);
  enforceControls(ctx, rows);
}

export async function activeControls(auth, projectId) {
  requireControlOwner(auth);
  if (!positive(projectId)) throw invalid();
  return q(`SELECT kind, target, mode, revision FROM harness_controls
    WHERE workspace_id = ? AND project_id IN (0, ?) AND mode <> 'resume'
    ORDER BY kind, target`, [auth.workspace.id, Number(projectId)]);
}

async function controlRoles(ws, keys) {
  const packages = await q('SELECT slug FROM va_agent_packages WHERE workspace_id = ?', [ws]);
  return new Set([...packages.map(p => p.slug), ...keys.map(k => trustedRole({ scopes:k.scopes }))]
    .filter(Boolean).map(value => String(value).toLowerCase()));
}

async function activeCustom(ws) {
  if (!config.harness.customTools) return [];
  const {listTools}=await import('./custom-tools.js');
  return listTools(ws,{verifiedOnly:true});
}

export async function controlChoices(auth, projectId) {
  requireControlOwner(auth);
  if (!positive(projectId)) throw invalid();
  const ws = auth.workspace.id;
  const keys = await q('SELECT id, name, scopes FROM api_keys WHERE workspace_id = ? AND revoked_at IS NULL ORDER BY name', [ws]);
  const roles = await controlRoles(ws, keys);
  const runs = await q(`SELECT id, title FROM harness_delegated_runs
    WHERE workspace_id = ? AND project_id = ? AND status IN ('running','waiting','evaluating') ORDER BY id DESC`, [ws, projectId]);
  return [
    ...runs.map(r => ({kind:'run',target:r.id,label:`Run #${r.id} · ${r.title}`})),
    ...keys.map(k => ({kind:'key',target:k.id,label:`Key #${k.id} · ${k.name}`})),
    ...Array.from(roles).sort().map(role => ({kind:'role',target:role,label:'Role · ' + role})),
    {kind:'tool',target:'crm/email-out',label:'Approved email delivery'},
    ...(process.env.HARNESS_GOALS==='1' ? [{kind:'tool',target:'harness/goal',label:'AI planning for owner requests'}] : []),
    ...(await activeCustom(ws)).map(t=>({kind:'tool',target:'custom/'+t.slug,label:'Custom tool · '+t.title})),
    ...allTools().map(t => ({kind:'tool',target:t.path.slice(1),label:'Tool · ' + t.path.slice(1)}))
      .sort((a,b) => a.target.localeCompare(b.target)),
  ];
}

export async function changeControl(auth, projectId, { kind, target, mode, revision }) {
  requireControlOwner(auth);
  if (!positive(projectId) || !['stop', 'pause', 'resume'].includes(mode)) throw invalid();
  const id = controlTarget(kind, target);
  const ws = Number(auth.workspace.id);
  const userId = Number(auth.user.id);
  const pid = Number(projectId);
  const scope = kind === 'run' ? pid : 0;
  const owner = await one(`SELECT p.id FROM projects p JOIN users u ON u.workspace_id = p.workspace_id
    WHERE p.workspace_id = ? AND p.id = ? AND u.id = ? AND u.role = 'owner' AND u.deactivated_at IS NULL`, [ws, pid, userId]);
  if (!owner) throw error(404, 'not_found', 'Project not found.');
  if (mode === 'resume') {
    // A stale open tab cannot undo a more recent emergency stop.
    if (!positive(revision)) throw invalid();
    const result = await q(`UPDATE harness_controls SET mode = 'resume', changed_by = ?,
        changed_at = CURRENT_TIMESTAMP(3), revision = revision + 1
      WHERE workspace_id = ? AND project_id = ? AND kind = ? AND target = ?
        AND mode <> 'resume' AND revision = ?`, [userId, ws, scope, kind, id, revision]);
    if (!result.affectedRows) throw error(409, 'control_changed', 'Refresh before resuming. The control changed.');
  } else {
    if (kind === 'tool' && id.startsWith('custom/') && !(await activeCustom(ws)).some(t=>'custom/'+t.slug===id)) throw invalid();
    if (kind === 'role') {
      const keys = await q('SELECT scopes FROM api_keys WHERE workspace_id = ? AND revoked_at IS NULL', [ws]);
      if (!(await controlRoles(ws, keys)).has(id)) throw invalid();
    }
    if (kind === 'key' && !await one('SELECT id FROM api_keys WHERE workspace_id = ? AND id = ?', [ws, id])) throw invalid();
    if (kind === 'run' && !await one('SELECT id FROM harness_delegated_runs WHERE workspace_id = ? AND project_id = ? AND id = ?', [ws, pid, id])) throw invalid();
    await q(`INSERT INTO harness_controls (workspace_id, project_id, kind, target, mode, stopped_at, changed_by)
      VALUES (?, ?, ?, ?, ?, IF(? = 'stop', CURRENT_TIMESTAMP(3), NULL), ?)
      ON DUPLICATE KEY UPDATE mode = IF(mode = 'stop', 'stop', VALUES(mode)),
        stopped_at = COALESCE(VALUES(stopped_at), stopped_at), revision = revision + 1,
        changed_at = CURRENT_TIMESTAMP(3), changed_by = VALUES(changed_by)`, [ws, scope, kind, id, mode, mode, userId]);
    if (kind === 'run' && mode === 'stop') {
      await q(`UPDATE harness_delegated_runs SET status = 'stopped', result_json = ?
        WHERE workspace_id = ? AND project_id = ? AND id = ? AND status IN ('running','waiting','evaluating')`,
        [JSON.stringify({ stopped_reason: 'Stopped by owner' }), ws, pid, id]);
    }
  }
  // Never undo a stop due to an audit outage. Surface a partial result.
  if (worklogEnabled()) {
    try {
      await writeEntry({ workspaceId: ws, projectId: pid, tool: 'harness/controls',
        actor: { kind: 'session', user_id: userId }, request: { kind, target: id, mode },
        state: 'executed', summary: `Owner control: ${mode} ${kind} ${id}`.trim(),
        verified: { verified: ['control persisted'], not_checked: ['in-flight external operations'] } });
    } catch {
      return { warning: 'Control saved. Work Log failed. Check the current state before acting again.' };
    }
  }
  return { saved: true };
}
