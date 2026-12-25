// GoHighLevel parity W9.1 (phone messaging): D-A2-055 messaging analytics and D-A2-054 SMS restriction history. Read-only queries over
// rows RankHub already stores (crm_messages, crm_activity, crm_consent). Nothing here sends, changes or calls a carrier.
// Flags in config.crm, both default off: smsAnalytics (D-A2-055) and smsRestrictionLog (D-A2-054). Every query is scoped by
// workspace_id AND project_id. Counts are taken in SQL over the whole range (no sampling); lists are capped at LIST_CAP rows.
import { config } from '../../config.js';
import { q } from '../../db.js';
import { SMS_ERRORS } from './sms-errors.js'; // lane C D-A2-055: the cause next to a known error code

export const LIST_CAP = 200;
export const RANGES = { '7d': 7, '30d': 30, '90d': 90 };
export const analyticsOn = () => config.crm?.smsAnalytics === true;
export const restrictionLogOn = () => config.crm?.smsRestrictionLog === true;
export const analyticsV2On = () => config.crm?.smsAnalyticsV2 === true; // lane C D-A2-055 (with CRM_SMS_ANALYTICS)
const daysOf = (range) => RANGES[range] || 30;

// ---------- D-A2-055: analytics ----------
// attempted = handed to the carrier (sent or failed after sending); delivered = the carrier reported delivered; failed = the carrier
// reported a failure. Opt-outs = contacts who replied STOP in the range (crm_consent rows written by that keyword).
export async function messagingAnalytics(scope, range) {
  const days = daysOf(range);
  const base = `workspace_id=? AND project_id=? AND channel IN ('sms','whatsapp') AND direction='outbound' AND sent_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY)`;
  const args = [scope.workspaceId, scope.projectId, days];
  const byDay = await q(`SELECT DATE(sent_at) AS day,
      SUM(CASE WHEN status IN ('sent','failed') THEN 1 ELSE 0 END) AS attempted,
      SUM(CASE WHEN provider_response='delivered' THEN 1 ELSE 0 END) AS delivered,
      SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed
    FROM crm_messages WHERE ${base} GROUP BY DATE(sent_at) ORDER BY day`, args);
  const totals = await q(`SELECT
      SUM(CASE WHEN status IN ('sent','failed') THEN 1 ELSE 0 END) AS attempted,
      SUM(CASE WHEN provider_response='delivered' THEN 1 ELSE 0 END) AS delivered,
      SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed
    FROM crm_messages WHERE ${base}`, args);
  const reasons = await q(`SELECT delivery_error AS reason, COUNT(*) AS n FROM crm_messages WHERE ${base} AND status='failed'
    GROUP BY delivery_error ORDER BY n DESC LIMIT 10`, args);
  const bySource = await q(`SELECT COALESCE(NULLIF(source_type,''),'(none)') AS source,
      SUM(CASE WHEN status IN ('sent','failed') THEN 1 ELSE 0 END) AS attempted,
      SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed
    FROM crm_messages WHERE ${base} GROUP BY 1 ORDER BY attempted DESC LIMIT 20`, args);
  const optOuts = await q(`SELECT DATE(updated_at) AS day, COUNT(*) AS n FROM crm_consent
    WHERE workspace_id=? AND project_id=? AND channel IN ('sms','whatsapp') AND suppressed=1 AND source='Replied STOP' AND updated_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY)
    GROUP BY DATE(updated_at) ORDER BY day`, [scope.workspaceId, scope.projectId, days]);
  const optOutTotal = await q(`SELECT COUNT(*) AS n FROM crm_consent WHERE workspace_id=? AND project_id=? AND channel IN ('sms','whatsapp') AND suppressed=1 AND source='Replied STOP' AND updated_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY)`, [scope.workspaceId, scope.projectId, days]);
  const t = totals[0] || {};
  const attempted = Number(t.attempted) || 0, delivered = Number(t.delivered) || 0, failed = Number(t.failed) || 0;
  const optOutsN = Number(optOutTotal[0]?.n) || 0;
  const optOutDays = new Map(optOuts.map((r) => [String(r.day), Number(r.n)]));
  return {
    range: { key: range in RANGES ? range : '30d', days },
    totals: { attempted, delivered, failed, opt_outs: optOutsN, failed_rate: attempted ? Math.round((failed / attempted) * 1000) / 10 : null, opt_out_rate: attempted ? Math.round((optOutsN / attempted) * 1000) / 10 : null },
    byDay: byDay.map((r) => ({ day: String(r.day).slice(0, 10), attempted: Number(r.attempted) || 0, delivered: Number(r.delivered) || 0, failed: Number(r.failed) || 0, opt_outs: optOutDays.get(String(r.day).slice(0, 10)) || 0 })),
    reasons: reasons.map((r) => ({ reason: r.reason || '(no reason stored)', count: Number(r.n) || 0 })),
    bySource: bySource.map((r) => ({ source: r.source, attempted: Number(r.attempted) || 0, failed: Number(r.failed) || 0 })),
  };
}

// ---------- D-A2-054: restriction history ----------
// One list of what held or stopped a text, newest first: blocked by a send gate (quiet hours, daily cap, opt-out, no number...),
// carrier failures, and STOP replies. Each line has the reason and the time it happened.
export async function restrictionHistory(scope, range) {
  const days = daysOf(range);
  const blocked = await q(`SELECT a.created_at AS at, a.detail AS reason, a.entity_id AS ref, m.channel AS channel, v.contact_id AS contact
    FROM crm_activity a JOIN crm_messages m ON m.id=a.entity_id AND m.workspace_id=a.workspace_id AND m.project_id=a.project_id
    JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id AND v.project_id=m.project_id
    WHERE a.workspace_id=? AND a.project_id=? AND a.action='message.blocked' AND m.channel IN ('sms','whatsapp')
      AND a.created_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY)
    ORDER BY a.id DESC LIMIT ${LIST_CAP}`, [scope.workspaceId, scope.projectId, days]);
  const failed = await q(`SELECT m.updated_at AS at, m.delivery_error AS reason, m.id AS ref, m.channel AS channel, v.contact_id AS contact
    FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id AND v.project_id=m.project_id
    WHERE m.workspace_id=? AND m.project_id=? AND m.direction='outbound' AND m.channel IN ('sms','whatsapp') AND m.status='failed'
      AND m.updated_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY)
    ORDER BY m.id DESC LIMIT ${LIST_CAP}`, [scope.workspaceId, scope.projectId, days]);
  const stops = await q(`SELECT c.updated_at AS at, c.contact_id AS contact, c.channel AS channel
    FROM crm_consent c WHERE c.workspace_id=? AND c.project_id=? AND c.channel IN ('sms','whatsapp') AND c.suppressed=1 AND c.source='Replied STOP'
      AND c.updated_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY)
    ORDER BY c.updated_at DESC LIMIT ${LIST_CAP}`, [scope.workspaceId, scope.projectId, days]);
  // Lane C D-A2-054 / D-A2-011: with CRM_SMS_QUALITY on, the quality warnings and pauses written by the send gate are listed too.
  const warnings = config.crm?.smsQuality === true ? await q(`SELECT a.created_at AS at, a.detail AS reason FROM crm_activity a
    WHERE a.workspace_id=? AND a.project_id=? AND a.action='sms.quality.warning' AND a.created_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY)
    ORDER BY a.id DESC LIMIT ${LIST_CAP}`, [scope.workspaceId, scope.projectId, days]) : [];
  const rows = [
    ...warnings.map((r) => ({ kind: 'quality_warning', at: r.at, reason: r.reason || 'Texting quality warning', channel: 'sms', contact_id: null, ref: null })),
    ...blocked.map((r) => ({ kind: 'blocked', at: r.at, reason: r.reason || 'Held by the send gate', channel: r.channel, contact_id: Number(r.contact) || null, ref: Number(r.ref) })),
    ...failed.map((r) => ({ kind: 'carrier_failed', at: r.at, reason: r.reason || 'The carrier did not deliver', channel: r.channel, contact_id: Number(r.contact) || null, ref: Number(r.ref) })),
    ...stops.map((r) => ({ kind: 'opt_out', at: r.at, reason: 'Replied STOP (do not disturb is on)', channel: r.channel, contact_id: Number(r.contact) || null, ref: null })),
  ];
  rows.sort((a, b) => new Date(b.at) - new Date(a.at));
  return rows.slice(0, LIST_CAP).map((r) => ({ ...r, at: new Date(r.at).toISOString() }));
}

// ---------- lane C D-A2-055: failures by error code and texts by sending number ----------
// The carrier error code is read from the stored failure text ("... (error 30003)..."), as messages.js writes it; a failure stored
// without a code is counted under no code. The by-number split uses crm_messages.from_number_id, which is written only while
// CRM_SMS_FROM_NUMBER or CRM_SMS_ANALYTICS_V2 is on, so older texts count under "number not recorded".
export function errorCodeOf(text) {
  const m = /\(error (\d{3,8})\)/.exec(String(text || ''));
  return m ? m[1] : '';
}
export function groupByCode(reasonRows) {
  const by = new Map();
  for (const r of reasonRows) {
    const code = errorCodeOf(r.reason);
    const g = by.get(code) || { code, count: 0, cause: code && SMS_ERRORS[code] ? SMS_ERRORS[code].cause : '' };
    g.count += Number(r.n) || 0;
    by.set(code, g);
  }
  return [...by.values()].sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}
export async function analyticsV2(scope, range) {
  const days = daysOf(range);
  const reasons = await q(`SELECT delivery_error AS reason, COUNT(*) AS n FROM crm_messages WHERE workspace_id=? AND project_id=? AND channel IN ('sms','whatsapp')
    AND direction='outbound' AND status='failed' AND sent_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY) GROUP BY delivery_error ORDER BY n DESC LIMIT 500`, [scope.workspaceId, scope.projectId, days]);
  const byNumber = await q(`SELECT m.from_number_id AS number_id, n.e164, n.label,
      SUM(CASE WHEN m.status IN ('sent','failed') THEN 1 ELSE 0 END) AS attempted,
      SUM(CASE WHEN m.provider_response='delivered' THEN 1 ELSE 0 END) AS delivered,
      SUM(CASE WHEN m.status='failed' THEN 1 ELSE 0 END) AS failed
    FROM crm_messages m LEFT JOIN crm_phone_numbers n ON n.id=m.from_number_id AND n.workspace_id=m.workspace_id AND n.project_id=m.project_id
    WHERE m.workspace_id=? AND m.project_id=? AND m.channel IN ('sms','whatsapp') AND m.direction='outbound' AND m.sent_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY)
    GROUP BY m.from_number_id, n.e164, n.label ORDER BY attempted DESC LIMIT 60`, [scope.workspaceId, scope.projectId, days]);
  return {
    byCode: groupByCode(reasons),
    byNumber: byNumber.map((r) => ({ number_id: r.number_id == null ? null : Number(r.number_id), e164: r.e164 || '', label: r.label || '', attempted: Number(r.attempted) || 0, delivered: Number(r.delivered) || 0, failed: Number(r.failed) || 0 })),
  };
}
// Bar widths for the by-day view: each day's attempted and failed as a percent of the busiest day (0 to 100). Pure.
export function dayBars(byDay) {
  const max = Math.max(0, ...byDay.map((d) => Number(d.attempted) || 0));
  return byDay.map((d) => ({ ...d, attempted_pct: max ? Math.round(((Number(d.attempted) || 0) / max) * 100) : 0, failed_pct: max ? Math.round(((Number(d.failed) || 0) / max) * 100) : 0 }));
}
