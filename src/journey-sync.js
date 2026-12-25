// src/journey-sync.js: the two sync hooks between CRM deals and Field jobs (spec §3). Every function runs inside the
// caller's transaction (`db` from crm/store.js tx). Loops: a sync write runs under withFlags({ journeySync: true }) and
// every hook returns at once when that flag is set, so a sync write never triggers the other sync.
import { currentContext, withFlags } from './context.js';
import { stepsOf, bookForDomain, PIPELINE_NAME, fieldStatusFor, isSoldStep, stepOfJob, stepLabel, stepperOf, stepInfo } from './journey.js';

export const inSync = () => !!currentContext().journeySync;
export const asSync = (fn) => withFlags({ journeySync: true }, fn);

// The project's default journey pipeline. Created with its steps when missing; the projects row lock serializes two
// first writers in different transactions (no unique key can express "one is_default=1 per project").
export async function journeyPipelineIn(db, scope, { contractorLabels, residentialSales = false } = {}) {
  const find = () => db.get('SELECT id, book FROM crm_pipelines WHERE workspace_id=? AND project_id=? AND is_default=1 ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId]);
  const hit = await find();
  if (hit) return hit;
  const project = await db.get('SELECT id, domain FROM projects WHERE id=? AND workspace_id=? FOR UPDATE', [scope.projectId, scope.workspaceId]);
  const again = await find();
  if (again) return again;
  // An explicit trade selection takes priority over a domain such as "oak-homes".
  // Preserve the shared Field journey keys and all existing pipelines.
  const book = residentialSales ? 'realty' : contractorLabels ? 'roofing' : bookForDomain(project?.domain);
  const r = await db.run('INSERT INTO crm_pipelines (workspace_id, project_id, name, is_default, book) VALUES (?,?,?,1,?)', [scope.workspaceId, scope.projectId, PIPELINE_NAME, book]);
  for (const [i, st] of stepsOf(book).entries()) {
    await db.run('INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind, journey_step) VALUES (?,?,?,?,?,?)', [scope.workspaceId, r.insertId, contractorLabels?.[st.key] || st.label, i, st.stageKind, st.key]);
  }
  return { id: r.insertId, book };
}

const field = () => import('./field/store.js');
const boards = () => import('./field/boards.js');
const crmStore = () => import('./crm/store.js');

// The label to move a job to for a step: a built-in status carrying the step first, else a custom one; before the
// project's workflows are seeded, the built-in label itself. null when this workflow has no status for the step.
export async function statusLabelFor(db, scope, workflowId, step) {
  const rows = await (await boards()).statusesOf(db, scope, workflowId || null);
  if (!rows.length) return fieldStatusFor(step);
  const hit = rows.find(r => r.journey_step === step && r.builtin) || rows.find(r => r.journey_step === step);
  return hit ? hit.label : null;
}
// The job's current step: its status row's journey_step (custom statuses), else the built-in mapping; Paid becomes
// review_asked / review_received from the two CRM tables (never stored on the job).
export async function jobStepIn(db, scope, job) {
  if (!job || !job.status) return null;
  const rows = await (await boards()).statusesOf(db, scope, job.workflow_id || null);
  const row = rows.find(r => r.label === job.status);
  const statusStep = row ? row.journey_step || null : undefined;
  if (stepOfJob(job, { statusStep }) !== 'paid' || !job.contact_id) return stepOfJob(job, { statusStep });
  const reviewReceived = !!(await db.get('SELECT 1 AS x FROM crm_reviews WHERE project_id=? AND contact_id=? LIMIT 1', [scope.projectId, job.contact_id]));
  const reviewAsked = !!(await db.get("SELECT 1 AS x FROM crm_review_requests WHERE project_id=? AND contact_id=? AND kind='review' AND status<>'cancelled' LIMIT 1", [scope.projectId, job.contact_id]));
  return stepOfJob(job, { statusStep, reviewAsked, reviewReceived });
}

// The status kind of a stage: a journey step decides it (src/journey.js stageKind: won-side steps, review_asked /
// review_received / paid included, are won; lost is lost), else the stage's own kind. Migration 140 maps the old
// Marketing Pipeline by name, and live those stages are all kind 'open' ("Sale" is step won, "Left a Review" is
// review_received), so the step outranks the kind (PR #142 review 3).
export async function stageKindIn(db, to) {
  const step = to?.journey_step || null;
  if (step) {
    const pipe = to.pipeline_id ? await db.get('SELECT book FROM crm_pipelines WHERE id=?', [to.pipeline_id]) : null;
    const info = stepInfo(step, pipe?.book || 'roofing') || stepInfo(step, 'roofing') || stepInfo(step, 'realty');
    if (info) return info.stageKind;
  }
  return ['won', 'lost'].includes(to?.kind) ? to.kind : 'open';
}

// Plan ruling 32 (Marcos, 2026-10-06): a deal's status follows the kind of the stage it lands in, on every move path
// (board, Today step, bulk, workflow, GHL API, and the job-to-deal sync). A won-kind stage sets status won and clears
// lost_reason_id; a lost-kind stage sets status lost (lostReasonId: undefined keeps the stored reason, a value or null
// replaces it); an open-kind stage reopens a won or lost deal (status open, lost_reason_id NULL). An abandoned deal
// moved between open stages stays abandoned. A status change raises opportunity_status_changed, as setDealStatus does,
// except when a workflow action made the move (source 'workflow'): a status_changed workflow that moves deals would
// otherwise re-trigger itself or a sibling without end (review 3). Runs inside the caller's transaction; returns the
// deal's status after the move.
export async function stageStatusIn(db, scope, dealId, to, { lostReasonId, source } = {}) {
  const deal = await db.get('SELECT id, contact_id, status, lost_reason_id FROM crm_opportunities WHERE id=?', [dealId]);
  if (!deal || !to) return null;
  const was = { status: deal.status || 'open', reason: deal.lost_reason_id == null ? null : Number(deal.lost_reason_id) };
  let status = was.status; let reason = was.reason;
  const kind = await stageKindIn(db, to);
  if (kind === 'won') { status = 'won'; reason = null; }
  else if (kind === 'lost') { status = 'lost'; if (lostReasonId !== undefined) reason = lostReasonId == null ? null : Number(lostReasonId); }
  else if (was.status === 'won' || was.status === 'lost') { status = 'open'; reason = null; }
  if (status === was.status && reason === was.reason) return status;
  await db.run(`UPDATE crm_opportunities SET closed_at=CASE WHEN ?='open' THEN NULL WHEN status=? THEN closed_at ELSE CURRENT_TIMESTAMP(3) END, closed_at_source=CASE WHEN ?='open' THEN NULL WHEN status=? THEN closed_at_source ELSE 'event' END, status=?, lost_reason_id=? WHERE id=?`, [status, status, status, status, status, reason, deal.id]); // repair-09: closing date
  if (status !== was.status && source !== 'workflow') {
    const { emitEvent } = await import('./crm/events.js');
    await emitEvent(db, scope, 'opportunity_status_changed', deal.contact_id, { opportunity_id: deal.id, status, via: 'stage' });
  }
  return status;
}

// A deal landed in stage `to`. Existing rule first: a won-kind stage makes the job (Sold), in every pipeline. Then, when
// the stage is a journey step with a Field status and the deal has a job, the job moves through moveJobIn (Job Log
// source 'journey'). A sold job is never rewound to a pre-sale step (plan ruling 3). Moving a job needs jobs.edit for a
// logged-in user (ruling 4); workflow runs have no userId and act as the system.
export async function afterDealMove(db, scope, deal, to) {
  if (inSync()) return null;
  return asSync(async () => {
    const f = await field();
    let job = await db.get('SELECT * FROM field_jobs WHERE project_id=? AND opportunity_id=? FOR UPDATE', [scope.projectId, deal.id]);
    if (!job && (await stageKindIn(db, to)) === 'won') {
      await f.jobForWonDeal(db, scope, deal);
      job = await db.get('SELECT * FROM field_jobs WHERE project_id=? AND opportunity_id=? FOR UPDATE', [scope.projectId, deal.id]);
    }
    const step = to.journey_step || null;
    if (!job || !step || !fieldStatusFor(step) || job.deleted_at || job.archived_at) return job;
    const now = await jobStepIn(db, scope, job);
    if (now && isSoldStep(now) && !isSoldStep(step)) {
      await (await crmStore()).activity(db, scope, 'journey.job_kept', deal.id, `"${deal.title}" moved to ${to.name}; job ${job.job_code} left at ${job.status} (a sold job is never moved back from the CRM)`);
      return job;
    }
    const label = await statusLabelFor(db, scope, job.workflow_id, step);
    if (!label || label === job.status) return job;
    if (scope.userId) {
      const team = await import('./field/team.js');
      if (!(await team.can(scope, 'jobs.edit', db))) (await crmStore()).fail(403, `Moving this deal moves job ${job.job_code}, and your role cannot edit jobs (jobs.edit).`);
    }
    return f.moveJobIn(db, scope, { job_id: job.id, status: label, expected_status: job.status || '', source: 'journey' },
      { said: `Status: ${job.status || '(blank)'} → ${label} (from the CRM: "${deal.title}" moved to ${to.name || stepLabel(step)})` });
  });
}

// A job was written. With a deal: move the deal to the stage for the job's step in the deal's own pipeline (a pipeline
// without that step, e.g. an imported legacy one, means no move). Without a deal but with a live contact: create the deal
// in the default journey pipeline at that step and link it. Imports, the sheet and Tally all arrive here via createJob.
export async function afterJobChange(db, scope, jobId) {
  if (inSync()) return { action: 'skipped' };
  return asSync(async () => {
    const c = await crmStore();
    const job = await db.get('SELECT * FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [jobId, scope.workspaceId, scope.projectId]);
    const step = await jobStepIn(db, scope, job);
    if (!step) return { action: 'no_step' };
    if (job.opportunity_id) {
      const deal = await db.get('SELECT o.*, s.pipeline_id FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id WHERE o.id=? AND o.project_id=? FOR UPDATE', [job.opportunity_id, scope.projectId]);
      if (!deal || deal.archived_at) return { action: 'archived_deal' };
      const target = await db.get('SELECT * FROM crm_stages WHERE workspace_id=? AND pipeline_id=? AND journey_step=? ORDER BY position, id LIMIT 1', [scope.workspaceId, deal.pipeline_id, step]);
      if (!target) return { action: 'no_stage', opportunity_id: deal.id };
      if (Number(target.id) === Number(deal.stage_id)) return { action: 'same', opportunity_id: deal.id };
      await db.run('UPDATE crm_opportunities SET stage_id=?, stage_changed_at=CURRENT_TIMESTAMP(3), updated_at=CURRENT_TIMESTAMP(3), last_activity_at=CURRENT_TIMESTAMP(3) WHERE id=?', [target.id, deal.id]);
      await (await import('./crm/stage-moves.js')).recordStageMove(db, scope, { dealId: deal.id, from: deal.stage_id, to: target.id, source: 'job' }); // GHL-375, a no-op with the flag off
      await stageStatusIn(db, scope, deal.id, target); // ruling 32: Sold makes the deal won, Canceled lost
      await c.activity(db, scope, 'opportunity.moved', deal.id, `${deal.title}: → ${target.name} (job ${job.job_code} is ${job.status})`);
      const { emitEvent } = await import('./crm/events.js');
      await emitEvent(db, scope, 'pipeline_stage_changed', deal.contact_id, { opportunity_id: deal.id, stage_id: target.id, pipeline_id: target.pipeline_id, from_stage_id: deal.stage_id, job_id: Number(job.id) });
      return { action: 'moved', opportunity_id: deal.id };
    }
    const contact = job.contact_id ? await db.get('SELECT id, name FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [job.contact_id, scope.workspaceId, scope.projectId]) : null;
    if (!contact) return { action: 'no_contact' };
    const pipe = await journeyPipelineIn(db, scope);
    const stage = await db.get('SELECT * FROM crm_stages WHERE workspace_id=? AND pipeline_id=? AND journey_step=? ORDER BY position, id LIMIT 1', [scope.workspaceId, pipe.id, step]);
    if (!stage) return { action: 'no_stage' };
    const amount = job.price_cents == null ? 0 : Math.min(Number(job.price_cents), 100000000000);
    const { id } = await c.createOpportunity(db, scope, { contact_id: contact.id, stage_id: stage.id, title: `${job.job_code} ${contact.name}`.trim().slice(0, 160), amount_cents: amount });
    await db.run('UPDATE field_jobs SET opportunity_id=? WHERE id=? AND opportunity_id IS NULL', [id, job.id]);
    await stageStatusIn(db, scope, id, stage); // ruling 32: a job created Sold makes a won deal
    return { action: 'created', opportunity_id: id };
  });
}
// A review request or a linked review changes the derived step of the contact's Paid jobs: re-sync each of them.
export async function syncContactJobs(db, scope, contactId) {
  if (!contactId) return 0;
  const jobs = await db.all('SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=? AND contact_id=? AND archived_at IS NULL', [scope.workspaceId, scope.projectId, contactId]);
  for (const j of jobs) await afterJobChange(db, scope, j.id);
  return jobs.length;
}

class DryRun extends Error {}
// Spec §3: back-fills the jobs that existed before 140. Each job in its own transaction; without apply the
// transaction is rolled back after computing the outcome, so a dry run reports exactly what apply would do.
// Both modes run with automations off (src/context.js withFlags skipAutomations): back-filled deals of past jobs raise
// no opportunity_created / pipeline_stage_changed events, so no published workflow starts and no dispatcher is queued.
// no_contact lists job ids, not job codes: a job code carries the customer's last name.
export function backfillProject(scope, opts = {}) {
  return withFlags({ skipAutomations: true }, () => backfillRun(scope, opts));
}
async function backfillRun(scope, { apply = false } = {}) {
  const { q } = await import('./db.js');
  const { tx } = await crmStore();
  const { notTrashed } = await import('./field/schema-probe.js');
  const jobs = await q(`SELECT j.id FROM field_jobs j WHERE j.workspace_id=? AND j.project_id=? AND j.archived_at IS NULL${await notTrashed('j')} ORDER BY j.id`, [scope.workspaceId, scope.projectId]);
  const out = { jobs: jobs.length, created: 0, moved: 0, same: 0, no_step: 0, no_stage: 0, archived_deal: 0, no_contact: [], applied: !!apply };
  const sys = { workspaceId: scope.workspaceId, projectId: scope.projectId }; // no userId: the system
  for (const j of jobs) {
    let r;
    try { r = await tx(async db => { const res = await afterJobChange(db, sys, j.id); if (!apply) throw new DryRun(JSON.stringify(res)); return res; }); }
    catch (e) { if (!(e instanceof DryRun)) throw e; r = JSON.parse(e.message); }
    if (r.action === 'no_contact') out.no_contact.push(Number(j.id));
    else if (r.action in out && typeof out[r.action] === 'number') out[r.action] += 1;
  }
  return out;
}
// Ruling 22: one project per run (no --all), a dry run unless --apply; --dry-run is accepted and is the default.
export function backfillArgs(argv) {
  const usage = 'usage: node scripts/journey-backfill.mjs --project <id> [--dry-run | --apply]';
  if (argv.includes('--all')) throw new Error(`--all is not supported (one project per run). ${usage}`);
  const apply = argv.includes('--apply');
  if (apply && argv.includes('--dry-run')) throw new Error(`--apply and --dry-run both given. ${usage}`);
  const pi = argv.indexOf('--project');
  const raw = pi >= 0 ? argv[pi + 1] : undefined;
  const projectId = /^\d+$/.test(String(raw ?? '')) ? Number(raw) : 0;
  if (!(projectId > 0)) throw new Error(`--project <id> is required. ${usage}`);
  return { projectId, apply };
}

// Task 11: non-transactional readers for the stepper partial (job page, contact page).
const reader = async () => { const { q, one } = await import('./db.js'); return { all: q, get: one, run: q }; };
export async function stepperForJob(scope, job) {
  const db = await reader();
  const step = await jobStepIn(db, scope, job);
  if (!step) return null;
  const pipe = await db.get('SELECT book FROM crm_pipelines WHERE workspace_id=? AND project_id=? AND is_default=1 LIMIT 1', [scope.workspaceId, scope.projectId]);
  // Ruling 18: a job's statuses map onto the roofing journey; a realty project's job keeps those steps.
  return stepperOf(step, pipe?.book && stepInfo(step, pipe.book) ? pipe.book : 'roofing');
}
// The contact's latest unarchived deal on a journey stage, behind the assigned-only filter (ruling 19).
export async function stepperForContact(scope, contactId) {
  const db = await reader();
  const vis = await (await crmStore()).dealVisibilitySql(scope, 'o');
  const d = await db.get(`SELECT s.journey_step, p.book FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id JOIN crm_pipelines p ON p.id=s.pipeline_id WHERE o.workspace_id=? AND o.project_id=? AND o.contact_id=? AND o.archived_at IS NULL AND s.journey_step IS NOT NULL${vis.sql} ORDER BY o.id DESC LIMIT 1`, [scope.workspaceId, scope.projectId, contactId, ...vis.args]);
  return d ? stepperOf(d.journey_step, d.book) : null;
}
