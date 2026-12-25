/**
 * RankHub ROS — P1 Contractor Workflows & Ship-Dark Fastify Route Plugin
 * Node 22 ESM | Zero external dependencies | Project-scoped writes | Ship Dark (enabled=false default)
 *
 * Implements the missing core contractor buttons from the 10-App ROS Redesign:
 * - 1-Tap Next Step across the 7-step Job Journey (Needs Bid -> Paid)
 * - + Add Business & Rename Business payload validators
 * - + Log a Manual Call payload validator
 * - Capture "Unattached Drafts" tray view model
 * - Money "Start My Books" 1-click setup card view model
 * - Ship-Dark Fastify plugin: registerRosOverhaulRoutes(app, { enabled, store })
 */

import { sanitizeContractorCopy } from './ros-universal-schema.js';
import { buildOwnerApprovalsViewModel } from './ros-route-fixes.js';

export const JOB_JOURNEY_STAGES = Object.freeze([
  { key: 'needs_bid', label: 'Needs Bid', next_stage: 'bid_submitted', next_label: 'Send Bid' },
  { key: 'bid_submitted', label: 'Bid Sent', next_stage: 'approved', next_label: 'Mark Approved' },
  { key: 'approved', label: 'Approved', next_stage: 'scheduled', next_label: 'Schedule Job' },
  { key: 'scheduled', label: 'Scheduled', next_stage: 'in_progress', next_label: 'Start Work' },
  { key: 'in_progress', label: 'In Progress', next_stage: 'invoiced', next_label: 'Send Invoice' },
  { key: 'invoiced', label: 'Invoiced', next_stage: 'paid', next_label: 'Record Payment' },
  { key: 'paid', label: 'Paid', next_stage: null, next_label: null },
]);

export function getNextJobStep(currentStage) {
  const key = String(currentStage || '').trim().toLowerCase();
  const stage = JOB_JOURNEY_STAGES.find((s) => s.key === key);
  if (!stage || !stage.next_stage) {
    return {
      current_stage: stage ? stage.key : key || 'unknown',
      next_stage: null,
      button_label: null,
      can_advance: false,
    };
  }
  return {
    current_stage: stage.key,
    next_stage: stage.next_stage,
    button_label: stage.next_label,
    can_advance: true,
  };
}

export function validateManualCallPayload(input = {}) {
  const project = Number(input.project);
  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required to log a call.' };
  }
  const callerName = sanitizeContractorCopy(input.caller_name || '').slice(0, 100);
  const phone = sanitizeContractorCopy(input.phone || '').slice(0, 32);
  if (!callerName && !phone) {
    return { valid: false, error: 'Enter a caller name or phone number.' };
  }
  const direction = ['inbound', 'outbound'].includes(String(input.direction || '').toLowerCase())
    ? String(input.direction).toLowerCase()
    : 'inbound';
  const outcome = ['answered', 'missed', 'voicemail', 'callback_needed'].includes(String(input.outcome || '').toLowerCase())
    ? String(input.outcome).toLowerCase()
    : 'answered';

  return {
    valid: true,
    error: null,
    payload: {
      project,
      caller_name: callerName || 'Unknown Caller',
      phone,
      direction,
      outcome,
      notes: sanitizeContractorCopy(input.notes || '').slice(0, 500),
      // F1/B18: optional job link — the adapter validates it against the caller's contact.
      job_id: Number(input.job_id) > 0 ? Number(input.job_id) : null,
    },
  };
}

export function validateBusinessRenamePayload(input = {}) {
  const project = Number(input.project);
  const name = sanitizeContractorCopy(input.name || '').slice(0, 80);
  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'Pick a business to rename.' };
  }
  if (name.length < 2) {
    return { valid: false, error: 'Business name must be at least 2 characters.' };
  }
  return { valid: true, error: null, payload: { project, name } };
}

export function validateNewBusinessPayload(input = {}) {
  const name = sanitizeContractorCopy(input.name || '').slice(0, 80);
  if (name.length < 2) {
    return { valid: false, error: 'Enter a business name (at least 2 characters).' };
  }
  const brandKey = ['crr', 'cps'].includes(String(input.brand_key || '').toLowerCase())
    ? String(input.brand_key).toLowerCase()
    : 'default';
  const trade = sanitizeContractorCopy(input.trade || 'general').slice(0, 40) || 'general';
  return {
    valid: true,
    error: null,
    payload: { name, trade, brand_key: brandKey },
  };
}

export function buildUnattachedDraftsTray({ drafts = [], projectId = null } = {}) {
  const safeProjectId = Number.isInteger(Number(projectId)) ? Number(projectId) : null;
  const unattached = (Array.isArray(drafts) ? drafts : [])
    .filter((d) => {
      if (safeProjectId && d?.project_id !== undefined && Number(d.project_id) !== safeProjectId) {
        return false;
      }
      return d?.job_id === null || d?.job_id === undefined || d?.job_id === '';
    })
    .map((d) => {
      const rawThumb = String(d?.thumb_url || '').trim();
      const thumbUrl = rawThumb && safeProjectId && !rawThumb.includes('project=')
        ? `${rawThumb}${rawThumb.includes('?') ? '&' : '?'}project=${encodeURIComponent(String(safeProjectId))}`
        : rawThumb;
      return {
        id: d?.id ?? null,
        kind: sanitizeContractorCopy(d?.kind || 'photo'),
        label: sanitizeContractorCopy(d?.label || 'Unattached capture'),
        created_at: d?.created_at || null,
        thumb_url: thumbUrl,
        attach_href: d?.id ? `/field/photos?attach_draft=${encodeURIComponent(String(d.id))}` : '/field/photos',
      };
    });

  return {
    project_id: safeProjectId,
    count: unattached.length,
    has_drafts: unattached.length > 0,
    items: unattached,
    headline: unattached.length === 1
      ? '1 photo or scan waiting for a job'
      : `${unattached.length} photos or scans waiting for a job`,
  };
}

export function buildStartMyBooksCard({ projectId = null, hasAccounts = false, accountCount = 0 } = {}) {
  const safeProjectId = Number.isInteger(Number(projectId)) ? Number(projectId) : null;
  if (hasAccounts || Number(accountCount) > 0) {
    return {
      project_id: safeProjectId,
      needs_setup: false,
      headline: 'Your books are ready',
      subtitle: `${Number(accountCount) || 1} categories set up for income and job costs.`,
      cta_label: 'Open Books',
      cta_href: '/books/home',
    };
  }
  return {
    project_id: safeProjectId,
    needs_setup: true,
    headline: 'Start My Books in 1 tap',
    subtitle: 'Set up simple contractor income, materials, labor, and overhead categories automatically.',
    cta_label: 'Start My Books',
    action_url: '/api/ros/books/quick-setup',
    action_payload: { project: safeProjectId },
  };
}

/**
 * Ship-Dark Fastify plugin (Law 5: OFF by default until ROS_OVERHAUL_ROUTES_ENABLED=1).
 */
export function registerRosOverhaulRoutes(app, { enabled = false, store = null } = {}) {
  if (!enabled) return { mounted: false, routes: [] };

  const mountedRoutes = [];

  app.get('/pm/owner-approvals', async (req, reply) => {
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    const approvals = store?.listOwnerApprovals ? await store.listOwnerApprovals({ projectId }) : [];
    const view = buildOwnerApprovalsViewModel({ approvals, projectId });
    if (req.query?.format === 'json') return view;
    if (typeof reply.page === 'function') return reply.page('pm-owner-approvals.ejs', { title: 'Owner Approvals', view });
    if (typeof reply.view === 'function') return reply.view('pm-owner-approvals.ejs', { view });
    return view;
  });
  mountedRoutes.push('GET /pm/owner-approvals');

  app.post('/api/ros/jobs/:id/next-step', async (req, reply) => {
    const jobId = Number(req.params?.id);
    const project = Number(req.body?.project);
    const step = getNextJobStep(req.body?.current_stage);
    if (!Number.isInteger(jobId) || jobId <= 0 || !Number.isInteger(project) || project <= 0) {
      return reply.code(400).send({ ok: false, error: 'Valid job id and project are required.' });
    }
    if (!step.can_advance) {
      return reply.code(409).send({ ok: false, error: 'This job is already in its final stage.' });
    }
    if (step.next_stage === 'paid' || step.next_stage === 'scheduled') {
      return reply.code(409).send({ ok: false, error: step.next_stage === 'paid'
        ? 'Record the payment on the invoice.' : 'Choose a date and time on Schedule.' });
    }
    if (!store?.advanceJobStage) return reply.code(503).send({ ok: false, error: 'Job changes unavailable.' });
    await store.advanceJobStage({ jobId, projectId: project, currentStage: step.current_stage, nextStage: step.next_stage });
    return { ok: true, job_id: jobId, project, stage: step.next_stage };
  });
  mountedRoutes.push('POST /api/ros/jobs/:id/next-step');

  app.post('/api/ros/calls/manual', async (req, reply) => {
    const check = validateManualCallPayload(req.body || {});
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const saved = await store?.logManualCall?.(check.payload);
    if (!saved?.id) return reply.code(503).send({ ok: false, error: 'Save could not be confirmed. Please try again.' });
    return { ok: true, call: saved };
  });
  mountedRoutes.push('POST /api/ros/calls/manual');

  app.post('/api/ros/books/quick-setup', async (req, reply) => {
    const project = Number(req.body?.project);
    if (!Number.isInteger(project) || project <= 0) {
      return reply.code(400).send({ ok: false, error: 'A valid business (project) is required.' });
    }
    const result = await store?.seedDefaultBooks?.({ projectId: project });
    if (!result?.chart) return reply.code(503).send({ ok: false, error: 'Books setup could not be confirmed.' });
    return { ok: true, project, ...result, redirect: '/books/home?project=' + project };
  });
  mountedRoutes.push('POST /api/ros/books/quick-setup');

  app.post('/api/ros/businesses/rename', async (req, reply) => {
    const check = validateBusinessRenamePayload(req.body || {});
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const result = await store?.renameBusiness?.(check.payload);
    if (result?.name !== check.payload.name) return reply.code(503).send({ ok: false, error: 'Business name could not be confirmed.' });
    return { ok: true, ...check.payload };
  });
  mountedRoutes.push('POST /api/ros/businesses/rename');

  return { mounted: true, routes: mountedRoutes };
}
