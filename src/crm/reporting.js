// CRM reporting (GHL lane batch B8): the Dashboard and Attribution numbers, from our own tables only. Every figure is a
// count or sum of stored rows inside the chosen window; nothing is estimated and nothing calls a provider.
import { deniedStageSql } from './pipeline-access.js'; // W1.3
import { q, one } from '../db.js';
import { GOOGLE_STARS } from './reputation.js';
import { contactOwnSql, dealOwnSql, crmOwnerOnly } from '../field/job-access.js'; // W1.7 D-A1-129: only-my-records logins
import { intakeAsTouches, sortTouches } from './intake-display.js';

const DAYS = { '1m': 30, '6m': 182, '1y': 365, '2y': 730, all: 36500 };
export const windowDays = (range) => DAYS[range] || 182;
const since = (range) => new Date(Date.now() - windowDays(range) * 86400000);
const n = (v) => Number(v || 0);

// W1.7 D-A1-129: the same dashboard, counted over the contacts and deals this login may see. Tasks are the login's own; money owed and
// collected, reviews and the shared inbox are workspace-wide and are not shown to a login limited to its own records.
async function mineDashboard(scope, range) {
  const from = since(range); const W = scope.workspaceId; const P = scope.projectId;
  const mine = await contactOwnSql(scope, 'c'); const own = await dealOwnSql(scope, 'o'); const me = await crmOwnerOnly(scope);
  const dn = await deniedStageSql(scope, 'o.stage_id'); const dns = await deniedStageSql(scope, 's.id');
  const newContacts = n((await one(`SELECT COUNT(*) AS n FROM crm_contacts c WHERE c.workspace_id=? AND c.project_id=? AND c.merged_into_id IS NULL AND c.archived_at IS NULL AND c.created_at>=?${mine.sql}`, [W, P, from, ...mine.args]))?.n);
  const openDeals = await one(`SELECT COUNT(*) AS n, COALESCE(SUM(o.amount_cents),0) AS c FROM crm_opportunities o WHERE o.workspace_id=? AND o.project_id=? AND o.archived_at IS NULL AND o.status='open'${dn.sql}${own.sql}`, [W, P, ...dn.args, ...own.args]);
  const closed = await q(`SELECT o.status, COUNT(*) AS n, COALESCE(SUM(o.amount_cents),0) AS c FROM crm_opportunities o WHERE o.workspace_id=? AND o.project_id=? AND o.archived_at IS NULL AND o.status IN ('won','lost','abandoned') AND COALESCE(o.closed_at, o.created_at)>=?${dn.sql}${own.sql} GROUP BY o.status`, [W, P, from, ...dn.args, ...own.args]);
  const closedAssumed = n((await one(`SELECT COUNT(*) AS n FROM crm_opportunities o WHERE o.workspace_id=? AND o.project_id=? AND o.archived_at IS NULL AND o.status IN ('won','lost','abandoned') AND o.closed_at_source='backfill' AND o.closed_at>=?${dn.sql}${own.sql}`, [W, P, from, ...dn.args, ...own.args]))?.n);
  const by = Object.fromEntries(closed.map((r) => [r.status, { n: n(r.n), c: n(r.c) }]));
  const won = by.won || { n: 0, c: 0 }; const lost = (by.lost?.n || 0) + (by.abandoned?.n || 0);
  const appts = await q(`SELECT a.status, COUNT(*) AS n FROM crm_appointments a WHERE a.workspace_id=? AND a.project_id=? AND a.start_ms>=? AND (a.assigned_user_id=? OR a.contact_id IN (SELECT c.id FROM crm_contacts c WHERE c.workspace_id=a.workspace_id AND c.project_id=a.project_id${mine.sql})) GROUP BY a.status`, [W, P, from.getTime(), me, ...mine.args]);
  const ap = Object.fromEntries(appts.map((r) => [r.status, n(r.n)]));
  const attended = (ap.showed || 0) + (ap.noshow || 0);
  const overdue = n((await one('SELECT COUNT(*) AS n FROM crm_tasks WHERE workspace_id=? AND project_id=? AND completed_at IS NULL AND due_at < NOW() AND assignee_id=?', [W, P, me]))?.n);
  const stages = await q(`SELECT p.name AS pipeline, s.name AS stage, s.position, COUNT(o.id) AS deals, COALESCE(SUM(o.amount_cents),0) AS cents
    FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id
    LEFT JOIN crm_opportunities o ON o.stage_id=s.id AND o.workspace_id=s.workspace_id AND o.archived_at IS NULL AND o.status='open'${own.sql}
    WHERE s.workspace_id=? AND p.project_id=?${dns.sql} GROUP BY p.id, p.name, s.id, s.name, s.position ORDER BY p.id, s.position`, [...own.args, W, P, ...dns.args]);
  const sources = await q(`SELECT c.source, COUNT(*) AS n FROM crm_contacts c WHERE c.workspace_id=? AND c.project_id=? AND c.merged_into_id IS NULL AND c.archived_at IS NULL AND c.created_at>=?${mine.sql} GROUP BY c.source ORDER BY n DESC`, [W, P, from, ...mine.args]);
  return {
    range, days: windowDays(range), newContacts, restricted: true,
    openDeals: { count: n(openDeals.n), cents: n(openDeals.c) },
    won: { count: won.n, cents: won.c, closedAssumed }, lost, winRate: won.n + lost ? Math.round((won.n / (won.n + lost)) * 1000) / 10 : null,
    appointments: { confirmed: ap.confirmed || 0, showed: ap.showed || 0, noshow: ap.noshow || 0, cancelled: ap.cancelled || 0, showRate: attended ? Math.round(((ap.showed || 0) / attended) * 1000) / 10 : null },
    overdueTasks: overdue, unread: 0, reviews: { count: 0, average: null },
    owedCents: 0, collectedCents: 0,
    stages: stages.map((r) => ({ pipeline: r.pipeline, stage: r.stage, deals: n(r.deals), cents: n(r.cents) })),
    sources: sources.map((r) => ({ source: r.source, contacts: n(r.n) })),
  };
}

export async function dashboard(scope, range = '6m') {
  if (await crmOwnerOnly(scope) != null) return mineDashboard(scope, range);
  const from = since(range); const W = scope.workspaceId; const P = scope.projectId;
  const one1 = async (sql, args) => n((await one(sql, args))?.n);
  const newContacts = await one1('SELECT COUNT(*) AS n FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND archived_at IS NULL AND created_at>=?', [W, P, from]);
  const dn = await deniedStageSql(scope); // W1.3 GHL-103: the numbers leave out pipelines this login may not use
  const openDeals = await one('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents),0) AS c FROM crm_opportunities WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND status=\'open\'', [W, P, ...dn.args]);
  const closed = await q("SELECT status, COUNT(*) AS n, COALESCE(SUM(amount_cents),0) AS c FROM crm_opportunities WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND status IN ('won','lost','abandoned') AND COALESCE(closed_at, created_at)>=? " + dn.sql + " GROUP BY status", [W, P, from, ...dn.args]); // repair-09: the closing period, not the creation date
  const closedAssumed = await one1("SELECT COUNT(*) AS n FROM crm_opportunities WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND status IN ('won','lost','abandoned') AND closed_at_source='backfill' AND closed_at>=?" + dn.sql, [W, P, from, ...dn.args]);
  const by = Object.fromEntries(closed.map((r) => [r.status, { n: n(r.n), c: n(r.c) }]));
  const won = by.won || { n: 0, c: 0 }; const lost = (by.lost?.n || 0) + (by.abandoned?.n || 0);
  const appts = await q('SELECT status, COUNT(*) AS n FROM crm_appointments WHERE workspace_id=? AND project_id=? AND start_ms>=? GROUP BY status', [W, P, from.getTime()]);
  const ap = Object.fromEntries(appts.map((r) => [r.status, n(r.n)]));
  const attended = (ap.showed || 0) + (ap.noshow || 0);
  const overdue = await one1('SELECT COUNT(*) AS n FROM crm_tasks WHERE workspace_id=? AND project_id=? AND completed_at IS NULL AND due_at < NOW()', [W, P]);
  const unread = await one1("SELECT COUNT(*) AS n FROM crm_conversations v LEFT JOIN crm_conversation_reads r ON r.conversation_id=v.id AND r.user_id=? WHERE v.workspace_id=? AND v.project_id=? AND v.status='open' AND v.last_message_id > COALESCE(r.last_read_id,0)", [scope.userId ?? 0, W, P]);
  // Live fix 2026-10-12: reviews in the window are crm_reviews plus the Google reviews fetched on Local (`reviews`, the
  // same rows Reputation lists), averaged together by weight, never as an average of two averages.
  const own = await one('SELECT COUNT(*) AS n, COALESCE(SUM(rating),0) AS s FROM crm_reviews WHERE workspace_id=? AND project_id=? AND reviewed_at>=?', [W, P, from.toISOString().slice(0, 10)]);
  const gRev = await one(`SELECT COUNT(*) AS n, COALESCE(SUM(${GOOGLE_STARS}),0) AS s FROM reviews WHERE project_id=? AND rating IS NOT NULL AND review_time>=?`, [P, from]).catch(() => null);
  const revN = n(own?.n) + n(gRev?.n);
  const rev = { n: revN, a: revN ? (n(own?.s) + n(gRev?.s)) / revN : null };
  const stages = await q(`SELECT p.name AS pipeline, s.name AS stage, s.position, COUNT(o.id) AS deals, COALESCE(SUM(o.amount_cents),0) AS cents
    FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id
    LEFT JOIN crm_opportunities o ON o.stage_id=s.id AND o.workspace_id=s.workspace_id AND o.archived_at IS NULL AND o.status='open'
    WHERE s.workspace_id=? AND p.project_id=?${dn.sql.replace('stage_id', 's.id')} GROUP BY p.id, p.name, s.id, s.name, s.position ORDER BY p.id, s.position`, [W, P, ...dn.args]);
  const sources = await q('SELECT source, COUNT(*) AS n FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND archived_at IS NULL AND created_at>=? GROUP BY source ORDER BY n DESC', [W, P, from]);
  const invoice = await one("SELECT COALESCE(SUM(CASE WHEN status IN ('issued','partial') THEN total_cents - paid_cents - credited_cents ELSE 0 END),0) AS owed FROM crm_documents WHERE workspace_id=? AND project_id=? AND kind='invoice'", [W, P]);
  const collected = await one1('SELECT COALESCE(SUM(amount_cents),0) AS n FROM crm_manual_payments WHERE workspace_id=? AND project_id=? AND received_on>=?', [W, P, from.toISOString().slice(0, 10)]);
  return {
    range, days: windowDays(range), newContacts,
    openDeals: { count: n(openDeals.n), cents: n(openDeals.c) },
    // repair-09: closedAssumed = closed deals whose closing date was backfilled, not recorded
    won: { count: won.n, cents: won.c, closedAssumed }, lost, winRate: won.n + lost ? Math.round((won.n / (won.n + lost)) * 1000) / 10 : null,
    appointments: { confirmed: ap.confirmed || 0, showed: ap.showed || 0, noshow: ap.noshow || 0, cancelled: ap.cancelled || 0, showRate: attended ? Math.round(((ap.showed || 0) / attended) * 1000) / 10 : null },
    overdueTasks: overdue, unread, reviews: { count: n(rev?.n), average: rev?.a == null ? null : Math.round(Number(rev.a) * 100) / 100 },
    owedCents: n(invoice?.owed), collectedCents: collected,
    stages: stages.map((r) => ({ pipeline: r.pipeline, stage: r.stage, deals: n(r.deals), cents: n(r.cents) })),
    sources: sources.map((r) => ({ source: r.source, contacts: n(r.n) })),
  };
}

// First and latest touch per contact from submissions (UTM source, else referring host, else "direct"), falling back
// to how the contact was created (manual, import, booking). Leads, opportunities and won value per channel.
export const channelOf = (s) => (s.utm_source ? `${s.utm_source}${s.utm_medium ? ` / ${s.utm_medium}` : ''}` : s.referrer_host ? `referral: ${s.referrer_host}` : 'direct');
// Live fix 2026-10-12: archived contacts are left out of every contact count here (dashboard and attribution alike),
// as the CRM dashboard page already did (BUG-058); attribution counted them as leads.
export async function attribution(scope, range = '6m', model = 'first') {
  const from = since(range); const W = scope.workspaceId; const P = scope.projectId;
  const mine = await contactOwnSql(scope, 'c'); // W1.7 D-A1-129
  const contacts = await q(`SELECT c.id, c.source FROM crm_contacts c WHERE c.workspace_id=? AND c.project_id=? AND c.merged_into_id IS NULL AND c.archived_at IS NULL AND c.created_at>=?${mine.sql}`, [W, P, from, ...mine.args]);
  if (!contacts.length) return { model, range, rows: [], forms: [] };
  const ids = contacts.map((c) => c.id);
  const ph = ids.map(() => '?').join(',');
  const subs = sortTouches([
    ...(await q(`SELECT contact_id, id, created_at, utm_source, utm_medium, utm_campaign, referrer_host FROM crm_submissions WHERE workspace_id=? AND project_id=? AND contact_id IN (${ph})`, [W, P, ...ids])).map((row) => ({ ...row, touch_source: 'native' })),
    ...intakeAsTouches(await q(`SELECT contact_id, id, created_at, attribution FROM public_intake_leads WHERE workspace_id=? AND project_id=? AND dry_run=0 AND contact_id IN (${ph})`, [W, P, ...ids])),
  ]);
  const touch = new Map();
  for (const s of subs) {
    const id = Number(s.contact_id);
    if (model === 'first' && touch.has(id)) continue;
    touch.set(id, channelOf(s));
  }
  const dealMine = await dealOwnSql(scope, 'crm_opportunities');
  const deals = await q(`SELECT contact_id, status, amount_cents FROM crm_opportunities WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND contact_id IN (${ids.map(() => '?').join(',')})${(await deniedStageSql(scope)).sql}${dealMine.sql}`, [W, P, ...ids, ...(await deniedStageSql(scope)).args, ...dealMine.args]);
  const agg = new Map();
  for (const c of contacts) {
    const ch = touch.get(Number(c.id)) || `${c.source} (no form)`;
    if (!agg.has(ch)) agg.set(ch, { channel: ch, leads: 0, opportunities: 0, won: 0, wonCents: 0 });
    agg.get(ch).leads++;
  }
  for (const d of deals) {
    const c = contacts.find((x) => Number(x.id) === Number(d.contact_id)); const ch = touch.get(Number(d.contact_id)) || `${c.source} (no form)`;
    const a = agg.get(ch); a.opportunities++; if (d.status === 'won') { a.won++; a.wonCents += n(d.amount_cents); }
  }
  if (mine.sql) return { model, range, rows: [...agg.values()].sort((x, y) => y.leads - x.leads), forms: [] }; // W1.7: form totals are workspace-wide
  const forms = await q(`SELECT f.title, f.form_type, COUNT(s.id) AS submissions, SUM(CASE WHEN o.status='won' THEN 1 ELSE 0 END) AS won
    FROM crm_forms f LEFT JOIN crm_submissions s ON s.form_id=f.id AND s.workspace_id=f.workspace_id AND s.created_at>=?
    LEFT JOIN crm_opportunities o ON o.id=s.opportunity_id AND o.workspace_id=s.workspace_id
    WHERE f.workspace_id=? AND f.project_id=? GROUP BY f.id, f.title, f.form_type ORDER BY submissions DESC`, [from, W, P]);
  return { model, range, rows: [...agg.values()].sort((a, b) => b.leads - a.leads), forms: forms.map((f) => ({ title: f.title, type: f.form_type || 'form', submissions: n(f.submissions), won: n(f.won) })) };
}
