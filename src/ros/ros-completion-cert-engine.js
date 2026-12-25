/**
 * RankHub ROS — Printable Job Completion & Workmanship Record Engine
 * Node 22 ESM (Node 18+ compatible) | Zero external dependencies
 *
 * Builds a clean homeowner handoff record once a job is Done or Paid.
 * Strictly honors Zero-Invented-Warranties guardrail: uses ONLY the contractor's
 * explicitly entered warranty text (or omits the warranty block if none was entered).
 */

const COMPLETED_STAGES = new Set(['done', 'paid', 'completed']);

export function buildCompletionRecord({
  projectId,
  company = {},
  job = {},
  customer = {},
  warrantyTerms = '',
  completedDate = '',
  completedItems = [],
} = {}) {
  const pid = Number(projectId);
  if (!Number.isFinite(pid) || pid <= 0) {
    return { ok: false, error: 'Active company project ID is required.' };
  }

  const stage = String(job.stage || job.status || '').toLowerCase().trim();
  if (!COMPLETED_STAGES.has(stage)) {
    return {
      ok: false,
      error: 'Mark this job Done or Paid before generating a Completion Record.',
    };
  }

  const companyName = String(company.name || '').trim();
  if (!companyName) {
    return {
      ok: false,
      error: 'Set your company name in Company Settings before printing a Completion Record.',
    };
  }

  const cleanWarranty = String(warrantyTerms || '').trim();
  const cleanItems = (Array.isArray(completedItems) ? completedItems : [])
    .filter((x) => x != null && (typeof x !== 'object' || x.done !== false))
    .map((x) => {
      if (typeof x === 'string') return x.trim();
      if (typeof x === 'object') return String(x.label || x.text || '').trim();
      return '';
    })
    .filter(Boolean);

  const customerName = String(customer.name || job.customer_name || 'Homeowner').trim();
  const jobAddress = String(customer.address || job.address || '').trim();

  return {
    ok: true,
    project_id: pid,
    job_id: job.id ?? null,
    job_code: String(job.job_code || '').trim(),
    job_title: String(job.title || 'Completed Work').trim(),
    completed_date: String(completedDate || job.completed_at || '').trim() || 'Recorded in RankHub',
    company_name: companyName,
    customer_name: customerName,
    job_address: jobAddress,
    company: {
      name: companyName,
      phone: String(company.phone || '').trim(),
      email: String(company.email || '').trim(),
      address: String(company.address || '').trim(),
    },
    customer: {
      name: customerName,
      address: jobAddress,
      phone: String(customer.phone || '').trim(),
    },
    completed_items: cleanItems,
    has_warranty_terms: cleanWarranty.length > 0,
    warranty_terms: cleanWarranty,
  };
}
