// G-09 — One agent pack, one context: the event spine.
//
// Until now every surface of a job's life kept its own record: the receptionist logged a
// call, the board moved a job, the estimator drafted an estimate, Books posted an invoice —
// and an agent (or a Flow) that wanted the whole story had to stitch five silos together
// and guess. ServiceTitan Max's pitch (Oct 2026) is 30+ agents sharing ONE context; this
// module is RankHub's version of that one context, built incrementally over what exists:
//
//   * Append/read event layer — harness_spine_events (migration 952). One stream per
//     subject, canonically `job:<id>`; every lifecycle step appends one event with its
//     facts (payload, secrets redacted with the work log's own redactor) and an optional
//     `state` patch.
//   * Chain anchor — when the AI Work Log (HARNESS_WORKLOG) is on, each append also writes
//     a chained harness_work_log entry (tool `harness/event-spine`) and stores its
//     sequence_no + entry_hash on the spine row, so spine events ride the same
//     tamper-evident chain harness/chain-anchor verifies. When the work log is off the
//     anchor columns stay NULL and the spine still works — surfaces opt in one at a time.
//   * Context assembly — assembleContext folds a stream's events in order into ONE
//     context object (current state, actors, per-type counts, the events themselves)
//     that any agent, tool or Flows node can read instead of re-deriving the story.
//
// Wiring (the proof path, all best-effort — a spine failure never breaks the surface's
// own write): field/store createJob -> job.created (the G-08 voice receptionist creates
// its Needs Bid jobs through createJobTx, so voice intake lands on the spine with no
// receptionist change), moveJobIn -> job.moved (+ dispatch.scheduled on a move into a
// Scheduled status), estimating createEstimate -> estimate.created, insertAr ->
// invoice.created, markArPaid -> invoice.paid / invoice.unpaid. Flows nodes
// rankhub.spine_append / rankhub.spine_context read and write the same spine.
//
// Money is integer cents everywhere on the spine, like the rest of the repo.

import { randomUUID } from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { redact, worklogEnabled, writeEntry } from './worklog.js';

export const spineEnabled = () => !!config.harness?.spine;

// The lifecycle vocabulary of the proof path. Custom event types are allowed too — any
// dotted lower-case name — so a surface can opt in without a code change here; these are
// the ones the built-in wiring emits and the context folder understands.
export const SPINE_EVENT_TYPES = [
  'intake.received', 'job.created', 'job.moved', 'job.note',
  'dispatch.assigned', 'dispatch.scheduled',
  'estimate.created', 'estimate.sent', 'estimate.approved',
  'invoice.created', 'invoice.paid', 'invoice.unpaid',
  'flow.appended', 'agent.note',
];

const EVENT_TYPE_RX = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/;
export function validateEventType(eventType) {
  const t = String(eventType || '').trim();
  if (!EVENT_TYPE_RX.test(t) || t.length > 80) {
    throw Object.assign(new Error(`event_type must be a dotted lower-case name like job.created (got '${t}')`), { code: 'spine_event_type_invalid' });
  }
  return t;
}

export const streamKeyForJob = (jobId) => `job:${Number(jobId)}`;

export function validateStreamKey(streamKey) {
  const k = String(streamKey || '').trim();
  if (!k || k.length > 120 || /[\s]/.test(k)) {
    throw Object.assign(new Error('stream_key is required (no spaces, max 120 chars); canonical form is job:<id>'), { code: 'spine_stream_key_invalid' });
  }
  return k;
}

const parseJson = (v) => { if (v == null) return null; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };

// Fold ordered events into the stream's current state: each event's payload.state patch
// shallow-merges in append order; lifecycle sugar is derived (status from job moves,
// estimate/invoice ids and the latest money facts) so a reader never re-derives it.
export function foldEvents(events) {
  const state = {};
  const actors = [];
  const byType = {};
  for (const e of events) {
    byType[e.event_type] = (byType[e.event_type] || 0) + 1;
    const kind = e.actor?.kind || e.actor?.source || null;
    if (kind && !actors.includes(kind)) actors.push(kind);
    const patch = e.payload?.state;
    if (patch && typeof patch === 'object' && !Array.isArray(patch)) Object.assign(state, patch);
    if (e.event_type === 'job.created') { state.job_id = e.payload?.job_id ?? state.job_id; if (e.payload?.status) state.status = e.payload.status; }
    if (e.event_type === 'job.moved') { if (e.payload?.to) state.status = e.payload.to; }
    if (e.event_type === 'estimate.created') { state.estimate_id = e.payload?.estimate_id ?? state.estimate_id; state.estimate_status = e.payload?.status || state.estimate_status; }
    if (e.event_type === 'invoice.created') { state.invoice_id = e.payload?.ar_id ?? state.invoice_id; state.invoice_amount_cents = e.payload?.amount_cents ?? state.invoice_amount_cents; }
    if (e.event_type === 'invoice.paid') { state.invoice_paid_cents = e.payload?.paid_cents ?? state.invoice_paid_cents; }
    if (e.event_type === 'invoice.unpaid') { state.invoice_paid_cents = 0; }
  }
  return { state, actors, by_type: byType };
}

// Querier shape: { run(sql, params) -> {insertId}, get(sql, params) -> row, all(sql, params) -> rows }.
// The default rides src/db.js; a field-store transaction handle and the Flows pool adapter
// both satisfy it, which is what lets surfaces append inside their own write paths.
const defaultQuerier = {
  run: async (sql, params) => q(sql, params),
  get: async (sql, params) => one(sql, params),
  all: async (sql, params) => q(sql, params),
};
export const spineQuerierFromPool = (pool) => ({
  run: async (sql, params) => { const [r] = await pool.query(sql, params); return r; },
  get: async (sql, params) => { const [rows] = await pool.query(sql, params); return rows[0] || null; },
  all: async (sql, params) => { const [rows] = await pool.query(sql, params); return rows; },
});

// Append one event. The work-log anchor is written FIRST (when the Work Log is on) and
// its sequence/hash ride the spine INSERT itself — so a surface appending inside its own
// transaction gets an anchored row atomically, with no post-commit back-fill (a back-fill
// update on another connection can never see the uncommitted row; that was the first
// build's bug, caught by the DB proof test). The two records are joined by a correlation
// id minted here when the caller did not supply one. If the caller's transaction later
// rolls back, the work-log entry remains and its not_checked list discloses that it may
// point at a rolled-back spine row — unverified is a recorded state, never hidden.
// Anchor failures never fail the append: the row lands with a NULL anchor instead.
export async function appendEvent(input, querier = defaultQuerier) {
  const workspaceId = Number(input.workspaceId);
  const projectId = input.projectId == null ? null : Number(input.projectId);
  const streamKey = validateStreamKey(input.streamKey || (input.jobId != null ? streamKeyForJob(input.jobId) : ''));
  const eventType = validateEventType(input.eventType);
  const payload = redact(input.payload ?? {});
  const actor = redact(input.actor || {});
  const correlationId = input.correlationId ? String(input.correlationId).slice(0, 80) : `spine-${randomUUID()}`;
  let anchor = null;
  if (worklogEnabled()) {
    try {
      anchor = await writeEntry({
        workspaceId, projectId, tool: 'harness/event-spine', state: 'write',
        summary: `${eventType} on ${streamKey}`.slice(0, 500),
        actor, request: { event_type: eventType, stream_key: streamKey, correlation_id: correlationId },
        resultState: { stream_key: streamKey, event_type: eventType, correlation_id: correlationId },
        verified: { verified: ['work-log anchor written before the spine insert'], not_checked: ['caller transaction commit (the spine row may roll back with its surface write; this anchor then points at no row — find the row by correlation_id)'] },
      });
    } catch { anchor = null; /* the spine stands without the chain; the row's NULL anchor says so */ }
  }
  const r = await querier.run(
    `INSERT INTO harness_spine_events (workspace_id, project_id, stream_key, event_type, actor_json, payload_json, correlation_id, causation_id, worklog_sequence_no, worklog_entry_hash)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [workspaceId, projectId, streamKey, eventType,
     actor == null ? null : JSON.stringify(actor), payload == null ? null : JSON.stringify(payload),
     correlationId,
     input.causationId != null ? Number(input.causationId) : null,
     anchor?.sequence_no ?? null, anchor?.entry_hash ?? null]);
  const id = Number(r.insertId);
  return { id, stream_key: streamKey, event_type: eventType, correlation_id: correlationId, worklog_sequence_no: anchor?.sequence_no ?? null, worklog_entry_hash: anchor?.entry_hash ?? null };
}

// Best-effort append for surface wiring: never throws, returns null on any failure
// (flag off, table not yet migrated, validation) — the surface's own write is the record
// that must not break; the spine is the shared context layered over it.
export async function appendEventQuiet(input, querier) {
  if (!spineEnabled()) return null;
  try { return await appendEvent(input, querier); } catch { return null; }
}

const rowOut = (r) => ({
  id: Number(r.id), workspace_id: Number(r.workspace_id), project_id: r.project_id == null ? null : Number(r.project_id),
  stream_key: r.stream_key, event_type: r.event_type,
  actor: parseJson(r.actor_json), payload: parseJson(r.payload_json),
  correlation_id: r.correlation_id || null, causation_id: r.causation_id == null ? null : Number(r.causation_id),
  worklog_sequence_no: r.worklog_sequence_no == null ? null : Number(r.worklog_sequence_no),
  worklog_entry_hash: r.worklog_entry_hash || null,
  created_at: r.created_at,
});

export async function listEvents(workspaceId, { projectId = null, streamKey = null, eventType = null, limit = 100 } = {}, querier = defaultQuerier) {
  const args = [Number(workspaceId)]; let where = 'workspace_id = ?';
  if (projectId != null) { where += ' AND project_id = ?'; args.push(Number(projectId)); }
  if (streamKey) { where += ' AND stream_key = ?'; args.push(validateStreamKey(streamKey)); }
  if (eventType) { where += ' AND event_type = ?'; args.push(validateEventType(eventType)); }
  const rows = await querier.all(
    `SELECT * FROM harness_spine_events WHERE ${where} ORDER BY id ASC LIMIT ?`,
    [...args, Math.min(500, Math.max(1, Number(limit) || 100))]);
  return rows.map(rowOut);
}

// THE context assembly API: one call returns the whole story of a stream — folded current
// state, who acted, per-type counts, the anchored chain head, and the events themselves —
// so every agent in the pack works from the same context instead of its own silo.
export async function assembleContext(workspaceId, { projectId = null, streamKey = null, jobId = null, limit = 200 } = {}, querier = defaultQuerier) {
  const key = streamKey ? validateStreamKey(streamKey) : streamKeyForJob(jobId);
  const events = await listEvents(workspaceId, { projectId, streamKey: key, limit }, querier);
  const { state, actors, by_type } = foldEvents(events);
  const anchored = events.filter((e) => e.worklog_sequence_no != null);
  return {
    stream_key: key,
    job_id: jobId != null ? Number(jobId) : (key.startsWith('job:') ? Number(key.slice(4)) || null : null),
    event_count: events.length,
    first_at: events[0]?.created_at ?? null,
    last_at: events[events.length - 1]?.created_at ?? null,
    state, actors, by_type,
    chain_anchor: anchored.length ? { anchored_events: anchored.length, last_sequence_no: anchored[anchored.length - 1].worklog_sequence_no, last_entry_hash: anchored[anchored.length - 1].worklog_entry_hash } : null,
    events,
  };
}
