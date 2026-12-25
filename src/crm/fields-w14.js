// src/crm/fields-w14.js — W1.4 custom fields: several show-when conditions joined by AND or OR (D-A1-016), folders with their own rule,
// and ticking many fields at once to archive, restore or move them into a folder (F-064). Every query carries workspace and project;
// a field or folder id from another project is simply not found. Changing the shape of the CRM is for an owner or admin: the check is
// made here, on the rows loaded, as well as on the route.
import { q } from '../db.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { hasFullAccess } from './pipeline-access.js';

const bool = (v) => v === true || v === 'true' || v === '1' || v === 1 || v === 'on';
const OBJECTS = ['contact', 'opportunity', 'company'];
export const MAX_RULES = 6;
export const MAX_FOLDERS = 30;
const parseJson = (v) => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };
async function manager(scope) { if (!await hasFullAccess(scope)) fail(403, 'Only an owner or admin can change fields and folders.'); }
const objectOf = (v) => (OBJECTS.includes(v) || /^o\d{1,12}$/.test(String(v)) ? String(v) : fail(400, 'Choose contact, opportunity, company or a record type'));

// The fields of one record type with their folder's name and rule attached, in the order they are shown.
export const FIELD_SQL = `SELECT f.*, fo.name AS folder_name, fo.show_rules AS folder_rules, fo.show_mode AS folder_mode
  FROM crm_custom_fields f LEFT JOIN crm_field_folders fo ON fo.id=f.folder_id AND fo.workspace_id=f.workspace_id AND fo.project_id=f.project_id`;

export async function listFolders(scope, objectType) {
  const rows = await q('SELECT * FROM crm_field_folders WHERE workspace_id=? AND project_id=? AND object_type=? ORDER BY name', [scope.workspaceId, scope.projectId, objectOf(objectType)]);
  const counts = await folderCounts(scope, objectType);
  return rows.map(r => ({ id: Number(r.id), object_type: r.object_type, name: r.name, show_rules: parseJson(r.show_rules) || [], show_mode: r.show_mode === 'or' ? 'or' : 'and', fields: counts.get(Number(r.id)) || 0 }));
}
async function folderCounts(scope, objectType) {
  const rows = await q('SELECT folder_id, COUNT(*) AS n FROM crm_custom_fields WHERE workspace_id=? AND project_id=? AND object_type=? AND archived_at IS NULL AND folder_id IS NOT NULL GROUP BY folder_id', [scope.workspaceId, scope.projectId, objectOf(objectType)]);
  return new Map(rows.map(r => [Number(r.folder_id), Number(r.n)]));
}

// Conditions: [{field, value}] on fields of the same record type. Returns the cleaned list; fails on an unknown field, a dropdown value
// that is not one of its choices, or a loop through the fields' own rules.
async function cleanRules(db, scope, object, input, selfKey, { folder = false } = {}) {
  let list = parseJson(input.rules ?? input.show_rules);
  if (list == null || list === '') list = pairsOf(input);
  if (!Array.isArray(list)) fail(400, 'Rules must be a list of conditions');
  if (list.length > MAX_RULES) fail(400, `Use up to ${MAX_RULES} conditions`);
  const fields = await db.all('SELECT field_key, field_type, options, show_if_field, show_rules FROM crm_custom_fields WHERE workspace_id=? AND project_id=? AND object_type=? AND archived_at IS NULL', [scope.workspaceId, scope.projectId, object]);
  const byKey = new Map(fields.map(f => [f.field_key, f]));
  const out = []; const seen = new Set();
  for (const r of list) {
    const key = String(r?.field ?? '').trim();
    if (!key) continue;
    if (!folder && key === selfKey) fail(400, 'A field cannot depend on itself');
    const ctl = byKey.get(key);
    if (!ctl) fail(400, 'The field to depend on was not found');
    if (seen.has(key)) fail(400, 'Each field can be used once in a rule');
    seen.add(key);
    let value = String(r.value ?? '').trim();
    if (ctl.field_type === 'checkbox') value = bool(value) ? '1' : '0';
    else if (!value) fail(400, 'Say which value of that field shows this one');
    else if (value.length > 500) fail(400, 'The value is too long');
    else if (ctl.field_type === 'select' && !(parseJson(ctl.options) || []).includes(value)) fail(400, "Choose one of that dropdown's choices");
    out.push({ field: key, value });
  }
  if (selfKey) { // no loop: following the controllers from a condition must never come back to this field
    const deps = (f) => { const l = parseJson(f.show_rules); return Array.isArray(l) && l.length ? l.map(x => x.field) : f.show_if_field ? [f.show_if_field] : []; };
    const stack = out.map(r => r.field); const walked = new Set();
    while (stack.length) {
      const k = stack.pop();
      if (k === selfKey) fail(400, 'Those two fields would depend on each other');
      if (walked.has(k) || walked.size > 500) continue;
      walked.add(k);
      const f = byKey.get(k); if (f) stack.push(...deps(f));
    }
  }
  return out;
}
// The page posts each condition as rule_field_N and rule_value_N; a row with no field is empty.
const pairsOf = (input) => Array.from({ length: MAX_RULES }, (_, i) => ({ field: input[`rule_field_${i}`], value: input[`rule_value_${i}`] })).filter(r => r.field);
const hasRulesInput = (input) => input.rules !== undefined || input.show_rules !== undefined || Object.keys(input).some(k => k.startsWith('rule_field_'));
const modeOf = (v) => (String(v).toLowerCase() === 'or' ? 'or' : 'and');

// input: field_id, rules (list or JSON text of {field, value}), mode (and | or). An empty list removes the rule.
export async function saveFieldRules(scope, input) {
  await manager(scope);
  return tx(async db => {
    const f = await db.get('SELECT * FROM crm_custom_fields WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.field_id, 'Field'), scope.workspaceId, scope.projectId]);
    if (!f) fail(404, 'Field not found');
    const rules = await cleanRules(db, scope, f.object_type, input, f.field_key);
    const mode = modeOf(input.mode ?? input.show_mode);
    await db.run('UPDATE crm_custom_fields SET show_rules=?, show_mode=?, show_if_field=?, show_if_value=? WHERE id=? AND workspace_id=?',
      [rules.length ? JSON.stringify(rules) : null, mode, rules[0]?.field ?? null, rules[0]?.value ?? null, f.id, scope.workspaceId]);
    await activity(db, scope, 'field.rules', f.id, `${f.label}: ${rules.length} condition(s), ${mode}`);
    return { id: Number(f.id), rules, mode };
  });
}

// input: folder_id (to change one), object_type, name, rules, mode.
export async function saveFolder(scope, input) {
  await manager(scope);
  const name = str(input.name, { max: 80, min: 1, label: 'Folder name' });
  return tx(async db => {
    if (input.folder_id) {
      const cur = await db.get('SELECT * FROM crm_field_folders WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.folder_id, 'Folder'), scope.workspaceId, scope.projectId]);
      if (!cur) fail(404, 'Folder not found');
      if (await db.get('SELECT id FROM crm_field_folders WHERE project_id=? AND object_type=? AND name=? AND id<>?', [scope.projectId, cur.object_type, name, cur.id])) fail(409, 'A folder with that name exists');
      const rules = !hasRulesInput(input) ? (parseJson(cur.show_rules) || []) : await cleanRules(db, scope, cur.object_type, input, null, { folder: true });
      const mode = input.mode === undefined && input.show_mode === undefined ? cur.show_mode : modeOf(input.mode ?? input.show_mode);
      await db.run('UPDATE crm_field_folders SET name=?, show_rules=?, show_mode=? WHERE id=? AND workspace_id=?', [name, rules.length ? JSON.stringify(rules) : null, mode, cur.id, scope.workspaceId]);
      await activity(db, scope, 'field_folder.updated', cur.id, name);
      return { id: Number(cur.id) };
    }
    const object = objectOf(input.object_type);
    if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_field_folders WHERE workspace_id=? AND project_id=? AND object_type=?', [scope.workspaceId, scope.projectId, object])).n) >= MAX_FOLDERS) fail(409, `Use up to ${MAX_FOLDERS} folders per record type`);
    if (await db.get('SELECT id FROM crm_field_folders WHERE project_id=? AND object_type=? AND name=?', [scope.projectId, object, name])) fail(409, 'A folder with that name exists');
    const rules = await cleanRules(db, scope, object, input, null, { folder: true });
    const r = await db.run('INSERT INTO crm_field_folders (workspace_id, project_id, object_type, name, show_rules, show_mode) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, object, name, rules.length ? JSON.stringify(rules) : null, modeOf(input.mode ?? input.show_mode)]);
    await activity(db, scope, 'field_folder.created', r.insertId, name);
    return { id: Number(r.insertId) };
  });
}
// A folder's fields go back to no folder.
export async function deleteFolder(scope, input) {
  await manager(scope);
  return tx(async db => {
    const cur = await db.get('SELECT * FROM crm_field_folders WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.folder_id, 'Folder'), scope.workspaceId, scope.projectId]);
    if (!cur) fail(404, 'Folder not found');
    await db.run('UPDATE crm_custom_fields SET folder_id=NULL WHERE folder_id=? AND workspace_id=? AND project_id=?', [cur.id, scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM crm_field_folders WHERE id=? AND workspace_id=?', [cur.id, scope.workspaceId]);
    await activity(db, scope, 'field_folder.deleted', cur.id, cur.name);
    return { deleted: true };
  });
}

// F-064: tick several fields, then archive, restore or move them (folder_id empty = out of any folder). Every ticked id must be a field of this
// project, or nothing changes.
export const BULK_FIELD_OPS = ['archive', 'restore', 'move'];
export async function bulkFields(scope, input) {
  await manager(scope);
  const op = BULK_FIELD_OPS.includes(input.op) ? input.op : fail(400, 'Choose archive, restore or move');
  const raw = Array.isArray(input.ids) ? input.ids : input.ids == null || input.ids === '' ? [] : String(input.ids).split(',');
  const ids = [...new Set(raw.map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].slice(0, 200);
  if (!ids.length) fail(400, 'Tick at least one field');
  return tx(async db => {
    const ph = ids.map(() => '?').join(',');
    const rows = await db.all(`SELECT id, object_type, label FROM crm_custom_fields WHERE id IN (${ph}) AND workspace_id=? AND project_id=? FOR UPDATE`, [...ids, scope.workspaceId, scope.projectId]);
    if (rows.length !== ids.length) fail(404, 'One of the ticked fields was not found; nothing was changed');
    if (op === 'move') {
      const folderId = input.folder_id === undefined || input.folder_id === '' || input.folder_id === 'none' ? null : idOf(input.folder_id, 'Folder');
      if (folderId != null) {
        const fo = await db.get('SELECT id, object_type FROM crm_field_folders WHERE id=? AND workspace_id=? AND project_id=?', [folderId, scope.workspaceId, scope.projectId]);
        if (!fo) fail(404, 'Folder not found');
        if (rows.some(r => r.object_type !== fo.object_type)) fail(400, 'A folder only holds fields of its own record type');
      }
      await db.run(`UPDATE crm_custom_fields SET folder_id=? WHERE id IN (${ph}) AND workspace_id=? AND project_id=?`, [folderId, ...ids, scope.workspaceId, scope.projectId]);
    } else {
      await db.run(`UPDATE crm_custom_fields SET archived_at=${op === 'archive' ? 'COALESCE(archived_at, CURRENT_TIMESTAMP)' : 'NULL'} WHERE id IN (${ph}) AND workspace_id=? AND project_id=?`, [...ids, scope.workspaceId, scope.projectId]);
    }
    await activity(db, scope, 'fields.bulk', rows[0].id, `${op}: ${rows.length} field(s)`);
    return { op, changed: rows.length, ids: rows.map(r => Number(r.id)) };
  });
}
