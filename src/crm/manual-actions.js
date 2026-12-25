// r13-crm GHL #5: the Manual Actions queue. A workflow "Manual action" step (src/crm/workflows.js) adds one row per
// contact: a call, SMS or email to-do for one user, with a script and a due time. The person does it by hand (outside
// RankHub) and marks it Done or Skip. Nothing is dialled, texted or emailed from here.
// Who sees what: everyone sees the items assigned to them; owners and admins also see everyone's and the unassigned
// ones (an old step without an assignee). Done / Skip: the assignee, or an owner/admin.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from './store.js';

export const KINDS = ['call', 'sms', 'email'];
export const STATUSES = ['open', 'done', 'skipped'];

export async function listQueue(scope, { manager = false, who = 'mine', status = 'open', limit = 200 } = {}) {
  const st = STATUSES.includes(status) ? status : 'open';
  const args = [scope.workspaceId, scope.projectId, st];
  let where = '';
  if (!manager || who === 'mine') { where = ' AND a.assignee_id=?'; args.push(scope.userId); }
  else if (who === 'unassigned') where = ' AND a.assignee_id IS NULL';
  else if (/^\d+$/.test(String(who))) { where = ' AND a.assignee_id=?'; args.push(Number(who)); }
  const rows = await q(`SELECT a.id, a.kind, a.script, a.due_at, a.status, a.assignee_id, a.contact_id, a.workflow_id, a.done_at, a.outcome_note,
      c.name AS contact_name, c.phone, c.email, u.name AS assignee_name, w.name AS workflow_name
    FROM crm_manual_actions a
    JOIN crm_contacts c ON c.id=a.contact_id AND c.workspace_id=a.workspace_id
    LEFT JOIN users u ON u.id=a.assignee_id AND u.workspace_id=a.workspace_id
    LEFT JOIN crm_workflows w ON w.id=a.workflow_id AND w.workspace_id=a.workspace_id
    WHERE a.workspace_id=? AND a.project_id=? AND a.status=? AND c.deleted_at IS NULL${where}
    ORDER BY a.due_at, a.id LIMIT ?`, [...args, Math.max(1, Math.min(500, Number(limit) || 200))]);
  const now = Date.now();
  return rows.map(r => ({ ...r, overdue: r.status === 'open' && new Date(r.due_at).getTime() < now }));
}
export async function counts(scope, { manager = false } = {}) {
  const r = await one(`SELECT COALESCE(SUM(assignee_id=?),0) AS mine, COUNT(*) AS total, COALESCE(SUM(assignee_id IS NULL),0) AS unassigned,
    COALESCE(SUM(due_at < CURRENT_TIMESTAMP(3) AND assignee_id=?),0) AS overdue_mine
    FROM crm_manual_actions WHERE workspace_id=? AND project_id=? AND status='open'`, [scope.userId, scope.userId, scope.workspaceId, scope.projectId]);
  const n = (v) => Number(v || 0);
  return { mine: n(r?.mine), overdue: n(r?.overdue_mine), ...(manager ? { total: n(r?.total), unassigned: n(r?.unassigned) } : {}) };
}
// outcome: 'done' | 'skipped'. Only an open item changes; doing it twice is a 409.
export async function finish(scope, input, { manager = false } = {}) {
  const outcome = input.outcome === 'skipped' || input.action === 'skip' ? 'skipped' : 'done';
  const note = str(input.note, { max: 500, label: 'Note' });
  return tx(async (db) => {
    const a = await db.get('SELECT * FROM crm_manual_actions WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.action_id, 'Manual action'), scope.workspaceId, scope.projectId]);
    if (!a) fail(404, 'Manual action not found');
    if (!manager && Number(a.assignee_id) !== Number(scope.userId)) fail(403, 'Only the assignee or an owner/admin can close this manual action.');
    if (a.status !== 'open') fail(409, `Already ${a.status}.`);
    await db.run('UPDATE crm_manual_actions SET status=?, done_by=?, done_at=CURRENT_TIMESTAMP(3), outcome_note=? WHERE id=?', [outcome, scope.userId ?? null, note, a.id]);
    await activity(db, scope, `manual_action.${outcome}`, a.id, `Manual ${a.kind} for contact ${a.contact_id} ${outcome}${note ? `: ${note}` : ''}`);
    return { id: Number(a.id), status: outcome };
  });
}
