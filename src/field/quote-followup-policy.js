// src/field/quote-followup-policy.js — Jobber parity gap 3:
// Configurable quote follow-up policies, reply/closed-quote/change-request suppression,
// batch sweep runner, UI status summary helper, and strict DB-level duplicate suppression.
// Never sends outbound email/SMS directly.

import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { fail, txRetry } from '../crm/store.js';

export const CLOSED_QUOTE_STATUSES = Object.freeze(['signed', 'approved', 'declined', 'expired', 'converted', 'canceled', 'won', 'lost']);
export const DEFAULT_POLICY = Object.freeze({
  enabled: false,
  cadence_days: [2, 5, 10],
  max_reminders: 3,
  stop_on_reply: true,
  stop_on_change_request: true,
  stop_on_closed: true,
});

export function normalizeCadenceDays(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : String(raw || '')
        .split(/[,\s]+/)
        .filter(Boolean);
  const cleaned = [...new Set(arr.map((n) => Math.floor(Number(n))).filter((n) => Number.isInteger(n) && n >= 1 && n <= 90))]
    .sort((a, b) => a - b);
  return cleaned.length ? cleaned : [...DEFAULT_POLICY.cadence_days];
}

const checked = value => [true, 1, '1', 'true', 'on'].includes(value);

export function normalizePolicy(input = {}) {
  const cadence_days = normalizeCadenceDays(input.cadence_days ?? input.cadenceDays ?? DEFAULT_POLICY.cadence_days);
  const rawMax = Number(input.max_reminders ?? input.maxReminders ?? cadence_days.length);
  const max_reminders = Number.isInteger(rawMax) ? Math.max(0, Math.min(rawMax, 10)) : cadence_days.length;
  return {
    enabled: checked(input.enabled),
    cadence_days: cadence_days.slice(0, Math.max(1, max_reminders || cadence_days.length)),
    max_reminders,
    stop_on_reply: checked(input.stop_on_reply ?? true),
    stop_on_change_request: checked(input.stop_on_change_request ?? true),
    stop_on_closed: checked(input.stop_on_closed ?? true),
  };
}

export function buildFollowupDedupeKey({ workspaceId, projectId, proposalId, stepNumber }) {
  const raw = `qfu:${Number(workspaceId)}:${Number(projectId)}:${Number(proposalId)}:step:${Number(stepNumber)}`;
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 64);
}

/**
 * Pure policy evaluator used by both the scheduler sweep and unit tests.
 * Returns { action: 'queue' | 'suppress' | 'skip', reason, stepNumber?, scheduledFor? }.
 */
export function evaluateQuoteFollowup({
  policy,
  quote,
  sentSteps = [],
  hasCustomerReply = false,
  hasOpenChangeRequest = false,
  now = new Date(),
}) {
  const p = normalizePolicy(policy);
  if (!p.enabled) return { action: 'skip', reason: 'policy_disabled' };

  const status = String(quote?.status || '').toLowerCase();
  if (p.stop_on_closed && CLOSED_QUOTE_STATUSES.includes(status)) {
    return { action: 'suppress', reason: `quote_${status}` };
  }
  if (!['sent', 'viewed'].includes(status)) {
    return { action: 'skip', reason: 'quote_not_sent' };
  }
  if (p.stop_on_change_request && hasOpenChangeRequest) {
    return { action: 'suppress', reason: 'change_requested' };
  }
  if (p.stop_on_reply && hasCustomerReply) {
    return { action: 'suppress', reason: 'customer_replied' };
  }

  const sentSet = new Set(sentSteps.map((n) => Number(n)));
  if (sentSet.size >= p.max_reminders) {
    return { action: 'skip', reason: 'max_reminders_reached' };
  }

  const sentAt = quote?.sent_at ? new Date(quote.sent_at) : null;
  if (!sentAt || Number.isNaN(sentAt.getTime())) {
    return { action: 'skip', reason: 'missing_sent_at' };
  }

  const elapsedDays = (now.getTime() - sentAt.getTime()) / 86_400_000;
  for (let idx = 0; idx < p.cadence_days.length && idx < p.max_reminders; idx++) {
    const stepNumber = idx + 1;
    if (sentSet.has(stepNumber)) continue;
    const dueDays = p.cadence_days[idx];
    if (elapsedDays >= dueDays) {
      return {
        action: 'queue',
        reason: 'due',
        stepNumber,
        scheduledFor: new Date(sentAt.getTime() + dueDays * 86_400_000),
      };
    }
    return { action: 'skip', reason: 'not_due_yet', nextDueDays: dueDays };
  }

  return { action: 'skip', reason: 'cadence_complete' };
}

/**
 * Compact UI badge summary for Proposals list / detail screens.
 */
export function summarizeFollowupStatus(policy, logRows = []) {
  const p = normalizePolicy(policy);
  if (!p.enabled) return { tone: 'muted', label: 'Follow-ups off' };
  const suppressed = logRows.find((r) => r.status === 'suppressed');
  if (suppressed) {
    const why = String(suppressed.suppression_reason || 'stopped').replace(/_/g, ' ');
    return { tone: 'warn', label: `Paused (${why})` };
  }
  const queuedCount = logRows.filter((r) => r.status === 'queued').length;
  const steps = Math.min(p.max_reminders, p.cadence_days.length);
  if (queuedCount >= steps) return { tone: 'muted', label: `Done (${queuedCount}/${steps})` };
  if (queuedCount > 0) return { tone: 'good', label: `Reminder ${queuedCount}/${steps} queued` };
  return { tone: 'muted', label: `Scheduled (0/${steps})` };
}

export async function getQuoteFollowupPolicy(scope, read = one) {
  const row = await read(
    'SELECT * FROM field_quote_followup_policies WHERE workspace_id=? AND project_id=? LIMIT 1',
    [scope.workspaceId, scope.projectId],
  );
  if (!row) return { ...DEFAULT_POLICY };
  let cadence = DEFAULT_POLICY.cadence_days;
  try { cadence = JSON.parse(row.cadence_days_json); } catch { /* fallback */ }
  return normalizePolicy({
    enabled: Boolean(row.enabled),
    cadence_days: cadence,
    max_reminders: row.max_reminders,
    stop_on_reply: Boolean(row.stop_on_reply),
    stop_on_change_request: Boolean(row.stop_on_change_request),
    stop_on_closed: Boolean(row.stop_on_closed),
  });
}

export async function saveQuoteFollowupPolicy(scope, input) {
  if (!scope?.workspaceId || !scope?.projectId) fail(400, 'Workspace and project scope are required');
  if (!await one('SELECT id FROM projects WHERE id=? AND workspace_id=?', [scope.projectId, scope.workspaceId])) fail(404, 'Project not found');
  const p = normalizePolicy(input);
  await q(
    `INSERT INTO field_quote_followup_policies
      (workspace_id, project_id, enabled, cadence_days_json, max_reminders, stop_on_reply, stop_on_change_request, stop_on_closed, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       enabled=VALUES(enabled),
       cadence_days_json=VALUES(cadence_days_json),
       max_reminders=VALUES(max_reminders),
       stop_on_reply=VALUES(stop_on_reply),
       stop_on_change_request=VALUES(stop_on_change_request),
       stop_on_closed=VALUES(stop_on_closed),
       updated_by=VALUES(updated_by)`,
    [
      scope.workspaceId,
      scope.projectId,
      p.enabled ? 1 : 0,
      JSON.stringify(p.cadence_days),
      p.max_reminders,
      p.stop_on_reply ? 1 : 0,
      p.stop_on_change_request ? 1 : 0,
      p.stop_on_closed ? 1 : 0,
      scope.userId || null,
    ],
  );
  return getQuoteFollowupPolicy(scope);
}

/**
 * Records a follow-up decision with strict duplicate suppression via UNIQUE (proposal_id, step_number).
 * Safe to re-run from cron/scheduler without ever creating duplicate queued rows.
 */
export async function recordQuoteFollowupStep(scope, { proposalId, stepNumber, status = 'queued', reason = '', scheduledFor = new Date() }, run = q) {
  const dedupeKey = buildFollowupDedupeKey({
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    proposalId,
    stepNumber,
  });

  const res = await run(
    `INSERT IGNORE INTO field_quote_followup_log
      (workspace_id, project_id, proposal_id, step_number, status, suppression_reason, dedupe_key, scheduled_for)
     SELECT p.workspace_id, p.project_id, p.id, ?, ?, ?, ?, ?
       FROM field_proposals p WHERE p.workspace_id=? AND p.project_id=? AND p.id=?`,
    [
      Number(stepNumber),
      status,
      String(reason || '').slice(0, 64),
      dedupeKey,
      scheduledFor,
      scope.workspaceId,
      scope.projectId,
      Number(proposalId),
    ],
  );

  return {
    inserted: Number(res?.affectedRows || 0) > 0,
    dedupeKey,
  };
}

export async function listQuoteFollowupsForProposal(scope, proposalId, read = q) {
  return read(
    `SELECT id, proposal_id, step_number, status, suppression_reason, scheduled_for, created_at
       FROM field_quote_followup_log
      WHERE workspace_id=? AND project_id=? AND proposal_id=?
      ORDER BY step_number ASC, created_at DESC`,
    [scope.workspaceId, scope.projectId, Number(proposalId)],
  );
}

// The list has already enforced job visibility. Read just those cards in one query.
export async function attachQuoteFollowupStatuses(scope, cards) {
  const policy = await getQuoteFollowupPolicy(scope);
  const rows = policy.enabled && cards.length ? await q(
    'SELECT proposal_id, status, suppression_reason FROM field_quote_followup_log WHERE workspace_id=? AND project_id=? AND proposal_id IN (?)',
    [scope.workspaceId, scope.projectId, cards.map(card => card.id)],
  ) : [];
  const byProposal = new Map();
  for (const row of rows) {
    const id = Number(row.proposal_id);
    if (!byProposal.has(id)) byProposal.set(id, []);
    byProposal.get(id).push(row);
  }
  for (const card of cards) {
    const logs = byProposal.get(Number(card.id)) || [];
    card.followup = summarizeFollowupStatus(policy, logs);
    if (policy.enabled && !logs.length && !['sent', 'viewed'].includes(card.status)) {
      card.followup = { tone: 'muted', label: 'No reminders scheduled' };
    }
  }
  return policy;
}

// Public change submission and staff quote edits lock this same proposal. The candidate
// page can be old by the time a worker reaches it. Start a fresh transaction and lock
// the row before any consistent read, then decide and record while still holding it.
async function decideQuoteReminder(scope, proposalId, now) {
  return txRetry(async db => {
    const args = [scope.workspaceId, scope.projectId, proposalId];
    const quote = await db.get(
      `SELECT id, document_id, sent_at,
          CASE WHEN outcome IN ('won','lost') THEN outcome
               WHEN expires_at < ? AND status IN ('sent','viewed','partially_signed') THEN 'expired'
               ELSE status END AS status
       FROM field_proposals WHERE workspace_id=? AND project_id=? AND id=? FOR UPDATE`, [now, ...args]);
    if (!quote) return { action: 'skip', reason: 'quote_missing' };
    const policy = await getQuoteFollowupPolicy(scope, db.get);
    if (!policy.enabled) return { action: 'skip', reason: 'policy_disabled' };
    const existing = await listQuoteFollowupsForProposal(scope, proposalId, db.all);
    if (existing.some(row => row.status === 'suppressed')) return { action: 'skip', reason: 'already_suppressed' };
    const signals = await db.get(
      `SELECT EXISTS(SELECT 1 FROM crm_conversations c JOIN crm_messages m
           ON m.conversation_id=c.id AND m.workspace_id=c.workspace_id AND m.project_id=c.project_id
           WHERE c.workspace_id=d.workspace_id AND c.project_id=d.project_id AND c.contact_id=d.contact_id
             AND m.direction='inbound' AND m.created_at>=?) AS replied,
         EXISTS(SELECT 1 FROM field_quote_change_requests r
           WHERE r.workspace_id=d.workspace_id AND r.project_id=d.project_id AND r.proposal_id=?
             AND r.status IN ('open','reviewed')) AS change_requested
       FROM crm_documents d WHERE d.workspace_id=? AND d.project_id=? AND d.id=?`,
      [quote.sent_at, proposalId, scope.workspaceId, scope.projectId, quote.document_id]);
    if (!signals) return { action: 'skip', reason: 'document_missing' };
    const decision = evaluateQuoteFollowup({
      policy, quote, now, sentSteps: existing.filter(row => row.status === 'queued').map(row => row.step_number),
      hasCustomerReply: Boolean(signals.replied), hasOpenChangeRequest: Boolean(signals.change_requested),
    });
    if (decision.action === 'skip') return decision;
    const record = await recordQuoteFollowupStep(scope, {
      proposalId, stepNumber: decision.stepNumber ?? 0, status: decision.action === 'queue' ? 'queued' : 'suppressed',
      reason: decision.reason, scheduledFor: decision.scheduledFor ?? now,
    }, db.run);
    return { ...decision, inserted: record.inserted };
  });
}

export async function runQuoteFollowupSweep(scope, { quotes = [], now = new Date() } = {}) {
  const results = { queued: 0, suppressed: 0, skipped: 0, items: [] };
  for (const quote of quotes) {
    const decision = await decideQuoteReminder(scope, quote.id, now);
    if (!decision.inserted) results.skipped += 1;
    else if (decision.action === 'queue') results.queued += 1;
    else results.suppressed += 1;
    if (decision.action !== 'skip') results.items.push({ proposalId: quote.id, ...decision });
  }
  return results;
}
