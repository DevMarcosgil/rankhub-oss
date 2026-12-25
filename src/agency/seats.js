// SaaS user limits (GHL-835, migration 305). Kept in its own tiny module so src/accounts.js can call it without importing
// the rest of the agency code. A sub-account on an agency SaaS plan with max_users set cannot invite or accept past it.
// Agency staff who were granted into the account do not count against the client's seats.
import { one } from '../db.js';

/** { limit, used, pending, full } for a workspace, or { limit: null } when no plan limit applies. */
export async function seatState(workspaceId, db = { one }) {
  const wid = Number(workspaceId);
  const plan = await db.one("SELECT p.max_users, w.parent_workspace_id FROM saas_subscriptions s JOIN saas_plans p ON p.id = s.plan_id AND p.workspace_id = s.workspace_id JOIN workspaces w ON w.id = s.sub_workspace_id WHERE s.sub_workspace_id = ? AND s.status = 'active'", [wid]).catch(() => null);
  if (!plan || plan.max_users == null) return { limit: null, used: 0, pending: 0, full: false };
  const used = Number((await db.one('SELECT COUNT(*) AS n FROM workspace_members m WHERE m.workspace_id = ? AND NOT EXISTS (SELECT 1 FROM workspace_members a WHERE a.user_id = m.user_id AND a.workspace_id = ?)', [wid, Number(plan.parent_workspace_id || 0)]))?.n || 0);
  const pending = Number((await db.one('SELECT COUNT(*) AS n FROM workspace_invitations WHERE workspace_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()', [wid]))?.n || 0);
  const limit = Number(plan.max_users);
  return { limit, used, pending, full: used + pending >= limit };
}

/** For an invitation about to be created: the message to show when the plan has no seat left, else null. */
export async function seatBlock(workspaceId) {
  const s = await seatState(workspaceId);
  return s.full ? `This account's plan allows ${s.limit} user${s.limit === 1 ? '' : 's'} and ${s.used} ${s.used === 1 ? 'is' : 'are'} in use${s.pending ? ` with ${s.pending} invitation${s.pending === 1 ? '' : 's'} waiting` : ''}. Ask your agency to change the plan.` : null;
}
