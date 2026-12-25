// src/crm/workflow-assets.js - GHL parity W4.6, row D-A3-024: which workflows use a tag, a form, an email template or a
// calendar. Read only; nothing is changed or sent. It reads each live workflow's draft (the one the builder shows): the trigger's
// filters and each step's settings. Published versions are not read, so a change not yet published is shown and an old
// published one is not. Lists only the workflows the person may open (the same folder rights as the list). Behind
// config.crm.workflowAssetUsage (CRM_WORKFLOW_ASSET_USAGE, default off).
import { q, one } from '../db.js';
import { config } from '../config.js';
import { hiddenFolders, foldKey } from './workflow-folders.js';
import { CrmError } from './store.js';

export const ASSET_KINDS = ['tag', 'form', 'template', 'calendar'];
export const assetUsageOn = () => config.crm?.workflowAssetUsage === true;
const TRIGGER_KEY = { tag: 'tag', form: 'form_id', calendar: 'calendar_id' }; // trigger filters that name an asset
const STEP_KEY = { tag: 'tag', form: 'form_id', template: 'template_id', calendar: 'calendar_id' }; // step settings that name one
const MAX_WORKFLOWS = 500;

// Tags are text (compared without case); forms, templates and calendars are found by their number.
export const normAsset = (kind, v) => (kind === 'tag' ? String(v ?? '').trim().toLowerCase() : String(v ?? '').trim());
const same = (kind, a, b) => { const x = normAsset(kind, a); return x !== '' && x === normAsset(kind, b); };

// Pure: where one definition uses the asset. where is 'trigger' (step 0) or 'step' (step is its 1-based number).
export function usesIn(def, kind, value) {
  const out = [];
  const t = def && typeof def === 'object' ? def.trigger || {} : {};
  if (TRIGGER_KEY[kind] && t.filters && t.filters[TRIGGER_KEY[kind]] != null && same(kind, t.filters[TRIGGER_KEY[kind]], value)) out.push({ where: 'trigger', step: 0, type: String(t.type || '') });
  (Array.isArray(def?.steps) ? def.steps : []).forEach((s, i) => {
    const key = STEP_KEY[kind];
    if (s && key && s.config && typeof s.config === 'object' && s.config[key] != null && same(kind, s.config[key], value)) out.push({ where: 'step', step: i + 1, type: String(s.type || '') });
  });
  return out;
}

async function labelFor(scope, kind, value) {
  if (kind === 'form') return (await one('SELECT title AS name FROM crm_forms WHERE id=? AND workspace_id=? AND project_id=?', [value, scope.workspaceId, scope.projectId]))?.name ?? null;
  if (kind === 'calendar') return (await one('SELECT name FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=?', [value, scope.workspaceId, scope.projectId]))?.name ?? null;
  return null;
}

export async function assetUsage(scope, input = {}) {
  const kind = String(input.kind ?? '');
  if (!ASSET_KINDS.includes(kind)) throw new CrmError(400, 'Choose a tag, form, email template or calendar');
  const value = normAsset(kind, input.value);
  if (!value) throw new CrmError(400, kind === 'tag' ? 'Type the tag name' : 'Type the number');
  if (kind !== 'tag' && !/^\d{1,18}$/.test(value)) throw new CrmError(400, 'A form, email template or calendar is found by its number');
  const hidden = new Set(await hiddenFolders(scope));
  const rows = await q(`SELECT id, name, folder, status, draft_definition FROM crm_workflows
    WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL ORDER BY folder, name LIMIT ${MAX_WORKFLOWS}`, [scope.workspaceId, scope.projectId]);
  const workflows = [];
  for (const w of rows) {
    if (hidden.has(foldKey(w.folder))) continue;
    let def = null;
    try { def = JSON.parse(w.draft_definition || 'null'); } catch { def = null; }
    const uses = usesIn(def, kind, value);
    if (uses.length) workflows.push({ workflow_id: Number(w.id), name: w.name, folder: w.folder || '', status: w.status, uses });
  }
  return { kind, value, label: await labelFor(scope, kind, value), count: workflows.length, workflows, truncated: rows.length >= MAX_WORKFLOWS };
}
