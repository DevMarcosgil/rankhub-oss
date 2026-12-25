/**
 * RankHub ROS — App 9: Ask Unified Search Engine
 * Node 22 ESM | Zero external dependencies
 *
 * Wires Jobs, Job Codes, Customers, Unpaid Invoices, Sketch Pro,
 * and plain-English contractor synonyms into one 3-second search view.
 */

import {
  formatNullHonestMoney,
  sanitizeContractorCopy,
  searchRosEntities,
} from './ros-universal-schema.js';

export const ASK_QUICK_CHIPS = Object.freeze([
  { label: 'Who owes me?', query: 'who owes me' },
  { label: 'Who called?', query: 'who called' },
  { label: 'Sketch Pro', query: 'sketch' },
  { label: 'Gutters', query: 'gutters' },
  { label: 'Roof jobs', query: 'roof' },
  { label: 'Money & Books', query: 'money' },
]);

export function buildAskSearchViewModel({
  query = '',
  jobs = [],
  contacts = [],
  invoices = [],
  tools = [],
  projectId = null,
} = {}) {
  const safeProjectId = Number(projectId || 0) || null;
  const cleanQuery = sanitizeContractorCopy(query);
  const qLower = cleanQuery.toLowerCase();

  const projectFilter = (item) => {
    if (!safeProjectId || item?.project_id === undefined || item?.project_id === null) return true;
    return Number(item.project_id) === safeProjectId;
  };

  const scopedJobs = (Array.isArray(jobs) ? jobs : []).filter(projectFilter);
  const scopedContacts = (Array.isArray(contacts) ? contacts : []).filter(projectFilter);
  const scopedInvoices = (Array.isArray(invoices) ? invoices : []).filter(projectFilter);

  const base = searchRosEntities({
    query: cleanQuery,
    jobs: scopedJobs,
    contacts: scopedContacts,
    tools,
  });

  const asksMoney = /owe|unpaid|invoice|bill|money|pay/.test(qLower);
  const matchedInvoices = !qLower
    ? []
    : scopedInvoices
        .filter((inv) => {
          const hay = `${inv.invoice_number || ''} ${inv.customer_name || ''} ${inv.status || ''}`.toLowerCase();
          if (hay.includes(qLower)) return true;
          if (asksMoney && Number(inv.balance_cents || 0) > 0 && String(inv.status || '').toLowerCase() !== 'draft') {
            return true;
          }
          return false;
        })
        .slice(0, 10)
        .map((inv) => ({
          id: inv.id ?? null,
          label: sanitizeContractorCopy(inv.customer_name || inv.invoice_number || 'Invoice'),
          amount_display: formatNullHonestMoney(inv.balance_cents ?? inv.total_cents),
          href: inv.id ? `/field/payments?invoice=${encodeURIComponent(String(inv.id))}` : '/field/payments',
        }));

  const totalMatches = base.jobs.length + base.contacts.length + base.tools.length + matchedInvoices.length;

  return {
    project_id: safeProjectId,
    query: cleanQuery,
    quick_chips: ASK_QUICK_CHIPS,
    total_matches: totalMatches,
    results: {
      jobs: base.jobs,
      contacts: base.contacts,
      invoices: matchedInvoices,
      tools: base.tools,
    },
    empty_state: cleanQuery && totalMatches === 0
      ? {
          headline: `Nothing matched "${cleanQuery}"`,
          subtitle: 'Try a customer name, job code, "who owes me", or "sketch".',
        }
      : null,
  };
}
