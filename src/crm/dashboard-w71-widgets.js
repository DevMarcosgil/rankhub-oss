// New native Dashboard widgets (GHL parity W7.1): lost reasons, email, SMS, conversation SLA, calls, website visitors,
// appointments by service, rentals and UTM attribution. Same contract as src/crm/dashboard-widgets.js: computed from this
// project's own rows, every empty window says so, money is hidden for a role that cannot see money, and EVERY query goes
// through the assigned-only helpers of W1.7 (D-A1-129) so a login limited to its own records never sees a row it may not.
// Windows honour both ends (win.from / win.to) so the trend badge can compare with the period before.
import { q } from '../db.js';
import { contactOwnSql, crmOwnerOnly } from '../field/job-access.js';
import { UTM_GROUPS } from './dashboard-rules.js';
import { intakeChannelFields } from './intake-display.js';

const n = (v) => Number(v || 0);
const pct1 = (num, den) => (den ? Math.round((num / den) * 1000) / 10 : null);
const fmtPct = (v) => (v == null ? '—' : `${v}%`);
const NO_DATA = 'No data in this window.';
const col = (key, label, extra = {}) => ({ key, label, ...extra });
const money = (c) => `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// ' AND <column> >= ? [AND <column> <= ?]' for a window; `column` is a literal from this file, never user input.
export function winSql(column, win) {
  const args = [win.from]; let sql = ` AND ${column}>=?`;
  if (win.to) { sql += ` AND ${column}<=?`; args.push(win.to); }
  return { sql, args };
}
const msWin = (column, win) => {
  const args = [win.from.getTime()]; let sql = ` AND ${column}>=?`;
  if (win.to) { sql += ` AND ${column}<=?`; args.push(win.to.getTime()); }
  return { sql, args };
};
// A contact-linked row (by the contact id column `contactCol`) stays only when the contact is in this login's set.
async function mineJoin(scope, contactCol, W, P) {
  const mine = await contactOwnSql(scope, 'oc');
  if (!mine.sql) return { sql: '', args: [] };
  return { sql: ` AND ${contactCol} IN (SELECT oc.id FROM crm_contacts oc WHERE oc.workspace_id=${W} AND oc.project_id=${P}${mine.sql})`, args: mine.args };
}

// ---------- lost reasons (GHL-018) ----------
// deals: loadDeals rows (with .lost = lost_reason_id). reasons: Map id -> name. Lost in the window, by the date it was closed.
export function lostReasons(deals, win, reasons, statusDate) {
  const inWin = (t) => t != null && t >= win.from.getTime() && (win.to == null || t <= win.to.getTime());
  const lost = deals.filter((d) => d.status === 'lost' && inWin(statusDate(d)));
  const agg = new Map();
  for (const d of lost) {
    const name = d.lost != null && reasons.has(d.lost) ? reasons.get(d.lost) : 'No reason recorded';
    if (!agg.has(name)) agg.set(name, { reason: name, deals: 0, cents: 0 });
    const r = agg.get(name); r.deals++; r.cents += d.cents;
  }
  const rows = [...agg.values()].sort((a, b) => b.deals - a.deals || a.reason.localeCompare(b.reason));
  const total = lost.length; const totalCents = lost.reduce((t, d) => t + d.cents, 0);
  return { total, totalCents, rows: rows.map((r) => ({ ...r, share: fmtPct(pct1(r.deals, total)) })) };
}
async function lostReasonNames(scope) {
  const rows = await q('SELECT id, name FROM crm_lost_reasons WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return new Map(rows.map((r) => [Number(r.id), String(r.name)]));
}

const BUILDERS = {
  async lost_reasons(ctx) {
    const { scope, win, hide, deals, statusDate } = ctx;
    const s = lostReasons(deals, win, await lostReasonNames(scope), statusDate);
    return {
      kpis: [{ label: 'Lost opportunities', value: s.total, sub: 'by when they were closed' }, ...(hide ? [] : [{ label: 'Lost value', value: money(s.totalCents) }])],
      tables: [{ title: 'Lost reasons', columns: [col('reason', 'Reason'), col('deals', 'Opportunities', { kind: 'int' }), col('share', 'Share', { align: 'right' }), ...(hide ? [] : [col('value', 'Value', { align: 'right' })])], rows: s.rows.map(({ cents, ...r }) => (hide ? r : { ...r, value: money(cents) })), note: s.total ? undefined : NO_DATA }],
    };
  },

  // Sent = left the server; delivered = sent and not bounced; opens come from a tracking pixel some mail apps block.
  async email_activity(ctx) {
    const { scope, win, quick } = ctx; const W = scope.workspaceId; const P = scope.projectId;
    const w = winSql('COALESCE(m.sent_at, m.created_at)', win); const mine = await mineJoin(scope, 'v.contact_id', W, P);
    const args = [W, P, ...w.args, ...mine.args]; let who = '';
    if (quick?.user) { who = ' AND m.created_by=?'; args.push(quick.user); }
    const [r] = await q(`SELECT SUM(m.status IN ('sent','sending')) AS sent, SUM(m.status IN ('sent','sending') AND m.bounced_at IS NULL) AS delivered, SUM(m.opened_at IS NOT NULL) AS opened, SUM(m.clicked_at IS NOT NULL) AS clicked,
      SUM(m.bounced_at IS NOT NULL) AS bounced, SUM(m.status='failed') AS failed
      FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id
      WHERE m.workspace_id=? AND m.project_id=? AND m.channel='email' AND m.direction='outbound'${w.sql}${mine.sql}${who}`, args);
    const sent = n(r?.sent); const delivered = n(r?.delivered); const opened = n(r?.opened); const clicked = n(r?.clicked); const bounced = n(r?.bounced); const failed = n(r?.failed);
    return {
      kpis: [{ label: 'Emails sent', value: sent }, { label: 'Delivered', value: delivered, sub: 'sent and not bounced' }, { label: 'Opened', value: opened, sub: `${fmtPct(pct1(opened, delivered))} of delivered; tracking pixels some apps block` },
        { label: 'Clicked', value: clicked, sub: `${fmtPct(pct1(clicked, delivered))} of delivered` }, { label: 'Bounced', value: bounced }, { label: 'Failed', value: failed }],
      tables: [], ...(sent + failed ? {} : { note: NO_DATA }),
    };
  },

  async sms_activity(ctx) {
    const { scope, win, quick } = ctx; const W = scope.workspaceId; const P = scope.projectId;
    const w = winSql('COALESCE(m.sent_at, m.created_at)', win); const mine = await mineJoin(scope, 'v.contact_id', W, P);
    const args = [W, P, ...w.args, ...mine.args]; let who = '';
    if (quick?.user) { who = ' AND (m.direction=\'inbound\' OR m.created_by=?)'; args.push(quick.user); }
    const [r] = await q(`SELECT SUM(m.direction='outbound' AND m.status IN ('sent','sending')) AS sent, SUM(m.direction='inbound') AS received, SUM(m.direction='outbound' AND m.status='failed') AS failed,
      SUM(m.direction='outbound' AND m.status='blocked') AS blocked, COALESCE(SUM(CASE WHEN m.direction='outbound' AND m.status IN ('sent','sending') THEN m.segments ELSE 0 END),0) AS segments
      FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id
      WHERE m.workspace_id=? AND m.project_id=? AND m.channel='sms' AND m.direction IN ('outbound','inbound')${w.sql}${mine.sql}${who}`, args);
    const sent = n(r?.sent); const received = n(r?.received); const failed = n(r?.failed); const blocked = n(r?.blocked);
    return {
      kpis: [{ label: 'Texts sent', value: sent }, { label: 'Texts received', value: received }, { label: 'Texts failed', value: failed }, { label: 'Texts blocked', value: blocked, sub: 'held back by consent, quiet hours or the outbound switch' }, { label: 'Segments used', value: n(r?.segments) }],
      tables: [], ...(sent + received + failed + blocked ? {} : { note: NO_DATA }),
    };
  },

  // The SLA numbers read the whole inbox, which has no per-record filter, so a login limited to its own records gets none.
  async conversation_sla(ctx) {
    const { scope, win } = ctx;
    if (await crmOwnerOnly(scope) != null) return { kpis: [], tables: [], note: 'Response times cover the whole inbox, so they are hidden for a login limited to its own records.' };
    const { slaOverview } = await import('./inbox-sla.js');
    const { humanDuration } = await import('./sla-rules.js');
    const o = await slaOverview(scope, Math.min(365, Math.max(1, win.days || 30)));
    const kpis = [{ label: 'Replies measured', value: o.responded, sub: `last ${o.days} days` }, { label: 'Average first response', value: humanDuration(o.avg_seconds) }, { label: 'Median first response', value: humanDuration(o.median_seconds) }, { label: 'Waiting for a reply', value: o.awaiting }];
    if (o.sla?.enabled) kpis.push({ label: 'Within the SLA target', value: fmtPct(o.within_target_pct), sub: `${o.within_target} of ${o.responded} replies` }, { label: 'SLA breached now', value: o.open_overdue, sub: `${o.open_due_soon} due soon` });
    else kpis.push({ label: 'SLA target', value: 'Off', sub: 'turn it on in Conversations settings to count met and breached' });
    return { kpis, tables: [], ...(o.responded || o.awaiting ? {} : { note: NO_DATA }) };
  },

  async call_activity(ctx) {
    const { scope, win, quick } = ctx; const W = scope.workspaceId; const P = scope.projectId;
    const w = winSql('l.called_at', win); const mine = await mineJoin(scope, 'l.contact_id', W, P);
    const args = [W, P, ...w.args, ...mine.args]; let who = '';
    if (quick?.user) { who = ' AND l.logged_by=?'; args.push(quick.user); }
    const base = `FROM crm_call_logs l LEFT JOIN crm_call_dispositions d ON d.id=l.disposition_id AND d.workspace_id=l.workspace_id WHERE l.workspace_id=? AND l.project_id=?${w.sql}${mine.sql}${who}`;
    const [t] = await q(`SELECT COUNT(*) AS total, SUM(l.direction='inbound') AS inbound, SUM(l.direction='outbound') AS outbound, COALESCE(SUM(l.duration_sec),0) AS secs ${base}`, args);
    const by = await q(`SELECT COALESCE(d.label, 'No outcome') AS outcome, COUNT(*) AS calls ${base} GROUP BY COALESCE(d.label, 'No outcome') ORDER BY calls DESC LIMIT 30`, args);
    const total = n(t?.total); const mins = Math.round(n(t?.secs) / 60);
    return {
      kpis: [{ label: 'Calls', value: total }, { label: 'Inbound', value: n(t?.inbound) }, { label: 'Outbound', value: n(t?.outbound) }, { label: 'Minutes on calls', value: mins }, { label: 'Average minutes', value: total ? Math.round((n(t?.secs) / 60 / total) * 10) / 10 : '—' }],
      tables: [{ title: 'Calls by outcome', columns: [col('outcome', 'Outcome'), col('calls', 'Calls', { kind: 'int' })], rows: by.map((r) => ({ outcome: r.outcome, calls: n(r.calls) })), note: total ? undefined : NO_DATA }],
    };
  },

  // Anonymous traffic is not tied to a contact, so it cannot be cut down to a login's own records: hidden for those logins.
  async site_visitors(ctx) {
    const { scope, win } = ctx; const W = scope.workspaceId; const P = scope.projectId;
    if (await crmOwnerOnly(scope) != null) return { kpis: [], tables: [], note: 'Website traffic is not tied to your records, so it is hidden for a login limited to its own records.' };
    const w = winSql('e.created_at', win);
    const [t] = await q(`SELECT SUM(e.kind='view') AS views, COUNT(DISTINCT CASE WHEN e.kind='view' THEN e.visitor_hash END) AS visitors, SUM(e.kind='lead') AS leads, SUM(e.kind='order') AS orders, SUM(e.kind='click') AS clicks
      FROM site_events e WHERE e.workspace_id=? AND e.project_id=?${w.sql}`, [W, P, ...w.args]);
    const refs = await q(`SELECT CASE WHEN e.ref_host='' THEN '(direct)' ELSE e.ref_host END AS source, COUNT(*) AS views, COUNT(DISTINCT e.visitor_hash) AS visitors FROM site_events e
      WHERE e.workspace_id=? AND e.project_id=? AND e.kind='view'${w.sql} GROUP BY source ORDER BY views DESC LIMIT 10`, [W, P, ...w.args]);
    const views = n(t?.views);
    return {
      kpis: [{ label: 'Page views', value: views }, { label: 'Visitors', value: n(t?.visitors), sub: 'distinct per day, bots left out' }, { label: 'Leads from sites', value: n(t?.leads) }, { label: 'Orders from sites', value: n(t?.orders) }, { label: 'Clicks', value: n(t?.clicks) }],
      tables: [{ title: 'Where visitors came from', columns: [col('source', 'Source'), col('views', 'Views', { kind: 'int' }), col('visitors', 'Visitors', { kind: 'int' })], rows: refs.map((r) => ({ source: r.source, views: n(r.views), visitors: n(r.visitors) })), note: views ? undefined : NO_DATA }],
    };
  },

  async appointments_by_service(ctx) {
    const { scope, win, quick } = ctx; const W = scope.workspaceId; const P = scope.projectId;
    const me = await crmOwnerOnly(scope); const mine = await contactOwnSql(scope, 'c');
    const w = msWin('a.start_ms', win);
    const args = [W, P, ...w.args]; let own = ''; let who = '';
    if (me != null) { own = ` AND (a.assigned_user_id=? OR a.contact_id IN (SELECT c.id FROM crm_contacts c WHERE c.workspace_id=a.workspace_id AND c.project_id=a.project_id${mine.sql}))`; args.push(me, ...mine.args); }
    if (quick?.user) { who = ' AND a.assigned_user_id=?'; args.push(quick.user); }
    const rows = await q(`SELECT COALESCE(s.name, 'No service') AS service, COUNT(*) AS total, SUM(a.status='showed') AS showed, SUM(a.status='noshow') AS noshow, SUM(a.status='cancelled') AS cancelled
      FROM crm_appointments a LEFT JOIN crm_services s ON s.id=a.service_id AND s.workspace_id=a.workspace_id WHERE a.workspace_id=? AND a.project_id=?${w.sql}${own}${who}
      GROUP BY COALESCE(s.name, 'No service') ORDER BY total DESC LIMIT 50`, args);
    const total = rows.reduce((t, r) => t + n(r.total), 0);
    return {
      kpis: [{ label: 'Appointments', value: total, sub: 'starting in the window' }],
      tables: [{ title: 'Appointments by service', columns: [col('service', 'Service'), col('total', 'Appointments', { kind: 'int' }), col('showed', 'Showed', { kind: 'int' }), col('noshow', 'No-show', { kind: 'int' }), col('cancelled', 'Cancelled', { kind: 'int' })], rows: rows.map((r) => ({ service: r.service, total: n(r.total), showed: n(r.showed), noshow: n(r.noshow), cancelled: n(r.cancelled) })), note: total ? undefined : NO_DATA }],
    };
  },

  async rentals_activity(ctx) {
    const { scope, win, hide } = ctx; const W = scope.workspaceId; const P = scope.projectId;
    const w = winSql('b.created_at', win); const mine = await mineJoin(scope, 'b.contact_id', W, P);
    const rows = await q(`SELECT l.name AS rental, COUNT(*) AS bookings, COALESCE(SUM(GREATEST(DATEDIFF(b.end_date, b.start_date), 0)),0) AS nights, COALESCE(SUM(b.total_cents),0) AS cents
      FROM crm_rental_bookings b JOIN crm_rental_listings l ON l.id=b.listing_id AND l.workspace_id=b.workspace_id
      WHERE b.workspace_id=? AND b.project_id=? AND b.status<>'cancelled'${w.sql}${mine.sql} GROUP BY l.id, l.name ORDER BY bookings DESC LIMIT 50`, [W, P, ...w.args, ...mine.args]);
    const bookings = rows.reduce((t, r) => t + n(r.bookings), 0); const cents = rows.reduce((t, r) => t + n(r.cents), 0);
    return {
      kpis: [{ label: 'Rental bookings', value: bookings, sub: 'made in the window, cancelled left out' }, { label: 'Nights booked', value: rows.reduce((t, r) => t + n(r.nights), 0) }, ...(hide ? [] : [{ label: 'Booked value', value: money(cents) }])],
      tables: [{ title: 'Bookings by rental', columns: [col('rental', 'Rental'), col('bookings', 'Bookings', { kind: 'int' }), col('nights', 'Nights', { kind: 'int' }), ...(hide ? [] : [col('value', 'Value', { align: 'right' })])], rows: rows.map((r) => (hide ? { rental: r.rental, bookings: n(r.bookings), nights: n(r.nights) } : { rental: r.rental, bookings: n(r.bookings), nights: n(r.nights), value: money(n(r.cents)) })), note: bookings ? undefined : NO_DATA }],
    };
  },

  // Form submissions by UTM source, medium or campaign (the first thing a lead filled in), with the contacts and the won ones.
  async utm_attribution(ctx) {
    const { scope, win, utmGroup } = ctx; const W = scope.workspaceId; const P = scope.projectId;
    const g = UTM_GROUPS.includes(utmGroup) ? utmGroup : 'utm_source'; // whitelisted: the only name that reaches SQL
    const w = winSql('s.created_at', win); const mine = await mineJoin(scope, 's.contact_id', W, P);
    const label = { utm_source: 'UTM source', utm_medium: 'UTM medium', utm_campaign: 'UTM campaign' }[g];
    const pairs = await q(`SELECT CASE WHEN s.${g}='' THEN '(none)' ELSE s.${g} END AS grp, s.contact_id FROM crm_submissions s WHERE s.workspace_id=? AND s.project_id=?${w.sql}${mine.sql}`, [W, P, ...w.args, ...mine.args]);
    const iw = winSql('l.created_at', win);
    const intakeMine = await mineJoin(scope, 'l.contact_id', W, P);
    const intakeRows = await q(`SELECT l.contact_id, l.attribution FROM public_intake_leads l WHERE l.workspace_id=? AND l.project_id=? AND l.dry_run=0 AND l.attribution IS NOT NULL${iw.sql}${intakeMine.sql}`, [W, P, ...iw.args, ...intakeMine.args]);
    const groups = new Map();
    const add = (grp, contactId) => {
      const key = grp || '(none)';
      if (!groups.has(key)) groups.set(key, { grp: key, submissions: 0, contacts: new Set() });
      const bucket = groups.get(key);
      bucket.submissions += 1;
      const id = Number(contactId);
      if (Number.isSafeInteger(id) && id > 0) bucket.contacts.add(id);
    };
    for (const row of pairs) add(row.grp, row.contact_id);
    for (const row of intakeRows) add(intakeChannelFields(row.attribution)[g] || '(none)', row.contact_id);
    const everyone = [...new Set([...groups.values()].flatMap((bucket) => [...bucket.contacts]))];
    const wonIds = new Set();
    if (everyone.length) {
      const won = await q(`SELECT DISTINCT contact_id FROM crm_opportunities WHERE workspace_id=? AND status='won' AND contact_id IN (${everyone.map(() => '?').join(',')})`, [W, ...everyone]);
      for (const row of won) wonIds.add(Number(row.contact_id));
    }
    const rows = [...groups.values()].map((bucket) => ({
      grp: bucket.grp,
      submissions: bucket.submissions,
      contacts: bucket.contacts.size,
      won: [...bucket.contacts].filter((id) => wonIds.has(id)).length,
    }));
    rows.sort((a, b) => n(b.submissions) - n(a.submissions) || String(a.grp).localeCompare(String(b.grp)));
    const total = rows.reduce((t, r) => t + n(r.submissions), 0);
    return {
      kpis: [{ label: 'Form submissions', value: total, sub: `grouped by ${label.toLowerCase()}` }],
      tables: [{ title: `Submissions by ${label.toLowerCase()}`, columns: [col('grp', label), col('submissions', 'Submissions', { kind: 'int' }), col('contacts', 'Contacts', { kind: 'int' }), col('won', 'With a won deal', { kind: 'int' })], rows: rows.map((r) => ({ grp: r.grp, submissions: n(r.submissions), contacts: n(r.contacts), won: n(r.won) })), note: total ? undefined : NO_DATA }],
    };
  },
};

export const W71_KEYS = Object.keys(BUILDERS);
// Widgets whose queries honour both ends of the window, so the trend badge can compare with the period before.
export const W71_TREND_KEYS = new Set(['lost_reasons', 'email_activity', 'sms_activity', 'call_activity', 'site_visitors', 'appointments_by_service', 'rentals_activity', 'utm_attribution']);
export async function buildW71(key, ctx) { return BUILDERS[key] ? BUILDERS[key](ctx) : null; }
