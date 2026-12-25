// CEO operating dashboard: ONE owner screen that assembles the live figures
// the business already keeps — Books (via the boardroom metrics), the CRM
// pipeline, Field jobs, the weekly scorecard, the owner's RankHub (harness)
// approval queue and the board register. It stores nothing and computes
// nothing of its own:
// every panel is a direct read through the same reader the source tool uses,
// and every figure is labelled with that source. Dark unless CEO_DASHBOARD=1.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { directOwner } from '../launch/feature-panel.js';
import { boardMetrics, boardPeriod, localToday } from './ros-boardroom-metrics.js';
import { readRegister } from './ros-boardroom-register.js';
import { loadWeekly } from './weekly-scorecard.js';
import { listApprovals as listHarnessApprovals } from '../harness/policy.js';
import { openTotals } from '../books/qbo.js';
import { dollars } from '../books/charts.js';

const money = cents => cents == null ? '—' : (String(cents).startsWith('-') ? '−$' : '$') + dollars(cents).replace(/^-/, '');
const percent = n => n == null ? '—' : n.toFixed(1) + '%';

export const CEO_ROOT = '/ros/grow/ceo';
export const ceoDashboardEnabled = () => config.ceoDashboard === true;

const keys = s => [s.workspaceId, s.projectId];
// A deal with no contact still counts; a sampled/archived/merged contact's does not.
const realContact = 'COALESCE(c.is_sample,0)=0 AND c.deleted_at IS NULL AND c.archived_at IS NULL AND c.merged_into_id IS NULL';

// Open pipeline, grouped by stage — the same scoping the weekly scorecard's
// CRM reads use (non-sample, unarchived, real contacts only).
async function pipeline(scope) {
  const rows = await q(`SELECT st.name AS stage, COUNT(*) AS deals,
      SUM(COALESCE(o.amount_cents,0)) AS amount, SUM(COALESCE(o.amount_cents,0)<=0) AS unpriced
    FROM crm_opportunities o
    JOIN crm_stages st ON st.id=o.stage_id AND st.workspace_id=o.workspace_id
    LEFT JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id AND c.project_id=o.project_id
    WHERE o.workspace_id=? AND o.project_id=? AND o.status='open' AND o.archived_at IS NULL AND o.is_sample=0
      AND ${realContact}
    GROUP BY st.id, st.name ORDER BY MIN(st.position), st.id`, keys(scope));
  const stages = rows.map(r => ({ stage: r.stage, deals: Number(r.deals), amount: String(r.amount ?? 0), unpriced: Number(r.unpriced) }));
  return {
    stages,
    deals: stages.reduce((n, s) => n + s.deals, 0),
    amount: String(stages.reduce((n, s) => n + BigInt(s.amount), 0n)),
    unpriced: stages.reduce((n, s) => n + s.unpriced, 0),
  };
}

// Jobs in flight: live Field jobs by status label, plus the aged Needs Bid
// queue (open bids sitting untouched for over a week).
async function jobs(scope, today) {
  const live = `workspace_id=? AND project_id=? AND deleted_at IS NULL AND archived_at IS NULL`;
  const rows = await q(`SELECT status, COUNT(*) AS count FROM field_jobs WHERE ${live} GROUP BY status ORDER BY count DESC, status`, keys(scope));
  const byStatus = rows.map(r => ({ status: r.status, count: Number(r.count) }));
  const inFlight = byStatus.filter(r => !['Paid', 'Canceled'].includes(r.status)).reduce((n, r) => n + r.count, 0);
  const aged = await one(`SELECT COUNT(*) AS count, MAX(DATEDIFF(?, DATE(created_at))) AS oldest_days
    FROM field_jobs WHERE ${live} AND status='Needs Bid' AND created_at < DATE_SUB(NOW(), INTERVAL 7 DAY)`,
  [today, ...keys(scope)]);
  return { byStatus, inFlight, total: byStatus.reduce((n, r) => n + r.count, 0),
    agedNeedsBid: { count: Number(aged?.count ?? 0), oldestDays: aged?.oldest_days == null ? null : Number(aged.oldest_days) } };
}

function scorecardSummary(weekly) {
  if (!weekly) return null;
  const misses = weekly.metrics
    .filter(m => m.current?.result === 'miss')
    .map(m => ({ key: m.key, label: m.label, streak: m.streak }));
  return {
    weekOf: weekly.current?.start ?? null, hits: weekly.summary.hits, misses: weekly.summary.misses,
    missing: weekly.summary.missing, unset: weekly.summary.unset, configured: weekly.summary.configured,
    missedMeasures: misses,
    openActions: weekly.actions.map(a => ({ key: a.key, label: weekly.metrics.find(m => m.key === a.key)?.label || a.key,
      note: a.note, owner: a.owner, due: a.due, overdue: !!a.overdue })),
    overdueActions: weekly.summary.overdue,
  };
}

// Assemble the whole screen. booksEnabled mirrors the boardroom: Books
// figures are only read when the caller may open the Books reports.
export async function assembleCeoDashboard(scope, { today = localToday(), booksEnabled = true } = {}) {
  const period = boardPeriod({}, today);
  const [board, register, weekly, pipe, jobCounts, approvals, totals, crewCount] = await Promise.all([
    boardMetrics(scope, period, booksEnabled, today),
    readRegister(scope, today),
    loadWeekly(scope).catch(() => null),
    pipeline(scope),
    jobs(scope, today),
    listHarnessApprovals(scope.workspaceId, { status: 'pending', projectId: scope.projectId, limit: 50 }).catch(() => null),
    booksEnabled ? openTotals(scope, 'ar', today).catch(() => null) : Promise.resolve(null),
    activeCrew(scope).catch(() => 0),
  ]);
  const hiringSignal = { source: 'Field · Jobs board + Field workers (hiring forecast capacity)',
    ...hiringSignalFrom({ agedNeedsBid: jobCounts.agedNeedsBid, inFlight: jobCounts.inFlight, activeWorkers: crewCount }) };
  // Receivables come from the shared openTotals read — Job A/R ∪ issued
  // invoices, the same single source the Brief/Today/Money use — NOT the
  // boardroom's invoice-only figure (which read $0 while Job A/R was owed).
  // The two parts stay labelled; the fallback (Books not readable) keeps the
  // boardroom shape with the parts null rather than inventing a split.
  const sumKind = kind => totals.rows.filter(r => r.kind === kind).reduce((n, r) => n + Number(r.balance_cents || 0), 0);
  const receivables = totals
    ? { open: String(totals.balance_cents), jobAr: String(sumKind('ar')), invoicesOpen: String(sumKind('invoice')),
        overdue: String(totals.overdue_cents), count: totals.count }
    : { ...board.receivables, jobAr: null, invoicesOpen: null };
  const boardDue = register.items
    .filter(i => i.pending)
    .sort((a, b) => a.due.localeCompare(b.due))
    .slice(0, 5)
    .map(i => ({ id: i.id, kind: i.kind, title: i.title, lead: i.lead, due: i.due, state: i.state, late: i.late, soon: i.soon }));
  return {
    today, period: { from: period.from, to: period.to },
    money: { source: 'Books · Boardroom statements', books: board.books, receivables,
      billed: board.sales.current.billed, invoices: board.sales.current.invoices },
    pipeline: { source: 'CRM · Open opportunities', ...pipe },
    jobs: { source: 'Field · Jobs board', ...jobCounts },
    hiringSignal,
    scorecard: { source: 'Grow · Weekly scorecard', ...(scorecardSummary(weekly) || { unavailable: true }) },
    approvals: approvals == null
      ? { source: 'RankHub approvals', unavailable: true }
      : { source: 'RankHub approvals', waiting: approvals.length,
          top: approvals.slice(0, 5).map(a => ({ id: a.id, title: a.reason || `${a.tool} · ${a.action}`,
            tool: a.tool, action: a.action, expires: a.expires_at ?? null,
            due: a.expires_at ? String(a.expires_at instanceof Date ? a.expires_at.toISOString() : a.expires_at).slice(0, 16).replace('T', ' ') : null })) },
    board: { source: 'Boardroom · Board register', overdue: register.overdue, dueSoon: register.soon, next: boardDue },
    links: {
      today: '/ros/today?project=' + scope.projectId,
      board: '/ros/grow/board?project=' + scope.projectId,
      scorecard: '/ros/grow/scorecard?project=' + scope.projectId,
      approvals: '/ros/harness?project=' + scope.projectId,
      pipeline: '/ros/pipeline?project=' + scope.projectId,
      jobs: '/ros/jobs?project=' + scope.projectId,
      hiring: '/ros/grow/hiring?project=' + scope.projectId,
      money: '/ros/money?project=' + scope.projectId,
    },
  };
}

// Hiring trigger (gap #10): a READ-ONLY signal joining the jobs panel's own
// aged Needs Bid + in-flight figures (the jobs() read above — never a parallel
// count) to capacity. Capacity is the same workforce read the hiring forecast
// itself uses: hiring-store evidence() counts field_workers with active=1 for
// the scope (live.active, which prefill turns into crew hours). No writes, no
// posting, no tasks, no notifications — the signal renders from live reads.
export const HIRING_SIGNAL_THRESHOLDS = Object.freeze({
  agedDays: 7,          // a Needs Bid job is "aged" once older than this (same 7 days as the jobs panel)
  watchAgedCount: 2,    // aged Needs Bid count at/above which the level is WATCH
  hireAgedCount: 5,     // aged Needs Bid count at/above which the level is HIRE
  watchInFlightPerCrew: 3, // in-flight jobs per active crew member at/above which the level is WATCH
  hireInFlightPerCrew: 6,  // in-flight jobs per active crew member at/above which the level is HIRE
});

export function hiringSignalFrom({ agedNeedsBid, inFlight, activeWorkers }) {
  const t = HIRING_SIGNAL_THRESHOLDS;
  const known = Number.isSafeInteger(activeWorkers) && activeWorkers > 0;
  const capacity = known
    ? { known: true, activeWorkers, note: null }
    : { known: false, activeWorkers: null, note: 'Capacity unknown — no active crew records for this business, so this is a backlog-only signal.' };
  const inFlightPerCrew = known ? Math.round((inFlight / activeWorkers) * 100) / 100 : null;
  let level = 'ok';
  if (agedNeedsBid.count >= t.watchAgedCount || (known && inFlightPerCrew >= t.watchInFlightPerCrew)) level = 'watch';
  if (agedNeedsBid.count >= t.hireAgedCount || (known && inFlightPerCrew >= t.hireInFlightPerCrew)) level = 'hire';
  return {
    level, label: level.toUpperCase(),
    agedNeedsBid: { count: agedNeedsBid.count, oldestDays: agedNeedsBid.oldestDays, thresholdDays: t.agedDays },
    inFlight, inFlightPerCrew,
    capacity, capacityNote: capacity.note,
    basis: known ? 'backlog-and-capacity' : 'backlog-only',
    thresholds: t,
    rule: `HIRE when aged Needs Bid count is at least ${t.hireAgedCount} or in-flight jobs per active crew member is at least ${t.hireInFlightPerCrew}; ` +
      `WATCH when aged Needs Bid count is at least ${t.watchAgedCount} or in-flight jobs per active crew member is at least ${t.watchInFlightPerCrew}. ` +
      `Aged means a Needs Bid job older than ${t.agedDays} days.`,
  };
}

async function activeCrew(scope) {
  const row = await one('SELECT COUNT(*) AS n FROM field_workers WHERE workspace_id=? AND project_id=? AND active=1', keys(scope));
  return Number(row?.n ?? 0);
}

const guard = handler => async (req, reply) => {
  reply.header('Cache-Control', 'private, no-store');
  if (!ceoDashboardEnabled()) return reply.code(404).send({ error: 'Not found.' });
  if (!directOwner(req.auth)) return reply.code(403).send({ error: 'Only the workspace owner can open the CEO dashboard.' });
  try {
    return await handler(req, reply, req.packScope);
  } catch (err) {
    if (err.crm && [400, 403, 404, 409].includes(err.statusCode)) return reply.code(err.statusCode).send({ error: err.message });
    throw err;
  }
};

export function registerCeoDashboard(app, { page, routes }) {
  app.get('/ros/grow/ceo', guard(async (req, reply, scope) => {
    const view = await assembleCeoDashboard(scope, { booksEnabled: req.canOpenRelated('/ros/money/1099') });
    return page(req, reply, 'ros/page-ceo-dashboard.ejs', { projectId: scope.projectId, view, money, percent }, view, '/ros/grow?project=' + scope.projectId);
  }));
  routes.push('GET ' + CEO_ROOT);
}
