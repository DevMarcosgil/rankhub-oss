/**
 * RankHub ROS — App 5: Calls & Messages Hub Engine
 * Node 22 ESM | Zero external dependencies
 *
 * Keeps Calls & Messages 100% inside ROS (zero Classic ejections),
 * adds 1-tap "Mark Called Back" and "Turn Call into Job" workflows.
 */

import { sanitizeContractorCopy } from './ros-universal-schema.js';

export const CALLS_HUB_TABS = Object.freeze([
  { key: 'callback', label: 'Needs Callback' },
  { key: 'all', label: 'All Calls' },
  { key: 'messages', label: 'Text Messages' },
]);

export function validateConvertCallToJobPayload(input = {}) {
  const callId = Number(input.call_id);
  const project = Number(input.project);
  const title = sanitizeContractorCopy(input.title || '').slice(0, 120);
  const customerName = sanitizeContractorCopy(input.customer_name || '').slice(0, 120);
  const phone = sanitizeContractorCopy(input.phone || '').slice(0, 32);

  if (!Number.isInteger(callId) || callId <= 0) {
    return { valid: false, error: 'Pick a call to turn into a job.' };
  }
  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  if (title.length < 2) {
    return { valid: false, error: 'Enter a short job title (e.g., Roof Leak Check).' };
  }
  return {
    valid: true,
    error: null,
    payload: {
      call_id: callId,
      project,
      title,
      customer_name: customerName || 'New Caller',
      phone,
      address: sanitizeContractorCopy(input.address || '').slice(0, 200),
      stage: 'needs_bid',
    },
  };
}

export function buildCallsHubViewModel({
  calls = [],
  messages = [],
  activeTab = 'callback',
  searchQuery = '',
  projectId = null,
} = {}) {
  const safeProjectId = Number(projectId || 0) || null;
  const safeTab = CALLS_HUB_TABS.some((t) => t.key === activeTab) ? activeTab : 'callback';
  const q = String(searchQuery || '').trim().toLowerCase();

  const projectFilter = (item) => {
    if (!safeProjectId || item?.project_id === undefined || item?.project_id === null) return true;
    return Number(item.project_id) === safeProjectId;
  };

  const normalizedCalls = (Array.isArray(calls) ? calls : [])
    .filter(projectFilter)
    .map((c) => {
      const outcome = String(c.outcome || 'answered').toLowerCase();
      const needsCallback = ['missed', 'voicemail', 'callback_needed'].includes(outcome) && !c.returned;
      return {
        id: c.id ?? null,
        caller_name: sanitizeContractorCopy(c.caller_name || c.phone || 'Unknown Caller'),
        phone: sanitizeContractorCopy(c.phone || ''),
        direction: sanitizeContractorCopy(c.direction || 'inbound'),
        outcome,
        needs_callback: needsCallback,
        notes: sanitizeContractorCopy(c.notes || ''),
        created_at: c.created_at || null,
        job_id: c.job_id ?? null,
      };
    })
    .filter((c) => {
      if (!q) return true;
      return `${c.caller_name} ${c.phone} ${c.notes}`.toLowerCase().includes(q);
    });

  const callbackCalls = normalizedCalls.filter((c) => c.needs_callback);

  const normalizedMessages = (Array.isArray(messages) ? messages : [])
    .filter(projectFilter)
    .map((m) => ({
      id: m.id ?? null,
      contact_name: sanitizeContractorCopy(m.contact_name || m.phone || 'Customer'),
      phone: sanitizeContractorCopy(m.phone || ''),
      preview: sanitizeContractorCopy(m.preview || m.body || '').slice(0, 140),
      unread: Boolean(m.unread),
      href: m.id ? `/crm/conversations?thread=${encodeURIComponent(String(m.id))}` : '/crm/conversations',
    }))
    .filter((m) => {
      if (!q) return true;
      return `${m.contact_name} ${m.phone} ${m.preview}`.toLowerCase().includes(q);
    });

  return {
    project_id: safeProjectId,
    active_tab: safeTab,
    tabs: CALLS_HUB_TABS.map((t) => ({
      ...t,
      active: t.key === safeTab,
      badge_count: t.key === 'callback' ? callbackCalls.length : (t.key === 'all' ? normalizedCalls.length : normalizedMessages.length),
    })),
    callback_calls: callbackCalls,
    all_calls: normalizedCalls,
    messages: normalizedMessages,
    stays_in_ros: true,
  };
}
