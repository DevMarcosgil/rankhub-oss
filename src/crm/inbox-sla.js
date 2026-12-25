// Response-time SLAs for the inbox (GHL parity lane 2, GHL-043): the workspace setting and the "SLA overview" numbers.
// Rules live in sla-rules.js (pure). The per-thread timer is computed in listConversations from the message log, so
// replies sent by any path (the SMTP adapter, a logged BCC, a chat reply) stop the clock without extra bookkeeping.
import { q, one } from '../db.js';
import { tx, fail, activity } from './store.js';
import { DEFAULT_SLA, normalizeSla, pairResponses, summarize, AWAITING_AGE_SQL, REPLY_STATUSES } from './sla-rules.js';

export async function getSlaSettings(workspaceId) {
  const r = await one('SELECT enabled, first_response_minutes, due_soon_minutes, updated_at FROM crm_sla_settings WHERE workspace_id=?', [workspaceId]);
  return r ? { enabled: !!r.enabled, first_response_minutes: Number(r.first_response_minutes), due_soon_minutes: Number(r.due_soon_minutes), updated_at: r.updated_at } : { ...DEFAULT_SLA, updated_at: null };
}

export async function saveSlaSettings(scope, input) {
  const cur = await getSlaSettings(scope.workspaceId);
  // The settings form marks itself with sla_form because an unticked checkbox sends nothing: then "missing" means off.
  const out = normalizeSla(input.sla_form !== undefined && input.enabled === undefined ? { ...input, enabled: '0' } : input, cur);
  if (out.error) fail(400, out.error);
  const v = out.value;
  return tx(async (db) => {
    await db.run(`INSERT INTO crm_sla_settings (workspace_id, enabled, first_response_minutes, due_soon_minutes, updated_by) VALUES (?,?,?,?,?)
      ON DUPLICATE KEY UPDATE enabled=VALUES(enabled), first_response_minutes=VALUES(first_response_minutes), due_soon_minutes=VALUES(due_soon_minutes), updated_by=VALUES(updated_by)`,
      [scope.workspaceId, v.enabled ? 1 : 0, v.first_response_minutes, v.due_soon_minutes, scope.userId ?? null]);
    await activity(db, scope, 'inbox_sla.saved', null, `${v.enabled ? 'on' : 'off'}, ${v.first_response_minutes} min, warn ${v.due_soon_minutes} min`);
    return v;
  });
}

// SLA overview for the project: replies in the last `days` (how fast, how many inside the target) and the threads
// that are waiting right now. Chat, email and SMS all count.
export async function slaOverview(scope, days = 30) {
  const d = Math.min(365, Math.max(1, Number(days) || 30));
  const sla = await getSlaSettings(scope.workspaceId);
  const rows = await q(`SELECT m.conversation_id, m.id, m.direction, m.status, COALESCE(m.sent_at, m.created_at) AS at
    FROM crm_messages m WHERE m.workspace_id=? AND m.project_id=? AND m.direction IN ('inbound','outbound')
    AND m.conversation_id IN (SELECT DISTINCT x.conversation_id FROM crm_messages x WHERE x.workspace_id=? AND x.project_id=? AND x.direction='inbound' AND x.created_at >= DATE_SUB(NOW(), INTERVAL ? DAY))
    ORDER BY m.conversation_id, m.id LIMIT 30000`, [scope.workspaceId, scope.projectId, scope.workspaceId, scope.projectId, d]);
  // The window start comes from the database clock so it is read the same way as the message times.
  const since = new Date((await one('SELECT DATE_SUB(NOW(), INTERVAL ? DAY) AS s', [d])).s).getTime();
  const { responses } = pairResponses(rows);
  const inWindow = responses.filter((r) => r.responded_at >= since); // only replies inside the window
  const waiting = await q(`SELECT v.id, ${AWAITING_AGE_SQL} AS age FROM crm_conversations v
    WHERE v.workspace_id=? AND v.project_id=? AND v.status='open' ORDER BY v.id DESC LIMIT 2000`, [scope.workspaceId, scope.projectId]);
  const ages = waiting.filter((w) => w.age != null).map((w) => Number(w.age));
  return { days: d, sla, ...summarize(inWindow, ages, sla), reply_statuses: REPLY_STATUSES };
}
