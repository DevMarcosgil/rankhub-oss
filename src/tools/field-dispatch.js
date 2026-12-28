// OSS track (2026-10-05): Jobs > Dispatch Calendar (/field/dispatch). FullCalendar 6.1.21 standard bundle, vendored.
// GET renders the page; GET ?format=json&start=&end= is the event feed FullCalendar pulls (vm.extra.events).
// POST action=move-appointment { appointment_id, start_at, expected_start_at } reschedules one appointment through
// crm/calendar.js (revision guard, opening hours, conflicts, day cap) and needs jobs.edit. Reading needs jobs.view.
import { registerTool } from './registry.js';
import * as dispatch from '../field/dispatch.js';
import * as capacity from '../field/dispatch-capacity.js'; // G-10: capacity-aware slots + ranked crews
import { one } from '../db.js';
import { rescheduleAppointment } from '../crm/calendar.js';
import * as team from '../field/team.js';
import * as jobPeople from '../field/job-people.js'; // R5a: several people per role on a job
import * as woTranslate from '../field/work-order-translate.js'; // R5a: Spanish copy of a work order
import * as wolist from '../field/work-order-list.js'; // L4 (RX-w4-34, 35, 49): the team-wide table, the Viewed mark, the per-order activity
import * as crewDocs from '../field/crew-docs.js'; // L4 (RX-w4-39)
import * as emailCompose from '../field/email-compose.js'; // L4 (RX-w4-41)
import * as jobWo from '../field/job-work-orders.js'; // L4 (RX-w1-37): back to the job page after a change made from its Work orders panel
import * as wo from '../field/work-orders.js'; // r11 BUG-043 + BQ-03: work orders on the week view + /field/work-orders
import * as ap from '../pm/approvals.js'; // PR #192: the Field-side owner-approval decision when the PM app is locked
import { listJobs, businessDay } from '../field/store.js';

const scopeOf = ctx => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
const noProject = { state: 'empty', message: 'Create a project first. Jobs belong to a project (one per brand or business).' };

registerTool('field/dispatch', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx); const req = ctx.req; const qy = req.query;
  if (!(await team.can(s, 'jobs.view'))) return team.denied('jobs.view', 'The Dispatch Calendar');
  const canEdit = await team.can(s, 'jobs.edit');
  if (req.method === 'POST') {
    if (String(qy.action || '') === 'save-profile') {
      try {
        const saved = await team.guard('jobs.edit', (b, sc) => capacity.saveProfile(sc, b), 'Saving a dispatch profile')(qy, s);
        return { state: 'ok', view: 'field-dispatch', flash: 'Dispatch profile saved.', result: saved, extra: { saved_profile: saved } };
      } catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, error: e.message, statusCode: e.statusCode }; }
    }
    if (String(qy.action || '') !== 'move-appointment') return { state: 'error', message: 'Unknown action', error: 'Unknown action', statusCode: 400 };
    try {
      const moved = await team.guard('jobs.edit', (b, sc) => rescheduleAppointment(sc, b), 'Rescheduling an appointment')(qy, s);
      // #83: jobs.edit is not money.view. The moved appointment echoes its title and notes, so amounts in them are masked
      // too (a custom role with jobs.edit or admin but no money.* must not read a quoted price here).
      if (moved && !(await team.can(s, 'money.view'))) { moved.title = team.maskMoneyText(moved.title); if (moved.notes != null) moved.notes = team.maskMoneyText(moved.notes); }
      return { state: 'ok', view: 'field-dispatch', flash: 'Appointment moved.', result: moved, extra: { moved } };
    } catch (e) {
      if (!e.crm) throw e;
      return { state: 'error', message: e.message, error: e.message, statusCode: e.statusCode };
    }
  }
  let range;
  try { range = dispatch.rangeOf(qy); } catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, error: e.message, statusCode: e.statusCode }; }
  const kinds = [].concat(qy.kind || []).filter(k => dispatch.KINDS.includes(k));
  const { events, dispatch: d } = await dispatch.loadDispatchEvents(s, { ...range, canEdit, kinds });
  // r11: scheduled work orders are the crew dispatch rows (same visibility as /field/work-orders: a sub sees its own).
  if (!kinds.length || kinds.includes('dispatch')) { events.push(...await wo.calendarEvents(s, range)); events.sort((a, b) => String(a.start).localeCompare(String(b.start))); }
  if (!(await team.can(s, 'money.view'))) for (const e of events) { e.title = team.maskMoneyText(e.title); e.extendedProps.sub = team.maskMoneyText(e.extendedProps.sub); } // #83: no $ in titles
  // G-10: capacity panel — crew profiles, the next 7 days of offered/refused slots, and (with
  // ?job=<id>) the ranked crews for that job, every entry carrying its reasons. Read failures in
  // the capacity layer never break the calendar itself.
  let capVm = null;
  try {
    const techs = await capacity.listTechs(s);
    const slots = await capacity.capacitySlots(s, { days: 7 });
    let ranked = null;
    if (qy.job) {
      const jobRow = await one('SELECT id, job_code, type, description, price_cents, lat, lng, estimated_minutes, date_build_start, date_contract FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [Number(qy.job) || 0, s.workspaceId, s.projectId]);
      if (jobRow && await team.canSeeJob(s, jobRow.id)) ranked = await capacity.rankForJob(s, jobRow, { date: String(qy.date || '') || undefined });
    }
    capVm = { profiles: techs, slots: slots.slots, weights: capacity.WEIGHTS, ranked, can_edit: canEdit };
  } catch { capVm = null; }
  const count = k => events.filter(e => e.extendedProps.kind === k).length;
  return {
    state: 'ok', view: 'field-dispatch',
    kpis: [
      { label: 'Appointments', value: count('appointment') },
      { label: 'Time entries', value: count('time') },
      { label: 'Job dates', value: count('milestone') },
      { label: 'Crew dispatch', value: count('dispatch'), sub: 'scheduled work orders' },
      { label: 'Plan visits', value: count('visit'), sub: 'maintenance plans (r13)' },
    ],
    source: { name: 'RankHub appointments, time entries and job dates (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    computed: 'Appointments come from the CRM calendars, time entries from Jobs > Timesheets (worker and hours, never pay), job dates from the date fields on each job (all-day). Dragging an appointment reschedules it with the same checks as the Calendars page: opening hours, no overlap, the day cap, and a refusal when someone else moved it first. Plan visits are the recurring maintenance visits (Jobs > Maintenance Plans); move or skip one there.',
    extra: { events, range, can_edit: canEdit, kinds: dispatch.KINDS, kind_labels: dispatch.KIND_LABELS, kind_colors: dispatch.KIND_COLORS, dispatch: { ...d, present: true, work_orders: true }, capacity: capVm },
  };
}, { cost: 'local' });

// ---- r11 money track (2026-10-05): BUG-043 + BQ-03 Work orders, crews and the subcontractor home ----
// GET /field/work-orders lists the work orders this login may see (src/field/work-orders.js woVisibility), with
// ?wo=<id> for one, ?mine=1 for "My work orders" (the crew/sub home, the default for a sub), ?status=, ?job=, ?crew=.
// POST actions create-wo, update-wo, remove-wo, create-crew, update-crew, add-member, remove-member need jobs.edit;
// set-wo-status needs jobs.edit or membership of the work order's crew (accept, decline, start, done). No money here:
// "$" amounts in the text are masked for a role without money.view.
const WO_DONE = { 'email-wo': 'Email written to the crew lead with a new private link. While Outbound email is off in Settings it is a draft and nothing is sent.', 'add-crew-doc': 'Crew paper added.', 'remove-crew-doc': 'Crew paper removed.', 'create-wo': 'Work order created.', 'update-wo': 'Work order saved.', 'remove-wo': 'Work order removed.', 'set-wo-status': 'Status saved.', 'create-crew': 'Crew created.', 'update-crew': 'Crew saved.', 'add-member': 'Member added.', 'remove-member': 'Member removed.', 'translate-wo': 'Spanish copy saved.', 'approve-wo-price': 'Recorded: the owner approved. The work order can be dispatched.', 'decline-wo-price': 'Recorded: the owner declined. The work order is canceled.' };
const WG = (fn, what) => team.guard('jobs.edit', fn, what);
// PR #192: recording the owner's price decision from the Field side (the PM approvals page is unreachable when
// the Property Management app is locked) takes the same two permissions as on /pm/approvals — properties.edit
// and money.view, the amount is read — and runs the same decision (src/pm/approvals.js decideApprovalForWorkOrder).
const DG = (decision, what) => (b, sc) => team.guard('properties.edit', (bb, s2) => team.guard('money.view', (bbb, s3) => ap.decideApprovalForWorkOrder(s3, { ...bbb, decision }), what)(bb, s2), what)(b, sc);
const WO_ACTIONS = {
  'create-wo': WG((b, sc) => wo.createWorkOrder(sc, { ...b, job_id: b.job_id || b.job }), 'Creating a work order'),
  'update-wo': WG((b, sc) => wo.updateWorkOrder(sc, b), 'Changing a work order'),
  'remove-wo': WG((b, sc) => wo.removeWorkOrder(sc, b), 'Removing a work order'),
  'set-wo-status': (b, sc) => wo.setWorkOrderStatus(sc, b),
  'approve-wo-price': DG('approve', "Recording the owner's approval"), // PR #192: PM locked -> decide from Field
  'decline-wo-price': DG('decline', "Recording the owner's decline"), // crew members may accept/decline/start/finish their own
  'create-crew': WG((b, sc) => wo.createCrew(sc, b), 'Creating a crew'),
  'update-crew': WG((b, sc) => wo.updateCrew(sc, b), 'Changing a crew'),
  'add-member': WG((b, sc) => wo.addMember(sc, b), 'Adding a crew member'),
  'remove-member': WG((b, sc) => wo.removeMember(sc, b), 'Removing a crew member'),
  'translate-wo': (b, sc) => woTranslate.translateWorkOrder(sc, b), // R5a #106: jobs.view + the work order's own visibility (a crew member translates theirs)
  'email-wo': WG((b, sc) => emailCompose.composeWorkOrderEmail(sc, b), 'Emailing a work order'), // L4 (RX-w4-41): to the crew lead; a blocked draft while Outbound email is off
  'add-crew-doc': WG((b, sc) => crewDocs.addCrewDoc(sc, b), 'Adding a crew paper'), // L4 (RX-w4-39)
  'remove-crew-doc': WG((b, sc) => crewDocs.removeCrewDoc(sc, b), 'Removing a crew paper'),
};
const WO_KEEP = new Set(['create-wo', 'update-wo', 'set-wo-status', 'translate-wo']);
registerTool('field/work-orders', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx); const req = ctx.req; const qy = req.query;
  if (!(await team.can(s, 'jobs.view'))) return team.denied('jobs.view', 'Work orders');
  let done = {};
  if (req.method === 'POST') {
    const action = String(qy.action || '');
    if (!WO_ACTIONS[action]) done = { error: 'Unknown action', statusCode: 400 };
    else {
      try { done = { action, result: await WO_ACTIONS[action](qy, s) }; }
      catch (e) { if (!e.crm) throw e; done = { action, error: e.message, statusCode: e.statusCode }; }
    }
  }
  const [canEdit, moneyView, mine, vis] = await Promise.all([team.can(s, 'jobs.edit'), team.can(s, 'money.view'), wo.myCrewIds(s), wo.woVisibility(s)]);
  const canDecidePrice = moneyView && await team.can(s, 'properties.edit'); // PR #192: who may record the owner's price decision here
  const home = qy.mine === '1' || (vis.sub && qy.mine !== '0');
  const woId = Number(qy.wo || (done.action === 'create-wo' && !done.statusCode ? done.result?.id : 0) || 0) || null;
  let list; let record = null;
  try {
    list = await wo.listWorkOrders(s, { status: qy.status || '', job_id: qy.job || '', crew_id: qy.crew || '', mine: home });
    if (woId && !(done.action === 'remove-wo' && !done.statusCode)) record = await wo.readWorkOrder(s, woId, vis);
  } catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, error: e.message, statusCode: e.statusCode }; }
  const mask = r => { if (!moneyView && r) for (const k of ['title', 'instructions', 'materials_note', 'status_note']) r[k] = team.maskMoneyText(r[k]); return r; };
  list.rows.forEach(mask); mask(record);
  // PR #192: a work order waiting on the owner's price approval shows its pending owner rows to a login that
  // may record the decision (properties.edit + money.view), so the approve/decline actions have their target
  // even when the Property Management app is locked and /pm/approvals cannot be opened.
  if (record && record.approval === 'pending' && canDecidePrice) {
    record.owner_approvals = (await ap.listApprovals(s, { status: 'pending' }).catch(() => [])).filter((a) => a.work_order_id === record.id);
  }
  // R5a #106: ?lang=es shows the saved Spanish copy (cache only, GET never calls the model); the Translate button POSTs translate-wo.
  const lang = woTranslate.langOf(qy.lang || (done.action === 'translate-wo' ? 'es' : 'en'));
  const translation = record ? await woTranslate.cachedCopy(s, record, lang, { see: moneyView }).catch(() => null) : null;
  const crews = vis.sub ? [] : await wo.listCrews(s, { all: canEdit });
  const jobs = canEdit ? (await listJobs(s, {}).catch(() => [])).slice(0, 300).map(j => ({ id: j.id, job_code: j.job_code, address: j.address || '' })) : [];
  const members = canEdit ? (await team.listMembers(s).catch(() => [])).filter(m => m.status === 'active').map(m => ({ id: m.id ?? m.user_id, name: m.name || m.email })) : [];
  // L4: the table (search, sort) over the same rows the cards use, the crews' papers, and this order's own activity
  const sort = wolist.parseSort(qy.wsort); const term = String(qy.wq || '').slice(0, 80);
  const tableRows = wolist.sortRows(wolist.searchRows(list.rows, term), sort).map(r => ({ ...r, viewed: wolist.viewedMark(r) }));
  const crewPapers = crews.length ? await crewDocs.docsByCrew(s, businessDay().date) : {};
  const activity = record ? await wolist.activityFor(s, record.id, record.job_id).catch(() => []) : [];
  if (!(await team.can(s, 'money.view'))) for (const a of activity) a.said = team.maskMoneyText(a.said);
  const emailTemplates = record && canEdit ? await emailCompose.templatesFor(s, 'work_order').catch(() => []) : []; // Roofr L5 (RX-w5-28)
  const emailDialog = record && canEdit ? await emailCompose.dialogChoices(s, 'work_order', { jobId: record.job_id }).catch(() => ({ templates: [], files: [] })) : null; // Roofr L5 (RX-w4-41): saved templates, snippets and the job's files
  const emailPreview = done.action === 'email-wo' && !done.statusCode && done.result?.preview === true ? done.result : null; // Preview: shown on this page, nothing was sent
  const count = st => list.rows.filter(r => st.includes(r.status)).length;
  const vm = {
    state: 'ok', view: 'field-work-orders',
    kpis: [
      { label: home ? 'My work orders' : 'Work orders', value: list.rows.length },
      { label: 'Open', value: count(wo.OPEN_STATUSES) },
      { label: 'Waiting on the crew', value: count(['dispatched', 'viewed']) },
      { label: 'Done', value: count(['done']) },
    ],
    source: { name: 'RankHub work orders (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    tables: [{ title: 'Work orders', columns: [{ key: 'id', label: '#' }, { key: 'job_code', label: 'Job ID' }, { key: 'title', label: 'Work order' }, { key: 'crew_name', label: 'Crew' }, { key: 'start_local', label: 'Starts (ET)' }, { key: 'end_local', label: 'Ends (ET)' }, { key: 'status_label', label: 'Status' }], rows: list.rows, rowActions: false }],
    extra: {
      table_rows: tableRows, sort, wq: term, crew_papers: crewPapers, activity, email_templates: emailTemplates, email_dialog: emailDialog, email_preview: emailPreview,
      lang, translation, machine_note: woTranslate.MACHINE_NOTE, rows: list.rows, wo: record, home, sub: vis.sub, can_edit: canEdit, my_crews: mine.crews, crews, jobs, members,
      statuses: wo.WO_STATUSES, status_labels: wo.WO_STATUS_LABELS, crew_moves: wo.CREW_MOVES, member_kinds: wo.MEMBER_KINDS,
      filter: { status: qy.status || '', job: qy.job || '', crew: qy.crew || '' },
      note: 'A work order tells a crew what to do on a job and when. Dispatched means the crew sees it on its home page (My work orders); nothing is texted or emailed. Crew members accept or decline it and mark it started and done. Work orders carry no prices.',
    },
  };
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.action) {
    vm.result = done.result; vm.flash = WO_DONE[done.action] || 'Saved.';
    if (done.action === 'translate-wo' && done.result && done.result.available === false) vm.flash = `Spanish copy not available (${done.result.reason}). The English original is shown.`;
    const keepId = WO_KEEP.has(done.action) ? String(qy.work_order_id || qy.wo || done.result?.id || '') : '';
    vm.redirect = `/field/work-orders?${new URLSearchParams({ project: String(ctx.project.id), ...(keepId ? { wo: keepId } : {}), ...(done.action === 'translate-wo' ? { lang: 'es' } : {}), ...(home ? { mine: '1' } : {}), saved: done.action })}`;
    vm.redirect = jobWo.backToJob(ctx.project.id, qy.back_job, done.action) || vm.redirect; // RX-w1-37: the job page's panel posts here and comes back to the job
    if (emailPreview) { vm.redirect = null; vm.flash = 'Preview below. Nothing was sent and the work order was not marked sent.'; } // RX-w4-41
  }
  return vm;
}, { cost: 'local' });

// ---- r13-field (round 13, track 4, migration 137): field ops (JobNimbus + Jobber parity) ----
// New pages: /field/plans (maintenance plans: recurring visits, draft work orders, recurring invoice drafts;
// src/field/plans.js) and /field/activity (Team activity and Appointment reports; src/field/activity-report.js).
// Wrappers over handlers registered earlier (a later registerTool for the same key wins; each passes every action it
// does not own to the handler underneath):
//   field/board     board visibility by user group (team.visibleBoardIds), cover photos and the work-type list
//   field/job       header cover / work type / subcontractor (set-job-meta, jobs.edit) and the job's plans count
//   field/organize  work types (jobs.edit) and the Job ID template (admin)
//   field/team      which groups see each board (set-board-groups, admin)
//   field/import    saved column mappings (money.edit, like the import), custom-field targets, the rejected-rows CSV
// Every action checks its own permission first: these wrappers sit outside the read gates of src/tools/field.js.
import { getTool } from './registry.js';
import * as plans from '../field/plans.js';
import * as org13 from '../field/jobs-org.js';
import * as imp13 from '../field/import.js';
import * as act13 from '../field/activity-report.js';
import * as boards13 from '../field/boards.js';
import { businessDay as bday13 } from '../field/store.js';
import { toCsv } from '../util/csv.js';

const src13 = name => ({ name, fetchedAt: new Date().toISOString(), cost: 0 });
const wrap13 = (key, fn) => { const prev = getTool(key)?.handler; if (prev) registerTool(key, ctx => fn(ctx, prev), { cost: 'local' }); };
const asGet13 = (ctx, query) => ({ ...ctx, req: Object.create(ctx.req, { method: { value: 'GET' }, query: { value: query } }) });
const withQuery13 = (ctx, query) => ({ ...ctx, req: Object.create(ctx.req, { query: { value: query } }) });
async function perform13(ctx, actions) {
  const action = String(ctx.req.query.action || '');
  try { return { action, result: await actions[action](ctx.req.query, scopeOf(ctx)) }; }
  catch (e) { if (e.crm) return { action, error: e.message, statusCode: e.statusCode }; throw e; }
}
const back13 = (ctx, path, extra = {}) => `${path}?${new URLSearchParams({ project: String(ctx.project.id), ...extra, saved: String(ctx.req.query.action || '1') })}`;
function finish13(vm, done, flashes, back) {
  if (!done.action) return vm;
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; return vm; }
  vm.result = done.result; vm.flash = flashes[done.action] || 'Saved.';
  if (back) vm.redirect = back;
  return vm;
}
const mine13 = (ctx, actions) => ctx.req.method === 'POST' && Object.prototype.hasOwnProperty.call(actions, String(ctx.req.query.action || ''));

// ---------- /field/plans ----------
const PLAN_DONE = {
  'create-plan': 'Plan made. Its visits for the coming weeks are on the calendar as drafts.', 'update-plan': 'Plan saved.', 'pause-plan': 'Plan paused. Untouched future visits were removed.',
  'resume-plan': 'Plan resumed.', 'generate': 'Visits filled in for the coming weeks.', 'skip-visit': 'Visit skipped. It will not come back.', 'restore-visit': 'Visit put back.',
  'move-visit': 'Visit moved. Only this one changed.', 'visit-status': 'Visit saved.', 'set-invoice': 'Recurring invoice drafts saved. Nothing is sent.', 'approve-invoice': 'Invoice draft approved. It stays a draft until it is issued on Payments.',
};
const PG = (perm, fn, what) => team.guard(perm, fn, what);
const PLAN_ACTIONS = {
  'create-plan': PG('jobs.edit', (b, s) => plans.createPlan(s, b), 'Making a maintenance plan'),
  'update-plan': PG('jobs.edit', (b, s) => plans.updatePlan(s, b), 'Changing a maintenance plan'),
  'pause-plan': PG('jobs.edit', (b, s) => plans.setPlanActive(s, b, false), 'Pausing a plan'),
  'resume-plan': PG('jobs.edit', (b, s) => plans.setPlanActive(s, b, true), 'Resuming a plan'),
  'generate': PG('jobs.edit', async (b, s) => { await plans.readPlan(s, b.plan_id); return plans.generatePlan(s, b.plan_id); }, 'Filling in plan visits'),
  'skip-visit': PG('jobs.edit', (b, s) => plans.skipVisit(s, b), 'Skipping a visit'),
  'restore-visit': PG('jobs.edit', (b, s) => plans.restoreVisit(s, b), 'Putting a visit back'),
  'move-visit': PG('jobs.edit', (b, s) => plans.moveVisit(s, b), 'Moving a visit'),
  'visit-status': PG('jobs.edit', (b, s) => plans.setVisitStatus(s, b), 'Changing a visit'),
  'set-invoice': PG('money.edit', (b, s) => plans.setPlanInvoice(s, b), 'Recurring invoices'),
  'approve-invoice': PG('money.edit', (b, s) => plans.approveInvoice(s, b), 'Approving an invoice draft'),
};
registerTool('field/plans', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx); const qy = ctx.req.query;
  if (!(await team.can(s, 'jobs.view'))) return team.denied('jobs.view', 'Maintenance plans');
  let done = {};
  if (ctx.req.method === 'POST') done = PLAN_ACTIONS[String(qy.action || '')] ? await perform13(ctx, PLAN_ACTIONS) : { error: 'Unknown action', statusCode: 400 };
  const [canEdit, moneyView, moneyEdit] = await Promise.all([team.can(s, 'jobs.edit'), team.can(s, 'money.view'), team.can(s, 'money.edit')]);
  const planId = Number(qy.plan || (done.action === 'create-plan' && !done.statusCode ? done.result?.id : 0) || 0) || null;
  let list; let plan = null;
  try {
    list = await plans.listPlans(s, { moneyView, job_id: qy.job || '' });
    if (planId) plan = await plans.readPlan(s, planId, { moneyView });
  } catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, error: e.message, statusCode: e.statusCode }; }
  if (!moneyView) for (const p of [...list, ...(plan ? [plan] : [])]) { p.name = team.maskMoneyText(p.name); p.instructions = team.maskMoneyText(p.instructions); }
  await plans.ensurePlanJob();
  const jobs = canEdit ? (await listJobs(s, {}).catch(() => [])).slice(0, 300).map(j => ({ id: j.id, job_code: j.job_code, address: j.address || '', customer_name: j.customer_name || '' })) : [];
  const crews = canEdit ? await wo.listCrews(s, {}).catch(() => []) : [];
  const upcoming = list.reduce((a, p) => a + p.upcoming, 0);
  const vm = {
    state: 'ok', view: 'field-plans',
    kpis: [
      { label: 'Active plans', value: list.filter(p => p.active).length, sub: list.some(p => !p.active) ? `${list.filter(p => !p.active).length} paused` : undefined },
      { label: 'Upcoming visits', value: upcoming },
      { label: 'Plans with invoices', value: moneyView ? list.filter(p => p.invoicing).length : '—', sub: moneyView ? 'drafts only, never sent' : 'needs money.view' },
    ],
    source: src13('RankHub maintenance plans, visits and work orders (own records)'),
    tables: [{ title: 'Plans', columns: [{ key: 'name', label: 'Plan' }, { key: 'job_code', label: 'Job ID' }, { key: 'rule_text', label: 'Repeats' }, { key: 'visit_time', label: 'Time (ET)' }, { key: 'upcoming', label: 'Upcoming visits' }], rows: list, rowActions: false }],
    extra: {
      plans: list, plan, jobs, crews: crews.map(c => ({ id: c.id, name: c.name })), can_edit: canEdit, money_view: moneyView, money_edit: moneyEdit,
      freqs: plans.FREQS, freq_labels: plans.FREQ_LABELS, weekdays: plans.WEEKDAYS, visit_labels: plans.VISIT_LABELS, today: bday13().date, job_filter: qy.job || '',
      lead_days: plans.INVOICE_LEAD_DAYS,
      note: 'A maintenance plan repeats visits on one job (the customer\'s property) by a rule such as every 3 months. Visits are filled in the chosen number of weeks ahead as drafts on the Calendar and the Dispatch Calendar, at the same local time across daylight-saving changes. Skip or move one visit without touching the rest; a skipped or moved visit never comes back. A plan may make a draft work order per visit for its crew. Recurring invoices make draft invoices only (never issued, never sent) and need money.edit. Nothing is texted or emailed.',
    },
  };
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.action) {
    vm.result = done.result; vm.flash = PLAN_DONE[done.action] || 'Saved.';
    const keep = String(qy.plan_id || qy.plan || done.result?.id || '');
    vm.redirect = back13(ctx, '/field/plans', keep ? { plan: keep } : {});
  }
  return vm;
}, { cost: 'local' });

// ---------- /field/activity ----------
registerTool('field/activity', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx); const qy = ctx.req.query;
  if (!(await team.can(s, 'jobs.view'))) return team.denied('jobs.view', 'Team activity');
  const tab = qy.tab === 'appointments' ? 'appointments' : 'team';
  let report;
  try { report = tab === 'team' ? await act13.teamActivity(s, { from: qy.from || '', to: qy.to || '', user: qy.user || '' }) : await act13.appointmentReport(s, { from: qy.from || '', to: qy.to || '', owner: qy.owner || '' }); }
  catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, error: e.message, statusCode: e.statusCode }; }
  const members = (await team.listMembers(s).catch(() => [])).map(m => ({ id: m.id, name: m.name || m.email }));
  const t = report.totals;
  const kpis = tab === 'team' ? [
    { label: 'Jobs touched', value: t.jobs_touched, sub: `${report.range.from} to ${report.range.to}` },
    { label: 'Photos', value: t.photos }, { label: 'Tasks done', value: t.tasks_done }, { label: 'Hours', value: t.hours },
    { label: 'Appointments held', value: t.appointments_held, sub: t.no_shows ? `${t.no_shows} no-show` : undefined },
  ] : [
    { label: 'Appointments', value: t.total, sub: `${report.range.from} to ${report.range.to}` },
    { label: 'Held', value: t.held }, { label: 'No-show', value: t.no_show }, { label: 'Show rate', value: t.show_rate || '—' },
  ];
  const columns = act13.ACTIVITY_COLUMNS.filter(c => report.money_view || !['labor_cost', 'commission'].includes(c.key));
  return {
    state: 'ok', view: 'field-activity', kpis,
    source: src13('RankHub activity, photos, tasks, time, appointments and commissions (own records)'),
    tables: tab === 'team'
      ? [{ title: 'Team activity', columns, rows: report.rows, rowActions: false }]
      : [{ title: 'By calendar owner', columns: act13.APPOINTMENT_SUMMARY_COLUMNS, rows: report.summary, rowActions: false }, { title: 'Appointments', columns: act13.APPOINTMENT_LIST_COLUMNS, rows: report.list, rowActions: false }],
    extra: {
      tab, report, members, filter: { from: qy.from || '', to: qy.to || '', user: qy.user || '', owner: qy.owner || '' },
      note: tab === 'team'
        ? 'Per teammate over the range: jobs they made or changed, photos they took, CRM notes they wrote (Job Log notes carry no author), tasks assigned to them and completed, stopped time on their worker rows, and appointments held or missed on calendars they own. Labor cost and commission need money.view; a commission shows only to the owner, admins, money.edit and the rep themself. A crew login with "assigned jobs only" counts only its own jobs.'
        : 'Every appointment that starts in the range, by calendar owner: held (showed), no-show, still booked and cancelled, and the show rate (held out of held plus no-show). Titles that quote an amount are masked without money.view.',
    },
  };
}, { cost: 'local' });

// ---------- field/board: board visibility by group, covers, work types ----------
wrap13('field/board', async (ctx, prev) => {
  if (!ctx.project) return prev(ctx);
  const s = scopeOf(ctx); const qy = ctx.req.query;
  const all = await boards13.listWorkflows(s).catch(() => []);
  const visible = await team.visibleBoardIds(s, all.map(w => w.id));
  const asked = String(qy.workflow || '');
  const vm = await prev(asked && !visible.has(Number(asked)) ? withQuery13(ctx, { ...qy, workflow: '' }) : ctx); // a hidden board opens the default one
  if (!vm || vm.state !== 'ok' || !vm.extra) return vm;
  if (Array.isArray(vm.extra.workflows)) vm.extra.workflows = vm.extra.workflows.filter(w => visible.has(Number(w.id)));
  const jobs = Array.isArray(vm.extra.jobs) ? vm.extra.jobs : [];
  const [covers, workTypes] = await Promise.all([org13.coversByJob(s, jobs.map(j => j.id)), org13.listWorkTypes(s)]);
  Object.assign(vm.extra, { covers, work_types: workTypes.map(w => w.name) });
  return vm;
});

// ---------- field/job: cover, work type, subcontractor in the header ----------
const JOB13 = {
  'set-job-meta': PG('jobs.edit', (b, s) => org13.setJobMeta(s, b), 'Changing the job header'),
  // R5a (Roofr #95): any number of sales reps, crew and subcontractors per job (src/field/job-people.js)
  'add-job-person': PG('jobs.edit', (b, s) => jobPeople.addPerson(s, b), 'Adding a person to the job'),
  'remove-job-person': PG('jobs.edit', (b, s) => jobPeople.removePerson(s, b), 'Removing a person from the job'),
  'set-job-people': PG('jobs.edit', (b, s) => jobPeople.setPeople(s, b), 'Changing the people on the job'),
};
wrap13('field/job', async (ctx, prev) => {
  if (!ctx.project) return prev(ctx);
  const qy = ctx.req.query;
  let done = {};
  if (mine13(ctx, JOB13)) done = await perform13(ctx, JOB13);
  const jid = String(qy.job || qy.job_id || '');
  const vm = await prev(done.action ? asGet13(ctx, { project: String(ctx.project.id), job: jid, tab: String(qy.tab || 'overview') }) : ctx);
  if (vm && vm.state === 'ok' && vm.extra?.record?.job) {
    const s = scopeOf(ctx); const j = vm.extra.record.job;
    vm.extra.r13 = await org13.jobMeta(s, j);
    vm.extra.r13.plans = (await plans.listPlans(s, { job_id: j.id }).catch(() => [])).length;
    vm.extra.r13.people = await jobPeople.listPeople(s, j.id).catch(() => []);
    vm.extra.r13.people_choices = (await team.can(s, 'jobs.edit')) ? await jobPeople.choices(s).catch(() => null) : null;
  }
  return finish13(vm, done, { 'set-job-meta': 'Saved.', 'add-job-person': 'Person added.', 'remove-job-person': 'Person removed.', 'set-job-people': 'People saved.' }, done.action && !done.statusCode ? back13(ctx, '/field/job', { job: jid, tab: String(qy.tab || 'overview') }) : null);
});

// ---------- field/organize: work types + Job ID template ----------
const ORG13 = {
  'create-work-type': PG('jobs.edit', (b, s) => org13.createWorkType(s, b), 'Adding a work type'),
  'archive-work-type': PG('jobs.edit', (b, s) => org13.archiveWorkType(s, b), 'Archiving a work type'),
  'restore-work-type': PG('jobs.edit', (b, s) => org13.archiveWorkType(s, { ...b, restore: true }), 'Restoring a work type'),
  'save-job-id-template': PG('admin', (b, s) => org13.saveJobIdTemplate(s, b), 'Changing the Job ID pattern'),
};
wrap13('field/organize', async (ctx, prev) => {
  if (!ctx.project) return prev(ctx);
  const qy = ctx.req.query;
  let done = {};
  if (mine13(ctx, ORG13)) done = await perform13(ctx, ORG13);
  const vm = await prev(done.action ? asGet13(ctx, { project: String(ctx.project.id), tab: String(qy.tab || 'labels') }) : ctx);
  if (vm && vm.state === 'ok' && vm.extra) {
    const s = scopeOf(ctx);
    const [active, archived, tpl, canAdmin] = await Promise.all([org13.listWorkTypes(s), org13.listWorkTypes(s, { archived: true }), org13.getJobIdTemplate(s), team.can(s, 'admin')]);
    let preview = null;
    try { preview = tpl ? await org13.previewJobId(s, tpl.pattern) : null; } catch { preview = null; }
    vm.extra.r13 = { work_types: active, archived_work_types: archived, job_id_template: tpl, job_id_preview: preview, can_admin: canAdmin, tokens: org13.ID_TOKENS };
  }
  return finish13(vm, done, { 'create-work-type': 'Work type added.', 'archive-work-type': 'Work type archived.', 'restore-work-type': 'Work type restored.', 'save-job-id-template': 'Job ID pattern saved. New jobs use it; existing Job IDs do not change.' },
    done.action && !done.statusCode ? back13(ctx, '/field/organize', { tab: String(qy.tab || 'labels') }) + '#r13-organize' : null);
});

// ---------- field/team: which groups see each board ----------
const TEAM13 = { 'set-board-groups': (b, s) => team.setWorkflowGroups(s, b) }; // admin inside
wrap13('field/team', async (ctx, prev) => {
  if (!ctx.project) return prev(ctx);
  let done = {};
  if (mine13(ctx, TEAM13)) done = await perform13(ctx, TEAM13);
  const vm = await prev(done.action ? asGet13(ctx, { project: String(ctx.project.id), tab: 'groups' }) : ctx);
  if (vm && vm.state === 'ok' && vm.extra) {
    const s = scopeOf(ctx);
    const [wfs, groupsByWf] = await Promise.all([boards13.listWorkflows(s).catch(() => []), team.workflowGroups(s)]);
    vm.extra.boards = wfs.map(w => ({ id: Number(w.id), name: w.name, is_default: !!Number(w.is_default), group_ids: groupsByWf.get(Number(w.id)) || [] }));
  }
  return finish13(vm, done, { 'set-board-groups': 'Board visibility saved.' }, done.action && !done.statusCode ? back13(ctx, '/field/team', { tab: 'groups' }) + '#r13-boards' : null);
});

// ---------- field/import: mappings, custom fields, rejected-rows CSV ----------
const IMP13 = {
  'save-mapping': PG('money.edit', (b, s) => imp13.saveMapping(s, b), 'Saving an import mapping'),
  'delete-mapping': PG('money.edit', (b, s) => imp13.deleteMapping(s, b), 'Deleting an import mapping'),
  'error-csv': PG('money.edit', (b, s) => imp13.previewSheetImport(s, b), 'The Import Sheet'),
};
wrap13('field/import', async (ctx, prev) => {
  if (!ctx.project) return prev(ctx);
  const qy = ctx.req.query;
  let done = {};
  if (mine13(ctx, IMP13)) done = await perform13(ctx, IMP13);
  const vm = await prev(done.action ? asGet13(ctx, { project: String(ctx.project.id), tab: String(qy.tab || 'customers') }) : ctx);
  if (!vm || vm.state !== 'ok' || !vm.extra) return vm;
  const s = scopeOf(ctx);
  const tab = imp13.MAPPING_TABS.includes(String(qy.tab)) ? String(qy.tab) : (vm.extra.tab || 'customers');
  const [mappings, customFields] = await Promise.all([imp13.listMappings(s), imp13.jobCustomFields(s)]);
  vm.extra.r13 = { mappings, custom_fields: customFields, targets: Object.fromEntries(imp13.MAPPING_TABS.map(t => [t, imp13.targetsOf(t)])), mapping_id: String(qy.mapping_id || ''), tab };
  if (done.action === 'error-csv' && !done.statusCode) vm.extra.report = done.result;
  if (vm.extra.report) {
    vm.tables = [imp13.rejectedTable(vm.extra.report)]; // ?format=csv&table=0 = the rejected rows
    if (vm.extra.report.counts?.rejected) vm.extra.r13.rejected_csv = toCsv(vm.tables[0].columns, vm.tables[0].rows); // formula guard (src/util/csv.js)
  }
  if (done.action === 'error-csv') { if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; } return vm; }
  return finish13(vm, done, { 'save-mapping': 'Mapping saved. Pick it next time you import this tab.', 'delete-mapping': 'Mapping deleted.' }, done.action && !done.statusCode ? back13(ctx, '/field/import', { tab }) : null);
});
// ---- end r13-field ----
