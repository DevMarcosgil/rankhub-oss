// CRM toolkit, laid out like GoHighLevel (title + sub-tabs, actions top right) with our own words and colors:
// Contacts (Smart Lists | Bulk Actions | Custom Fields | Tasks | Companies), Opportunities (Opportunities | Forecast |
// Pipelines | Bulk Actions), Sites > Forms. URLs use the GHL names (/crm/tasks, /crm/forms, /crm/opportunities); the
// first-shipped slugs (follow-ups, lead-forms, pipelines) stay as aliases (src/ia.js SLUG_ALIASES) for API and MCP clients.
// One handler per page serves the HTML view, `?format=json` and (via ia.js) the REST/MCP tool runner.
// Reads happen on GET. Writes are POSTs with an `action` field, so security.permissionFor() classifies
// them as `write` (viewers get 403) and installSecurity() enforces CSRF + Origin before we run.
import { createFromTemplate as createFormFromTemplate, templateList } from '../crm/form-templates-w16.js'; // W1.6 S-303
import * as w51 from '../crm/forms-w51.js'; // W5.1 forms, surveys and quizzes builder
import * as w52 from '../crm/forms-w52.js'; // W5.2 form analytics, mail drafts, consent audit
import { periodDays } from '../crm/form-rules-w52.js';
import { BULK_KEYS, NEW_TYPES, COND_OPS, THEMES, BUTTON_STYLES, IMAGE_LAYOUTS, RESULT_MODES, cloneQuestionIn, cloneStepIn, reorderIn, parseSettings } from '../crm/form-rules-w51.js';
import { formBrand } from '../crm/brand-boards.js'; // W1.6 D-A1-157
import { registerTool } from './registry.js';
import { randomUUID } from 'node:crypto';
import { bookAppointment, listCalendars, localToIso, readCalendar } from '../crm/calendar.js';
import { assertCalendarView, visibleCalendars } from '../crm/calendar-w32.js';
import { hasApp } from '../entitlements.js';
import { can } from '../security.js';
import * as crm from '../crm/store.js';
import * as depth from '../crm/depth.js';
import * as cfg from '../crm/contact-config.js'; // W1.1: list columns, page size, form fields, layout, other emails and phones
import * as dupes from '../crm/contact-dupes.js'; // W1.1: duplicate rules, not-a-duplicate pairs, review and multi-merge
import * as adv from '../crm/contact-filters.js'; // W1.1: advanced filters
import { listTypes as listObjectTypes } from '../crm/custom-objects.js';
import * as calls from '../crm/calls.js'; // 266: call dispositions + manual call log
import { enrollManual, listWorkflows } from '../crm/workflows.js';
import { scheduleFollowup, messagingStatus } from '../crm/followups.js';
import * as contactAi from '../crm/contact-ai-actions.js'; // KW Wave 3 F12: contextual AI actions on a contact
import { queueGhlImport, GHL_IMPORT_JOB } from '../jobs/crm_ghl_import.js';
import * as healthMod from '../crm/health.js'; // KW Wave 1 F1: database health
import { queueHealthRecompute } from '../jobs/crm_health_recompute.js'; // KW Wave 1 F1
import * as neverContacted from '../crm/never-contacted.js'; // KW Wave 1 F2: never-contacted worklist
import * as contactSummary from '../crm/contact-summary.js'; // KW Wave 1 F3: per-contact AI summary
import { queueContactSummary } from '../jobs/crm_contact_summary.js'; // KW Wave 1 F3
import { contactTimeline } from '../crm/timeline.js'; // KW Wave 1 F4: unified contact timeline
import { queueApproval } from '../harness/policy.js'; // KW Wave 1 F3: the summarize-all-stale approval
import { ghlSources } from '../crm/ghl-import.js';
import { q as dbq } from '../db.js';
import { config } from '../config.js';
import * as noteLabels from '../crm/note-labels-w48.js'; // W4.7 lane H D-A3-099 (CRM_NOTE_LABELS)
import { formIframeSnippet, formScriptSnippet } from '../crm/form-embed.js';
import * as prof from '../crm/contact-profile.js'; // lane F: type, label or role, second email and phone, consent
import * as wfHist from '../crm/workflow-contact-history.js'; // KW Wave 2 F7c: enrollment count for the record header
import * as payW61 from '../crm/pay-invoice-w61.js'; // W6.1 D-A6-021: the payments list on a contact and a deal
import * as crules from '../crm/contact-rules.js';
import { PICK_COLUMNS } from '../crm/contact-export-pick.js';
import { attributionByOpportunity, attributionForContact } from '../crm/intake-display.js';
import * as leadSrc from '../field/lead-sources.js'; // RX-w1-17: the standard lead-source list
import * as cx from '../crm/contacts-extra.js'; // 105: address, phones, status workflow, relations, lead sources, feed, search
import { creationSourceForCall } from '../field/board-view.js'; // RX-w1-15: how a job made from a contact was created
import * as tw from '../crm/tasks-w12.js'; // W1.2: internal tasks, several assignees, comments, series, trash, bulk, board
import * as bulkRuns from '../crm/bulk-runs.js'; // W1.2: bulk run history
import * as dw from '../crm/deals-w12.js'; // W1.2: followers, deal views, filters, columns, card colors, bulk edit, delete and restore
import * as bw from '../crm/bulk-w12.js'; // W1.2: bulk delete/email for contacts, companies and records, bulk tags
import * as tk from '../crm/tasks-extra.js'; // 105: task types, priority, subtasks, recurrence, reminders, upcoming
import * as dealRec from '../crm/deal-record.js'; // GHLD-09/10/11: a deal's own page, its notes and tasks, its owner
import { NOTE_MAX, noteHtml } from '../crm/contact-rules.js';
import { NOTE_TYPE_LABELS } from '../crm/comm-rules.js';
import { notTrashed } from '../field/schema-probe.js';
import * as team from '../field/team.js'; // 105: new-job needs jobs.edit (+ money.edit for a price)
import { stepDeal } from '../journey-actions.js';
import { exportDeals } from '../crm/deal-export.js'; // W1.3 D-A1-074: the deal CSV for the MCP read
import * as pw from '../crm/pipelines-w13.js'; // W1.3: pipeline permissions, stage colors, duplicate, card fields, board layout
import * as fw from '../crm/forecast-w13.js'; // W1.3: forecast timeline, weighted figures, risk settings
import * as dx from '../crm/deal-extras-w13.js'; // W1.3: extra contacts and files on a deal
import * as cw from '../crm/companies-w13.js'; // W1.3: companies owner/tags, filters, columns, lists, import, export
import { levelOnPipeline } from '../crm/pipeline-access.js';
import { centsOf } from '../crm/payments.js';
import * as imp from '../crm/import-w14.js'; // W1.4: mapped contact and deal import, history, error report, address check
import * as importRuns from '../crm/import-runs.js'; // KW Wave 2 F8: every importer's runs in one list
import * as hsLive from '../crm/hubspot-live.js'; // Batch R2 D-A1-159: the live HubSpot pull through the same pipeline
import { mergeList } from '../crm/merge-w15.js'; // W1.5 D-A1-124
import * as ffl from '../crm/field-files-w15.js'; // W1.5 D-A1-005: file and signature fields, for the API and MCP
import * as fw14 from '../crm/fields-w14.js'; // W1.4: field rules (AND / OR), folders, bulk field actions
import * as autoCo from '../crm/auto-company.js'; // W1.4: company from the email domain
import * as pn from '../crm/panel-w14.js'; // W1.4: company and record side panel, linked conversations and appointments, object names

// The deal forms ask for dollars (`amount`, "2500" or "2,500.50"). Callers that send `amount_cents` (API, MCP, the GHL
// shim) keep working unchanged and win when both are present; stored units stay cents.
function dealValue(b) {
  if (b.amount_cents != null && b.amount_cents !== '') return b;
  if (b.amount == null || b.amount === '') return b;
  return { ...b, amount_cents: String(centsOf(b.amount, 'Value')) };
}
import { actionsFor, stepHalf, stepLabel } from '../journey.js';
import { stepperForContact } from '../journey-sync.js'; // journey Task 11
import { visiblePropertyIds } from '../pm/access.js';
import { contactPanel as memberPortalPanel } from '../memberships/contact-panel.js'; // W8.4 D-A4-145: portal access on the contact record
import * as moveProject from '../crm/move-project.js'; // Move to project (2026-11-25): owner/admin only, same workspace

// Actions that change the shape of the CRM (pipelines, fields, shared lists of values) need owner or admin.
// W1.3 GHL-103: the stage and pipeline-look actions are decided by the person's access level on that pipeline (src/crm/pipeline-access.js), not
// by role, so they are not in OWNER_ACTIONS; a key never makes them (STAGE_ACTIONS below).
const STAGE_ACTIONS = new Set(['create-stage', 'update-stage', 'delete-stage', 'save-stage-look', 'save-pipeline']);
const OWNER_ACTIONS = new Set(['create-pipeline', 'create-field', 'update-field',
  'save-custom-value', 'delete-custom-value', 'rename-tag', 'delete-tag', 'create-lost-reason', 'merge',
  'create-status', 'update-status', 'create-source', 'archive-source', 'seed-sources', 'save-settings', 'create-type', 'archive-type', 'add-contact-type', // 105
  'delete-lost-reason', 'merge-lost-reason',
  'move-project', 'move-project-preview', // Move to project: a signed-in owner or admin only (can(...,'admin') is never true for a key)
  'set-tag-color', 'create-disposition', 'update-disposition', // 266
  'create-tag', 'update-tag', 'bulk-tags', 'save-follower-settings', 'save-card-rules', 'delete-pipeline', 'save-contact-config', 'reset-contact-config', 'reject-duplicate', 'unreject-duplicate',
  'save-pipeline-access', 'reorder-pipelines', 'duplicate-pipeline', 'save-deal-settings', 'save-forecast-risk',
  'save-auto-company', 'save-field-rules', 'save-folder', 'delete-folder', 'bulk-fields', 'save-labels']); // W1.3: sharing, order, copy, switch and risk settings: owner/admin in the app only // W1.1 // r12-crm: like create-lost-reason, owner/admin in the app only (never a key)
const DONE = {
  'add-field-question': 'Question added from the contact field.', 'clone-question': 'Question copied.', 'clone-step': 'Step copied.', 'reorder-questions': 'Questions reordered.', 'save-settings': 'Settings saved.', 'bulk-settings': 'Settings applied.', 'prefill-link': 'Prefill link ready. It is shown below and expires.', 'add-consent': 'Consent wording added.', // W5.1
  'create': 'Saved.', 'update': 'Saved.', 'archive': 'Archive updated.', 'save-tags': 'Tags saved.', 'add-note': 'Note added.', 'update-note': 'Note updated.', 'set-note-label': 'Note label saved.',
  'import-preview': 'Import preview ready. Nothing was saved yet.', 'import-apply': 'Import applied.',
  'hubspot-connect': 'HubSpot connected. Use Pull now on the Imports tab to bring contacts and deals in.', 'hubspot-disconnect': 'HubSpot disconnected.', 'hubspot-pull': 'HubSpot pull finished. The counts are in the import history.',
  'create-pipeline': 'Pipeline created.', 'create-stage': 'Stage added.', 'update-stage': 'Stage saved.', 'delete-stage': 'Stage deleted.',
  'create-deal': 'Opportunity created.', 'create-contact': 'Person added.', 'move': 'Opportunity moved.', 'step': 'Done.', 'update-deal': 'Opportunity saved.', 'complete': 'Task updated.',
  'add-contact': 'Person added.', 'create_opportunity': 'Opportunity created.', 'new_opportunity': 'Opportunity created.', 'add-deal': 'Opportunity created.', // executor aliases for names queued approvals may be filed under
  'activate': 'Form updated.', 'add-rule': 'Skip rule added.', 'remove-rule': 'Skip rule removed.', 'add-bucket': 'Result range added.', 'remove-bucket': 'Result range removed.', 'save-fields': 'Fields saved.', 'set-company': 'Company saved.', 'bulk': 'Bulk action done.',
  'save-list': 'Smart list saved.', 'delete-list': 'Smart list deleted.', 'merge': 'Contacts merged.', 'set-status': 'Status saved.',
  'bulk-deals': 'Bulk action done.', 'create-field': 'Field added.', 'update-field': 'Field saved.', 'save-custom-value': 'Custom value saved.', 'save-value-text': 'Language text saved.',
  'delete-custom-value': 'Custom value deleted.', 'rename-tag': 'Tag renamed.', 'delete-tag': 'Tag deleted.', 'create-lost-reason': 'Lost reason added.',
  'set-tag-color': 'Tag color saved.', 'create-disposition': 'Call outcome added.', 'update-disposition': 'Call outcome saved.', 'log-call': 'Call logged.', // 266
  'recompute-health': 'Health scores are refreshing in the background.', 'worklist-call': 'Call logged.', 'worklist-text': 'Text draft saved. Nothing was sent.', 'worklist-skip': 'Skipped for now.', 'worklist-contacted': 'Marked as contacted.', 'summarize': 'Summary queued. It is written in the background.', 'summarize-stale': 'Batch summary request filed for approval.', 'summarize-batch': 'Summaries queued.', // KW Wave 1
  'create-company': 'Company added.', 'update-company': 'Company saved.',
  'create-tag': 'Tag created.', 'update-tag': 'Tag saved.', 'save-contact-config': 'Contact settings saved.', 'reset-contact-config': 'Contact settings reset to the defaults.',
  'save-extras': 'Saved.', 'reject-duplicate': 'Marked as not duplicates.', 'unreject-duplicate': 'Back in the duplicate check.', 'save-list-prefs': 'Your list is saved.', // W1.1
  'add-follower': 'Follower added.', 'remove-follower': 'Follower removed.', 'save-follower-settings': 'Follower settings saved.', 'save-deal-list': 'Deal view saved.', 'delete-deal-list': 'Deal view deleted.', 'save-deal-columns': 'Columns saved.', 'save-card-rules': 'Card colors saved.', 'delete-pipeline': 'Pipeline deleted.', // W1.2
  'save-pipeline-access': 'Pipeline sharing saved.', 'save-stage-look': 'Stage saved.', 'save-pipeline': 'Pipeline saved.', 'reorder-pipelines': 'Pipelines reordered.', 'duplicate-pipeline': 'Pipeline copied.',
  'save-deal-settings': 'Opportunity settings saved.', 'save-forecast-risk': 'Forecast risk settings saved.', 'save-card-config': 'Card fields saved.', 'save-board-layout': 'Board layout saved.',
  'add-deal-contact': 'Contact added to the opportunity.', 'remove-deal-contact': 'Contact removed from the opportunity.', 'add-deal-file': 'File attached.', 'delete-deal-file': 'File removed.',
  'save-company-meta': 'Company saved.', 'save-company-columns': 'Columns saved.', 'save-company-list': 'Company list saved.', 'delete-company-list': 'Company list deleted.', 'company-import-preview': 'Import preview ready. Nothing was saved yet.', 'company-import-apply': 'Import applied.',
  'save-auto-company': 'Company-from-email setting saved.', 'save-field-rules': 'Field rules saved.', 'save-folder': 'Folder saved.', 'delete-folder': 'Folder deleted.', 'bulk-fields': 'Fields updated.', 'save-labels': 'Names saved.', // W1.4
  'add-panel-note': 'Note added.', 'delete-panel-note': 'Note deleted.', 'link-conversations': 'Conversations updated.', 'start-conversation': 'Conversation opened.', 'link-appointments': 'Appointments updated.', 'book-for': 'Appointment booked.',
  'bulk-companies': 'Bulk action done.', 'bulk-records': 'Bulk action done.', 'restore-deleted': 'Restored.', 'bulk-tags': 'Tags updated.', // W1.2
  'save-profile': 'Profile saved.', 'record-consent': 'Consent recorded.', 'add-contact-type': 'Contact type added.',
  // 105
  'set-status': 'Status saved.', 'create-status': 'Status added.', 'update-status': 'Status saved.', 'add-relation': 'Related contact added.', 'remove-relation': 'Relation removed.',
  'create-source': 'Lead source added.', 'seed-sources': 'Standard lead sources added.', 'archive-source': 'Lead source updated.', 'save-settings': 'Settings saved.', 'new-job': 'Job created from this contact.', 'book-contact': 'Appointment booked.',
  'add-comment': 'Comment added.', 'delete-comment': 'Comment deleted.', 'edit-series': 'Open tasks in the series updated.', 'delete-series': 'Open tasks in the series deleted.', 'bulk-tasks': 'Bulk action done.', 'move-task': 'Task moved.', 'restore-task': 'Task restored.', 'skip-task': 'Task skipped.', // W1.2 + tasks overhaul
  'duplicate': 'Task duplicated.', 'complete-next': 'Task done; the next one is open.', 'create-type': 'Task type added.', 'archive-type': 'Task type updated.',
  'ghl-import': 'GoHighLevel import queued. It runs in the background (read-only toward GoHighLevel); refresh this page for the result.',
  'ghl-import-preview': 'GoHighLevel preview queued (counts only, nothing is written). Refresh this page for the result.',
};
// The GHL import uses the operator's GoHighLevel credentials, so only the owner of the internal workspace runs it.
const GHL_ACTIONS = new Set(['ghl-import', 'ghl-import-preview']);
const checked = (v) => v === '1' || v === 'on' || v === 'true';
// The panel's form posts ghl_form=1 with its checkboxes; an API call without it gets workflows on, all contacts off.
function ghlOpts(b) { return { allContacts: checked(b.all_contacts), workflows: b.ghl_form === '1' ? checked(b.workflows) : b.workflows !== '0' }; }
function ghlAllowed(ctx) { return ctx.req.auth?.user?.role === 'owner' && ctx.workspace?.plan === 'internal' && ghlSources().length > 0; }
async function lastGhlImport(workspaceId) {
  const rows = await dbq('SELECT id, state, payload, result, last_error, created_at, updated_at FROM jobs WHERE workspace_id = ? AND type = ? ORDER BY id DESC LIMIT 1', [workspaceId, GHL_IMPORT_JOB]);
  if (!rows.length) return null;
  const parse = (v) => { if (v == null || typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
  const r = rows[0];
  return { id: r.id, state: r.state, payload: parse(r.payload), result: parse(r.result), error: r.last_error, created_at: r.created_at, updated_at: r.updated_at };
}

function scopeOf(ctx) {
  return { workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id, role: ctx.user.role }; // role: private notes (jn107)
}
async function callDispositions(s) { await calls.ensureDefaults(s); return calls.listDispositions(s); } // 266
const noProject = { state: 'empty', message: 'Create a project first. CRM records belong to a project (one per brand or business).' };

// Runs a POSTed action; returns { result, error, statusCode }.
async function perform(ctx, actions) {
  const req = ctx.req;
  if (ctx.project) ctx.labels = await pn.getLabels(scopeOf(ctx)); // W1.4 D-A1-036: the workspace's names for Contacts, Companies and Opportunities
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  const fn = actions[action];
  if (!fn) return { error: 'Unknown action', statusCode: 400 };
  if (OWNER_ACTIONS.has(action) && !can(req.auth, 'admin')) return { error: 'Only an owner or admin can change this.', statusCode: 403 };
  if (STAGE_ACTIONS.has(action) && req.auth?.kind === 'api-key') return { error: 'Only a signed-in owner or admin, or a person with edit access to the pipeline, can change stages in the app; a key cannot.', statusCode: 403 }; // W1.3
  if (DELETE_ACTIONS.has(action) && !deleteAllowed(req.auth)) return { error: 'Only an owner or admin can delete this.', statusCode: 403 }; // r12-crm
  if (GHL_ACTIONS.has(action) && !ghlAllowed(ctx)) return { error: 'Only the owner of the internal workspace can import from GoHighLevel, and GoHighLevel must be configured.', statusCode: 403 };
  try { return { action, result: await fn(req.query, scopeOf(ctx)) }; }
  catch (e) {
    if (e.crm) return { action, error: e.message, statusCode: e.statusCode, ...(e.duplicate ? { duplicate: e.duplicate } : {}) }; // CO02: the company that already has the website
    if (e instanceof SyntaxError) return { action, error: 'Invalid JSON in the request', statusCode: 400 };
    throw e;
  }
}
function finish(ctx, vm, done, back) {
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; if (done.duplicate) vm.duplicate = done.duplicate; }
  else if (done.action) {
    vm.result = done.result;
    vm.flash = DONE[done.action] || 'Saved.';
    // Browser form posts get a redirect (refresh does not resubmit); JSON callers get the result.
    if (back && !['import-preview', 'company-import-preview', 'prefill-link', 'bulk-settings', 'move-project-preview'].includes(done.action)) vm.redirect = back; // the link / the list of changed forms is shown on this page
  }
  return vm;
}
const backTo = (ctx, path, extra = {}) => {
  const qs = new URLSearchParams({ project: String(ctx.project.id), ...extra, saved: String(ctx.req.query.action || '1') });
  return `${path}?${qs}`;
};
const link = (ctx, path, extra = {}) => `${path}?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const money = (cents) => `$${(Number(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;

// GHL-style header for the Contacts app: Smart Lists | Bulk Actions | Custom Fields | Tasks | Companies.
function contactsHead(ctx, active) {
  const L = ctx.labels || pn.DEFAULT_LABELS;
  return {
    // F1/B23: the H1 names the page you are on, not always Contacts.
    title: active === 'tasks' ? 'Tasks' : active === 'companies' ? L.companies.plural : L.contacts.plural,
    tabs: [
      { label: 'Smart Lists', href: link(ctx, '/crm/contacts'), active: active === 'lists' },
      { label: 'Bulk Actions', href: link(ctx, '/crm/contacts', { tab: 'bulk' }), active: active === 'bulk' },
      { label: 'Custom Fields', href: link(ctx, '/crm/custom-fields'), active: active === 'fields' },
      { label: 'Tasks', href: link(ctx, '/crm/tasks'), active: active === 'tasks' },
      { label: L.companies.plural, href: link(ctx, '/crm/companies'), active: active === 'companies' },
      { label: 'Custom Objects', href: link(ctx, '/crm/objects'), active: false }, // wave 2 lane 18: GHL-094
      { label: 'By type', href: link(ctx, '/crm/contacts', { tab: 'people' }), active: active === 'people' }, // lane F
      { label: 'Call Log', href: link(ctx, '/crm/contacts', { tab: 'calls' }), active: active === 'calls' }, // 266: GHL-372
      ...(can(ctx.req.auth, 'admin') ? [{ label: 'Restore', href: link(ctx, '/crm/contacts', { tab: 'restore' }), active: active === 'restore' }] : []), // r13-crm GHL #19
    ],
    actions: active === 'companies' ? [{ label: 'Export all', href: link(ctx, '/crm/export/companies.csv', { all: '1' }) }, { label: `+ Add ${L.companies.singular.toLowerCase()}`, href: link(ctx, '/crm/companies', { add: '1' }), primary: true }]
      : active === 'tasks' ? [{ label: '+ Add task', href: link(ctx, '/crm/tasks', { add: '1' }), primary: true }]
      : [{ label: 'Import', href: link(ctx, '/crm/contacts', { import: '1' }) }, { label: 'Import history', href: link(ctx, '/crm/contacts', { tab: 'imports' }) }, { label: `+ Add ${L.contacts.singular.toLowerCase()}`, href: link(ctx, '/crm/contacts', { add: '1' }), primary: true }],
  };
}
function opportunitiesHead(ctx, active, pipelineId) {
  const p = pipelineId ? { pipeline_id: String(pipelineId) } : {};
  const L = ctx.labels || pn.DEFAULT_LABELS;
  return {
    title: 'Leads and quotes',
    tabs: [
      { label: L.opportunities.plural, href: link(ctx, '/crm/opportunities', p), active: active === 'board' },
      { label: 'Forecast', href: link(ctx, '/crm/opportunities', { ...p, tab: 'forecast' }), active: active === 'forecast' },
      { label: 'Pipelines', href: link(ctx, '/crm/opportunities', { ...p, tab: 'pipelines' }), active: active === 'pipelines' },
      { label: 'Bulk Actions', href: link(ctx, '/crm/opportunities', { ...p, tab: 'bulk' }), active: active === 'bulk' },
    ],
    actions: [{ label: `+ Add ${L.opportunities.singular.toLowerCase()}`, href: link(ctx, '/crm/opportunities', { ...p, add: '1' }), primary: true }, { label: 'Pipeline admin', href: link(ctx, '/crm/opportunities', { ...p, tab: 'pipelines' }) }, { label: 'Import', href: link(ctx, '/crm/contacts', { import: '1', kind: 'deals' }) },
      ...(can(ctx.req.auth, 'admin') ? [{ label: 'Import LSA leads', href: link(ctx, '/crm/lsa', {}) }] : [])], // lsa-leads-2026-10-06: owner/admin only
  };
}

// HTML forms post custom fields as cf_<key>; JSON callers send values: { key: value }.
function fieldsFromForm(b) {
  const out = {};
  for (const [k, v] of Object.entries(b)) if (k.startsWith('cf_')) out[k.slice(3)] = Array.isArray(v) ? v[v.length - 1] : v;
  return out;
}

// ---------- Contacts ----------
const LIST_FILTER_KEYS = ['search', 'tag', 'tags_none', 'company_id', 'source', 'created_from', 'created_to', 'has_email', 'has_phone', 'deal', 'field_key', 'field_op', 'field_value', 'archived',
  'contact_type', 'owner', 'adv', 'regex', 'health']; // W1.1; KW Wave 1 F1: + health band
const KEEP_KEYS = [...LIST_FILTER_KEYS, 'list', 'sort', 'size', 'adv_present'];
// The list filters a request carries: the named keys, plus the advanced-filter rows (adv_<group>_<n>_<part>).
const filterInput = (src) => Object.fromEntries(Object.entries(src || {}).filter(([k, v]) => (LIST_FILTER_KEYS.includes(k) || k.startsWith('adv_')) && k !== 'adv_present' && v != null && v !== ''));
// The config form posts a checkbox as a hidden 0 plus the box; a repeated name arrives as a list, so a flag takes its last value.
const flagKeys = ['search_regex', 'dup_block', 'autosave'];
// The settings form orders a list with a position number and a Show box per row (<prefix>_pos_<key>, <prefix>_show_<key>).
const last = (v) => (Array.isArray(v) ? v[v.length - 1] : v);
function orderedFromForm(b, prefix, keys) {
  if (!keys.some(k => b[`${prefix}_pos_${k}`] !== undefined || b[`${prefix}_show_${k}`] !== undefined)) return undefined;
  return keys.map((k, i) => ({ k, i, pos: Number(last(b[`${prefix}_pos_${k}`])) || 100 + i, on: (b[`${prefix}_show_${k}`] !== undefined && String(last(b[`${prefix}_show_${k}`])) !== '0') || ['name', 'details'].includes(k) }))
    .filter(r => r.on).sort((a, b2) => a.pos - b2.pos || a.i - b2.i).map(r => r.k);
}
function configBody(b) {
  const out = {};
  for (const k of Object.keys(cfg.PROJECT_KEYS)) if (b[k] !== undefined) out[k] = flagKeys.includes(k) ? last(b[k]) : b[k];
  const forms = Object.keys(cfg.FORM_FIELDS);
  for (const [key, prefix, keys] of [['add_fields', 'add', forms], ['detail_fields', 'detail', forms.filter(k => !cfg.FORM_FIELDS[k].addOnly)], ['detail_sections', 'sec', cfg.DETAIL_SECTIONS.map(x => x.key)]]) {
    const v = orderedFromForm(b, prefix, keys); if (v) out[key] = v;
  }
  return out;
}
// W1.2: bulk delete / email / add-to-workflow on companies and records, and restoring what a bulk delete removed.
const mayDelete = (ctx, what) => { if (!deleteAllowed(ctx.req.auth)) throw Object.assign(new Error(`Only an owner or admin can delete ${what}.`), { crm: true, statusCode: 403 }); };
export const bulkObjectActions = (ctx) => ({
  'bulk-companies': (b, s) => { if (b.op === 'delete') mayDelete(ctx, 'companies'); return bw.bulkObjects(s, 'company', b); },
  'bulk-records': (b, s) => { if (b.op === 'delete') mayDelete(ctx, 'records'); return bw.bulkObjects(s, 'record', b); },
  'restore-deleted': (b, s) => { if (!deleteAllowed(ctx.req.auth)) throw Object.assign(new Error('Only an owner or admin can restore a deleted item.'), { crm: true, statusCode: 403 }); return bw.restoreDeleted(s, b); },
});
// These calendars accept a staff-chosen duration. Service and event calendars use their own fixed slots.
const allowsContactInterval = c => c.active && !['event', 'service'].includes(c.calendar_type);
async function bookContact(scope, input, isAdmin) {
  const contact = await crm.readContact(scope, input.contact_id);
  if (contact.archived_at || contact.merged_into_id) crm.fail(409, 'Restore the contact before booking an appointment');
  await assertCalendarView(scope, input.calendar_id, isAdmin);
  const calendar = await readCalendar(scope, input.calendar_id);
  if (!allowsContactInterval(calendar)) crm.fail(400, 'Choose an active appointment calendar');
  const start = localToIso(input.date, input.start_time, calendar.timezone);
  const end = localToIso(input.date, input.end_time, calendar.timezone);
  const duration = (Date.parse(end) - Date.parse(start)) / 60000;
  return bookAppointment(scope, { contact_id: contact.id, calendar_id: calendar.id, title: input.title,
    start_at: start, duration_minutes: duration, request_key: input.request_key });
}
registerTool('crm/contacts', async (ctx) => {
  if (!ctx.project) return noProject;
  const done = await perform(ctx, {
    'create': (b, s) => cx.createContactFull(s, b), // 105: + address, phones, description, status, lead source
    'add-contact': (b, s) => cx.createContactFull(s, b), // alias: queued approvals may be filed under this name — same handler as 'create'
    'update': (b, s) => cx.updateContactFull(s, b),
    'archive': (b, s) => crm.archiveContact(s, b),
    // 105
    'set-status': (b, s) => cx.setContactStatus(s, b),
    'create-status': (b, s) => cx.createContactStatus(s, b),
    'update-status': (b, s) => cx.updateContactStatus(s, b),
    'add-relation': (b, s) => cx.addRelation(s, b),
    'remove-relation': (b, s) => cx.removeRelation(s, b),
    'create-source': (b, s) => cx.createLeadSource(s, b),
    'archive-source': (b, s) => cx.archiveLeadSource(s, b),
    'seed-sources': (b, s) => leadSrc.seedStandard(s), // RX-w1-17: owner/admin (OWNER_ACTIONS), only on a click, only on an empty list
    'save-settings': (b, s) => cx.saveWorkspaceSettings(s, b),
    'new-job': async (b, s) => { await team.requirePerm(s, 'jobs.edit', 'Creating a job'); await team.requirePriceEdit(s, b, { create: true }); return cx.jobFromContact(s, { ...b, creation_source: creationSourceForCall(ctx.req, b.creation_source) }); }, // #83 gates; RX-w1-15: 'api' from REST API v1 / MCP
    'book-contact': (b, s) => bookContact(s, b, can(ctx.req.auth, 'admin')),
    'save-tags': (b, s) => crm.setTags(s, b),
    // W1.1
    'save-extras': (b, s) => cx.saveContactExtras(s, b),
    'add-follower': (b, s) => dw.addFollower(s, { ...b, kind: 'contact', id: b.contact_id }), // W1.2 (F-231)
    'remove-follower': (b, s) => dw.removeFollower(s, { ...b, kind: 'contact', id: b.contact_id }),
    'save-list-prefs': (b, s) => cfg.saveUserPrefs(s, b),
    'save-contact-config': (b, s) => cfg.saveProjectConfig(s, configBody(b)),
    'reset-contact-config': (b, s) => cfg.resetProjectConfig(s, b),
    'reject-duplicate': (b, s) => dupes.rejectPair(s, b),
    'unreject-duplicate': (b, s) => dupes.unrejectPair(s, b),
    'log-call': (b, s) => calls.logCall(s, b), // 266
    // KW Wave 1 (F1-F4): database health, the never-contacted worklist, per-contact AI summaries, the unified timeline.
    'health': (b, s) => b.contact_id ? healthMod.contactHealth(s, b.contact_id) : healthMod.projectHealth(s), // F1
    'recompute-health': async (b, s) => { await queueHealthRecompute(s); return { queued: true }; }, // F1
    'never-contacted': (b, s) => neverContacted.listNeverContacted(s, { limit: b.limit, offset: b.offset }), // F2
    'worklist-call': (b, s) => neverContacted.recordWorklistAction(s, b.contact_id, 'call', b), // F2
    'worklist-text': (b, s) => neverContacted.recordWorklistAction(s, b.contact_id, 'text', b), // F2
    'worklist-skip': (b, s) => neverContacted.recordWorklistAction(s, b.contact_id, 'skip', b), // F2
    'worklist-contacted': (b, s) => neverContacted.recordWorklistAction(s, b.contact_id, 'contacted', b), // F2
    'summary': (b, s) => contactSummary.latestSummary(s, b.contact_id), // F3
    'summarize': async (b, s) => { await queueContactSummary(s, b.contact_id); return { queued: true, contact_id: Number(b.contact_id) }; }, // F3
    'summarize-stale': async (b, s) => { // F3: ONE Tier-2 approval covers the batch; approving it runs summarize-batch.
      const stale = await contactSummary.staleSummaryContacts(s, { limit: 50 });
      const a = await queueApproval(s.workspaceId, { projectId: s.projectId, tool: 'crm/contacts', action: 'summarize-batch', tier: 2,
        payload: { limit: 50 }, requester: { user_id: s.userId ?? null, via: 'contacts-ui' },
        reason: `Refresh the AI summary for ${stale.length} contact(s) whose records changed since their last summary, or who have none yet.`,
        facts: [`${stale.length} stale contact(s) in this project`, 'Each summary is generated on the job queue from that contact\u2019s own records only'] });
      return { approval_id: a.id, stale: stale.length };
    },
    'summarize-batch': async (b, s) => { // F3: runs only as an approved harness approval, never as a bare request.
      if (!ctx.req?.auth?.harnessApproval) throw Object.assign(new Error('That action runs only by approving the batch request it was filed under.'), { crm: true, statusCode: 403 });
      const stale = await contactSummary.staleSummaryContacts(s, { limit: Math.min(200, Number(b.limit) || 50) });
      for (const c of stale) await queueContactSummary(s, c.id);
      return { queued: stale.length };
    },
    'timeline': async (b, s) => contactTimeline(s, b.contact_id, { limit: b.limit, cursor: b.cursor, kind: b.kind, hideMoney: !(await team.can(s, 'money.view')) }), // F4
    'add-note': (b, s) => crm.addNote(s, b),
    'contact-ai': (b, s) => contactAi.runContactAction(s, { contact_id: b.contact_id, action: b.ai_action }), // F12: drafts only, never sends
    'save-profile': (b, s) => prof.saveProfile(s, b), // lane F
    'record-consent': (b, s) => prof.recordConsent(s, b),
    'add-contact-type': (b, s) => prof.addType(s, b),
    'import-preview': (b, s) => imp.previewImport(s, b),
    'import-apply': (b, s) => imp.applyImport(s, b),
    'hubspot-connect': (b, s) => hsLive.connectHubspot(s, b), // Batch R2 D-A1-159
    'hubspot-disconnect': (b, s) => hsLive.disconnectHubspot(s),
    'hubspot-pull': (b, s) => hsLive.pullHubspot(s),
    'save-auto-company': (b, s) => imp.saveAutoCompany(s, b), // W1.4 D-A1-006
    'save-fields': (b, s) => depth.saveFieldValues(s, { ...b, object_type: 'contact', record_id: b.contact_id, values: b.values ?? fieldsFromForm(b) }),
    'upload-field-file': (b, s) => ffl.attachFieldFile(s, b), 'remove-field-file': (b, s) => ffl.removeFieldFile(s, b), // W1.5 D-A1-005
    'set-company': (b, s) => depth.setContactCompany(s, b),
    'bulk': async (b, s) => {
      if (b.op === 'delete') { if (!deleteAllowed(ctx.req.auth)) throw Object.assign(new Error('Only an owner or admin can delete contacts.'), { crm: true, statusCode: 403 }); return bw.bulkDeleteContacts(s, b); }
      if (b.op === 'email') return bw.bulkEmailContacts(s, b);
      if (b.op !== 'add-to-workflow') return depth.bulkAction(s, b);
      // "Add to workflow" from Smart Lists / Bulk Actions: ticked ids, or every contact in a smart list (up to 1,000).
      let ids = (Array.isArray(b.ids) ? b.ids : b.ids ? [b.ids] : []).map(Number).filter(Boolean);
      if (!ids.length && b.list_id) ids = (await depth.queryContacts(s, (await depth.readSmartList(s, b.list_id)).filters, { limit: 1000 })).items.map(c => c.id);
      const r = await enrollManual(s, { workflow_id: b.workflow_id, contact_ids: ids, source: 'bulk' });
      return { op: 'add-to-workflow', matched: ids.length, changed: r.enrolled };
    },
    ...bulkObjectActions(ctx),
    'save-list': (b, s) => depth.saveSmartList(s, { ...b, list_id: String(b.list_id || '') === neverContacted.NEVER_CONTACTED_LIST_ID ? undefined : b.list_id, filters: b.filters ?? filterInput(b) }), // KW Wave 1 F2: saving over the built-in list saves a new list instead
    'delete-list': (b, s) => { if (String(b.list_id || '') === neverContacted.NEVER_CONTACTED_LIST_ID) throw Object.assign(new Error('The Never contacted list is built in and cannot be deleted.'), { crm: true, statusCode: 400 }); return depth.deleteSmartList(s, b); }, // KW Wave 1 F2
    'merge': (b, s) => depth.mergeContacts(s, b),
    'delete-contact': (b, s) => crm.deleteContact(s, b), // r12-crm BUG-057
    'move-project-preview': (b, s) => moveProject.previewMove(s, b), // Move to project: the plan, nothing written
    'move-project': (b, s) => moveProject.moveToProject(s, b),
    'set-note-label': (b, s) => noteLabels.setNoteLabel(s, b), // W4.7 lane H D-A3-099 (404 while CRM_NOTE_LABELS is off)
    'update-note': (b, s) => crm.updateNote(s, b), // wave 2 lane 9 (GHL-428): editing a note raises the Note Changed trigger
    'delete-note': (b, s) => crm.deleteNote(s, b),
    // r13-crm GHL #19: owner/admin (or their write key, like delete) bring a soft-deleted contact back.
    'restore-contact': (b, s) => { if (!deleteAllowed(ctx.req.auth)) throw Object.assign(new Error('Only an owner or admin can restore a deleted contact.'), { crm: true, statusCode: 403 }); return cx.restoreContact(s, b); },
  });
  const s = scopeOf(ctx); const q = ctx.req.query;
  const tab = q.tab === 'imports' ? 'imports' : q.tab === 'bulk' ? 'bulk' : q.tab === 'restore' ? 'restore' : q.tab === 'calls' ? 'calls' : q.tab === 'people' ? 'people' : 'lists'; // r13-crm: + restore; 266: + calls
  const bulkRestoreOn = config.crm?.bulkJobs === true && can(ctx.req.auth, 'admin');
  let restoreRun = null;
  let restoreRunError = null;
  if (bulkRestoreOn && tab === 'restore' && q.bulk_run !== undefined) {
    try { restoreRun = await cx.listDeletedContactsForRun(s, q.bulk_run); }
    catch (e) { if (!e.crm) throw e; restoreRunError = { message: e.message, status: e.statusCode || 400 }; }
  }
  const savedLists = await depth.listSmartLists(s);
  // KW Wave 1 F2: the built-in Never contacted list rides along with the saved smart lists, with its live count.
  const neverCount = await neverContacted.neverContactedCount(s);
  const lists = [...savedLists, { id: neverContacted.NEVER_CONTACTED_LIST_ID, name: 'Never contacted', system: true, count: neverCount }];
  const onNeverList = String(q.list || '') === neverContacted.NEVER_CONTACTED_LIST_ID;
  let activeList = null;
  if (onNeverList) activeList = { id: neverContacted.NEVER_CONTACTED_LIST_ID, name: 'Never contacted', system: true };
  else if (q.list) { try { activeList = await depth.readSmartList(s, q.list); } catch (e) { if (!e.crm) throw e; } }
  const adhoc = onNeverList ? {} : filterInput(q);
  const baseFilters = activeList ? { ...activeList.filters } : {};
  if (Object.keys(adhoc).some(k => k === 'adv' || k.startsWith('adv_')) || q.adv_present) delete baseFilters.adv; // the form's rows replace a saved list's
  let filters; let filterError = '';
  try { filters = depth.normalizeFilters({ ...baseFilters, ...adhoc }); }
  catch (e) { if (!e.crm) throw e; filters = {}; filterError = e.message; }
  // W1.1: columns, rows per page and sorting
  const userPrefs = await cfg.userConfig(s); const conf = await cfg.projectConfig(s);
  const size = cfg.PAGE_SIZES.includes(Number(q.size)) ? Number(q.size) : userPrefs.page_size;
  const offsetIn = q.offset != null && q.offset !== '' ? Math.max(0, Number(q.offset) || 0) : (Math.max(1, Number(q.page) || 1) - 1) * size;
  const sort = cfg.sortOf(q.sort);
  let list;
  if (onNeverList) { // KW Wave 1 F2: the worklist reads its own touch-based predicate, oldest first
    const nc = await neverContacted.listNeverContacted(s, { limit: size, offset: offsetIn });
    list = { items: nc.contacts, total: nc.total, offset: offsetIn, limit: size, filters: {}, sort: null };
  } else {
    try { list = await depth.queryContacts(s, filters, { limit: size, offset: offsetIn, sort }); }
    catch (e) { if (!e.crm) throw e; filterError = e.message; list = await depth.queryContacts(s, {}, { limit: size, offset: 0, sort }); }
  }
  const paging = { size, sizes: cfg.PAGE_SIZES, total: list.total, pages: Math.max(1, Math.ceil(list.total / size)), page: Math.floor(list.offset / size) + 1 };
  const keepQ = new URLSearchParams({ project: String(ctx.project.id) });
  for (const [k, v] of Object.entries(q)) if ((KEEP_KEYS.includes(k) || k.startsWith('adv_')) && v != null && v !== '' && k !== 'offset') [].concat(v).forEach(one => keepQ.append(k, one));
  const contacts = await cx.decorateContacts(s, list.items); // 105: tags + display_name + address_line
  const objTypes = await listObjectTypes(s).catch(() => []);
  const objShown = userPrefs.list_columns.filter(k => cfg.OBJECT_COL.test(k) && objTypes.some(t => `object:${t.id}` === k));
  if (objShown.length) { const linked = await cfg.linkedObjectNames(s, contacts.map(c => c.id), objShown.map(k => Number(k.slice(7)))); for (const c of contacts) c.assoc = linked[c.id] || {}; }
  const selectedId = Number(q.contact || (['add-note', 'update-note', 'set-note-label', 'book-contact'].includes(done.action) ? q.contact_id : 0)) || null;
  let selected = null; let notes = []; let selectedFields = {};
  let relations = []; let jobs = []; let feed = []; let feedContactId = selectedId;
  let journey = null; // journey Task 11: the contact's latest deal on the journey
  if (selectedId) {
    try {
      selected = await crm.readContact(s, selectedId); notes = await crm.listNotes(s, selectedId);
      if (noteLabels.noteLabelsOn()) { const lab = await noteLabels.labelsFor(s, notes.map((n) => n.id)); notes = notes.map((n) => ({ ...n, label_color: lab.get(Number(n.id)) || '' })); }
      selectedFields = (await depth.fieldValues(s, 'contact', [selectedId])).get(selectedId) || {};
      const hideMoney = !(await team.can(s, 'money.view')); // #83: the contact's jobs and Job Log lines carry amounts
      [relations, jobs] = await Promise.all([cx.listRelations(s, selectedId), cx.jobsForContact(s, selectedId, { hideMoney })]);
      const related = relations.find(row => Number(row.related_contact_id) === Number(q.feed_contact));
      if (related) feedContactId = Number(related.related_contact_id);
      feed = await cx.contactFeed(s, feedContactId, { kind: cx.FEED_KINDS.includes(q.feed) ? q.feed : '', search: q.feed_q || '', hideMoney });
      selected.address_line = cx.addressLine(selected);
      selected.birthday_str = selected.birthday instanceof Date ? selected.birthday.toISOString().slice(0, 10) : selected.birthday ? String(selected.birthday).slice(0, 10) : '';
      selected.has_photo = !!(await dbq('SELECT 1 AS x FROM crm_contact_photos WHERE contact_id=? AND workspace_id=? AND project_id=?', [selectedId, s.workspaceId, s.projectId])).length;
      journey = await stepperForContact(s, selectedId);
    } catch (e) { if (!e.crm) throw e; }
  }
  const stats = await crm.dashboard(s);
  const settings = await cx.workspaceSettings(s); // 105
  const vm = {
    state: 'ok', view: 'crm-contacts', head: contactsHead(ctx, tab),
    kpis: [{ label: (ctx.labels || pn.DEFAULT_LABELS).contacts.plural, value: stats.contacts }, { label: 'Open deals', value: stats.opportunities }, { label: 'Open tasks', value: stats.openTasks }, { label: 'Active forms', value: stats.forms }],
    source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    extra: {
      labels: ctx.labels, // Batch R2 D-A1-036: the renamed object words reach the page body, not only the head
      tab, contacts, total: list.total, offset: list.offset, limit: list.limit,
      contactExportColumns: tab === 'people' && config.crm.contactExportPick && (await team.can(s, 'jobs.view'))
        ? PICK_COLUMNS.map(({ key, label }) => ({ key, label })) : null,
      filters: { search: q.search || '', tag: q.tag || '', archived: q.archived === 'true' || q.archived === '1', applied: list.filters },
      // W1.1
      paging, sort: list.sort, keepQs: keepQ.toString(), filterError, userPrefs, config: conf, allColumns: cfg.LIST_COLUMNS,
      showCols: userPrefs.list_columns.map(k => cfg.LIST_COLUMNS.find(c => c.key === k && !c.locked) || (objTypes.find(t => `object:${t.id}` === k) ? { key: k, label: objTypes.find(t => `object:${t.id}` === k).plural, sort: null } : null)).filter(Boolean),
      objectColumns: objTypes.map(t => ({ key: `object:${t.id}`, label: t.plural })),
      owners: await dealRec.members(s), formFields: cfg.FORM_FIELDS, addFields: conf.add_fields, detailFields: conf.detail_fields, sections: cfg.orderedSections(conf), sectionDefs: cfg.DETAIL_SECTIONS, searchFieldDefs: cfg.SEARCH_FIELDS,
      contactTypes: await prof.listTypes(s), objectTypes: objTypes,
      advFields: adv.fieldsForUi(), advOps: { date: adv.DATE_OPS, string: adv.STRING_OPS, number: adv.NUMBER_OPS, enum: adv.ENUM_OPS, dnd: adv.DND_OPS, assoc: adv.ASSOC_OPS }, advUnits: adv.UNITS,
      advGroups: list.filters.adv || [], regexAllowed: conf.search_regex, regexOn: !!list.filters.regex,
      // D-A4-139 (Batch C UI): the group picker beside the value box when the community-group filter field is on.
      advCommunityGroups: config.crm.communityGroupFilter ? (await dbq("SELECT id, title FROM mem_groups WHERE workspace_id=? AND project_id=? AND status='active' ORDER BY title LIMIT 200", [s.workspaceId, s.projectId])).map((g) => ({ id: Number(g.id), title: g.title })) : null,
      readExtraList: cfg.readExtraList, canMoney: await team.can(s, 'money.view'), contactPayments: selected && (await team.can(s, 'money.view')) ? await payW61.paymentsFor(s, { contactId: Number(selected.id) }) : null, // W6.1 D-A6-021
      rejected: tab === 'bulk' ? await dupes.listRejected(s) : [],
      runs: tab === 'bulk' ? await bulkRuns.listRuns(s, config.crm.bulkRunLog ? { status: q.run_status, kind: q.run_kind } : {}) : [], runFilter: { status: q.run_status || '', kind: q.run_kind || '' }, bulkRunLog: config.crm.bulkRunLog, deletedItems: tab === 'bulk' && can(ctx.req.auth, 'admin') ? [...await bw.listDeleted(s, 'company'), ...await bw.listDeleted(s, 'record')] : [], // W1.2
      compare: tab === 'bulk' && q.compare ? await dupes.compareContacts(s, { ids: String(q.compare).split(',') }).catch(() => null) : null,
      lists, activeList: activeList ? { id: activeList.id, name: activeList.name, system: !!activeList.system } : null,
      neverContacted: { active: onNeverList, count: neverCount }, // KW Wave 1 F2
      contactSummary: selectedId && selected ? await contactSummary.latestSummary(s, selectedId) : null, // KW Wave 1 F3
      contactHealth: selectedId && selected ? await healthMod.contactHealth(s, selectedId).catch(() => null) : null, // KW Wave 1 F1
      noteColors: noteLabels.noteLabelsOn() ? noteLabels.NOTE_COLORS : null,
      contactBooking: selected && !selected.archived_at && !selected.merged_into_id && can(ctx.req.auth, 'write') ? {
        key: randomUUID(),
        calendars: (await visibleCalendars(s, (await listCalendars(s)).filter(allowsContactInterval), can(ctx.req.auth, 'admin')))
          .map(({ id, name, timezone }) => ({ id, name, timezone })),
      } : null,
      selected, journey, notes, selectedTasks: selectedId && selected ? await tk.listTasksFull(s, { status: 'all', contact_id: selectedId }).catch(() => []) : [], selectedFields, fields: await depth.listFields(s, 'contact'), companies: await depth.listCompanies(s),
      tagsAll: await depth.listTags(s), tagColors: await depth.tagColors(s), duplicates: tab === 'bulk' ? await depth.findDuplicates(s) : [],
      activity: stats.activity, importPreview: done.action === 'import-preview' ? done.result : null, importCsv: done.action === 'import-preview' ? String(q.csv ?? '') : '',
      imports: tab === 'imports' ? await imp.listImports(s) : [], importRuns: tab === 'imports' ? await importRuns.listRuns(s).catch(() => []) : [], hubspot: tab === 'imports' ? await hsLive.hubspotStatus(s) : null, importKind: q.kind === 'deals' ? 'deals' : 'contacts', importOpts: { presets: imp.PRESETS, modes: imp.MODES, verify: imp.VERIFY, contactTargets: imp.CONTACT_TARGETS, dealTargets: imp.DEAL_TARGETS, codes: imp.ERROR_CODES }, autoCompany: await autoCo.getSetting(s), errorReport: q.errors ? await imp.errorReport(s, q.errors).catch((e) => { if (!e.crm) throw e; return null; }) : null, // W1.4 saved: q.saved || '',
      adding: q.add === '1', importing: q.import === '1', openSources: q.open === 'sources', canManage: can(ctx.req.auth, 'admin'), bulkOps: depth.BULK_OPS,
      workflows: (await listWorkflows(s)).filter(w => w.status === 'published'),
      enrollments: selected ? await wfHist.countEnrollments(s, selected.id).catch(() => 0) : 0, enrollmentsOn: wfHist.contactHistoryOn(), // KW Wave 2 F7c: count in the record header, panel on by default
      aiActions: contactAi.ACTIONS, aiResult: done.action === 'contact-ai' ? done.result : null, // KW Wave 3 F12
      // 105
      statuses: await cx.listContactStatuses(s, { includeArchived: true }), leadSources: await cx.listLeadSources(s, { includeArchived: true }), settings, nameFormats: cx.NAME_FORMATS, countries: cx.COUNTRIES,
      relations, jobs, feed, feedContactId, feedKinds: cx.FEED_KINDS, feedKind: cx.FEED_KINDS.includes(q.feed) ? q.feed : '', feedSearch: q.feed_q || '',
      pickable: selectedId ? contacts.filter(c => c.id !== selectedId).map(c => ({ id: c.id, name: c.name })) : [],
      bulkRestoreOn, restoreRun, restoreRunError,
      deleted: tab === 'restore' && can(ctx.req.auth, 'admin') && !restoreRunError ? (restoreRun ? restoreRun.contacts : await cx.listDeletedContacts(s)) : [],
      // 266: call log
      dispositions: await callDispositions(s), callReport: tab === 'calls' ? await calls.callReport(s, q) : null,
      people: tab === 'people' ? await prof.listForView(s, { type: q.type, search: q.search }) : [], peopleTypes: tab === 'people' ? await prof.listTypes(s) : null, peopleFilter: { type: q.type || '', search: q.search || '' }, listColumns: crules.LIST_COLUMNS,
      ...(config.crm.membersPortalW84 && selectedId && selected ? { memberPortal: await memberPortalPanel(s, selectedId) } : {}), // W8.4: only with the flag on
      profile: selectedId && selected ? await prof.getProfile(s, selectedId) : null, jobGroups: crules.groupJobs(jobs || []), noteHtml: crules.noteHtml, noteMax: crules.NOTE_MAX, noteTypeLabels: NOTE_TYPE_LABELS, consentChannels: crules.CONSENT_CHANNELS, consentSources: crules.CONSENT_SOURCES, rowActions: crules.rowActions,
      intakeAttribution: selectedId ? await attributionForContact(s, selectedId) : [],
      moveTargets: selected && can(ctx.req.auth, 'admin') ? await moveTargetsFor(s) : [], movePlan: done.action === 'move-project-preview' && done.result ? done.result : null, // Move to project
      selectedFollowers: selectedId && selected ? await dw.listFollowers(s, 'contact', selectedId) : [], followerMax: dw.FOLLOWER_MAX,
      selectedCalls: selectedId && selected ? await calls.contactCalls(s, selectedId) : [], dispositionsAll: tab === 'calls' ? await calls.listDispositions(s, { includeArchived: true }) : [],
    },
  };
  if (done.action === 'move-project' && done.result?.moved && done.result.plan?.ids?.contacts?.length) return finish(ctx, vm, done, `/crm/contacts?${new URLSearchParams({ project: String(done.result.plan.target_project.id), contact: String(done.result.plan.ids.contacts[0]), saved: 'move-project' })}`); // land on the moved contact
  if (done.action === 'new-job' && done.result?.id) return finish(ctx, vm, done, `/field/job?${new URLSearchParams({ project: String(ctx.project.id), job: String(done.result.id), saved: 'create' })}`); // 105: land on the new job
  const keep = {};
  if (selectedId && done.action !== 'merge' && done.action !== 'delete-contact') keep.contact = String(selectedId);
  if (done.action === 'create' && done.result?.id) keep.contact = String(done.result.id); // 105: open the new record
  if (done.action === 'restore-contact' && done.result?.id) keep.contact = String(done.result.id); // r13-crm: open the restored record
  if (done.action === 'bulk' || done.action === 'merge') keep.tab = 'bulk';
  if (done.action === 'bulk' && done.result?.restore_run_id && bulkRestoreOn) {
    keep.tab = 'restore';
    keep.bulk_run = String(done.result.restore_run_id);
  }
  if (done.action === 'restore-contact' && restoreRun?.tracked && done.result?.id) {
    delete keep.contact;
    keep.tab = 'restore';
    keep.bulk_run = String(restoreRun.id);
  }
  if (restoreRunError && ctx.req.method !== 'POST') vm.statusCode = restoreRunError.status;
  if (done.action === 'import-apply') keep.tab = 'imports'; // W1.4: land on the import history, where the result is listed
  if (String(done.action || '').startsWith('hubspot-')) keep.tab = 'imports'; // Batch R2 D-A1-159
  if (done.action === 'save-list' && done.result?.id) keep.list = String(done.result.id);
  if (String(done.action || '').startsWith('worklist-')) { delete keep.contact; keep.list = neverContacted.NEVER_CONTACTED_LIST_ID; } // KW Wave 1 F2: stay on the worklist
  return finish(ctx, vm, done, done.action ? backTo(ctx, '/crm/contacts', keep) : null);
}, { cost: 'local' });

// ---------- Companies ----------
registerTool('crm/companies', async (ctx) => {
  if (!ctx.project) return noProject;
  const done = await perform(ctx, {
    'create-company': (b, s) => depth.createCompany(s, b),
    'update-company': (b, s) => depth.updateCompany(s, b),
    'save-fields': (b, s) => depth.saveFieldValues(s, { ...b, object_type: 'company', record_id: b.company_id, values: b.values ?? fieldsFromForm(b) }),
    'upload-field-file': (b, s) => ffl.attachFieldFile(s, b), 'remove-field-file': (b, s) => ffl.removeFieldFile(s, b), // W1.5 D-A1-005
    'delete-company': (b, s) => depth.deleteCompany(s, b), // r12-crm BUG-057
    ...bulkObjectActions(ctx), // W1.2
    // W1.3
    'save-company-meta': (b, s) => cw.saveCompanyMeta(s, b),
    'save-company-columns': (b, s) => cw.saveCompanyColumns(s, b),
    'save-company-list': (b, s) => cw.saveCompanyList(s, b),
    'delete-company-list': (b, s) => cw.deleteCompanyList(s, b),
    'company-import-preview': (b, s) => cw.previewCompanyImport(s, b),
    'company-import-apply': (b, s) => cw.applyCompanyImport(s, b),
    // W1.4: the side panel
    'add-panel-note': (b, s) => pn.addPanelNote(s, { ...b, kind: 'company', id: b.company_id }),
    'delete-panel-note': (b, s) => pn.deletePanelNote(s, b),
    'link-conversations': (b, s) => pn.linkConversations(s, { ...b, kind: 'company', id: b.company_id }),
    'start-conversation': (b, s) => pn.startConversation(s, { ...b, kind: 'company', id: b.company_id }),
    'link-appointments': (b, s) => pn.linkAppointments(s, { ...b, kind: 'company', id: b.company_id }),
    'book-for': (b, s) => pn.bookFor(s, { ...b, kind: 'company', id: b.company_id }),
  });
  const s = scopeOf(ctx); const q = ctx.req.query;
  // W1.3: a saved company list, then the filters typed on the page on top of it; sort and columns
  let activeList = null; let filterError = '';
  let typed = {}; let list = { items: [], filters: {}, sort: 'name', dir: 'asc' };
  try {
    if (q.list) activeList = await cw.readCompanyList(s, q.list);
    typed = Object.fromEntries(cw.FILTER_KEYS.filter(k => q[k] !== undefined && q[k] !== '').map(k => [k, q[k]]));
    list = await cw.queryCompanies(s, { filters: { ...(activeList?.filters || {}), ...typed }, sort: q.sort || activeList?.sort, dir: q.dir || activeList?.dir });
  } catch (e) { if (!e.crm) throw e; filterError = e.message; }
  const companies = list.items;
  const columns = activeList?.columns?.length && !q.columns ? activeList.columns : await cw.companyColumns(s);
  let selected = null; let members = []; let values = {}; let panel = null;
  if (q.company) {
    selected = companies.find(c => c.id === Number(q.company)) || (await cw.queryCompanies(s, { ids: [q.company], filters: { archived: false } })).items[0] || (await cw.queryCompanies(s, { ids: [q.company], filters: { archived: true } })).items[0] || null;
    if (selected) {
      members = (await depth.queryContacts(s, { company_id: selected.id }, { limit: 200 })).items;
      values = (await depth.fieldValues(s, 'company', [selected.id])).get(selected.id) || {};
      panel = { ...(await pn.readPanel(s, { kind: 'company', id: selected.id, notes_search: q.notes_search, notes_source: q.notes_source })), ...pn.neighbours(companies.map(c => c.id), selected.id) }; // W1.4 D-A1-026
    }
  }
  const vm = {
    state: 'ok', view: 'crm-companies', head: contactsHead(ctx, 'companies'),
    kpis: [{ label: (ctx.labels || pn.DEFAULT_LABELS).companies.plural, value: companies.length }],
    source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    extra: { workflows: (await listWorkflows(s)).filter(w => w.status === 'published'), companies, selected, members, values, fields: await depth.listFields(s, 'company'), search: q.search || '', adding: q.add === '1', canManage: can(ctx.req.auth, 'admin') /* r12-crm: Delete company */,
      // W1.3
      filters: list.filters, filterError, sort: list.sort, dir: list.dir, columns, columnChoices: cw.COMPANY_COLUMNS, fieldChoices: await cw.fieldChoices(s), lists: await cw.listCompanyLists(s), activeList, tagChoices: await cw.allTags(s),
      panel, hideEmpty: q.hide_empty === '1', calendars: panel ? (await dbq('SELECT id, name FROM crm_calendars WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY name LIMIT 100', [s.workspaceId, s.projectId])) : [], labels: ctx.labels,
      owners: await dealRec.members(s), importPreview: done.action === 'company-import-preview' ? done.result : null, shares: cw.SHARES, importModes: cw.IMPORT_MODES,
      exportCsv: q.export === 'csv' ? await cw.exportCompaniesCsv(s, { filters: { ...(activeList?.filters || {}), ...typed }, sort: list.sort, dir: list.dir, ids: q.ids }) : null },
  };
  return finish(ctx, vm, done, done.action ? backTo(ctx, '/crm/companies', done.action === 'save-company-list' && done.result?.id ? { list: String(done.result.id) } : q.company && done.action !== 'delete-company' ? { company: String(q.company), ...(q.ptab ? { ptab: String(q.ptab) } : {}) } : {}) : null);
}, { cost: 'local' });

// ---------- Custom Fields (+ custom values, tags, lost reasons) ----------
const FIELD_TABS = ['contact', 'opportunity', 'company', 'values', 'merge-fields', 'tags', 'lost-reasons', 'dispositions', 'labels'];
registerTool('crm/custom-fields', async (ctx) => {
  if (!ctx.project) return noProject;
  const done = await perform(ctx, {
    'create-field': (b, s) => depth.createField(s, b),
    'update-field': (b, s) => depth.updateField(s, b),
    'save-custom-value': (b, s) => depth.saveCustomValue(s, b),
    'save-value-text': (b, s) => depth.saveCustomValueText(s, b), // Batch R2 D-A1-101
    'delete-custom-value': (b, s) => depth.deleteCustomValue(s, b),
    'rename-tag': (b, s) => depth.renameTag(s, b),
    'create-tag': (b, s) => depth.createTag(s, b), // W1.1 (GHL-127): a tag made on purpose, with a category and a description
    'update-tag': (b, s) => depth.updateTagMeta(s, b),
    'set-tag-color': (b, s) => depth.setTagColor(s, b), // 266
    'bulk-tags': (b, s) => bw.bulkTags(s, b), // W1.2 (F-245, D-A1-046)
    'create-disposition': (b, s) => calls.createDisposition(s, b),
    'update-disposition': (b, s) => calls.updateDisposition(s, b),
    'delete-tag': (b, s) => depth.deleteTag(s, b),
    'create-lost-reason': (b, s) => depth.createLostReason(s, b),
    'delete-lost-reason': (b, s) => depth.deleteLostReason(s, b), // r12-crm BUG-057
    'merge-lost-reason': (b, s) => depth.mergeLostReason(s, b),
    // W1.4
    'save-field-rules': (b, s) => fw14.saveFieldRules(s, b),
    'save-folder': (b, s) => fw14.saveFolder(s, b),
    'delete-folder': (b, s) => fw14.deleteFolder(s, b),
    'bulk-fields': (b, s) => fw14.bulkFields(s, b),
    'save-labels': (b, s) => pn.saveLabels(s, b),
  });
  const s = scopeOf(ctx); const q = ctx.req.query;
  const tab = FIELD_TABS.includes(q.tab) ? q.tab : 'contact';
  const extra = { tab, tabs: FIELD_TABS, canManage: can(ctx.req.auth, 'admin'), types: depth.FIELD_TYPES };
  if (['contact', 'opportunity', 'company'].includes(tab)) { extra.fields = await depth.listFields(s, tab, { includeArchived: true }); extra.folders = await fw14.listFolders(s, tab); extra.maxRules = fw14.MAX_RULES; } // W1.4
  if (tab === 'labels') { extra.labels = await pn.getLabels(s); extra.defaults = pn.DEFAULT_LABELS; }
  if (tab === 'values') { extra.values = await depth.listCustomValues(s); if (config.crm?.customValueLangs) { extra.valueTexts = await depth.listCustomValueTexts(s); const { OUTBOUND_LANGUAGES } = await import('../i18n.js'); extra.valueLangs = OUTBOUND_LANGUAGES.filter((l) => l.code !== 'en'); } }
  if (tab === 'merge-fields') extra.mergeList = await mergeList(s); // W1.5 D-A1-124: every token, with the fallback syntax
  if (tab === 'tags') {
    const all = await depth.listTags(s); const cat = q.category == null ? '' : String(q.category);
    extra.tags = cat ? all.filter(t => t.category === cat) : all; extra.palette = depth.TAG_COLORS;
    extra.categories = [...new Set(all.map(t => t.category).filter(Boolean))].sort(); extra.category = cat; extra.tagMax = { category: depth.TAG_CATEGORY_MAX, description: depth.TAG_DESCRIPTION_MAX };
  }
  if (tab === 'dispositions') { await calls.ensureDefaults(s); extra.dispositions = await calls.listDispositions(s, { includeArchived: true }); extra.palette = depth.TAG_COLORS; }
  if (tab === 'lost-reasons') extra.reasons = await depth.listLostReasons(s);
  const vm = {
    state: 'ok', view: 'crm-custom-fields', head: contactsHead(ctx, 'fields'),
    source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    extra,
  };
  const keepTab = done.action === 'create-field' || done.action === 'update-field' ? (q.object_type || tab) : tab;
  return finish(ctx, vm, done, done.action ? backTo(ctx, '/crm/custom-fields', { tab: keepTab }) : null);
}, { cost: 'local' });

// ---------- Opportunities (slug: pipelines) ----------
// A deal's own page is this same tool with ?opportunity=<id> (the link the new-lead alert already used). The actions below
// answer with that page, so a JSON caller gets the deal, its notes and its tasks back.
const DEAL_PAGE_ACTIONS = new Set(['add-deal-contact', 'remove-deal-contact', 'add-deal-file', 'delete-deal-file', 'save-deal', 'add-deal-note', 'delete-deal-note', 'add-deal-task', 'complete-deal-task', 'add-follower', 'remove-follower']);
// The page types dollars; a login without money.view never changes a deal's value (it never sees it either).
async function dealFormValue(b, s) {
  if (await team.can(s, 'money.view')) return dealValue(b);
  const { amount, amount_cents, ...rest } = b;
  return rest;
}
async function dealPage(ctx, s, dealId, done) {
  const hideMoney = !(await team.can(s, 'money.view'));
  let rec;
  try { rec = await dealRec.readDealRecord(s, dealId, { hideMoney }); }
  catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  const vm = {
    state: 'ok', view: 'crm-deal', head: opportunitiesHead(ctx, 'board', rec.deal.pipeline_id), kpis: [],
    source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    extra: { ...rec, intakeFields: (await attributionByOpportunity(s, [rec.deal.id])).get(Number(rec.deal.id)) || [], dealContacts: await dx.listDealContacts(s, dealId), dealFiles: await dx.listDealFiles(s, dealId), dealPayments: hideMoney ? null : await payW61.paymentsFor(s, { dealId: Number(rec.deal.id) }), // W1.3 D-A1-077, D-A1-076; W6.1 D-A6-021
      followers: await dw.listFollowers(s, 'deal', dealId), followerMax: dw.FOLLOWER_MAX, members: await dealRec.members(s), hideMoney, canWrite: can(ctx.req.auth, 'write'), canManage: can(ctx.req.auth, 'admin'), me: s.userId, noteMax: NOTE_MAX, noteHtml, saved: ctx.req.query.saved || '' },
  };
  return finish(ctx, vm, done, done.action ? backTo(ctx, '/crm/opportunities', { opportunity: String(rec.deal.id) }) : null);
}
registerTool('crm/opportunities', async (ctx) => {
  if (!ctx.project) return noProject;
  const done = await perform(ctx, {
    'create-pipeline': (b, s) => crm.createPipeline(s, b),
    'create-stage': (b, s) => crm.createStage(s, b),
    'update-stage': async (b, s) => { if (b.color_off === '1') b = { ...b, color: '' }; const r = await crm.updateStage(s, b); if (b.color !== undefined || b.win_probability !== undefined) await pw.saveStageLook(s, b); return r; }, // W1.3
    'delete-stage': (b, s) => crm.deleteStage(s, b),
    'create-deal': (b, s) => crm.createOpportunityTx(s, dealValue(b)),
    'create_opportunity': (b, s) => crm.createOpportunityTx(s, dealValue(b)), // alias of 'create-deal'
    'new_opportunity': (b, s) => crm.createOpportunityTx(s, dealValue(b)), // alias of 'create-deal'
    'add-deal': (b, s) => crm.createOpportunityTx(s, dealValue(b)), // alias of 'create-deal'
    'create-contact': (b, s) => crm.createContactTx(s, b), // pipelines rebuild: add a person without leaving the board
    'move': (b, s) => crm.moveOpportunity(s, b),
    'step': (b, s) => stepDeal(s, b), // journey: next-step and Lost buttons
    'update-deal': (b, s) => crm.updateOpportunity(s, dealValue(b)),
    'set-status': (b, s) => depth.setDealStatus(s, b),
    'bulk-deals': (b, s) => { if (b.op === 'delete' && !deleteAllowed(ctx.req.auth)) throw Object.assign(new Error('Only an owner or admin can delete opportunities.'), { crm: true, statusCode: 403 }); return dw.bulkDeals(s, b); },
    // W1.2
    'add-follower': (b, s) => dw.addFollower(s, { ...b, kind: 'deal', id: b.opportunity_id }),
    'remove-follower': (b, s) => dw.removeFollower(s, { ...b, kind: 'deal', id: b.opportunity_id }),
    'save-follower-settings': (b, s) => dw.saveFollowerSettings(s, b),
    'save-deal-list': (b, s) => dw.saveDealList(s, { ...b, filters: b.filters ?? Object.fromEntries(dw.DEAL_FILTER_KEYS.filter(k => b[k] !== undefined && b[k] !== '').map(k => [k, b[k]])) }),
    'delete-deal-list': (b, s) => dw.deleteDealList(s, b),
    'save-deal-columns': (b, s) => dw.saveDealColumns(s, b),
    'save-card-rules': (b, s) => dw.saveCardRules(s, b),
    'delete-pipeline': (b, s) => dw.deletePipeline(s, { ...b, pipeline_id: b.delete_pipeline_id ?? b.pipeline_id }),
    'restore-deleted': (b, s) => { if (!deleteAllowed(ctx.req.auth)) throw Object.assign(new Error('Only an owner or admin can restore a deleted item.'), { crm: true, statusCode: 403 }); return bw.restoreDeleted(s, b); },
    'save-fields': (b, s) => depth.saveFieldValues(s, { ...b, object_type: 'opportunity', record_id: b.opportunity_id, values: b.values ?? fieldsFromForm(b) }),
    'upload-field-file': (b, s) => ffl.attachFieldFile(s, b), 'remove-field-file': (b, s) => ffl.removeFieldFile(s, b), // W1.5 D-A1-005
    'ghl-import': async (b, s) => ({ job: await queueGhlImport(s.workspaceId, { actorId: s.userId, ...ghlOpts(b) }) }),
    'ghl-import-preview': async (b, s) => ({ job: await queueGhlImport(s.workspaceId, { actorId: s.userId, dryRun: true, ...ghlOpts(b) }) }),
    'delete-deal': (b, s) => crm.deleteOpportunity(s, b), // r12-crm BUG-057
    // GHLD-11: the deal's own page. The stage goes through crm.moveOpportunity (the board's move), so history, status, job sync and
    // the stage trigger are the same as a board move; the drag on the board posts the plain 'move' above.
    'save-deal': async (b, s) => dealRec.saveDeal(s, await dealFormValue(b, s)),
    'add-deal-note': (b, s) => dealRec.addDealNote(s, b),
    'delete-deal-note': (b, s) => dealRec.deleteDealNote(s, b),
    'add-deal-task': (b, s) => dealRec.addDealTask(s, b),
    // W1.3
    'save-pipeline-access': (b, s) => pw.savePipelineAccess(s, b),
    'save-stage-look': (b, s) => pw.saveStageLook(s, b),
    'save-pipeline': (b, s) => pw.savePipeline(s, b),
    'reorder-pipelines': (b, s) => pw.reorderPipelines(s, b),
    'duplicate-pipeline': (b, s) => pw.duplicatePipeline(s, b),
    'save-deal-settings': (b, s) => pw.saveDealSettings(s, b),
    'save-forecast-risk': (b, s) => fw.saveRiskSettings(s, b),
    'save-card-config': (b, s) => pw.saveCardConfig(s, b),
    'save-board-layout': (b, s) => pw.saveBoardLayout(s, b),
    'add-deal-contact': (b, s) => dx.addDealContact(s, b),
    'remove-deal-contact': (b, s) => dx.removeDealContact(s, b),
    'add-deal-file': (b, s) => dx.addDealFile(s, b),
    'delete-deal-file': (b, s) => dx.deleteDealFile(s, b),
    'complete-deal-task': (b, s) => dealRec.completeDealTask(s, b),
  });
  const s = scopeOf(ctx); const q = ctx.req.query;
  // Pipelines rebuild: the Add-opportunity drawer's person picker searches ALL contacts (the old list was the
  // first 100 of 5,344, so most people could never be picked). JSON-only early return, search not list.
  if (q.contact_q !== undefined && ctx.req.method === 'GET') {
    const found = await crm.listContacts(s, { search: String(q.contact_q || '').slice(0, 160), limit: 20 });
    return { state: 'ok', view: 'crm-pipelines', contactsSearch: found.items.map(c => ({ id: c.id, name: c.name })) };
  }
  const tab = ['forecast', 'pipelines', 'bulk'].includes(q.tab) ? q.tab : 'board';
  const dealId = q.opportunity || (DEAL_PAGE_ACTIONS.has(done.action) ? q.opportunity_id : '');
  if (dealId) return dealPage(ctx, s, dealId, done);
  let board;
  // W1.2: a saved deal view, then the filters typed in the page on top of it (stage-change dates, custom field, follower, plus the old ones)
  let activeDealList = null; let dealFilters = {}; let dealFilterError = '';
  try {
    if (q.deal_list) activeDealList = await dw.readDealList(s, q.deal_list);
    const typed = Object.fromEntries(dw.DEAL_FILTER_KEYS.filter(k => q[k] !== undefined && q[k] !== '').map(k => [k, q[k]]));
    dealFilters = dw.normalizeDealFilters({ ...(activeDealList?.filters || {}), ...typed });
  } catch (e) { if (!e.crm) throw e; dealFilterError = e.message; }
  const showArchived = tab === 'bulk' && q.show === 'archived';
  // W1.3 D-A1-070: the list sort this person kept for the pipeline, when the address names none
  const wantedPipe = q.pipeline_id || activeDealList?.pipeline_id || undefined;
  const keptSort = wantedPipe && /^\d{1,12}$/.test(String(wantedPipe)) ? (await pw.boardLayout(s, Number(wantedPipe)).catch(() => ({}))).sort : (wantedPipe ? '' : (await pw.boardLayout(s, await crm.ensurePipeline(s)).catch(() => ({}))).sort);
  try { board = await crm.readPipeline(s, { pipeline_id: wantedPipe, search: dealFilters.search || '', offset: q.offset, sort: q.sort || keptSort || 'created', stale_days: dealFilters.stale_days || '', source: dealFilters.source === 'lsa' ? 'lsa' : '', owner: dealFilters.owner || '', archived: showArchived, extra: dw.dealFilterSql(s, dealFilters) }); } // BUG-028: sort + stale filter; LSA source filter
  catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  const contacts = (await crm.listContacts(s, { limit: 100 })).items.map(c => ({ id: c.id, name: c.name }));
  // Cross-pipeline move fix (2026-12-20): the Bulk tab's "Move to a stage in another pipeline" needs every
  // pipeline's stages, not just the current board's, so the form can offer a target pipeline and its stages.
  const bulkStages = await dbq('SELECT s.id, s.name, s.kind, s.pipeline_id FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id WHERE s.workspace_id=? AND p.project_id=? ORDER BY s.pipeline_id, s.position, s.id', [s.workspaceId, s.projectId]);
  const journeyBoard = board.stages.some(st => st.journey_step);
  const pmEnabled = await hasApp(ctx.req.auth, 'pm');
  const propertyPerms = pmEnabled ? await team.permFlags(s) : { properties_view: false };
  const visibleProperties = propertyPerms.properties_view ? await visiblePropertyIds(s) : new Set();
  const contactTags = await crm.tagsFor([...new Set(board.items.map(d => d.contact_id))]); // 266: colored tag chips on cards
  const intakeByDeal = await attributionByOpportunity(s, board.items.map(d => d.id));
  board.items = board.items.map(d => {
    const propertyVisible = propertyPerms.properties_view && d.property_id && (visibleProperties === null || visibleProperties.has(Number(d.property_id)));
    d = { ...d, tags: contactTags.get(d.contact_id) || [], intakeFields: intakeByDeal.get(Number(d.id)) || [] };
    return propertyVisible ? d : { ...d, property_id: null, property_name: null, property_address: null, property_city: null, property_state: null };
  });
  const side = q.side === 'all' ? 'all' : 'crm';
  // Spec §4: the CRM shows the pre-sale half by default; "Show the job side" adds scheduled … review_received.
  const shownBefore = new Set(board.stages.map(st => st.id));
  if (journeyBoard && side === 'crm') board.stages = board.stages.filter(st => !st.journey_step || stepHalf(st.journey_step, board.book) === 'crm');
  // Live fix 2026-10-12: hiding the job-side columns must not drop their deals from the column math. Every job-side
  // step comes after Won (journey.js), so a deal sitting in one is shown in the Won column (Lost when its own status is
  // lost or abandoned); the card still names its real step. Columns then add up to the "Deals in pipeline" KPI.
  const hiddenIds = new Set([...shownBefore].filter(id => !board.stages.some(st => st.id === id)));
  // Ruling 15: every job price is now a deal amount, so a login without money.view sees no amount, total or forecast.
  const hideMoney = !(await team.can(s, 'money.view'));
  if (hideMoney) board.items = board.items.map(d => ({ ...d, amount_cents: null }));
  const stageByStep = Object.fromEntries(board.stages.filter(st => st.journey_step).map(st => [st.journey_step, st]));
  const allStages = journeyBoard ? await dbq('SELECT id, journey_step FROM crm_stages WHERE workspace_id=? AND pipeline_id=? AND journey_step IS NOT NULL', [s.workspaceId, board.pipeline_id]) : [];
  const stageIdOf = Object.fromEntries(allStages.map(st => [st.journey_step, st.id]));
  const stepOfStageId = Object.fromEntries(allStages.map(st => [st.id, st.journey_step]));
  const cards = {};
  for (const d of board.items) {
    const step = stepOfStageId[d.stage_id] || null;
    const days = Math.max(0, Math.floor((Date.now() - new Date(d.stage_changed_at).getTime()) / 86400000));
    cards[d.id] = { step, step_label: step ? stepLabel(step, board.book) : d.stage_name, days, actions: step ? actionsFor(step, board.book).filter(a => stageIdOf[a.step]) : [] };
  }
  // A deal is won/lost by its stage kind or by its own status (set here or imported from GoHighLevel).
  const statusOf = (x) => (x.status && x.status !== 'open' ? x.status : x.kind);
  const columnOf = (d) => {
    if (!hiddenIds.has(d.stage_id)) return d.stage_id;
    const closedAs = ['lost', 'abandoned'].includes(d.status) ? 'lost' : 'won';
    return (stageByStep[closedAs] || stageByStep.won)?.id ?? d.stage_id;
  };
  board.items = board.items.map(d => ({ ...d, column_stage_id: columnOf(d) }));
  // Pipelines rebuild 2026-12-20: totals come from readPipeline's server-side aggregates over ALL records in
  // the pipeline — never from the 100-card page (that page-only math understated every big pipeline).
  const aggRows = board.aggregates || [];
  const won = aggRows.filter(x => statusOf(x) === 'won').reduce((a, x) => a + Number(x.cents), 0);
  const open = aggRows.filter(x => statusOf(x) === 'open').reduce((a, x) => a + Number(x.cents), 0);
  const stageTotals = Object.fromEntries(board.stages.map(st => [st.id, { count: 0, cents: 0 }]));
  for (const a of aggRows) {
    const colId = columnOf({ stage_id: a.stage_id, status: a.status });
    if (!stageTotals[colId]) stageTotals[colId] = { count: 0, cents: 0 };
    stageTotals[colId].count += Number(a.count); stageTotals[colId].cents += Number(a.cents);
  }
  for (const st of board.stages) { const t = stageTotals[st.id]; stageTotals[st.id] = { count: t.count, cents: hideMoney ? null : t.cents, label: hideMoney ? '' : money(t.cents) }; }
  if (hideMoney) board.aggregates = aggRows.map(a => ({ ...a, cents: null })); // ruling 15: no amount anywhere for a login without money.view, aggregates included
  // W1.2: card tint by tag rule, and the followers shown in the list
  const cardRules = await dw.cardRules(s);
  const cardColors = Object.fromEntries(board.items.map(d => [d.id, dw.cardColor(cardRules, d.tags)]).filter(([, c]) => c));
  const followerNames = {};
  if (board.items.length) {
    for (const r of await dbq(`SELECT f.opportunity_id, u.name, u.email FROM crm_deal_followers f JOIN users u ON u.id=f.user_id AND u.workspace_id=f.workspace_id WHERE f.workspace_id=? AND f.project_id=? AND f.opportunity_id IN (${board.items.map(() => '?').join(',')}) ORDER BY u.name`, [s.workspaceId, s.projectId, ...board.items.map(d => d.id)])) (followerNames[r.opportunity_id] ||= []).push(r.name || r.email);
  }
  // W1.3: what the cards show, the person's saved layout, stage colors, the permission panel and the forecast timeline
  const lostName = new Map((await depth.listLostReasons(s)).map(r => [Number(r.id), r.name]));
  board.items = board.items.map(d => ({ ...d, lost_reason_name: lostName.get(Number(d.lost_reason_id)) || '' }));
  const dealFieldsMap = Object.fromEntries(await depth.fieldValues(s, 'opportunity', board.items.map(d => d.id)));
  const cardCfg = await pw.cardConfig(s, board.pipeline_id);
  const fieldMeta = await pw.oppFieldKeys(s);
  const cardInfo = await pw.cardData(s, board.items, cardCfg, { hideMoney, dealFields: dealFieldsMap, fieldMeta, money });
  const myLevel = await levelOnPipeline(s, board.pipeline_id);
  const pipeRow = board.pipelines.find(p => Number(p.id) === Number(board.pipeline_id)) || {};
  const isAdminUser = can(ctx.req.auth, 'admin');
  const timeline = tab === 'forecast' && !hideMoney ? await fw.forecastTimeline(s, { pipeline_id: board.pipeline_id, period: q.period, owner: q.owner || dealFilters.owner || '' }).catch((e) => { if (!e.crm) throw e; return { error: e.message }; }) : null;
  const vm = {
    state: 'ok', view: 'crm-pipelines', head: opportunitiesHead(ctx, tab, board.pipeline_id),
    kpis: hideMoney ? [{ label: 'Deals in pipeline', value: board.total }] : [{ label: 'Deals in pipeline', value: board.total }, { label: 'Open value', value: money(open) }, { label: 'Won value', value: money(won) }],
    source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    extra: {
      ...board, tab, stageTotals, contacts, bulkStages, canManage: can(ctx.req.auth, 'admin'), canWrite: can(ctx.req.auth, 'write'), members: await dealRec.members(s),
      labels: ctx.labels, // Batch R2 D-A1-036
      journeyBoard, side, book: board.book, hideMoney, cards, stageByStep,
      pm_enabled: pmEnabled,
      // W1.2
      dealLists: await dw.listDealLists(s), activeDealList, dealFilters, dealFilterError, showArchived, dealColumnChoices: dw.DEAL_COLUMNS, dealColumns: await dw.dealColumns(s),
      cardRules, cardColors, followerNames, followerSettings: await dw.followerSettings(s),
      tagsAll: tab === 'pipelines' ? await depth.listTags(s) : [],
      deletedDeals: can(ctx.req.auth, 'admin') && tab === 'bulk' ? [...await bw.listDeleted(s, 'deal'), ...await bw.listDeleted(s, 'pipeline')] : [],
      lostReasons: await depth.listLostReasons(s), fields: await depth.listFields(s, 'opportunity'), tagColors: await depth.tagColors(s),
      dealFields: Object.fromEntries(await depth.fieldValues(s, 'opportunity', board.items.map(d => d.id))),
      forecast: tab === 'forecast' && !hideMoney ? await depth.forecast(s, board.pipeline_id) : null, adding: q.add === '1',
      // W1.3
      exportCsv: q.export === 'csv' ? await exportDeals(s, { pipeline_id: board.pipeline_id, archived: showArchived, source: dealFilters.source === 'lsa' ? 'lsa' : '', hideMoney, filters: dealFilters }) : null,
      timeline, myLevel, canEditStages: myLevel === 'edit' && !ctx.req.auth?.kind?.startsWith?.('api-key'), pipeRow, cardCfg, cardCells: cardInfo.cells, cardCounts: cardInfo.counts, cardFieldChoices: pw.CARD_FIELDS, cardCounterChoices: pw.CARD_COUNTERS, cardMax: pw.CARD_MAX, oppFieldMeta: fieldMeta,
      layout: await pw.boardLayout(s, board.pipeline_id),
      access: tab === 'pipelines' && isAdminUser ? await pw.readAccess(s, board.pipeline_id) : null, copyTargets: tab === 'pipelines' && isAdminUser ? await pw.copyTargets(s) : [],
      dealSettings: tab === 'pipelines' ? await pw.dealSettings(s) : null, riskSettings: tab === 'forecast' || tab === 'pipelines' ? await fw.riskSettings(s) : null,
      ghl: ghlAllowed(ctx) ? { last: await lastGhlImport(s.workspaceId), locations: ghlSources().map(x => x.name) } : null,
    },
  };
  return finish(ctx, vm, done, done.action ? backTo(ctx, '/crm/opportunities', { pipeline_id: String(q.pipeline_id || board.pipeline_id), ...(tab !== 'board' ? { tab } : {}), ...((q.view === 'list' || ctx.req.body?.view === 'list') ? { view: 'list' } : {}), ...(q.side === 'all' ? { side: 'all' } : {}), ...(board.owner ? { owner: board.owner } : {}) }) : null);
}, { cost: 'local' });

// ---------- Tasks (old slug: follow-ups) ----------
// #83: is this task write job-linked? A job_id in the form, the task's own job, or a parent task on a job.
const blankId = v => v === undefined || v === null || String(v).trim() === '';
async function taskJob(s, id) {
  if (blankId(id) || !Number(id)) return null;
  const [r] = await dbq('SELECT job_id FROM crm_tasks WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), s.workspaceId, s.projectId]);
  return r?.job_id ?? null;
}
async function gateJobTask(s, b, { taskId = null, perm = 'jobs.edit', what }) {
  const linked = !blankId(b.job_id) || (await taskJob(s, taskId)) || (await taskJob(s, b.parent_task_id));
  if (linked) await team.requirePerm(s, perm, what);
}
registerTool('crm/tasks', async (ctx) => {
  if (!ctx.project) return noProject;
  // 105: create/update/complete carry type, priority, job, subtask, recurrence and reminder; the follow-up job is
  // scheduled at reminder_at when set, else at due_at (tasks-extra does it).
  const done = await perform(ctx, {
    // #83: a task on a job is job data, gated exactly like the Job page Tasks tab (src/tools/field-jn105.js):
    // creating, changing or duplicating one needs jobs.edit; ticking one done needs jobs.view.
    'create': async (b, s) => { await gateJobTask(s, b, { what: 'Adding a task to a job' }); return tw.createTask(s, b); },
    'update': async (b, s) => { await gateJobTask(s, b, { taskId: b.task_id, what: 'Changing a job task' }); return tw.updateTask(s, b); },
    'complete': async (b, s) => { await gateJobTask(s, {}, { taskId: b.task_id, perm: 'jobs.view', what: 'Completing a job task' }); return tk.completeTaskFull(s, b); },
    'complete-next': async (b, s) => { await gateJobTask(s, {}, { taskId: b.task_id, what: 'Adding the next task on a job' }); return tk.completeWithNext(s, b); },
    'duplicate': async (b, s) => { await gateJobTask(s, {}, { taskId: b.task_id, what: 'Duplicating a job task' }); return tk.duplicateTask(s, b); },
    'create-type': (b, s) => tk.createTaskType(s, b),
    'archive-type': (b, s) => tk.archiveTaskType(s, b),
    // r12-crm BUG-057: owner/admin, or the task's assignee or creator; a task on a job also needs jobs.edit (#83).
    'delete-task': async (b, s) => { await gateJobTask(s, {}, { taskId: b.task_id, what: 'Deleting a job task' }); return tw.deleteTaskKeep(s, b, { manager: deleteAllowed(ctx.req.auth) }); },
    // W1.2
    'add-comment': async (b, s) => { await gateJobTask(s, {}, { taskId: b.task_id, perm: 'jobs.view', what: 'Commenting on a job task' }); return tw.addComment(s, b); },
    'delete-comment': (b, s) => tw.deleteComment(s, b, { manager: deleteAllowed(ctx.req.auth) }),
    'edit-series': async (b, s) => { await gateJobTask(s, {}, { taskId: b.task_id, what: 'Changing a job task' }); return tw.editSeries(s, b); },
    'delete-series': async (b, s) => { await gateJobTask(s, {}, { taskId: b.task_id, what: 'Deleting a job task' }); return tw.deleteSeries(s, b, { manager: deleteAllowed(ctx.req.auth) }); },
    // The job permission is checked inside bulkTasks on the rows it actually loaded, so the check and the action can never use different id lists.
    'bulk-tasks': (b, s) => tw.bulkTasks(s, b, { manager: deleteAllowed(ctx.req.auth), gate: async (rows) => { if (rows.some(t => t.job_id != null)) await team.requirePerm(s, b.op === 'complete' || b.op === 'reopen' ? 'jobs.view' : 'jobs.edit', 'Changing job tasks'); } }),
    'skip-task': async (b, s) => { await gateJobTask(s, {}, { taskId: b.task_id, perm: 'jobs.view', what: 'Skipping a job task' }); return tk.skipTask(s, b); },
    'move-task': async (b, s) => { await gateJobTask(s, {}, { taskId: b.task_id, what: 'Moving a job task' }); return tw.moveTask(s, b); },
    'restore-task': (b, s) => { if (!deleteAllowed(ctx.req.auth)) throw Object.assign(new Error('Only an owner or admin can restore a deleted task.'), { crm: true, statusCode: 403 }); return tw.restoreTask(s, b); },
  });
  const s = scopeOf(ctx); const q = ctx.req.query;
  const status = ['open', 'done', 'all'].includes(q.status) ? q.status : 'open';
  const view = q.view === 'upcoming' ? 'upcoming' : q.view === 'board' ? 'board' : 'list';
  const mine = q.mine === '1';
  const filters = { status: view === 'upcoming' ? 'open' : status, assignee_id: mine ? s.userId : (q.assignee || ''), job_id: q.job || '', type_id: q.type || '', priority: q.priority || '', company_id: config.crm.taskCompany ? (q.company || '') : '', q: q.q || '', due: tk.DUE_BUCKETS.includes(q.due) ? q.due : '' }; // W4.7 D-A3-100 + tasks overhaul search/due
  let tasks;
  try { tasks = await tk.listTasksFull(s, filters); }
  catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  // #83 round 5: a task on a job is job data, so a role without jobs.view sees only tasks that are not on a job (and
  // no job picker); a title or description may quote an amount, masked for a role without money.view.
  const perms = await team.permFlags(s);
  if (!perms.jobs_view) tasks = tasks.filter(t => t.job_id == null);
  if (!perms.money_view) tasks = tasks.map(t => ({ ...t, title: team.maskMoneyText(t.title), description: t.description == null ? t.description : team.maskMoneyText(t.description), parent_title: t.parent_title == null ? t.parent_title : team.maskMoneyText(t.parent_title) }));
  const contacts = (await crm.listContacts(s, { limit: 100 })).items.map(c => ({ id: c.id, name: c.name }));
  const now = Date.now();
  const overdue = tasks.filter(t => !t.completed_at && t.due_at && new Date(t.due_at).getTime() < now).length;
  const trash = await notTrashed(''); // peer 095
  const onlyJobs = await team.jobFilterSql(s, 'id'); // r11: assigned-only roles pick only their jobs
  const [types, jobs, members] = await Promise.all([tk.listTaskTypes(s, { includeArchived: true }), dbq(`SELECT id, job_code, status FROM field_jobs WHERE workspace_id=? AND project_id=? AND archived_at IS NULL${trash}${onlyJobs.sql} ORDER BY updated_at DESC LIMIT 300`, [s.workspaceId, s.projectId, ...onlyJobs.args]).then(r => (perms.jobs_view ? r : [])), dbq('SELECT id, name, email FROM users WHERE workspace_id=? ORDER BY id LIMIT 200', [s.workspaceId])]);
  const openTask = q.task ? await tw.openTask(s, q.task, perms) : null;
  const vm = {
    state: 'ok', view: openTask ? 'crm-task-detail' : 'crm-follow-ups', head: contactsHead(ctx, 'tasks'),
    kpis: [{ label: status === 'open' ? 'Open tasks' : 'Tasks', value: tasks.length }, { label: 'Overdue', value: overdue }, { label: 'Reminders', value: 'In-app only', sub: 'SMS/webhooks are off' }],
    source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    extra: {
      tasks: tk.nestTasks(tasks), flat: tasks, contacts, status, delivery: messagingStatus(), adding: q.add === '1',
      rich: tw.richHtml, boardGroup: tw.BOARD_GROUPS.includes(q.group) ? q.group : 'status', boardData: view === 'board' ? await tw.board(s, { group: q.group, assignee_id: filters.assignee_id, priority: filters.priority, type_id: filters.type_id, job_id: filters.job_id }) : null,
      openTask, linkOptions: openTask ? await tk.listTaskLinkOptions(s, openTask.task.contact_id) : { documents: [], notes: [] }, deletedTasks: can(ctx.req.auth, 'admin') && q.tab === 'deleted' ? await tw.listDeletedTasks(s) : null, tab: q.tab || '',
      view, mine, filters, upcoming: view === 'upcoming' ? tk.upcomingGroups(tasks) : null, upcomingLabels: tk.UPCOMING_LABELS,
      types, jobs, members, priorities: tk.PRIORITIES, freqs: tk.FREQS, me: s.userId, canManage: can(ctx.req.auth, 'admin'),
      taskCompany: config.crm.taskCompany, companies: config.crm.taskCompany ? await depth.listCompanies(s) : [], // W4.7 D-A3-100
    },
    // r11-crm: ?format=csv&table=0 exports the same filtered list (assigned-only and money masking already applied).
    tables: [{ title: 'Tasks', columns: [{ key: 'id', label: 'ID' }, { key: 'title', label: 'Task' }, { key: 'contact_name', label: 'Contact' }, { key: 'job_code', label: 'Job ID' }, { key: 'type_name', label: 'Type' }, { key: 'priority', label: 'Priority' }, { key: 'assignee_name', label: 'Assignee' }, { key: 'due', label: 'Due' }, { key: 'done', label: 'Completed' }],
      rows: tasks.map(t => ({ id: t.id, title: t.title, contact_name: t.contact_name, job_code: t.job_code || '', type_name: t.type_name || '', priority: t.priority, assignee_name: t.assignee_name || '', due: t.due_at ? new Date(t.due_at).toISOString() : '', done: t.completed_at ? new Date(t.completed_at).toISOString() : '' })), rowActions: false }],
  };
  const keep = { status, ...(q.task ? { task: String(q.task) } : {}), ...(view !== 'list' ? { view } : {}), ...(view === 'board' && q.group ? { group: String(q.group) } : {}), ...(mine ? { mine: '1' } : {}), ...(q.q ? { q: String(q.q) } : {}), ...(filters.due ? { due: filters.due } : {}), ...(q.assignee ? { assignee: String(q.assignee) } : {}) };
  return finish(ctx, vm, done, done.action ? backTo(ctx, '/crm/tasks', keep) : null);
}, { cost: 'local' });

// ---------- Sites > Forms + Surveys (old slug: lead-forms) ----------
// Question builder edits the same validated fields JSON that the public page and the capture transaction use.
async function editQuestions(s, b, mutate) {
  const f = (await crm.listForms(s)).find(x => x.id === Number(b.form_id));
  if (!f) throw Object.assign(new Error('Form not found'), { crm: true, statusCode: 404 });
  const fields = mutate(crm.formFields(f).slice());
  return crm.updateForm(s, { form_id: f.id, title: f.title, stage_id: f.stage_id, locale: f.locale, thank_you: f.thank_you, redirect_url: f.redirect_url, fields });
}
// Skip rules and quiz result ranges live beside the questions; same validated update, different columns.
async function editFormMeta(s, b, mutate) {
  const f = (await crm.listForms(s)).find(x => x.id === Number(b.form_id));
  if (!f) throw Object.assign(new Error('Form not found'), { crm: true, statusCode: 404 });
  const patch = mutate({ rules: crm.rulesOf(f).slice(), buckets: crm.bucketsOf(f).slice() });
  return crm.updateForm(s, { form_id: f.id, title: f.title, stage_id: f.stage_id, locale: f.locale, thank_you: f.thank_you, redirect_url: f.redirect_url, fields: crm.formFields(f), ...patch });
}
// W5.1: edits that touch the questions AND the skip rules together (copy a step, drag a question), through the same validated update.
async function editFormFull(s, b, mutate) {
  const f = (await crm.listForms(s)).find(x => x.id === Number(b.form_id));
  if (!f) throw Object.assign(new Error('Form not found'), { crm: true, statusCode: 404 });
  const out = mutate({ fields: crm.formFields(f).slice(), rules: crm.rulesOf(f).slice() });
  return crm.updateForm(s, { form_id: f.id, title: f.title, stage_id: f.stage_id, locale: f.locale, thank_you: f.thank_you, redirect_url: f.redirect_url, fields: out.fields, logic: out.rules });
}
const crmFail = (status, message) => { throw Object.assign(new Error(message), { crm: true, statusCode: status }); };
// Settings typed on the page: category lines "key | Title | message" and the three result-field boxes become the stored shapes.
function settingsFromPage(b) {
  const patch = {};
  if (b.categories_text !== undefined) {
    patch.categories = String(b.categories_text).split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => { const [key, title, ...msg] = l.split('|').map(x => x.trim()); return { key, title, message: msg.join(' | ') }; });
  }
  if (b.map_score !== undefined || b.map_result !== undefined || b.map_category !== undefined) patch.result_map = { score: b.map_score, result: b.map_result, category: b.map_category };
  return patch;
}
// "Choice = category:points, category:points" per line -> { Choice: { category: points } }
function catsFromText(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const [label, rest] = line.split('=');
    if (!label || !rest) continue;
    const row = {};
    for (const part of rest.split(',')) { const [k, v] = part.split(':').map(x => x.trim()); if (k && v !== undefined && v !== '') row[k] = Number(v); }
    if (Object.keys(row).length) out[label.trim()] = row;
  }
  return out;
}
registerTool('crm/forms', async (ctx) => {
  if (!ctx.project) return noProject;
  const done = await perform(ctx, {
    'create': (b, s) => crm.createForm(s, b),
    'create-from-template': (b, s) => createFormFromTemplate(s, b), // W1.6 S-303
    'activate': (b, s) => crm.setFormActive(s, b),
    'update': (b, s) => crm.updateForm(s, b),
    'add-question': (b, s) => editQuestions(s, b, (fields) => {
      const key = String(b.key || b.label || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'q_$1').slice(0, 40);
      const choice = ['select', 'radio', 'multiselect'].includes(b.type);
      const showIf = b.show_expr ? { expr: b.show_expr } : b.show_key ? { key: b.show_key, op: b.show_op || undefined, value: b.show_value || '' } : undefined;
      const messages = b.messages_text ? Object.fromEntries(String(b.messages_text).split(/\r?\n/).map(l => l.split('=').map(x => x.trim())).filter(p => p[0] && p[1])) : undefined;
      const cats = choice && b.cats_text ? catsFromText(b.cats_text) : undefined;
      fields.push({ key, label: b.label, type: b.type, required: ['1', 'on', 'true'].includes(b.required), options: choice ? String(b.options || '').split(',').map(o => o.trim()).filter(Boolean) : undefined,
        step: b.step || 1, show_if: showIf,
        default: b.type === 'hidden' ? b.default : undefined, maps_to: b.maps_to || undefined,
        allow_other: choice ? ['1', 'on', 'true'].includes(b.allow_other) : undefined, messages, cats,
        min: b.min || undefined, max: b.max || undefined, formula: b.type === 'calculation' ? b.formula : undefined, score: ['1', 'on', 'true'].includes(b.score) || undefined });
      return fields;
    }),
    // W5.1 GHL-699: a question made from a contact custom field (a tile), or a brand-new field made right here
    'add-field-question': async (b, s) => { const f = (await crm.listForms(s)).find(x => x.id === Number(b.form_id)); if (!f) crmFail(404, 'Form not found'); const taken = new Set(crm.formFields(f).map(x => x.key)); const q = await w51.questionForField(s, b, taken); return editQuestions(s, { form_id: f.id }, (fields) => [...fields, { ...q, step: b.step || 1 }]); },
    // D-A4-077 / GHL-698: copy a question or a whole step; drag a question to a new place
    'clone-question': (b, s) => editFormFull(s, b, ({ fields, rules }) => ({ fields: cloneQuestionIn(fields, String(b.key || ''), crmFail), rules })),
    'clone-step': (b, s) => editFormFull(s, b, ({ fields, rules }) => cloneStepIn(fields, rules, Number(b.step), crmFail)),
    'reorder-questions': (b, s) => editFormFull(s, b, ({ fields, rules }) => ({ fields: reorderIn(fields, b.order, crmFail), rules })),
    // D-A4-076 / 075 / 072-074 / 708 / 082 / 083: the form's settings (appearance, availability, behaviour, quiz results)
    'save-settings': async (b, s) => {
      const f = (await crm.listForms(s)).find(x => x.id === Number(b.form_id));
      if (!f) crmFail(404, 'Form not found');
      const { form_id, ...rest } = b;
      const patch = { ...crm.settingsPatchOf(rest), ...settingsFromPage(rest) };
      return crm.updateForm(s, { form_id: f.id, title: f.title, stage_id: f.stage_id, locale: f.locale, thank_you: f.thank_you, redirect_url: f.redirect_url, fields: crm.formFields(f), settings: patch, opens_at: b.opens_at, closes_at: b.closes_at });
    },
    'bulk-settings': (b, s) => w51.bulkSettings(s, { form_ids: b.form_ids, exclude_ids: b.exclude_ids, patch: b.patch ?? Object.fromEntries(BULK_KEYS.filter(k => b[k] !== undefined && b[k] !== '' && b[k] !== 'keep').map(k => [k, b[k]])) }),
    'prefill-link': (b, s) => w51.prefillLink(s, b, config.appUrl),
    // W5.2 D-A4-081: add a required consent question to every chosen form that has none
    'add-consent': (b, s) => w52.addConsent(s, { form_ids: b.form_ids, text: b.text }),
    'add-rule': (b, s) => editFormMeta(s, b, ({ rules }) => ({ logic: [...rules, { from: b.from, key: b.key, op: b.op, value: b.value, goto: ['end', 'disqualify'].includes(b.goto) ? b.goto : b.goto, message: b.message }] })),
    'remove-rule': (b, s) => editFormMeta(s, b, ({ rules }) => ({ logic: rules.filter((_, i) => i !== Number(b.index)) })),
    'add-bucket': (b, s) => editFormMeta(s, b, ({ buckets }) => ({ result_buckets: [...buckets, { title: b.title, min: b.min, max: b.max, message: b.message }] })),
    'remove-bucket': (b, s) => editFormMeta(s, b, ({ buckets }) => ({ result_buckets: buckets.filter((_, i) => i !== Number(b.index)) })),
    'remove-question': (b, s) => editQuestions(s, b, (fields) => fields.filter(f => f.key !== b.key && f.show_if?.key !== b.key)),
    'move-question': (b, s) => editQuestions(s, b, (fields) => { const i = fields.findIndex(f => f.key === b.key); const j = i + (b.dir === 'up' ? -1 : 1); if (i >= 0 && j >= 0 && j < fields.length) [fields[i], fields[j]] = [fields[j], fields[i]]; return fields; }),
  });
  const s = scopeOf(ctx); const q = ctx.req.query;
  const tab = ['surveys', 'quizzes', 'submissions', 'analytics'].includes(q.tab) ? q.tab : 'forms';
  const tabType = { surveys: 'survey', quizzes: 'quiz' }[tab] || 'form';
  const board = await crm.readPipeline(s, {});
  const pipelines = await crm.listPipelines(s);
  const stages = [];
  for (const p of pipelines) for (const st of (await crm.readPipeline(s, { pipeline_id: p.id })).stages) stages.push({ id: st.id, name: `${p.name}: ${st.name}` });
  const all = (await crm.listForms(s)).map(f => ({ ...f, fields: crm.formFields(f), logic: crm.rulesOf(f), result_buckets: crm.bucketsOf(f), settings: parseSettings(f.settings), path: `/f/${f.token}`, url: `${config.appUrl}/f/${f.token}`,
    embed: formIframeSnippet(config.appUrl, f.token, f.title), embed_script: formScriptSnippet(config.appUrl, f.token) }));
  const forms = tab === 'submissions' || tab === 'analytics' ? all : all.filter(f => (f.form_type || 'form') === tabType);
  const submissions = await crm.listSubmissions(s, q.form || null, tab === 'submissions' ? { contact_id: q.contact, from: q.from, to: q.to, form_type: q.type } : {}); // also returned on Forms/Surveys for API callers
  const exportCsv = tab === 'submissions' && q.export === 'csv' ? await w52.exportSubmissions(s, { form_id: q.form || undefined, contact_id: q.contact, from: q.from, to: q.to, form_type: q.type }) : null; // W5.2 D-A4-079 (MCP reads the CSV here)
  const stats = tab === 'analytics' ? { days: periodDays(q.days), ...(await w52.analytics(s, { days: q.days, form_id: q.form || undefined })), consent: await w52.consentAudit(s), outbox: await w52.listOutbox(s, { form_id: q.form || undefined }).catch((e) => { if (e.crm) return []; throw e; }) } : null; // W5.2
  const contactsForPrefill = Number(q.edit) ? (await crm.listContacts(s, { limit: 50 })).items.map(c => ({ id: c.id, name: c.name })) : [];
  const vm = {
    state: 'ok', view: 'crm-lead-forms',
    head: { title: 'Sites', tabs: [{ label: 'Forms', href: link(ctx, '/crm/forms'), active: tab === 'forms' }, { label: 'Surveys', href: link(ctx, '/crm/forms', { tab: 'surveys' }), active: tab === 'surveys' }, { label: 'Quizzes', href: link(ctx, '/crm/forms', { tab: 'quizzes' }), active: tab === 'quizzes' }, { label: 'Submissions', href: link(ctx, '/crm/forms', { tab: 'submissions' }), active: tab === 'submissions' }, { label: 'Analytics', href: link(ctx, '/crm/forms', { tab: 'analytics' }), active: tab === 'analytics' }, { label: 'QR Codes', href: link(ctx, '/crm/qr-codes'), active: false }, { label: 'URL Redirects', href: link(ctx, '/crm/url-redirects'), active: false }],
      actions: [{ label: `+ Add ${tabType}`, href: link(ctx, '/crm/forms', { ...(tabType !== 'form' ? { tab } : {}), add: '1' }), primary: true }] },
    kpis: [{ label: 'Active forms', value: all.filter(f => f.active && (f.form_type || 'form') === 'form').length }, { label: 'Active surveys', value: all.filter(f => f.active && f.form_type === 'survey').length }, { label: 'Active quizzes', value: all.filter(f => f.active && f.form_type === 'quiz').length }],
    source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    extra: { tab, stats, exportCsv, forms, stages, defaultStage: board.stages[0]?.id, templates: templateList().filter((t) => t.kind === tabType), brand: await formBrand(s.workspaceId, s.projectId).catch(() => null), submissions, editing: Number(q.edit) || null, adding: q.add === '1', types: ['text', 'textarea', 'number', 'date', 'select', 'checkbox', 'email', 'phone', 'hidden', ...NEW_TYPES], condOps: COND_OPS, themes: THEMES, buttonStyles: BUTTON_STYLES, imageLayouts: IMAGE_LAYOUTS, resultModes: RESULT_MODES, customFields: Number(q.edit) ? await w51.builderFields(s) : [], contactChoices: Number(q.edit) ? contactsForPrefill : [] },
  };
  const keep = tab !== 'forms' ? { tab } : {};
  if (['add-question', 'remove-question', 'move-question', 'update', 'add-rule', 'remove-rule', 'add-bucket', 'remove-bucket', 'add-field-question', 'clone-question', 'clone-step', 'reorder-questions', 'save-settings', 'prefill-link'].includes(done.action) && q.form_id) keep.edit = String(q.form_id);
  return finish(ctx, vm, done, done.action ? backTo(ctx, '/crm/forms', keep) : null);
}, { cost: 'local' });

// ---- r12-crm ----
// BUG-057 deletes (POST + confirm=1, CSRF via installSecurity). Owner/admin only; an API key may delete only where the
// same record's existing write already takes a key (contacts, notes, companies, deals, tasks), and only when its user is
// an owner or admin and the key holds the write scope. Lost reasons are owner/admin in the app (OWNER_ACTIONS, never a
// key). Tasks are checked in the store: the assignee or creator may delete their own.
function deleteAllowed(auth) {
  if (!auth) return false;
  if (auth.kind === 'api-key') return ['owner', 'admin'].includes(auth.user?.role) && can(auth, 'write');
  return can(auth, 'admin');
}
// Move to project: the other projects of this workspace, each with its pipeline stages, for the contact panel's form.
async function moveTargetsFor(s) {
  const projects = await dbq('SELECT id, name FROM projects WHERE workspace_id=? AND id<>? ORDER BY name, id', [s.workspaceId, s.projectId]);
  if (!projects.length) return [];
  const stages = await dbq('SELECT s.id, s.name, p.name AS pipeline, p.project_id FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id WHERE s.workspace_id=? AND p.project_id IN (?) ORDER BY p.is_default DESC, p.id, s.position, s.id', [s.workspaceId, projects.map((p) => p.id)]);
  return projects.map((p) => ({ id: p.id, name: p.name, stages: stages.filter((x) => Number(x.project_id) === Number(p.id)).map((x) => ({ id: x.id, label: `${x.pipeline} / ${x.name}` })) }));
}
DONE['move-project-preview'] = 'Move preview ready. Nothing was moved yet.';
DONE['move-project'] = 'Moved to the other project. One audit entry was written on each side.';
const DELETE_ACTIONS = new Set(['delete-contact', 'delete-note', 'delete-company', 'delete-deal', 'delete-deal-note', 'delete-deal-file']);
Object.assign(DONE, {
  'delete-contact': 'Contact deleted. Its history stays in the activity log.', 'delete-note': 'Note deleted.', 'delete-company': 'Company deleted; its contacts were detached.',
  'save-deal': 'Opportunity saved.', 'add-deal-note': 'Note added.', 'delete-deal-note': 'Note deleted.', 'add-deal-task': 'Task added.', 'complete-deal-task': 'Task updated.',
  'delete-deal': 'Opportunity deleted.', 'delete-task': 'Task deleted.', 'restore-contact': 'Contact restored.', // r13-crm
  'delete-lost-reason': 'Lost reason deleted.', 'merge-lost-reason': 'Lost reasons merged.',
});
export { deleteAllowed };
