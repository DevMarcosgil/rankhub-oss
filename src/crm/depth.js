// CRM depth (GHL lane batch B1): companies, custom fields + values, custom values, tag manager, smart lists,
// bulk actions, duplicate finder + merge, lost reasons. Same contract as store.js: every function takes a scope
// { workspaceId, projectId, userId } from the signed-in session; no tenant id is read from request input.
import { q, one } from '../db.js';
import { tx, txRetry, fail, CrmError, str, idOf, activity, createTask, readContact, confirmDelete, deletedActivity, deleterName, quoted, dealVisibilitySql } from './store.js';
import * as cfg from './contact-config.js'; // W1.1: saved columns, searchable fields, sorting
import * as adv from './contact-filters.js'; // W1.1: advanced filters (dates, DND, numbers, groups)
import { emitEvent } from './events.js';
import { logRun, logFailure } from './bulk-runs.js'; // W1.2: the bulk run history
import { alertBidWon } from './staff-alerts.js'; // 262
import { renderLinks } from './sites.js';
import { afterDealMove, stageStatusIn } from '../journey-sync.js'; // journey (140): bulk moves sync like a single move
import { formulaSafe } from '../util/csv.js';
import { requireLevel } from './pipeline-access.js'; // W1.3 GHL-103
import { contactOwnSql, dealOwnSql, requireDealOwn } from '../field/job-access.js'; // W1.7 D-A1-129
import { TAG_COLORS, colorKey, visibleKeys, hasRule } from './field-rules.js'; // 266: tag colors + conditional fields
import { FIELD_SQL } from './fields-w14.js'; // W1.4: fields come with their folder and its rule
import { loadMergeContext } from './merge-w15.js'; // W1.5 D-A1-124: the full merge-field list and fallbacks
import { newVault, fillTokens } from './merge-tokens.js';
import { NEW_TYPES, buildConfig, checkUrlRules, coerceNew, checkStored, setUnique, configOf } from './field-types-w15.js'; // W1.5 D-A1-071, D-A1-010
import { assertManager } from './access-w15.js';
import { typeIdOfObjectType } from './object-rules.js'; // wave 2 lane 18: custom objects keep their fields here as object_type 'o<type id>'
import { recordStageMove } from './stage-moves.js'; // GHL parity lane D GHL-375: stage-move log (CRM_STAGE_MOVE_LOG only)
export { TAG_COLORS };

const bool = v => v === true || v === 'true' || v === '1' || v === 1 || v === 'on';
const arr = v => (Array.isArray(v) ? v : v == null || v === '' ? [] : String(v).split(','));
const reader = { all: q, get: one, run: q };

async function ownedRow(db, table, scope, id, label) {
  const allowed = ['crm_companies', 'crm_custom_fields', 'crm_custom_values', 'crm_smart_lists', 'crm_lost_reasons', 'crm_contacts', 'crm_opportunities', 'crm_object_records', 'crm_object_types'];
  if (!allowed.includes(table)) throw new Error('Invalid lookup');
  const row = await db.get(`SELECT * FROM ${table} WHERE id=? AND workspace_id=? AND project_id=?${table === 'crm_contacts' ? ' AND deleted_at IS NULL' : ''}`, [idOf(id, label), scope.workspaceId, scope.projectId]); // r12-crm
  if (!row) fail(404, `${label} not found`);
  return row;
}

// ---------- companies ----------
export async function listCompanies(scope, { search = '', archived = false } = {}) {
  const like = `%${String(search).slice(0, 160)}%`;
  return q(`SELECT co.*, (SELECT COUNT(*) FROM crm_contacts c WHERE c.workspace_id=co.workspace_id AND c.company_id=co.id AND c.archived_at IS NULL) AS contacts
    FROM crm_companies co WHERE co.workspace_id=? AND co.project_id=? AND co.archived_at IS ${bool(archived) ? 'NOT ' : ''}NULL
    AND (co.name LIKE ? OR co.domain LIKE ?) ORDER BY co.name LIMIT 200`, [scope.workspaceId, scope.projectId, like, like]);
}
function companyInput(input) {
  return {
    name: str(input.name, { max: 160, min: 1, label: 'Company name' }),
    domain: str(input.domain, { max: 190, label: 'Website' }).replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase(),
    phone: str(input.phone, { max: 40, label: 'Phone' }),
    address: str(input.address, { max: 300, label: 'Address' }),
  };
}
// CO02: one company per website in a project. Two spellings are the same website when they match after lowercasing and
// dropping the scheme, a leading www., the path/query and trailing dots. An empty website never conflicts. No unique
// index: duplicates may already exist and stay untouched; only a new or changed website is checked.
export function domainKey(v) {
  return String(v ?? '').trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '').replace(/^www\./, '').replace(/\.+$/, '');
}
async function assertWebsiteFree(db, scope, domain, exceptId = null) {
  const key = domainKey(domain);
  if (!key) return;
  const rows = await db.all(`SELECT id, name, domain FROM crm_companies WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND domain LIKE ?${exceptId ? ' AND id<>?' : ''}`,
    [scope.workspaceId, scope.projectId, `%${key.replace(/[\\%_]/g, '\\$&')}%`, ...(exceptId ? [exceptId] : [])]);
  const hit = rows.find(r => domainKey(r.domain) === key);
  if (!hit) return;
  const e = new CrmError(409, `A company with that website already exists: ${hit.name}.`);
  e.duplicate = { id: Number(hit.id), name: hit.name };
  throw e;
}
export async function createCompany(scope, input) {
  const c = companyInput(input);
  return tx(async db => {
    if (await db.get('SELECT id FROM crm_companies WHERE project_id=? AND name=?', [scope.projectId, c.name])) fail(409, 'A company with that name already exists');
    await assertWebsiteFree(db, scope, c.domain);
    const r = await db.run('INSERT INTO crm_companies (workspace_id, project_id, name, domain, phone, address) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, c.name, c.domain, c.phone, c.address]);
    await activity(db, scope, 'company.created', r.insertId, c.name);
    await emitEvent(db, scope, 'company_created', { companyId: r.insertId }, { company_id: r.insertId, name: c.name }); // wave 2 lane 9: company-based workflows
    return { id: r.insertId };
  });
}
export async function updateCompany(scope, input) {
  const c = companyInput(input);
  return tx(async db => {
    const row = await ownedRow(db, 'crm_companies', scope, input.company_id, 'Company');
    if (Number(input.revision) !== row.revision) fail(409, 'This company changed. Refresh before saving.');
    if (await db.get('SELECT id FROM crm_companies WHERE project_id=? AND name=? AND id<>?', [scope.projectId, c.name, row.id])) fail(409, 'Another company uses that name');
    if (!bool(input.archived) && domainKey(c.domain) !== domainKey(row.domain)) await assertWebsiteFree(db, scope, c.domain, row.id); // CO02: only a changed website is checked, so an old duplicate can still be edited
    await db.run('UPDATE crm_companies SET name=?, domain=?, phone=?, address=?, archived_at=?, revision=revision+1 WHERE id=?', [c.name, c.domain, c.phone, c.address, bool(input.archived) ? new Date() : null, row.id]);
    await activity(db, scope, 'company.updated', row.id, c.name);
    for (const [field, was, now] of [['name', row.name, c.name], ['domain', row.domain, c.domain], ['phone', row.phone, c.phone], ['address', row.address, c.address]]) if (was !== now) await emitEvent(db, scope, 'company_changed', { companyId: row.id }, { company_id: row.id, field, from: String(was ?? '').slice(0, 200), to: String(now ?? '').slice(0, 200) });
    return { id: row.id };
  });
}
export async function setContactCompany(scope, input) {
  return tx(async db => {
    const contact = await ownedRow(db, 'crm_contacts', scope, input.contact_id, 'Contact');
    let company = null;
    if (input.company_id) company = await ownedRow(db, 'crm_companies', scope, input.company_id, 'Company');
    await db.run('UPDATE crm_contacts SET company_id=?, company=?, revision=revision+1 WHERE id=?', [company?.id ?? null, company?.name ?? contact.company, contact.id]);
    await activity(db, scope, 'contact.company', contact.id, company ? company.name : 'Company removed');
    return { id: contact.id, company_id: company?.id ?? null };
  });
}
export async function exportCompanies(scope, { ids = [] } = {}) {
  const pick = new Set(ids.map(Number));
  const rows = (await listCompanies(scope)).filter(r => !pick.size || pick.has(Number(r.id)));
  const cell = v => { const s = formulaSafe(String(v ?? '')); return `"${s.replaceAll('"', '""')}"`; };
  return { filename: 'companies.csv', csv: ['name,domain,phone,address,contacts', ...rows.map(r => [r.name, r.domain, r.phone, r.address, r.contacts].map(cell).join(','))].join('\r\n'), count: rows.length };
}

// ---------- custom fields ----------
export const OBJECTS = ['contact', 'opportunity', 'company'];
export const FIELD_TYPES = ['text', 'textarea', 'number', 'date', 'select', 'checkbox', 'url', 'email', 'currency', ...NEW_TYPES]; // 105: currency (two-place decimal string); W1.5: datetime, richtext, user, file, signature
const RESERVED_KEYS = ['id', 'name', 'email', 'phone', 'company', 'tags', 'source', 'title', 'amount', 'constructor', 'prototype', '__proto__'];
const objectOf = v => (OBJECTS.includes(v) || typeIdOfObjectType(v) ? v : fail(400, 'Choose contact, opportunity, company or a record type'));
// A custom record type ('o<id>') must be a live one of this project before a field is added to it.
async function assertObjectType(db, scope, object) {
  const id = typeIdOfObjectType(object);
  if (id && !await db.get('SELECT id FROM crm_object_types WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [id, scope.workspaceId, scope.projectId])) fail(404, 'Record type not found');
}
const parseOptions = f => (f.options == null ? null : typeof f.options === 'string' ? JSON.parse(f.options) : f.options);

export async function listFields(scope, objectType, { includeArchived = false } = {}) {
  const rows = await q(`${FIELD_SQL} WHERE f.workspace_id=? AND f.project_id=? AND f.object_type=? ${includeArchived ? '' : 'AND f.archived_at IS NULL'} ORDER BY f.position, f.id`, [scope.workspaceId, scope.projectId, objectOf(objectType)]);
  const out = rows.map(f => ({ ...f, options: parseOptions(f), config: configOf(f) }));
  if (out.some(f => f.field_type === 'user')) { // W1.5 D-A1-071: the people a user field can name
    const people = (await q('SELECT id, name, email FROM users WHERE workspace_id=? AND deactivated_at IS NULL ORDER BY name, email LIMIT 200', [scope.workspaceId])).map(u => ({ id: Number(u.id), name: u.name || u.email }));
    for (const f of out) if (f.field_type === 'user') f.choices = people;
  }
  return out;
}
function keyFrom(label) { return String(label).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'f_$1').slice(0, 40); }
function selectChoices(input) {
  const choices = [...new Set(arr(input).map(option => String(option).trim()).filter(Boolean))];
  if (!choices.length || choices.length > 70 || choices.some(choice => choice.length > 120)) {
    fail(400, 'Dropdown fields need 1-70 choices of up to 120 characters');
  }
  return choices;
}
export async function createField(scope, input) {
  await assertManager(scope, 'add fields'); // W1.5: checked here, so the page, the API and the MCP tools all pass through it
  const object = objectOf(input.object_type);
  const label = str(input.label, { max: 120, min: 1, label: 'Field label' });
  const key = input.field_key ? String(input.field_key).trim() : keyFrom(label);
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(key) || RESERVED_KEYS.includes(key)) fail(400, 'Use a key of lowercase letters, digits and underscores that is not a built-in field');
  const type = FIELD_TYPES.includes(input.field_type) ? input.field_type : fail(400, 'Unsupported field type');
  const options = type === 'select' ? selectChoices(input.options) : null;
  const config = buildConfig(type, input, options); // W1.5 D-A1-071: URL domain rules, option images, accepted file types
  return tx(async db => {
    await assertObjectType(db, scope, object);
    if (await db.get('SELECT id FROM crm_custom_fields WHERE project_id=? AND object_type=? AND field_key=?', [scope.projectId, object, key])) fail(409, 'A field with that key already exists');
    const rule = await showIfRule(db, scope, object, input, key); // 266
    const n = (await db.get('SELECT COUNT(*) AS n FROM crm_custom_fields WHERE project_id=? AND object_type=?', [scope.projectId, object])).n;
    if (n >= 100) fail(409, 'Use up to 100 custom fields per record type');
    const unique = bool(input.unique) ? await setUnique(db, scope, { object_type: object, field_type: type, label, id: 0 }, true) : 0; // W1.5 D-A1-010
    const r = await db.run('INSERT INTO crm_custom_fields (workspace_id, project_id, object_type, field_key, label, field_type, options, position, required, show_if_field, show_if_value, is_unique, config) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, object, key, label, type, options ? JSON.stringify(options) : null, Number(n), bool(input.required) ? 1 : 0, rule.field, rule.value, unique, config ? JSON.stringify(config) : null]); // 105: required; 266: show-if rule
    await activity(db, scope, 'field.created', r.insertId, `${object}: ${label}`);
    return { id: r.insertId, field_key: key };
  });
}
export async function updateField(scope, input) {
  await assertManager(scope, 'change fields');
  const label = str(input.label, { max: 120, min: 1, label: 'Field label' });
  return tx(async db => {
    const f = await ownedRow(db, 'crm_custom_fields', scope, input.field_id, 'Field');
    let options = parseOptions(f);
    if (f.field_type === 'select' && input.options !== undefined) {
      options = selectChoices(input.options);
    }
    const required = input.required === undefined ? f.required : (bool(input.required) ? 1 : 0); // 105
    const config = buildConfig(f.field_type, input, options, configOf(f)); // W1.5 D-A1-071
    const unique = input.unique === undefined ? Number(f.is_unique) : (bool(input.unique) ? await setUnique(db, scope, f, true) : 0); // W1.5 D-A1-010
    const rule = input.show_if_field === undefined ? { field: f.show_if_field ?? null, value: f.show_if_value ?? null } : await showIfRule(db, scope, f.object_type, input, f.field_key); // 266
    await db.run('UPDATE crm_custom_fields SET label=?, options=?, archived_at=?, required=?, show_if_field=?, show_if_value=?, show_rules=IF(?, NULL, show_rules), is_unique=?, config=? WHERE id=? AND workspace_id=?', [label, options ? JSON.stringify(options) : null, bool(input.archived) ? new Date() : null, required, rule.field, rule.value, input.show_if_field === undefined ? 0 : 1, unique, config ? JSON.stringify(config) : null, f.id, scope.workspaceId]); // W1.4: a single rule typed here replaces a list of conditions
    await activity(db, scope, 'field.updated', f.id, label);
    return { id: f.id };
  });
}
// 266 (GHL-108): "show this field only when <other field> is <value>". Same record type, active controller, no loops.
async function showIfRule(db, scope, object, input, selfKey) {
  const ctlKey = String(input.show_if_field ?? '').trim();
  if (!ctlKey) return { field: null, value: null };
  if (ctlKey === selfKey) fail(400, 'A field cannot depend on itself');
  const fields = await db.all('SELECT field_key, field_type, options, show_if_field FROM crm_custom_fields WHERE workspace_id=? AND project_id=? AND object_type=? AND archived_at IS NULL', [scope.workspaceId, scope.projectId, object]);
  const byKey = new Map(fields.map(f => [f.field_key, f]));
  const ctl = byKey.get(ctlKey);
  if (!ctl) fail(400, 'The field to depend on was not found');
  for (let k = ctl, hops = 0; k; k = byKey.get(k.show_if_field), hops++) { if (k.field_key === selfKey || hops > 100) fail(400, 'Those two fields would depend on each other'); }
  let value = String(input.show_if_value ?? '').trim();
  if (ctl.field_type === 'checkbox') value = bool(value) ? '1' : '0';
  else if (!value) fail(400, 'Say which value of that field shows this one');
  else if (value.length > 500) fail(400, 'The value is too long');
  else if (ctl.field_type === 'select' && !(parseOptions(ctl) || []).includes(value)) fail(400, "Choose one of that dropdown's choices");
  return { field: ctlKey, value };
}
export function coerceValue(field, raw) {
  if (raw == null) return null;
  const v = typeof raw === 'string' ? raw.trim() : raw;
  if (v === '' || v === false && field.field_type !== 'checkbox') return null;
  switch (field.field_type) {
    case 'number': { const n = Number(v); if (!Number.isFinite(n)) fail(400, `${field.label} must be a number`); return String(n); }
    case 'currency': { // 105: "$1,500.00" or "1500" -> "1500.00"; a guess such as "about 1500" is refused
      const raw = String(v).trim().replace(/^\$/, '');
      if (!/^-?(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/.test(raw)) fail(400, `${field.label} must be a dollar amount like 1500 or 1,500.00`);
      return Number(raw.replace(/,/g, '')).toFixed(2);
    }
    case 'date': { const d = /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? new Date(`${v}T00:00:00Z`) : null; if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== String(v)) fail(400, `${field.label} must be a valid date`); return String(v); } // W1.5: a date such as 2027-13-45 is a 400, not a crash
    case 'checkbox': return bool(v) ? '1' : '0';
    case 'select': { const opts = parseOptions(field) || []; if (!opts.includes(String(v))) fail(400, `Choose an available ${field.label}`); return String(v); }
    case 'url': if (!/^https?:\/\/[^\s]+$/i.test(String(v)) || String(v).length > 2000) fail(400, `${field.label} must be a web address`); checkUrlRules(field, String(v)); return String(v); // W1.5: domain rules
    case 'email': if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v))) fail(400, `${field.label} must be an email`); return String(v).toLowerCase();
    default: { const added = coerceNew(field, v); if (added !== undefined) return added; const s = String(v); if (s.length > (field.field_type === 'textarea' ? 10000 : 500)) fail(400, `${field.label} is too long`); return s; }
  }
}
export async function recordExists(db, scope, object, id) {
  const typeId = typeIdOfObjectType(object);
  if (typeId) {
    const rec = await ownedRow(db, 'crm_object_records', scope, id, 'Record');
    if (Number(rec.type_id) !== typeId) fail(404, 'Record not found');
    return rec;
  }
  const table = { contact: 'crm_contacts', opportunity: 'crm_opportunities', company: 'crm_companies' }[object];
  return ownedRow(db, table, scope, id, object === 'opportunity' ? 'Deal' : object[0].toUpperCase() + object.slice(1));
}
// values: { field_key: value }. Unknown keys are refused; empty values delete the stored value.
export async function saveFieldValues(scope, input) {
  const object = objectOf(input.object_type);
  const values = typeof input.values === 'string' ? JSON.parse(input.values || '{}') : (input.values || {});
  if (typeof values !== 'object' || Array.isArray(values)) fail(400, 'Values are invalid');
  return txRetry(async db => { // W1.5: retried when the database asks (a unique field is checked under a lock)
    const record = await recordExists(db, scope, object, input.record_id);
    if (object === 'opportunity') { // W1.3 GHL-103: not on a deal in a pipeline this login has no access to
      const st = await db.get('SELECT s.pipeline_id FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id WHERE o.id=? AND o.workspace_id=?', [record.id, scope.workspaceId]);
      if (st) await requireLevel(db, scope, st.pipeline_id, 'view');
    }
    await saveValuesTx(db, scope, object, record.id, values);
    await activity(db, scope, 'fields.saved', record.id, `${object}: ${Object.keys(values).length} field(s)`);
    return { id: record.id };
  });
}
export async function saveValuesTx(db, scope, object, recordId, values) {
  const fields = await db.all(`${FIELD_SQL} WHERE f.workspace_id=? AND f.project_id=? AND f.object_type=? AND f.archived_at IS NULL`, [scope.workspaceId, scope.projectId, object]);
  const byKey = new Map(fields.map(f => [f.field_key, f]));
  // 266 (GHL-108): decide what is visible from the stored values plus this save, then validate only what is shown.
  const merged = {};
  for (const r of await db.all('SELECT f.field_key, v.value_text FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE v.workspace_id=? AND v.project_id=? AND v.record_id=? AND f.object_type=?', [scope.workspaceId, scope.projectId, recordId, object])) merged[r.field_key] = r.value_text;
  const parsed = new Map(); // key -> { v } | { err }
  for (const [key, raw] of Object.entries(values)) {
    const f = byKey.get(key);
    if (!f) fail(400, `Unknown field ${String(key).slice(0, 40)}`);
    try { const v = coerceValue(f, raw); parsed.set(key, { v }); if (v == null) delete merged[key]; else merged[key] = v; }
    catch (e) { if (!e.crm) throw e; parsed.set(key, { err: e }); }
  }
  const shown = visibleKeys(fields, merged);
  for (const [key, p] of parsed) {
    const f = byKey.get(key);
    if (!shown.has(key)) continue; // hidden: not validated, not required, cleared below
    if (p.err) throw p.err;
    if (p.v == null && Number(f.required)) fail(400, `${f.label} is required`); // 105
    if (p.v != null) await checkStored(db, scope, f, p.v, recordId); // W1.5: a user field names a member; a unique field is not repeated
    if (p.v == null && (f.field_type === 'file' || f.field_type === 'signature')) await db.run('DELETE FROM crm_field_files WHERE field_id=? AND record_id=? AND workspace_id=?', [f.id, recordId, scope.workspaceId]);
    if (p.v == null) await db.run('DELETE FROM crm_custom_field_values WHERE field_id=? AND record_id=?', [f.id, recordId]);
    else await db.run('INSERT INTO crm_custom_field_values (field_id, record_id, workspace_id, project_id, value_text) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE value_text=VALUES(value_text), updated_at=CURRENT_TIMESTAMP(3)', [f.id, recordId, scope.workspaceId, scope.projectId, p.v]);
  }
  // A hidden field keeps no value: drop what is stored for it (its controller changed, or the form sent it anyway).
  for (const f of fields) if (hasRule(f) && !shown.has(f.field_key)) await db.run('DELETE FROM crm_custom_field_values WHERE field_id=? AND record_id=? AND workspace_id=?', [f.id, recordId, scope.workspaceId]);
}
export async function fieldValues(scope, object, recordIds) {
  if (!recordIds.length) return new Map();
  const rows = await q(`SELECT v.record_id, f.field_key, v.value_text FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id AND f.workspace_id=v.workspace_id
    WHERE v.workspace_id=? AND v.project_id=? AND f.object_type=? AND v.record_id IN (${recordIds.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, objectOf(object), ...recordIds]);
  const m = new Map();
  for (const r of rows) { if (!m.has(r.record_id)) m.set(r.record_id, {}); m.get(r.record_id)[r.field_key] = r.value_text; }
  return m;
}

// ---------- custom values (project-wide merge fields) ----------
export async function listCustomValues(scope) {
  return q('SELECT id, value_key, label, value_text FROM crm_custom_values WHERE workspace_id=? AND project_id=? ORDER BY value_key', [scope.workspaceId, scope.projectId]);
}
export async function saveCustomValue(scope, input) {
  const label = str(input.label, { max: 120, min: 1, label: 'Name' });
  const key = input.value_key ? String(input.value_key).trim() : keyFrom(label);
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(key)) fail(400, 'Use a key of lowercase letters, digits and underscores');
  const value = str(input.value_text, { max: 5000, label: 'Value' });
  return tx(async db => {
    const prior = await db.get('SELECT id FROM crm_custom_values WHERE project_id=? AND value_key=?', [scope.projectId, key]);
    if (prior) await db.run('UPDATE crm_custom_values SET label=?, value_text=? WHERE id=?', [label, value, prior.id]);
    else await db.run('INSERT INTO crm_custom_values (workspace_id, project_id, value_key, label, value_text) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, key, label, value]);
    await activity(db, scope, 'custom_value.saved', prior?.id ?? null, key);
    return { value_key: key };
  });
}
export async function deleteCustomValue(scope, input) {
  return tx(async db => {
    const row = await ownedRow(db, 'crm_custom_values', scope, input.value_id, 'Custom value');
    await db.run('DELETE FROM crm_custom_values WHERE id=?', [row.id]);
    await db.run('DELETE FROM crm_custom_value_texts WHERE workspace_id=? AND project_id=? AND value_key=?', [scope.workspaceId, scope.projectId, row.value_key]); // Batch R2 D-A1-101: its language texts go with it
    await activity(db, scope, 'custom_value.deleted', row.id, row.value_key);
    return { deleted: true };
  });
}
// Batch R2 D-A1-101: a custom value's text in an outbound language (crm_custom_value_texts). The base value is never
// touched; an empty text removes the language row. Used by merge-w15 only while CRM_CUSTOM_VALUE_LANGS is on.
export async function listCustomValueTexts(scope) {
  return q('SELECT value_key, lang, value_text FROM crm_custom_value_texts WHERE workspace_id=? AND project_id=? ORDER BY value_key, lang', [scope.workspaceId, scope.projectId]);
}
export async function saveCustomValueText(scope, input) {
  const key = String(input.value_key || '').trim();
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(key)) fail(400, 'Choose one of the custom values');
  const lang = String(input.lang || '').trim();
  const { OUTBOUND_LANGUAGES } = await import('../i18n.js');
  if (!OUTBOUND_LANGUAGES.some((l) => l.code === lang) || lang === 'en') fail(400, 'Choose a language other than English (the base value is the English text)');
  const base = await one('SELECT id FROM crm_custom_values WHERE workspace_id=? AND project_id=? AND value_key=?', [scope.workspaceId, scope.projectId, key]);
  if (!base) fail(404, 'Custom value not found');
  const text = String(input.value_text ?? '').slice(0, 5000);
  return tx(async (db) => {
    if (!text.trim()) { await db.run('DELETE FROM crm_custom_value_texts WHERE workspace_id=? AND project_id=? AND value_key=? AND lang=?', [scope.workspaceId, scope.projectId, key, lang]); return { value_key: key, lang, cleared: true }; }
    await db.run(`INSERT INTO crm_custom_value_texts (workspace_id, project_id, value_key, lang, value_text) VALUES (?,?,?,?,?)
      ON DUPLICATE KEY UPDATE value_text=VALUES(value_text)`, [scope.workspaceId, scope.projectId, key, lang, text]);
    await activity(db, scope, 'custom_value_text.saved', base.id, `${key} (${lang})`);
    return { value_key: key, lang };
  });
}
// Renders {{contact.name}}, {{contact.first_name}}, {{contact.<custom key>}}, {{custom.<key>}}, {{company.<key>}}, {{user.*}}, {{location.*}}, {{right_now.*}},
// {{appointment.*}} and a fallback such as {{contact.first_name | default: "there"}} (src/crm/merge-w15.js has the list). Unknown tokens become ''.
// A value that came from a record is sealed while the text is built, so it is never read as a token by a later pass (W1.5 D-A1-124).
// opts: appointmentId (the appointment {{appointment.*}} reads), userId, cache. renderMergeFieldsSealed keeps the values sealed so the caller can run its own passes.
export async function renderMergeFieldsSealed(scope, template, contactId = null, opts = {}) {
  const vault = opts.vault || newVault(); // a caller that sealed some values already passes its own vault and has stripped the template
  const ctx = await loadMergeContext(scope, contactId, { ...opts, template: String(template ?? '') });
  if (contactId && !ctx.found) fail(404, 'Contact not found');
  const text = await renderLinks(scope, fillTokens(opts.vault ? String(template ?? '') : vault.strip(template), ctx, vault), contactId);
  return { text, vault };
}
export async function renderMergeFields(scope, template, contactId = null, opts = {}) {
  const { text, vault } = await renderMergeFieldsSealed(scope, template, contactId, opts);
  return vault.unseal(text);
}

// ---------- tags ----------
// 266 (GHL-112): a tag can carry a color from a fixed palette. Colored tags nobody uses yet are listed too (0 contacts).
export async function tagColors(scope) {
  const rows = await q('SELECT tag, color FROM crm_tag_colors WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return Object.fromEntries(rows.map(r => [r.tag, r.color]));
}
// W1.1 (GHL-127): a tag can be made on purpose (crm_tags) with a category and a description, before any contact has it.
export const TAG_CATEGORY_MAX = 40; export const TAG_DESCRIPTION_MAX = 255; export const TAG_DEFINED_MAX = 500;
export async function listTags(scope, { category = null } = {}) {
  const used = await q(`SELECT t.tag, COUNT(*) AS contacts FROM crm_contact_tags t JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id
    WHERE t.workspace_id=? AND c.project_id=? GROUP BY t.tag ORDER BY t.tag`, [scope.workspaceId, scope.projectId]);
  const colors = await tagColors(scope);
  const defs = new Map((await q('SELECT tag, category, description FROM crm_tags WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).map(r => [r.tag, r]));
  const rows = used.map(r => ({ ...r, color: colors[r.tag] || null, category: defs.get(r.tag)?.category || '', description: defs.get(r.tag)?.description || '', defined: defs.has(r.tag) }));
  const seen = new Set(rows.map(r => r.tag));
  for (const [tag, color] of Object.entries(colors)) if (!seen.has(tag)) { seen.add(tag); rows.push({ tag, contacts: 0, color, category: defs.get(tag)?.category || '', description: defs.get(tag)?.description || '', defined: defs.has(tag) }); }
  for (const [tag, d] of defs) if (!seen.has(tag)) rows.push({ tag, contacts: 0, color: null, category: d.category, description: d.description, defined: true });
  const out = rows.sort((a, b) => a.tag.localeCompare(b.tag));
  return category === null || category === undefined ? out : out.filter(r => r.category === category);
}
const tagText = (v, max, label) => { const t = String(v ?? '').trim().replace(/\s+/g, ' '); if (t.length > max) fail(400, `${label} is up to ${max} characters`); return t; };
// Makes a tag without using it on a contact. A tag some contact already carries is registered with its notes; one that is already registered is 409.
export async function createTag(scope, input) {
  const tag = tagOf(input.tag);
  const category = tagText(input.category, TAG_CATEGORY_MAX, 'Category');
  const description = tagText(input.description, TAG_DESCRIPTION_MAX, 'Description');
  const raw = String(input.color ?? '').trim();
  const color = raw === '' ? null : (colorKey(raw) || (/^#[0-9a-f]{6}$/i.test(raw) ? raw.toLowerCase() : fail(400, `Choose a color (${TAG_COLORS.join(', ')}) or a hex color like #1a73e8`))); // W1.2: hex colors
  return tx(async db => {
    if (await db.get('SELECT id FROM crm_tags WHERE workspace_id=? AND project_id=? AND tag=?', [scope.workspaceId, scope.projectId, tag])) fail(409, 'That tag already exists');
    if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_tags WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n) >= TAG_DEFINED_MAX) fail(409, `Use up to ${TAG_DEFINED_MAX} tags made ahead of time`);
    const r = await db.run('INSERT INTO crm_tags (workspace_id, project_id, tag, category, description, created_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, tag, category, description, scope.userId ?? null]);
    if (color) await db.run('INSERT INTO crm_tag_colors (workspace_id, project_id, tag, color) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE color=VALUES(color), updated_at=CURRENT_TIMESTAMP(3)', [scope.workspaceId, scope.projectId, tag, color]);
    await activity(db, scope, 'tag.created', r.insertId, tag);
    return { id: r.insertId, tag, category, description, color };
  });
}
// Sets a tag's category and description (either may be sent alone; an empty string clears it). Works for a tag that is only used, too.
export async function updateTagMeta(scope, input) {
  const tag = tagOf(input.tag);
  return tx(async db => {
    const cur = await db.get('SELECT * FROM crm_tags WHERE workspace_id=? AND project_id=? AND tag=?', [scope.workspaceId, scope.projectId, tag]);
    const known = cur || await db.get('SELECT 1 AS x FROM crm_contact_tags t JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id WHERE t.workspace_id=? AND c.project_id=? AND t.tag=? LIMIT 1', [scope.workspaceId, scope.projectId, tag])
      || await db.get('SELECT 1 AS x FROM crm_tag_colors WHERE workspace_id=? AND project_id=? AND tag=?', [scope.workspaceId, scope.projectId, tag]);
    if (!known) fail(404, 'Tag not found');
    const category = input.category === undefined ? (cur?.category || '') : tagText(input.category, TAG_CATEGORY_MAX, 'Category');
    const description = input.description === undefined ? (cur?.description || '') : tagText(input.description, TAG_DESCRIPTION_MAX, 'Description');
    await db.run('INSERT INTO crm_tags (workspace_id, project_id, tag, category, description, created_by) VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE category=VALUES(category), description=VALUES(description)', [scope.workspaceId, scope.projectId, tag, category, description, scope.userId ?? null]);
    await activity(db, scope, 'tag.described', null, `${tag}: ${category || 'no category'}`);
    return { tag, category, description };
  });
}
export async function setTagColor(scope, input) {
  const tag = tagOf(input.tag);
  const raw = String(input.color ?? '').trim();
  const color = raw === '' ? null : (colorKey(raw) || (/^#[0-9a-f]{6}$/i.test(raw) ? raw.toLowerCase() : fail(400, `Choose a color (${TAG_COLORS.join(', ')}) or a hex color like #1a73e8`))); // W1.2: hex colors
  return tx(async db => {
    if (!color) await db.run('DELETE FROM crm_tag_colors WHERE workspace_id=? AND project_id=? AND tag=?', [scope.workspaceId, scope.projectId, tag]);
    else await db.run('INSERT INTO crm_tag_colors (workspace_id, project_id, tag, color) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE color=VALUES(color), updated_at=CURRENT_TIMESTAMP(3)', [scope.workspaceId, scope.projectId, tag, color]);
    await activity(db, scope, 'tag.colored', null, `${tag}: ${color || 'none'}`);
    return { tag, color };
  });
}
const tagOf = v => { const t = String(v || '').trim().toLowerCase(); if (!t || t.length > 50) fail(400, 'Tags are 1-50 characters'); return t; };
export async function renameTag(scope, input) {
  const from = tagOf(input.tag); const to = tagOf(input.new_tag);
  return tx(async db => {
    const ids = (await db.all('SELECT t.contact_id FROM crm_contact_tags t JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id WHERE t.workspace_id=? AND c.project_id=? AND t.tag=?', [scope.workspaceId, scope.projectId, from])).map(r => r.contact_id);
    for (const id of ids) {
      await db.run('DELETE FROM crm_contact_tags WHERE contact_id=? AND tag=?', [id, from]);
      await db.run('INSERT IGNORE INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [scope.workspaceId, id, to]);
    }
    // W1.1: the category and description follow the tag; if the new name is already registered its own notes stay.
    const def = await db.get('SELECT * FROM crm_tags WHERE workspace_id=? AND project_id=? AND tag=?', [scope.workspaceId, scope.projectId, from]);
    if (def) {
      await db.run('DELETE FROM crm_tags WHERE id=? AND workspace_id=?', [def.id, scope.workspaceId]);
      await db.run('INSERT IGNORE INTO crm_tags (workspace_id, project_id, tag, category, description, created_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, to, def.category, def.description, def.created_by]);
    }
    const col = await db.get('SELECT color FROM crm_tag_colors WHERE workspace_id=? AND project_id=? AND tag=?', [scope.workspaceId, scope.projectId, from]); // 266: the color follows the tag
    if (col) {
      await db.run('DELETE FROM crm_tag_colors WHERE workspace_id=? AND project_id=? AND tag=?', [scope.workspaceId, scope.projectId, from]);
      await db.run('INSERT IGNORE INTO crm_tag_colors (workspace_id, project_id, tag, color) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, to, col.color]);
    }
    await activity(db, scope, 'tag.renamed', null, `${from} → ${to} (${ids.length})`);
    return { contacts: ids.length };
  });
}
export async function deleteTag(scope, input) {
  const tag = tagOf(input.tag);
  return tx(async db => {
    const r = await db.run('DELETE t FROM crm_contact_tags t JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id WHERE t.workspace_id=? AND c.project_id=? AND t.tag=?', [scope.workspaceId, scope.projectId, tag]);
    await db.run('DELETE FROM crm_tag_colors WHERE workspace_id=? AND project_id=? AND tag=?', [scope.workspaceId, scope.projectId, tag]); // 266
    await db.run('DELETE FROM crm_tags WHERE workspace_id=? AND project_id=? AND tag=?', [scope.workspaceId, scope.projectId, tag]); // W1.1
    await activity(db, scope, 'tag.deleted', null, `${tag} (${r.affectedRows})`);
    return { contacts: r.affectedRows };
  });
}

// ---------- smart lists (saved filters) ----------
const SOURCES = ['manual', 'form', 'import', 'booking', 'api'];
export function normalizeFilters(input = {}) {
  const f = typeof input === 'string' ? JSON.parse(input || '{}') : input;
  const out = {};
  if (f.search) out.search = String(f.search).trim().slice(0, 160);
  const tagsAll = arr(f.tags_all ?? f.tag).map(t => String(t).trim().toLowerCase()).filter(Boolean);
  if (tagsAll.length) out.tags_all = [...new Set(tagsAll)].slice(0, 10);
  const tagsNone = arr(f.tags_none).map(t => String(t).trim().toLowerCase()).filter(Boolean);
  if (tagsNone.length) out.tags_none = [...new Set(tagsNone)].slice(0, 10);
  if (f.company_id) out.company_id = idOf(f.company_id, 'Company');
  if (f.source && SOURCES.includes(String(f.source))) out.source = String(f.source);
  for (const k of ['created_from', 'created_to']) if (f[k]) { if (!/^\d{4}-\d{2}-\d{2}$/.test(String(f[k]))) fail(400, 'Dates use YYYY-MM-DD'); out[k] = String(f[k]); }
  if (f.has_email === '1' || f.has_email === true) out.has_email = true;
  if (f.has_phone === '1' || f.has_phone === true) out.has_phone = true;
  if (['low', 'mid', 'high', 'unscored'].includes(String(f.health))) out.health = String(f.health); // KW Wave 1 F1: cached health band
  if (f.deal === 'open' || f.deal === 'none') out.deal = f.deal;
  if (f.field_key) {
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(String(f.field_key))) fail(400, 'Unknown field');
    const op = ['eq', 'contains', 'empty', 'not_empty'].includes(f.field_op) ? f.field_op : 'eq';
    out.field = { key: String(f.field_key), op, value: String(f.field_value ?? '').slice(0, 500) };
  }
  if (bool(f.archived)) out.archived = true;
  // W1.1: contact type, owner, advanced groups (relative dates, DND, numbers, AND/OR) and regex search.
  const ctype = String(f.contact_type ?? f.type ?? '').trim();
  if (ctype) out.contact_type = ctype.slice(0, 40);
  const owner = String(f.owner ?? '').trim();
  if (owner) { if (owner !== 'none' && !/^\d{1,12}$/.test(owner)) fail(400, 'Choose an owner'); out.owner = owner; }
  const groups = adv.normalizeAdv(f.adv ?? (Object.keys(f).some(k => k.startsWith('adv_')) ? adv.groupsFromForm(f) : undefined));
  if (groups.length) out.adv = groups;
  if (bool(f.regex)) out.regex = true;
  // W1.2: a fixed set of people (a bulk email to ticked contacts freezes them as a list); up to 1,000 contact ids.
  const idList = arr(f.ids).map(Number).filter(n => Number.isSafeInteger(n) && n > 0);
  if (idList.length) out.ids = [...new Set(idList)].slice(0, 1000);
  return out;
}
// What the filters need beyond the filter values: the project's searchable fields, today in the workspace time zone, and which deals
// this login may see. Read once per list.
export async function filterCtx(scope, { now = new Date() } = {}) {
  const [conf, ws, deals, mine] = await Promise.all([cfg.projectConfig(scope), one('SELECT timezone FROM workspaces WHERE id=?', [scope.workspaceId]), dealVisibilitySql(scope, 'o'), contactOwnSql(scope, 'c')]);
  const tz = ws?.timezone || 'America/New_York';
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return { searchFields: conf.search_fields, regexAllowed: conf.search_regex, today, tz, toUtc: (day) => localStartUtc(day, tz), dealSql: deals.sql, dealArgs: deals.args, mineSql: mine.sql, mineArgs: mine.args };
}
// The instant a local calendar day starts, in a time zone.
export function localStartUtc(day, tz) {
  const guess = Date.parse(`${day}T00:00:00Z`);
  const offset = (t) => {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(t));
    const g = (k) => Number(parts.find(x => x.type === k).value);
    return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - t;
  };
  let t = guess - offset(guess); t = guess - offset(t);
  return new Date(t);
}
const likeEsc = v => String(v).replace(/[\\%_]/g, '\\$&');
const BASE_CTX = { searchFields: cfg.DEFAULT_SEARCH_FIELDS, regexAllowed: false, today: new Date().toISOString().slice(0, 10), tz: 'UTC', toUtc: day => new Date(`${day}T00:00:00Z`), dealSql: '', dealArgs: [], mineSql: '', mineArgs: [] };
// Builds the WHERE clause for contacts. Every user value is a bound parameter.
export function filterSql(scope, f, ctx = BASE_CTX) {
  let where = 'c.workspace_id=? AND c.project_id=? AND c.merged_into_id IS NULL AND c.deleted_at IS NULL'; // r12-crm: deleted contacts never list
  const args = [scope.workspaceId, scope.projectId];
  where += f.archived ? ' AND c.archived_at IS NOT NULL' : ' AND c.archived_at IS NULL';
  if (f.search) {
    // W1.1: the fields the search box reads are the project's choice; a regular expression only when the project allows it.
    const rx = f.regex && ctx.regexAllowed;
    if (rx) { if (f.search.length > cfg.REGEX_MAX) fail(400, `A pattern is up to ${cfg.REGEX_MAX} characters`); try { new RegExp(f.search); } catch { fail(400, 'That pattern is not valid'); } }
    const term = rx ? f.search : `%${likeEsc(f.search)}%`; const test = rx ? 'REGEXP ?' : 'LIKE ?';
    const parts = [];
    for (const key of ctx.searchFields || cfg.DEFAULT_SEARCH_FIELDS) {
      const def = cfg.SEARCH_FIELDS[key];
      if (!def) continue;
      if (def.tag) { parts.push(`EXISTS (SELECT 1 FROM crm_contact_tags t WHERE t.contact_id=c.id AND t.workspace_id=c.workspace_id AND t.tag ${test})`); args.push(term); }
      else for (const col of def.cols) { parts.push(`COALESCE(${col}, '') ${test}`); args.push(term); }
    }
    where += ` AND (${parts.join(' OR ')})`;
  }
  for (const t of f.tags_all || []) { where += ' AND EXISTS (SELECT 1 FROM crm_contact_tags t WHERE t.contact_id=c.id AND t.workspace_id=c.workspace_id AND t.tag=?)'; args.push(t); }
  for (const t of f.tags_none || []) { where += ' AND NOT EXISTS (SELECT 1 FROM crm_contact_tags t WHERE t.contact_id=c.id AND t.workspace_id=c.workspace_id AND t.tag=?)'; args.push(t); }
  if (f.company_id) { where += ' AND c.company_id=?'; args.push(f.company_id); }
  if (f.ids?.length) { where += ` AND c.id IN (${f.ids.map(() => '?').join(',')})`; args.push(...f.ids); } // W1.2
  if (f.source) { where += ' AND c.source=?'; args.push(f.source); }
  if (f.created_from) { where += ' AND c.created_at >= ?'; args.push(`${f.created_from} 00:00:00`); }
  if (f.created_to) { where += ' AND c.created_at < DATE_ADD(?, INTERVAL 1 DAY)'; args.push(`${f.created_to} 00:00:00`); }
  if (f.has_email) where += ' AND c.email IS NOT NULL';
  if (f.has_phone) where += " AND c.phone <> ''";
  // KW Wave 1 F1: bands over the cached score; an unscored contact (NULL) is in no band, only in 'unscored'.
  if (f.health === 'low') where += ' AND c.health_score < 50';
  else if (f.health === 'mid') where += ' AND c.health_score >= 50 AND c.health_score < 80';
  else if (f.health === 'high') where += ' AND c.health_score >= 80';
  else if (f.health === 'unscored') where += ' AND c.health_score IS NULL';
  if (f.deal === 'open') where += ' AND EXISTS (SELECT 1 FROM crm_opportunities o WHERE o.contact_id=c.id AND o.workspace_id=c.workspace_id AND o.archived_at IS NULL AND o.status=\'open\')';
  if (f.deal === 'none') where += ' AND NOT EXISTS (SELECT 1 FROM crm_opportunities o WHERE o.contact_id=c.id AND o.workspace_id=c.workspace_id AND o.archived_at IS NULL)';
  if (f.field) {
    const sub = 'SELECT 1 FROM crm_custom_field_values v JOIN crm_custom_fields cf ON cf.id=v.field_id AND cf.workspace_id=v.workspace_id WHERE v.record_id=c.id AND v.workspace_id=c.workspace_id AND cf.project_id=c.project_id AND cf.object_type=\'contact\' AND cf.field_key=?';
    if (f.field.op === 'empty') { where += ` AND NOT EXISTS (${sub})`; args.push(f.field.key); }
    else if (f.field.op === 'not_empty') { where += ` AND EXISTS (${sub})`; args.push(f.field.key); }
    else if (f.field.op === 'contains') { where += ` AND EXISTS (${sub} AND v.value_text LIKE ?)`; args.push(f.field.key, `%${f.field.value}%`); }
    else { where += ` AND EXISTS (${sub} AND v.value_text = ?)`; args.push(f.field.key, f.field.value); }
  }
  if (f.contact_type) { where += " AND COALESCE((SELECT pr.contact_type FROM crm_contact_profile pr WHERE pr.contact_id=c.id AND pr.workspace_id=c.workspace_id), 'Customer') = ?"; args.push(f.contact_type); }
  if (f.owner) { if (f.owner === 'none') where += ' AND c.owner_id IS NULL'; else { where += ' AND c.owner_id=?'; args.push(Number(f.owner)); } }
  if (f.adv) { const a = adv.advSql(f.adv, ctx); where += a.sql; args.push(...a.args); }
  if (ctx.mineSql) { where += ctx.mineSql; args.push(...ctx.mineArgs); } // W1.7 D-A1-129: a login limited to its own contacts
  return { where, args };
}
// sort: 'name:asc' style (see cfg.LIST_COLUMNS). The extra columns the list can show come back on every row.
export async function queryContacts(scope, filters, { limit = 100, offset = 0, sort = null, ctx = null } = {}) {
  const f = normalizeFilters(filters);
  const fx = ctx || await filterCtx(scope);
  const { where, args } = filterSql(scope, f, fx);
  const lim = Math.min(1000, Math.max(1, Number(limit) || 100));
  const off = Math.max(0, Number(offset) || 0);
  const sorted = typeof sort === 'string' ? cfg.sortOf(sort) : sort;
  let total; let items;
  try {
    total = Number((await one(`SELECT COUNT(*) AS n FROM crm_contacts c WHERE ${where}`, args)).n);
    items = await q(`SELECT c.*, co.name AS company_name, ou.name AS owner_name,
        COALESCE(pr.contact_type, 'Customer') AS contact_type,
        (SELECT COUNT(*) FROM crm_opportunities o WHERE o.contact_id=c.id AND o.workspace_id=c.workspace_id AND o.archived_at IS NULL AND o.status='open'${fx.dealSql}) AS open_deals,
        EXISTS (SELECT 1 FROM crm_contact_photos ph WHERE ph.contact_id=c.id AND ph.workspace_id=c.workspace_id) AS has_photo
      FROM crm_contacts c LEFT JOIN crm_companies co ON co.id=c.company_id AND co.workspace_id=c.workspace_id
      LEFT JOIN users ou ON ou.id=c.owner_id AND ou.workspace_id=c.workspace_id
      LEFT JOIN crm_contact_profile pr ON pr.contact_id=c.id AND pr.workspace_id=c.workspace_id
      WHERE ${where} ORDER BY ${cfg.orderSql(sorted)} LIMIT ? OFFSET ?`, [...fx.dealArgs, ...args, lim, off]);
  } catch (e) {
    if (f.regex && fx.regexAllowed && /regexp|regular expression|pattern/i.test(String(e.sqlMessage || e.message))) fail(400, 'That pattern is not valid');
    throw e;
  }
  return { items, total, limit: lim, offset: off, filters: f, sort: sorted };
}
export async function listSmartLists(scope) {
  const rows = await q('SELECT id, name, filters, created_at FROM crm_smart_lists WHERE workspace_id=? AND project_id=? ORDER BY name', [scope.workspaceId, scope.projectId]);
  return rows.map(r => ({ ...r, filters: typeof r.filters === 'string' ? JSON.parse(r.filters) : r.filters }));
}
export async function readSmartList(scope, id) {
  const r = await ownedRow(reader, 'crm_smart_lists', scope, id, 'Smart list');
  return { ...r, filters: typeof r.filters === 'string' ? JSON.parse(r.filters) : r.filters };
}
export async function saveSmartList(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'List name' });
  const filters = normalizeFilters(input.filters ?? input);
  return tx(async db => {
    if (input.list_id) {
      const row = await ownedRow(db, 'crm_smart_lists', scope, input.list_id, 'Smart list');
      await db.run('UPDATE crm_smart_lists SET name=?, filters=? WHERE id=?', [name, JSON.stringify(filters), row.id]);
      await activity(db, scope, 'smart_list.updated', row.id, name);
      return { id: row.id };
    }
    if ((await db.get('SELECT COUNT(*) AS n FROM crm_smart_lists WHERE project_id=?', [scope.projectId])).n >= 100) fail(409, 'Use up to 100 smart lists per project');
    const r = await db.run('INSERT INTO crm_smart_lists (workspace_id, project_id, name, filters, created_by) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, JSON.stringify(filters), scope.userId ?? null]);
    await activity(db, scope, 'smart_list.created', r.insertId, name);
    return { id: r.insertId };
  });
}
export async function deleteSmartList(scope, input) {
  return tx(async db => {
    const row = await ownedRow(db, 'crm_smart_lists', scope, input.list_id, 'Smart list');
    await db.run('DELETE FROM crm_smart_lists WHERE id=?', [row.id]);
    await activity(db, scope, 'smart_list.deleted', row.id, row.name);
    return { deleted: true };
  });
}

// ---------- bulk actions ----------
export const BULK_OPS = ['add-tag', 'remove-tag', 'archive', 'restore', 'add-task', 'set-company'];
export const BULK_DEAL_OPS = ['move', 'status', 'archive', 'unarchive', 'owner', 'pipeline', 'field'];
const BULK_MAX = 1000;
// Target = explicit ids[] (checkboxes) or every contact matching a smart list / filter set. Capped at 1000 rows.
async function bulkTargets(db, scope, input) {
  const ids = arr(input.ids ?? input['ids[]']).map(Number).filter(n => Number.isSafeInteger(n) && n > 0);
  if (ids.length) {
    if (ids.length > BULK_MAX) fail(400, `Select up to ${BULK_MAX} contacts`);
    const mine = await contactOwnSql(scope, 'c'); // W1.7 D-A1-129: ticked contacts outside this login's set are "not found"
    const rows = await db.all(`SELECT c.id, c.name FROM crm_contacts c WHERE c.workspace_id=? AND c.project_id=? AND c.merged_into_id IS NULL AND c.deleted_at IS NULL AND c.id IN (${ids.map(() => '?').join(',')})${mine.sql}`, [scope.workspaceId, scope.projectId, ...ids, ...mine.args]);
    if (rows.length !== new Set(ids).size) fail(404, 'Some selected contacts were not found');
    return rows;
  }
  let filters = null;
  if (input.list_id) filters = (await readSmartList(scope, input.list_id)).filters;
  else if (bool(input.all_matching)) filters = normalizeFilters(input);
  if (!filters) fail(400, 'Select contacts or a smart list');
  const { where, args } = filterSql(scope, filters, await filterCtx(scope));
  const n = Number((await db.get(`SELECT COUNT(*) AS n FROM crm_contacts c WHERE ${where}`, args)).n);
  if (n > BULK_MAX) fail(400, `That list has ${n} contacts; bulk actions run on up to ${BULK_MAX} at a time. Narrow the filter.`);
  return db.all(`SELECT c.id, c.name FROM crm_contacts c WHERE ${where} ORDER BY c.id`, args);
}
export async function bulkAction(scope, input) {
  const op = BULK_OPS.includes(input.op) ? input.op : fail(400, 'Choose a bulk action');
  return tx(async db => {
    const targets = await bulkTargets(db, scope, input);
    let changed = 0;
    if (op === 'add-tag' || op === 'remove-tag') {
      const tag = tagOf(input.tag);
      for (const t of targets) {
        if (op === 'add-tag') {
          const cnt = (await db.get('SELECT COUNT(*) AS n FROM crm_contact_tags WHERE contact_id=?', [t.id])).n;
          if (cnt >= 30) continue;
          const n = (await db.run('INSERT IGNORE INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [scope.workspaceId, t.id, tag])).affectedRows;
          if (n) await emitEvent(db, scope, 'contact_tag', t.id, { tag, change: 'added' });
          changed += n;
        } else {
          const n = (await db.run('DELETE FROM crm_contact_tags WHERE contact_id=? AND workspace_id=? AND tag=?', [t.id, scope.workspaceId, tag])).affectedRows;
          if (n) await emitEvent(db, scope, 'contact_tag', t.id, { tag, change: 'removed' });
          changed += n;
        }
      }
    } else if (op === 'archive' || op === 'restore') {
      for (const t of targets) changed += (await db.run(`UPDATE crm_contacts SET archived_at=${op === 'archive' ? 'NOW()' : 'NULL'}, revision=revision+1 WHERE id=? AND archived_at IS ${op === 'archive' ? '' : 'NOT '}NULL`, [t.id])).affectedRows;
    } else if (op === 'add-task') {
      const title = str(input.title, { max: 160, min: 1, label: 'Task' });
      for (const t of targets) { await createTask(db, scope, { contact_id: t.id, title, due_at: input.due_date || null, assignee_id: input.assignee_id || null }); changed++; }
    } else if (op === 'set-company') {
      const company = input.company_id ? await ownedRow(db, 'crm_companies', scope, input.company_id, 'Company') : null;
      for (const t of targets) changed += (await db.run('UPDATE crm_contacts SET company_id=?, company=?, revision=revision+1 WHERE id=?', [company?.id ?? null, company?.name ?? '', t.id])).affectedRows;
    }
    await activity(db, scope, `bulk.${op}`, null, `${changed} of ${targets.length} contact(s)`);
    await logRun(db, scope, { kind: 'contact', op, detail: input.tag ? `tag ${String(input.tag).slice(0, 50)}` : '', matched: targets.length, changed });
    return { op, matched: targets.length, changed };
  }).catch(async (e) => { await logFailure(scope, 'contact', op, e); throw e; });
}

// ---------- duplicates + merge ----------
// W1.1: the finder follows the project's match rules, pairs can be marked "not a duplicate", and several contacts merge at once
// (src/crm/contact-dupes.js). The old pair-by-pair call (keep_id + merge_id) still works.
export { findDuplicates, mergeContacts } from './contact-dupes.js';

// ---------- lost reasons + deal fields ----------
export async function listLostReasons(scope) {
  return q('SELECT id, name FROM crm_lost_reasons WHERE workspace_id=? AND project_id=? ORDER BY name', [scope.workspaceId, scope.projectId]);
}
export async function createLostReason(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Reason' });
  return tx(async db => {
    if (await db.get('SELECT id FROM crm_lost_reasons WHERE project_id=? AND name=?', [scope.projectId, name])) fail(409, 'That reason already exists');
    const r = await db.run('INSERT INTO crm_lost_reasons (workspace_id, project_id, name) VALUES (?,?,?)', [scope.workspaceId, scope.projectId, name]);
    await activity(db, scope, 'lost_reason.created', r.insertId, name);
    return { id: r.insertId };
  });
}
// Marks a deal won / lost / abandoned / open. Lost needs a reason from this project's list.
export async function setDealStatus(scope, input) {
  const status = ['open', 'won', 'lost', 'abandoned'].includes(input.status) ? input.status : fail(400, 'Choose open, won, lost or abandoned');
  return tx(async db => {
    const deal = await ownedRow(db, 'crm_opportunities', scope, input.opportunity_id, 'Deal');
    await requireLevel(db, scope, (await db.get('SELECT pipeline_id FROM crm_stages WHERE id=? AND workspace_id=?', [deal.stage_id, scope.workspaceId])).pipeline_id, 'view'); // W1.3 GHL-103
    let reason = null;
    if (status === 'lost') reason = (await ownedRow(db, 'crm_lost_reasons', scope, input.lost_reason_id, 'Lost reason')).id;
    // repair-09: closed_at is stamped when the status leaves open, kept when the same closed status is saved again, cleared on reopen.
    await db.run(`UPDATE crm_opportunities SET updated_at=CURRENT_TIMESTAMP(3), last_activity_at=CURRENT_TIMESTAMP(3), closed_at=CASE WHEN ?='open' THEN NULL WHEN status=? THEN closed_at ELSE CURRENT_TIMESTAMP(3) END, closed_at_source=CASE WHEN ?='open' THEN NULL WHEN status=? THEN closed_at_source ELSE 'event' END, status=?, lost_reason_id=? WHERE id=?`, [status, status, status, status, status, reason, deal.id]);
    await activity(db, scope, `opportunity.${status}`, deal.id, deal.title);
    if (deal.status !== status) await emitEvent(db, scope, 'opportunity_status_changed', deal.contact_id, { opportunity_id: deal.id, status });
    if (status === 'won' && deal.status !== 'won') await alertBidWon(db, scope, deal);
    return { id: deal.id, status };
  });
}
// Bulk for deals: move to a stage (same pipeline), set status, archive.
export async function bulkDeals(scope, input) {
  const ids = arr(input.ids ?? input['ids[]']).map(Number).filter(n => Number.isSafeInteger(n) && n > 0);
  if (!ids.length || ids.length > 500) fail(400, 'Select 1-500 deals');
  const op = ['move', 'status', 'archive'].includes(input.op) ? input.op : fail(400, 'Choose a bulk action');
  return tx(async db => {
    const deals = await db.all(`SELECT o.id, o.title, o.stage_id, s.pipeline_id FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id WHERE o.workspace_id=? AND o.project_id=? AND o.id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...ids]);
    if (deals.length !== new Set(ids).size) fail(404, 'Some selected deals were not found');
    for (const d of deals) await requireDealOwn(scope, d.id, db, 'Some selected deals were not found'); // W1.7 D-A1-129
    for (const pid of new Set(deals.map(d => d.pipeline_id))) await requireLevel(db, scope, pid, 'view'); // W1.3 GHL-103
    let changed = 0;
    if (op === 'move') {
      const st = await db.get('SELECT s.* FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id WHERE s.id=? AND s.workspace_id=? AND p.project_id=?', [idOf(input.stage_id, 'Stage'), scope.workspaceId, scope.projectId]);
      if (!st) fail(404, 'Stage not found');
      if (deals.some(d => d.pipeline_id !== st.pipeline_id)) fail(400, 'All selected deals must be in the stage\'s pipeline');
      for (const d of deals) {
        changed += (await db.run('UPDATE crm_opportunities SET updated_at=CURRENT_TIMESTAMP(3), last_activity_at=CURRENT_TIMESTAMP(3), stage_changed_at=CURRENT_TIMESTAMP(3), stage_id=? WHERE id=?', [st.id, d.id])).affectedRows;
        // Same rule as moveOpportunity: a won stage makes the job, a journey stage moves it (src/journey-sync.js).
        if (d.stage_id !== st.id) {
          await recordStageMove(db, scope, { dealId: d.id, from: d.stage_id, to: st.id, source: 'bulk' }); // GHL-375, a no-op with the flag off
          await stageStatusIn(db, scope, d.id, st); // ruling 32: the stage kind sets the status
          await afterDealMove(db, scope, await db.get('SELECT * FROM crm_opportunities WHERE id=?', [d.id]), st);
        }
      }
    } else if (op === 'status') {
      const status = ['open', 'won', 'abandoned'].includes(input.status) ? input.status : fail(400, 'Bulk status is open, won or abandoned (lost needs a reason per deal)');
      for (const d of deals) changed += (await db.run(`UPDATE crm_opportunities SET updated_at=CURRENT_TIMESTAMP(3), last_activity_at=CURRENT_TIMESTAMP(3), closed_at=CASE WHEN ?='open' THEN NULL WHEN status=? THEN closed_at ELSE CURRENT_TIMESTAMP(3) END, closed_at_source=CASE WHEN ?='open' THEN NULL WHEN status=? THEN closed_at_source ELSE 'event' END, status=?, lost_reason_id=NULL WHERE id=?`, [status, status, status, status, status, d.id])).affectedRows; // repair-09
    } else {
      for (const d of deals) changed += (await db.run('UPDATE crm_opportunities SET updated_at=CURRENT_TIMESTAMP(3), last_activity_at=CURRENT_TIMESTAMP(3), archived_at=NOW() WHERE id=? AND archived_at IS NULL', [d.id])).affectedRows;
    }
    await activity(db, scope, `bulk.deals.${op}`, null, `${changed} of ${deals.length} deal(s)`);
    return { op, matched: deals.length, changed };
  });
}
// Forecast: open value by stage plus won/lost totals for the pipeline. Uses only stored rows.
export async function forecast(scope, pipelineId) {
  const own = await dealOwnSql(scope, 'o'); // W1.7 D-A1-129: totals over the deals this login may see
  const rows = await q(`SELECT s.id, s.name, s.position, s.kind, COUNT(o.id) AS deals, COALESCE(SUM(o.amount_cents),0) AS cents
    FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id
    LEFT JOIN crm_opportunities o ON o.stage_id=s.id AND o.workspace_id=s.workspace_id AND o.archived_at IS NULL AND o.status='open'${own.sql}
    WHERE s.workspace_id=? AND p.project_id=? AND s.pipeline_id=? GROUP BY s.id, s.name, s.position, s.kind ORDER BY s.position, s.id`, [...own.args, scope.workspaceId, scope.projectId, pipelineId]);
  const st = await q(`SELECT o.status, COUNT(*) AS deals, COALESCE(SUM(o.amount_cents),0) AS cents FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id
    WHERE o.workspace_id=? AND o.project_id=? AND s.pipeline_id=? AND o.archived_at IS NULL${own.sql} GROUP BY o.status`, [scope.workspaceId, scope.projectId, pipelineId, ...own.args]);
  const reasons = await q(`SELECT r.name, COUNT(o.id) AS deals FROM crm_lost_reasons r JOIN crm_opportunities o ON o.lost_reason_id=r.id AND o.workspace_id=r.workspace_id
    WHERE r.workspace_id=? AND r.project_id=? AND o.status='lost'${own.sql} GROUP BY r.name ORDER BY deals DESC`, [scope.workspaceId, scope.projectId, ...own.args]);
  return { stages: rows.map(r => ({ ...r, deals: Number(r.deals), cents: Number(r.cents) })), byStatus: Object.fromEntries(st.map(r => [r.status, { deals: Number(r.deals), cents: Number(r.cents) }])), lostReasons: reasons };
}

// ---- r12-crm ----
// BUG-057: lost reasons and companies can be deleted (owner/admin, confirm=1, activity row naming who deleted what).
// A lost reason still on a deal is refused; merging it into another reason moves those deals and removes it.
export async function deleteLostReason(scope, input) {
  confirmDelete(input);
  return tx(async db => {
    const r = await ownedRow(db, 'crm_lost_reasons', scope, input.lost_reason_id, 'Lost reason');
    const used = Number((await db.get('SELECT COUNT(*) AS n FROM crm_opportunities WHERE workspace_id=? AND lost_reason_id=?', [scope.workspaceId, r.id])).n);
    if (used) fail(409, `${quoted(r.name)} is used by ${used} deal${used === 1 ? '' : 's'}. Merge it into another reason instead.`);
    await db.run('DELETE FROM crm_lost_reasons WHERE id=? AND workspace_id=?', [r.id, scope.workspaceId]);
    await deletedActivity(db, scope, 'lost_reason.deleted', r.id, `lost reason ${quoted(r.name)}`);
    return { deleted: true, id: r.id };
  });
}
export async function mergeLostReason(scope, input) {
  confirmDelete(input);
  return tx(async db => {
    const from = await ownedRow(db, 'crm_lost_reasons', scope, input.lost_reason_id, 'Lost reason');
    const into = await ownedRow(db, 'crm_lost_reasons', scope, input.into_id, 'Reason to keep');
    if (from.id === into.id) fail(400, 'Choose a different reason to merge into');
    const moved = (await db.run('UPDATE crm_opportunities SET lost_reason_id=? WHERE workspace_id=? AND lost_reason_id=?', [into.id, scope.workspaceId, from.id])).affectedRows;
    await db.run('DELETE FROM crm_lost_reasons WHERE id=? AND workspace_id=?', [from.id, scope.workspaceId]);
    await activity(db, scope, 'lost_reason.merged', into.id, `Merged by ${await deleterName(db, scope)}: ${quoted(from.name)} into ${quoted(into.name)} (${moved} deal${moved === 1 ? '' : 's'})`);
    return { merged: true, id: from.id, into_id: into.id, deals: moved };
  });
}
// A company: its contacts are detached first (company_id cleared; the contact's own company text stays), then the
// company and its custom field values go.
export async function deleteCompany(scope, input) {
  confirmDelete(input);
  return tx(async db => {
    const co = await ownedRow(db, 'crm_companies', scope, input.company_id, 'Company');
    const detached = (await db.run('UPDATE crm_contacts SET company_id=NULL, revision=revision+1 WHERE workspace_id=? AND company_id=?', [scope.workspaceId, co.id])).affectedRows;
    await db.run("DELETE v FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE v.record_id=? AND v.workspace_id=? AND f.object_type='company'", [co.id, scope.workspaceId]);
    await db.run('DELETE FROM crm_companies WHERE id=? AND workspace_id=?', [co.id, scope.workspaceId]);
    await deletedActivity(db, scope, 'company.deleted', co.id, `company ${quoted(co.name)} (${detached} contact${detached === 1 ? '' : 's'} detached)`);
    return { deleted: true, id: co.id, detached };
  });
}
