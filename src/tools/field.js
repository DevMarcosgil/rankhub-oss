import { listOpenChangeRequestsForJob } from '../field/portal-client-hub.js';
// Jobs toolkit (field): Job Board, Job, Customers, Job Profit, Checklists, Company Expenses, Import Sheet. Same request shape as src/tools/crm.js:
// reads on GET, writes are POSTs with an `action` field (CSRF + Origin enforced by installSecurity), and
// `?format=json` / REST / MCP get the same view model.
import { runBulkJobAction } from '../field/roofr-bulk-and-ids.js';
import * as blockers from '../field/roofr-blocking-tasks.js';
import { registerTool } from './registry.js';
import { translator } from '../i18n.js'; // i18n-es-complete: vm-built labels translate at build time (templates render them raw)
import { showPrices } from '../simple/prices.js';
import * as field from '../field/store.js';
import { jobNotebookNotes } from '../integrations/rankhub-notes.js'; // F1/B2
import { jobCalls } from '../crm/calls.js'; // F1/B18
import * as fieldBillables from '../field/billables.js';
import { photosView } from '../field/photos-feed.js';
import { previewSheetImport, applySheetImport } from '../field/import.js';
import * as org from '../field/jobs-org.js'; // jobs-org (095): labels, groups, templates, merge, trash, star, custom fields, map, timeline
import * as docs from '../field/documents.js'; // documents lane (2026-10-04)
import * as extras from '../field/checklists-extra.js'; // 097: conditional items, kinds, shared templates, AI draft, CSV
import * as timeReport from '../field/time-report.js'; // 097: Time report + reminders
import { stepperForJob } from '../journey-sync.js'; // journey Task 11: stepper on the job page
import * as boards from '../field/boards.js'; // 104: workflows + statuses, board prefs, presets, job estimates/invoices
import { stepOfJob, nextStep, fieldStatusFor } from '../journey.js';
import { waitingCounts } from '../simple/crm-today.js';
import * as bv from '../field/board-view.js'; // lane E (Roofr walk 2026-10-30): sort, filters, list grid, card chips
import * as jd from '../field/job-drawer.js';
import * as jobCompose from '../field/job-compose.js'; // Roofr L5 RX-w1-43: compose from the job
import { can } from '../security.js';
import { q as dbQ } from '../db.js';
import * as estimating from '../field/estimating.js'; // insurance-class estimates on the job's Estimates tab (start form + list)
import * as fx from '../field/job-extras.js'; // migration 326: close date, name, owner, saved views
import * as maint from '../field/maintenance.js'; // facility maintenance pack (PR #774 port, migrations 713/714): rules, seeder, coordinator console, equipment register
import { createFacilityCardEditorService, listProjectAssigneeContacts } from '../field/facility-card-editor.js'; // PR #786: card editor (dark behind FACILITY_CARD_EDITOR)

const fceService = createFacilityCardEditorService({
  maintStore: maint,
  templateStore: org,
  queryContacts: (scope) => listProjectAssigneeContacts(scope, dbQ),
});
import * as facSettings from '../field/facility-settings.js'; // facility page-builder settings layers (PR #774 port)
import * as leadSrc from '../field/lead-sources.js'; // RX-w1-17: job Lead Source from the managed list
import { getProfile } from '../field/workspace-profile.js'; // Roofr L5 (RX-w6-48): card title choice
import * as proposalLists from '../field/proposal-lists.js'; // Roofr L4 (RX-w1-36): the job page's proposal cards
import { menuItems as proposalMenuItems } from '../field/proposal-menu.js';

const DONE = {
  'save-view': 'View saved. It opens the same way next time.', 'set-details': 'Job details saved.', 'apply-value': 'Job value updated from the proposal.', // lane E
  'create': 'Job created.', 'move': 'Job moved.', 'update': 'Saved.', 'change-customer': 'Customer changed.', 'archive': 'Job archived.', 'add-bid': 'Bid option added.',
  'pick-bid': 'Price set from the picked option.', 'add-cost': 'Costing line added.', 'add-ap': 'Payable added.', 'add-ar': 'Receivable added.',
  'add-note': 'Note added to the Job Log.', 'remove-line': 'Line removed.', 'edit-line': 'Line saved. The Job Log, the sheet outbox and Books follow the change.', 'remove-expense': 'Expense deleted. Its Books entry was reversed.', 'preview': 'Preview ready. Nothing was saved yet.', 'apply': 'Import applied.',
  'add-checklist': 'Checklist added.', 'toggle-item': 'Saved.', 'add-item': 'Item added.', 'note-item': 'Note saved.', 'remove-item': 'Item removed.', 'reorder-items': 'Order saved.', 'remove-checklist': 'Checklist removed.',
  'create-template': 'Template created.', 'update-template': 'Template saved.', 'archive-template': 'Template archived.', 'restore-template': 'Template restored.', 'seed-starters': 'Starter templates added.',
  'start-timer': 'Timer started.', 'stop-timer': 'Timer stopped.', 'add-time': 'Time added.', 'remove-time': 'Time entry removed.',
  'set-pin': 'Pin saved.', 'mark-paid': 'Payable marked paid.', 'mark-unpaid': 'Payable marked unpaid.', // r11-jobs BUG-025
  'mark-ar-paid': 'Receivable marked paid.', 'mark-ar-unpaid': 'Receivable marked unpaid.',
  'draft-from-unbilled': 'Draft invoice created. Review it before issuing; nothing was sent.',
  'update-time': 'Time entry saved. The Job Log keeps the old and new values.', 'approve-week': 'Week approved and locked.', 'reopen-week': 'Week reopened.', // r11-jobs BUG-024
  'add-worker': 'Worker added.', 'update-worker': 'Worker saved.', 'deactivate-worker': 'Worker deactivated.', 'restore-worker': 'Worker restored.',
  // jobs-org (095)
  'create-from-template': 'Job created from the template.', 'set-labels': 'Labels saved.', 'toggle-label': 'Label saved.', 'star': 'Saved.', 'set-custom-values': 'Fields saved.',
  'merge': 'Jobs merged.', 'trash': 'Job moved to the trash.', 'restore': 'Job restored.', 'unarchive': 'Job restored.', 'purge': 'Job permanently deleted.', 'add-to-group': 'Added to the group.', 'remove-from-group': 'Removed from the group.',
  'seed-program': 'Task cards seeded.', 'asset-save': 'Equipment saved.', 'asset-service-save': 'Service record saved.', 'page-save': 'Facility page saved.', 'page-settings-save': 'Page settings saved.', 'page-theme-reset': 'Page theme reset to the defaults.',
  'create-label': 'Label created.', 'update-label': 'Label saved.', 'delete-label': 'Label deleted.', 'create-group': 'Group created.', 'update-group': 'Group saved.', 'delete-group': 'Group deleted.',
  'create-job-template': 'Job template created.', 'update-job-template': 'Job template saved.', 'archive-job-template': 'Job template archived.', 'restore-job-template': 'Job template restored.',
  'create-field': 'Custom field created.', 'update-field': 'Custom field saved.', 'archive-field': 'Custom field archived.', 'restore-field': 'Custom field restored.',
  // 097
  'set-value': 'Saved.', 'share-template': 'Template sharing saved.', 'draft-ai': 'Draft ready. Edit it below and press Create template to save it; nothing is saved yet.',
  'add-reminder': 'Reminder added.', 'update-reminder': 'Reminder saved.', 'remove-reminder': 'Reminder removed.', 'mark-notices': 'Notices marked read.',
  // 104
  'save-card-fields': 'Card fields saved.', 'save-filter': 'Filter saved.', 'remove-filter': 'Filter removed.',
  'create-workflow': 'Workflow created.', 'update-workflow': 'Workflow saved.', 'hide-workflow': 'Workflow hidden from the board.', 'show-workflow': 'Workflow shown on the board.',
  'archive-workflow': 'Workflow archived.', 'restore-workflow': 'Workflow restored.', 'set-default': 'Default workflow set.',
  'add-status': 'Status added.', 'update-status': 'Status saved.', 'remove-status': 'Status removed.', 'move-status': 'Order saved.', 'hide-status': 'Status hidden from the board.', 'show-status': 'Status shown on the board.',
};
const TABS = ['overview', 'bids', 'costing', 'ap', 'ar', 'checklists', 'time', 'estimates', 'log', 'timeline']; // 104: estimates (crm_documents on the job); jobs-org (095): timeline
// ---- documents lane (2026-10-04, src/field/documents.js): flash texts + the Documents tab ----
Object.assign(DONE, docs.DONE);
TABS.push('documents');
// ---- end documents lane ----
TABS.push('photos'); // lane 3: the Photos tab (src/field/photos-feed.js photosView)
const scopeOf = ctx => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id, role: ctx.user.role }); // jobs-org (095): role
const noProject = { state: 'empty', message: 'Create a project first. Jobs belong to a project (one per brand or business).' };
const usd = c => (c == null ? '—' : field.money(c));
const source = name => ({ name, fetchedAt: new Date().toISOString(), cost: 0 });

async function perform(ctx, actions) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  const fn = actions[action];
  if (!fn) return { error: 'Unknown action', statusCode: 400 };
  try { return { action, result: await fn(req.query, scopeOf(ctx)) }; }
  catch (e) { if (e.crm) return { action, error: e.message, statusCode: e.statusCode, blockers: e.blockers, code: e.code }; throw e; }
}
function finish(vm, done, back) {
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; if (done.blockers) vm.blockers = done.blockers; if (done.code) vm.error_code = done.code; }
  else if (done.action) { vm.result = done.result; vm.flash = DONE[done.action] || 'Saved.'; if (back && done.action !== 'preview') vm.redirect = back; }
  return vm;
}
// field-permissions-enforce (2026-10-04): g(permission, handler) runs team.requirePerm first (team.js is imported
// in the field-users-roles block below; ESM imports are hoisted). Every write action below carries one.
const g = (permission, fn, what) => team.guard(permission, fn, what);
const priced = (fn, create) => async (b, s) => { await team.requirePriceEdit(s, b, { create }); return fn(b, s); };
const timer = fn => async (b, s) => { await team.requireTimer(s, b); return fn(b, s); };
const boardMembers = async s => (await dbQ('SELECT id, name, email FROM users WHERE workspace_id=? ORDER BY id LIMIT 200', [s.workspaceId]).catch(() => [])).map(u => ({ id: Number(u.id), name: u.name || u.email }));
const backTo = (ctx, path, extra = {}) => `${path}?${new URLSearchParams({ project: String(ctx.project.id), ...extra, saved: String(ctx.req.query.action || '1') })}`;
// fix-board-move-filter (2026-10-07): on a POST the tool runner merges the form body into req.query (src/app.js), so a
// Move form's `status` (the job's NEW status) and `job_id` looked like the board's ?status= filter. The redirect after
// the move then carried ?status=<new status>, the board came back filtered to that one column, every other column
// read 0 and the KPIs counted only that column until the next plain load. Filters and the "keep" set now come from the
// URL's own query string; the form body still reaches the action handlers through perform() as before.
function urlQuery(ctx) {
  const req = ctx.req;
  if (req.method !== 'POST') return req.query || {};
  return Object.fromEntries(new URL(String(req.url || '/'), 'http://rankhub.local').searchParams);
}

registerTool('field/board', async (ctx) => {
  if (!ctx.project) return noProject;
  const tr = translator(ctx.req?.lang); // i18n-es-complete: vm labels below render raw in templates
  const done = await perform(ctx, {
    'bulk': g('jobs.edit', (b, s) => runBulkJobAction(s, b)),
    'create': g('jobs.edit', priced((b, s) => field.createJobTx(s, { ...b, creation_source: bv.creationSourceForCall(ctx.req, b.creation_source) }) /* RX-w1-15: REST API v1 and MCP calls arrive with req.api */, true)), 'move': g('jobs.edit', (b, s) => field.moveJob(s, b)),
    'save-view': g('jobs.view', (b, s) => fx.saveState(s, b.layout === 'list' ? 'list' : 'board', bv.parseViewState(b), b.columns)), // lane E (RX-w1-12): the user's current filters + sort (+ list columns)
    'create-from-template': g('jobs.edit', priced((b, s) => org.createJobFromTemplate(s, { ...b, creation_source: bv.creationSourceForCall(ctx.req, b.creation_source) }), true)), 'star': g('jobs.edit', (b, s) => org.setStar(s, b)), 'toggle-label': g('jobs.edit', (b, s) => org.toggleJobLabel(s, b)), // jobs-org (095); guards: field-permissions-enforce
    // 104: per-user card fields and saved filters (the user's own board view, so jobs.view is enough)
    'save-card-fields': g('jobs.view', (b, s) => boards.saveCardFields(s, b)), 'save-filter': g('jobs.view', (b, s) => boards.saveFilter(s, b)), 'remove-filter': g('jobs.view', (b, s) => boards.removeFilter(s, b)),
  });
  const s = scopeOf(ctx); const qy = urlQuery(ctx); // fix-board-move-filter: the URL's filters, never the posted form's status/job_id
  // 104: the board is one workflow at a time (?workflow=<id>, default: the project's default), its columns are that
  // workflow's live statuses in order, hidden columns are left out, a preset (?preset=sales|production|billing) keeps
  // a subset, and ?status= ?type= ?sales_rep= ?crew= ?from= ?to= filter the cards.
  const workflows = (await boards.listWorkflows(s)).filter(w => !w.hidden || String(w.id) === String(qy.workflow || ''));
  const dflt = workflows.find(w => w.is_default) || workflows[0] || null;
  const workflow = workflows.find(w => String(w.id) === String(qy.workflow || '')) || dflt;
  const preset = boards.BOARD_PRESETS[qy.preset] ? qy.preset : '';
  // Starred is a pin, not a sub-filter: when the Starred box is checked, starred
  // jobs show whatever their status — a status filter must not hide a pinned
  // job (Fix Batch 2, item 2A: Status=Needs Bid + Starred hid the starred
  // Bid Submitted job and zeroed the board).
  const starredOn = qy.starred === true || qy.starred === 1 || /^(1|true|on|yes)$/i.test(String(qy.starred ?? ''));
  const filters = { search: qy.search || '', status: starredOn ? '' : (qy.status || ''), type: qy.type || '', sales_rep: qy.sales_rep || '', crew: qy.crew || '', from: qy.from || '', to: qy.to || '' };
  let all;
  try { all = await field.listJobs(s, { ...filters, workflow: workflow?.id || '', default_workflow: dflt?.id || '' }); }
  catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  const [progress, time] = await Promise.all([field.checklistProgressByJob(s), field.timeByJob(s)]);
  let o; // jobs-org (095): labels, groups, templates, card values and the label / starred / group filters
  try { o = await org.boardOrg(s, all, qy); } catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  // lane E (RX-w1-10..12, 15, 22, 23, 27, 29): sort, stage / updated / close-date / lead-source / creation-source / owner filters,
  // the list grid with its 18 columns, and the user's saved view. A URL that names no filter falls back to what the user saved.
  const sp = new URL(String(ctx.req.url || '/'), 'http://rankhub.local').searchParams;
  const rawView = { ...qy, stages: sp.getAll('stages').join(',') || qy.stages || '' };
  const layout = qy.view === 'list' ? 'list' : 'board';
  const hasView = bv.FILTER_KEYS.some(k => rawView[k]) || !!qy.sort;
  const savedView = hasView || qy.reset ? null : await fx.loadSavedState(s, layout).catch(() => null);
  const viewState = bv.parseViewState(hasView ? rawView : savedView || {});
  const filterParams = Object.fromEntries(Object.entries({
    ...filters, status: qy.status, preset, workflow: qy.workflow, label: qy.label, starred: qy.starred,
    group: qy.group, no_address: qy.no_address, work_type: qy.work_type, mine: qy.mine, location: qy.location,
    ...(hasView ? { ...viewState, stages: (viewState.stages || []).join(',') } : {}), reset: qy.reset,
  }).filter(([, value]) => value != null && value !== ''));
  const boardHref = (view, extra = {}) => '/field/board?' + new URLSearchParams({ project: ctx.project.id, ...filterParams, ...(view === 'list' ? { view, ...(qy.columns ? { columns: qy.columns } : {}) } : {}), ...extra });
  const today0 = field.businessDay().date;
  const jobs = bv.sortJobs(bv.filterJobs(o.jobs, viewState, { today: today0 }), viewState.sort);
  const statusRows = workflow ? workflow.statuses : field.STATUSES.map(label => ({ label, key: boards.slugOf(label), kind: 'open', color: '', hidden: 0 }));
  const kinds = preset ? boards.BOARD_PRESETS[preset].kinds : null;
  const columns = statusRows.filter(st => !st.hidden && (!kinds || kinds.includes(st.kind))).map(st => ({ status: st.label, label: st.label, key: st.key, kind: st.kind, color: st.color || '', journey_step: st.journey_step || null, category: st.category || bv.stageCategory(st) }));
  if (!preset && jobs.some(j => !j.status)) columns.unshift({ status: '', label: 'No status', key: '', kind: 'open', color: '' });
  const other = jobs.filter(j => j.status && !statusRows.some(st => st.label === j.status));
  if (!preset && other.length) columns.push({ status: '__other', label: 'Other status', key: '__other', kind: 'open', color: '', other: true });
  // r9 mobile: the phone card shows each job's next upcoming milestone date (today or later, Eastern business day;
  // Received is a past event, so it is never the next date).
  const today = field.businessDay().date;
  const NEXT_LABEL = { date_sales: 'Sales', date_contract: 'Contract', date_permit_app: 'Permit app', date_material_del: 'Material delivery', date_build_start: 'Build start', date_build_end: 'Build end', date_completed: 'Completed' };
  const next_dates = {};
  for (const j of jobs) {
    let best = null;
    for (const d of field.DATE_FIELDS) { if (d === 'date_received') continue; const v = field.fmtDate(j[d]); if (v && v >= today && (!best || v < best.date)) best = { date: v, label: NEXT_LABEL[d] || d }; }
    if (best) next_dates[j.id] = { ...best, label: tr(best.label) };
  }
  // journey: the card's "Next step" button is the workflow status that carries the next step (no button when none does;
  // before a project's workflows are seeded, the built-in status for that step).
  const next_moves = {};
  for (const j of jobs) {
    const row = statusRows.find(st => st.label === j.status);
    const nxt = nextStep(stepOfJob(j, { statusStep: row ? row.journey_step || null : undefined }));
    const target = !nxt ? null : workflow ? (statusRows.find(st => st.journey_step === nxt && st.builtin) || statusRows.find(st => st.journey_step === nxt) || {}).label : fieldStatusFor(nxt);
    if (target && target !== j.status) next_moves[j.id] = target;
  }
  const crm_waiting = await waitingCounts(s);
  const openKinds = new Set(['open', 'won']);
  const kindOf = label => (statusRows.find(st => st.label === label) || {}).kind;
  const open = jobs.filter(j => !j.status || openKinds.has(kindOf(j.status) || 'open'));
  const vm = {
    state: 'ok', view: 'field-board',
    // Field look (2026-10-31, Roofr pattern): the page head is the title with Board view / List view tabs and the New job pill
    // (public/field-modal.js opens the New job panel from it). The Semrush head's PDF export is not on this page any more.
    head: { title: tr('Jobs'), tabs: [
      { label: tr('Board view'), href: boardHref('board'), active: layout === 'board' },
      { label: tr('List view'), href: boardHref('list'), active: layout === 'list' },
    ], actions: [] },
    kpis: [
      { label: tr('Open jobs'), value: open.length },
      { label: tr('Open value'), value: usd(open.reduce((a, j) => a + Number(j.price_cents || 0), 0)) },
      { label: tr('Needs a price'), value: open.filter(j => j.price_cents == null).length },
    ],
    source: source('RankHub jobs (own records)'),
    extra: {
      jobs, columns, statuses: statusRows.map(st => st.label), status_rows: statusRows, types: field.TYPES, search: qy.search || '', checklist_progress: progress, time_by_job: time,
      labels: o.labels, labels_by_job: o.labels_by_job, card_values: o.card_values, groups: o.groups, templates: o.templates, filters: o.filters, starred_count: o.starred_count, no_address_count: o.no_address_count, // jobs-org (095)
      // 104
      workflows: workflows.map(w => ({ id: w.id, name: w.name, job_type: w.job_type, is_default: w.is_default, hidden: w.hidden })), workflow: workflow ? { id: workflow.id, name: workflow.name } : null,
      next_dates, // r9 mobile
      next_moves, crm_waiting, // journey
      preset, presets: Object.entries(boards.BOARD_PRESETS).map(([key, p]) => ({ key, label: p.label })), board_filters: filters, other_status_jobs: other.map(j => j.id),
      category_labels: bv.STAGE_CATEGORY_LABELS, // RX-w1-08
    },
  };
  {
    const [docStates, owners, taskSums, resources, members] = await Promise.all([fx.docStatesByJob(s).catch(() => ({})), fx.ownerNames(s).catch(() => new Map()), fx.taskSummariesByJob(s, today0).catch(() => ({})), layout === 'list' ? fx.resourcesByJob(s).catch(() => ({})) : {}, boardMembers(s)]);
    const moneyOk = await team.can(s, 'money.view'); const editOk = await team.can(s, 'jobs.edit');
    const titleMode = (await getProfile(s.workspaceId).catch(() => ({}))).job_card_title || 'job'; // Roofr L5 (RX-w6-48)
    const chips = Object.fromEntries(jobs.map(j => [j.id, bv.cardChips(j, { docs: docStates[j.id] || {}, owners, titleMode, tr })]));
    const ctxList = { now: new Date(), hideMoney: !moneyOk, owners, workflow: workflow ? workflow.name : '', tasks: taskSums, docs: docStates, labels: o.labels_by_job || {}, tr };
    const savedCols = (await fx.loadSavedState(s, 'list').catch(() => null))?.columns;
    const columns = bv.listColumnsOf(qy.columns || savedCols || bv.DEFAULT_LIST_COLUMNS);
    const leadSources = [...new Set(o.jobs.map(j => String(j.lead_source || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    if (editOk) vm.head.actions.push({ label: 'New job', href: '#new-job', primary: true });
    Object.assign(vm.extra, {
      layout, view_state: viewState, view_summary: bv.viewSummary(viewState), view_saved: !!savedView && !hasView, sorts: bv.SORTS, updated_presets: bv.UPDATED_PRESETS, close_presets: bv.CLOSE_PRESETS, creation_sources: bv.CREATION_SOURCES,
      lead_sources: leadSources, members, card_chips: chips, task_summaries: taskSums, unassigned_key: bv.UNASSIGNED,
      list_columns: bv.LIST_COLUMNS.map(c => ({ key: c.key, label: c.label, sort: c.sort || '' })), list_selected: columns,
      list_grid: layout === 'list' ? bv.listGrid(jobs, columns, ctxList) : null,
      row_actions: layout === 'list' ? Object.fromEntries(jobs.map(j => [j.id, bv.rowActions(j, { projectId: s.projectId, perms: { jobs_edit: editOk }, resources: resources[j.id] || {} })])) : null,
      next_sort: Object.fromEntries(bv.LIST_COLUMNS.filter(c => c.sort).map(c => [c.sort, bv.nextSort(viewState.sort, c.sort)])),
      view_qs: filterParams,
      board_url: boardHref(layout),
    });
  }
  const back = ['create', 'create-from-template'].includes(done.action) && done.result
    ? backTo(ctx, '/field/job', { job: String(done.result.id) })
    : boardHref(layout, { saved: done.action || '1' });
  return finish(vm, done, done.action ? back : null);
}, { cost: 'local' });

registerTool('field/job', async (ctx) => {
  if (!ctx.project) return noProject;
  const s0 = scopeOf(ctx);
  if (ctx.req.method === 'GET' && String(ctx.req.query.pick || '') === 'customers') {
    if (!(await team.can(s0, 'jobs.edit'))) return team.denied('jobs.edit', 'Choosing a customer');
    return { state: 'ok', view: 'field-job', source: source('RankHub CRM contacts'), extra: { customers: await field.searchJobCustomers(s0, ctx.req.query.q || '') } };
  }
  const done = await perform(ctx, {
    'update': g('jobs.edit', priced((b, s) => field.updateJob(s, b), false)), // guards: field-permissions-enforce
    'change-customer': g('jobs.edit', (b, s) => field.changeCustomer(s, b)), // Dec 20, 2026: dedicated reassignment (target required, same person refused, audit note written)
    'move': g('jobs.edit', (b, s) => field.moveJob(s, b)), // same move as the board: expected status, Job Log, sheet, notify
    'add-blocker': g('jobs.edit', (b, s) => blockers.addBlockingTask(s, { fieldJobId: b.job_id, title: b.title, blocksStage: b.blocks_stage, taskId: b.task_id })),
    'complete-blocker': g('jobs.edit', (b, s) => blockers.completeBlockingTask(s, b.blocker_id, b.job_id)),
    'waive-blocker': g('jobs.edit', (b, s) => blockers.waiveBlockingTask(s, b.blocker_id, b.reason, b.job_id)),
    'archive': g('jobs.edit', (b, s) => field.archiveJob(s, b)),
    'add-bid': g('money.edit', (b, s) => field.addBid(s, b)),
    'pick-bid': g('money.edit', (b, s) => field.pickBid(s, b)),
    'add-cost': g('money.edit', (b, s) => field.addCost(s, b)),
    'add-ap': g('money.edit', (b, s) => field.addAp(s, { ...b, source: 'app' })), // Books PR 5: source is never client-set (approval policy)
    'mark-paid': g('money.edit', (b, s) => field.markApPaid(s, b)), // r11-jobs BUG-025
    'mark-unpaid': g('money.edit', (b, s) => field.markApPaid(s, { ...b, unpaid: '1' })),
    'mark-ar-paid': g('money.edit', (b, s) => field.markArPaid(s, b)),
    'mark-ar-unpaid': g('money.edit', (b, s) => field.markArPaid(s, { ...b, unpaid: '1' })),
    'add-ar': g('money.edit', (b, s) => field.addAr(s, b)),
    'add-note': g('jobs.edit', (b, s) => field.addNote(s, b)),
    'set-details': g('jobs.edit', (b, s) => fx.setJobDetails(s, b)), 'apply-value': g('jobs.edit', g('money.edit', (b, s) => fx.applyValueSuggestion(s, b), 'Applying a proposal value to a job')), // lane E: close date, name, owner (326); proposal value
    'remove-line': g('money.edit', (b, s) => field.removeLine(s, b)),
    'edit-line': g('money.edit', (b, s) => field.editLine(s, b)), // Books Alerts (2026-10-08): edit an A/R, Job Costing or A/P line
    'draft-from-unbilled': g('money.edit', async (b, s) => { await team.requirePerm(s, 'money.view', 'Creating an invoice from Field work'); return fieldBillables.draftInvoiceFromUnbilled(s, b); }),
    'add-checklist': g('jobs.edit', (b, s) => field.addChecklistToJob(s, b)),
    'toggle-item': g('jobs.view', (b, s) => field.setChecklistItemDone(s, b)), // crews check items off with jobs.view
    'add-item': g('jobs.edit', (b, s) => field.addChecklistItem(s, b)),
    'note-item': g('jobs.view', (b, s) => field.noteChecklistItem(s, b)),
    'remove-item': g('jobs.edit', (b, s) => field.removeChecklistItem(s, b)),
    'reorder-items': g('jobs.edit', (b, s) => field.reorderChecklistItems(s, b)), // OSS track: SortableJS drag on the Checklists tab
    'remove-checklist': g('jobs.edit', (b, s) => field.removeChecklist(s, b)),
    'start-timer': timer((b, s) => field.startTimer(s, b)), // time.edit, or my own worker
    'stop-timer': timer((b, s) => field.stopTimer(s, b)),
    'add-time': g('time.edit', (b, s) => field.addTimeEntry(s, b)),
    'remove-time': g('time.edit', (b, s) => field.removeTimeEntry(s, b)),
    'update-time': g('time.edit', (b, s) => field.updateTimeEntry(s, b)), // r11-jobs BUG-024: missed punch
    // jobs-org (095)
    'set-pin': g('jobs.edit', (b, s) => org.setJobLocation(s, b)), // r11-jobs BQ-31 ('set-location' is the office location, jn109): pin-drop / use my location
    'set-labels': g('jobs.edit', (b, s) => org.setJobLabels(s, b)), 'toggle-label': g('jobs.edit', (b, s) => org.toggleJobLabel(s, b)), 'star': g('jobs.edit', (b, s) => org.setStar(s, b)),
    'set-custom-values': g('jobs.edit', (b, s) => org.setCustomValues(s, b)), 'merge': g('jobs.edit', g('money.edit', (b, s) => org.mergeJobs(s, b), 'Merging jobs (it moves money lines)')),
    'trash': g('jobs.edit', (b, s) => org.trashJob(s, b)), 'restore': g('jobs.edit', (b, s) => org.restoreJob(s, b)), 'purge': g('jobs.edit', (b, s) => org.purgeJob(s, b)),
    'add-to-group': g('jobs.edit', (b, s) => org.addJobToGroup(s, b)), 'remove-from-group': g('jobs.edit', (b, s) => org.removeJobFromGroup(s, b)),
    ...docs.jobActions(ctx), // documents lane (2026-10-04): upload/rename/move/access/archive/generate/folders
    'set-value': g('jobs.view', (b, s) => extras.setChecklistItemValue(s, b)), // 097; filling an item in is checking it off
  });
  const s = scopeOf(ctx); const qy = ctx.req.query;
  const tr = translator(ctx.req?.lang); // i18n-es-residual: money KPI labels/subs below render raw in kpis.ejs
  const tab = TABS.includes(qy.tab) ? qy.tab : 'overview';
  if (done.action === 'archive' && !done.statusCode) return finish({ state: 'ok', view: 'field-job', extra: {} }, done, backTo(ctx, '/field/board'));
  if (['trash', 'purge'].includes(done.action) && !done.statusCode) return finish({ state: 'ok', view: 'field-job', extra: {} }, done, backTo(ctx, done.action === 'purge' ? '/field/trash' : '/field/board')); // jobs-org (095)
  const jobId = Number(qy.job || qy.job_id || done.result?.job_id || 0) || null;
  if (!jobId) {
    return finish({ state: 'ok', view: 'field-job', source: source('RankHub jobs (own records)'), extra: { record: null, recent: (await field.listJobs(s, {})).slice(0, 50) } }, done, null);
  }
  let record;
  try { record = await field.readJob(s, jobId); }
  catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  const t = record.totals;
  const templates = tab === 'checklists' ? await field.listTemplates(s) : [];
  const workers = tab === 'time' ? await field.listWorkers(s) : [];
  const unbilled = tab === 'estimates' && await team.can(s, 'money.view') ? await fieldBillables.unbilledForJob(s, jobId) : null;
  const jobOrg = await org.jobOrg(s, record.job); // jobs-org (095)
  const timeline = tab === 'timeline' ? org.timelineOf(record.log) : []; // jobs-org (095)
  const documents = await docs.jobTabData(ctx, jobId, tab === 'documents'); // documents lane (2026-10-04): count for the tab label, full data on the tab
  // 104: the job's workflow statuses (hidden ones stay valid targets) and every workflow for the overview select.
  const allStatuses = await field.listStatuses(s);
  const jobStatuses = allStatuses.filter(st => record.job.workflow_id == null || Number(st.workflow_id) === Number(record.job.workflow_id));
  const statusLabels = jobStatuses.length ? jobStatuses.map(st => st.label) : field.STATUSES;
  const workflows = (await boards.listWorkflows(s)).map(w => ({ id: w.id, name: w.name, is_default: w.is_default }));
  const photosTab = tab === 'photos' ? await photosView(s, { ...qy, job: String(jobId) }) : null; // lane 3
  const journey = await stepperForJob(s, record.job); // journey Task 11
  // Books Alerts (2026-10-08): ?edit=<line id> on the A/R, Job Costing or A/P tab opens that line's edit form.
  const editId = Number(qy.edit || 0) || null;
  let editLine = null;
  if (editId && ['ar', 'costing', 'ap'].includes(tab)) {
    const line = tab === 'costing' ? 'cost' : tab;
    const row = (tab === 'costing' ? record.costs : record[tab]).find(r => Number(r.id) === editId);
    editLine = row ? { line, id: editId, rev: field.lineRev(line, row), revision: Number(record.job.revision) } : { missing: editId };
  }
  const vm = {
    state: 'ok', view: 'field-job',
    target: record.job.job_code, // Field look (2026-10-31): the H1 reads "Job: <job code>", the Roofr job title
    kpis: [
      // The same numbers as this job's Job Profit row (field.jobMoney, BUG-010).
      // i18n-es-residual: labels + sublabels translate at build time (kpis.ejs renders them raw).
      { label: tr('Price'), value: usd(t.money.price_cents), sub: tr({ bid: 'picked bid option', job: 'Repair Price', ar: 'A/R total' }[t.money.price_source] || 'no price yet') },
      { label: tr('Received'), value: usd(t.money.received_cents), sub: tr('A/R and invoice payments') },
      { label: tr('Total cost'), value: usd(t.money.total_cost_cents), sub: tr('job costing + A/P') },
      { label: tr('Gross profit'), value: usd(t.money.gross_profit_cents), sub: t.money.margin_pct == null ? tr('price - total cost') : tr('{pct}% margin', { pct: t.money.margin_pct }) },
      { label: tr('Outstanding'), value: usd(t.money.outstanding_cents), sub: t.money.sold ? tr('price - received') : tr('quote or canceled: owes nothing') },
      // r11-jobs BUG-019 / BUG-017
      { label: tr('Contract value'), value: usd(t.money.contract_cents), sub: t.money.co_cents ? tr('price {sign} {amount} signed change orders', { sign: t.money.co_cents > 0 ? '+' : '-', amount: usd(Math.abs(t.money.co_cents)) }) : tr('price; no signed change orders') },
      { label: tr('GP after labor'), value: usd(t.money.gross_profit_after_labor_cents), sub: t.money.negative_margin ? tr('losing money') : tr('gross profit - {amount} tracked labor', { amount: usd(t.money.labor_cost_cents) }) },
    ],
    source: source('RankHub jobs (own records)'),
    // 097: ?format=csv&table=0 exports this job's checklists (Job ID, checklist, item, kind, done, by, when, value, note).
    tables: [{ title: 'Checklist items', columns: extras.CHECKLIST_CSV_COLUMNS, rows: extras.checklistCsvRows(record.checklists.map(c => ({ ...c, job_code: record.job.job_code }))), rowActions: false }],
    extra: { record, tab, blockingTasks: tab === 'overview' ? await blockers.listBlockingTasksForJob(s, jobId) : [], tabs: TABS, statuses: statusLabels, status_rows: jobStatuses, workflows, types: field.TYPES, templates, stages: field.PHOTO_STAGES, workers, today: field.businessDay().date, kinds: extras.ITEM_KINDS, whens: extras.CONDITION_WHENS, org: jobOrg, timeline, is_owner: ctx.user.role === 'owner', documents /* documents lane */, photos: photosTab /* lane 3 */, journey, edit_line: editLine }, // jobs-org (095): org, timeline, is_owner; 104: statuses per workflow, workflows
  };
  vm.extra.unbilled = unbilled;
  // F1/B2: the job's notebook notes belong on the job record — the Overview shows the same
  // notebook the Notes tab writes, so a saved note is findable without opening the Notes app.
  if (tab === 'overview') {
    try { vm.extra.notebook_notes = await jobNotebookNotes({ workspaceId: s.workspaceId, userId: s.userId, projectId: s.projectId, jobId, restricted: !(await team.can(s, 'money.view')), limit: 5 }); }
    catch { vm.extra.notebook_notes = { notes: [], total: 0 }; }
    vm.extra.job_calls = await jobCalls(s, jobId).catch(() => []); // F1/B18: calls linked to this job
  }
  if (tab === 'estimates' && await team.can(s, 'money.view')) vm.extra.field_estimates = (await estimating.listEstimates(s, { job_id: jobId })).map(e => ({ id: e.id, name: e.name, kind: e.kind, status: e.status, rcv_cents: e.totals?.rcv_cents ?? null }));
  {
    // lane E (RX-w1-26, 29, 30, 34, 35, 39, 42, 44, 45, 54, 56): header, value suggestion, measurement summary, activity filter, file filter, New menu.
    const job = record.job; const canEdit = await team.can(s, 'jobs.edit'); const moneyOk = await team.can(s, 'money.view'); const docsOk = (await team.can(s, 'documents.view')) && (await team.can(s, 'documents.edit'));
    const members = await boardMembers(s);
    const proposalDocs = moneyOk && tab === 'overview' ? await boards.documentsForJob(s, jobId).catch(() => []) : [];
    // Roofr L4 (RX-w1-36): proposal cards with a kebab menu. Same list query as the Proposals page (assigned-only scoping included).
    const moneyEdit = moneyOk && tab === 'overview' ? await team.can(s, 'money.edit') : false;
    const proposalCard = moneyOk && tab === 'overview' ? await proposalLists.listPage(s, { job: String(jobId) }).then(pg => {
      const menuJob = { id: Number(jobId), status: job.status, trashed: !!job.deleted_at };
      return { job: menuJob, cards: pg.cards.slice(0, 20).map(c => ({ ...c, items: proposalMenuItems(c, { pid: s.projectId, job: menuJob, perms: { jobs_edit: canEdit, money_edit: moneyEdit }, statuses: jobStatuses }) })), more: pg.cards.length > 20 };
    }).catch(() => null) : null;
    const logGroups = jd.logGroupsOf(qy.logf);
    const projectedDocs = moneyOk && tab === 'costing' ? jd.projectedFromProposals(await boards.documentsForJob(s, jobId).catch(() => [])) : null;
    Object.assign(vm.extra, {
      job_header: jd.headerOf(job), copy_items: jd.copyItems(job), directions: jd.directionsLinks(job.address), created_via: bv.createdVia(job),
      new_menu: jd.jobNewMenu(s.projectId, jobId, { jobs_edit: canEdit, money_edit: moneyOk && canEdit, documents_edit: docsOk, messages: jobCompose.newMenuItems({ projectId: s.projectId, jobId, canSend: can(ctx.req.auth, 'write'), texting: jobCompose.smsOn() }) }),
      members, close_date: bv.isoDay(job.close_date), owner_user_id: job.owner_user_id == null ? '' : String(job.owner_user_id),
      value_suggestion: moneyOk && canEdit && tab === 'overview' ? jd.valueSuggestion(job, proposalDocs) : null,
      proposal_card: proposalCard,
      quoteChangeRequests: moneyOk && tab === 'overview' ? await listOpenChangeRequestsForJob(s, jobId) : [],
      projected: projectedDocs ? { ...projectedDocs, ...jd.projectedVsActual({ projected_cents: projectedDocs.projected_cents, actual_cents: t.money.total_cost_cents }) } : null,
      measure_summary: tab === 'overview' ? await fx.measurementSummaryFor(s, jobId).catch(() => null) : null,
      job_loans: tab === 'overview' ? await (async () => { try { const { listJobLoans } = await import('../field/jn-loan-tracker.js'); return await listJobLoans(s, jobId); } catch { return []; } })() : [],
      log_groups: jd.LOG_GROUPS, log_selected: logGroups, log_counts: jd.logGroupCounts(record.log || []), log_filtered: jd.filterLog(record.log || [], logGroups),
      file_types: jd.FILE_TYPES, file_sorts: jd.FILE_SORTS, file_filter: { type: qy.ftype || '', q: qy.fq || '', sort: qy.fsort || 'date_desc' },
      note_max: jd.NOTE_MAX,
    });
    if (tab === 'documents' && documents.documents) documents.documents = jd.filterFiles(documents.documents, { type: qy.ftype, q: qy.fq, sort: qy.fsort });
  }
  const back = done.action === 'draft-from-unbilled' && done.result?.document_id
    ? `/field/payments?project=${ctx.project.id}&tab=invoices&doc=${done.result.document_id}`
    : backTo(ctx, '/field/job', { job: String(jobId), tab });
  return finish(vm, done, done.action ? back : null);
}, { cost: 'local' });

registerTool('field/customers', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx); const qy = ctx.req.query;
  // BUG-016: KPIs from COUNT(*) (the list stops at 500); ?sort=last_job|paid|name&dir=. Sorting by payments needs money.view.
  let sort = field.CUSTOMER_SORTS.includes(qy.sort) ? qy.sort : 'last_job';
  if (sort === 'paid' && !(await team.can(s, 'money.view'))) sort = 'last_job';
  const dir = qy.dir === 'asc' || qy.dir === 'desc' ? qy.dir : '';
  const [customers, counted] = await Promise.all([field.listCustomers(s, { search: qy.search || '', sort, dir }), field.countCustomers(s, { search: qy.search || '' })]);
  return {
    state: 'ok', view: 'field-customers',
    kpis: [{ label: 'Customers', value: counted.count, sub: counted.count > customers.length ? `showing the first ${customers.length}` : undefined }, { label: 'With jobs', value: counted.with_jobs }],
    source: source('RankHub CRM contacts + jobs'),
    extra: { customers, search: qy.search || '', sort, dir, sorts: field.CUSTOMER_SORTS, total: counted.count, shown: customers.length },
  };
}, { cost: 'local' });

// Checklist templates (reusable step lists) plus every checklist currently on a job. Writes are template-only;
// a job's checklist is edited on its Job page.
registerTool('field/checklists', async (ctx) => {
  if (!ctx.project) return noProject;
  const done = await perform(ctx, {
    'create-template': g('jobs.edit', (b, s) => field.createTemplate(s, b)),
    'update-template': g('jobs.edit', (b, s) => field.updateTemplate(s, b)),
    'archive-template': g('jobs.edit', (b, s) => field.archiveTemplate(s, b)),
    'restore-template': g('jobs.edit', (b, s) => field.archiveTemplate(s, { ...b, restore: true })),
    'seed-starters': g('jobs.edit', (b, s) => field.seedStarterTemplates(s)),
    'share-template': g('jobs.edit', (b, s) => extras.setTemplateShared(s, b)), // 097
    'public-template': g('jobs.edit', (b, s) => extras.setTemplatePublic(s, b)), // 522: community library publish/unpublish
    'copy-public-template': g('jobs.edit', (b, s) => extras.copyPublicTemplate(s, b)), // 522: copy a community template into this project
    'draft-ai': g('jobs.edit', (b, s) => extras.draftTemplateWithAI(s, b)), // 097: returns a draft, saves nothing
  });
  const s = scopeOf(ctx); const qy = ctx.req.query;
  const archived = qy.archived === '1';
  let templates; let jobChecklists;
  try { [templates, jobChecklists] = await Promise.all([field.listTemplates(s, { archived, scope: qy.scope }), field.listJobChecklists(s)]); }
  catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  let editing = null;
  if (qy.template && !done.action) {
    try { editing = await field.readTemplate(s, qy.template); }
    catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  }
  const items = jobChecklists.flatMap(c => c.items);
  const vm = {
    state: 'ok', view: 'field-checklists',
    kpis: [
      { label: 'Templates', value: templates.length },
      { label: 'Checklists on jobs', value: jobChecklists.length },
      { label: 'Items left', value: items.filter(i => !Number(i.done)).length },
    ],
    source: source('RankHub checklists (own records)'),
    // 097: ?format=csv&table=0 exports every checklist on a live job in the project.
    tables: [{ title: 'Checklist items', columns: extras.CHECKLIST_CSV_COLUMNS, rows: extras.checklistCsvRows(jobChecklists), rowActions: false }],
    extra: {
      templates, archived, editing, job_checklists: jobChecklists, stages: field.PHOTO_STAGES, starters: field.STARTER_TEMPLATES.map(t => t.name),
      community: await extras.listPublicTemplates(s).catch(() => []),
      scope: extras.scopeOf(qy.scope), scopes: extras.TEMPLATE_SCOPES, kinds: extras.ITEM_KINDS, whens: extras.CONDITION_WHENS, ai: extras.aiState(),
      draft: done.action === 'draft-ai' && !done.statusCode ? done.result : null, // never saved: the user edits and presses Create
    },
  };
  const back = { ...(archived ? { archived: '1' } : {}), ...(qy.scope && qy.scope !== 'all' ? { scope: String(qy.scope) } : {}) };
  return finish(vm, done, done.action && done.action !== 'draft-ai' ? backTo(ctx, '/field/checklists', back) : null);
}, { cost: 'local' });

// Timesheets: the week (Mon-Sun, Eastern) per worker per day, the week's entries, and the workers list (add, rate,
// deactivate, restore). Time entries themselves are started, stopped, typed and removed on the Job page's Time tab.
// ?format=csv&table=0 exports the week's entries: worker name and Job ID only, no customer data.
registerTool('field/timesheets', async (ctx) => {
  if (!ctx.project) return noProject;
  const done = await perform(ctx, {
    'add-worker': g('time.edit', (b, s) => field.createWorker(s, b)),
    'update-worker': g('time.edit', (b, s) => field.updateWorker(s, b)),
    'deactivate-worker': g('time.edit', (b, s) => field.deactivateWorker(s, b)),
    'restore-worker': g('time.edit', (b, s) => field.restoreWorker(s, b)),
    // 097: in-app reminders (clock out, forgot to clock in, submit the week). Never an email or a text.
    'add-reminder': g('time.edit', (b, s) => timeReport.createReminder(s, b)),
    'update-reminder': g('time.edit', (b, s) => timeReport.updateReminder(s, b)),
    'remove-reminder': g('time.edit', (b, s) => timeReport.removeReminder(s, b)),
    'mark-notices': (b, s) => timeReport.markNoticesRead(s, b),
    // r11-jobs BUG-024: approving locks a week; a crew (time.edit without jobs.edit) cannot approve its own time.
    'approve-week': g('time.edit', g('jobs.edit', (b, s) => field.approveWeek(s, b), 'Approving a week')),
    'reopen-week': g('time.edit', g('jobs.edit', (b, s) => field.reopenWeek(s, b), 'Reopening a week')),
    'update-time': g('time.edit', (b, s) => field.updateTimeEntry(s, b)),
  });
  const s = scopeOf(ctx); const qy = ctx.req.query;
  const filters = { week: qy.week || '', worker_id: qy.worker || '', job_id: qy.job || '' };
  let sheet;
  try { sheet = await field.timesheetWeek(s, filters); }
  catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  const [workers, jobs, reminders, notices, approval] = await Promise.all([field.listWorkers(s, { all: true }), field.listJobs(s, {}), timeReport.listReminders(s), timeReport.listNotices(s, { limit: 30 }), field.weekApproval(s, sheet.week.start)]);
  const t = sheet.totals;
  const vm = {
    state: 'ok', view: 'field-timesheets',
    kpis: [
      { label: 'Hours this week', value: t.hours_label },
      { label: 'Labor cost', value: usd(t.cost_cents), sub: t.unrated_minutes ? `${field.hoursLabel(t.unrated_minutes)} without a rate` : undefined },
      { label: 'Workers', value: t.workers },
      { label: 'Jobs', value: t.jobs },
      { label: 'Running timers', value: t.running },
    ],
    source: source('RankHub time entries (own records)'),
    tables: [{ title: 'Week entries', columns: field.TIMESHEET_CSV_COLUMNS, rows: field.timesheetCsvRows(sheet.entries), rowActions: false }],
    extra: {
      week: sheet.week, rows: sheet.workers, entries: sheet.entries, totals: t, worker: filters.worker_id, job: filters.job_id,
      workers, jobs: jobs.map(j => ({ id: j.id, job_code: j.job_code, status: j.status })), today: field.businessDay().date,
      // 097
      reminders, notices, unread_notices: notices.filter(n => !n.read).length, reminder_kinds: timeReport.REMINDER_KINDS, reminder_labels: timeReport.REMINDER_LABELS, days: timeReport.DAYS,
      approval: approval ? { week_start: field.fmtDate(approval.week_start), approved_by: approval.approved_by_name || approval.approved_by_email || '', approved_at: approval.approved_at, note: approval.note } : null, // BUG-024
    },
  };
  const back = { ...(filters.week ? { week: filters.week } : {}), ...(filters.worker_id ? { worker: filters.worker_id } : {}), ...(filters.job_id ? { job: filters.job_id } : {}) };
  return finish(vm, done, done.action ? backTo(ctx, '/field/timesheets', back) : null);
}, { cost: 'local' });

registerTool('field/receivables', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx);
  const perms = await team.permFlags(s);
  const { serveOpenItems } = await import('./books.js');
  return serveOpenItems(ctx, { side: 'ar', base: '/field/receivables', perms, scope: s });
}, { cost: 'local' });
registerTool('field/payables', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx);
  const perms = await team.permFlags(s);
  const { serveOpenItems } = await import('./books.js');
  return serveOpenItems(ctx, { side: 'ap', base: '/field/payables', perms, scope: s });
}, { cost: 'local' });

registerTool('field/expenses', async (ctx) => {
  if (!ctx.project) return noProject;
  // Books entry edit (2026-10-08): Remove deletes the expense and reverses its Books entry (money.edit).
  const done = await perform(ctx, { 'remove-expense': g('money.edit', (b, s) => field.removeCompanyExpense(s, b)) });
  const s = scopeOf(ctx); const qy = urlQuery(ctx);
  const list = await field.listCompanyExpenses(s, { search: qy.search || '' });
  const canEdit = await team.can(s, 'money.edit');
  return finish({
    state: 'ok', view: 'field-expenses',
    kpis: [{ label: 'Company expenses', value: list.count }, { label: 'Total', value: usd(list.total_cents) }],
    source: source('RankHub company expenses (own records)'),
    extra: { expenses: list.rows, count: list.count, total_cents: list.total_cents, search: qy.search || '', can_edit: canEdit },
  }, done, backTo(ctx, '/field/expenses', qy.search ? { search: String(qy.search) } : {}));
}, { cost: 'local' });

// Read-only report. ?status= filters one column, ?search= matches Job ID or customer, ?archived=1 adds archived jobs,
// ?sort=<field.PROFIT_SORTS>&dir=asc|desc orders the rows (default: margin ascending, so the thinnest jobs come first).
registerTool('field/profit', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx); const qy = ctx.req.query;
  const filters = { search: qy.search || '', status: qy.status || '', archived: qy.archived === '1', sort: qy.sort || 'margin', dir: qy.dir === 'desc' ? 'desc' : 'asc' };
  // Advanced filters: period on a job date (week, month, quarter, year, custom), type, rep, crew, lead source, company,
  // profit band and price range. The tiles below add up the filtered jobs.
  for (const k of ['period', 'date_field', 'from', 'to', 'type', 'sales_rep', 'crew', 'lead_source', 'company', 'profit', 'min_price', 'max_price']) filters[k] = String(qy[k] ?? '').slice(0, 120);
  let report;
  try { report = await field.jobProfit(s, filters); }
  catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  const t = report.totals;
  const company = await field.listCompanyExpenses(s, {});
  const pct = v => (v == null ? '—' : `${v.toFixed(1)}%`);
  return {
    state: 'ok', view: 'field-profit',
    kpis: [
      { label: 'Jobs', value: t.jobs, sub: t.needs_price ? `${t.needs_price} need a price` : undefined },
      { label: 'Total price', value: usd(t.price_cents) },
      { label: 'Total cost', value: usd(t.total_cost_cents) },
      { label: 'Gross profit', value: usd(t.gross_profit_cents) },
      { label: 'GP after labor', value: usd(t.gross_profit_after_labor_cents), sub: t.negative_jobs ? `${t.negative_jobs} job${t.negative_jobs === 1 ? '' : 's'} losing money` : `after ${usd(t.labor_cost_cents)} tracked labor` },
      { label: 'Blended margin', value: pct(t.margin_pct) },
      { label: 'Contract after COs', value: usd(t.contract_cents), sub: t.co_cents ? `${usd(t.co_cents)} in signed change orders` : undefined },
      // Live check 10/12: price minus received is contract money still to collect, not billed A/R (that is /field/receivables).
      { label: 'Left to collect (contract)', value: usd(t.outstanding_cents), sub: 'price minus received; billed A/R is on Receivables' },
    ],
    source: source('RankHub jobs (own records)'),
    extra: {
      ...filters, jobs: report.rows, totals: t, sort: report.sort, dir: report.dir, sorts: field.PROFIT_SORTS, statuses: field.STATUSES,
      periods: field.PROFIT_PERIODS, date_fields: field.PROFIT_DATE_FIELDS, bands: field.PROFIT_BANDS, range: report.range,
      company_expenses: { count: company.count, total_cents: company.total_cents },
    },
  };
}, { cost: 'local' });

registerTool('field/import', async (ctx) => {
  if (!ctx.project) return noProject;
  const done = await perform(ctx, { 'preview': g('money.edit', (b, s) => previewSheetImport(s, b), 'The Import Sheet'), 'apply': g('money.edit', (b, s) => applySheetImport(s, b), 'The Import Sheet') }); // field-permissions-enforce: every tab writes money
  const vm = {
    state: 'ok', view: 'field-import',
    source: source('Pasted CSV from the Roofing Books'),
    extra: { report: done.result || null, tab: ctx.req.query.tab || 'customers', csv: done.action === 'preview' ? String(ctx.req.query.csv || '') : '' },
  };
  return finish(vm, done, null);
}, { cost: 'local' });

// ---- jobs-org (095): Organize (labels, groups, job templates, custom fields), Job Map, Trash ----
const ORG_TABS = ['labels', 'groups', 'templates', 'fields'];
registerTool('field/organize', async (ctx) => {
  if (!ctx.project) return noProject;
  const done = await perform(ctx, {
    'create-label': g('jobs.edit', (b, s) => org.createLabel(s, b)), 'update-label': g('jobs.edit', (b, s) => org.updateLabel(s, b)), 'delete-label': g('jobs.edit', (b, s) => org.deleteLabel(s, b)),
    'create-group': g('jobs.edit', (b, s) => org.createGroup(s, b)), 'update-group': g('jobs.edit', (b, s) => org.updateGroup(s, b)), 'delete-group': g('jobs.edit', (b, s) => org.deleteGroup(s, b)),
    'add-to-group': g('jobs.edit', (b, s) => org.addJobToGroup(s, b)), 'remove-from-group': g('jobs.edit', (b, s) => org.removeJobFromGroup(s, b)),
    'create-job-template': g('jobs.edit', (b, s) => org.createJobTemplate(s, b)), 'update-job-template': g('jobs.edit', (b, s) => org.updateJobTemplate(s, b)),
    'archive-job-template': g('jobs.edit', (b, s) => org.archiveJobTemplate(s, b)), 'restore-job-template': g('jobs.edit', (b, s) => org.archiveJobTemplate(s, { ...b, restore: true })),
    'create-field': g('jobs.edit', (b, s) => org.createCustomField(s, b)), 'update-field': g('jobs.edit', (b, s) => org.updateCustomField(s, b)),
    'archive-field': g('jobs.edit', (b, s) => org.archiveCustomField(s, b)), 'restore-field': g('jobs.edit', (b, s) => org.archiveCustomField(s, { ...b, restore: true })),
  });
  const s = scopeOf(ctx); const qy = ctx.req.query;
  const tab = ORG_TABS.includes(qy.tab) ? qy.tab : 'labels';
  const archived = qy.archived === '1';
  let data;
  try {
    const jobs = await field.listJobs(s, {});
    const [labels, groups, templates, fields, checklistTemplates] = await Promise.all([
      org.listLabels(s), org.listGroups(s, { jobs }), org.listJobTemplates(s, { archived }), org.listCustomFields(s, { archived }), field.listTemplates(s),
    ]);
    const group = tab === 'groups' && qy.group && !done.action ? await org.groupJobs(s, qy.group, { jobs }) : null;
    const template = tab === 'templates' && qy.template && !done.action ? await org.readJobTemplate(s, qy.template) : null;
    data = { labels, groups, templates, fields, checklist_templates: checklistTemplates, group, template, jobs: jobs.map(j => ({ id: j.id, job_code: j.job_code, status: j.status, customer_name: j.customer_name || '', address: j.address })) };
  } catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  const vm = {
    state: 'ok', view: 'field-organize',
    kpis: [
      { label: 'Labels', value: data.labels.length },
      { label: 'Groups', value: data.groups.length, sub: `${data.groups.filter(g => g.kind === 'smart').length} smart` },
      { label: 'Job templates', value: data.templates.length },
      { label: 'Custom fields', value: data.fields.length, sub: `${data.fields.filter(f => f.show_on_card).length} on cards` },
    ],
    source: source('RankHub jobs (own records)'),
    extra: { ...data, tab, tabs: ORG_TABS, archived, statuses: field.STATUSES, types: field.TYPES, field_kinds: org.FIELD_KINDS, group_kinds: org.GROUP_KINDS, default_color: org.DEFAULT_LABEL_COLOR },
  };
  const back = { tab, ...(archived ? { archived: '1' } : {}), ...(qy.group && done.action !== 'delete-group' ? { group: String(qy.group) } : {}) };
  return finish(vm, done, done.action ? backTo(ctx, '/field/organize', back) : null);
}, { cost: 'local' });

// Leaflet + OpenStreetMap tiles in the browser; pins are the jobs that hold lat/lng. Geocoding runs up to GEOCODE_PER_VIEW
// jobs per page view when org.geocodeEnabled(): on by default once GOOGLE_MAPS_API_KEY is set (Google Geocoding, a paid
// call per lookup: the page shows the per-lookup price and what this view spent), or with GEOCODE_ENABLED=1 and no key
// (OpenStreetMap Nominatim, free, 1 request per second). GEOCODE_ENABLED=0 turns it off; the page then says so.
registerTool('field/map', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx);
  // Live check 10/12: an API/MCP read without "run": true never spends. ctx.noSpend is set only by the API
  // (src/api/tools.js); a paid geocoder (Google) is then skipped and listed in spend.blocked. Free Nominatim still runs.
  const unitPrice = org.geocodePrice();
  const skipPaid = ctx.noSpend === true && unitPrice > 0 && org.geocodeEnabled();
  // F1/B22: a plain page load must not spend either — paid geocoding runs only when the
  // viewer presses Locate on the map (?geocode=1). The free provider is unaffected.
  const wantGeocode = String(ctx.req.query?.geocode || '') === '1';
  const holdPaid = !skipPaid && unitPrice > 0 && org.geocodeEnabled() && !wantGeocode;
  const data = await org.mapData(s, skipPaid || holdPaid ? { enabled: false } : {});
  const g = data.geocoding;
  if (holdPaid) { g.enabled = org.geocodeEnabled(); g.skipped = 'explicit_only'; }
  if (skipPaid) {
    g.skipped = 'run_false';
    if (g.pending > 0) ctx.refusePaid?.('google-geocoding', Math.round(Math.min(g.pending, org.GEOCODE_PER_VIEW) * unitPrice * 10000) / 10000);
  }
  const provider = org.geocodeProvider(); const unit = org.geocodePrice();
  const viewCost = Math.round(Number(g.attempted || 0) * unit * 10000) / 10000; // paid Google lookups this view made
  return {
    state: 'ok', view: 'field-map',
    kpis: [
      { label: 'Jobs on the map', value: data.pins.length },
      { label: 'Address, not located yet', value: data.unlocated, sub: g.skipped === 'explicit_only' ? (g.pending ? `${g.pending} to geocode; paid lookups run only when you press Locate` : undefined) : g.skipped ? (g.pending ? `${g.pending} to geocode; paid lookups need "run": true` : undefined) : g.enabled ? (g.pending ? `${g.pending} still to geocode; up to ${org.GEOCODE_PER_VIEW} per page view` : undefined) : 'geocoding is off' },
      { label: 'No address', value: data.no_address },
    ],
    source: { ...source(g.enabled ? `RankHub jobs + ${provider === 'google' ? 'Google Geocoding' : 'OpenStreetMap Nominatim geocoding'}` : 'RankHub jobs (own records); map tiles from OpenStreetMap'), cost: viewCost },
    extra: { ...data, per_view: org.GEOCODE_PER_VIEW, retry_days: org.GEOCODE_RETRY_DAYS, env_var: 'GEOCODE_ENABLED', provider, cost_per_lookup: unit, view_cost: viewCost, show_prices: showPrices(ctx.req?.auth), geocode_href: `/field/map?project=${ctx.project.id}&geocode=1` },
  };
}, { cost: 'local' });

registerTool('field/facility', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx);
  const done = await perform(ctx, {
    'seed-program': g('jobs.edit', (b, sc) => maint.seedFacilityProgramCards(sc)),
    'asset-save': g('jobs.edit', (b, sc) => maint.saveAsset(sc, b)),
    'asset-service-save': g('jobs.edit', (b, sc) => maint.addServiceRecord(sc, b)),
    'page-save': g('jobs.edit', (b, sc) => maint.saveFacilityPage(sc, b)),
    'page-settings-save': g('jobs.edit', (b, sc) => facSettings.saveFacilityPageSettings(sc, b)),
    'page-theme-reset': g('jobs.edit', (b, sc) => facSettings.resetFacilityPageSettings(sc)),
  }); // guards: field-permissions-enforce
  await maint.ensureFacilityMaintenanceJobs().catch(() => null); // keep the due-rule spawner queued while rules exist
  const [consoleVm, resolved, rawPage, properties] = await Promise.all([
    maint.facilityConsoleViewModel(s),
    facSettings.resolvedSettingsForScope(s),
    maint.facilityPageForScope(s),
    facSettings.facilityProperties(s),
  ]);
  const assetParam = Number(ctx.req?.query?.asset);
  const assetDetail = Number.isFinite(assetParam) && assetParam > 0 ? await maint.assetDetail(s, assetParam).catch(() => null) : null;
  const fceState = await fceService.getEditorState(s).catch(() => ({ enabled: false, rules: [], contacts: [], frequencies: [] })); // flag OFF: returns empty state, zero store reads
  const vm = {
    state: 'ok', view: 'field-facility',
    source: source('RankHub facility maintenance (own records)'),
    extra: {
      console: consoleVm,
      card_editor: fceState,
      asset_detail: assetDetail,
      settings: resolved.settings,
      page: rawPage ? { ...rawPage, elder_key_set: !!rawPage.elder_key_hash, volunteer_key_set: !!rawPage.volunteer_key_hash } : null,
      page_row: rawPage,
      properties,
      layouts: facSettings.FACILITY_LAYOUTS,
      default_theme: facSettings.DEFAULT_FACILITY_SETTINGS.theme,
      preview: null, // PR #774's DB-backed /facility/:slug page was not ported; the Beattyville host page + Pack G APIs stay the public surface
    },
  };
  return finish(vm, done, done.action ? backTo(ctx, '/field/facility') : null);
}, { cost: 'local' });

registerTool('field/trash', async (ctx) => {
  if (!ctx.project) return noProject;
  const done = await perform(ctx, { 'restore': g('jobs.edit', (b, s) => org.restoreJob(s, b)), 'purge': g('jobs.edit', (b, s) => org.purgeJob(s, b)) }); // guards: field-permissions-enforce
  const s = scopeOf(ctx);
  const jobs = await org.listTrash(s);
  const vm = {
    state: 'ok', view: 'field-trash',
    kpis: [{ label: 'In the trash', value: jobs.length }, { label: 'Merged into another job', value: jobs.filter(j => j.merged_into_id).length }],
    source: source('RankHub jobs (own records)'),
    extra: { jobs, is_owner: ctx.user.role === 'owner' },
  };
  return finish(vm, done, done.action ? backTo(ctx, '/field/trash') : null);
}, { cost: 'local' });

// Archived jobs (Dec 20, 2026): the restore surface bulk Archive was missing (audit pass B, C20).
// Same shape as Trash; archiving is reversible forever — no auto-delete here.
registerTool('field/archived', async (ctx) => {
  if (!ctx.project) return noProject;
  const done = await perform(ctx, { 'unarchive': g('jobs.edit', (b, s) => org.unarchiveJob(s, b)) });
  const s = scopeOf(ctx);
  const jobs = await org.listArchived(s);
  const vm = {
    state: 'ok', view: 'field-archived',
    kpis: [{ label: 'Archived', value: jobs.length }],
    source: source('RankHub jobs (own records)'),
    extra: { jobs },
  };
  return finish(vm, done, done.action ? backTo(ctx, '/field/archived') : null);
}, { cost: 'local' });
// ---- documents lane (2026-10-04): the project-level Documents page. Logic lives in src/field/documents.js. ----
registerTool('field/documents', ctx => docs.documentsPage(ctx), { cost: 'local' });
// ---- end documents lane ----
// ---- 097: Time report (read-only). ?from=&to= (default: this week and the three before), ?worker=, ?job=.
// Hours and labor cost by worker, by job and by week; ?format=csv&table=0|1|2 exports each. Worker names and Job IDs only.
registerTool('field/time-report', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx); const qy = ctx.req.query;
  let report;
  try { report = await timeReport.timeReport(s, { from: qy.from || '', to: qy.to || '', worker_id: qy.worker || '', job_id: qy.job || '' }); }
  catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  const [workers, jobs] = await Promise.all([field.listWorkers(s, { all: true }), field.listJobs(s, {})]);
  const t = report.totals;
  return {
    state: 'ok', view: 'field-time-report',
    kpis: [
      { label: 'Hours', value: t.hours_label, sub: `${report.range.from} to ${report.range.to}` },
      { label: 'Labor cost', value: usd(t.cost_cents), sub: t.unrated_minutes ? `${field.hoursLabel(t.unrated_minutes)} without a rate` : undefined },
      { label: 'Workers', value: t.workers },
      { label: 'Jobs', value: t.jobs },
      { label: 'Weeks', value: t.weeks },
    ],
    source: source('RankHub time entries (own records)'),
    tables: [
      { title: 'By worker', columns: timeReport.REPORT_WORKER_COLUMNS, rows: timeReport.reportCsvRows(report.by_worker), rowActions: false },
      { title: 'By job', columns: timeReport.REPORT_JOB_COLUMNS, rows: timeReport.reportCsvRows(report.by_job), rowActions: false },
      { title: 'By week', columns: timeReport.REPORT_WEEK_COLUMNS, rows: timeReport.reportCsvRows(report.by_week), rowActions: false },
    ],
    extra: {
      ...report, worker: qy.worker || '', job: qy.job || '', workers, jobs: jobs.map(j => ({ id: j.id, job_code: j.job_code, status: j.status })),
      note: 'Stopped entries whose Eastern start date is in the range. Running timers are not labor yet and are left out. Labor cost is minutes x the worker\'s current hourly rate; Job Costing is never changed by this report.',
    },
  };
}, { cost: 'local' });

// ---- field-users-roles (2026-10-04, migration 096) — appended block, keep it last in this file. ----
// Team page (/field/team) plus wrappers over the board, job, Job Profit and Company Expenses handlers registered
// above: a later registerTool for the same key wins, so nothing above changes. Logic: src/field/team.js.
import * as team from '../field/team.js';
import { getTool } from './registry.js';
Object.assign(DONE, {
  'seed-roles': 'Default roles added.', 'create-role': 'Role created.', 'update-role': 'Role saved.', 'delete-role': 'Role deleted.', 'set-role': 'Role assigned.', 'copy-permissions': 'Permissions copied.',
  'invite': 'Invitation link ready. Copy it now; it is shown once.', 'revoke-invite': 'Invitation revoked.', 'deactivate': 'Login deactivated (or, for a member from another workspace, removed from this one).', 'reactivate': 'Login reactivated.', 'remove-member': 'Removed from this workspace. The login still works in its own workspace.',
  'create-group': 'Group created.', 'delete-group': 'Group deleted.', 'add-group-member': 'Added to the group.', 'remove-group-member': 'Removed from the group.',
  'assign': 'Assigned.', 'unassign': 'Assignment removed.', 'add-collaborator': 'Collaborator added.', 'remove-collaborator': 'Collaborator removed.',
});
const wrapTool = (key, fn) => { const prev = getTool(key)?.handler; registerTool(key, ctx => fn(ctx, prev), { cost: 'local' }); };
// Re-enter the handler above as a plain GET for the same job after one of our actions ran, so its view model is
// built once, without the action reaching its own `perform`.
const asGet = (ctx, query) => ({ ...ctx, req: Object.create(ctx.req, { method: { value: 'GET' }, query: { value: query } }) });

registerTool('field/team', async (ctx) => {
  if (!ctx.project) return noProject;
  const done = await perform(ctx, {
    'seed-roles': (b, s) => team.seedDefaultRoles(s), 'create-role': (b, s) => team.createRole(s, b), 'update-role': (b, s) => team.updateRole(s, b), 'delete-role': (b, s) => team.deleteRole(s, b), 'set-role': (b, s) => team.setUserRole(s, b), 'copy-permissions': (b, s) => team.copyPermissions(s, b) /* W1.6 D-A1-128 */,
    'invite': (b, s) => team.inviteMember(s, b), 'revoke-invite': (b, s) => team.revokeInvitation(s, b), 'deactivate': (b, s) => team.deactivateUser(s, b), 'reactivate': (b, s) => team.reactivateUser(s, b), 'remove-member': (b, s) => team.removeFromWorkspace(s, b) /* 109 */,
    'create-group': (b, s) => team.createGroup(s, b), 'delete-group': (b, s) => team.deleteGroup(s, b), 'add-group-member': (b, s) => team.addGroupMember(s, b), 'remove-group-member': (b, s) => team.removeGroupMember(s, b),
  });
  const s = scopeOf(ctx); const qy = ctx.req.query;
  const tab = ['members', 'roles', 'groups'].includes(qy.tab) ? qy.tab : 'members';
  const [members, invitations, roles, groups, canAdmin] = await Promise.all([team.listMembers(s), team.listInvitations(s), team.listRoles(s), team.listGroups(s), team.can(s, 'admin')]);
  const vm = {
    state: 'ok', view: 'field-team',
    kpis: [
      { label: 'Members', value: members.filter(m => m.status === 'active').length, sub: members.some(m => m.status === 'deactivated') ? `${members.filter(m => m.status === 'deactivated').length} deactivated` : undefined },
      { label: 'Pending invitations', value: invitations.length },
      { label: 'Roles', value: roles.length },
      { label: 'Groups', value: groups.length },
    ],
    source: source('RankHub team (own records)'),
    extra: {
      tab, members, invitations, roles, groups, can_admin: canAdmin, me: ctx.user.id,
      permissions: [...team.PERMISSIONS, ...team.PAY_PERMISSIONS, ...team.GIFT_PERMISSIONS, ...team.RESTRICTIONS], permission_labels: { ...team.PERMISSION_LABELS, ...team.PAY_LABELS, ...team.GIFT_LABELS, ...team.RESTRICTION_LABELS }, // BUG-002: the assigned-only box
      workspace_roles: team.WORKSPACE_ROLES, defaults: team.DEFAULT_ROLES.map(r => r.name),
      // The one-time link: present only in the response to the invite POST, never stored, never sent.
      invite: done.action === 'invite' && !done.statusCode ? done.result : null,
    },
  };
  // Every action but invite bounces back to the tab; invite renders in place so the link can be copied.
  return finish(vm, done, done.action && done.action !== 'invite' ? backTo(ctx, '/field/team', { tab }) : null);
}, { cost: 'local' });

wrapTool('field/board', async (ctx, prev) => {
  if (!ctx.project) return prev(ctx);
  const s = scopeOf(ctx);
  if (!(await team.can(s, 'jobs.view'))) return team.denied('jobs.view', 'The Job Board');
  const vm = await prev(ctx);
  if (vm.state !== 'ok' || !vm.extra?.jobs) return vm;
  const mine = ctx.req.query.mine === '1';
  const [assignees, my] = await Promise.all([team.assigneesByJob(s), mine ? team.myJobIds(s) : null]);
  if (mine) {
    vm.extra.jobs = vm.extra.jobs.filter(j => my.has(Number(j.id)));
    const open = vm.extra.jobs.filter(j => !['Paid', 'Canceled'].includes(j.status));
    // The board's three KPIs for the filtered set (built from pairs so check-playbook keeps the board's own labels).
    vm.kpis = [['Open jobs', open.length, 'assigned to you'], ['Open value', usd(open.reduce((a, j) => a + Number(j.price_cents || 0), 0))], ['Needs a price', open.filter(j => j.price_cents == null).length]].map(([label, value, sub]) => ({ label, value, sub }));
  }
  Object.assign(vm.extra, { mine, assignees });
  if (!(await team.can(s, 'money.view'))) team.hideMoney(vm);
  return vm;
});

const JOB_TEAM_ACTIONS = { 'assign': (b, s) => team.assign(s, b), 'unassign': (b, s) => team.unassign(s, b), 'add-collaborator': (b, s) => team.addCollaborator(s, b), 'remove-collaborator': (b, s) => team.removeCollaborator(s, b) };
wrapTool('field/job', async (ctx, prev) => {
  if (!ctx.project) return prev(ctx);
  const s = scopeOf(ctx); const qy = ctx.req.query;
  if (!(await team.can(s, 'jobs.view'))) return team.denied('jobs.view', 'This job');
  const action = ctx.req.method === 'POST' ? String(qy.action || '') : '';
  let vm;
  if (JOB_TEAM_ACTIONS[action]) {
    const done = await perform(ctx, JOB_TEAM_ACTIONS);
    const jobId = Number(qy.job || qy.job_id || done.result?.job_id || 0) || null;
    vm = await prev(asGet(ctx, { ...qy, job: jobId ? String(jobId) : undefined, tab: 'team' }));
    finish(vm, done, jobId ? backTo(ctx, '/field/job', { job: String(jobId), tab: 'team' }) : null);
  } else vm = await prev(ctx);
  if (vm.state !== 'ok' || !vm.extra?.record) return vm;
  const [money, jobsEdit] = await Promise.all([team.can(s, 'money.view'), team.can(s, 'jobs.edit')]);
  vm.extra.perms = { money_view: money, jobs_edit: jobsEdit };
  if (qy.tab === 'team') { vm.extra.tab = 'team'; vm.extra.team = await team.teamForJob(s, vm.extra.record.job.id); }
  if (!money) team.hideMoney(vm);
  return vm;
});

for (const [key, what] of [['field/profit', 'Job Profit'], ['field/expenses', 'Company Expenses']]) {
  wrapTool(key, async (ctx, prev) => (ctx.project && !(await team.can(scopeOf(ctx), 'money.view')) ? team.denied('money.view', what) : prev(ctx)));
}
// ---- end field-users-roles ----

// ---- field-permissions-enforce (2026-10-04) — appended block, after field-users-roles. ----
// Read gates and view flags for every Jobs page. Writes are guarded inside each handler's action map (g / priced /
// timer above, documents in src/field/documents.js); these wrappers add: jobs.view on every Jobs page, money.view
// scrubbing on Customers / Timesheets / Time report (HTML, JSON, REST/MCP and CSV share the view model),
// documents.view on the Job page's Documents tab, and extra.perms (the Import Sheet form shows only with money.edit) for the views
// so a denied control is not rendered at all.
const PERM_PAGES = {
  'field/board': 'The Job Board', 'field/job': 'This job', 'field/customers': 'Customers', 'field/checklists': 'Checklists', 'field/timesheets': 'Timesheets',
  'field/time-report': 'The Time report', 'field/organize': 'Organize', 'field/map': 'The Job Map', 'field/trash': 'Trash', 'field/archived': 'Archived', 'field/import': 'The Import Sheet',
};
const LABOR_MONEY = new Set(['field/customers', 'field/timesheets', 'field/time-report']);
for (const [key, what] of Object.entries(PERM_PAGES)) {
  wrapTool(key, async (ctx, prev) => {
    if (!ctx.project) return prev(ctx);
    const s = scopeOf(ctx);
    const perms = await team.permFlags(s);
    if (!perms.jobs_view) return team.denied('jobs.view', what);
    // Organize is the management page for labels, groups, job templates and custom fields: every control on it is an
    // edit, so it needs jobs.edit (labels and field values still show on each job and card with jobs.view).
    if (key === 'field/organize' && !perms.jobs_edit) return team.denied('jobs.edit', what);
    const vm = await prev(ctx);
    if (!vm || vm.state !== 'ok') return vm;
    vm.extra = vm.extra || {};
    vm.extra.perms = perms;
    if (LABOR_MONEY.has(key) && !perms.money_view) team.hideLaborMoney(vm);
    // PR #101: the Map's pin popups quote the job price and the geocoder line quotes Google's per-lookup price; a role
    // without money.view sees neither (the JSON net in src/field/money-scrub.js covers the machine-readable reply).
    if (key === 'field/map' && !perms.money_view) {
      for (const p of Array.isArray(vm.extra.pins) ? vm.extra.pins : []) p.price_cents = null;
      Object.assign(vm.extra, { show_prices: false, cost_per_lookup: null, view_cost: null, money_hidden: true });
      if (vm.source) vm.source = { ...vm.source, cost: null };
    }
    if (key === 'field/job' && vm.extra.record && !perms.documents_view) {
      vm.extra.documents = { count: null, hidden: true, note: team.denied('documents.view', 'Documents').message };
    }
    return vm;
  });
}
// ---- end field-permissions-enforce ----

// ---- jn104 (2026-10-04, migration 104, MARCO66) — appended after the 096 block so its wrappers run last. ----
// Workflows builder page (/field/workflows) and a wrapper over the board that adds what needs the final card set:
// per-column totals (after the 096 "mine" filter and money gate), days in status, the user's card fields and
// saved filters, and the computed Billing columns. Logic: src/field/boards.js.
registerTool('field/workflows', async (ctx) => {
  if (!ctx.project) return noProject;
  // Workflow and status setup is workspace configuration: every change needs the admin permission (the page says so).
  const A = fn => g('admin', fn, 'Changing workflows');
  const done = await perform(ctx, {
    'create-workflow': A((b, s) => boards.createWorkflow(s, b)), 'update-workflow': A((b, s) => boards.updateWorkflow(s, b)),
    'hide-workflow': A((b, s) => boards.hideWorkflow(s, b)), 'show-workflow': A((b, s) => boards.hideWorkflow(s, { ...b, restore: true })),
    'archive-workflow': A((b, s) => boards.archiveWorkflow(s, b)), 'restore-workflow': A((b, s) => boards.archiveWorkflow(s, { ...b, restore: true })),
    'set-default': A((b, s) => boards.updateWorkflow(s, { workflow_id: b.workflow_id, is_default: 1 })),
    'add-status': A((b, s) => boards.addStatus(s, b)), 'update-status': A((b, s) => boards.updateStatus(s, b)), 'remove-status': A((b, s) => boards.removeStatus(s, b)),
    'move-status': A((b, s) => boards.moveStatus(s, b)), 'hide-status': A((b, s) => boards.hideStatus(s, b)), 'show-status': A((b, s) => boards.hideStatus(s, { ...b, restore: true })),
  });
  const s = scopeOf(ctx); const qy = ctx.req.query;
  if (!(await team.can(s, 'jobs.view'))) return team.denied('jobs.view', 'Workflows');
  const archived = qy.archived === '1';
  // JN-042: the field roles (migration 096) an admin can pick per status as "who may move a job into it".
  const [workflows, canAdmin] = await Promise.all([boards.listWorkflows(s, { archived }), team.can(s, 'admin')]);
  const roles = canAdmin ? (await team.listRoles(s)).map(r => ({ id: Number(r.id), name: r.name })) : [];
  const vm = {
    state: 'ok', view: 'field-workflows',
    kpis: [
      { label: 'Workflows', value: workflows.length, sub: workflows.filter(w => w.hidden).length ? `${workflows.filter(w => w.hidden).length} hidden` : undefined },
      { label: 'Statuses', value: workflows.reduce((a, w) => a + w.statuses.length, 0) },
      { label: 'Jobs', value: workflows.reduce((a, w) => a + Number(w.jobs || 0), 0) },
    ],
    source: source('RankHub workflows (own records)'),
    extra: { workflows, archived, can_admin: canAdmin, roles, kinds: boards.STATUS_KINDS, journey_steps: boards.JOURNEY_STEPS, types: field.TYPES, editing: qy.workflow || '', category_labels: bv.STAGE_CATEGORY_LABELS },
  };
  return finish(vm, done, done.action ? backTo(ctx, '/field/workflows', { ...(archived ? { archived: '1' } : {}), ...(qy.workflow ? { workflow: String(qy.workflow) } : {}) }) : null);
}, { cost: 'local' });

wrapTool('field/board', async (ctx, prev) => {
  const vm = await prev(ctx);
  if (!ctx.project || vm.state !== 'ok' || !vm.extra?.jobs) return vm;
  const s = scopeOf(ctx); const x = vm.extra;
  const [prefs, ar] = await Promise.all([boards.boardPrefs(s), boards.arByJob(s)]);
  const now = new Date();
  for (const j of x.jobs) j.days_in_status = boards.daysInStatus(j.status_changed_at, now);
  // "Other status" holds cards whose label is on no column (a status removed or moved off this workflow).
  const otherIds = new Set((x.other_status_jobs || []).map(Number));
  const placed = x.jobs.map(j => (otherIds.has(Number(j.id)) ? { ...j, status: '__other' } : j));
  if (x.preset === 'billing') {
    // Billing board: computed from A/R over the preset's (sold) kinds; a card cannot be dragged between these.
    const sold = placed.filter(j => x.columns.some(c => c.status === j.status));
    for (const j of sold) j.billing_column = boards.billingColumnOf(ar[j.id]);
    x.columns = boards.BILLING_COLUMNS.map(([key, label]) => ({ status: key, label, key, kind: 'billing', color: '', computed: true }));
    x.jobs = sold.map(j => ({ ...j, status_label: j.status, status: j.billing_column }));
    x.computed = true;
  }
  x.columns = boards.columnTotals(x.columns, x.preset === 'billing' ? x.jobs : placed, boards.outstandingOf(ar));
  if (x.money_hidden) for (const c of x.columns) { c.price_cents = null; c.outstanding_cents = null; }
  x.card_fields = prefs.card_fields; x.card_field_labels = boards.CARD_FIELD_LABELS; x.all_card_fields = boards.CARD_FIELDS; x.saved_filters = prefs.filters;
  return vm;
});
// ---- end jn104 ----

// ---- sheets (2026-10-05, migration 114) — appended last so these wrappers run first. ----
// Import Sheet page: the "Sheet sync" panel (paste the Roofing Books link, map tabs, dry run, enable). Job Board: a red
// banner when sync is failing or has held changes. Logic: src/field/sheet-sync.js; plan: docs/field/sheet-sync.md.
// Gates (#102 review, #83 rules): the sync writes job prices, costs, A/P and A/R, so every action that changes it
// (save/mapping, enable, disable, sync now, retry held) needs the WORKSPACE owner or admin (users.role, not a field
// role named admin) AND money.edit; the dry run shows the money diff, so it needs owner/admin AND money.view. A custom
// field role holding 'admin' without money.* is refused. Viewers without money.view get the bare status (on/off,
// last read/write, counts): no sheet link, no error text, no held rows, no dry-run summary.
import * as sheetSync from '../field/sheet-sync.js';
import { one as dbOne } from '../db.js';
import { fail as crmFail } from '../crm/store.js';
Object.assign(DONE, {
  'sync-save': 'Sheet sync settings saved. Sync is off until you run a dry run and enable it.', 'sync-dry-run': 'Dry run ready. Nothing was written to RankHub or the sheet.',
  'sync-enable': 'Sheet sync is on.', 'sync-disable': 'Sheet sync is off.', 'sync-now': 'Sync queued; it runs within a minute.', 'sync-retry': 'Held changes are queued again.',
});
async function isWorkspaceAdmin(s) {
  const me = await dbOne('SELECT role, deactivated_at FROM users WHERE id=? AND workspace_id=?', [s.userId, s.workspaceId]);
  return !!me && !me.deactivated_at && (me.role === 'owner' || me.role === 'admin');
}
async function requireSyncAdmin(s, permission, what) {
  if (!(await isWorkspaceAdmin(s))) crmFail(403, `${what} needs the workspace owner or a workspace admin (a field role is not enough), because the sync writes prices, costs, payables and receivables.`);
  await team.requirePerm(s, permission, what);
}
const sg = (permission, fn, what) => async (b, s) => { await requireSyncAdmin(s, permission, what); return fn(b, s); };
const SYNC_ACTIONS = {
  'sync-save': sg('money.edit', (b, s) => sheetSync.saveSettings(s, b), 'Changing the sheet sync'),
  'sync-dry-run': sg('money.view', (b, s) => sheetSync.dryRun(s), 'The sheet sync dry run'),
  'sync-enable': sg('money.edit', (b, s) => sheetSync.enableSync(s, b), 'Turning on the sheet sync'),
  'sync-disable': sg('money.edit', (b, s) => sheetSync.disableSync(s), 'Turning off the sheet sync'),
  'sync-now': sg('money.edit', async (b, s) => { await sheetSync.enqueueSync(s); return { queued: true }; }, 'Running the sheet sync'),
  'sync-retry': sg('money.edit', (b, s) => sheetSync.retryHeld(s), 'Retrying held sheet changes'),
};
const BARE_STATUS = ['configured', 'enabled', 'modes', 'tab_names', 'last_pull_at', 'last_push_at', 'pending', 'held', 'global_off'];
async function syncPanel(ctx, perms) {
  const s = scopeOf(ctx);
  const full = await sheetSync.syncStatus(s);
  const p = perms || await team.permFlags(s);
  const wsAdmin = await isWorkspaceAdmin(s);
  const sy = p.money_view ? full : Object.fromEntries(BARE_STATUS.filter(k => k in full).map(k => [k, full[k]]));
  if (!p.money_view) { sy.mapping = { tabs: {}, quiet: '' }; sy.money_hidden = true; }
  sy.can_admin = wsAdmin && !!p.money_edit;
  sy.can_dry_run = wsAdmin && !!p.money_view;
  return sy;
}
wrapTool('field/import', async (ctx, prev) => {
  const action = ctx.req.method === 'POST' ? String(ctx.req.query.action || '') : '';
  if (!ctx.project || !SYNC_ACTIONS[action]) {
    const vm = await prev(ctx);
    if (ctx.project && vm?.state === 'ok') { vm.extra = vm.extra || {}; vm.extra.sync = await syncPanel(ctx, vm.extra.perms); }
    return vm;
  }
  const done = await perform(ctx, SYNC_ACTIONS);
  const vm = await prev(asGet(ctx, { project: String(ctx.project.id) }));
  if (vm?.state !== 'ok') return vm;
  vm.extra = vm.extra || {};
  vm.extra.sync = await syncPanel(ctx, vm.extra.perms);
  if (done.action === 'sync-dry-run' && !done.statusCode && vm.extra.sync.can_dry_run) vm.extra.sync.dry_run = done.result;
  if (done.action === 'sync-save' && done.result?.note) vm.extra.sync.note = done.result.note;
  return finish(vm, done, done.action && !done.statusCode && done.action !== 'sync-dry-run' ? backTo(ctx, '/field/import', {}) + '#sheet-sync' : null);
});
wrapTool('field/board', async (ctx, prev) => {
  const vm = await prev(ctx);
  if (!ctx.project || vm?.state !== 'ok') return vm;
  const s = scopeOf(ctx);
  const alert = await sheetSync.syncAlert(s, { detail: !!(vm.extra?.perms ? vm.extra.perms.money_view : await team.can(s, 'money.view')) }).catch(() => null);
  if (alert) { vm.extra = vm.extra || {}; vm.extra.sync_alert = alert; }
  return vm;
});
// ---- end sheets ----

// ---- r11-jobs (2026-10-05, track A) — appended last so these wrappers run first (outermost). ----
import { qrSvg } from '../field/qr.js';
import { config } from '../config.js';
// P1 follow-up: every job-keyed summary map on the board (assignees, checklist progress, time chips, labels, card
// values, next dates, other-status ids) keeps only the jobs this login may see; column totals are recounted from the
// visible cards. An assigned-only (Crew) login never receives the id of a job it is not assigned to.
const BOARD_JOB_MAPS = ['assignees', 'checklist_progress', 'time_by_job', 'labels_by_job', 'card_values', 'next_dates'];
// BQ-31: the Job page carries an inline SVG QR code of its own link (no dependency: src/field/qr.js).
wrapTool('field/job', async (ctx, prev) => {
  const vm = await prev(ctx);
  if (!ctx.project || vm?.state !== 'ok' || !vm.extra?.record?.job) return vm;
  const id = Number(vm.extra.record.job.id);
  const url = `${String(config.appUrl || '').replace(/\/$/, '')}/field/job?project=${ctx.project.id}&job=${id}`;
  try { vm.extra.qr_svg = qrSvg(url, { scale: 4, title: `QR code: ${vm.extra.record.job.job_code}` }); vm.extra.qr_url = url; } catch { /* a too-long link has no QR */ }
  return vm;
});
function keepVisibleKeys(map, ids) {
  if (!ids || !map || typeof map !== 'object' || Array.isArray(map)) return map;
  return Object.fromEntries(Object.entries(map).filter(([k]) => ids.has(Number(k))));
}
wrapTool('field/board', async (ctx, prev) => {
  const vm = await prev(ctx);
  if (!ctx.project || vm?.state !== 'ok' || !vm.extra?.jobs) return vm;
  const ids = await team.visibleJobIds(scopeOf(ctx));
  if (!ids) return vm;
  const x = vm.extra;
  x.jobs = x.jobs.filter(j => ids.has(Number(j.id)));
  for (const k of BOARD_JOB_MAPS) if (x[k]) x[k] = keepVisibleKeys(x[k], ids);
  if (Array.isArray(x.other_status_jobs)) x.other_status_jobs = x.other_status_jobs.filter(id => ids.has(Number(id)));
  if (Array.isArray(x.columns)) {
    const counts = {};
    for (const j of x.jobs) counts[j.status] = (counts[j.status] || 0) + 1;
    for (const c of x.columns) if ('count' in c) c.count = counts[c.status] || 0;
  }
  return vm;
});

// ---- r12-jobs (round 12, track 2, migration 129) — appended last so these wrappers run first (outermost). ----
// BUG-057 workers: Timesheets 'delete-worker' (time.edit) deletes a worker nothing points at; otherwise a 409 names
// what does and offers Deactivate. Logic: src/field/workers-delete.js.
import * as workersDelete from '../field/workers-delete.js';
Object.assign(DONE, { 'delete-worker': 'Worker deleted. The Job Log keeps a line.' });
const R12_TIMESHEET_ACTIONS = { 'delete-worker': g('time.edit', (b, s) => workersDelete.deleteWorker(s, b), 'Deleting a worker') };
wrapTool('field/timesheets', async (ctx, prev) => {
  const action = ctx.req.method === 'POST' ? String(ctx.req.query.action || '') : '';
  if (!ctx.project || !R12_TIMESHEET_ACTIONS[action]) return prev(ctx);
  const done = await perform(ctx, R12_TIMESHEET_ACTIONS);
  const { action: _a, worker_id: _w, ...rest } = ctx.req.query;
  const vm = await prev(asGet(ctx, rest));
  if (vm?.state !== 'ok') return vm;
  return finish(vm, done, done.statusCode ? null : backTo(ctx, '/field/timesheets', rest.week ? { week: String(rest.week) } : {}));
});
// BQ-25: dropdown / date / paragraph items. A dropdown's options are validated before the store writes anything (a 400
// names the item), then saved by position after the template, checklist or item exists (store.js is not edited).
const r12Fail = async (ctx, prev, action, e) => {
  const { action: _a, ...rest } = ctx.req.query;
  const vm = await prev(asGet(ctx, rest));
  return finish(vm, { action, error: e.message, statusCode: e.statusCode || 400 }, null);
};
wrapTool('field/checklists', async (ctx, prev) => {
  const action = ctx.req.method === 'POST' ? String(ctx.req.query.action || '') : '';
  if (!ctx.project || !['create-template', 'update-template'].includes(action)) return prev(ctx);
  let rows;
  try { rows = extras.rowOptions(ctx.req.query); } catch (e) { if (!e.crm) throw e; return r12Fail(ctx, prev, action, e); }
  const vm = await prev(ctx);
  const id = Number(vm?.result?.id || ctx.req.query.template_id || 0);
  if (!vm?.statusCode && id && vm?.result) await extras.saveTemplateOptions(scopeOf(ctx), id, rows);
  return vm;
});
wrapTool('field/job', async (ctx, prev) => {
  const action = ctx.req.method === 'POST' ? String(ctx.req.query.action || '') : '';
  if (!ctx.project || !['add-checklist', 'add-item'].includes(action)) return prev(ctx);
  const qy = ctx.req.query;
  let rows = null; let one = null;
  try {
    if (action === 'add-item') one = extras.itemOptions(qy);
    else if (!qy.template_id) rows = extras.rowOptions(qy);
  } catch (e) { if (!e.crm) throw e; return r12Fail(ctx, prev, action, e); }
  const vm = await prev(ctx);
  const made = vm?.statusCode ? null : vm?.result;
  if (made?.id) {
    const s = scopeOf(ctx);
    if (action === 'add-item') await extras.saveItemOptions(s, made.id, one);
    else if (qy.template_id) await extras.copyTemplateOptions(s, made.id);
    else await extras.saveChecklistOptions(s, made.id, rows);
  }
  return vm;
});
// BQ-23: the Thread tab merges notes, photo comments, work-order updates and every Job Log line, newest first
// (src/field/job-thread.js). Log lines come from the job page's own record.log, after the money masking above; a note
// posted here is the Job Log's 'add-note' (jobs.edit) and comes back to this tab.
import * as jobThread from '../field/job-thread.js';
TABS.push('thread');
wrapTool('field/job', async (ctx, prev) => {
  const vm = await prev(ctx);
  if (!ctx.project || vm?.state !== 'ok' || !vm.extra?.record?.job || vm.extra.tab !== 'thread') return vm;
  const money = vm.extra.perms ? vm.extra.perms.money_view !== false : true;
  const filter = jobThread.activityFilter(ctx.req.query.show, ctx.req.query.inbox);
  vm.extra.thread = await jobThread.threadForJob(scopeOf(ctx), vm.extra.record, {
    mask: money ? null : team.maskMoneyText, filter, canReadDrafts: ctx.req.apps?.has('crm'),
  });
  // F2/B2: merge the job's notebook notes into the Everything view — the same notebook
  // the Overview block and the ROS job hub read (jobNotebookNotes). Until now this tab
  // merged only the Job Log, photo comments and messages, so a notebook note never
  // appeared here. A notebook read failure degrades to the log-only thread.
  if (filter === 'all') {
    try {
      const sc = scopeOf(ctx);
      const nb = await jobNotebookNotes({ workspaceId: sc.workspaceId, userId: sc.userId, projectId: sc.projectId, jobId: vm.extra.record.job.id, restricted: !money, limit: 50 });
      const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
      const extra = (nb.notes || []).map((n) => {
        const at = Date.parse(n.updated || n.created || '') || 0;
        const p = at ? Object.fromEntries(fmt.formatToParts(new Date(at)).map((x) => [x.type, x.value])) : null;
        return { type: 'note', label: 'Notebook note', id: `nb-${n.id}`, at, author: '', source: 'Notebook',
          when_et: p ? `${p.year}-${p.month}-${p.day} ${p.hour === '24' ? '00' : p.hour}:${p.minute}` : '',
          text: [n.title, n.body].map((v) => String(v || '').trim()).filter(Boolean).join(' — ') };
      }).filter((it) => it.text);
      if (extra.length) {
        vm.extra.thread.items = [...vm.extra.thread.items, ...extra]
          .sort((a, b) => (b.at - a.at) || String(b.id).localeCompare(String(a.id), 'en', { numeric: true })).slice(0, 400);
        vm.extra.thread.counts = { ...vm.extra.thread.counts, note: (vm.extra.thread.counts.note || 0) + extra.length };
        if (vm.extra.thread.filter_counts) vm.extra.thread.filter_counts.all = (vm.extra.thread.filter_counts.all || 0) + extra.length;
      }
    } catch { /* the thread still renders without the notebook */ }
  }
  vm.extra.thread_labels = jobThread.THREAD_LABELS;
  vm.extra.thread_filter = filter;
  vm.extra.thread_filters = jobThread.THREAD_FILTERS;
  for (const it of vm.extra.thread.items || []) if (it.type === 'note') it.html = jd.noteToHtml(it.text, { mentionNames: (vm.extra.members || []).map(m => m.name).filter(Boolean) }); // lane E (RX-w1-54): bold / italic / underline / links / @mentions, HTML escaped first
  return vm;
});
// RX-w1-55: the job's Inbox tab (src/field/job-inbox.js): the email and text conversations of the job's contacts, with
// All / Emails / Texts tabs from ?inbox=emails|texts (plain links, no script). Read only; each row opens the conversation in the
// CRM inbox, which owns the composer. Visibility is the CRM inbox's (crm.assigned_only reaches only its own contacts).
import * as jobInbox from '../field/job-inbox.js';
TABS.push('inbox');
wrapTool('field/job', async (ctx, prev) => {
  const vm = await prev(ctx);
  if (!ctx.project || vm?.state !== 'ok' || !vm.extra?.record?.job || vm.extra.tab !== 'inbox') return vm;
  vm.extra.job_inbox = await jobInbox.panelForJob(scopeOf(ctx), vm.extra.record.job.id, { kind: ctx.req.query.inbox });
  vm.extra.job_inbox_tabs = jobInbox.INBOX_TABS;
  // RX-w1-43: the Compose menu and the compose form (job contacts only; the CRM composer sends).
  const jobId = vm.extra.record.job.id; const canSend = can(ctx.req.auth, 'write'); const texting = jobCompose.smsOn();
  const kind = jobCompose.cleanComposeKind(ctx.req.query.compose);
  vm.extra.job_compose = {
    can_send: canSend, texting,
    menu: jobCompose.composeMenu({ projectId: ctx.project.id, jobId, canSend, canNote: !!vm.extra.new_menu?.some(m => m.key === 'note'), texting }),
    kind: canSend && kind && (texting || jobCompose.COMPOSE_KINDS[kind].channel === 'email') ? kind : '',
    contacts: canSend ? await jobCompose.contactChoices(scopeOf(ctx), jobId) : [],
  };
  return vm;
});
// BQ-22: the customer portal link of the job (src/field/portal.js). Make (a new link turns the old one off) and turn
// off from the Overview tab. The portal lists the job's invoices (/d) and priced proposals (/p), so both actions and
// the Overview panel need jobs.edit AND money.view (PR #128 review); a login without either never sees the link.
import * as portal from '../field/portal.js';
Object.assign(DONE, { 'portal-create': 'Customer portal link ready. Copy it below.', 'portal-revoke': 'Customer portal link turned off.' });
const portalGuard = fn => g('jobs.edit', g('money.view', fn, 'The customer portal (it lists invoices and proposals)'), 'The customer portal');
const R12_PORTAL_ACTIONS = { 'portal-create': portalGuard((b, s) => portal.createPortalLink(s, b)), 'portal-revoke': portalGuard((b, s) => portal.revokePortalLink(s, b)) };
wrapTool('field/job', async (ctx, prev) => {
  const action = ctx.req.method === 'POST' ? String(ctx.req.query.action || '') : '';
  let vm;
  if (ctx.project && R12_PORTAL_ACTIONS[action]) {
    const done = await perform(ctx, R12_PORTAL_ACTIONS);
    const jobId = Number(ctx.req.query.job_id || ctx.req.query.job || 0) || null;
    const { action: _a, ...rest } = ctx.req.query;
    vm = await prev(asGet(ctx, { ...rest, job: jobId ? String(jobId) : undefined, tab: 'overview' }));
    if (vm?.state === 'ok') finish(vm, done, done.statusCode || !jobId || action === 'portal-create' ? null : backTo(ctx, '/field/job', { job: String(jobId), tab: 'overview' }));
  } else vm = await prev(ctx);
  if (!ctx.project || vm?.state !== 'ok' || !vm.extra?.record?.job || vm.extra.tab !== 'overview') return vm;
  const [edit, money] = await Promise.all([team.can(scopeOf(ctx), 'jobs.edit'), team.can(scopeOf(ctx), 'money.view')]);
  if (!edit || !money) return vm;
  vm.extra.portal_allowed = true;
  const live = await portal.portalForJob(scopeOf(ctx), vm.extra.record.job.id);
  vm.extra.portal = live ? { token_hint: live.token_hint || '', views: Number(live.views || 0), created_at: live.created_at } : null;
  // The address is shown once, in the response to making it (the database keeps only its hash).
  vm.extra.portal_new = action === 'portal-create' && vm.result?.token ? `${String(config.appUrl || '').replace(/\/$/, '')}${vm.result.path}` : null;
  return vm;
});
// ---- end r12-jobs ----

// ---- sheet-dropdowns (2026-10-07, migration 146) — appended last so these wrappers run first (outermost). ----
// The Roofing Books' own dropdowns on the job forms (Company, Type, Lead Source, Sales Rep, Crew Assigned, Supplier):
// src/field/sheet-lists.js, read from the sheet by src/field/sheet-sync.js on every pull. extra.sheet_lists is
// { field: { values, strict } } for the fields the sheet validates (views/partials/sheet-dropdown.ejs renders a strict
// rule as a <select>, a warning-only rule as an input with suggestions); extra.types follows the sheet's Type list.
async function withSheetLists(ctx, vm, { types = true } = {}) {
  if (!ctx.project || vm?.state !== 'ok' || !vm.extra) return vm;
  const lists = await sheetSync.sheetLists(scopeOf(ctx)).catch(() => ({}));
  vm.extra.sheet_lists = { ...(lists.master || {}), ...(lists.ap || {}) };
  if (types && lists.master?.type) vm.extra.types = field.typeLabels(lists);
  return vm;
}
for (const key of ['field/board', 'field/job']) wrapTool(key, async (ctx, prev) => withSheetLists(ctx, await prev(ctx)));
// Job templates (Organize) keep the app's Type constants: a template's Type is checked against them when it is saved
// (src/field/jobs-org.js); a job made from one still meets the sheet's list when it is created.
wrapTool('field/organize', async (ctx, prev) => withSheetLists(ctx, await prev(ctx), { types: false }));
// ---- end sheet-dropdowns ----
// ---- lead-source list (Roofr L5 RX-w1-17) ----
// A job's Lead Source is picked from the project's managed list (crm_lead_sources) and still stored as text, so a value off the
// list is kept. The board's Lead source filter offers the list plus whatever jobs already carry, with Unassigned (src/field/board-view.js).
async function withLeadSources(ctx, vm) {
  if (!ctx.project || vm?.state !== 'ok' || !vm.extra) return vm;
  const sc = scopeOf(ctx);
  const [names, empty] = await Promise.all([leadSrc.managedNames(sc).catch(() => []), leadSrc.listIsEmpty(sc).catch(() => false)]);
  vm.extra.lead_source_options = names;
  vm.extra.lead_source_manage = leadSrc.manageHref(ctx.project.id);
  vm.extra.lead_source_seed_empty = empty;
  if (Array.isArray(vm.extra.lead_sources)) vm.extra.lead_sources = leadSrc.mergeOptions(names, vm.extra.lead_sources);
  return vm;
}
for (const key of ['field/board', 'field/job']) wrapTool(key, async (ctx, prev) => withLeadSources(ctx, await prev(ctx)));
// ---- end lead-source list ----
