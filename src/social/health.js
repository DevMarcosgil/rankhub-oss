// Account health (GHL parity W7.5 GHL-288, Batch S): when a publish or stats call fails because the network says
// the saved login is dead, the account is recorded as disconnected (channel, reason, time) and the planner shows a
// banner with a reconnect link. A later success clears the row back to ok. Behind CRM_SOCIAL_DISCONNECTS (default
// off): with the flag off nothing is written and the banner data is empty. Classification is pure
// (networks.classifyAuthFailure); this file is only the storage + the message-text fallback for the publish job,
// whose errors arrive already scrubbed to a message.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { classifyAuthFailure } from './networks.js';

export const enabled = () => config.crm?.socialDisconnects === true;

/** Message-text fallback: the publish job's adapter errors are scrubbed strings, not (status, body) pairs. */
export function authFromMessage(network, message) {
  const m = String(message || '');
  if (/401|error 190|invalid oauth|invalid_token|session.*(expired|invalid)|token.*(expired|revoked|invalid)/i.test(m)) {
    return { auth: true, reason: `${network}: the saved login was rejected (${m.slice(0, 160)}).` };
  }
  return { auth: false, reason: '' };
}

export async function recordAuthFailure(workspaceId, projectId, network, failure) {
  if (!enabled() || !failure?.auth) return false;
  const was = await one('SELECT status FROM social_account_health WHERE workspace_id=? AND project_id=? AND channel=?', [workspaceId, projectId, network]);
  await q('INSERT INTO social_account_health (workspace_id, project_id, channel, status, reason, at) VALUES (?,?,?,?,?, NOW(3)) ON DUPLICATE KEY UPDATE status="disconnected", reason=VALUES(reason), at=NOW(3)',
    [workspaceId, projectId, network, String(failure.reason || 'The saved login was rejected.').slice(0, 300)]);
  // D-A5-010 (Batch S): the planner notices hang off this transition — an already-disconnected account does not
  // re-notify. A rejection whose own text says the token expired is the "expired" notice; any other dead login is
  // the "expiring" (login failing) one. notices.notifyEvent decides whether notices are on and who receives them.
  if (was?.status !== 'disconnected') {
    const { notifyEvent } = await import('./notices.js');
    const expired = /expir|190|463|467/i.test(String(failure.reason || ''));
    await notifyEvent({ workspaceId, projectId, userId: null }, expired ? 'expired' : 'expiring', `${network}: ${String(failure.reason || 'The saved login was rejected.').slice(0, 200)}`);
  }
  return true;
}

export async function recordSuccess(workspaceId, projectId, network) {
  if (!enabled()) return;
  await q('INSERT INTO social_account_health (workspace_id, project_id, channel, status, reason, at) VALUES (?,?,?, "ok", "", NOW(3)) ON DUPLICATE KEY UPDATE status="ok", reason="", at=NOW(3)', [workspaceId, projectId, network]);
}

/** The banner rows: every channel currently marked disconnected for this project. */
export async function disconnectedAccounts(scope) {
  if (!enabled()) return [];
  return q('SELECT channel, reason, at FROM social_account_health WHERE workspace_id=? AND project_id=? AND status="disconnected" ORDER BY at DESC', [scope.workspaceId, scope.projectId]);
}

/** Classify a raw (status, body) failure and record it. Returns true when it was an auth failure. */
export async function noteFailure(workspaceId, projectId, network, status, body) {
  return recordAuthFailure(workspaceId, projectId, network, classifyAuthFailure(network, status, body));
}
