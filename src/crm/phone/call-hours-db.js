// GoHighLevel parity W9.1 D-A2-016: working hours per tracking number, stored in crm_call_hours (migration 421). Off unless
// CRM_CALL_HOURS=1. Saving is owner or admin only (the tool and API check the role; API keys never hold admin). Every query is scoped
// by workspace_id AND project_id. closedRoute() FAILS OPEN: any error returns null and the call takes its normal route.
import { q, one } from '../../db.js';
import { config } from '../../config.js';
import { tx, fail, activity } from '../store.js';
import * as H from './call-hours.js';

export const hoursOn = () => config.crm?.callHours === true;
const EMPTY = { enabled: 0, tz: 'America/New_York', open_time: '09:00', close_time: '17:00', days: '1,2,3,4,5', holidays: '', after_action: 'voicemail', after_message: '' };

// The saved hours for one number, or the empty default (off). Shape matches the form fields.
export async function hoursFor(scope, numberId) {
  const r = await one('SELECT * FROM crm_call_hours WHERE number_id=? AND workspace_id=? AND project_id=?', [Number(numberId) || 0, scope.workspaceId, scope.projectId]);
  if (!r) return { number_id: Number(numberId) || null, ...EMPTY };
  return { number_id: Number(r.number_id), enabled: Number(r.enabled), tz: r.tz, open_time: r.open_time, close_time: r.close_time, days: r.days, holidays: r.holidays, after_action: r.after_action, after_message: r.after_message };
}
export async function listHours(scope) {
  const rows = await q('SELECT * FROM crm_call_hours WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ number_id: Number(r.number_id), enabled: Number(r.enabled), tz: r.tz, open_time: r.open_time, close_time: r.close_time, days: r.days, holidays: r.holidays, after_action: r.after_action, after_message: r.after_message }));
}

// Owner or admin only (checked by the caller). Writes one row per number, inside a transaction with its activity line.
export async function saveHours(scope, input = {}) {
  if (!hoursOn()) fail(409, 'Working hours for calls are off on this server (CRM_CALL_HOURS is not set).');
  const numberId = Number(input.number_id) || 0;
  const n = await one('SELECT id FROM crm_phone_numbers WHERE id=? AND workspace_id=? AND project_id=?', [numberId, scope.workspaceId, scope.projectId]);
  if (!n) fail(404, 'Number not found');
  const c = H.cleanSchedule(input);
  if (c.error) fail(400, c.error);
  const v = c.value;
  return tx(async (db) => {
    await db.run(`INSERT INTO crm_call_hours (workspace_id, project_id, number_id, enabled, tz, open_time, close_time, days, holidays, after_action, after_message, updated_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE enabled=VALUES(enabled), tz=VALUES(tz), open_time=VALUES(open_time), close_time=VALUES(close_time),
      days=VALUES(days), holidays=VALUES(holidays), after_action=VALUES(after_action), after_message=VALUES(after_message), updated_by=VALUES(updated_by), updated_at=CURRENT_TIMESTAMP(3)`,
    [scope.workspaceId, scope.projectId, numberId, v.enabled, v.tz, v.open, v.close, v.days, v.holidays, v.after_action, v.after_message, scope.userId ?? null]);
    await activity(db, scope, 'phone.hours.saved', numberId, v.enabled ? `hours on (${v.tz}, ${v.open}-${v.close})` : 'hours off');
    return { saved: true, number_id: numberId, enabled: v.enabled };
  });
}

// Called from calls.js inboundVoice for the forward and voicemail routes. Returns { action, message } when the number is closed now,
// or null (open, off, no row, or any error). Never throws.
export async function closedRoute(number, now = new Date()) {
  try {
    if (!hoursOn()) return null;
    const row = await one('SELECT * FROM crm_call_hours WHERE number_id=? AND workspace_id=? AND project_id=?', [number.id, number.workspace_id, number.project_id]);
    if (!row || !Number(row.enabled)) return null;
    const r = H.isOpen({ enabled: row.enabled, tz: row.tz, open: row.open_time, close: row.close_time, days: row.days, holidays: row.holidays }, now);
    if (r.open) return null;
    return { action: row.after_action, message: row.after_message };
  } catch (e) {
    console.error(`[crm-hours] check failed open (${e && e.code ? e.code : 'error'})`); // the call takes its normal route
    return null;
  }
}
