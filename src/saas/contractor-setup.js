// Owner setup writes through to the same jobs, CRM, checklists and inbound
// receptionist used after onboarding. Persist only the project-specific choices.
import { createHash } from 'node:crypto';
import { q, one } from '../db.js';
import { planFor, withinCap } from '../plans.js';
import { txRetry, fail, str, createTask, createContact, createOpportunity, activity } from '../crm/store.js';
import { journeyPipelineIn } from '../journey-sync.js';
import { STARTER_TEMPLATES, createJob, addChecklistToJob, seedStarterTemplates } from '../field/store.js';
import { getSettings, saveSettings, DAYS, VOICES, planState, planAnswers } from '../field/receptionist.js';
import { CONTRACTOR_TRADES } from '../launch/phase1-pilot.js';
import { getCredentials } from '../crm/phone/provider.js';
import { status as phoneStatus, listRegistrations } from '../crm/phone/store.js';

// These are coordinator review groups, never authorization to perform a task.
const facilityGroups = ['General', 'Building', 'Mechanical', 'Civil', 'Electrical', 'Equipment', 'Technical'];

export const kits = {
  realty: {
    slug: 'realty', label: 'Residential real estate',
    services: [{ label:'Buyer consultation' }, { label:'Seller consultation' }, { label:'Listing preparation' }],
    greeting: 'Are you planning to buy or sell? When would you like a licensed professional to call you back?',
    checklists: [{
      name:'Buyer consultation',
      items:[
        ['Confirm the client’s goals, timeline and preferred contact method',null],
        ['Review representation, required disclosures and broker policies before tours',null],
        ['Agree on objective property criteria and an accessible showing plan',null],
        ['Confirm the next appointment and record outstanding questions',null],
      ],
    },{
      name:'Listing preparation',
      items:[
        ['Confirm authority to list and review the brokerage agreement and disclosures',null],
        ['Verify comparable sales, market conditions and the proposed pricing range',null],
        ['Confirm permission to use media and review advertising and MLS requirements',null],
        ['Agree on showing access, offer review deadlines and a reporting schedule',null],
      ],
    }],
    followups:[[1,'Confirm contact preferences and the consultation'],[3,'Review representation questions and agree on the next step']],
  },
  roofing: {
    ...CONTRACTOR_TRADES.roofing,
    labels: { visit_scheduled: 'Inspection', won: 'Sold', done: 'Completed' },
    greeting: 'What can we help you with today? If you see a leak, please tell us where it is and when it started.',
    checklists: STARTER_TEMPLATES,
    followups: [[1, 'Confirm the inspection and access'], [3, 'Check whether the customer has questions about the estimate']],
  },
  property_maintenance: {
    ...CONTRACTOR_TRADES.property_maintenance,
    labels: { new_lead: 'Request', visit_scheduled: 'Walkthrough', won: 'Approved', done: 'Completed' },
    greeting: 'Please tell us which building and room need attention, what happened and who can provide access.',
    checklists: [{
      name: 'Facility walkthrough',
      items: facilityGroups.map((group, i) => [
        `SF${i + 1} · ${group} — Follow only the assigned task card exactly as written. No extra adjustments or repairs. Report anything else with photos and notes for a separate Needs Bid job.`, null,
      ]),
    }, {
      name: 'Maintenance closeout',
      items: [
        ['Confirm approval and site access before work begins', null],
        ['Log the asset, work performed and supporting photos', null],
        ['Review the result with the site contact and record the next service date', null],
      ],
    }],
    followups: [[1, 'Confirm site access and the person who approves the work'], [7, 'Review open repairs with the site contact']],
  },
  interior_remodel: {
    ...CONTRACTOR_TRADES.interior_remodel,
    labels: { visit_scheduled: 'Site measure', bid_sent: 'Estimate sent', won: 'Sold', done: 'Punch list complete' },
    greeting: 'Which rooms are you planning to change? Please describe your priorities and the best time for a walkthrough.',
    checklists: [{
      name: 'Remodel walkthrough',
      items: [
        ['Confirm the customer’s scope, exclusions and timeline', null],
        ['Record dimensions, existing finishes and access restrictions', null],
        ['Check required permits, lead times and product selections', null],
        ['Record approval for the estimate and any changes', null],
        ['Walk the finished space together and agree on remaining items', null],
      ],
    }],
    followups: [[1, 'Confirm the walkthrough and who will choose finishes'], [5, 'Review outstanding selections and estimate questions']],
  },
  hvac: {
    slug: 'hvac', label: 'Heating & Cooling',
    services: [{ label: 'Seasonal tune-up' }, { label: 'Diagnostic visit' }, { label: 'Equipment replacement estimate' }],
    labels: { new_lead: 'Service request', visit_scheduled: 'Diagnostic visit', won: 'Work authorized' },
    greeting: 'Which heating or cooling system needs attention? Please tell us the symptoms and when they started.',
    checklists: [{
      name: 'Equipment intake',
      items: [
        ['Confirm site contact, access and service history', null],
        ['Record equipment location, model and warranty details', null],
        ['Document reported symptoms and the technician’s assessment', null],
        ['Confirm authorization and parts availability before scheduling work', null],
        ['Share completed work and the next service date with the customer', null],
      ],
    }],
    followups: [[1, 'Confirm equipment access and the diagnostic appointment'], [3, 'Check parts availability and estimate approval']],
  },
  plumbing: {
    slug: 'plumbing', label: 'Plumbing',
    services: [{ label: 'Leak assessment' }, { label: 'Fixture replacement' }, { label: 'Drain service' }],
    labels: { new_lead: 'Service request', visit_scheduled: 'Service visit', won: 'Work authorized' },
    greeting: 'Which room or fixture needs attention? Please tell us whether there is active water damage and how we can reach you.',
    checklists: [{
      name: 'Plumbing intake',
      items: [
        ['Confirm the address, onsite contact and access', null],
        ['Record affected areas and any reported active damage', null],
        ['Document fixture details, site conditions and the technician’s assessment', null],
        ['Obtain approval for the proposed scope and any changes', null],
        ['Record final inspection results and review the work with the customer', null],
      ],
    }],
    followups: [[1, 'Confirm access and site contact'], [2, 'Review estimate approval and the return visit']],
  },
};
const args = scope => [scope.workspaceId, scope.projectId];
const hash = value => createHash('sha256').update(value).digest('hex');
const areaText = input => str(input, { label: 'Service areas', min: 1, max: 500 });
const activeJob = 'SELECT id, job_code, status, date_completed FROM field_jobs WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND archived_at IS NULL ORDER BY id LIMIT 1';
const setupSql = 'SELECT * FROM contractor_setups WHERE workspace_id=? AND project_id=?';
export const getSetup = scope => one(setupSql, args(scope));

async function lockSetup(db, scope) {
  const setup = await db.get(setupSql + ' FOR UPDATE', args(scope));
  if (!setup) fail(409, 'Choose a trade for this business first.');
  return setup;
}

export async function createFirstProject(db, scope, input, domain) {
  const workspace = await db.get('SELECT id, plan FROM workspaces WHERE id=? FOR UPDATE', [scope.workspaceId]);
  // A new owner often has no site. Leave domain blank and checks off.
  // Once a project exists, require selection so a retry cannot duplicate it.
  const count = await db.get('SELECT COUNT(*) n FROM projects WHERE workspace_id=?', [workspace.id]);
  if (Number(count.n)) fail(409, 'A business already exists. Select it to continue.');
  const cap = withinCap(planFor(workspace), 'projects', Number(count.n));
  if (!cap.ok) fail(409, cap.reason);
  const name = str(input.name, { label: 'Business name', max: 160, min: 1 });
  const created = await db.run('INSERT INTO projects (workspace_id, name, domain, settings) VALUES (?,?,?,?)',
    [workspace.id, name, domain, JSON.stringify({ rank_schedule: 'off' })]);
  return created.insertId;
}

// Starting without a site uses no trade data or CRM/Field entitlements.
export function basicBusiness(scope, input) {
  return txRetry(db => createFirstProject(db, scope, input, ''));
}

export async function addWebsite(scope, domain) {
  if (!domain) fail(400, 'Enter your website.');
  const saved = await q("UPDATE projects SET domain=? WHERE workspace_id=? AND id=? AND domain=''", [domain, ...args(scope)]);
  if (!saved.affectedRows) fail(409, 'This business already has a website.');
}

export async function startBusiness(scope, input, domain) {
  const kit = typeof input.trade === 'string' && Object.hasOwn(kits, input.trade) ? kits[input.trade] : null;
  if (!kit) fail(400, 'Choose one of the listed trades.');
  const areas = areaText(input.areas);
  return txRetry(async db => {
    const projectId = scope.projectId || await createFirstProject(db, scope, input, domain);
    const target = { ...scope, projectId };
    const project = await db.get('SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE', args(target));
    if (!project) fail(404, 'Business not found.');
    const previous = await db.get(setupSql + ' FOR UPDATE', args(target));
    if (previous) fail(409, 'Setup already started. Reload to continue.');
    await db.run('INSERT INTO contractor_setups (workspace_id, project_id, trade, service_areas, created_by) VALUES (?,?,?,?,?)',
      [...args(target), kit.slug, areas, scope.userId]);
    // Preserve the existing default and the deal ↔ job sync. No parallel board.
    await journeyPipelineIn(db, target, { contractorLabels: kit.labels, residentialSales: kit.slug==='realty' });
    await seedStarterTemplates(target, kit.checklists, db);
    await activity(db, target, 'setup.started', projectId, kit.label);
    return projectId;
  });
}

// Use a fingerprint of the editable fields. A pre-existing wizard is never
// overwritten by a second browser tab without a fresh read.
function settingsVersion(row, areas) {
  if (!row) return 'new';
  return hash(JSON.stringify([row.business_name, row.services, row.greeting, row.voice, row.hours, row.transfer_number, areas]));
}

export async function configureReceptionist(scope, input) {
  const hours = {};
  for (const day of DAYS) {
    const closed = input[day + '_closed'] === '1';
    const open = closed ? '' : input[day + '_open'];
    const close = closed ? '' : input[day + '_close'];
    if (!closed && (!open || !close)) fail(400, 'Enter both times for each open day or mark it closed.');
    hours[day] = { open, close, closed };
  }
  const services = str(input.services, { min: 1, max: 5000, label: 'Services' });
  if (services.split('\n').filter(s => s.trim()).length > 40) fail(400, 'Enter up to 40 services, one per line.');
  return txRetry(async db => {
    const setup = await lockSetup(db, scope);
    const project = await db.get('SELECT name FROM projects WHERE workspace_id=? AND id=?', args(scope));
    const current = await getSettings(scope, db);
    if (input.version !== settingsVersion(current, setup.service_areas)) fail(409, 'Your receptionist settings changed. Reload before saving.');
    const saved = await saveSettings(scope, {
      business_name: input.business_name ?? current?.business_name ?? project.name,
      services, hours, greeting: input.greeting, voice: input.voice ?? current?.voice ?? VOICES[0],
      transfer_number: input.transfer_number,
    }, db);
    if (saved.transfer_number && saved.transfer_number === saved.phone_number) fail(400, 'Transfer calls to a different number.');
    if (input.areas !== undefined && input.areas !== setup.service_areas) {
      await db.run('UPDATE contractor_setups SET service_areas=? WHERE workspace_id=? AND project_id=?',
        [areaText(input.areas), ...args(scope)]);
    }
    await activity(db, scope, 'setup.receptionist', saved.id, 'Updated services, hours and greeting');
  });
}

function accountHash(credentials) {
  return credentials?.account_sid ? hash(credentials.account_sid) : null;
}

export async function confirmPhone(scope, input) {
  const sidHash = accountHash(await getCredentials(...args(scope)));
  if (!sidHash) fail(409, 'Connect the dedicated Twilio account first.');
  if (input.confirmed !== '1') fail(400, 'Confirm this business has a dedicated account.');
  return txRetry(async db => {
    await lockSetup(db, scope);
    await db.run('UPDATE contractor_setups SET subaccount_hash=?, subaccount_checked_at=NOW(3) WHERE workspace_id=? AND project_id=?',
      [sidHash, ...args(scope)]);
    await activity(db, scope, 'setup.telephony', scope.projectId, 'Owner confirmed a dedicated Twilio subaccount');
  });
}

// Read existing CRM evidence on every visit. No carrier calls, purchases,
// filings, permission changes or text messages are made from this checklist.
export async function provisionChecks(scope, setup, settings) {
  const [credentials, status, registrations, call] = await Promise.all([
    getCredentials(...args(scope)), phoneStatus(scope), listRegistrations(scope),
    settings?.phone_number && one("SELECT id FROM field_receptionist_calls WHERE workspace_id=? AND project_id=? AND to_number=? AND status='completed' ORDER BY id DESC LIMIT 1",
      [...args(scope), settings.phone_number]),
  ]);
  const checked = !!credentials && setup.subaccount_hash === accountHash(credentials);
  const registration = (kind, label) => {
    const row = registrations.find(r => r.kind === kind && !r.ref);
    // Manual status edits must not masquerade as carrier confirmations.
    const verified = !!(row?.last_checked_at && row?.provider_sid && !row?.last_error && row?.details?.provider_status);
    const done = verified && row.status === 'approved';
    return { label, done, detail: row?.last_error ? 'Refresh needed' : verified ? 'Carrier reported ' + row.status :
      row?.status && row.status !== 'not_started' ? 'Recorded as ' + row.status + ' · refresh with carrier' : 'Filing needed' };
  };
  const plan = planState(settings);
  const steps = [
    { label: 'Create a dedicated Twilio subaccount', done: checked, detail: checked ? 'Confirmed by owner' : 'Check in the Twilio console' },
    { label: 'Seal its credentials for this business', done: !!credentials, detail: credentials ? 'Stored and readable' : 'Connect in Phone settings' },
    { label: 'Buy a number or complete a port', done: status.numbers > 0, detail: status.numbers ? status.numbers + ' active in Phone' : 'No active number in Phone' },
    { label: 'Check operator access', done: status.operator_enabled && status.send_enabled,
      detail: 'Twilio ' + (status.operator_enabled ? 'on' : 'off') + ' · sending ' + (status.send_enabled ? 'on' : 'off') },
    { label: 'Check workspace texting', done: !!status.switches.sms_live, detail: status.switches.sms_live ? 'Switch on' : 'Switch off' },
    registration('a2p_brand', 'Register the texting brand'),
    registration('a2p_campaign', 'Register the messaging campaign'),
    { label: 'Route the receptionist number', done: !!settings?.phone_number && planAnswers(plan),
      detail: (settings?.phone_number ? 'Number saved' : settings?.port_status ? 'Port ' + settings.port_status : 'Choose a number') + ' · plan ' + plan.status.replaceAll('_', ' ') },
    { label: 'Test an inbound call', done: !!call, detail: call ? 'Completed call on file' : 'Check the voice webhook and call log' },
  ];
  return { steps, canConfirm: !!credentials && !checked, next: steps.find(s => !s.done) };
}

const initialDeal = `SELECT id,title FROM crm_opportunities WHERE workspace_id=? AND project_id=?
  AND archived_at IS NULL ORDER BY id LIMIT 1`;

// A consultation is a CRM opportunity. No job, estimated commission, property,
// advertising audience or listing data is needed to open a first conversation.
export async function firstConsultation(scope,input) {
  if (!['buyer','seller'].includes(input.side)) fail(400,'Choose a buyer or seller consultation.');
  const title=input.side==='buyer'?'Buyer consultation':'Seller consultation';
  return txRetry(async db=>{
    const setup=await lockSetup(db,scope);
    if (setup.trade!=='realty') fail(409,'Choose the residential sales setup for consultations.');
    if (await db.get(initialDeal+' FOR UPDATE',args(scope))) fail(409,'Open the pipeline to add another lead.');
    const stage=await db.get(`SELECT s.id FROM crm_stages s JOIN crm_pipelines p
      ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id
      WHERE p.workspace_id=? AND p.project_id=? AND p.is_default=1 AND p.book='realty'
      AND s.journey_step='new_lead' AND s.kind='open' ORDER BY p.id,s.id LIMIT 1 FOR UPDATE`,args(scope));
    if (!stage) fail(409,'Your existing pipeline was kept. Add this client in the CRM pipeline instead.');
    const contact=await createContact(db,scope,{name:input.name,email:input.email,phone:input.phone});
    const deal=await createOpportunity(db,scope,{title,contact_id:contact.id,stage_id:stage.id});
    if (input.followups==='1') {
      for (const [days,task] of kits.realty.followups) {
        await createTask(db,scope,{contact_id:contact.id,title:task,assignee_id:scope.userId,
          due_at:new Date(Date.now()+days*86400000).toISOString()});
      }
    }
    await activity(db,scope,'setup.consultation',deal.id,'First consultation added');
  });
}

export async function firstJob(scope, input) {
  const address = str(input.address, { label: 'Service address', min: 1, max: 255 });
  const description = str(input.description, { label: 'Work to do', min: 1, max: 1000 });
  return txRetry(async db => {
    const setup = await lockSetup(db, scope);
    if (setup.trade==='realty') fail(409,'Use the consultation form for real estate sales.');
    if (await db.get(activeJob + ' FOR UPDATE', args(scope))) fail(409, 'This business already has a job. Open Jobs to add another.');
    const kit = kits[setup.trade];
    const job = await createJob(db, scope, {
      customer_name: input.customer_name, customer_phone: input.customer_phone,
      customer_email: input.customer_email, address, description,
    });
    if (input.checklist === '1') {
      const template = await db.get('SELECT id FROM field_checklist_templates WHERE workspace_id=? AND project_id=? AND name=? AND archived_at IS NULL ORDER BY id LIMIT 1',
        [...args(scope), kit.checklists[0].name]);
      if (!template) fail(409, 'The checklist was renamed or archived. Reload and try without the checklist.');
      await addChecklistToJob(scope, { job_id: job.id, template_id: template.id }, db);
    }
    if (input.followups === '1') {
      for (const [days, title] of kit.followups) {
        const task = await createTask(db, scope, {
          contact_id: job.contact_id, title, assignee_id: scope.userId, due_at: new Date(Date.now() + days * 86400000).toISOString(),
        });
        await db.run('UPDATE crm_tasks SET job_id=? WHERE workspace_id=? AND project_id=? AND id=?',
          [job.id, ...args(scope), task.id]);
      }
    }
    await activity(db, scope, 'setup.job', job.id, 'First job created');
  });
}

export async function readBusiness(scope, project, setup) {
  const kit = kits[setup.trade];
  const [settings, job, templates] = await Promise.all([
    getSettings(scope), one(kit.slug==='realty'?initialDeal:activeJob, args(scope)),
    q('SELECT id, name FROM field_checklist_templates WHERE workspace_id=? AND project_id=? AND name IN (?) AND archived_at IS NULL ORDER BY id',
      [...args(scope), kit.checklists.map(t => t.name)]),
  ]);
  const phone = await provisionChecks(scope, setup, settings);
  const name = settings?.business_name || project.name;
  return {
    kit, job, templates, phone, areas: setup.service_areas,
    hasTemplate: templates.some(t => t.name === kit.checklists[0].name),
    receptionist: {
      version: settingsVersion(settings, setup.service_areas), business_name: name, voice: settings?.voice || VOICES[0],
      greeting: settings?.greeting || 'Thank you for calling ' + name + '. This call may be recorded. ' + kit.greeting,
      services: settings?.services || kit.services.map(s => s.label), transfer_number: settings?.transfer_number || '',
      hours: settings?.hours || Object.fromEntries(DAYS.map((day, i) => [day, { open: '08:00', close: '17:00', closed: i > 4 }])),
    },
  };
}
