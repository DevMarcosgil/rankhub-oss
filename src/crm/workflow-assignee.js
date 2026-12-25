// src/crm/workflow-assignee.js - KW Wave 2 F7b: the workspace's default assignee for
// workflow-created tasks. One column on crm_workspace_settings (migration 937):
// workflow_default_assignee. When a workflow add_task / create_job_task / manual_action
// step names no assignee, execution falls back to this user — verified a member of the
// workspace at the moment of the read, so a stale id (a person who left) falls back to
// unassigned, never to a stranger. NULL = no default: steps stay unassigned, as before.
import { q, one } from '../db.js';
import { fail, idOf } from './store.js';

export async function getDefaultAssignee(scope) {
  const row = await one('SELECT workflow_default_assignee AS uid FROM crm_workspace_settings WHERE workspace_id=?', [scope.workspaceId]);
  const uid = row?.uid == null ? null : Number(row.uid);
  if (!uid) return null;
  const member = await one('SELECT user_id FROM workspace_members WHERE workspace_id=? AND user_id=?', [scope.workspaceId, uid]);
  return member ? uid : null;
}

// Same read against a transaction handle (workflow execution runs inside tx()).
export async function defaultAssigneeTx(db, workspaceId) {
  const row = await db.get('SELECT workflow_default_assignee AS uid FROM crm_workspace_settings WHERE workspace_id=?', [workspaceId]);
  const uid = row?.uid == null ? null : Number(row.uid);
  if (!uid) return null;
  const member = await db.get('SELECT user_id FROM workspace_members WHERE workspace_id=? AND user_id=?', [workspaceId, uid]);
  return member ? uid : null;
}

export async function setDefaultAssignee(scope, userId) {
  const uid = userId == null || userId === '' ? null : idOf(userId, 'User');
  if (uid != null) {
    const member = await one('SELECT user_id FROM workspace_members WHERE workspace_id=? AND user_id=?', [scope.workspaceId, uid]);
    if (!member) fail(404, 'That person is not a member of this workspace');
  }
  await q(`INSERT INTO crm_workspace_settings (workspace_id, workflow_default_assignee) VALUES (?,?)
    ON DUPLICATE KEY UPDATE workflow_default_assignee=VALUES(workflow_default_assignee)`, [scope.workspaceId, uid]);
  return { workflow_default_assignee: uid };
}
