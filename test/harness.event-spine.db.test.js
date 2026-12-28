// G-09 event spine — DB half: the full proof path on one stream. With HARNESS_SPINE and
// HARNESS_WORKLOG on, a job created through the field store (the same createJobTx the G-08
// voice receptionist uses for its Needs Bid jobs), moved to Scheduled, estimated, invoiced
// and paid produces ONE ordered event stream whose assembled context folds to the job's
// current state, and every event is anchored into the tamper-evident work-log chain.
// A second workspace sees nothing of the stream. With the flag off (checked by the pure
// suite's contract via appendEventQuiet in a sibling process state) nothing appends —
// here the flag-off surface contract is asserted on appendEventQuiet directly by
// toggling config, which is the same object the surfaces read.
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

process.env.HARNESS_SPINE = '1';
process.env.HARNESS_WORKLOG = '1';
const available = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const estimating = await import('../src/field/estimating.js');
const spine = await import('../src/harness/event-spine.js');
const { config } = await import('../src/config.js');

before(async () => { assert.ok(available, 'test database must be available'); assert.equal(spine.spineEnabled(), true); });
beforeEach(resetTables);
after(async () => { await closePool(); });

async function tenant() {
  const email = randomUUID() + '@example.com';
  const { workspaceId, userId } = await createWorkspaceWithOwner({ workspaceName: 'Spine Test', email, plan: 'pro', password: randomUUID() });
  const p = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [workspaceId, 'Test', randomUUID() + '.example']);
  return { workspaceId, userId, projectId: p.insertId, scope: { workspaceId, userId, projectId: p.insertId } };
}

test('proof path: intake-shaped job -> move -> estimate -> invoice -> paid is ONE context', async () => {
  const t = await tenant();
  // The receptionist's own entry point shape: an explicit Needs Bid job via createJobTx.
  const job = await field.createJobTx(t.scope, { customer_name: 'Spine Caller', status: 'Needs Bid', source: 'app', creation_source: 'voice' });
  assert.ok(job.id);
  await field.moveJob(t.scope, { job_id: job.id, status: 'Scheduled', expected_status: job.status });
  const est = await estimating.createEstimate(t.scope, { job_id: job.id, name: 'Roof repair' });
  const ar = await field.addAr(t.scope, { job_id: job.id, invoice_no: 'INV-G09-1', amount: '2500', invoice_date: '2026-12-27' });
  await field.markArPaid(t.scope, { id: ar.id, amount: '2500' });

  const ctx = await spine.assembleContext(t.workspaceId, { projectId: t.projectId, jobId: job.id });
  assert.equal(ctx.stream_key, `job:${job.id}`);
  const types = ctx.events.map((e) => e.event_type);
  // The extra job.moved before invoice.paid is real: markArPaid's followArOnBoard moves
  // the job to its Paid status, and that move lands on the same stream — the spine shows
  // the board following the money, in order, instead of hiding it.
  assert.deepEqual(types, ['job.created', 'job.moved', 'dispatch.scheduled', 'estimate.created', 'invoice.created', 'job.moved', 'invoice.paid']);
  // Folded state = the job's current truth, from the events alone.
  assert.equal(ctx.state.status, 'Paid');
  assert.equal(ctx.state.estimate_id, est.id);
  assert.equal(ctx.state.invoice_id, ar.id);
  assert.equal(ctx.state.invoice_amount_cents, 250000);
  assert.equal(ctx.state.invoice_paid_cents, 250000);
  // Chain anchor: every event rode the work-log hash chain (HARNESS_WORKLOG on here).
  assert.ok(ctx.chain_anchor, 'chain anchor present');
  assert.equal(ctx.chain_anchor.anchored_events, ctx.event_count);
  for (const e of ctx.events) {
    assert.ok(e.worklog_sequence_no > 0 && /^[0-9a-f]{64}$/.test(e.worklog_entry_hash), `${e.event_type} anchored`);
    const wl = await one('SELECT tool, summary FROM harness_work_log WHERE workspace_id=? AND sequence_no=?', [t.workspaceId, e.worklog_sequence_no]);
    assert.equal(wl.tool, 'harness/event-spine');
    assert.match(wl.summary, new RegExp(e.event_type.replace('.', '\\.')));
  }
  // Causation: a follow-up event can point at the event that caused it.
  const note = await spine.appendEvent({ workspaceId: t.workspaceId, projectId: t.projectId, jobId: job.id, eventType: 'agent.note', payload: { note: 'paid — schedule the crew', state: { next_step: 'schedule crew' } }, actor: { kind: 'agent' }, causationId: ctx.events[ctx.events.length - 1].id });
  const ctx2 = await spine.assembleContext(t.workspaceId, { projectId: t.projectId, jobId: job.id });
  assert.equal(ctx2.state.next_step, 'schedule crew');
  assert.equal(ctx2.events[ctx2.events.length - 1].causation_id, ctx.events[ctx.events.length - 1].id);
  assert.ok(note.id > 0);
});

test('isolation + redaction: another workspace sees an empty stream; secrets never land', async () => {
  const a = await tenant(); const b = await tenant();
  await spine.appendEvent({ workspaceId: a.workspaceId, projectId: a.projectId, jobId: 5, eventType: 'intake.received', payload: { caller: 'Ann', api_key: 'sk-should-never-land', note: 'roof leak' }, actor: { kind: 'surface', source: 'receptionist' } });
  const mine = await spine.assembleContext(a.workspaceId, { projectId: a.projectId, jobId: 5 });
  assert.equal(mine.event_count, 1);
  assert.equal(mine.events[0].payload.api_key, '[redacted]');
  assert.equal(mine.events[0].payload.note, 'roof leak');
  const theirs = await spine.assembleContext(b.workspaceId, { projectId: b.projectId, jobId: 5 });
  assert.equal(theirs.event_count, 0);
  const listed = await spine.listEvents(b.workspaceId, { projectId: b.projectId });
  assert.equal(listed.length, 0);
});

test('flag off: appendEventQuiet is a silent no-op and the surfaces keep working', async () => {
  const t = await tenant();
  config.harness.spine = false;
  try {
    const out = await spine.appendEventQuiet({ workspaceId: t.workspaceId, projectId: t.projectId, jobId: 9, eventType: 'job.created', payload: {} });
    assert.equal(out, null);
    const job = await field.createJobTx(t.scope, { customer_name: 'Flag Off', status: 'Needs Bid', source: 'app' });
    assert.ok(job.id, 'job creation unaffected while the spine is off');
    const rows = await q('SELECT COUNT(*) AS n FROM harness_spine_events WHERE workspace_id=?', [t.workspaceId]);
    assert.equal(Number(rows[0].n), 0);
  } finally { config.harness.spine = true; }
});

test('validation: bad event types and stream keys refuse before any row lands', async () => {
  const t = await tenant();
  await assert.rejects(() => spine.appendEvent({ workspaceId: t.workspaceId, projectId: t.projectId, jobId: 3, eventType: 'Job Created', payload: {} }), (e) => e.code === 'spine_event_type_invalid');
  await assert.rejects(() => spine.appendEvent({ workspaceId: t.workspaceId, projectId: t.projectId, streamKey: 'bad key', eventType: 'job.created', payload: {} }), (e) => e.code === 'spine_stream_key_invalid');
  const rows = await q('SELECT COUNT(*) AS n FROM harness_spine_events WHERE workspace_id=?', [t.workspaceId]);
  assert.equal(Number(rows[0].n), 0);
});
