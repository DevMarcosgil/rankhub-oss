// ROS D4 mount (2026-12-07): the deterministic Today shell, the 29 canonical
// 301 redirects, the D1/D2 parent map, and server-side project brand binding.
// Sources of truth: ROS-D1 canonical destination registry, ROS-D2 app
// structures, ROS-D3 design system spec (all graded 2026-12-07).
import { createHash } from 'node:crypto';
import { findTool, findToolkit, toolPath } from '../ia.js';
import { icon } from '../ui/icons.js';
import { q } from '../db.js';
import { arAging } from '../books/agings.js';

// ---------------------------------------------------------------------------
// 29 canonical 301 redirects (D1 registry section 3). Parametric detail URLs
// stay live: /field/job?job=<id> is Job Detail, only the bare picker retires.
export const ROS_301_REDIRECTS = Object.freeze({
  '/crm/dashboard': '/library/app/today',
  '/ros/twin': '/ros/grow/twin', // F1/B9: the Twin Studio lives under Grow; the short path lands there too
  '/concierge/request': '/concierge/requests',
  '/field/proposal': '/field/proposals',
  '/field/change-order': '/field/change-orders',
  '/field/claim-totals': '/field/claim?tab=totals',
  '/field/job': '/field/board',
  '/concierge/move': '/concierge/moves',
  '/field/inspection': '/pm/inspections',
  '/pm/inspection': '/pm/inspections',
  '/field/inspections': '/pm/inspections',
  '/field/maintenance': '/pm/maintenance',
  '/field/maintenance-request': '/pm/maintenance?action=new',
  '/pm/maintenance-request': '/pm/maintenance?action=new',
  '/field/owner-approvals': '/pm/owner-approvals',
  '/field/turns': '/pm/turns',
  '/field/customers': '/crm/contacts?type=customer',
  '/pm/property': '/pm/properties',
  '/pm/unit': '/pm/units',
  '/pm/lease': '/pm/leases',
  '/field/photo': '/field/photos',
  '/crm/payments': '/field/payments',
  '/field/receivables': '/books/receivables',
  '/field/payables': '/books/payables',
  '/books/bill': '/books/payables',
  '/books/receipt': '/books/receipts',
  '/books/vendor': '/books/vendors',
  '/books/account': '/books/accounts',
  '/books/journal-entry': '/books/journal',
  '/settings': '/settings/workspace',
});

export function resolveRosRedirect(pathname, query = {}) {
  if (pathname === '/field/job' && query?.job) return null;
  const target = ROS_301_REDIRECTS[pathname];
  if (!target) return null;
  // F2: the caller's query string rides across the move — dropping ?project= landed
  // project-scoped pages on "Choose a business first." A param the canonical target
  // already pins (e.g. /field/claim?tab=totals) keeps the target's value.
  const qmark = target.indexOf('?');
  const base = qmark === -1 ? target : target.slice(0, qmark);
  const params = new URLSearchParams(qmark === -1 ? '' : target.slice(qmark + 1));
  for (const [key, value] of Object.entries(query || {})) {
    if (value == null || value === '' || params.has(key)) continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

// ---------------------------------------------------------------------------
// Brand binding (D3 section 4): projects.brand_key is the single authoritative
// home, resolved server-side from the project record, never from the caller.
// Only CRR and CPS have owner-approved palettes on record; every other key
// (and an unrecorded project) renders the neutral shell default.
export const BRAND_KEYS = Object.freeze(['crr', 'cps', 'cpr', 'realty', 'cbr', 'default']);
const NEUTRAL = Object.freeze({ primary: '#0F172A', accent: '#1E3A8A', surface: '#F8FAFC', on_primary: '#FFFFFF' });
const PALETTES = Object.freeze({
  crr: Object.freeze({ primary: '#0F2942', accent: '#D97706', surface: '#F8FAFC', on_primary: '#FFFFFF' }),
  cps: Object.freeze({ primary: '#111827', accent: '#C2410C', surface: '#F9FAFB', on_primary: '#FFFFFF' }),
});

export function resolveProjectBrandKey(projectRecord) {
  const k = String(projectRecord?.brand_key || '').trim().toLowerCase();
  return BRAND_KEYS.includes(k) ? k : 'default';
}

export function getBrandPaletteTokens(projectRecord) {
  const key = resolveProjectBrandKey(projectRecord);
  return { brand_key: key, ...(PALETTES[key] || NEUTRAL) };
}

// ---------------------------------------------------------------------------
// Deterministic ordering (D3 section 2): (priority_rank, due_at, title, id,
// action_url, JSON). Ids are content-derived (below), never positional, so a
// shuffled input yields the identical output order.
function compareIds(aId, bId) {
  const nA = Number(aId); const nB = Number(bId);
  if (Number.isFinite(nA) && Number.isFinite(nB) && aId !== '' && bId !== '' && aId != null && bId != null) return nA - nB;
  return String(aId ?? '').localeCompare(String(bId ?? ''));
}

function compareItems(a, b, urlOf) {
  const titleCmp = String(a.title || a.summary || '').localeCompare(String(b.title || b.summary || ''));
  if (titleCmp !== 0) return titleCmp;
  const idCmp = compareIds(a.id, b.id);
  if (idCmp !== 0) return idCmp;
  const urlCmp = String(urlOf(a) || '').localeCompare(String(urlOf(b) || ''));
  if (urlCmp !== 0) return urlCmp;
  return JSON.stringify(a).localeCompare(JSON.stringify(b));
}

// Content-derived id for a source record without one: a stable hash of the
// fields that render, so the same record always gets the same id in any
// input order. Never a positional counter.
function contentId(prefix, parts) {
  const h = createHash('sha1').update(parts.map((p) => String(p ?? '')).join('|')).digest('hex').slice(0, 12);
  return `${prefix}_${h}`;
}

const itemId = (prefix, rec, parts) => (rec.id != null && rec.id !== '' ? rec.id : contentId(prefix, parts));

// ---------------------------------------------------------------------------
// The four named Today source builders (D3 section 2). Each takes plain
// source records (see loadTodayData) and returns view-ready, deterministically
// ordered items.
export function buildNeedsAttentionItems(approvals = [], drafts = [], routineFindings = []) {
  const combined = [
    ...approvals.map((a) => ({
      id: itemId('approval', a, [a.action_url || '/pm/owner-approvals', a.title, a.due_at]),
      priority_rank: a.priority_rank ?? 1,
      due_at: a.due_at || '9999-12-31',
      title: a.title || 'Owner approval pending',
      action_url: a.action_url || '/pm/owner-approvals',
      action_label: a.action_label || 'Review',
    })),
    ...drafts.map((d) => ({
      id: itemId('draft', d, [d.action_url || '/field/proposals', d.title, d.due_at]),
      priority_rank: d.priority_rank ?? 2,
      due_at: d.due_at || '9999-12-31',
      title: d.title || 'Draft awaiting approval',
      action_url: d.action_url || '/field/proposals',
      action_label: d.action_label || 'Approve',
    })),
    // Standing routine findings (R-01 finish, 2026-12-15): what the sweeps
    // found belongs in Needs Attention next to approvals and drafts.
    ...routineFindings.map((f) => ({
      id: itemId('routine', f, [f.action_url || '/flows', f.title, f.due_at]),
      priority_rank: f.priority_rank ?? 2,
      due_at: f.due_at || '9999-12-31',
      title: f.title || 'Routine finding',
      action_url: f.action_url || '/flows',
      action_label: f.action_label || 'Review',
    })),
  ];
  return combined.sort((a, b) => {
    if (a.priority_rank !== b.priority_rank) return a.priority_rank - b.priority_rank;
    const dueCmp = String(a.due_at).localeCompare(String(b.due_at));
    if (dueCmp !== 0) return dueCmp;
    return compareItems(a, b, (i) => i.action_url);
  });
}

export function buildScheduledTodayItems(calendarEvents = [], dispatchJobs = []) {
  const items = [
    ...calendarEvents.map((e) => ({
      id: itemId('cal', e, [e.url || '/field/calendar', e.title, e.start_at]),
      start_at: e.start_at || '99:99',
      title: e.title || 'Scheduled visit',
      time_label: e.time_label || 'Time not set',
      url: e.url || '/field/calendar',
    })),
    ...dispatchJobs.map((j) => ({
      id: itemId('disp', j, [j.url || '/field/dispatch', j.title, j.start_at]),
      start_at: j.start_at || '99:99',
      title: j.title || 'Dispatched job',
      time_label: j.time_label || 'Time not set',
      url: j.url || '/field/dispatch',
    })),
  ];
  return items.sort((a, b) => {
    const tCmp = String(a.start_at).localeCompare(String(b.start_at));
    if (tCmp !== 0) return tCmp;
    return compareItems(a, b, (i) => i.url);
  });
}

function formatMoneyOrDash(cents) {
  if (!Number.isInteger(cents)) return '—';
  // Whole dollars stay whole ($0, $500); anything with cents shows them, so Today matches
  // the Payments / Accounts Receivable totals to the cent ($1,657.50, Dec 8 recheck).
  const hasCents = cents % 100 !== 0;
  return '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: hasCents ? 2 : 0, maximumFractionDigits: 2 });
}

export function buildMoneyOwedSummary({ arAgingTotalCents = null, unpaidInvoicesCount = null } = {}) {
  return {
    ar_total_display: formatMoneyOrDash(arAgingTotalCents),
    unpaid_count_display: Number.isInteger(unpaidInvoicesCount) ? String(unpaidInvoicesCount) : '—',
    // Accounts Receivable (the open-items page) — the same page that shows this total.
    // /books/ar-aging reads only posted ledger lines and showed $0 for projects whose
    // receivables live in Field A/R (Dec 8 recheck, run 0115Z).
    ar_url: '/field/receivables',
  };
}

export function buildWhatMovedFeed(events = []) {
  return events
    .map((m) => ({
      id: itemId('moved', m, [m.url || '/field/board', m.summary, m.occurred_at]),
      occurred_at: m.occurred_at || '0000-00-00',
      summary: m.summary || 'Activity logged',
      url: m.url || '/field/board',
    }))
    .sort((a, b) => {
      const dCmp = String(b.occurred_at).localeCompare(String(a.occurred_at));
      if (dCmp !== 0) return dCmp;
      const sumCmp = String(a.summary).localeCompare(String(b.summary));
      if (sumCmp !== 0) return sumCmp;
      const idCmp = compareIds(b.id, a.id);
      if (idCmp !== 0) return idCmp;
      const urlCmp = String(b.url).localeCompare(String(a.url));
      if (urlCmp !== 0) return urlCmp;
      return JSON.stringify(b).localeCompare(JSON.stringify(a));
    });
}

export function buildDeterministicTodayViewModel({
  projectRecord = null,
  approvals = [],
  drafts = [],
  routineFindings = [],
  calendarEvents = [],
  dispatchJobs = [],
  arAgingTotalCents = null,
  unpaidInvoicesCount = null,
  whatMovedEvents = [],
} = {}) {
  const back = resolveDeterministicBackTarget('/library/app/today');
  return {
    // page-head.ejs contract: vm.head selects the minimal GHL-style head row.
    // Without it the partial renders the full Semrush tool chrome for the
    // dashboard-mine tool record (H1 "My Dashboard: <domain>", blurb, inputs
    // form, m-head) above the Today sections — the legacy dashboard leak the
    // 2026-12-07 live check caught. Today brings its own top bar, so the head
    // row is just the screen title.
    head: { title: 'Today', tabs: [], actions: [] },
    active_project_name: projectRecord?.name || 'Active Business',
    palette: getBrandPaletteTokens(projectRecord),
    back_url: back?.back_url || null,
    back_label: back?.back_label || null,
    needs_attention: buildNeedsAttentionItems(approvals, drafts, routineFindings),
    scheduled_today: buildScheduledTodayItems(calendarEvents, dispatchJobs),
    money_owed: buildMoneyOwedSummary({ arAgingTotalCents, unpaidInvoicesCount }),
    what_moved: buildWhatMovedFeed(whatMovedEvents),
  };
}

// ---------------------------------------------------------------------------
// Route locals (D3 section 5): the seven shipped page-head.ejs locals plus
// the view-model. tool/toolkit are the real shipped records for the Today
// screen (field/dashboard-mine, "My Dashboard"); toolPath and icon are the
// shipped functions; project/auth/query come from the live request.
export function buildTodayRouteLocals({ project, auth, query = {}, vm } = {}) {
  const found = findTool('field', 'dashboard-mine');
  if (!found) throw new Error('today_tool_record_missing');
  return {
    // The borrowed dashboard-mine record's source label ("own records") is
    // jargon on the Today screen; the footer says where Today's numbers
    // actually come from, in the owner's words.
    tool: { ...found.tool, source: 'your jobs, invoices and schedule in RankHub' },
    toolkit: found.toolkit || findToolkit('field'),
    toolPath,
    query,
    project,
    auth,
    icon,
    input: {},
    vm,
  };
}

// ---------------------------------------------------------------------------
// Live source records for the four builders. Every query is workspace +
// project scoped (house rule 14); each source fails soft to empty so a
// missing table on a partial install never 500s the Today screen.
const soft = (p, fallback) => p.catch(() => fallback);

export async function loadTodayData({ workspaceId, project }) {
  const pid = project?.id;
  const today = new Date().toISOString().slice(0, 10);
  const [approvals, drafts, dispatchJobs, moved, aging, openAr, routineFindings] = await Promise.all([
    soft(q(`SELECT a.id, a.amount_cents, a.created_at, wo.title AS wo_title FROM pm_owner_approvals a
            LEFT JOIN field_work_orders wo ON wo.id = a.work_order_id
            WHERE a.workspace_id = ? AND a.project_id = ? AND a.status = 'pending' ORDER BY a.id`, [workspaceId, pid]), []),
    soft(q(`SELECT id, number, total_cents, updated_at FROM crm_documents
            WHERE workspace_id = ? AND project_id = ? AND kind = 'proposal' AND status = 'draft' ORDER BY id`, [workspaceId, pid]), []),
    soft(q(`SELECT id, job_code, company, address, status FROM field_jobs
            WHERE workspace_id = ? AND project_id = ? AND archived_at IS NULL AND date_build_start = ?
            ORDER BY id`, [workspaceId, pid, today]), []),
    soft(q(`SELECT id, job_code, company, status, updated_at FROM field_jobs
            WHERE workspace_id = ? AND project_id = ? AND archived_at IS NULL AND DATE(updated_at) = ?
            ORDER BY updated_at DESC, id DESC LIMIT 8`, [workspaceId, pid, today]), []),
    soft(arAging({ workspaceId, projectId: pid }, { asOf: today }), null),
    // The operator's open-money total is the open-items source (field_ar + issued CRM
    // invoices) — the same list Accounts Receivable and Payments read, so Today can never
    // disagree with them. Books arAging stays as the fallback when open items cannot load.
    // Dynamic import mirrors crm/payments.js (open-items -> field modules -> crm cycle).
    soft((async () => { const { listOpenItems } = await import('../books/open-items.js'); return listOpenItems({ workspaceId, projectId: pid }, 'ar', { state: 'open' }, today); })(), null),
    // Standing routine findings (R-01 finish, 2026-12-15): only while
    // FLOWS_ROUTINES is on; soft-fails to empty before migration 815 lands.
    soft((async () => {
      const { isRoutinesEnabled } = await import('../flows/routines.js');
      if (!isRoutinesEnabled(process.env)) return [];
      return q(`SELECT id, routine_key, title, first_seen_at FROM va_routine_findings
                 WHERE workspace_id = ? AND project_id = ? AND status = 'open'
                 ORDER BY (severity = 'warn') DESC, id DESC LIMIT 25`, [workspaceId, pid]);
    })(), []),
  ]);
  return {
    approvals: approvals.map((a) => ({
      id: a.id,
      title: `Owner approval pending${a.wo_title ? `: ${a.wo_title}` : ''}${a.amount_cents != null ? ` ($${(Number(a.amount_cents) / 100).toLocaleString('en-US')})` : ''}`,
      due_at: a.created_at ? String(a.created_at).slice(0, 10) : undefined,
      action_url: '/pm/owner-approvals',
    })),
    drafts: drafts.map((d) => ({
      id: d.id,
      title: `Proposal draft ${d.number || `#${d.id}`}${d.total_cents != null ? ` ($${(Number(d.total_cents) / 100).toLocaleString('en-US')})` : ''}`,
      due_at: d.updated_at ? String(d.updated_at).slice(0, 10) : undefined,
      action_url: '/field/proposals',
    })),
    calendarEvents: [],
    dispatchJobs: dispatchJobs.map((j) => ({
      id: j.id,
      title: `${j.job_code}${j.company ? ` · ${j.company}` : ''}${j.address ? ` · ${j.address}` : ''}`,
      time_label: 'Build day',
      url: `/field/job?project=${pid}&job=${j.id}`,
    })),
    routineFindings: (routineFindings || []).map((f) => ({
      id: f.id,
      title: f.title,
      due_at: f.first_seen_at ? String(f.first_seen_at).slice(0, 10) : undefined,
      action_url: `/flows?project=${pid}`,
      action_label: 'Review',
    })),
    arAgingTotalCents: openAr ? Number(openAr.shown_balance_cents ?? 0) : (aging ? Number(aging.total ?? 0) : null),
    unpaidInvoicesCount: openAr ? (openAr.rows || []).filter((r) => Number(r.balance_cents) !== 0).length : (aging ? (aging.items || []).length : null),
    whatMovedEvents: moved.map((j) => ({
      id: j.id,
      occurred_at: j.updated_at ? String(j.updated_at).slice(0, 10) : undefined,
      summary: `${j.job_code} · ${j.status}${j.company ? ` · ${j.company}` : ''}`,
      url: `/field/job?project=${pid}&job=${j.id}`,
    })),
  };
}

// ---------------------------------------------------------------------------
// D1/D2 parent map: every canonical destination in the registry with its
// canonical parent. App doors back to /library; /library has no Back (null);
// Properties & Rentals children back to /pm/properties (Rule 7). Generated
// from ROS-D1-CANONICAL-DESTINATION-REGISTRY-2026-12-07.md (2026-12-07).
export const ROS_PARENT_MAP = Object.freeze({
  '/ads/ads-agent': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/ads/advertising-research': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/ads/get-started': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/ads/launch-assistant': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/ads/pla-research': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/agency': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/ai/brand-performance': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/ai/competitor-research': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/ai/narrative-drivers': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/ai/perception': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/ai/prompt-research': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/ai/prompt-tracking': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/ai/questions': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/ai/visibility': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/ai/aeo-pack': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/content/research-engine': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/apps/agents': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/apps/my-apps': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/apps/playbook': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/apps/store': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/assets/list': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/books/1099': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/accounts': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/alerts': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/ap-aging': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/ar-aging': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/balance-sheet': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/bank': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/bank-import': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/bank-reconcile': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/bank-review': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/bank-rules': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/bank-spending': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/budget-vs-actual': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/budgets': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/cash-flow': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/close': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/deposit': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/expenses-by-account': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/expenses-by-vendor': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/fixed-assets': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/forecast': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/general-ledger': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/home': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/inventory': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/inventory-value': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/journal': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/journal-new': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/journal-report': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/marketing-roi': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/books/mileage': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/mileage-new': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/payables': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/profit-loss': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/profit-loss-by-class': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/profit-loss-by-job': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/profit-loss-by-location': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/profit-loss-compare': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/realty-sync': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/receipts': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/receivables': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/reconcile': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/recurring': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/reports': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/sales-by-customer': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/settings': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/books/statements': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/trial-balance': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/vendors': { back_url: '/library/app/money', back_label: 'Money' },
  '/concierge/home': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/concierge/moves': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/concierge/refer': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/concierge/requests': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/content/article-generator': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/content/brief-generator': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/content/dashboard': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/content/my-content': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/content/optimizer': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/content/repurpose': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/content/topic-finder': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/ads-report': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/affiliates': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/ai-employee': { back_url: '/library/app/calls', back_label: 'Calls' },
  '/crm/appointment-report': { back_url: '/library/app/schedule', back_label: 'Schedule' },
  '/crm/attribution': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/audit-log': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/crm/brand-boards': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/bulk-sms': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/calendar-setup': { back_url: '/library/app/schedule', back_label: 'Schedule' },
  '/crm/calendar-tools': { back_url: '/library/app/schedule', back_label: 'Schedule' },
  '/crm/calendars': { back_url: '/library/app/schedule', back_label: 'Schedule' },
  '/crm/call-report': { back_url: '/library/app/calls', back_label: 'Calls' },
  '/crm/campaigns': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/channels': { back_url: '/library/app/calls', back_label: 'Calls' },
  '/crm/companies': { back_url: '/library/app/customers', back_label: 'Customers' },
  '/crm/contacts': { back_url: '/library/app/customers', back_label: 'Customers' },
  '/crm/contacts?type=customer': { back_url: '/library/app/customers', back_label: 'Customers' },
  '/crm/contracts': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/crm/conversations': { back_url: '/library/app/calls', back_label: 'Calls' },
  '/crm/countdown-timers': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/custom-fields': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/crm/dashboard-widgets': { back_url: '/library/app/money', back_label: 'Money' },
  '/crm/dashboards': { back_url: '/library/app/money', back_label: 'Money' },
  '/crm/email-dashboard': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/email-delivery': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/email-health': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/email-library': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/email-reputation': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/email-sequences': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/email-stats': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/email-system': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/email-trust': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/events': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/forms': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/launchpad': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/crm/leads': { back_url: '/library/app/customers', back_label: 'Customers' },
  '/crm/manual-actions': { back_url: '/library/app/calls', back_label: 'Calls' },
  '/crm/media-library': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/memberships': { back_url: '/library/app/customers', back_label: 'Customers' },
  '/crm/objects': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/crm/opportunities': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/crm/phone': { back_url: '/library/app/calls', back_label: 'Calls' },
  '/crm/qr-codes': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/reputation': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/sender-setup': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/site-builder': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/sites': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/social-dm': { back_url: '/library/app/calls', back_label: 'Calls' },
  '/crm/tasks': { back_url: '/library/app/calls', back_label: 'Calls' },
  '/crm/trigger-links': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/url-redirects': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/crm/whatsapp-templates': { back_url: '/library/app/calls', back_label: 'Calls' },
  '/crm/workflows': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/field/activity': { back_url: '/library/app/money', back_label: 'Money' },
  '/field/ai-receptionist': { back_url: '/library/app/calls', back_label: 'Calls' },
  '/field/board': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/calendar': { back_url: '/library/app/schedule', back_label: 'Schedule' },
  '/field/camera': { back_url: '/library/app/capture', back_label: 'Capture' },
  '/field/catalog': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/change-orders': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/chat': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/checklists': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/claim': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/claim?tab=totals': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/commissions': { back_url: '/library/app/money', back_label: 'Money' },
  '/field/dashboard-mine': { back_url: '/library/app/today', back_label: 'Today' },
  '/field/dispatch': { back_url: '/library/app/schedule', back_label: 'Schedule' },
  '/field/documents': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/estimates': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/estimator': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/estimator-embed': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/field/expenses': { back_url: '/library/app/money', back_label: 'Money' },
  '/field/export': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/field/feed': { back_url: '/library/app/capture', back_label: 'Capture' },
  '/field/home': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/import': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/field/job-files': { back_url: '/library/app/capture', back_label: 'Capture' },
  '/field/job-forms': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/jobs/:id/notes': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/map': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/measure': { back_url: '/library/app/capture', back_label: 'Capture' },
  '/field/mobile': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/field/orders': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/payments': { back_url: '/library/app/money', back_label: 'Money' },
  '/field/performance': { back_url: '/library/app/money', back_label: 'Money' },
  '/field/photo-ai': { back_url: '/library/app/capture', back_label: 'Capture' },
  '/field/photo-inbox': { back_url: '/library/app/capture', back_label: 'Capture' },
  '/field/photos': { back_url: '/library/app/capture', back_label: 'Capture' },
  '/field/plan': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/plan-ai': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/plans': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/profit': { back_url: '/library/app/money', back_label: 'Money' },
  '/field/proposals': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/report-builder': { back_url: '/library/app/money', back_label: 'Money' },
  '/field/reports': { back_url: '/library/app/capture', back_label: 'Capture' },
  '/field/search': { back_url: '/library/app/ask', back_label: 'Ask' },
  '/field/settings': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/field/share': { back_url: '/library/app/capture', back_label: 'Capture' },
  '/field/snippets': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/status': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/field/sub-bids': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/team': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/templates': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/time-report': { back_url: '/library/app/money', back_label: 'Money' },
  '/field/timesheets': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/trades': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/trash': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/field/webhooks': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/field/whats-new': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/field/work-orders': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/workflows': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/library': null,
  '/library/app/all-tools': { back_url: '/library', back_label: 'All Apps' },
  '/library/app/ask': { back_url: '/library', back_label: 'All Apps' },
  '/library/app/calls': { back_url: '/library', back_label: 'All Apps' },
  '/library/app/capture': { back_url: '/library', back_label: 'All Apps' },
  '/library/app/customers': { back_url: '/library', back_label: 'All Apps' },
  '/library/app/grow': { back_url: '/library', back_label: 'All Apps' },
  '/library/app/jobs': { back_url: '/library', back_label: 'All Apps' },
  '/library/app/money': { back_url: '/library', back_label: 'All Apps' },
  '/library/app/schedule': { back_url: '/library', back_label: 'All Apps' },
  '/library/app/today': { back_url: '/library', back_label: 'All Apps' },
  '/library/dock': { back_url: '/library', back_label: 'All Apps' },
  '/library/workflow/do-the-work': { back_url: '/library', back_label: 'All Apps' },
  '/library/workflow/get-found': { back_url: '/library', back_label: 'All Apps' },
  '/library/workflow/get-paid': { back_url: '/library', back_label: 'All Apps' },
  '/library/workflow/start-a-job': { back_url: '/library', back_label: 'All Apps' },
  '/library/workflow/win-the-job': { back_url: '/library', back_label: 'All Apps' },
  '/library/workflow/win-the-week': { back_url: '/library', back_label: 'All Apps' },
  '/local/dashboard': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/local/gbp-agent': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/local/gbp-audit': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/local/gbp-description': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/local/gbp-optimization': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/local/gbp-optimizer': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/local/listings': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/local/map-rank': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/local/review-link': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/local/reviews': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/notes': { back_url: '/library/app/capture', back_label: 'Capture' },
  '/pm/inspections': { back_url: '/pm/properties', back_label: 'Properties & Rentals' },
  '/pm/keys': { back_url: '/library/app/customers', back_label: 'Customers' },
  '/pm/leases': { back_url: '/pm/properties', back_label: 'Properties & Rentals' },
  '/pm/listing-photos': { back_url: '/library/app/capture', back_label: 'Capture' },
  '/pm/listing-prep': { back_url: '/library/app/customers', back_label: 'Customers' },
  '/pm/maintenance': { back_url: '/pm/properties', back_label: 'Properties & Rentals' },
  '/pm/maintenance?action=new': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/pm/offers': { back_url: '/library/app/customers', back_label: 'Customers' },
  '/pm/owner-approvals': { back_url: '/pm/properties', back_label: 'Properties & Rentals' },
  '/pm/properties': { back_url: '/library/app/customers', back_label: 'Customers' },
  '/pm/rent-roll': { back_url: '/library/app/customers', back_label: 'Customers' },
  '/pm/showings': { back_url: '/library/app/customers', back_label: 'Customers' },
  '/pm/tours': { back_url: '/library/app/customers', back_label: 'Customers' },
  '/pm/turns': { back_url: '/pm/properties', back_label: 'Properties & Rentals' },
  '/pm/units': { back_url: '/pm/properties', back_label: 'Properties & Rentals' },
  '/pr/ai-cited-media': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/pr/alerts': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/pr/contact-search': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/pr/dashboard': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/pr/emails': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/pr/media-lists': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/pr/media-monitoring': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/reports/create': { back_url: '/library/app/money', back_label: 'Money' },
  '/reports/discoveries': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/reports/my-reports': { back_url: '/library/app/money', back_label: 'Money' },
  '/reports/portfolio-audit': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/reports/schedules': { back_url: '/library/app/money', back_label: 'Money' },
  '/reports/templates': { back_url: '/library/app/money', back_label: 'Money' },
  '/seo/agent-readiness': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/ai-evidence-workbench': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/ai-optimizer': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/authority-score': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/backlink-audit': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/backlink-engine': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/backlink-gap': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/backlinks': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/broken-links': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/compare-domains': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/competitor-backlinks': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/content-discovery': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/dashboard': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/directory-tracker': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/citations': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/domain-overview': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/indexnow': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/seo/keyword-gap': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/keyword-magic-tool': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/keyword-overview': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/keyword-strategy': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/local-volume': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/log-file-analysis': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/on-page-checker': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/opportunities': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/optimizer': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/organic-rankings': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/page-gap': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/position-tracking': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/rank-checker': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/referring-domains': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/research-desk': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/search-opportunities': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/sensor': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/seo-checker': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/serp-checker': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/serp-simulator': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/site-audit': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/site-redesign': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/sitemap-generator': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/top-pages': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/topic-research': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/traffic-insights': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/uiux-checker': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/seo/url-inspection': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/seo/writing-assistant': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/settings/api-keys': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/settings/apps': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/settings/company': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/settings/connectors': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/settings/developer': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/settings/domains': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/settings/export': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/settings/labs': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/settings/language': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/settings/members': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/settings/plan': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/settings/projects': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/settings/scoring': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/settings/security': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/settings/sso': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/settings/team-access': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/settings/tracking': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/settings/whatsapp': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/settings/workspace': { back_url: '/library/app/all-tools', back_label: 'All Tools' },
  '/social/ad-manager': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/social/analytics': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/social/content-insights': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/social/dashboard': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/social/planner': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/social/poster': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/social/poster-rules': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/social/tracker': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/ai-referrals': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/audience-behavior': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/audience-demographics': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/audience-overlap': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/bulk-analysis': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/channel-ai': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/channel-display': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/channel-email': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/channel-organic-search': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/channel-organic-social': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/channel-paid-search': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/channel-paid-social': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/channel-referral': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/competitor-monitoring': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/daily-trends': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/ga4-health': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/get-started': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/market-overview': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/overview': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/page-groups': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/regions': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/sources-destinations': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/subfolders-subdomains': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/top-pages': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/traffic/trending-websites': { back_url: '/library/app/grow', back_label: 'Grow' },
});

const APP_DOOR_PARENT = Object.freeze({ back_url: '/library', back_label: 'All Apps' });

// Back always resolves from the canonical parent map, never from browser
// history and never from the arrival path (D3 section 1). A route outside
// the registry resolves to the app-door parent (one level up to All Apps)
// rather than rendering no Back at all.
export function resolveDeterministicBackTarget(pathname) {
  if (Object.prototype.hasOwnProperty.call(ROS_PARENT_MAP, pathname)) return ROS_PARENT_MAP[pathname];
  return APP_DOOR_PARENT;
}
