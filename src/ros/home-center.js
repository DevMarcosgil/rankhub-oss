// ROS Home — Business Center (2026-12-19, owner-approved redesign of the App
// Library home). Flag ROS_HOME_CENTER (opt-in, carried by deploy.py). When on,
// /library renders the business center: money, pipeline, waiting-on-you
// approvals, needs attention, one next move, then the person's swipeable app
// screens. When off, the shipped library home renders untouched.
//
// Every number here is real data, workspace + project scoped, integer cents.
// Sources: open A/R items (books/open-items, the same list Payments reads),
// processor + manual payments received this week, draft documents, the field
// job board, the harness approval queue, standing routine findings, and the
// CRM task list (the R-58 co-pilot sweep writes [Co-Pilot] tasks there).
import { q, one } from '../db.js';
import { translator, outboundLocale } from '../i18n.js';

export function homeCenterEnabled(env = process.env) {
  return env.ROS_HOME_CENTER === '1';
}

// Whole dollars stay whole ($1,390); cents show when present ($2,007.50) —
// the same rule the deterministic Today uses, so Home can never disagree
// with Payments to the cent.
export function formatCents(cents) {
  if (!Number.isInteger(cents)) return '—';
  const hasCents = cents % 100 !== 0;
  return '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: hasCents ? 2 : 0, maximumFractionDigits: 2 });
}

const plural = (n, oneWord, manyWord) => (n === 1 ? oneWord : manyWord);

export function buildHomeCenterModel({
  project = null,
  dateLabel = '',
  openJobs = 0,
  money = {},
  pipeline = {},
  approvals = {},
  attention = [],
  nextMove = null,
  tr = translator('en'),
} = {}) {
  const owedCents = Number.isInteger(money.owedCents) ? money.owedCents : null;
  const waiting = approvals.count > 0
    ? {
        count: approvals.count,
        topLabel: approvals.top ? `#${approvals.top.id} — ${approvals.top.title}` : '',
        // The ROS approvals surface is the AI permissions page (the ROS twin
        // of the Classic queue): it renders this same pending queue with
        // working approve/reject. It must carry the project — the bare
        // '/harness/approvals' this card used to emit has no project, and
        // that route's scope check answers 404 {"error":"not_found"}, which
        // the browser shows as a black screen of raw JSON (Dec 21/22, 2026).
        href: project?.id ? `/ros/settings/ai-permissions?project=${project.id}` : '/ros/settings/ai-permissions',
        // Classic Home (2026-12-20) renders the queue as rows; ROS ignores this.
        items: Array.isArray(approvals.items) ? approvals.items.slice(0, 5) : [],
      }
    : null;
  const pulseParts = [tr(openJobs === 1 ? '{n} open job' : '{n} open jobs', { n: openJobs })];
  if (owedCents) pulseParts.push(tr('{amount} to collect', { amount: formatCents(owedCents) }));
  if (waiting) pulseParts.push(tr(waiting.count === 1 ? '{n} decision waiting on you' : '{n} decisions waiting on you', { n: waiting.count }));
  return {
    project,
    dateLabel,
    pulse: pulseParts.join(' · '),
    money: {
      weekIn: { display: formatCents(money.weekInCents ?? null), note: money.weekInNote || '' },
      owed: {
        display: formatCents(owedCents),
        note: owedCents === null ? '' : money.owedOldestDays
          ? tr('{n} open · oldest {d}d', { n: money.owedCount || 0, d: money.owedOldestDays })
          : tr('{n} open balances', { n: money.owedCount || 0 }),
      },
      drafts: {
        display: formatCents(Number.isInteger(money.draftsCents) ? money.draftsCents : null),
        note: money.draftsCount ? tr('{n} priced, not sent', { n: money.draftsCount }) : '',
      },
    },
    pipeline: {
      needsBid: pipeline.needsBid || 0,
      bidSubmitted: pipeline.bidSubmitted || 0,
      sold: pipeline.sold || 0,
      bidsOut: { display: formatCents(Number.isInteger(pipeline.bidsOutCents) ? pipeline.bidsOutCents : null) },
      scheduled: pipeline.scheduled || 0,
      inProgress: pipeline.inProgress || 0,
      aging: pipeline.aging || null,
    },
    waiting,
    attention: (Array.isArray(attention) ? attention : []).slice(0, 5),
    nextMove: nextMove || null,
  };
}

export function buildTodayCenterModel({ dueTasks = [], calls = [] } = {}) {
  return {
    dueTasks: Array.isArray(dueTasks) ? dueTasks : [],
    calls: { count: (calls || []).length, items: calls || [] },
  };
}

// ---------------------------------------------------------------------------
// Live loaders. Every query is workspace + project scoped; each source fails
// soft to empty/null so a partial install never 500s Home or Today.
const soft = (p, fallback) => p.catch(() => fallback);
const dayMs = 86400000;
const daysBetween = (a, b) => Math.floor((a - b) / dayMs);

function mondayOf(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  const dow = (d.getDay() + 6) % 7; // Monday = 0
  d.setDate(d.getDate() - dow);
  return d;
}
const sqlDate = (d) => d.toISOString().slice(0, 10);
const sqlDateTime = (d) => d.toISOString().slice(0, 19).replace('T', ' ');

async function loadMoney(scope, now, tr = translator('en')) {
  const weekStart = sqlDate(mondayOf(now));
  const [tx, manual, drafts] = await Promise.all([
    soft(q(`SELECT COALESCE(SUM(amount_cents - refunded_cents), 0) AS total, COUNT(*) AS n
            FROM crm_pay_transactions
            WHERE workspace_id = ? AND project_id = ? AND status IN ('succeeded', 'paid', 'completed')
              AND DATE(created_at) >= ?`, [scope.workspaceId, scope.projectId, weekStart]), []),
    soft(q(`SELECT COALESCE(SUM(amount_cents), 0) AS total, COUNT(*) AS n
            FROM crm_manual_payments
            WHERE workspace_id = ? AND project_id = ? AND received_on >= ?`, [scope.workspaceId, scope.projectId, weekStart]), []),
    soft(q(`SELECT COALESCE(SUM(total_cents), 0) AS total, COUNT(*) AS n
            FROM crm_documents d
            WHERE d.workspace_id = ? AND d.project_id = ? AND d.kind IN ('proposal', 'estimate') AND d.status = 'draft'
              AND NOT EXISTS (SELECT 1 FROM field_proposals p WHERE p.document_id = d.id AND p.deleted_at IS NOT NULL)`,
      [scope.workspaceId, scope.projectId]), []),
  ]);
  const weekInCents = Number(tx[0]?.total || 0) + Number(manual[0]?.total || 0);
  const weekCount = Number(tx[0]?.n || 0) + Number(manual[0]?.n || 0);
  let owed = { owedCents: null, owedCount: 0, owedOldestDays: 0 };
  try {
    const { listOpenItems } = await import('../books/open-items.js');
    const open = await listOpenItems(scope, 'ar', { state: 'open' }, sqlDate(now));
    const rows = (open.rows || []).filter((r) => Number(r.balance_cents) !== 0);
    owed = {
      owedCents: Number(open.shown_balance_cents ?? 0),
      owedCount: rows.length,
      owedOldestDays: rows.reduce((max, r) => Math.max(max, Number(r.age) || 0), 0),
    };
  } catch { /* owed stays null-honest */ }
  return {
    weekInCents,
    weekInNote: weekCount ? tr(weekCount === 1 ? '{n} payment since Monday' : '{n} payments since Monday', { n: weekCount }) : tr('Nothing in yet this week'),
    ...owed,
    draftsCents: Number(drafts[0]?.total || 0),
    draftsCount: Number(drafts[0]?.n || 0),
  };
}

async function loadPipeline(scope, now) {
  const rows = await soft(q(`SELECT status, COUNT(*) AS n, COALESCE(SUM(price_cents), 0) AS total
                             FROM field_jobs
                             WHERE workspace_id = ? AND project_id = ? AND archived_at IS NULL AND deleted_at IS NULL
                             GROUP BY status`, [scope.workspaceId, scope.projectId]), []);
  const by = Object.fromEntries(rows.map((r) => [r.status, r]));
  const count = (s) => Number(by[s]?.n || 0);
  const agingRow = await soft(one(`SELECT id, job_code, status_changed_at, created_at FROM field_jobs
                                   WHERE workspace_id = ? AND project_id = ? AND status = 'Needs Bid'
                                     AND archived_at IS NULL AND deleted_at IS NULL
                                   ORDER BY COALESCE(status_changed_at, created_at) ASC LIMIT 1`,
    [scope.workspaceId, scope.projectId]), null);
  let aging = null;
  if (agingRow) {
    const since = new Date(agingRow.status_changed_at || agingRow.created_at);
    aging = { code: agingRow.job_code, days: Math.max(0, daysBetween(now, since)), jobId: agingRow.id };
  }
  return {
    needsBid: count('Needs Bid'),
    bidSubmitted: count('Bid Submitted'),
    sold: count('Sold'),
    bidsOutCents: Number(by['Bid Submitted']?.total || 0),
    scheduled: count('Scheduled'),
    inProgress: count('In Progress'),
    openJobs: rows.reduce((sum, r) => sum + (['Paid', 'Canceled'].includes(r.status) ? 0 : Number(r.n || 0)), 0),
    aging,
  };
}

async function loadApprovals(scope) {
  try {
    const { listApprovals } = await import('../harness/policy.js');
    const rows = await listApprovals(scope.workspaceId, { status: 'pending', projectId: scope.projectId, limit: 50 });
    const live = (rows || []).filter((a) => a.status === 'pending');
    const top = live[0] || null;
    const label = (a) => String(a.reason || `${a.tool} · ${a.action}`).slice(0, 140);
    return {
      count: live.length,
      top: top ? { id: top.id, title: label(top) } : null,
      items: live.slice(0, 5).map((a) => ({ id: a.id, title: label(a), expiresAt: a.expires_at || null })),
    };
  } catch { return { count: 0, top: null, items: [] }; }
}

async function loadAttention(scope, now, pipeline, tr = translator('en')) {
  const items = [];
  const drafts = await soft(q(`SELECT id, number, kind, total_cents, updated_at, field_job_id FROM crm_documents d
                                WHERE d.workspace_id = ? AND d.project_id = ? AND d.kind IN ('proposal', 'estimate') AND d.status = 'draft'
                                AND NOT EXISTS (SELECT 1 FROM field_proposals p WHERE p.document_id = d.id AND p.deleted_at IS NOT NULL)
                                ORDER BY updated_at ASC LIMIT 10`, [scope.workspaceId, scope.projectId]), []);
  for (const d of drafts) {
    const days = Math.max(0, daysBetween(now, new Date(d.updated_at)));
    const label = tr(d.kind === 'estimate' ? 'Estimate' : 'Proposal');
    // kind/docId/jobId ride along so the Classic home can deep-link a draft
    // straight into its editor; the ROS template ignores them.
    const ref = { kind: d.kind, docId: Number(d.id), jobId: d.field_job_id == null ? null : Number(d.field_job_id) };
    if (Number(d.total_cents) === 0) {
      items.push({ tone: 'amber', title: tr('{label} draft {num} is $0', { label, num: d.number || `#${d.id}` }), sub: tr('Draft saved with no price'), actionLabel: tr('Review'), href: '/field/proposals', ...ref });
    } else if (days >= 2) {
      items.push({ tone: 'amber', title: tr('{label} {num} unsent — {days} days', { label, num: d.number || `#${d.id}`, days }), sub: tr('{amount} priced, not sent', { amount: formatCents(Number(d.total_cents)) }), actionLabel: tr('Review'), href: d.kind === 'estimate' ? '/field/estimates' : '/field/proposals', ...ref });
    }
    if (items.length >= 3) break;
  }
  if (pipeline.aging && pipeline.aging.days >= 7) {
    items.push({
      tone: 'red', title: tr('{code} — {days} days in Needs Bid', { code: pipeline.aging.code, days: pipeline.aging.days }),
      sub: tr('Still no price'), actionLabel: tr('Open'), href: `/field/job?project=${scope.projectId}&job=${pipeline.aging.jobId}`,
      kind: null, docId: null, jobId: pipeline.aging.jobId,
    });
  }
  const findings = await soft((async () => {
    const { isRoutinesEnabled } = await import('../flows/routines.js');
    if (!isRoutinesEnabled(process.env)) return [];
    return q(`SELECT id, title FROM va_routine_findings
              WHERE workspace_id = ? AND project_id = ? AND status = 'open'
              ORDER BY (severity = 'warn') DESC, id DESC LIMIT 3`, [scope.workspaceId, scope.projectId]);
  })(), []);
  for (const f of findings) {
    items.push({ tone: 'blue', title: f.title, sub: tr('Found by your standing routines'), actionLabel: tr('Open'), href: `/flows?project=${scope.projectId}`, kind: null, docId: null, jobId: null });
  }
  return items;
}

async function loadNextMove(scope, now, pipeline, tr = translator('en')) {
  const task = await soft(one(`SELECT id, title, due_at FROM crm_tasks
                                WHERE workspace_id = ? AND project_id = ? AND completed_at IS NULL AND parent_task_id IS NULL
                                  AND title LIKE '[Co-Pilot]%'
                                ORDER BY (due_at IS NULL), due_at ASC, id ASC LIMIT 1`,
    [scope.workspaceId, scope.projectId]), null);
  if (task) {
    const due = task.due_at ? new Date(task.due_at) : null;
    const sub = !due ? tr('From the co-pilot sweep')
      : due < now ? tr('Overdue · was due {date}', { date: sqlDate(due) })
      : tr('Due {date}', { date: sqlDate(due) });
    return { title: String(task.title).replace(/^\[Co-Pilot\]\s*/, ''), sub, href: '/ros/tasks', cta: tr('Open tasks') };
  }
  if (pipeline.aging) {
    return {
      title: tr('Price {code} today — or close it.', { code: pipeline.aging.code }),
      sub: tr('{days} days unpriced is a leak, not a lead.', { days: pipeline.aging.days }),
      href: `/field/job?project=${scope.projectId}&job=${pipeline.aging.jobId}`,
      cta: tr('Open the job'),
    };
  }
  return null;
}

export async function loadHomeCenterData({ workspaceId, project, lang = 'en' }) {
  const scope = { workspaceId, projectId: project.id };
  const now = new Date();
  const tr = translator(lang);
  const [money, pipeline, approvals] = await Promise.all([
    loadMoney(scope, now, tr), loadPipeline(scope, now), loadApprovals(scope),
  ]);
  const [attention, nextMove] = await Promise.all([
    loadAttention(scope, now, pipeline, tr), loadNextMove(scope, now, pipeline, tr),
  ]);
  return buildHomeCenterModel({
    project, tr,
    dateLabel: now.toLocaleDateString(outboundLocale(lang), { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'America/New_York' }),
    openJobs: pipeline.openJobs,
    money, pipeline, approvals, attention, nextMove,
  });
}

// Today tab (flag on): due tasks + unreturned calls, the two sections the
// deterministic Today does not carry. Schedule and Morning Pulse keep coming
// from the existing Today view model.
export async function loadTodayCenterData({ workspaceId, project, lang = 'en' }) {
  const scope = { workspaceId, projectId: project.id };
  const now = new Date();
  const tr = translator(lang);
  const horizon = new Date(now.getTime() + dayMs); // overdue + today + tomorrow
  const taskRows = await soft(q(`SELECT id, title, due_at FROM crm_tasks
                                 WHERE workspace_id = ? AND project_id = ? AND completed_at IS NULL AND parent_task_id IS NULL
                                   AND due_at IS NOT NULL AND due_at < ?
                                 ORDER BY due_at ASC, id ASC LIMIT 5`,
    [scope.workspaceId, scope.projectId, sqlDateTime(horizon)]), []);
  const dueTasks = taskRows.map((t) => {
    const due = new Date(t.due_at);
    const label = due < mondayOf(now) ? tr('Overdue · due {date}', { date: sqlDate(due) })
      : sqlDate(due) === sqlDate(now) ? tr('Due today')
      : tr('Due tomorrow, {date}', { date: due.toLocaleDateString(outboundLocale(lang), { month: 'short', day: 'numeric', timeZone: 'America/New_York' }) });
    const copilot = String(t.title).startsWith('[Co-Pilot]');
    return {
      id: t.id,
      title: String(t.title).replace(/^\[Co-Pilot\]\s*/, ''),
      dueLabel: label,
      source: copilot ? '[Co-Pilot] sweep' : '',
      href: '/ros/tasks',
    };
  });
  const callRows = await soft(q(`SELECT l.id, l.called_at, c.name AS contact_name, c.phone AS contact_phone, d.label AS disposition_label
                                 FROM crm_call_logs l
                                 LEFT JOIN crm_contacts c ON c.id = l.contact_id AND c.workspace_id = l.workspace_id AND c.project_id = l.project_id
                                 LEFT JOIN crm_call_dispositions d ON d.id = l.disposition_id AND d.workspace_id = l.workspace_id AND d.project_id = l.project_id
                                 WHERE l.workspace_id = ? AND l.project_id = ? AND l.direction = 'inbound'
                                   AND NOT EXISTS (SELECT 1 FROM crm_call_logs l2
                                                   WHERE l2.workspace_id = l.workspace_id AND l2.project_id = l.project_id
                                                     AND l2.contact_id = l.contact_id AND l2.id > l.id AND l2.direction = 'outbound')
                                 ORDER BY l.called_at DESC, l.id DESC LIMIT 50`,
    [scope.workspaceId, scope.projectId]), []);
  const calls = callRows
    .filter((r) => /miss|voicemail|voice mail|callback|call back/i.test(String(r.disposition_label || '')))
    .slice(0, 3)
    .map((r) => ({
      id: r.id,
      label: r.contact_phone || r.contact_name || 'Unknown caller',
      sub: `${new Date(r.called_at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' })}${r.contact_name ? ` · ${r.contact_name}` : ' · not identified yet'}`,
      tel: r.contact_phone ? `+1${String(r.contact_phone).replace(/\D/g, '').slice(-10)}` : '',
    }));
  return buildTodayCenterModel({ dueTasks, calls });
}
