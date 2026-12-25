// Job actions for workflows (Roofr lane J, 2026-10-30): change the job's value, its owner and its assignees. Kept out of
// src/crm/workflows.js; runJobStep runs inside the step's own transaction (the same db handle), so a step's effects, its
// log row and the run's progress commit together. Nothing here talks to a customer.
import { writeLog } from '../field/store.js';
import { writeMirror } from '../field/job-people.js';

export const JOB_STEP_TYPES = new Set(['set_job_value', 'set_job_owner', 'add_job_assignee', 'remove_job_assignee']);
export const JOB_VALUE_RULES = { won_total: 'All signed proposals plus signed change orders', latest_lost: 'The most recent declined proposal' };
export const JOB_STEP_FIELDS = {
  set_job_value: [['rule', 'Set the job value to', 'select:won_total|latest_lost']],
  set_job_owner: [['user_id', 'New job owner', 'user']],
  add_job_assignee: [['user_id', 'Assignee to add', 'user'], ['replace', 'Replace the current crew first', 'select:|yes']],
  remove_job_assignee: [['user_id', 'Assignee to remove', 'user']],
};
export const JOB_STEP_REQUIRED = { set_job_value: ['rule'], set_job_owner: ['user_id'], add_job_assignee: ['user_id'], remove_job_assignee: ['user_id'] };
export const JOB_STEP_LABELS = { set_job_value: 'Change job value', set_job_owner: 'Change job owner', add_job_assignee: 'Add job assignee', remove_job_assignee: 'Remove job assignee' };

const parse = (v, fallback) => { if (v == null || typeof v === 'object') return v ?? fallback; try { return JSON.parse(v); } catch { return fallback; } };

// Pure. The price of a signed proposal is the option the customer chose; with no matching option, its document total.
export function proposalValueCents(p) {
  const options = parse(p.options, []);
  const chosen = Array.isArray(options) ? options.find((o) => o.key === p.chosen_option) : null;
  const v = chosen?.total_cents ?? p.total_cents;
  return Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : 0;
}
// Pure. rule won_total: every signed proposal plus every signed change order; latest_lost: the newest declined proposal.
// Returns { cents, count } or null when there is nothing to base the value on (the job's value is then left alone).
export function jobValueFor(rule, { signed = [], declined = [], changeOrders = [] } = {}) {
  if (rule === 'latest_lost') {
    if (!declined.length) return null;
    const last = [...declined].sort((a, b) => (new Date(b.declined_at || 0) - new Date(a.declined_at || 0)) || (Number(b.id) - Number(a.id)))[0];
    return { cents: proposalValueCents(last), count: 1 };
  }
  if (rule === 'won_total') {
    if (!signed.length) return null;
    const base = signed.reduce((n, p) => n + proposalValueCents(p), 0);
    const extra = changeOrders.reduce((n, c) => n + (Number(c.delta_cents) || 0), 0);
    return { cents: Math.max(0, base + extra), count: signed.length + changeOrders.length };
  }
  return null;
}

async function applyValue(db, scope, run, job, cfg, { dry, next }) {
  const rule = String(cfg.rule || '');
  if (!JOB_VALUE_RULES[rule]) return { outcome: 'skipped', detail: 'Choose how to set the job value', next };
  const proposals = await db.all("SELECT p.id, p.options, p.chosen_option, p.status, p.declined_at, d.total_cents FROM field_proposals p LEFT JOIN crm_documents d ON d.id=p.document_id WHERE p.job_id=? AND p.workspace_id=? AND p.status IN ('signed','declined')", [job.id, scope.workspaceId]);
  const changeOrders = await db.all("SELECT c.delta_cents FROM field_change_orders c JOIN field_proposals p ON p.id=c.proposal_id WHERE p.job_id=? AND c.workspace_id=? AND c.status='signed'", [job.id, scope.workspaceId]);
  const v = jobValueFor(rule, { signed: proposals.filter((p) => p.status === 'signed'), declined: proposals.filter((p) => p.status === 'declined'), changeOrders });
  if (!v) return { outcome: 'skipped', detail: `Job ${job.job_code}: no ${rule === 'latest_lost' ? 'declined' : 'signed'} proposal to take the value from, left alone`, next };
  const money = `$${(v.cents / 100).toFixed(2)}`;
  if (Number(job.price_cents) === v.cents) return { outcome: 'ok', detail: `Job ${job.job_code} value already ${money}`, next };
  if (dry) return { outcome: 'ok', detail: `Would set the value of job ${job.job_code} to ${money}`, next };
  await db.run("UPDATE field_jobs SET price_cents=?, revision=revision+1, updated_by='app' WHERE id=? AND workspace_id=?", [v.cents, job.id, scope.workspaceId]);
  await writeLog(db, scope, job.id, 'update_job', `Value: ${job.price_cents == null ? '(none)' : `$${(Number(job.price_cents) / 100).toFixed(2)}`} → ${money} (workflow ${run.workflow_id})`, { source: 'app' });
  return { outcome: 'ok', detail: `Job ${job.job_code} value set to ${money}`, next };
}

async function applyPeople(db, scope, run, job, type, cfg, { dry, next }) {
  const role = type === 'set_job_owner' ? 'sales_rep' : 'crew';
  const uid = Number(cfg.user_id);
  const u = Number.isSafeInteger(uid) && uid > 0 ? await db.get(`SELECT u.id, u.name, u.email FROM users u LEFT JOIN workspace_members m ON m.user_id=u.id AND m.workspace_id=?
    WHERE u.id=? AND u.deactivated_at IS NULL AND (u.workspace_id=? OR m.user_id IS NOT NULL)`, [scope.workspaceId, uid, scope.workspaceId]) : null;
  if (!u) return { outcome: 'skipped', detail: 'That user is not an active member of this workspace', next };
  const name = String(u.name || u.email || '').slice(0, 120);
  const have = await db.all('SELECT id, user_id, name FROM field_job_people WHERE job_id=? AND role=? AND workspace_id=? ORDER BY position, id', [job.id, role, scope.workspaceId]);
  const mine = have.find((h) => Number(h.user_id) === Number(u.id));
  const label = JOB_STEP_LABELS[type];
  if (type === 'remove_job_assignee') {
    if (!mine) return { outcome: 'ok', detail: `${name} is not on job ${job.job_code}`, next };
    if (dry) return { outcome: 'ok', detail: `Would remove ${name} from job ${job.job_code}`, next };
    await db.run('DELETE FROM field_job_people WHERE id=? AND workspace_id=?', [mine.id, scope.workspaceId]);
    await writeMirror(db, scope, job, { said: `Crew removed: ${name} (workflow ${run.workflow_id})` });
    return { outcome: 'ok', detail: `${name} removed from job ${job.job_code}`, next };
  }
  const replace = type === 'set_job_owner' || String(cfg.replace || '') === 'yes';
  if (replace && have.length === 1 && mine) return { outcome: 'ok', detail: `${label}: ${name} already the only one`, next };
  if (!replace && mine) return { outcome: 'ok', detail: `${name} already on job ${job.job_code}`, next };
  if (dry) return { outcome: 'ok', detail: `Would ${replace ? 'set' : 'add'} ${name} on job ${job.job_code}`, next };
  if (replace) await db.run('DELETE FROM field_job_people WHERE job_id=? AND role=? AND workspace_id=?', [job.id, role, scope.workspaceId]);
  const pos = replace ? 0 : have.length;
  await db.run('INSERT INTO field_job_people (workspace_id, project_id, job_id, role, user_id, member_id, name, position, created_by) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, job.id, role, u.id, null, name, pos, null]);
  await writeMirror(db, scope, job, { said: `${role === 'sales_rep' ? 'Owner' : 'Crew'} ${replace ? 'set to' : 'added'}: ${name} (workflow ${run.workflow_id})` });
  return { outcome: 'ok', detail: `${name} ${replace ? 'is now the' : 'added as'} ${role === 'sales_rep' ? 'owner' : 'assignee'} of job ${job.job_code}`, next };
}

// job: the run's field_jobs row (already looked up by the caller); null means the enrollment has no job.
export async function runJobStep(db, scope, run, step, cfg, job, opts) {
  if (!job) return { outcome: 'skipped', detail: 'No job for this enrollment', next: opts.next };
  if (job.archived_at || job.merged_into_id) return { outcome: 'skipped', detail: `Job ${job.job_code} is archived or merged; left alone`, next: opts.next };
  if (step.type === 'set_job_value') return applyValue(db, scope, run, job, cfg, opts);
  return applyPeople(db, scope, run, job, step.type, cfg, opts);
}
