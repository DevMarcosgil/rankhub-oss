import { readTransition, saveTransition, requireSettlement } from './business-transition.js';
// The owner chooses a phase. A team size, a payment or an AI action never advances a business.
import { fail, str, txRetry } from '../crm/store.js';

export const stages = [
  ['solo', 'Solo', 'Build a repeatable path from a first lead to a paid job.', [
    ['foundation', 'Define your offer', 'Name a customer, service area, price floor and reason to choose you.', '/ros/settings/company'],
    ['licenses', 'Check permission to work', 'Confirm registration, insurance, licenses, permits and renewals with each authority.', '/ros/grow/licenses'],
    ['brand', 'Launch a way to find you', 'Test your site, local listing and contact form with a real inquiry.', '/ros/grow/launch'],
    ['lead', 'Win a first customer', 'Record the request, estimate and signed scope before starting.', '/ros/leads/new'],
    ['paid', 'Close a paid job', 'Collect completion photos and payment. Ask for an honest review.', '/ros/money/invoices'],
  ]],
  ['hire', 'First hire', 'Prove you can cover the new role, then hand off one outcome.', [
    ['capacity', 'Price the hire', 'Compare monthly payroll and overhead with contribution per extra job.', '#hire'],
    ['role', 'Write a role and a first week', 'Define duties, training, safety checks, pay and the first supervised job.', '#procedures'],
    ['payroll', 'Prepare to employ', 'Verify worker classification, payroll, tax registration and workers’ compensation with an adviser.'],
    ['access', 'Limit access', 'Add the right team role. Test what the hire can see, edit and approve.', '/field/team'],
    ['training', 'Review the first shift', 'Check time, quality, customer handoff and any gaps in training.', '/ros/timecards'],
  ]],
  ['team', 'Team', 'Keep the crew moving without routing every decision through you.', [
    ['dispatch', 'Delegate the schedule', 'Name a dispatcher and a backup. Review capacity and weather changes.', '/ros/schedule'],
    ['process', 'Test a written procedure', 'Have another person complete a job from the instructions. Revise any unclear steps.', '#procedures'],
    ['margin', 'Review job margins', 'Compare labor, materials and change orders to estimates every week.', '/ros/jobs'],
    ['collections', 'Own collections', 'Set a weekly review of overdue invoices and disputed balances.', '/ros/money/invoices'],
    ['repeat', 'Build repeat work', 'Schedule maintenance or follow-up for past customers with consent.', '/ros/service-plans'],
  ]],
  ['scale', 'Scale', 'Run multiple crews or locations with consistent standards.', [
    ['leaders', 'Set decision limits', 'Document each manager’s authority, escalation point and backup.', '/field/team'],
    ['branch', 'Test a second crew or location', 'Set a local budget, service area, launch owner and first quality review.', '#procedures'],
    ['monthly', 'Run a monthly close', 'Reconcile accounts and review a profit statement and cash outlook.', '/ros/money/books'],
    ['concentration', 'Check customer dependence', 'Review what would happen if your largest customer left.', '#records'],
    ['absence', 'Take an owner-free week', 'Record what stalled, name a backup and retest the handoff.', '#procedures'],
  ]],
  ['ready', 'Sale prep', 'Organize the facts an adviser or a buyer will want to verify.', [
    ['financials', 'Reconcile the financial file', 'Prepare tax returns, monthly statements, debt schedules and documented adjustments.', '/ros/money/tax-pack'],
    ['proof', 'Review job files', 'Sample signed work, completion photos, paid invoices and warranty obligations.', '#records'],
    ['legal', 'Review transfer restrictions', 'Check leases, trademarks, insurance, permits, disputes and customer consents with counsel.'],
    ['systems', 'List critical systems', 'List the custodian and transfer process for domains, accounts, equipment and data. Never record passwords.', '#procedures'],
    ['room', 'Prepare a private diligence room', 'Set access rules with an adviser. Review the summary before sharing anything.', '#summary'],
  ]],
  ['deal', 'Sale', 'Track the transaction separately from day-to-day operations.', [
    ['buyers', 'Qualify interested buyers', 'Record adviser review, confidentiality agreements and proof of funds.'],
    ['terms', 'Compare terms and cash at close', 'Review price, debt, fees, holdbacks and any contingent payments.', '#deal'],
    ['diligence', 'Resolve diligence requests', 'Log outstanding requests, responsible people and sign-off deadlines.'],
    ['agreement', 'Confirm deal terms', 'Review purchase agreement, consents, liabilities and transition period with advisers.'],
    ['closing', 'Verify closing', 'Confirm executed documents and settled funds with counsel. Record where the confirmation is held.'],
  ]],
  ['sold', 'Sold', 'Finish the transition and document any obligations that remain.', [
    ['transfer', 'Confirm handover', 'Verify authorized account, asset and domain transfers separately with the buyer.'],
    ['revoke', 'Review remaining access', 'Remove unnecessary access and confirm secure record retention.', '/field/team'],
    ['transition', 'Deliver transition support', 'Track training, warranty obligations and final handover sign-off.', '#procedures'],
    ['settlement', 'Track remaining proceeds', 'Check escrow releases, earn-outs, taxes and final settlement with advisers.', '#deal'],
  ]],
].map(([key, title, purpose, rows]) => ({
  key, title, purpose, items: rows.map(([key, title, hint, href]) => ({ key, title, hint, href })),
}));

const milestones = new Map(stages.flatMap(s => s.items.map(m => [m.key, m])));
const readJson = raw => typeof raw === 'string' ? JSON.parse(raw) : raw;
const pair = s => [s.workspaceId, s.projectId];

function number(value, min = 0) {
  if (!['string','number'].includes(typeof value) || !/^\d{1,10}$/.test(String(value)) || Number(value) < min) fail(400, 'Enter a valid whole number.');
  return Number(value);
}
function cents(value) {
  if (typeof value !== 'string' || !/^\d{1,11}(?:\.\d\d?)?$/.test(value)) fail(400, 'Use dollars with up to two decimal places.');
  const [whole, fraction = ''] = value.split('.');
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
}
function members(db, s) {
  return db.all(`SELECT u.id, COALESCE(NULLIF(u.name,''),CONCAT('Member ', u.id)) AS name
    FROM users u LEFT JOIN workspace_members m ON m.user_id=u.id AND m.workspace_id=?
    WHERE (u.workspace_id=? OR m.user_id IS NOT NULL) AND u.deactivated_at IS NULL ORDER BY name,u.id`,
  [s.workspaceId, s.workspaceId]);
}
function stateOf(row) {
  return {
    current: row?.stage || 'solo', revision: row?.revision || 0, items: readJson(row?.milestones) || {},
    hire: readJson(row?.hiring) || null, deal: readJson(row?.deal) || null,
  };
}

// Counts describe linked source records only. Do not combine currencies or infer profit from receipts.
async function records(db, s) {
  const args = pair(s);
  const customers = await db.get(`SELECT COUNT(*) AS n FROM crm_contacts
    WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND deleted_at IS NULL AND merged_into_id IS NULL`, args);
  const jobs = await db.get(`SELECT COUNT(*) AS jobs, COUNT(photos.job_id) AS photographed,
    COUNT(signedDocs.job_id) AS signedJobs, COUNT(paid.field_job_id) AS paidJobs,
    COUNT(CASE WHEN photos.job_id IS NOT NULL AND signedDocs.job_id IS NOT NULL AND paid.field_job_id IS NOT NULL THEN 1 END) AS completeFiles
    FROM field_jobs j
    LEFT JOIN (SELECT DISTINCT job_id FROM field_photos WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL) photos ON photos.job_id=j.id
    LEFT JOIN (SELECT DISTINCT job_id FROM field_proposals WHERE workspace_id=? AND project_id=? AND signed_at IS NOT NULL AND status='signed') signedDocs ON signedDocs.job_id=j.id
    LEFT JOIN (SELECT DISTINCT field_job_id FROM crm_documents WHERE workspace_id=? AND project_id=? AND kind='invoice' AND status='paid' AND paid_cents>0) paid ON paid.field_job_id=j.id
    WHERE j.workspace_id=? AND j.project_id=? AND j.deleted_at IS NULL AND j.merged_into_id IS NULL`, [...args,...args,...args,...args]);
  const totals = await db.all(`WITH receipts_by_customer AS (
      SELECT workspace_id, project_id, currency, contact_id, SUM(paid_cents) AS receipts,
        SUM(GREATEST(0,CAST(total_cents AS SIGNED)-paid_cents-credited_cents)) AS outstanding
      FROM crm_documents WHERE workspace_id=? AND project_id=? AND kind='invoice'
        AND status NOT IN ('draft','void','canceled','cancelled') GROUP BY workspace_id,project_id,currency,contact_id
    ) SELECT currency, SUM(receipts) AS receipts, SUM(outstanding) AS outstanding,
      ROUND(MAX(receipts)*100 / NULLIF(SUM(receipts),0),1) AS largestShare
      FROM receipts_by_customer WHERE workspace_id=? AND project_id=? GROUP BY currency ORDER BY currency`, [...args,...args]);
  const safe = raw => Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
  return { ...jobs, customers: customers.n, invoices: totals.map(r => ({
    currency: r.currency, paidCents: safe(r.receipts), openCents: safe(r.outstanding),
    largestShare: r.largestShare === null ? null : Number(r.largestShare),
  })) };
}

export function readJourney(scope) {
  return txRetry(async db => {
    const args = pair(scope);
    const project = await db.get('SELECT name FROM projects WHERE workspace_id=? AND id=?', args);
    if (!project) fail(404, 'Business not found.');
    const plan = stateOf(await db.get('SELECT * FROM business_journeys WHERE workspace_id=? AND project_id=?', args));
    const today = new Date().toISOString().slice(0, 10);
    const progress = stages.map(stage => {
      const items = stage.items.map(m => {
        const item = { ...m, status: 'open', ...plan.items[m.key] };
        return { ...item, overdue: !!item.due && item.due < today && item.status !== 'done' };
      });
      return { ...stage, items, done: items.filter(i => i.status === 'done').length, total: items.length };
    });
    const history = await db.all(`SELECT revision,action_key,detail,created_at AS at FROM business_journey_events
      WHERE workspace_id=? AND project_id=? ORDER BY revision DESC LIMIT 25`, args);
    const versions = await db.all(`SELECT procedure_id AS id, version, title, responsible, steps, created_at AS at
      FROM business_procedure_versions WHERE workspace_id=? AND project_id=? ORDER BY procedure_id DESC,version DESC`, args);
    const procedures = new Map();
    for (const version of versions) {
      if (!procedures.has(version.id)) procedures.set(version.id, { ...version, previous: [] });
      else procedures.get(version.id).previous.push(version);
    }
    const active = progress.find(st => st.key === plan.current);
    const pending = progress.flatMap(st => st.items.filter(m => m.status !== 'done').map(m => ({ ...m, stage: st.key })));
    const urgent = pending.filter(m => m.overdue || m.status === 'blocked')
      .sort((a,b) => (a.due || '9999').localeCompare(b.due || '9999'));
    return { project: project.name, revision: plan.revision, current: plan.current, stages: progress, history,
      transition: await readTransition(db,scope,procedures,today),
      hire: plan.hire, deal: plan.deal, procedures: [...procedures.values()], urgent,
      next: urgent[0] || active.items.find(i => i.status !== 'done') || null,
      team: await members(db, scope), evidence: await records(db, scope) };
  });
}

export function summary(view) {
  return {
    asOf: new Date().toISOString(), current: view.current,
    basis: 'Owner-reported progress and lifetime linked job and invoice counts. Unaudited. No valuation.',
    stages: view.stages.map(({ key, title, done, total, items }) => ({
      key, title, done, total, milestones: items.map(({ title, status }) => ({ title, status })),
    })),
    procedures: view.procedures.length, records: view.evidence,
  };
}

async function saveMilestone(db, scope, plan, input) {
  const m = milestones.get(input.key);
  if (!m || !['open','doing','blocked','done'].includes(input.status)) fail(400, 'Choose a milestone and status.');
  if (m.key === 'closing' && plan.current === 'sold' && input.status !== 'done') fail(409, 'Return to Sale before reopening closing.');
  const note = str(input.note, { label: 'Evidence or blocker', min: ['done','blocked'].includes(input.status) ? 1 : 0, max: 1000 });
  const due = input.due || '';
  if (due && (typeof due !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(due) ||
      !Number.isFinite(Date.parse(due)) || new Date(due).toISOString().slice(0,10) !== due)) fail(400, 'Choose a real date.');
  const assignee = input.assignee ? number(input.assignee, 1) : null;
  if (assignee && !(await members(db, scope)).some(member => member.id === assignee)) fail(400, 'Choose an active workspace member.');
  plan.items[m.key] = { status: input.status, note, due, assignee };
  return m.title + ' · ' + input.status;
}

async function saveProcedure(db, scope, input, revision) {
  const id = input.id ? number(input.id, 1) : revision;
  const args = [...pair(scope), id];
  const prior = await db.get('SELECT MAX(version) AS v FROM business_procedure_versions WHERE workspace_id=? AND project_id=? AND procedure_id=?', args);
  if (input.id && !prior.v) fail(404, 'Procedure not found.');
  const title = str(input.title, { label: 'Title', min: 1, max: 100 });
  const responsible = str(input.responsible, { label: 'Responsible role', min: 1, max: 100 });
  const steps = str(input.steps, { label: 'Steps', min: 1, max: 6000 });
  await db.run(`INSERT INTO business_procedure_versions
    (workspace_id,project_id,procedure_id,version,title,responsible,steps,actor_id) VALUES (?,?,?,?,?,?,?,?)`,
  [...args, Number(prior.v || 0) + 1, title, responsible, steps, scope.userId]);
  return 'Procedure saved · ' + title;
}

async function apply(db, scope, plan, input) {
  switch (input.action) {
    case 'transition': return saveTransition(db, scope, input, plan.revision + 1);
    case 'milestone': return saveMilestone(db, scope, plan, input);
    case 'procedure': return saveProcedure(db, scope, input, plan.revision + 1);
    case 'stage': {
      const target = stages.find(st => st.key === input.stage);
      if (!target) fail(400, 'Choose a stage.');
      if (target.key === 'sold') {
        if (plan.current !== 'deal' || plan.items.closing?.status !== 'done') fail(409, 'Select Sale and record closing evidence first.');
        await requireSettlement(db,scope);
        if (input.confirm !== 'SOLD') fail(400, 'Type SOLD to confirm the sale.');
      }
      plan.current = target.key;
      return 'Current stage changed to ' + target.title;
    }
    case 'hire': {
      const payroll = cents(input.payroll), overhead = cents(input.overhead), contribution = cents(input.contribution);
      if (!payroll || !contribution) fail(400, 'Payroll and contribution must be positive.');
      plan.hire = { payroll, overhead, contribution, jobsNeeded: Math.ceil((payroll + overhead) / contribution) };
      return 'Hiring scenario saved';
    }
    case 'deal': {
      const offer = cents(input.offer), fees = cents(input.fees), debt = cents(input.debt), holdback = cents(input.holdback);
      if (!offer || holdback > offer) fail(400, 'Enter a positive offer and a holdback no larger than the offer.');
      plan.deal = { offer, fees, debt, holdback, closingCents: offer - fees - debt - holdback };
      return 'Sale scenario saved';
    }
    default: fail(400, 'Unknown change.');
  }
}

export function saveJourney(scope, input) {
  const args = pair(scope);
  const expected = number(input.revision);
  return txRetry(async db => {
    // Lock the parent even for first save. Losing editors get a conflict, never an overwrite.
    if (!await db.get('SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE', args)) fail(404, 'Business not found.');
    const plan = stateOf(await db.get('SELECT * FROM business_journeys WHERE workspace_id=? AND project_id=? FOR UPDATE', args));
    if (plan.revision !== expected) fail(409, 'Another edit was saved. Reload the plan and try again.');
    const detail = await apply(db, scope, plan, input);
    await db.run(`INSERT INTO business_journeys (workspace_id,project_id,revision,stage,milestones,hiring,deal)
      VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE revision=VALUES(revision),stage=VALUES(stage),
      milestones=VALUES(milestones),hiring=VALUES(hiring),deal=VALUES(deal)`,
    [...args, expected + 1, plan.current, JSON.stringify(plan.items), JSON.stringify(plan.hire), JSON.stringify(plan.deal)]);
    await db.run(`INSERT INTO business_journey_events (workspace_id,project_id,revision,actor_id,action_key,detail)
      VALUES (?,?,?,?,?,?)`, [...args, expected + 1, scope.userId, input.action, detail]);
    return { revision: expected + 1 };
  });
}
