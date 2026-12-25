/**
 * RankHub ROS — App 4: Customers & Properties Engine
 * Node 22 ESM | Zero external dependencies
 *
 * Replaces cramped CRM tables with 390px stacked customer cards,
 * enforces reconciled Total Paid / Balance Owed / Drafts totals,
 * adds + Add Customer validation, and protects paid customers with HTTP 409 danger zone.
 */

import {
  buildSafeDangerZone,
  computeTruthfulCustomerSummary,
  sanitizeContractorCopy,
} from './ros-universal-schema.js';

export const CUSTOMER_FILTERS = Object.freeze([
  { key: 'all', label: 'All Customers' },
  { key: 'owes_money', label: 'Owes Money' },
  { key: 'active_jobs', label: 'Open Jobs' },
]);

export function validateNewCustomerPayload(input = {}) {
  const project = Number(input.project);
  const name = sanitizeContractorCopy(input.name || '');
  const phone = sanitizeContractorCopy(input.phone || '');
  const email = sanitizeContractorCopy(input.email || '');
  const address = sanitizeContractorCopy(input.address || '');
  const notes = sanitizeContractorCopy(input.notes || '');

  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  if (name.length < 2) {
    return { valid: false, error: 'Enter the customer name (at least 2 characters).' };
  }
  if (!phone && !email) {
    return { valid: false, error: 'Enter at least a phone number or an email address.' };
  }
  // Reject oversize values before writing a different name, address or phone
  // than the one entered. The CRM address_line1 column holds 160 characters.
  for (const [label, value, max] of [
    ['Customer name', name, 120], ['Phone number', phone, 32], ['Email address', email, 120],
    ['Address', address, 160], ['Notes', notes, 500],
  ]) {
    if (value.length > max) return { valid: false, error: `${label} must be ${max} characters or fewer.` };
  }
  return {
    valid: true,
    error: null,
    payload: { project, name, phone, email, address, notes },
  };
}

export function buildCustomerListViewModel({
  contacts = [],
  invoices = [],
  jobs = [],
  searchQuery = '',
  filter = 'all',
  projectId = null,
} = {}) {
  const safeProjectId = Number(projectId || 0) || null;
  const safeFilter = CUSTOMER_FILTERS.some((f) => f.key === filter) ? filter : 'all';
  const q = String(searchQuery || '').trim().toLowerCase();

  const projectFilter = (item) => {
    if (!safeProjectId || item?.project_id === undefined || item?.project_id === null) return true;
    return Number(item.project_id) === safeProjectId;
  };

  const scopedContacts = (Array.isArray(contacts) ? contacts : []).filter(projectFilter);
  const scopedInvoices = (Array.isArray(invoices) ? invoices : []).filter(projectFilter);
  const scopedJobs = (Array.isArray(jobs) ? jobs : []).filter(projectFilter);

  const cards = scopedContacts
    .map((c) => {
      const custInvoices = scopedInvoices.filter((i) => String(i.customer_id) === String(c.id));
      const custJobs = scopedJobs.filter((j) => String(j.customer_id) === String(c.id));
      const money = computeTruthfulCustomerSummary({ invoices: custInvoices, jobs: custJobs });
      const project = safeProjectId || Number(c.project_id);
      const qs = project ? `?project=${project}` : '';
      return {
        id: c.id ?? null,
        name: sanitizeContractorCopy(c.name || 'Unnamed Customer'),
        phone: sanitizeContractorCopy(c.phone || ''),
        email: sanitizeContractorCopy(c.email || ''),
        address: sanitizeContractorCopy(c.address || ''),
        summary: money,
        health_score: c.health_score == null ? null : Number(c.health_score), // KW Wave 1 F1: cached database-health score
        href: c.id ? `/ros/customers/${encodeURIComponent(String(c.id))}${qs}` : `/ros/customers${qs}`,
      };
    })
    .filter((card) => {
      if (safeFilter === 'owes_money' && card.summary.balance_owed_cents <= 0) return false;
      if (safeFilter === 'active_jobs' && card.summary.open_jobs_count <= 0) return false;
      if (!q) return true;
      const hay = `${card.name} ${card.phone} ${card.email} ${card.address}`.toLowerCase();
      return hay.includes(q);
    });

  return {
    project_id: safeProjectId,
    filter: safeFilter,
    filters: CUSTOMER_FILTERS.map((f) => ({ ...f, active: f.key === safeFilter })),
    search_query: sanitizeContractorCopy(searchQuery),
    count: cards.length,
    cards,
    empty_state: cards.length === 0
      ? {
          headline: q ? `No customers match "${sanitizeContractorCopy(searchQuery)}"` : 'No customers here yet.',
          subtitle: 'Add a customer with their phone number and address so every job stays linked.',
          cta_label: '+ Add Customer',
          modal: 'ros-add-customer-modal',
        }
      : null,
  };
}

export function buildCustomerDetailViewModel({
  customer = {},
  properties = [],
  jobs = [],
  invoices = [],
  calls = [],
  projectId = null,
} = {}) {
  const safeProjectId = Number(projectId || customer.project_id || 0) || null;
  const summary = computeTruthfulCustomerSummary({ invoices, jobs });
  const hasRecordedPayments = summary.total_paid_cents > 0;

  return {
    id: customer.id ?? null,
    project_id: safeProjectId,
    name: sanitizeContractorCopy(customer.name || 'Customer'),
    phone: sanitizeContractorCopy(customer.phone || ''),
    email: sanitizeContractorCopy(customer.email || ''),
    address: sanitizeContractorCopy(customer.address || ''),
    summary,
    properties: (Array.isArray(properties) ? properties : []).map((p) => ({
      id: p.id ?? null,
      address: sanitizeContractorCopy(p.address || p.name || 'Property'),
      href: p.id ? `/pm/property?id=${encodeURIComponent(String(p.id))}` : '/pm/properties',
    })),
    jobs: (Array.isArray(jobs) ? jobs : []).map((j) => ({
      id: j.id ?? null,
      title: sanitizeContractorCopy(j.title || 'Job'),
      stage: sanitizeContractorCopy(j.stage || j.status || 'needs_bid'),
      href: j.id ? `/ros/jobs/${encodeURIComponent(String(j.id))}` : '/ros/jobs',
    })),
    recent_calls: (Array.isArray(calls) ? calls : []).slice(0, 5).map((c) => ({
      id: c.id ?? null,
      direction: sanitizeContractorCopy(c.direction || 'inbound'),
      outcome: sanitizeContractorCopy(c.outcome || 'answered'),
      notes: sanitizeContractorCopy(c.notes || ''),
      created_at: c.created_at || null,
    })),
    danger_zone: buildSafeDangerZone({
      entityType: 'job',
      entityLabel: sanitizeContractorCopy(customer.name || 'this customer'),
      hasRecordedPayments,
    }),
  };
}
