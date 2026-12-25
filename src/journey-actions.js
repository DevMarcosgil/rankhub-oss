// src/journey-actions.js: the one-tap journey actions the CRM board and the Today home share (spec §4-5).
import { tx, fail, str, idOf, activity, moveOpportunityIn, dealVisibilitySql, createContact, createOpportunity, createTask } from './crm/store.js';
import { stepInfo } from './journey.js';
import { journeyPipelineIn, syncContactJobs } from './journey-sync.js';
import { businessDay, retryTx } from './field/store.js';
import { requireJobAccess } from './field/job-access.js';

// Moves a deal to the stage for `step` in its own pipeline (the checked move: expected_stage_id). Lost needs a reason:
// a crm_lost_reasons row (lost_reason_id) or a typed one kept in crm_activity (plan ruling 13).
// retryTx: the CRM board and the Field board move one record from both sides, which can deadlock (ruling 16); the
// whole transaction re-runs (the expected_stage_id check included), so the user sees the normal conflict, not a 500.
export async function stepDeal(scope, input) {
  const step = String(input.step || '');
  return retryTx(async db => {
    const vis = await dealVisibilitySql(scope, 'o'); // ruling 19: assigned-only logins act only on deals they can see
    const deal = await db.get(`SELECT o.*, s.pipeline_id, p.book FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id JOIN crm_pipelines p ON p.id=s.pipeline_id WHERE o.id=? AND o.workspace_id=? AND o.project_id=?${vis.sql}`, [idOf(input.opportunity_id, 'Deal'), scope.workspaceId, scope.projectId, ...vis.args]);
    if (!deal) fail(404, 'Deal not found');
    if (!stepInfo(step, deal.book)) fail(400, `${step || '(blank)'} is not a step of this journey`);
    const target = await db.get('SELECT * FROM crm_stages WHERE workspace_id=? AND pipeline_id=? AND journey_step=? ORDER BY position, id LIMIT 1', [scope.workspaceId, deal.pipeline_id, step]);
    if (!target) fail(400, 'This pipeline has no stage for that step');
    let reasonId = null; let reasonText = '';
    if (step === 'lost') {
      if (input.lost_reason_id) {
        const r = await db.get('SELECT id, name FROM crm_lost_reasons WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.lost_reason_id, 'Lost reason'), scope.workspaceId, scope.projectId]);
        if (!r) fail(404, 'Lost reason not found');
        reasonId = r.id; reasonText = r.name;
      } else reasonText = str(input.lost_reason, { max: 200, label: 'Reason' });
      if (!reasonText) fail(400, 'Say why it was lost');
    }
    // Ruling 32: the move itself sets the status from the stage kind (src/journey-sync.js stageStatusIn), the same as a
    // board move; Lost stores this reason (a typed one has no row, so lost_reason_id is NULL).
    await moveOpportunityIn(db, scope, { opportunity_id: deal.id, stage_id: target.id, expected_stage_id: input.expected_stage_id }, { lostReasonId: step === 'lost' ? reasonId : undefined });
    if (step === 'lost') {
      await activity(db, scope, 'opportunity.lost', deal.id, `${deal.title}: lost (${reasonText})`);
    } else if (deal.status === 'lost' && target.kind === 'open') {
      // Stepped back out of Lost: open again, so it shows on Today and the open-pipeline counts.
      await activity(db, scope, 'opportunity.reopened', deal.id, `${deal.title}: reopened at ${target.name}`);
    }
    return { id: deal.id, stage_id: target.id, step };
  });
}

// Spec §5: five fields → one crm_contacts row + one crm_opportunities row at new_lead. Nothing else.
export async function addLead(scope, input) {
  const name = str(input.name, { max: 160, min: 1, label: 'Name' });
  const service = str(input.service, { max: 160, label: 'What they need' });
  const address = str(input.address, { max: 160, label: 'Address' });
  return tx(async db => {
    const typed = str(input.source, { max: 40, label: 'How they found us' });
    const hit = typed ? await db.get('SELECT name FROM crm_lead_sources WHERE project_id=? AND LOWER(name)=LOWER(?)', [scope.projectId, typed]) : null;
    const c = await createContact(db, scope, { name, phone: input.phone, source: hit ? hit.name : (typed || 'manual') });
    if (address) await db.run('UPDATE crm_contacts SET address_line1=? WHERE id=?', [address, c.id]);
    const pipe = await journeyPipelineIn(db, scope);
    const stage = await db.get("SELECT id FROM crm_stages WHERE pipeline_id=? AND journey_step='new_lead' LIMIT 1", [pipe.id]);
    const d = await createOpportunity(db, scope, { contact_id: c.id, stage_id: stage.id, title: service || 'New lead', amount_cents: 0 });
    return { contact_id: c.id, opportunity_id: d.id };
  });
}
// "Follow up" on a quiet bid: a crm_activity line and a task due today (Eastern business day).
export async function followUp(scope, input) {
  return tx(async db => {
    const vis = await dealVisibilitySql(scope, 'o'); // ruling 19
    const d = await db.get(`SELECT o.id, o.title, o.contact_id FROM crm_opportunities o WHERE o.id=? AND o.workspace_id=? AND o.project_id=?${vis.sql}`, [idOf(input.opportunity_id, 'Deal'), scope.workspaceId, scope.projectId, ...vis.args]);
    if (!d) fail(404, 'Deal not found');
    await activity(db, scope, 'opportunity.followup', d.id, `Followed up on "${d.title}"`);
    const t = await createTask(db, scope, { contact_id: d.contact_id, title: `Follow up: ${d.title}`.slice(0, 160), due_date: businessDay().date });
    return { task_id: t.id };
  });
}
// "Send review link": records the request (status copied, channel link) and returns the link to copy. Nothing is queued,
// drafted or sent (plan ruling 12). The contact's Paid job becomes review_asked.
export async function reviewLinkCopied(scope, input) {
  const jobId = idOf(input.job_id, 'Job');
  await requireJobAccess(scope, jobId);
  return tx(async db => {
    const job = await db.get('SELECT id, contact_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [jobId, scope.workspaceId, scope.projectId]);
    if (!job || !job.contact_id) fail(404, 'Job not found');
    const cfg = await db.get('SELECT review_url FROM crm_review_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
    if (!cfg?.review_url) fail(400, 'Add your review link in Reviews › Settings first');
    const open = await db.get("SELECT id FROM crm_review_requests WHERE project_id=? AND contact_id=? AND kind='review' AND status<>'cancelled' LIMIT 1", [scope.projectId, job.contact_id]);
    let id = open?.id;
    if (!id) id = (await db.run("INSERT INTO crm_review_requests (workspace_id, project_id, contact_id, channel, status, due_at, source, created_by, kind) VALUES (?,?,?,'link','copied',CURRENT_TIMESTAMP,'journey',?,'review')", [scope.workspaceId, scope.projectId, job.contact_id, scope.userId ?? null])).insertId;
    await activity(db, scope, 'review_request.copied', id, 'Review link copied to send by hand');
    await syncContactJobs(db, scope, job.contact_id);
    return { review_url: cfg.review_url, request_id: id };
  });
}
