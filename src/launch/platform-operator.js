import { config } from '../config.js';
import { directOwner } from './feature-panel.js';

export function platformOperator(auth) {
  const email = config.owner.email.trim().toLowerCase();
  return !!email && directOwner(auth) && !!auth.user.email_verified_at && auth.workspace.plan === 'internal'
    && String(auth.user.email).toLowerCase() === email;
}

export function targetId(value) {
  return ['number','string'].includes(typeof value) && /^[1-9]\d*$/.test(String(value)) &&
    Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

// A named operator still needs direct authority for the target business.
// Never exchange the operator's session for a customer's login here.
export async function canInspectBusiness(db, auth, workspaceId) {
  if (!platformOperator(auth)) return false;
  const actor = await db.get(`SELECT u.id FROM users u JOIN workspaces w ON w.id=u.workspace_id
    JOIN workspace_members m ON m.workspace_id=w.id AND m.user_id=u.id
    WHERE u.id=? AND u.workspace_id=? AND u.deactivated_at IS NULL AND u.email_verified_at IS NOT NULL
      AND u.role='owner' AND m.role='owner' AND w.plan='internal' AND u.email=? AND u.session_version=? FOR UPDATE`,
    [auth.user.id,auth.workspace.id,auth.user.email,auth.user.session_version]);
  if (!actor) return false;
  if (await db.get("SELECT user_id FROM workspace_members WHERE workspace_id=? AND user_id=? AND role IN ('owner','admin') FOR UPDATE",
    [workspaceId,auth.user.id])) return true;
  if (!config.supportAccessEmails.includes(String(auth.user.email).toLowerCase())) return false;
  return !!await db.get(`SELECT id FROM support_access_grants WHERE workspace_id=? AND grantee_user_id=?
    AND level='admin' AND revoked_at IS NULL AND expires_at>NOW(3) FOR UPDATE`,[workspaceId,auth.user.id]);
}

export async function operatorAudit(db,auth,workspaceId,action,reason) {
  await db.run(`INSERT INTO va_superadmin_audit_log (admin_actor,target_workspace_id,action_type,reason_text)
    VALUES (?,?,?,?)`,['user:'+auth.user.id,workspaceId,action,reason]);
}
