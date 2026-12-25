// Automation > Workflows (GHL lane batch B4), laid out like GoHighLevel with our own words: a workflow list with folders
// and counts, and per workflow Builder | Settings | Enrollment History | Execution Logs | Test. Runs on RankHub's job
// queue (src/crm/workflows.js). Owner/admin build and publish; members add contacts and test; viewers read.
import { registerTool } from './registry.js';
import { translator } from '../i18n.js'; // i18n-es-residual: KPI labels render raw in kpis.ejs — translate at build time
import { can, wantsJson } from '../security.js'; // wantsJson: r11-crm BUG-060
import { q, one } from '../db.js';
import * as wf from '../crm/workflows.js';
import { pickerFor, replaceClassicTrigger, scopedFormRows, selectedFormFilter } from '../crm/workflow-form-picker.js';
import * as crm from '../crm/store.js';
import * as hooks from '../crm/webhooks.js';
import * as inbound from '../crm/inbound-hooks.js';
import * as docEmail from '../crm/doc-email.js';
import { isConfigured as smtpConfigured } from '../integrations/mail.js';
import { config } from '../config.js';
import { filterByJob } from '../field/job-access.js'; // r11-crm
import * as admin from '../crm/workflow-admin.js'; // wave 2 lane 9: folders, trash, bulk, snapshots, usage, app actions, settings
import * as folders from '../crm/workflow-folders.js';
import * as assets from '../crm/workflow-assets.js'; // GHL W4.6 D-A3-024: where a tag, form, template or calendar is used
import * as hist from '../crm/workflow-contact-history.js'; // GHL W4.6 D-A3-025: every workflow a contact entered
import { w45On, historyFilterOf, historyBounds, stopOnReplySetting, stopOnReplyOf } from '../crm/workflow-w45.js'; // W4.5 GHL-399 history filters; GHL-406 setting
import * as pauses from '../crm/workflow-pauses.js'; // GHL W4.6 D-A3-017: pause chosen workflows on set dates
import * as ingest from '../crm/workflow-ingest.js';
import * as ai from '../crm/workflow-ai.js';
import * as eng from '../crm/engagement.js';
import * as wg from '../crm/workflow-g.js'; // lane G: stats, trigger line, error alert addresses
import * as r1 from '../crm/workflow-r1.js'; // Batch R1: saved webhook credentials (GHL-548), 'Send test to me' (D-A3-061)
import * as wgOps from '../crm/workflow-g-ops.js'; // lane G: retry a run, test one step or trigger, copy steps
import { tx } from '../crm/store.js';
import * as apps from '../crm/app-connectors-r4.js'; // Batch R4 D-A3-072..089: App connectors (CRM_APP_CONNECTORS)
import * as tpl from '../crm/workflow-templates.js'; // KW Wave 2 F7a: the automation-plan template library
import * as asg from '../crm/workflow-assignee.js'; // KW Wave 2 F7b: the default assignee for workflow tasks
import { isConfigured as claudeConfigured } from '../integrations/claude.js';

const OWNER = new Set(['create-workflow', 'save-trigger', 'add-step', 'update-step', 'move-step', 'delete-step', 'publish', 'set-status', 'restore-version', 'save-settings', 'save-json',
  'add-endpoint', 'set-endpoint', 'add-hook', 'set-hook', 'save-outbound-email', 'from-recipe', 'from-template', 'save-default-assignee', // KW Wave 2 F7
  'delete-workflow', // r12-crm BUG-057: owner/admin in the app, like building one (never an API key)
  'save-error-emails', 'retry-run', 'copy-steps', // lane G (W4.5/W4.6): owner/admin, like every builder or run change
  'save-canvas', // r12-crm BQ-18: the canvas reorders and places steps, owner/admin like every builder edit
  'save-builder', // 247: the canvas editor saves the whole draft definition (same validation as save-json)
  // Wave 2 lane 9 (owner/admin; folder permissions then narrow who may touch which folder)
  'save-wf-settings', 'save-engagement-rules', 'create-folder', 'rename-folder', 'delete-folder', 'set-folder-access', 'move-folder', 'save-pause', 'delete-pause', 'trash-workflow', 'restore-workflow', 'move-workflow', 'bulk',
  'autosave', 'find-replace', 'save-window', 'create-snapshot', 'apply-snapshot', 'delete-snapshot', 'import-snapshot', 'create-bundle', 'archive-bundle', 'save-rebill',
  'register-app-action', 'set-app-action', 'delete-app-action', 'create-custom-trigger', 'delete-custom-trigger', 'fire-custom-trigger', 'ai-build', 'ai-undo', 'ai-assist', 'ai-code',
  'save-webhook-credential', 'delete-webhook-credential', // Batch R1 GHL-548: a saved credential holds a secret, owner/admin only
  'connect-app', 'disconnect-app', 'reveal-app-hook-secret']); // Batch R4: an app connection holds a secret, owner/admin only
// These return to the Admin tab; trash and bulk return to the list.
const ADMIN_TAB = new Set(['connect-app', 'disconnect-app', 'save-wf-settings', 'save-engagement-rules', 'create-folder', 'rename-folder', 'delete-folder', 'set-folder-access', 'move-folder', 'save-pause', 'delete-pause', 'create-snapshot', 'apply-snapshot', 'delete-snapshot', 'import-snapshot',
  'create-bundle', 'archive-bundle', 'save-rebill', 'register-app-action', 'set-app-action', 'delete-app-action', 'create-custom-trigger', 'delete-custom-trigger']);
const LIST_ACTIONS = new Set(['trash-workflow', 'restore-workflow', 'move-workflow', 'bulk']);
const membersFrom = (b) => Object.entries(b).filter(([k, v]) => /^m_\d+$/.test(k) && (v === 'view' || v === 'edit')).map(([k, v]) => ({ user_id: Number(k.slice(2)), can_edit: v === 'edit' ? 1 : 0 }));
const DONE = {
  'create-workflow': 'Workflow created.', 'save-trigger': 'Trigger saved.', 'add-step': 'Step added.', 'update-step': 'Step saved.', 'move-step': 'Step moved.',
  'delete-step': 'Step deleted.', 'publish': 'Published. New enrollments use this version; running ones keep theirs.', 'set-status': 'Status saved.',
  'restore-version': 'Version restored into the draft.', 'save-settings': 'Settings saved.', 'save-json': 'Draft saved.', 'enroll': 'Contacts added.',
  'test': 'Test run finished. Nothing was changed.', 'cancel-run': 'Enrollment cancelled.',
  'save-error-emails': 'Error alert addresses saved.', 'retry-run': 'Enrollment is running again from that step.', 'copy-steps': 'Steps copied into the draft. They are not connected yet: wire them in, then publish.',
  'test-step': 'Step tested. Nothing was changed or sent.', 'test-trigger': 'Trigger checked.',
  'add-endpoint': 'Webhook endpoint added. Copy its secret to verify X-RankHub-Signature.', 'set-endpoint': 'Endpoint saved.',
  'add-hook': 'Inbound hook created. Post JSON to its URL.', 'set-hook': 'Hook saved.', 'save-outbound-email': 'Outbound email setting saved.',
  'from-recipe': 'Draft created from the recipe. Review the steps, then publish.',
  'from-template': 'Draft created from the template. Review the steps, then publish.', 'save-default-assignee': 'Default assignee saved.', // KW Wave 2 F7
  'delete-workflow': 'Workflow deleted.', // r12-crm
  'save-canvas': 'Canvas saved. The step order is the run order.', // r12-crm BQ-18
  'save-builder': 'Draft saved.', // 247
  'save-wf-settings': 'Workflow settings saved.', 'save-engagement-rules': 'Engagement points saved.', 'create-folder': 'Folder created.', 'rename-folder': 'Folder renamed.',
  'delete-folder': 'Folder deleted. Its workflows moved out of it.', 'set-folder-access': 'Folder access saved.', 'move-folder': 'Folder moved. Its sub-folders and workflows moved with it.', 'save-pause': 'Pause saved. The chosen workflows enroll nobody on those dates.', 'delete-pause': 'Pause deleted. No workflow was changed.','trash-workflow': 'Moved to the trash. Restore it from the Trash tab.',
  'restore-workflow': 'Restored. It is paused: publish or resume it when you are ready.', 'move-workflow': 'Moved.', 'bulk': 'Done. Anything that could not be changed is listed below.',
  'autosave': 'Autosaved.', 'find-replace': 'Find and replace done.', 'save-window': 'Time window saved.', 'create-snapshot': 'Snapshot created.', 'apply-snapshot': 'Snapshot applied as drafts.',
  'delete-snapshot': 'Snapshot deleted.', 'import-snapshot': 'Snapshot imported.', 'create-bundle': 'Bundle created.', 'archive-bundle': 'Bundle archived.', 'save-rebill': 'Rate saved.',
  'register-app-action': 'App action registered.', 'set-app-action': 'App action saved.', 'delete-app-action': 'App action deleted.', 'create-custom-trigger': 'Custom trigger created.',
  'delete-custom-trigger': 'Custom trigger deleted.', 'fire-custom-trigger': 'Custom trigger fired.', 'ai-build': 'Draft built. Read it, then publish.', 'ai-undo': 'Put the draft back.',
  'ai-assist': 'Answered.', 'ai-code': 'Code written.',
  'test-email-step': 'Test email sent to your address.', 'save-webhook-credential': 'Credential saved. The secret is stored sealed and never shown again.', 'delete-webhook-credential': 'Credential deleted.',
  'connect-app': 'App connected. The secret is stored sealed and never shown again.', 'disconnect-app': 'App disconnected. Its steps are skipped and its hook answers 404 until you connect it again.', 'reveal-app-hook-secret': 'Here is the value the app sent.',
};
// 106: Connections tab actions (webhook endpoints, inbound hooks, outbound email); they redirect back to that tab.
const CONNECTIONS = new Set(['add-endpoint', 'set-endpoint', 'add-hook', 'set-hook', 'save-outbound-email']);
const link = (ctx, extra = {}) => `/crm/workflows?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
// customUrl: an owner or admin of a signed-in session. An API key never has the admin permission (security.js can()), so it cannot save a webhook step's own URL.
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role, customUrl: !!ctx.req?.auth && can(ctx.req.auth, 'admin'), lang: ctx.req?.lang });
const pick = (b, keys) => Object.fromEntries(keys.filter((k) => b[`cfg_${k}`] !== undefined).map((k) => [k, b[`cfg_${k}`]]));
let seq = 0;
const newId = (def) => { let id; do { id = `s${Date.now().toString(36).slice(-4)}${(seq++ % 100).toString(36)}`; } while (def.steps.some((s) => s.id === id)); return id; };

registerTool('crm/workflows', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Workflows belong to a project (one per brand or business).' };
  const req = ctx.req; const b = req.query; const s = scopeOf(ctx);
  const vm = { state: 'ok', view: 'crm-workflows', headStyle: 'crm', source: { name: 'RankHub CRM (own records + job queue)', fetchedAt: new Date().toISOString(), cost: 0 } };
  if (req.method === 'POST') {
    const action = String(b.action || '');
    const fieldsFor = (type) => (wf.STEP_FIELDS[type] || []).map(([k]) => k);
    const actions = {
      'create-workflow': () => wf.createWorkflow(s, b),
      'save-trigger': async () => {
        const type = b.trigger_type || '';
        const filters = Object.fromEntries(Object.entries(b).filter(([k]) => k.startsWith('f_')).map(([k, v]) => [k.slice(2), v]));
        const picker = b.workflow_form_mode === undefined ? null
          : await selectedFormFilter(b, config.crm.workflowMultiFormPicker, (ids) => scopedFormRows(q, s, ids));
        return wf.editDraft(s, b, (def) => { def.trigger = replaceClassicTrigger(def.trigger, type, filters, picker); return def; });
      },
      'add-step': () => wf.editDraft(s, b, (def) => { def.steps.push({ id: newId(def), type: b.step_type, config: pick(b, fieldsFor(b.step_type)) }); return def; }),
      'update-step': () => wf.editDraft(s, b, (def) => { const st = def.steps.find((x) => x.id === b.step_id); if (st) st.config = pick(b, fieldsFor(st.type)); return def; }),
      'move-step': () => wf.editDraft(s, b, (def) => { const i = def.steps.findIndex((x) => x.id === b.step_id); const j = i + (b.dir === 'up' ? -1 : 1); if (i >= 0 && j >= 0 && j < def.steps.length) [def.steps[i], def.steps[j]] = [def.steps[j], def.steps[i]]; return def; }),
      'delete-step': () => wf.editDraft(s, b, (def) => { def.steps = def.steps.filter((x) => x.id !== b.step_id); for (const x of def.steps) for (const k of ['then', 'else', 'target', 'r1_then', 'r2_then', 'r3_then', 'r4_then', 'r5_then']) if (x.config?.[k] === b.step_id) delete x.config[k]; def.steps = def.steps.filter((x) => !(x.type === 'go_to' && !x.config.target)); return def; }),
      'publish': () => wf.publish(s, b),
      'set-status': () => wf.setStatus(s, b),
      'restore-version': () => wf.restoreVersion(s, b),
      'save-settings': async () => { const w = await wf.readWorkflow(s, b.workflow_id, { forWrite: true }); return wf.saveDraft(s, { workflow_id: w.id, revision: b.revision ?? w.revision, definition: stopOnReplySetting(w.draft, b), name: b.name, folder: b.folder, allow_reentry: b.allow_reentry ?? '0' }); },
      'save-json': () => wf.saveDraft(s, { workflow_id: b.workflow_id, revision: b.revision, definition: b.definition }),
      'enroll': () => wf.enrollManual(s, { workflow_id: b.workflow_id, contact_ids: b.contact_ids ?? b.contact_id }),
      'test': () => wf.simulate(s, b),
      'cancel-run': () => wf.cancelRun(s, b),
      'save-error-emails': () => admin.saveSettings(s, { error_emails: b.error_emails ?? '' }), // lane G D-A3-013 (flag off: nothing is saved)
      'retry-run': () => wgOps.retryRun(s, b), 'copy-steps': () => wgOps.copySteps(s, b), 'test-step': () => wgOps.testStep(s, b), 'test-trigger': () => wgOps.testTrigger(s, b),
      'add-endpoint': () => hooks.createEndpoint(s, b),
      'set-endpoint': () => hooks.setEndpoint(s, b),
      'add-hook': () => inbound.createHook(s, b),
      'set-hook': () => inbound.setHook(s, b),
      'save-outbound-email': () => docEmail.setOutboundEmail(s, b.outbound_email),
      'from-recipe': () => wf.createFromRecipe(s, b),
      'from-template': () => tpl.installTemplate(s, b.template), // KW Wave 2 F7a
      'save-default-assignee': () => asg.setDefaultAssignee(s, b.user_id || null), // KW Wave 2 F7b
      'delete-workflow': () => wf.deleteWorkflow(s, b), // r12-crm BUG-057
      'save-canvas': () => wf.saveCanvas(s, b), // r12-crm BQ-18
      'save-builder': () => wf.saveBuilder(s, b), // 247: validates with validateDefinition, the same as save-json
      'connect-app': () => apps.connectApp(s, b), 'disconnect-app': () => apps.disconnectApp(s, b), 'reveal-app-hook-secret': () => apps.revealHookSecret(s, b), // Batch R4
      // ---- wave 2 lane 9 ----
      'save-wf-settings': () => admin.saveSettings(s, b.form === '1' ? { autosave: b.autosave || '0', company_workflows: b.company_workflows || '0', ai_helper: b.ai_helper || '0' } : b), // a form omits unchecked boxes: missing = off
      'save-engagement-rules': () => tx((db) => eng.saveRules(db, s, b)),
      'create-folder': () => folders.createFolder(s, b), 'rename-folder': () => folders.renameFolder(s, b), 'delete-folder': () => folders.deleteFolder(s, b),
      'move-folder': () => folders.moveFolder(s, b),
      'save-pause': () => pauses.savePause(s, b), 'delete-pause': () => pauses.deletePause(s, b),
      'set-folder-access': () => folders.setFolderAccess(s, { folder_id: b.folder_id, restricted: b.restricted, members: b.members ?? membersFrom(b) }),
      'trash-workflow': () => admin.trashWorkflow(s, b), 'restore-workflow': () => admin.restoreWorkflow(s, b), 'move-workflow': () => admin.moveWorkflow(s, b),
      'bulk': () => admin.bulkWorkflows(s, { ...b, ids: b.ids ?? b.workflow_ids }),
      'autosave': () => admin.autosaveDraft(s, b), 'find-replace': () => admin.findReplaceWorkflow(s, b),
      'save-window': () => wf.editDraft(s, b, (def) => {
        const days = [].concat(b.tw_days ?? []).map(Number);
        if (!['1', 'on', 'true'].includes(String(b.tw_on))) { if (def.settings) { delete def.settings.time_window; if (!Object.keys(def.settings).length) delete def.settings; } return def; }
        def.settings = { ...(def.settings || {}), time_window: { days, start: b.tw_start, end: b.tw_end } };
        return def;
      }),
      'create-snapshot': () => admin.createSnapshot(s, { name: b.name, note: b.note, workflow_ids: b.workflow_ids ?? b.ids ?? b.workflow_id }),
      'apply-snapshot': () => admin.applySnapshot(s, b), 'delete-snapshot': () => admin.deleteSnapshot(s, b), 'import-snapshot': () => admin.importSnapshot(s, b),
      'create-bundle': () => admin.createBundle(s, b), 'archive-bundle': () => admin.archiveBundle(s, b), 'save-rebill': () => admin.saveRebill(s, b),
      'register-app-action': () => admin.registerMarketplaceAction(s, b), 'set-app-action': () => admin.setMarketplaceAction(s, b), 'delete-app-action': () => admin.deleteMarketplaceAction(s, b),
      'create-custom-trigger': () => ingest.createCustomTrigger(s, b), 'delete-custom-trigger': () => ingest.deleteCustomTrigger(s, b), 'fire-custom-trigger': () => ingest.fireCustomTrigger(s, b),
      'ai-build': () => ai.build(s, b), 'ai-undo': () => ai.undoBuild(s, b), 'ai-assist': () => ai.assist(s, b), 'ai-code': () => ai.writeCode(s, b),
      // Batch R1: 'Send test to me' (D-A3-061) and the Custom Webhook step's saved credentials (GHL-548)
      'test-email-step': () => wf.sendStepTest(s, b),
      'save-webhook-credential': async () => { if (!r1.r1On('workflowWebhookRetry')) { const e = new Error('Saved credentials are off on this server (CRM_WORKFLOW_WEBHOOK_RETRY is not set).'); e.crm = true; e.statusCode = 409; throw e; } const r = await tx((db) => r1.saveCredential(db, s, b)); if (r.error) { const e = new Error(r.error); e.crm = true; e.statusCode = 400; throw e; } return r; },
      'delete-webhook-credential': async () => { const r = await tx((db) => db.run('DELETE FROM crm_workflow_credentials WHERE id=? AND workspace_id=? AND project_id=?', [Number(b.credential_id) || 0, s.workspaceId, s.projectId])); if (!r.affectedRows) { const e = new Error('Credential not found'); e.crm = true; e.statusCode = 404; throw e; } return { deleted: true }; },
    };
    // lane G: a flag that is off leaves its actions out, so they answer 400 'Unknown action' exactly as before this lane existed
    for (const [flag, names] of [['workflowErrorAlerts', ['save-error-emails']], ['workflowRetryRun', ['retry-run', 'test-step', 'test-trigger']], ['workflowCopySteps', ['copy-steps']]]) if (!wg.gOn(flag)) for (const n of names) delete actions[n];
    if (!actions[action]) { vm.statusCode = 400; vm.flash = vm.error = 'Unknown action'; }
    else if (OWNER.has(action) && !can(req.auth, 'admin')) { vm.statusCode = 403; vm.flash = vm.error = 'Only an owner or admin can build or publish workflows.'; }
    else {
      try {
        vm.result = await actions[action]();
        vm.flash = DONE[action];
        if (!['test', 'test-step', 'test-trigger', 'test-email-step', 'reveal-app-hook-secret'].includes(action)) { // Batch R4: the revealed value is shown on this render only, never put in a redirect address
          const id = ['create-workflow', 'from-recipe', 'from-template'].includes(action) ? vm.result.id : CONNECTIONS.has(action) || ADMIN_TAB.has(action) || LIST_ACTIONS.has(action) || action === 'delete-workflow' ? null : b.workflow_id;
          vm.redirect = link(ctx, { ...(id ? { w: String(id) } : {}), ...(CONNECTIONS.has(action) ? { tab: 'connections' } : ADMIN_TAB.has(action) ? { tab: 'admin' } : b.tab ? { tab: b.tab } : {}), saved: action });
        }
      } catch (e) {
        if (!e.crm && !(e instanceof SyntaxError)) throw e;
        vm.statusCode = e.statusCode || 400; vm.flash = vm.error = e.message;
      }
    }
  }
  const cat = wf.catalogue();
  const extra = { catalogue: cat, stepFields: wf.STEP_FIELDS, triggerFilters: wf.triggerFiltersView(), canManage: can(req.auth, 'admin'), saved: b.saved || '', recipes: wf.recipesFor(), templates: tpl.listTemplates(), defaultAssignee: await asg.getDefaultAssignee(s).catch(() => null) }; // KW Wave 2 F7
  const trashView = b.tab === 'trash';
  const workflows = await wf.listWorkflows(s, { trashed: trashView });
  extra.workflows = workflows;
  extra.summary = wf.workflowSummary(workflows); // lane J: the count header
  if (wg.gOn('workflowStats') && !trashView) extra.perf = await wg.listPerformance(s, workflows.map((o) => o.id)); // lane G GHL-401: last 30 days per workflow
  extra.bulk = vm.result && b.action === 'bulk' ? vm.result : null; // what a bulk action could not do
  const openId = Number(b.w || (vm.result && ['test', 'test-step', 'test-trigger', 'test-email-step'].includes(b.action) ? b.workflow_id : 0)) || null;
  if (openId) {
    try {
      const w = await wf.readWorkflow(s, openId);
      const tab = ['settings', 'history', 'logs', 'test'].includes(b.tab) ? b.tab : 'builder';
      extra.workflow = w; extra.tab = tab;
      extra.addType = b.add_type && wf.STEP_FIELDS[b.add_type] ? b.add_type : null;
      extra.editStep = b.edit || null;
      // BUG-060: the JSON of an open workflow (?w=<id>&format=json) always carries its enrollment runs; runs on a job an
      // assigned-only login may not see are left out (r11-crm).
      // W4.5 GHL-399: with CRM_WORKFLOW_HISTORY_FILTERS on, the date range and status come from the filter form; off, the call is as before.
      const histF = w45On('workflowHistoryFilters') ? historyFilterOf(b) : null;
      if (tab === 'history' || b.format === 'json' || wantsJson(req)) extra.runs = await filterByJob(s, await wf.listRuns(s, w.id, histF ? { status: histF.status, ...historyBounds(histF) } : { status: b.status }), 'job_id', { keepNull: true });
      if (tab === 'history' && extra.runs && wg.gOn('workflowRetryRun')) extra.runSteps = await wg.runVersionSteps(s, w.id, extra.runs.filter((r) => r.status === 'failed').map((r) => r.id)); // review fix: Replay-from lists the run's own version
      if (tab === 'history') extra.historyFilter = histF;
      if (tab === 'logs') extra.logs = await wf.stepLog(s, w.id, b.run_id || null);
      if (tab === 'logs') extra.runAnchors = w45On('workflowRunLinks'); // W4.5 D-A3-016: each log row gets an anchor a message link can open
      if (tab === 'test' && b.action === 'test' && vm.result) extra.trace = vm.result.trace;
      if (tab === 'test' && ['test-step', 'test-trigger'].includes(b.action) && vm.result) extra.partTest = { action: b.action, ...vm.result }; // lane G D-A3-015
      // lane G: each flag adds its own key; with every flag off the page model is exactly as before
      if (wg.gOn('workflowCopySteps') && b.copy_from && can(req.auth, 'admin')) { // lane G D-A3-018: the steps of the workflow to copy from (view access, this project only)
        try { const src = await wf.readWorkflow(s, b.copy_from); extra.copySource = { id: src.id, name: src.name, steps: (src.draft.steps || []).map((st, i) => ({ id: st.id, index: i + 1, type: st.type, label: st.name || st.type })) }; } catch (e) { if (!e.crm) throw e; }
      }
      const gf = ['workflowStats', 'workflowErrorAlerts', 'workflowRetryRun', 'workflowCopySteps'].filter((k) => wg.gOn(k));
      if (gf.length) extra.g = Object.fromEntries(gf.map((k) => [k, true]));
      extra.contacts = (await crm.listContacts(s, { limit: 100 })).items.map((c) => ({ id: c.id, name: c.name }));
      extra.forms = await q('SELECT id, title FROM crm_forms WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 100', [s.workspaceId, s.projectId]);
      if (tab === 'builder' && extra.canManage) {
        const picker = await pickerFor(w.draft.trigger, extra.forms, config.crm.workflowMultiFormPicker, (ids) => scopedFormRows(q, s, ids));
        if (picker) extra.classicFormPicker = picker;
      }
      extra.stages = await q('SELECT s.id, CONCAT(p.name, ": ", s.name) AS name, p.id AS pipeline_id FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id WHERE s.workspace_id=? AND p.project_id=? ORDER BY p.id, s.position', [s.workspaceId, s.projectId]);
      extra.calendars = await q('SELECT id, name FROM crm_calendars WHERE workspace_id=? AND project_id=? ORDER BY id', [s.workspaceId, s.projectId]);
      extra.users = await q('SELECT id, COALESCE(name, email) AS name FROM users WHERE workspace_id=? ORDER BY id LIMIT 100', [s.workspaceId]);
      extra.endpoints = (await hooks.listEndpoints(s)).map((e) => ({ id: e.id, name: e.name, active: e.active }));
      if (r1.r1On('workflowWebhookRetry')) extra.webhookCredentials = await r1.listCredentials({ all: q, get: async (sql, args) => (await q(sql, args))[0] || null, run: q }, s); // Batch R1 GHL-548: name, kind and mask only, never the secret
      extra.canvas = await wf.canvasFor(s, w); // r12-crm BQ-18: nodes + connectors of the draft (page, JSON, REST, MCP)
      const st = await admin.getSettings(s);
      extra.wfSettings = st; extra.timeWindow = w.draft.settings?.time_window || null;
      extra.stopOnReply = w45On('workflowStopOnReply') ? stopOnReplyOf(w.draft) : null; // W4.5 GHL-406: the settings checkbox (null = flag off, no checkbox)
      const projects = await q('SELECT id, name FROM projects WHERE workspace_id=? ORDER BY id LIMIT 100', [s.workspaceId]);
      const marketplace = (await admin.listMarketplaceActions(s)).map((a) => ({ id: a.id, label: a.label, app_key: a.app_key, active: Number(a.active) }));
      extra.builder = await wf.builderFor(s, w, { forms: extra.forms, stages: extra.stages, calendars: extra.calendars, users: extra.users, endpoints: extra.endpoints, workflows: workflows.map((o) => ({ id: o.id, name: o.name })), projects, marketplace },
        { autosave: !!st.autosave, ai: { on: !!st.ai_helper && claudeConfigured(), configured: claudeConfigured() } }); // 247: the canvas editor's model
      if (config.featureTogglePanel && extra.builder.w44) {
        const { projectWorkflowControls } = await import('../launch/feature-panel.js');
        extra.builder.w44 = await projectWorkflowControls(s, extra.builder.w44);
      }
      extra.builderJson = wf.scriptJson(extra.builder);
      if (wg.gOn('workflowStats')) { extra.triggerLine = extra.builder.trigger_line; extra.stats = extra.builder.stats; } // lane G GHL-402, D-A3-014
      if (wg.gOn('workflowErrorAlerts')) extra.errorEmails = st.error_emails || ''; // lane G D-A3-013
      extra.view = b.view === 'canvas' || b.view === 'list' ? b.view : ''; // '' = canvas on desktop, list under 768px
    } catch (e) { if (!e.crm) throw e; }
  }
  const tabList = !openId && ['catalogue', 'connections', 'admin', 'trash', ...(hist.contactHistoryOn() ? ['contact'] : [])].includes(b.tab) ? b.tab : 'list';
  if (tabList === 'contact') { // D-A3-025: every workflow one contact entered (read only; flag off: this tab does not exist)
    extra.contactId = String(b.contact_id ?? '');
    if (extra.contactId) { try { extra.contactHistory = await hist.contactWorkflowHistory(s, b.contact_id); } catch (e) { if (!e.crm) throw e; extra.contactError = e.message; } }
  }
  extra.listTab = tabList;
  if (!openId && tabList === 'list') { extra.folderList = await folders.listFolders(s); extra.users = await q('SELECT id, COALESCE(name, email) AS name FROM users WHERE workspace_id=? ORDER BY id LIMIT 100', [s.workspaceId]); } // KW Wave 2 F7b: the default-assignee picker
  if (tabList === 'admin') {
    extra.wfSettings = await admin.getSettings(s);
    extra.folderList = await folders.listFolders(s);
    if (folders.nestingOn()) extra.nestedFolders = true; // GHL-388: sub-folder controls on the Admin tab (flag off: no key)
    if (assets.assetUsageOn()) { // D-A3-024: where a tag, form, template or calendar is used (read only; flag off: no key)
      extra.assetUsageOn = true;
      if (b.asset_kind) {
        extra.assetQuery = { kind: String(b.asset_kind), value: String(b.asset_value ?? '') };
        try { extra.assetUsage = await assets.assetUsage(s, { kind: b.asset_kind, value: b.asset_value }); } catch (e) { if (!e.crm) throw e; extra.assetError = e.message; }
      }
    }
    if (pauses.datePausesOn()) { // D-A3-017: date pauses (flag off: no key)
      extra.datePausesOn = true;
      extra.pauses = await pauses.listPauses(s);
      extra.pauseOptions = await pauses.pauseOptions(s);
    }
    extra.users = await q('SELECT id, COALESCE(name, email) AS name FROM users WHERE workspace_id=? ORDER BY id LIMIT 100', [s.workspaceId]);
    extra.projects = await q('SELECT id, name FROM projects WHERE workspace_id=? ORDER BY id LIMIT 100', [s.workspaceId]);
    extra.allWorkflows = await wf.listWorkflows(s);
    extra.snapshots = extra.canManage ? await admin.listSnapshots(s) : []; // snapshots hold copies of workflows: owners/admins only
    extra.exportJson = extra.canManage && b.export ? (await admin.exportSnapshot(s, { snapshot_id: b.export }).catch((e) => { if (!e.crm) throw e; return { json: '' }; })).json : '';
    extra.usage = await admin.usageReport(s, { period: b.period });
    extra.bundles = await admin.listBundles(s);
    extra.appActions = await admin.listMarketplaceActions(s);
    if (apps.appConnectorsOn()) extra.appConnectors = { catalog: apps.appCatalog(), connections: extra.canManage ? await apps.listConnections(s) : (await apps.listConnections(s)).map((c) => ({ ...c, hook_path: '' })), revealed: b.action === 'reveal-app-hook-secret' && vm.result?.value ? vm.result : null }; // Batch R4: the key exists only while the flag is on; the hook address only for owners/admins
    extra.endpoints = (await hooks.listEndpoints(s)).map((e) => ({ id: e.id, name: e.name, active: e.active }));
    extra.customTriggers = await ingest.listCustomTriggers(s);
    extra.engagementRules = await eng.rulesFor({ get: one }, s);
    extra.claude = claudeConfigured();
  }
  if (tabList === 'connections') {
    // Secrets are shown to owners/admins only; everyone else sees that one exists.
    extra.endpoints = (await hooks.listEndpoints(s)).map((e) => ({ ...e, secret: extra.canManage ? e.secret : '' }));
    extra.deliveries = await hooks.recentDeliveries(s, 50);
    if (config.crm.webhookLogFilter) { // GHL-246: filter the log by result, endpoint and event name (read only; flag off: the plain list above)
      const fs = hooks.DELIVERY_STATUSES.includes(String(b.dstatus)) ? String(b.dstatus) : '';
      const fe = /^\d{1,12}$/.test(String(b.dendpoint || '')) ? String(b.dendpoint) : '';
      const ft = String(b.devent || '').trim().slice(0, 80);
      extra.deliveryFilter = { status: fs, endpoint: fe, event: ft, on: !!(fs || fe || ft), counts: await hooks.deliveryCounts(s), statuses: hooks.DELIVERY_STATUSES };
      if (extra.deliveryFilter.on) { const r = await hooks.searchDeliveries(s, { status: fs, endpointId: fe, text: ft, limit: 100, keepError: true }); extra.deliveries = r.items; extra.deliveryFilter.total = r.total; }
    }
    extra.hooks = (await inbound.listHooks(s)).map((h) => ({ ...h, token: extra.canManage ? h.token : '' })); // the token is the hook's credential: owners/admins only, over JSON too
    extra.appUrl = config.appUrl;
    extra.outboundEmail = await docEmail.outboundEmailOn(null, s.workspaceId);
    extra.smtpReady = smtpConfigured();
  }
  vm.head = extra.workflow
    ? { title: extra.workflow.name, tabs: [['builder', 'Builder'], ['settings', 'Settings'], ['history', 'Enrollment History'], ['logs', 'Execution Logs'], ['test', 'Test']].map(([k, l]) => ({ label: l, href: link(ctx, { w: String(extra.workflow.id), ...(k === 'builder' ? {} : { tab: k }) }), active: extra.tab === k })), actions: [{ label: 'All workflows', href: link(ctx) }] }
    : { title: 'Automation', tabs: [{ label: 'Workflows', href: link(ctx), active: tabList === 'list' }, { label: 'Triggers & Actions', href: link(ctx, { tab: 'catalogue' }), active: tabList === 'catalogue' }, { label: 'Connections', href: link(ctx, { tab: 'connections' }), active: tabList === 'connections' }, { label: 'Admin', href: link(ctx, { tab: 'admin' }), active: tabList === 'admin' }, { label: 'Trash', href: link(ctx, { tab: 'trash' }), active: tabList === 'trash' }, ...(hist.contactHistoryOn() ? [{ label: 'Contact trace', href: link(ctx, { tab: 'contact' }), active: tabList === 'contact' }] : [])], actions: extra.canManage ? [{ label: '+ Create workflow', href: link(ctx, { add: '1' }), primary: true }] : [] };
  extra.adding = b.add === '1';
  const trKpi = translator(ctx.req?.lang);
  vm.kpis = extra.workflow ? [] : [{ label: trKpi('Workflows'), value: workflows.length }, { label: trKpi('Published'), value: workflows.filter((w) => w.status === 'published').length }, { label: trKpi('Active enrollments'), value: workflows.reduce((a, w) => a + Number(w.active), 0) }];
  vm.extra = extra;
  return vm;
}, { cost: 'local' });
