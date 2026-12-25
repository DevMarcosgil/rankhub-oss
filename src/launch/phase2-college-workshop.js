// Pack D — Phase 2: Learn Shelf + Catalog Ingest, Progression Checker v1,
// Start-Track Sandbox Exercises, Per-Workspace Zettle Brain,
// MCP Server/Client Scoped Tokens, Workshop Sandbox (Security Gate + Caps),
// 10 Flow Templates, Visual Automation Canvas v1, Discuss-Mode Builder v1, Code Library.

import crypto from 'node:crypto';
import { PACK_D_FLAGS } from './phase0-core.js';

// Phase 2 #11: Idempotent Learn catalog ingest (290 workbook items + 33 Empresario PDFs).
export function normalizeLearnCatalogBatch(items = [], workspaceId = 0) {
  const seen = new Map();
  for (let i = 0; i < items.length; i += 1) {
    const raw = items[i] || {};
    const externalKey = String(raw.external_key || raw.key || `item_${i + 1}`).trim();
    if (!externalKey) continue;
    seen.set(externalKey, {
      workspace_id: Number(workspaceId || 0),
      external_key: externalKey,
      source_kind: raw.source_kind === 'empresario_pdf' ? 'empresario_pdf' : 'workbook_item',
      title: String(raw.title || externalKey).trim(),
      stage_tag: String(raw.stage_tag || 'start').trim(),
      trade_tag: String(raw.trade_tag || 'general').trim(),
      language_code: String(raw.language_code || 'en').trim(),
      sort_order: Number(raw.sort_order ?? i + 1),
    });
  }
  return Array.from(seen.values()).sort((a, b) => a.sort_order - b.sort_order);
}

// Phase 2 #12: Progression Checker v1 (next lesson + transcript).
export function evaluateLearnerProgression(catalogItems = [], completedKeys = []) {
  const doneSet = new Set(completedKeys);
  const ordered = [...catalogItems].sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
  const nextLesson = ordered.find((item) => !doneSet.has(item.external_key)) || null;
  const completedCount = ordered.filter((item) => doneSet.has(item.external_key)).length;
  return {
    total_items: ordered.length,
    completed_count: completedCount,
    completion_pct: ordered.length ? Math.round((completedCount / ordered.length) * 100) : 0,
    next_lesson: nextLesson,
    transcript: ordered.map((item) => ({
      external_key: item.external_key,
      title: item.title,
      status: doneSet.has(item.external_key) ? 'completed' : 'pending',
    })),
  };
}

// Phase 2 #13: Start-track lessons with real sandbox app-action exercises.
export const START_TRACK_EXERCISES = Object.freeze([
  { exercise_key: 'create_sandbox_job', title: 'Create your first job in the practice project', required_action: 'job.create', sandbox_only: true },
  { exercise_key: 'build_sandbox_estimate', title: 'Build a draft estimate in the practice project', required_action: 'estimate.create', sandbox_only: true },
]);

export function verifyStartTrackExercise({ exerciseKey, observedAction, isSandboxProject = false } = {}) {
  const def = START_TRACK_EXERCISES.find((e) => e.exercise_key === exerciseKey);
  if (!def) return { verified: false, reason: 'Unknown exercise' };
  if (!isSandboxProject) return { verified: false, reason: 'Exercises must run inside a practice sandbox project.' };
  if (observedAction !== def.required_action) {
    return { verified: false, reason: `Expected action ${def.required_action}` };
  }
  return { verified: true, exercise_key: def.exercise_key };
}

// Phase 2 #14: Per-workspace Zettle brain (notes, collisions, daily notes).
export function createZettleNote({ workspaceId, projectId = 0, title = '', bodyText = '', noteKind = 'permanent', noteDate = null } = {}) {
  if (!workspaceId) throw new Error('workspaceId is required');
  const slug = String(title || 'untitled')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 96) || 'untitled';
  return {
    workspace_id: Number(workspaceId),
    project_id: Number(projectId || 0),
    slug,
    title: String(title || 'Untitled Note').trim(),
    body_text: String(bodyText || ''),
    note_kind: noteKind === 'daily' ? 'daily' : 'permanent',
    note_date: noteDate || null,
  };
}

// Phase 2 #15: MCP server (tools-out) + MCP client (tools-in) with scoped tokens.
export function issueScopedMcpToken({ workspaceId, label = 'External AI', scopes = ['jobs:read'] } = {}) {
  if (!workspaceId) throw new Error('workspaceId is required');
  const rawToken = `va_mcp_${crypto.randomBytes(18).toString('hex')}`;
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  return {
    raw_token: rawToken,
    record: {
      workspace_id: Number(workspaceId),
      token_label: String(label || 'External AI').trim(),
      token_hash: tokenHash,
      scopes: Array.from(new Set(scopes)),
      revoked: false,
    },
  };
}

export function authorizeMcpToolCall({ tokenRecord, workspaceId, requiredScope } = {}) {
  if (!tokenRecord || tokenRecord.revoked) return { allowed: false, statusCode: 401, reason: 'Token revoked or missing' };
  if (Number(tokenRecord.workspace_id) !== Number(workspaceId)) return { allowed: false, statusCode: 404, reason: 'Cross-workspace access denied' };
  if (!Array.isArray(tokenRecord.scopes) || !tokenRecord.scopes.includes(requiredScope)) {
    return { allowed: false, statusCode: 403, reason: 'Token lacks required scope' };
  }
  return { allowed: true, statusCode: 200 };
}

// Phase 2 #15 (client / tools-in half): register an external MCP server for a
// workspace. Registration is stored scoped to the workspace; the connection
// itself stays dark (live_enabled: false) until the MCP external flag opens.
export function buildExternalMcpServerRegistration({ workspaceId, projectId = 0, serverName = '', endpointUrl = '', scopes = [] } = {}) {
  if (!workspaceId) throw new Error('workspaceId is required');
  const name = String(serverName || '').trim();
  if (name.length < 2) {
    return { ok: false, statusCode: 400, error: 'Server name is required.' };
  }
  let url;
  try {
    url = new URL(String(endpointUrl || '').trim());
  } catch {
    return { ok: false, statusCode: 400, error: 'A valid endpoint URL is required.' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, statusCode: 400, error: 'Endpoint URL must start with http:// or https://' };
  }
  const cleanScopes = Array.from(new Set((Array.isArray(scopes) ? scopes : []).map((s) => String(s).trim()).filter(Boolean)));
  return {
    ok: true,
    statusCode: 201,
    record: {
      workspace_id: Number(workspaceId),
      project_id: Number(projectId || 0),
      server_name: name,
      endpoint_url: url.toString(),
      scopes: cleanScopes,
      live_enabled: false,
    },
  };
}

// Phase 2 #16 & #19: Workshop Sandbox + Discuss-Mode Tool Builder v1 (security gate enforced).
export const WORKSHOP_LIMITS = Object.freeze({
  max_runtime_ms: 3000,
  max_memory_mb: 64,
});

export function evaluateWorkshopPromotion({
  toolSlug,
  runtimeMs = 500,
  memoryMb = 32,
  securityChecklistPassed = false,
  ownerApprovedProdWrite = false,
  prodWriteFlag = PACK_D_FLAGS.WORKSHOP_PROD_WRITE_ENABLED,
} = {}) {
  const blockers = [];
  if (runtimeMs > WORKSHOP_LIMITS.max_runtime_ms) blockers.push('Exceeds sandbox runtime cap (3000ms).');
  if (memoryMb > WORKSHOP_LIMITS.max_memory_mb) blockers.push('Exceeds sandbox memory cap (64MB).');
  if (!securityChecklistPassed) blockers.push('Security review checklist must be completed before promotion.');
  if (!ownerApprovedProdWrite) blockers.push('Owner approval gate is required before writing production data.');
  if (!prodWriteFlag) blockers.push('Production writes are currently paused in sandbox mode.');
  return {
    tool_slug: toolSlug,
    can_write_production: blockers.length === 0,
    sandbox_only: blockers.length > 0,
    blockers,
  };
}

export function buildDiscussModeToolDraft({ workspaceId, prompt = '', title = '' } = {}) {
  return {
    workspace_id: Number(workspaceId),
    title: String(title || 'Draft Custom Tool').trim(),
    plan_steps: [
      'Confirm which workspace records the tool will read',
      'Run inside the isolated Workshop sandbox with runtime and memory caps',
      'Review output as a draft before requesting owner approval',
    ],
    source_prompt: String(prompt || '').trim(),
    status: 'sandbox_draft',
    prod_write_approved: false,
    security_checklist_passed: false,
  };
}

// Phase 2 #17: Flow-Template Gallery (10 starter flows — 3 specified + 7 register picks, all send-gated).
export const STARTER_FLOW_GALLERY = Object.freeze([
  { flow_key: 'estimate_followup_chase', title: 'Estimate Follow-Up Chase', trigger_event: 'estimate.sent', send_enabled: false, origin: 'specified' },
  { flow_key: 'missed_call_text_back', title: 'Missed-Call Text-Back', trigger_event: 'call.missed', send_enabled: false, origin: 'specified' },
  { flow_key: 'review_ask_after_paid', title: 'Review Ask After Paid Invoice', trigger_event: 'invoice.paid', send_enabled: false, origin: 'specified' },
  { flow_key: 'new_lead_welcome_draft', title: 'New Lead Instant Draft Reply', trigger_event: 'lead.created', send_enabled: false, origin: 'register_pick' },
  { flow_key: 'appointment_24h_reminder', title: '24-Hour Appointment Reminder Draft', trigger_event: 'schedule.upcoming_24h', send_enabled: false, origin: 'register_pick' },
  { flow_key: 'stalled_job_owner_alert', title: 'Stalled Job Owner Alert', trigger_event: 'job.stalled_7d', send_enabled: false, origin: 'register_pick' },
  { flow_key: 'overdue_invoice_nudge', title: 'Overdue Invoice Draft Nudge', trigger_event: 'invoice.overdue_7d', send_enabled: false, origin: 'register_pick' },
  { flow_key: 'post_job_photo_recap', title: 'Post-Job Photo Recap Draft', trigger_event: 'job.completed', send_enabled: false, origin: 'register_pick' },
  { flow_key: 'coi_expiry_reminder', title: 'Subcontractor Insurance Renewal Reminder', trigger_event: 'vendor.coi_expiring_30d', send_enabled: false, origin: 'register_pick' },
  { flow_key: 'seasonal_maintenance_check', title: 'Seasonal Maintenance Check-In Draft', trigger_event: 'schedule.seasonal_due', send_enabled: false, origin: 'register_pick' },
]);

// Phase 2 #18: Visual Automation Canvas v1 (business blocks only: jobs/estimates/calls).
export const ALLOWED_CANVAS_BLOCK_TYPES = Object.freeze([
  'trigger.job',
  'trigger.estimate',
  'trigger.call',
  'trigger.invoice',
  'action.draft_message',
  'action.create_task',
  'action.update_stage',
  'action.work_log',
]);

export function validateAutomationCanvas({ title = '', blocks = [], edges = [] } = {}) {
  const invalidBlocks = blocks.filter((b) => !ALLOWED_CANVAS_BLOCK_TYPES.includes(b.type));
  return {
    valid: Boolean(String(title).trim()) && blocks.length > 0 && invalidBlocks.length === 0,
    invalid_blocks: invalidBlocks,
    send_gated: true,
    edge_count: edges.length,
  };
}

// Phase 2 #20: Per-workspace Code Library (ANSI + OSHA + building codes, customer-owned copies only).
export function createCodeLibraryEntry({ workspaceId, projectId = 0, standardFamily = 'OSHA', jurisdiction = '', sectionRef = '', title = '', summaryNotes = '' } = {}) {
  if (!workspaceId) throw new Error('workspaceId is required');
  return {
    workspace_id: Number(workspaceId),
    project_id: Number(projectId || 0),
    standard_family: ['ANSI', 'OSHA', 'BUILDING'].includes(String(standardFamily).toUpperCase())
      ? String(standardFamily).toUpperCase()
      : 'BUILDING',
    jurisdiction: String(jurisdiction || 'Local').trim(),
    section_ref: String(sectionRef || '').trim(),
    title: String(title || '').trim(),
    summary_notes: String(summaryNotes || '').trim(),
    customer_owned_copy: true,
    private_to_workspace: true,
    republish_allowed: false,
  };
}
