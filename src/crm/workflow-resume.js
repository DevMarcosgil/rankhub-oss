// Wakes workflow runs that are waiting for an event (Wait until reply / until event, migration 247).
// A waiting run records `wait_event` with its deadline in next_run_at. When that event happens for the run's contact
// (or job), resumeWaiters() marks the run `wait_result='event'` and pulls its parked job forward; advance() then takes
// the "it happened" path. With no event the job wakes at the deadline and advance() takes the timeout path.
// Kept apart from workflows.js so events.js can call it (workflows.js imports events.js).
import { q } from '../db.js';
import { enqueue } from '../jobs.js';
import { tx } from './store.js';

const RUN_JOB = 'crm_workflow_run'; // same name as RUN_JOB in workflows.js

// Inside the transaction that records the event. who: a contact id, or { contactId, jobId }.
export async function resumeWaiters(db, scope, type, who) {
  const ids = who && typeof who === 'object' ? who : { contactId: who };
  const contactId = ids.contactId ?? null; const jobId = ids.jobId ?? null;
  if (contactId == null && jobId == null) return 0;
  const found = await db.all(`SELECT id FROM crm_workflow_runs WHERE workspace_id=? AND project_id=? AND status='waiting' AND wait_event=? AND wait_result IS NULL
    AND (${contactId != null ? 'contact_id=?' : '0'}${jobId != null ? ' OR job_id=?' : ''}) LIMIT 200`, [scope.workspaceId, scope.projectId, type, ...(contactId != null ? [contactId] : []), ...(jobId != null ? [jobId] : [])]);
  if (!found.length) return 0;
  const list = found.map((r) => Number(r.id));
  await db.run(`UPDATE crm_workflow_runs SET wait_result='event', next_run_at=CURRENT_TIMESTAMP(3), updated_at=CURRENT_TIMESTAMP(3)
    WHERE workspace_id=? AND id IN (${list.map(() => '?').join(',')}) AND status='waiting' AND wait_event=? AND wait_result IS NULL`, [scope.workspaceId, ...list, type]);
  const after = async () => {
    for (const runId of list) {
      // The run's job is parked until the deadline: pull it forward, and queue one if none is waiting.
      await q('UPDATE jobs SET run_after=NOW() WHERE workspace_id=? AND type=? AND state="queued" AND JSON_UNQUOTE(JSON_EXTRACT(payload, "$.key"))=?', [scope.workspaceId, RUN_JOB, `run:${runId}`]);
      await enqueue(RUN_JOB, { key: `run:${runId}`, runId }, { workspaceId: scope.workspaceId, dedupe: true });
    }
  };
  if (typeof db.after === 'function') db.after(after); else await after();
  return list.length;
}

// Batch R1 GHL-543/544: a button or quick-reply tap re-enters as a customer_replied event carrying button_id. Runs
// waiting on the 'social_postback' event wake with the tap stored on their context, including which step the tapped
// button goes to (the waiting step's button_targets, written when the run parked). A tap nobody waits on changes nothing.
export const SOCIAL_POSTBACK_EVENT = 'social_postback';
export const WA_BUTTON_EVENT = 'whatsapp_button'; // Batch R2 D-A2-124: same routing as a social tap, for WhatsApp reply buttons
export async function resumeButtonWaiters(db, scope, who, payload = {}, event = SOCIAL_POSTBACK_EVENT) {
  const contactId = who && typeof who === 'object' ? (who.contactId ?? null) : who;
  const buttonId = String(payload?.button_id || '');
  if (contactId == null || !buttonId) return 0;
  const found = await db.all(`SELECT id, context FROM crm_workflow_runs WHERE workspace_id=? AND project_id=? AND status='waiting' AND wait_event=? AND wait_result IS NULL AND contact_id=? LIMIT 200`,
    [scope.workspaceId, scope.projectId, event, contactId]);
  if (!found.length) return 0;
  const woken = [];
  for (const r of found) {
    let ctx = {}; try { ctx = JSON.parse(r.context || '{}') || {}; } catch { ctx = {}; }
    const target = String(ctx.button_targets?.[buttonId] || '');
    ctx = { ...ctx, button_id: buttonId, button_title: String(payload?.button_title || '').slice(0, 120), ...(target ? { button_step: target } : {}) };
    await db.run("UPDATE crm_workflow_runs SET wait_result='event', next_run_at=CURRENT_TIMESTAMP(3), updated_at=CURRENT_TIMESTAMP(3), context=? WHERE id=? AND workspace_id=? AND status='waiting' AND wait_result IS NULL", [JSON.stringify(ctx), r.id, scope.workspaceId]);
    woken.push(Number(r.id));
  }
  if (!woken.length) return 0;
  const after = async () => {
    for (const runId of woken) {
      await q('UPDATE jobs SET run_after=NOW() WHERE workspace_id=? AND type=? AND state="queued" AND JSON_UNQUOTE(JSON_EXTRACT(payload, "$.key"))=?', [scope.workspaceId, RUN_JOB, `run:${runId}`]);
      await enqueue(RUN_JOB, { key: `run:${runId}`, runId }, { workspaceId: scope.workspaceId, dedupe: true });
    }
  };
  if (typeof db.after === 'function') db.after(after); else await after();
  return woken.length;
}

// For events the system records outside a CRM transaction (the email open pixel and click redirect): find the
// message's contact and wake its waiters. Never throws into a public request.
export async function signalMessageEvent(type, messageId) {
  try {
    return await tx(async (db) => {
      const m = await db.get('SELECT m.workspace_id, m.project_id, v.contact_id FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id WHERE m.id=?', [messageId]);
      if (!m || m.contact_id == null) return 0;
      return resumeWaiters(db, { workspaceId: m.workspace_id, projectId: m.project_id }, type, m.contact_id);
    });
  } catch (e) { console.error('workflow wait signal failed:', e.message); return 0; }
}
