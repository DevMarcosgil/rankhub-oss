// All-in-one email dashboard and revenue attribution, W2.4 (GHL-302, D-A5-067). Reads only: crm_messages (what was sent and how it did),
// crm_orders and crm_manual_payments (what was paid). Nothing here sends or changes a record. A login limited to "my contacts and deals
// only" sees only its own contacts' emails and payments. The attribution rules are pure and tested without a database.
import { q } from '../db.js';
import { fail } from './store.js';
import { contactOwnSql } from '../field/job-access.js';
import { csvCell } from '../util/csv.js';

export const SOURCES = { all: 'All email', campaign: 'Bulk campaigns', workflow: 'Workflows', sequence: 'Sequences', other: 'One-to-one and other' };
export const RANGES = { 7: 'Last 7 days', 30: 'Last 30 days', 90: 'Last 90 days', 365: 'Last 12 months' };
export const MODES = { click: 'a click', open: 'an open or a click', sent: 'any email sent' };
export const WINDOWS = [1, 3, 7, 14, 30, 60, 90];
const DAY = 86400000;
const iso = (d) => new Date(d).toISOString().slice(0, 10);
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
const num = (v) => Number(v || 0);

/** The date range: a preset (7, 30, 90, 365 days) or from and to dates. Pure. */
export function rangeOf(input = {}, now = new Date()) {
  const f = /^\d{4}-\d{2}-\d{2}$/.test(String(input.from || '')) ? String(input.from) : '';
  const t = /^\d{4}-\d{2}-\d{2}$/.test(String(input.to || '')) ? String(input.to) : '';
  if (f && t) {
    if (f > t) fail(400, 'The start date is after the end date');
    if ((Date.parse(t) - Date.parse(f)) / DAY > 800) fail(400, 'Use a range of up to 800 days');
    return { from: f, to: t, days: Math.round((Date.parse(t) - Date.parse(f)) / DAY) + 1, preset: '' };
  }
  const days = Object.hasOwn(RANGES, String(input.days)) ? Number(input.days) : 30;
  return { from: iso(now.getTime() - (days - 1) * DAY), to: iso(now), days, preset: String(days) };
}
const sourceOf = (v) => (Object.hasOwn(SOURCES, v) ? v : 'all');

// ---------------------------------------------------------------------------------------------------------- attribution (pure)
/**
 * Give each payment to at most one email: the latest email to that contact whose touch falls inside the window before the payment.
 *   sends:       [{ id, contact_id, key, label, kind, sent_at, opened_at, clicked_at }]
 *   conversions: [{ kind: 'order'|'payment', id, contact_id, at, cents }]
 *   mode:        click (a click), open (an open or a click), sent (the send itself)
 * Returns { rows: [{ key, label, kind, conversions, cents }], attributed_cents, attributed, unattributed_cents, unattributed, total_cents }.
 */
export function attribute(conversions, sends, { windowDays = 7, mode = 'click' } = {}) {
  const win = Math.max(1, Math.min(90, Number(windowDays) || 7)) * DAY;
  const by = new Map();
  for (const s of sends) { const k = String(s.contact_id); if (!by.has(k)) by.set(k, []); by.get(k).push(s); }
  const touchAt = (s) => {
    const sent = s.sent_at ? new Date(s.sent_at).getTime() : NaN;
    const open = s.opened_at ? new Date(s.opened_at).getTime() : NaN;
    const click = s.clicked_at ? new Date(s.clicked_at).getTime() : NaN;
    if (mode === 'click') return click;
    if (mode === 'open') return Math.max(Number.isFinite(open) ? open : -Infinity, Number.isFinite(click) ? click : -Infinity);
    return sent;
  };
  const rows = new Map(); let attributedCents = 0; let attributed = 0; let unCents = 0; let un = 0;
  for (const c of conversions) {
    const at = new Date(c.at).getTime();
    let best = null; let bestAt = -Infinity;
    for (const s of by.get(String(c.contact_id)) || []) {
      const t = touchAt(s);
      if (!Number.isFinite(t) || t === -Infinity || t > at || at - t > win) continue;
      if (t > bestAt) { best = s; bestAt = t; }
    }
    if (!best) { un++; unCents += num(c.cents); continue; }
    attributed++; attributedCents += num(c.cents);
    const r = rows.get(best.key) || { key: best.key, label: best.label, kind: best.kind, conversions: 0, cents: 0 };
    r.conversions++; r.cents += num(c.cents); rows.set(best.key, r);
  }
  return { rows: [...rows.values()].sort((a, b) => b.cents - a.cents || b.conversions - a.conversions), attributed_cents: attributedCents, attributed, unattributed_cents: unCents, unattributed: un, total_cents: attributedCents + unCents };
}

// ---------------------------------------------------------------------------------------------------------- the dashboard
const KIND_SQL = "CASE WHEN m.campaign_id IS NOT NULL THEN 'campaign' WHEN m.sequence_id IS NOT NULL THEN 'sequence' WHEN m.source_type='workflow' THEN 'workflow' ELSE 'other' END";
const SENT = "m.status IN ('sent','sending')";
function bounds(r) { return [`${r.from} 00:00:00`, `${r.to} 23:59:59.999`]; }

/** Totals, a daily series and the top emails for the range, optionally for one source. */
export async function dashboard(scope, input = {}, { now = new Date() } = {}) {
  const range = rangeOf(input, now); const source = sourceOf(input.source);
  const own = await contactOwnSql(scope, 'c');
  const [from, to] = bounds(range);
  const where = `m.workspace_id=? AND m.project_id=? AND m.channel='email' AND m.direction='outbound' AND ${SENT} AND m.sent_at BETWEEN ? AND ?${source === 'all' ? '' : ` AND ${KIND_SQL}=?`}${own.sql}`;
  const args = [scope.workspaceId, scope.projectId, from, to, ...(source === 'all' ? [] : [source]), ...own.args];
  const join = 'FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id JOIN crm_contacts c ON c.id=v.contact_id AND c.workspace_id=m.workspace_id';
  const cols = `COUNT(*) AS sent, SUM(m.bounce_type IN ('hard','soft','complaint')) AS bounced, SUM(m.open_count>0) AS opened, SUM(m.click_count>0) AS clicked,
    SUM(EXISTS(SELECT 1 FROM crm_messages r WHERE r.conversation_id=m.conversation_id AND r.workspace_id=m.workspace_id AND r.direction='inbound' AND r.created_at>m.sent_at)) AS replied`;
  const [tot, byKind, days, top] = await Promise.all([
    q(`SELECT ${cols} ${join} WHERE ${where}`, args),
    q(`SELECT ${KIND_SQL} AS kind, ${cols} ${join} WHERE ${where} GROUP BY kind`, args),
    q(`SELECT DATE(m.sent_at) AS day, COUNT(*) AS sent, SUM(m.open_count>0) AS opened, SUM(m.click_count>0) AS clicked ${join} WHERE ${where} GROUP BY day ORDER BY day`, args),
    q(`SELECT ${KIND_SQL} AS kind, COALESCE(m.campaign_id, m.sequence_id, 0) AS ref, MAX(m.source_name) AS source_name, MAX(m.subject) AS subject, ${cols} ${join} WHERE ${where}
       GROUP BY kind, ref, IF(m.campaign_id IS NULL AND m.sequence_id IS NULL, m.source_name, '') ORDER BY SUM(m.click_count>0) DESC, SUM(m.open_count>0) DESC, COUNT(*) DESC LIMIT 10`, args),
  ]);
  const shape = (r) => { const sent = num(r.sent); const bounced = num(r.bounced); const delivered = Math.max(0, sent - bounced); return { sent, delivered, bounced, opened: num(r.opened), clicked: num(r.clicked), replied: num(r.replied), open_rate: pct(num(r.opened), delivered), click_rate: pct(num(r.clicked), delivered), reply_rate: pct(num(r.replied), delivered), bounce_rate: pct(bounced, sent) }; };
  const names = await nameMaps(scope, top);
  return {
    range, source, totals: shape(tot[0] || {}),
    by_source: byKind.map((r) => ({ kind: r.kind, label: SOURCES[r.kind] || r.kind, ...shape(r) })),
    days: days.map((d) => ({ day: iso(d.day), sent: num(d.sent), opened: num(d.opened), clicked: num(d.clicked) })),
    top: top.map((r) => ({ kind: r.kind, label: names[`${r.kind}:${r.ref}`] || r.source_name || r.subject || 'Email', ...shape(r) })),
  };
}
async function nameMaps(scope, top) {
  const out = {};
  const ids = (k) => [...new Set(top.filter((t) => t.kind === k && Number(t.ref)).map((t) => Number(t.ref)))];
  const camp = ids('campaign'); const seqs = ids('sequence');
  if (camp.length) for (const r of await q(`SELECT id, name FROM crm_campaigns WHERE workspace_id=? AND project_id=? AND id IN (${camp.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...camp])) out[`campaign:${r.id}`] = r.name;
  if (seqs.length) for (const r of await q(`SELECT id, name FROM crm_sequences WHERE workspace_id=? AND project_id=? AND id IN (${seqs.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...seqs])) out[`sequence:${r.id}`] = r.name;
  return out;
}

const EXPORT_COLS = ['source', 'name', 'sent', 'delivered', 'bounced', 'opened', 'clicked', 'replied', 'open_rate_pct', 'click_rate_pct'];
export function dashboardCsv(d) {
  const lines = [EXPORT_COLS.join(',')];
  const row = (kind, name, r) => lines.push([SOURCES[kind] || kind, name, r.sent, r.delivered, r.bounced, r.opened, r.clicked, r.replied, r.open_rate ?? '', r.click_rate ?? ''].map(csvCell).join(','));
  for (const r of d.by_source) row(r.kind, '(all in this source)', r);
  for (const r of d.top) row(r.kind, r.label, r);
  lines.push('', ['day', 'sent', 'opened', 'clicked'].join(','));
  for (const r of d.days) lines.push([r.day, r.sent, r.opened, r.clicked].map(csvCell).join(','));
  return lines.join('\r\n') + '\r\n';
}

// ---------------------------------------------------------------------------------------------------------- revenue
/**
 * Payments in the range and the emails they follow, by the chosen window and rule. A payment is a payment recorded on an invoice (by staff or
 * online) or a paid order; an order whose invoice already has a payment is counted once, through that payment.
 */
export async function revenue(scope, input = {}, { now = new Date() } = {}) {
  const range = rangeOf(input, now);
  const windowDays = WINDOWS.includes(Number(input.window)) ? Number(input.window) : 7;
  const mode = Object.hasOwn(MODES, input.mode) ? input.mode : 'click';
  const own = await contactOwnSql(scope, 'c');
  const [from, to] = bounds(range);
  const orders = await q(`SELECT o.id, o.contact_id, o.paid_at AS at, o.total_cents AS cents FROM crm_orders o JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id
    WHERE o.workspace_id=? AND o.project_id=? AND o.status='paid' AND o.paid_at BETWEEN ? AND ?
      AND NOT EXISTS (SELECT 1 FROM crm_manual_payments mp WHERE mp.document_id=o.document_id AND mp.workspace_id=o.workspace_id AND mp.reversal_of IS NULL)${own.sql} LIMIT 20000`, [scope.workspaceId, scope.projectId, from, to, ...own.args]);
  const pays = await q(`SELECT p.id, d.contact_id, CONCAT(p.received_on, ' 23:59:59') AS at, p.amount_cents AS cents FROM crm_manual_payments p JOIN crm_documents d ON d.id=p.document_id AND d.workspace_id=p.workspace_id
    JOIN crm_contacts c ON c.id=d.contact_id AND c.workspace_id=p.workspace_id WHERE p.workspace_id=? AND p.project_id=? AND p.reversal_of IS NULL AND p.reversed_at IS NULL AND p.received_on BETWEEN ? AND ?${own.sql} LIMIT 20000`,
  [scope.workspaceId, scope.projectId, range.from, range.to, ...own.args]);
  const conversions = [...orders.map((r) => ({ kind: 'order', id: Number(r.id), contact_id: Number(r.contact_id), at: utc(r.at), cents: Number(r.cents) })), ...pays.map((r) => ({ kind: 'payment', id: Number(r.id), contact_id: Number(r.contact_id), at: utc(r.at), cents: Number(r.cents) }))];
  const ids = [...new Set(conversions.map((c) => c.contact_id))];
  let sends = [];
  if (ids.length) {
    const lo = new Date(Date.parse(`${range.from}T00:00:00Z`) - windowDays * DAY).toISOString().slice(0, 19).replace('T', ' ');
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      sends.push(...await q(`SELECT m.id, v.contact_id, m.campaign_id, m.sequence_id, m.source_type, m.source_name, m.sent_at, m.opened_at, m.clicked_at FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id
        WHERE m.workspace_id=? AND m.project_id=? AND m.channel='email' AND m.direction='outbound' AND ${SENT} AND m.sent_at>=? AND m.sent_at<=? AND v.contact_id IN (${chunk.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, lo, to, ...chunk]));
    }
  }
  const names = await nameMaps(scope, [...new Set(sends.map((s) => (s.campaign_id ? `campaign:${s.campaign_id}` : s.sequence_id ? `sequence:${s.sequence_id}` : '')).filter(Boolean))].map((k) => ({ kind: k.split(':')[0], ref: k.split(':')[1] })));
  const tagged = sends.map((s) => {
    const kind = s.campaign_id ? 'campaign' : s.sequence_id ? 'sequence' : s.source_type === 'workflow' ? 'workflow' : 'other';
    const key = s.campaign_id ? `campaign:${s.campaign_id}` : s.sequence_id ? `sequence:${s.sequence_id}` : `${kind}:${s.source_name || ''}`;
    return { id: s.id, contact_id: Number(s.contact_id), key, kind, label: names[key] || s.source_name || (kind === 'other' ? 'One-to-one email' : kind), sent_at: utc(s.sent_at), opened_at: utc(s.opened_at), clicked_at: utc(s.clicked_at) };
  });
  const result = attribute(conversions, tagged, { windowDays, mode });
  return { range, window_days: windowDays, mode, mode_label: MODES[mode], ...result, orders: orders.length, payments: pays.length };
}
// MariaDB DATETIME values come back as local-time Date objects or strings; the app stores UTC, so read them as UTC.
function utc(v) {
  if (!v) return null;
  if (v instanceof Date) return v;
  const s = String(v).replace(' ', 'T');
  return new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : `${s}Z`);
}
