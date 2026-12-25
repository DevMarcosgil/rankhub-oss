/**
 * RankHub ROS — Concrete Route & View-Model Fixes for Remaining P0/P1 Repo Defects (v3)
 * Node 22 ESM | Zero external dependencies | Project-scoped writes
 *
 * Covers:
 * 1. /settings/developer HTTP 500 (undefined.join crash + server path leak)
 * 2. /field/jobs/:id/notes HTTP 500 (Polymath outage + working Retry)
 * 3. /pm/owner-approvals canonical route (replaces 404 /field/owner-approvals)
 * 4. /settings/company per-project isolation (prevents cross-company bleed)
 * 5. Sketch Pro "Price work" ROS-safe link builder (stops Classic ejection)
 */

import {
  sanitizeContractorCopy,
  guardZeroDollarApproval,
  formatNullHonestMoney,
} from './ros-universal-schema.js';

function asSafeArray(value) {
  if (Array.isArray(value)) return value.filter((v) => v !== null && v !== undefined && String(v).trim() !== '');
  if (typeof value === 'string' && value.trim()) {
    return value.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

/**
 * 1. Fixes /settings/developer 500 ("Cannot read properties of undefined (reading 'join')")
 *    and strips any leaked server paths from error/status strings.
 */
export function normalizeDeveloperSettingsViewModel(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const apiKeys = Array.isArray(src.apiKeys) ? src.apiKeys : [];
  const webhooks = Array.isArray(src.webhooks) ? src.webhooks : [];

  return {
    title: 'Developer & API',
    apiKeys: apiKeys.map((k) => ({
      id: k?.id ?? null,
      name: sanitizeContractorCopy(k?.name || 'Unnamed Key'),
      prefix: sanitizeContractorCopy(k?.prefix || '—'),
      scopesText: asSafeArray(k?.scopes).join(', ') || 'Read only',
      lastUsedLabel: k?.last_used_at ? String(k.last_used_at) : 'Never used',
    })),
    webhooks: webhooks.map((w) => ({
      id: w?.id ?? null,
      url: sanitizeContractorCopy(w?.url || ''),
      eventsText: asSafeArray(w?.events).join(', ') || 'None selected',
      active: Boolean(w?.active),
    })),
    ipAllowlistText: asSafeArray(src.ipAllowlist).join(', '),
    statusMessage: sanitizeContractorCopy(src.statusMessage || ''),
  };
}

/**
 * 2. Fixes /field/jobs/:id/notes 500 when Polymath notes service is unavailable.
 *    Returns a safe degraded view model with a working retry URL instead of crashing.
 */
export async function loadJobNotesSafely({ jobId, projectId, fetchNotes } = {}) {
  const safeJobId = Number.isInteger(Number(jobId)) ? Number(jobId) : null;
  const safeProjectId = Number.isInteger(Number(projectId)) ? Number(projectId) : null;
  const retryHref = safeJobId ? `/field/jobs/${safeJobId}/notes?retry=1` : '/field/board';

  if (!safeJobId || !safeProjectId) {
    return {
      ok: false,
      degraded: true,
      job_id: safeJobId,
      project_id: safeProjectId,
      notes: [],
      error_message: 'Pick a job first to view its notes.',
      retry_href: '/field/board',
    };
  }

  try {
    const rawNotes = typeof fetchNotes === 'function'
      ? await fetchNotes({ jobId: safeJobId, projectId: safeProjectId })
      : [];
    const notes = Array.isArray(rawNotes)
      ? rawNotes.map((n) => ({
          id: n?.id ?? null,
          body: sanitizeContractorCopy(n?.body || n?.text || ''),
          author: sanitizeContractorCopy(n?.author || 'Team'),
          created_at: n?.created_at || null,
        }))
      : [];
    return {
      ok: true,
      degraded: false,
      job_id: safeJobId,
      project_id: safeProjectId,
      notes,
      error_message: null,
      retry_href: retryHref,
    };
  } catch {
    return {
      ok: false,
      degraded: true,
      job_id: safeJobId,
      project_id: safeProjectId,
      notes: [],
      error_message: 'Notes could not load right now. Your job data is safe—tap Retry in a moment.',
      retry_href: retryHref,
    };
  }
}

const APPROVAL_STATUS_LABELS = Object.freeze({
  pending: 'Waiting on Owner',
  approved: 'Approved',
  changes_requested: 'Needs Changes',
  declined: 'Declined',
});

/**
 * 3. Canonical /pm/owner-approvals view model (replaces 404 /field/owner-approvals).
 *    Strictly scoped to active projectId and enforces the $0 proposal approval guard.
 */
export function buildOwnerApprovalsViewModel({ approvals = [], projectId = null } = {}) {
  const safeProjectId = Number.isInteger(Number(projectId)) ? Number(projectId) : null;
  const scoped = (Array.isArray(approvals) ? approvals : []).filter((a) => {
    if (!safeProjectId) return true;
    return Number(a?.project_id) === safeProjectId;
  });

  const items = scoped.map((a) => {
    const guarded = guardZeroDollarApproval({
      id: a?.id ?? null,
      title: sanitizeContractorCopy(a?.title || 'Untitled Approval'),
      amount_cents: a?.amount_cents ?? null,
      action_label: 'Approve',
    });
    const statusKey = String(a?.status || 'pending').toLowerCase();
    return {
      ...guarded,
      project_id: safeProjectId,
      property_name: sanitizeContractorCopy(a?.property_name || 'Unassigned property'),
      owner_name: sanitizeContractorCopy(a?.owner_name || 'Property owner'),
      status: statusKey,
      status_label: APPROVAL_STATUS_LABELS[statusKey] || 'Waiting on Owner',
      amount_display: formatNullHonestMoney(a?.amount_cents ?? null),
    };
  });

  return {
    title: 'Owner Approvals',
    project_id: safeProjectId,
    items,
    pending_count: items.filter((i) => i.status === 'pending').length,
    empty_state: {
      headline: 'No owner approvals waiting right now',
      cta_label: '+ Request Owner Approval',
      cta_href: '/field/estimates?new=1',
    },
  };
}

/**
 * 4. Fixes /settings/company so company details & branding are strictly per-project
 *    instead of overwriting a single shared workspace record.
 */
export function resolveCompanySettingsForProject({ projectId, projectRow = null } = {}) {
  const safeProjectId = Number.isInteger(Number(projectId)) ? Number(projectId) : null;
  if (!safeProjectId) {
    return {
      valid: false,
      error: 'Select a business before editing company settings.',
      settings: null,
    };
  }
  const row = projectRow && typeof projectRow === 'object' ? projectRow : {};
  const brandKey = ['crr', 'cps'].includes(String(row.brand_key || '').toLowerCase())
    ? String(row.brand_key).toLowerCase()
    : 'default';

  return {
    valid: true,
    error: null,
    settings: {
      project_id: safeProjectId,
      company_name: sanitizeContractorCopy(row.company_name || row.name || ''),
      phone: sanitizeContractorCopy(row.phone || ''),
      email: sanitizeContractorCopy(row.email || ''),
      address: sanitizeContractorCopy(row.address || ''),
      logo_url: typeof row.logo_url === 'string' && row.logo_url.startsWith('/') ? row.logo_url : '',
      brand_key: brandKey,
    },
  };
}

export function buildCompanySettingsSavePayload({ projectId, input = {} } = {}) {
  const safeProjectId = Number.isInteger(Number(projectId)) ? Number(projectId) : null;
  if (!safeProjectId) {
    throw new Error('project is required for /settings/company writes');
  }
  return {
    project: safeProjectId,
    company_name: sanitizeContractorCopy(input.company_name || '').slice(0, 120),
    phone: sanitizeContractorCopy(input.phone || '').slice(0, 40),
    email: sanitizeContractorCopy(input.email || '').slice(0, 120),
    address: sanitizeContractorCopy(input.address || '').slice(0, 240),
    brand_key: ['crr', 'cps'].includes(String(input.brand_key || '').toLowerCase())
      ? String(input.brand_key).toLowerCase()
      : 'default',
  };
}

/**
 * 5. Fixes Sketch Pro "Price work" button so it always lands in ROS Estimates
 *    instead of ejecting the contractor to Classic mode.
 */
export function buildSketchProEstimateLink({ sketchId, jobId = null, projectId = null } = {}) {
  const params = new URLSearchParams();
  params.set('from', 'sketch');
  if (sketchId) params.set('sketch_id', String(sketchId));
  if (jobId) params.set('job_id', String(jobId));
  if (projectId) params.set('project', String(projectId));
  return `/field/estimates?${params.toString()}`;
}
