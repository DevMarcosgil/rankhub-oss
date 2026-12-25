// Workflow builder administration (GHL parity wave 2, lane 9): project settings, the trash and Restore, bulk actions on the
// list, autosave, find and replace, snapshots (copy workflows to another project or another account), the premium-step
// usage page with owner-defined bundles, and marketplace app actions. Every function takes a scope
// { workspaceId, projectId, userId, role } from the signed-in session; none accepts a tenant id from request input.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { ownedWorkflow, readWorkflow, saveDraft, publish, setStatus, validateDefinition, STEP_FIELDS, assertCustomUrlSaves } from './workflows.js';
import { stripCustomHeaders, OWN_REQUEST_FIELDS } from './workflow-w43.js';
import { gOn, cleanEmails } from './workflow-g.js'; // lane G: error alert addresses
import { stripNotes } from './workflow-w44.js'; // W4.4: team notes never leave the workspace
import { folderGate, hiddenFolders, foldKey } from './workflow-folders.js';
import { findReplace } from './workflow-tools.js';
import { summarizeUsage, monthKey } from './workflow-usage.js';

const bool = (v) => ['1', 'true', 'on', 'yes', true, 1].includes(v);
const listIds = (v, max) => {
  const raw = Array.isArray(v) ? v : String(v ?? '').split(',');
  const ids = [...new Set(raw.map((x) => Number(String(x).trim())).filter((n) => Number.isSafeInteger(n) && n > 0))];
  if (!ids.length) fail(400, 'Choose at least one workflow');
  if (ids.length > max) fail(400, `Choose up to ${max} workflows at a time`);
  return ids;
};

// ---------- settings ----------
export async function getSettings(scope) {
  const r = await one('SELECT autosave, company_workflows, ai_helper FROM crm_workflow_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  const base = { autosave: r ? Number(r.autosave) : 1, company_workflows: r ? Number(r.company_workflows) : 0, ai_helper: r ? Number(r.ai_helper) : 0 };
  if (!gOn('workflowErrorAlerts')) return base;
  const e = await one('SELECT error_emails FROM crm_workflow_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]); // lane G D-A3-013 (flag off: key absent)
  return { ...base, error_emails: String(e?.error_emails || '') };
}
export async function saveSettings(scope, input) {
  if (gOn('workflowErrorAlerts') && input.error_emails !== undefined) { // lane G D-A3-013: the team addresses told when a step fails; checked before anything is saved
    const c = cleanEmails(input.error_emails);
    if (c.error) fail(400, c.error);
    await q(`INSERT INTO crm_workflow_settings (workspace_id, project_id, error_emails) VALUES (?,?,?) ON DUPLICATE KEY UPDATE error_emails=VALUES(error_emails), updated_at=CURRENT_TIMESTAMP(3)`, [scope.workspaceId, scope.projectId, c.emails.join(', ')]);
  }
  const cur = await getSettings(scope);
  const next = {
    autosave: input.autosave === undefined ? cur.autosave : (bool(input.autosave) ? 1 : 0),
    company_workflows: input.company_workflows === undefined ? cur.company_workflows : (bool(input.company_workflows) ? 1 : 0),
    ai_helper: input.ai_helper === undefined ? cur.ai_helper : (bool(input.ai_helper) ? 1 : 0),
  };
  await q(`INSERT INTO crm_workflow_settings (workspace_id, project_id, autosave, company_workflows, ai_helper) VALUES (?,?,?,?,?)
    ON DUPLICATE KEY UPDATE autosave=VALUES(autosave), company_workflows=VALUES(company_workflows), ai_helper=VALUES(ai_helper), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.workspaceId, scope.projectId, next.autosave, next.company_workflows, next.ai_helper]);
  return gOn('workflowErrorAlerts') ? { ...next, error_emails: cur.error_emails } : next;
}

// ---------- trash and restore (GHL-398) ----------
// Move to trash stops new enrollments and hides the workflow from every list; runs already going finish. Restore brings it
// back PAUSED (publishing again is a deliberate click). Delete forever is the existing delete (no active runs).
export async function trashWorkflow(scope, input) {
  return tx(async (db) => {
    const w = await ownedWorkflow(db, scope, input.workflow_id, true);
    await db.run("UPDATE crm_workflows SET deleted_at=CURRENT_TIMESTAMP, deleted_by=?, status='paused', updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [scope.userId ?? null, w.id, scope.workspaceId]);
    await db.run('DELETE FROM crm_workflow_schedules WHERE workflow_id=? AND workspace_id=?', [w.id, scope.workspaceId]);
    await activity(db, scope, 'workflow.trashed', w.id, w.name);
    return { id: w.id, trashed: true };
  });
}
export async function restoreWorkflow(scope, input) {
  return tx(async (db) => {
    const w = await ownedWorkflow(db, scope, input.workflow_id, true, { trashed: true });
    if (!w.deleted_at) fail(409, 'That workflow is not in the trash');
    await db.run('UPDATE crm_workflows SET deleted_at=NULL, deleted_by=NULL, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [w.id, scope.workspaceId]);
    await activity(db, scope, 'workflow.restored', w.id, w.name);
    return { id: w.id, restored: true, status: w.status };
  });
}

// ---------- move, bulk (GHL-390) ----------
export async function moveWorkflow(scope, input) {
  const folder = str(input.folder, { max: 80, label: 'Folder' });
  return tx(async (db) => {
    const w = await ownedWorkflow(db, scope, input.workflow_id, true);
    if (folder !== w.folder) await folderGate(db, scope, folder, 'edit');
    await db.run('UPDATE crm_workflows SET folder=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [folder, w.id, scope.workspaceId]);
    await activity(db, scope, 'workflow.moved', w.id, `${w.name} to ${folder || 'no folder'}`);
    return { id: w.id, folder };
  });
}
export const BULK_OPS = ['move', 'publish', 'pause', 'trash', 'restore'];
// Each workflow is its own transaction: one that cannot be done (an unfinished step, a folder the person may not edit) is
// reported and the others still go through.
export async function bulkWorkflows(scope, input) {
  const op = String(input.op || '');
  if (!BULK_OPS.includes(op)) fail(400, `Choose ${BULK_OPS.join(', ')}`);
  const ids = listIds(input.ids ?? input.workflow_ids, 200);
  const ok = []; const failed = [];
  for (const id of ids) {
    try {
      if (op === 'move') await moveWorkflow(scope, { workflow_id: id, folder: input.folder });
      else if (op === 'publish') await publish(scope, { workflow_id: id });
      else if (op === 'pause') await setStatus(scope, { workflow_id: id, status: 'paused' });
      else if (op === 'trash') await trashWorkflow(scope, { workflow_id: id });
      else await restoreWorkflow(scope, { workflow_id: id });
      ok.push(id);
    } catch (e) {
      if (!e.crm) throw e;
      failed.push({ id, reason: e.message });
    }
  }
  return { op, ok, failed };
}

// ---------- autosave (GHL-392) ----------
export async function autosaveDraft(scope, input) {
  const st = await getSettings(scope);
  if (!st.autosave) fail(409, 'Autosave is off for this project (Workflow settings).');
  const saved = await saveDraft(scope, { workflow_id: input.workflow_id, revision: input.revision, definition: input.definition });
  await q('UPDATE crm_workflows SET autosaved_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [saved.id, scope.workspaceId, scope.projectId]);
  return { ...saved, autosaved_at: new Date().toISOString() };
}

// ---------- find and replace (GHL-396) ----------
export async function findReplaceWorkflow(scope, input) {
  const w = await readWorkflow(scope, input.workflow_id, { forWrite: true });
  let ids = null;
  if (input.step_ids !== undefined && input.step_ids !== '') ids = Array.isArray(input.step_ids) ? input.step_ids : String(input.step_ids).split(',').map((x) => x.trim()).filter(Boolean);
  // The own-request fields of a webhook step (URL, method, headers, query, body) are neither searched nor changed for anyone but an
  // owner or admin: they are taken out of the draft for the search and put back, as stored, into the result.
  const hidden = {}; let visible = w.draft;
  if (!scope.customUrl) {
    visible = structuredClone(w.draft);
    for (const s of visible.steps || []) {
      if (s.type !== 'webhook_custom_webhook') continue;
      hidden[s.id] = {};
      for (const k of OWN_REQUEST_FIELDS) if (k in (s.config || {})) { hidden[s.id][k] = s.config[k]; delete s.config[k]; }
    }
  }
  let r;
  try { r = findReplace(visible, input.find, input.replace, { caseSensitive: bool(input.case_sensitive), stepIds: ids, dry: bool(input.dry) }); } catch (e) { fail(400, e.message); }
  if (!scope.customUrl) r.definition = { ...r.definition, steps: (r.definition.steps || []).map((s) => (hidden[s.id] ? { ...s, config: { ...s.config, ...hidden[s.id] } } : s)) };
  if (bool(input.dry) || !r.total) return { dry: bool(input.dry), changed: false, total: r.total, matches: r.matches };
  const saved = await saveDraft(scope, { workflow_id: w.id, revision: input.revision ?? w.revision, definition: r.definition });
  return { dry: false, changed: true, total: r.total, matches: r.matches, revision: saved.revision };
}

// ---------- snapshots (GHL-409) ----------
const ID_KINDS = new Set(['stage', 'user', 'workflow', 'endpoint', 'calendar', 'project', 'marketplace']);
const ID_FILTERS = new Set(['pipeline_id', 'stage_id', 'form_id', 'calendar_id', 'link_id', 'hook_id']);
// A copy for another project: ids that only mean something in this project (a stage, a person, a form, another workflow)
// are cleared, so publishing the copy asks for them again instead of pointing at someone else's rows.
export function portable(def) {
  const out = structuredClone(stripNotes(def)); let cleared = 0;
  for (const k of Object.keys(out.trigger?.filters || {})) if (ID_FILTERS.has(k)) { delete out.trigger.filters[k]; cleared++; }
  for (const s of out.steps || []) {
    for (const [k, , kind] of STEP_FIELDS[s.type] || []) if (ID_KINDS.has(kind) && s.config?.[k] !== undefined) { delete s.config[k]; cleared++; }
    if (s.type === 'create_update_opportunity' && s.config?.stage_id) { delete s.config.stage_id; cleared++; }
  }
  return { definition: out, cleared };
}
const SNAP_MAX_BYTES = 2_000_000;
export async function createSnapshot(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Snapshot name' });
  const note = str(input.note, { max: 500, label: 'Note' });
  const ids = listIds(input.workflow_ids ?? input.ids, 100);
  return tx(async (db) => {
    const flows = [];
    for (const id of ids) {
      const w = await ownedWorkflow(db, scope, id, false);
      const pd = portable(JSON.parse(w.draft_definition || '{}'));
      // Header values leave only for an owner or admin; anyone else gets the steps with the headers removed.
      flows.push({ name: w.name, folder: w.folder, allow_reentry: Number(w.allow_reentry) ? 1 : 0, cleared: pd.cleared, definition: scope.customUrl ? pd.definition : stripCustomHeaders(pd.definition) });
    }
    const payload = JSON.stringify({ format: 'rankhub-workflows', version: 1, workflows: flows.map((f) => ({ name: f.name, folder: f.folder, allow_reentry: f.allow_reentry, definition: f.definition })) });
    if (payload.length > SNAP_MAX_BYTES) fail(400, 'That is too large for one snapshot. Choose fewer workflows.');
    const r = await db.run('INSERT INTO crm_workflow_snapshots (workspace_id, project_id, name, note, payload, workflow_count, created_by) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, note, payload, flows.length, scope.userId ?? null]);
    await activity(db, scope, 'workflow_snapshot.created', r.insertId, `${name} (${flows.length} workflow(s))`);
    return { id: r.insertId, workflows: flows.length, cleared: flows.reduce((n, f) => n + f.cleared, 0) };
  });
}
// A snapshot belongs to the project it was made in, and it holds copies of workflows: whoever may not open a folder one of
// them came from may not list, export or apply the snapshot either.
const foldersIn = (payload) => { try { return [...new Set((JSON.parse(payload).workflows || []).map((f) => String(f.folder || '')))]; } catch { return []; } };
export async function listSnapshots(scope) {
  const hidden = new Set(await hiddenFolders(scope));
  const rows = await q(`SELECT s.id, s.name, s.note, s.workflow_count, s.created_at, s.project_id, s.payload, p.name AS project_name FROM crm_workflow_snapshots s LEFT JOIN projects p ON p.id=s.project_id AND p.workspace_id=s.workspace_id
    WHERE s.workspace_id=? AND s.project_id=? ORDER BY s.id DESC LIMIT 100`, [scope.workspaceId, scope.projectId]);
  return rows.filter((r) => !foldersIn(r.payload).some((f) => hidden.has(foldKey(f)))).map(({ payload, ...r }) => r);
}
async function ownedSnapshot(db, scope, id) {
  const s = await db.get('SELECT * FROM crm_workflow_snapshots WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Snapshot'), scope.workspaceId, scope.projectId]);
  if (!s) fail(404, 'Snapshot not found');
  for (const f of foldersIn(s.payload)) await folderGate(db, scope, f, 'view');
  return s;
}
// Copies a snapshot's workflows into a project of this workspace (default: this one) as DRAFTS in a "Snapshot: name" folder.
export async function applySnapshot(scope, input) {
  return tx(async (db) => {
    const snap = await ownedSnapshot(db, scope, input.snapshot_id);
    const target = input.project_id ? await db.get('SELECT id FROM projects WHERE id=? AND workspace_id=?', [idOf(input.project_id, 'Project'), scope.workspaceId]) : { id: scope.projectId };
    if (!target) fail(404, 'Project not found in this workspace');
    let payload; try { payload = JSON.parse(snap.payload); } catch { fail(409, 'This snapshot cannot be read'); }
    const folder = `Snapshot: ${snap.name}`.slice(0, 80);
    const tscope = { ...scope, projectId: target.id };
    let created = 0;
    for (const f of payload.workflows || []) {
      const def = validateDefinition(stripNotes(f.definition));
      assertCustomUrlSaves(tscope, def, []);
      await db.run('INSERT INTO crm_workflows (workspace_id, project_id, name, folder, draft_definition, allow_reentry, created_by) VALUES (?,?,?,?,?,?,?)',
        [scope.workspaceId, target.id, String(f.name || 'Workflow').slice(0, 120), folder, JSON.stringify(def), f.allow_reentry ? 1 : 0, scope.userId ?? null]);
      created++;
    }
    await activity(db, tscope, 'workflow_snapshot.applied', snap.id, `${snap.name}: ${created} draft(s) in project ${target.id}`);
    return { created, project_id: target.id, folder };
  });
}
// The snapshot as a file the owner can take to another account, and the way back in.
export async function exportSnapshot(scope, input) {
  const s = await ownedSnapshot({ get: one }, scope, input.snapshot_id);
  if (scope.customUrl) return { name: s.name, json: s.payload };
  // For anyone who is not an owner or admin, the header values in the stored copy are removed as the file leaves.
  const data = JSON.parse(s.payload);
  for (const f of data.workflows || []) f.definition = stripCustomHeaders(f.definition);
  return { name: s.name, json: JSON.stringify(data) };
}
export async function importSnapshot(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Snapshot name' });
  const text = String(input.json ?? '');
  if (text.length < 20 || text.length > SNAP_MAX_BYTES) fail(400, 'Paste the exported snapshot file');
  let data; try { data = JSON.parse(text); } catch { fail(400, 'That is not a snapshot file'); }
  if (data?.format !== 'rankhub-workflows' || data.version !== 1 || !Array.isArray(data.workflows) || !data.workflows.length || data.workflows.length > 100) fail(400, 'That is not a RankHub workflow snapshot');
  const flows = data.workflows.map((f) => {
    if (!f || typeof f !== 'object') fail(400, 'A workflow in the file is not valid');
    const def = validateDefinition(stripNotes(f.definition));
    assertCustomUrlSaves(scope, def, []);
    return { name: String(f.name || 'Workflow').slice(0, 120), folder: String(f.folder || '').slice(0, 80), allow_reentry: f.allow_reentry ? 1 : 0, definition: portable(def).definition };
  });
  const payload = JSON.stringify({ format: 'rankhub-workflows', version: 1, workflows: flows });
  return tx(async (db) => {
    const r = await db.run('INSERT INTO crm_workflow_snapshots (workspace_id, project_id, name, note, payload, workflow_count, created_by) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, 'Imported from a file', payload, flows.length, scope.userId ?? null]);
    await activity(db, scope, 'workflow_snapshot.imported', r.insertId, `${name} (${flows.length} workflow(s))`);
    return { id: r.insertId, workflows: flows.length };
  });
}
export async function deleteSnapshot(scope, input) {
  await ownedSnapshot({ get: one }, scope, input.snapshot_id);
  const r = await q('DELETE FROM crm_workflow_snapshots WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.snapshot_id, 'Snapshot'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Snapshot not found');
  return { deleted: true };
}

// ---------- premium steps: usage, rate, bundles (GHL-416, GHL-417) ----------
export async function listBundles(scope, { includeArchived = false } = {}) {
  return q(`SELECT id, name, included_executions, monthly_cents, overage_cents, archived_at FROM crm_workflow_bundles WHERE workspace_id=? AND project_id=?${includeArchived ? '' : ' AND archived_at IS NULL'} ORDER BY id LIMIT 50`, [scope.workspaceId, scope.projectId]);
}
const cents = (v, label, max = 100000000) => {
  if (v === undefined || v === null || String(v).trim() === '') return 0;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > max) fail(400, `${label} is a whole number of cents from 0 to ${max}`);
  return n;
};
export async function createBundle(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Bundle name' });
  const included = Number(input.included_executions);
  if (!Number.isInteger(included) || included < 1 || included > 100000000) fail(400, 'Included executions is a whole number from 1');
  const monthly = cents(input.monthly_cents, 'Monthly price'); const over = cents(input.overage_cents, 'Overage rate', 1000000);
  return tx(async (db) => {
    if (await db.get('SELECT id FROM crm_workflow_bundles WHERE project_id=? AND workspace_id=? AND name=?', [scope.projectId, scope.workspaceId, name])) fail(409, 'A bundle with that name already exists');
    const r = await db.run('INSERT INTO crm_workflow_bundles (workspace_id, project_id, name, included_executions, monthly_cents, overage_cents) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, included, monthly, over]);
    await activity(db, scope, 'workflow_bundle.created', r.insertId, name);
    return { id: r.insertId };
  });
}
export async function archiveBundle(scope, input) {
  const id = idOf(input.bundle_id, 'Bundle');
  const r = await q('UPDATE crm_workflow_bundles SET archived_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [id, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Bundle not found');
  await q('UPDATE crm_workflow_rebill SET bundle_id=NULL WHERE bundle_id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  return { archived: true };
}
export async function saveRebill(scope, input) {
  const per = input.per_execution_cents === undefined || String(input.per_execution_cents).trim() === '' ? null : cents(input.per_execution_cents, 'Rate per execution', 100000);
  const markup = input.markup_pct === undefined || String(input.markup_pct).trim() === '' ? 0 : Number(input.markup_pct);
  if (!Number.isInteger(markup) || markup < 0 || markup > 1000) fail(400, 'Mark-up is a whole percent from 0 to 1000');
  let bundleId = null;
  if (input.bundle_id !== undefined && String(input.bundle_id).trim() !== '') {
    const b = await one('SELECT id FROM crm_workflow_bundles WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.bundle_id, 'Bundle'), scope.workspaceId, scope.projectId]);
    if (!b) fail(404, 'Bundle not found');
    bundleId = b.id;
  }
  await q(`INSERT INTO crm_workflow_rebill (workspace_id, project_id, per_execution_cents, markup_pct, bundle_id) VALUES (?,?,?,?,?)
    ON DUPLICATE KEY UPDATE per_execution_cents=VALUES(per_execution_cents), markup_pct=VALUES(markup_pct), bundle_id=VALUES(bundle_id), updated_at=CURRENT_TIMESTAMP(3)`, [scope.workspaceId, scope.projectId, per, markup, bundleId]);
  return { per_execution_cents: per, markup_pct: markup, bundle_id: bundleId };
}
export async function usageReport(scope, input = {}) {
  const period = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(input.period || '')) ? String(input.period) : monthKey();
  const usage = await q('SELECT action_key, n FROM crm_workflow_usage WHERE workspace_id=? AND project_id=? AND period=? ORDER BY n DESC', [scope.workspaceId, scope.projectId, period]);
  const rebill = await one('SELECT per_execution_cents, markup_pct, bundle_id FROM crm_workflow_rebill WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  const bundle = rebill?.bundle_id ? await one('SELECT name, included_executions, monthly_cents, overage_cents FROM crm_workflow_bundles WHERE id=? AND workspace_id=? AND project_id=?', [rebill.bundle_id, scope.workspaceId, scope.projectId]) : null;
  return { period, rebill: rebill || { per_execution_cents: null, markup_pct: 0, bundle_id: null }, ...summarizeUsage(usage, rebill, bundle) };
}

// ---------- marketplace app actions (GHL-420) ----------
const KEY = /^[a-z][a-z0-9_]{1,39}$/;
export async function listMarketplaceActions(scope) {
  return q(`SELECT a.id, a.app_key, a.action_key, a.label, a.endpoint_id, a.fields, a.active, e.name AS endpoint_name FROM crm_marketplace_actions a LEFT JOIN crm_webhook_endpoints e ON e.id=a.endpoint_id AND e.workspace_id=a.workspace_id
    WHERE a.workspace_id=? AND a.project_id=? ORDER BY a.app_key, a.action_key LIMIT 200`, [scope.workspaceId, scope.projectId]);
}
export async function registerMarketplaceAction(scope, input) {
  const app = String(input.app_key || '').trim().toLowerCase(); const act = String(input.action_key || '').trim().toLowerCase();
  if (!KEY.test(app) || !KEY.test(act)) fail(400, 'App key and action key are 2 to 40 lowercase letters, digits or _, starting with a letter');
  const label = str(input.label, { max: 80, min: 1, label: 'Label' });
  let fields = input.fields ?? [];
  if (typeof fields === 'string') { try { fields = JSON.parse(fields || '[]'); } catch { fail(400, 'Fields must be a list'); } }
  if (!Array.isArray(fields) || fields.length > 10) fail(400, 'List up to 10 input fields');
  fields = fields.map((f) => ({ key: String(f?.key || '').toLowerCase(), label: String(f?.label || f?.key || '').slice(0, 60) })).filter((f) => KEY.test(f.key));
  return tx(async (db) => {
    const ep = await db.get('SELECT id FROM crm_webhook_endpoints WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.endpoint_id, 'Endpoint'), scope.workspaceId, scope.projectId]);
    if (!ep) fail(404, 'Webhook endpoint not found. Add one in Automation > Connections first.');
    if (await db.get('SELECT id FROM crm_marketplace_actions WHERE project_id=? AND workspace_id=? AND app_key=? AND action_key=?', [scope.projectId, scope.workspaceId, app, act])) fail(409, 'That app already has an action with that key');
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_marketplace_actions WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
    if (n >= 100) fail(400, 'Use up to 100 app actions per project');
    const r = await db.run('INSERT INTO crm_marketplace_actions (workspace_id, project_id, app_key, action_key, label, endpoint_id, fields, created_by) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, app, act, label, ep.id, JSON.stringify(fields), scope.userId ?? null]);
    await activity(db, scope, 'marketplace_action.registered', r.insertId, `${app}.${act}`);
    return { id: r.insertId };
  });
}
export async function setMarketplaceAction(scope, input) {
  const r = await q('UPDATE crm_marketplace_actions SET active=? WHERE id=? AND workspace_id=? AND project_id=?', [bool(input.active) ? 1 : 0, idOf(input.action_id, 'App action'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'App action not found');
  return { ok: true };
}
export async function deleteMarketplaceAction(scope, input) {
  const r = await q('DELETE FROM crm_marketplace_actions WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.action_id, 'App action'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'App action not found');
  return { deleted: true };
}

