// Planner email notices (GHL parity W7.5 D-A5-010, Batch S). Four events — a post failed, a post waits for
// approval, an account's login is failing (expiring), an account is disconnected (expired) — emailed to the
// addresses the project chose. Delivery goes through the CRM notification path (crm/notifications notify: in-app
// plus an email copy under each person's own preferences and the workspace mail setup), so a notice can never
// become a second, ungated send path. Recipients are workspace users matched by email. Behind CRM_SOCIAL_NOTICES.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { fail } from '../crm/store.js';

export const NOTICE_EVENTS = ['failed', 'approval', 'expiring', 'expired'];
const COL = { failed: 'on_failed', approval: 'on_approval', expiring: 'on_expiring', expired: 'on_expired' };
export async function noticeSettings(scope) {
  const row = await one('SELECT * FROM social_notice_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return { failed: row ? !!row.on_failed : true, approval: row ? !!row.on_approval : true, expiring: row ? !!row.on_expiring : true, expired: row ? !!row.on_expired : true, recipients: String(row?.recipients || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) };
}
export async function saveNoticeSettings(scope, input) {
  if (!config.crm?.socialNotices) fail(404, 'Planner notices are not turned on for this install.');
  const recipients = (Array.isArray(input.recipients) ? input.recipients : String(input.recipients || '').split(',')).map((s) => String(s).trim().toLowerCase()).filter((s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)).slice(0, 20).join(',');
  const bit = (v, d) => (v === undefined ? d : v ? 1 : 0);
  const cur = await noticeSettings(scope);
  await q('INSERT INTO social_notice_settings (workspace_id, project_id, on_failed, on_approval, on_expiring, on_expired, recipients) VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE on_failed=VALUES(on_failed), on_approval=VALUES(on_approval), on_expiring=VALUES(on_expiring), on_expired=VALUES(on_expired), recipients=VALUES(recipients)',
    [scope.workspaceId, scope.projectId, bit(input.failed, cur.failed), bit(input.approval, cur.approval), bit(input.expiring, cur.expiring), bit(input.expired, cur.expired), recipients]);
  return noticeSettings(scope);
}
const TITLES = { failed: 'A social post failed', approval: 'A social post waits for approval', expiring: 'A social account login is failing', expired: 'A social account was disconnected' };
export async function notifyEvent(scope, event, detail = '') {
  if (!config.crm?.socialNotices || !NOTICE_EVENTS.includes(event)) return { notified: 0 };
  try {
    const s = await noticeSettings(scope);
    if (!s[event] || !s.recipients.length) return { notified: 0 };
    const users = await q(`SELECT id FROM users WHERE workspace_id=? AND deactivated_at IS NULL AND LOWER(email) IN (${s.recipients.map(() => '?').join(',')})`, [scope.workspaceId, ...s.recipients]);
    if (!users.length) return { notified: 0 };
    const { notify } = await import('../crm/notifications.js');
    return await notify(scope, users.map((u) => u.id), { kind: 'workflow_notification', title: TITLES[event], body: String(detail).slice(0, 500), url: `/social/planner?project=${scope.projectId}` });
  } catch { return { notified: 0 }; } // a notice must never break the thing it reports on
}
