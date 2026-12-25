// Messaging analytics (GHL parity W7.2, GHL-334; flag CRM_MESSAGING_ANALYTICS). Delivery and error rates for the messages this
// project sent, by channel (email, text) and by UTC day. Our own rows only, read on each load; nothing is sent or retried.
// Definitions (the same ones the Email and Text dashboard widgets use):
//   sent      = outbound messages that left (status sent or sending)
//   delivered = email: sent and not bounced; text: the carrier reported it delivered
//   failed    = outbound messages that never went out, or that the carrier reported undelivered
//   bounced   = email only: the mail server bounced it after it left (still counted in sent)
//   error rate = (failed + bounced) / (sent + failed); delivery rate = delivered / sent. A zero denominator shows no rate.
// A login limited to its own records sees only messages on its own contacts (contactOwnSql, the W1.7 rule).
import { q } from '../db.js';
import { contactOwnSql } from '../field/job-access.js';
import { winSql } from './dashboard-w71-widgets.js';

const n = (v) => Number(v || 0);
const pct = (num, den) => (den ? Math.round((num / den) * 1000) / 10 : null);
export const fmtPct = (v) => (v == null ? '—' : `${v}%`);
export const CHANNEL_LABEL = { email: 'Email', sms: 'Text' };

// Pure: one row per day and channel from the grouped SQL rows, then the totals per channel.
// rows: [{ day, channel, sent, delivered, failed, bounced }] (numbers or strings from SQL).
export function summarise(rows) {
  const days = rows.map((r) => {
    const sent = n(r.sent); const delivered = n(r.delivered); const failed = n(r.failed); const bounced = n(r.bounced);
    return { day: String(r.day), channel: r.channel, label: CHANNEL_LABEL[r.channel] || r.channel, sent, delivered, failed, bounced, deliveryRate: fmtPct(pct(delivered, sent)), errorRate: fmtPct(pct(failed + bounced, sent + failed)) };
  }).sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : a.channel.localeCompare(b.channel)));
  const totals = {};
  for (const ch of Object.keys(CHANNEL_LABEL)) {
    const mine = rows.filter((r) => r.channel === ch);
    if (!mine.length) continue;
    const sent = mine.reduce((t, r) => t + n(r.sent), 0); const delivered = mine.reduce((t, r) => t + n(r.delivered), 0);
    const failed = mine.reduce((t, r) => t + n(r.failed), 0); const bounced = mine.reduce((t, r) => t + n(r.bounced), 0);
    totals[ch] = { sent, delivered, failed, bounced, deliveryRate: fmtPct(pct(delivered, sent)), errorRate: fmtPct(pct(failed + bounced, sent + failed)) };
  }
  return { days, totals };
}

// win: a dashboard window ({ from: Date, to: Date|null }). Returns the summary above; empty when nothing was sent in the window.
// The window is capped at MAX_DAYS so a typed "from=2000-01-01" cannot read the whole messages table on every page view.
export const MAX_DAYS = 400;
export function capWindow(win, now = Date.now()) {
  const end = win.to ? win.to.getTime() : now;
  const floor = end - MAX_DAYS * 86400000;
  return win.from.getTime() < floor ? { ...win, from: new Date(floor) } : win;
}
export async function messagingAnalytics(scope, winIn, { channel = '' } = {}) {
  const W = scope.workspaceId; const P = scope.projectId;
  const win = capWindow(winIn);
  const w = winSql('COALESCE(m.sent_at, m.created_at)', win);
  const mine = await contactOwnSql(scope, 'oc');
  const mineSql = mine.sql ? ` AND v.contact_id IN (SELECT oc.id FROM crm_contacts oc WHERE oc.workspace_id=${W} AND oc.project_id=${P}${mine.sql})` : '';
  const chan = channel === 'email' || channel === 'sms' ? ' AND m.channel=?' : " AND m.channel IN ('email','sms')";
  const chanArgs = chan.includes('?') ? [channel] : [];
  const rows = await q(`SELECT DATE_FORMAT(COALESCE(m.sent_at, m.created_at), '%Y-%m-%d') AS day, m.channel,
      SUM(m.status IN ('sent','sending')) AS sent,
      SUM(m.channel='email' AND m.status IN ('sent','sending') AND m.bounced_at IS NULL) + SUM(m.channel='sms' AND m.provider_response='delivered') AS delivered,
      SUM(m.status='failed') AS failed, SUM(m.bounced_at IS NOT NULL) AS bounced
    FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id
    WHERE m.workspace_id=? AND m.project_id=? AND m.direction='outbound' AND m.status IN ('sent','sending','failed')${w.sql}${chan}${mineSql}
    GROUP BY day, m.channel ORDER BY day DESC, m.channel LIMIT 1000`, [W, P, ...w.args, ...chanArgs, ...mine.args]);
  return summarise(rows.map((r) => ({ day: r.day, channel: r.channel, sent: r.sent, delivered: r.delivered, failed: r.failed, bounced: r.bounced })));
}
