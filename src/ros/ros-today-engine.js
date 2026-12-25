/**
 * RankHub ROS — App 1: Today Morning Brief Engine
 * Node 22 ESM | Zero external dependencies | 55-year-old contractor 3-second clarity
 */

import {
  formatNullHonestMoney,
  sanitizeContractorCopy,
} from './ros-universal-schema.js';
import { isOpenInvoice } from '../books/open-ar-shared.js';
import { getNextJobStep } from './ros-contractor-workflows.js';

export const TODAY_QUICK_ACTIONS = Object.freeze([
  { id: 'new_job', label: 'New Job', href: '/field/board?new=1', icon: 'plus', tone: 'primary' },
  { id: 'log_call', label: 'Log a Call', modal: 'ros-manual-call-modal', icon: 'phone', tone: 'neutral' },
  { id: 'take_photo', label: 'Take Photo', href: '/field/camera', icon: 'camera', tone: 'neutral' },
  { id: 'record_payment', label: 'Get Paid', href: '/field/payments?tab=invoices', icon: 'dollar', tone: 'neutral' },
]);

/**
 * Computes the complete Today Morning Brief view model for the active business.
 * Strictly project-scoped and null-honest.
 */
export function buildTodayBriefViewModel({
  project = null,
  tr = text => text,
  jobs = [],
  appointments = [],
  invoices = [],
  calls = [],
  unattachedDrafts = [],
  jobBriefs = [],
  routineFindings = [],
  taskCounts = null, // tasks overhaul: { overdue, today } open-task counts, or null when unavailable
  now = new Date(),
} = {}) {
  const projectId = Number(project?.id || 0) || null;
  const businessName = sanitizeContractorCopy(project?.name || tr('Your Business'));
  const todayIso = new Date(now).toISOString().slice(0, 10);

  const projectFilter = (item) => {
    if (!projectId || item?.project_id === undefined || item?.project_id === null) return true;
    return Number(item.project_id) === projectId;
  };

  const pulse = { items: (projectId && Array.isArray(jobBriefs)) ? jobBriefs.filter(b => Number(b.project_id) === projectId) : [] };
  const scopedJobs = (Array.isArray(jobs) ? jobs : []).filter(projectFilter);
  const scopedAppts = (Array.isArray(appointments) ? appointments : []).filter(projectFilter);
  const scopedInvoices = (Array.isArray(invoices) ? invoices : []).filter(projectFilter);
  const scopedCalls = (Array.isArray(calls) ? calls : []).filter(projectFilter);
  const scopedDrafts = (Array.isArray(unattachedDrafts) ? unattachedDrafts : []).filter(
    (d) => projectFilter(d) && (d?.job_id === null || d?.job_id === undefined || d?.job_id === '')
  );

  // 1. Money waiting (open unpaid invoices, excluding drafts/void/canceled)
  const openInvoices = scopedInvoices.filter((inv) => isOpenInvoice(inv?.status, inv?.balance_cents));
  const openBalanceCents = openInvoices.reduce((sum, inv) => sum + (Number(inv.balance_cents) || 0), 0);

  // 2. Missed calls needing callback
  const missedCalls = scopedCalls.filter((c) => {
    const out = String(c?.outcome || '').toLowerCase();
    return (out === 'missed' || out === 'callback_needed' || out === 'voicemail') && !c?.returned;
  });

  // 3. Today's schedule
  const todayEvents = scopedAppts.filter((ev) => String(ev?.date || ev?.start_at || '').startsWith(todayIso));

  // 4. Jobs needing immediate attention (needs_bid or approved but unscheduled)
  const needsBidJobs = scopedJobs.filter((j) => String(j?.stage || j?.status || '').toLowerCase() === 'needs_bid');
  const unscheduledApproved = scopedJobs.filter(
    (j) => String(j?.stage || j?.status || '').toLowerCase() === 'approved' && !j?.scheduled_date
  );

  // Build prioritized 3-second action queue (max 6 items so screen never overwhelms)
  const actionQueue = [];

  for (const call of missedCalls.slice(0, 2)) {
    actionQueue.push({
      priority: 1,
      kind: 'missed_call',
      badge: 'Call Back',
      title: sanitizeContractorCopy(call.caller_name || call.phone || tr('Missed Caller')),
      subtitle: sanitizeContractorCopy(call.notes || tr('Missed call waiting for a callback')),
      cta_label: call.phone ? 'Call Now' : 'Open Calls',
      cta_href: call.phone ? `tel:${String(call.phone).replace(/[^\d+]/g, '')}` : '/library/app/calls',
    });
  }

  for (const inv of openInvoices.slice(0, 2)) {
    actionQueue.push({
      priority: 2,
      kind: 'unpaid_invoice',
      badge: 'Unpaid',
      title: sanitizeContractorCopy(inv.customer_name || inv.title || tr('Open Invoice')),
      subtitle: tr('{amount} waiting to be collected').replace('{amount}', tr(formatNullHonestMoney(inv.balance_cents))),
      cta_label: 'Collect Payment',
      cta_href: inv.id ? `/field/payments?invoice=${encodeURIComponent(String(inv.id))}` : '/field/payments',
    });
  }

  for (const job of needsBidJobs.slice(0, 2)) {
    const next = getNextJobStep(job.stage || job.status || 'needs_bid');
    actionQueue.push({
      priority: 3,
      kind: 'needs_bid',
      badge: 'Needs Bid',
      title: sanitizeContractorCopy(job.title || job.customer_name || tr('New Lead')),
      subtitle: sanitizeContractorCopy(job.address || tr('Price and send the bid')),
      cta_label: next.button_label || 'Open Job',
      cta_href: job.id ? `/field/board?job=${encodeURIComponent(String(job.id))}` : '/field/board',
    });
  }

  // 2b. Routine findings (R-01 finish, 2026-12-15): the standing routines'
  // open findings are part of the morning brief — this is where the owner
  // sees what the sweeps found without opening Automations.
  const scopedFindings = (Array.isArray(routineFindings) ? routineFindings : []).filter(projectFilter);
  const routines = {
    open_count: scopedFindings.length,
    items: scopedFindings.slice(0, 5).map((f) => ({
      routine_key: f.routine_key || '',
      check_key: f.check_key || '',
      severity: f.severity || 'info',
      title: sanitizeContractorCopy(f.title || 'Routine finding'),
    })),
  };
  for (const f of routines.items.slice(0, 2)) {
    actionQueue.push({
      priority: 2,
      kind: 'routine_finding',
      badge: 'Routine',
      title: f.title,
      subtitle: tr('Found by your standing routines — tap to review and act'),
      cta_label: 'Open Automations',
      cta_href: '/ros/flows',
    });
  }

  for (const job of unscheduledApproved.slice(0, 2)) {
    actionQueue.push({
      priority: 4,
      kind: 'needs_schedule',
      badge: 'Approved',
      title: sanitizeContractorCopy(job.title || job.customer_name || tr('Approved Job')),
      subtitle: tr('Customer said yes — pick a day to do the work'),
      cta_label: 'Schedule Job',
      cta_href: `/library/app/schedule?assign_job=${encodeURIComponent(String(job.id || ''))}`,
    });
  }

  return {
    project_id: projectId,
    business_name: businessName,
    today_iso: todayIso,
    quick_actions: TODAY_QUICK_ACTIONS,
    pulse,
    kpis: [
      {
        id: 'money_waiting',
        label: 'Unpaid Invoices',
        value: openInvoices.length > 0 ? formatNullHonestMoney(openBalanceCents) : '$0.00',
        sublabel: openInvoices.length === 1 ? '1 invoice open' : `${openInvoices.length} invoices open`,
        href: '/field/payments?tab=invoices',
      },
      {
        id: 'jobs_today',
        label: 'Scheduled Today',
        value: String(todayEvents.length),
        sublabel: todayEvents.length === 1 ? '1 stop on your calendar' : `${todayEvents.length} stops on your calendar`,
        href: '/library/app/schedule',
      },
      {
        id: 'missed_calls',
        label: 'Calls to Return',
        value: String(missedCalls.length),
        sublabel: missedCalls.length === 0 ? 'All caught up' : 'Tap to call back',
        href: '/library/app/calls',
      },
      {
        id: 'unattached_drafts',
        label: 'Photos Waiting',
        value: String(scopedDrafts.length),
        sublabel: scopedDrafts.length === 0 ? 'All attached to jobs' : 'Attach to a job',
        href: '/library/app/capture',
      },
      // Tasks overhaul: overdue/today open-task counts, deep-linking to the filtered ROS Tasks page.
      ...(taskCounts ? [{
        id: 'tasks_today',
        label: 'Tasks Due Today',
        value: String(taskCounts.today || 0),
        sublabel: taskCounts.overdue ? `${taskCounts.overdue} overdue` : 'None overdue',
        href: `/ros/tasks?due=${taskCounts.overdue ? 'overdue' : 'today'}`,
      }] : []),
    ],
    routines,
    action_queue: actionQueue.sort((a, b) => a.priority - b.priority).slice(0, 6),
    empty_state: actionQueue.length === 0 && !pulse.items.length
      ? {
          headline: 'You are all caught up for today.',
          subtitle: 'Start a new job, log a phone call, or take a job-site photo.',
          cta_label: 'New Job',
          cta_href: '/field/board?new=1',
        }
      : null,
  };
}
