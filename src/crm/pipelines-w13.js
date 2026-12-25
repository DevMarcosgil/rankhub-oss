// src/crm/pipelines-w13.js — W1.3 opportunities admin: pipeline permissions (GHL-103), stage colors and win percent (D-A1-068, F-146),
// pipeline rename / order / display / dashboard visibility (D-A1-068), duplicate and copy a pipeline (D-A1-069), the one-deal-per-contact
// switch (D-A1-067), card fields (GHL-104, D-A1-072) and the board layout a person keeps (D-A1-070). Every query carries workspace and
// project; a pipeline of another project or workspace is a 404.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { LEVELS, SHARE_MODES, requireLevel, requireAdmin, readAccess, allowsMultiDeals } from './pipeline-access.js';

const arr = v => (Array.isArray(v) ? v : v == null || v === '' ? [] : String(v).split(','));
const HEX = /^#[0-9a-f]{6}$/;
const last = v => (Array.isArray(v) ? v[v.length - 1] : v); // a hidden 0 plus a ticked 1 arrives as a list; the last one wins
const bool = v => v === true || v === 'true' || v === '1' || v === 1 || v === 'on';

async function ownedPipeline(db, scope, id) {
  const p = await db.get('SELECT * FROM crm_pipelines WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Pipeline'), scope.workspaceId, scope.projectId]);
  if (!p) fail(404, 'Pipeline not found');
  return p;
}

// ---------- GHL-103: who may use a pipeline ----------
export { readAccess };
// input: pipeline_id, share_mode (all|selected|exclude), default_level (none|view|edit), and the people, either as
// users=[{user_id, level}] (API) or lvl_<userId>=<none|view|edit|''> fields (the page; '' = not named).
export async function savePipelineAccess(scope, input) {
  await requireAdmin(scope); // owner or admin only, checked again here whatever route reached this
  const mode = SHARE_MODES.includes(input.share_mode) ? input.share_mode : fail(400, 'Choose a sharing mode');
  const def = input.default_level === undefined || input.default_level === '' ? 'view' : LEVELS.includes(input.default_level) ? input.default_level : fail(400, 'Choose none, view or edit');
  let named = [];
  if (Array.isArray(input.users)) named = input.users.map(u => [Number(u.user_id), String(u.level)]);
  else for (const k of Object.keys(input)) { const m = /^lvl_(\d{1,12})$/.exec(k); if (m && input[k] !== '') named.push([Number(m[1]), String(input[k])]); }
  if (named.length > 200) fail(400, 'Name up to 200 people');
  for (const [uid, level] of named) if (!Number.isSafeInteger(uid) || uid < 1 || !LEVELS.includes(level)) fail(400, 'Each person needs a level of none, view or edit');
  return tx(async db => {
    const p = await ownedPipeline(db, scope, input.pipeline_id);
    const members = new Map((await db.all('SELECT id, role FROM users WHERE workspace_id=?', [scope.workspaceId])).map(u => [Number(u.id), u.role]));
    for (const [uid] of named) if (!members.has(uid)) fail(400, 'Everyone named must belong to this workspace');
    await db.run('UPDATE crm_pipelines SET share_mode=?, default_level=? WHERE id=? AND workspace_id=?', [mode, def, p.id, scope.workspaceId]);
    await db.run('DELETE FROM crm_pipeline_access WHERE pipeline_id=? AND workspace_id=?', [p.id, scope.workspaceId]);
    // An owner or admin always has full access, so a row for one would only mislead.
    for (const [uid, level] of named) if (!['owner', 'admin'].includes(members.get(uid))) await db.run('INSERT INTO crm_pipeline_access (pipeline_id, workspace_id, project_id, user_id, level) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE level=VALUES(level)', [p.id, scope.workspaceId, scope.projectId, uid, level]);
    await activity(db, scope, 'pipeline.access', p.id, `${p.name}: ${mode}, default ${def}, ${named.length} named`);
    return { pipeline_id: p.id, share_mode: mode, default_level: def };
  });
}

// ---------- D-A1-068, F-146: a stage's color and win percent ----------
// color: #rrggbb or '' (none). win_probability: 0-100 or '' (not set). Needs edit access to the pipeline.
export async function saveStageLook(scope, input) {
  const hasColor = input.color !== undefined; const hasProb = input.win_probability !== undefined;
  const color = hasColor ? (String(input.color).trim() === '' ? null : HEX.test(String(input.color).trim().toLowerCase()) ? String(input.color).trim().toLowerCase() : fail(400, 'Stage colors are #rrggbb')) : undefined;
  let prob;
  if (hasProb) {
    const raw = String(input.win_probability).trim();
    if (raw === '') prob = null;
    else { const n = Number(raw); if (!Number.isInteger(n) || n < 0 || n > 100) fail(400, 'Win percent is a whole number from 0 to 100'); prob = n; }
  }
  return tx(async db => {
    const s = await db.get('SELECT s.* FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id WHERE s.id=? AND s.workspace_id=? AND p.project_id=?', [idOf(input.stage_id, 'Stage'), scope.workspaceId, scope.projectId]);
    if (!s) fail(404, 'Stage not found');
    await requireLevel(db, scope, s.pipeline_id, 'edit');
    await db.run('UPDATE crm_stages SET color=?, win_probability=? WHERE id=? AND workspace_id=?', [hasColor ? color : s.color, hasProb ? prob : s.win_probability, s.id, scope.workspaceId]);
    await activity(db, scope, 'stage.look', s.id, `${s.name}: ${hasColor ? color || 'no color' : ''} ${hasProb ? (prob == null ? 'no win percent' : `${prob}%`) : ''}`.trim());
    return { id: s.id, color: hasColor ? color : s.color, win_probability: hasProb ? prob : s.win_probability };
  });
}

// ---------- D-A1-068: rename, order, stage color display, dashboard visibility ----------
export async function savePipeline(scope, input) {
  return tx(async db => {
    const p = await ownedPipeline(db, scope, input.pipeline_id);
    await requireLevel(db, scope, p.id, 'edit');
    const name = input.name === undefined ? p.name : str(input.name, { max: 80, min: 1, label: 'Pipeline name' });
    let order = p.sort_order;
    if (input.sort_order !== undefined && input.sort_order !== '') { order = Number(input.sort_order); if (!Number.isInteger(order) || order < 0 || order > 1000) fail(400, 'Order is a whole number from 0 to 1000'); }
    const display = input.stage_display === undefined ? p.stage_display : ['dot', 'tint', 'none'].includes(input.stage_display) ? input.stage_display : fail(400, 'Choose dot, tint or none');
    const dash = input.dashboard_visible === undefined ? Number(p.dashboard_visible) : bool(last(input.dashboard_visible)) ? 1 : 0;
    await db.run('UPDATE crm_pipelines SET name=?, sort_order=?, stage_display=?, dashboard_visible=? WHERE id=? AND workspace_id=?', [name, order, display, dash, p.id, scope.workspaceId]);
    await activity(db, scope, 'pipeline.updated', p.id, name);
    return { id: p.id, name, sort_order: order, stage_display: display, dashboard_visible: !!dash };
  });
}
// Pipelines in the order given (first = 0). Pipeline ids not in this project are refused; the default pipeline keeps its place first.
export async function reorderPipelines(scope, input) {
  const ids = arr(input.ids ?? input.order).map(Number);
  if (!ids.length || ids.length > 100 || ids.some(n => !Number.isSafeInteger(n) || n < 1)) fail(400, 'List the pipelines in the order you want');
  return tx(async db => {
    const mine = new Set((await db.all('SELECT id FROM crm_pipelines WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).map(r => Number(r.id)));
    for (const id of ids) if (!mine.has(id)) fail(404, 'Pipeline not found');
    for (const [i, id] of ids.entries()) await db.run('UPDATE crm_pipelines SET sort_order=? WHERE id=? AND workspace_id=?', [i + 1, id, scope.workspaceId]);
    await activity(db, scope, 'pipeline.reordered', null, `${ids.length} pipelines`);
    return { ids };
  });
}

// ---------- D-A1-069: duplicate a pipeline here, or copy it to other projects of this workspace ----------
// Stages come over with their order, kind, color and win percent. Deals, people's access and journey steps do not.
export async function duplicatePipeline(scope, input) {
  const targets = arr(input.project_ids ?? input.projects).map(Number);
  if (targets.some(n => !Number.isSafeInteger(n) || n < 1) || targets.length > 25) fail(400, 'Choose up to 25 projects');
  const hereToo = !targets.length || bool(input.here) || targets.includes(scope.projectId);
  const dest = [...new Set([...(hereToo ? [scope.projectId] : []), ...targets.filter(n => n !== scope.projectId)])];
  return tx(async db => {
    const src = await ownedPipeline(db, scope, input.pipeline_id);
    await requireLevel(db, scope, src.id, 'view');
    const stages = await db.all('SELECT name, position, kind, color, win_probability FROM crm_stages WHERE workspace_id=? AND pipeline_id=? ORDER BY position, id', [scope.workspaceId, src.id]);
    const created = [];
    for (const projectId of dest) {
      if (!await db.get('SELECT id FROM projects WHERE id=? AND workspace_id=?', [projectId, scope.workspaceId])) fail(404, 'Project not found');
      const name = projectId === scope.projectId ? str(input.name || `${src.name} (copy)`, { max: 80, min: 1, label: 'Pipeline name' }) : src.name;
      const r = await db.run('INSERT INTO crm_pipelines (workspace_id, project_id, name, stage_display, dashboard_visible) VALUES (?,?,?,?,?)', [scope.workspaceId, projectId, name, src.stage_display, src.dashboard_visible]);
      for (const st of stages) await db.run('INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind, color, win_probability) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, r.insertId, st.name, st.position, st.kind, st.color, st.win_probability]);
      created.push({ project_id: projectId, pipeline_id: Number(r.insertId) });
    }
    await activity(db, scope, 'pipeline.duplicated', src.id, `${src.name} to ${created.length} place(s)`);
    return { created };
  });
}
export async function copyTargets(scope) {
  return q('SELECT id, name FROM projects WHERE workspace_id=? ORDER BY name, id LIMIT 100', [scope.workspaceId]);
}

// ---------- D-A1-067: the project switch ----------
export async function dealSettings(scope) { return { allow_multi_deals: await allowsMultiDeals(scope) }; }
export async function saveDealSettings(scope, input) {
  const on = input.allow_multi_deals === undefined ? true : bool(last(input.allow_multi_deals));
  return tx(async db => {
    await db.run("INSERT INTO crm_contact_config (workspace_id, project_id, user_id, k, v) VALUES (?,?,0,'allow_multi_deals',?) ON DUPLICATE KEY UPDATE v=VALUES(v)", [scope.workspaceId, scope.projectId, on ? '1' : '0']);
    await activity(db, scope, 'deal.settings', null, `several opportunities per contact: ${on ? 'on' : 'off'}`);
    return { allow_multi_deals: on };
  });
}

// ---------- GHL-104, D-A1-072: what a card shows (this person's choice, per pipeline or for all) ----------
// Standard fields, counters and the project's opportunity custom fields (cf:<key>). Up to 7 fields, as GoHighLevel allows.
export const CARD_FIELDS = [
  ['contact', 'Contact name'], ['phone', 'Contact phone'], ['value', 'Value'], ['status', 'Status'], ['owner', 'Owner'], ['source', 'Source'], ['lost_reason', 'Lost reason'],
  ['close', 'Close date'], ['created', 'Created'], ['updated', 'Updated'], ['stage_changed', 'Last stage change'], ['days_in_stage', 'Days in this stage'], ['days_idle', 'Days since last activity'],
];
export const CARD_COUNTERS = [['tasks', 'Open tasks'], ['notes', 'Notes'], ['tags', 'Tags'], ['files', 'Files'], ['contacts', 'Contacts']];
export const CARD_MAX = 7;
export const DEFAULT_CARD = { fields: [], counters: [], layout: 'default', hide_empty: false };
const cfgKey = (pipelineId) => `card:${pipelineId}`;
async function cfgGet(db, scope, k) { const r = await db.get('SELECT v FROM crm_contact_config WHERE workspace_id=? AND project_id=? AND user_id=? AND k=?', [scope.workspaceId, scope.projectId, scope.userId ?? 0, k]); return r ? r.v : null; }
async function cfgPut(db, scope, k, v) {
  if (v == null) await db.run('DELETE FROM crm_contact_config WHERE workspace_id=? AND project_id=? AND user_id=? AND k=?', [scope.workspaceId, scope.projectId, scope.userId ?? 0, k]);
  else await db.run('INSERT INTO crm_contact_config (workspace_id, project_id, user_id, k, v) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)', [scope.workspaceId, scope.projectId, scope.userId ?? 0, k, v]);
}
const readJson = (raw) => { try { return raw ? JSON.parse(raw) : null; } catch { return null; } };
export async function oppFieldKeys(scope) {
  return (await q("SELECT field_key, label FROM crm_custom_fields WHERE workspace_id=? AND project_id=? AND object_type='opportunity' AND archived_at IS NULL ORDER BY label", [scope.workspaceId, scope.projectId])).map(f => ({ key: `cf:${f.field_key}`, label: f.label }));
}
export async function cardConfig(scope, pipelineId) {
  const raw = readJson(await cfgGet({ get: one }, scope, cfgKey(pipelineId))) || readJson(await cfgGet({ get: one }, scope, cfgKey('all')));
  if (!raw) return { ...DEFAULT_CARD };
  const okFields = new Set([...CARD_FIELDS.map(f => f[0]), ...(await oppFieldKeys(scope)).map(f => f.key)]);
  return {
    fields: (raw.fields || []).filter(f => okFields.has(f)).slice(0, CARD_MAX), counters: (raw.counters || []).filter(c => CARD_COUNTERS.some(x => x[0] === c)),
    layout: raw.layout === 'compact' ? 'compact' : 'default', hide_empty: !!raw.hide_empty,
  };
}
// input: pipeline_id (omit or 'all' = every pipeline), fields[], counters[], layout, hide_empty, reset=1
export async function saveCardConfig(scope, input) {
  const target = last(input.card_scope) ?? last(input.pipeline_id); // the page sends the current pipeline as pipeline_id and the choice as card_scope
  const all = target === undefined || target === '' || target === 'all';
  const fieldsIn = arr(input.fields ?? input['fields[]']).map(String);
  const okFields = new Set([...CARD_FIELDS.map(f => f[0]), ...(await oppFieldKeys(scope)).map(f => f.key)]);
  if (fieldsIn.some(f => !okFields.has(f))) fail(400, 'Unknown card field');
  if (new Set(fieldsIn).size > CARD_MAX) fail(400, `A card shows up to ${CARD_MAX} fields`);
  const counters = arr(input.counters ?? input['counters[]']).map(String);
  if (counters.some(c => !CARD_COUNTERS.some(x => x[0] === c))) fail(400, 'Unknown counter');
  return tx(async db => {
    let key = cfgKey('all');
    if (!all) { const p = await ownedPipeline(db, scope, target); await requireLevel(db, scope, p.id, 'view'); key = cfgKey(p.id); }
    if (bool(input.reset)) { await cfgPut(db, scope, key, null); return { reset: true }; }
    const cfg = { fields: [...new Set(fieldsIn)], counters: [...new Set(counters)], layout: input.layout === 'compact' ? 'compact' : 'default', hide_empty: bool(last(input.hide_empty)) };
    await cfgPut(db, scope, key, JSON.stringify(cfg));
    return cfg;
  });
}

// ---------- D-A1-070: board layout a person keeps (column widths, folded stages, sort), on the server so it follows them ----------
export const WIDTH_MIN = 180; export const WIDTH_MAX = 640;
export async function boardLayout(scope, pipelineId) {
  const raw = readJson(await cfgGet({ get: one }, scope, `layout:${pipelineId}`)) || {};
  return { widths: raw.widths || {}, folded: raw.folded || [], sort: ['created', 'activity', 'stale', 'updated'].includes(raw.sort) ? raw.sort : '' };
}
export async function saveBoardLayout(scope, input) {
  const widthsIn = typeof input.widths === 'string' ? (readJson(input.widths) || {}) : (input.widths || {});
  const foldedIn = typeof input.folded === 'string' ? arr(input.folded) : arr(input.folded);
  return tx(async db => {
    const p = await ownedPipeline(db, scope, input.pipeline_id);
    await requireLevel(db, scope, p.id, 'view');
    const mine = new Set((await db.all('SELECT id FROM crm_stages WHERE workspace_id=? AND pipeline_id=?', [scope.workspaceId, p.id])).map(r => String(r.id)));
    const widths = {};
    for (const [k, v] of Object.entries(widthsIn)) { const n = Math.round(Number(v)); if (mine.has(String(k)) && Number.isFinite(n)) widths[k] = Math.min(WIDTH_MAX, Math.max(WIDTH_MIN, n)); }
    const folded = [...new Set(foldedIn.map(String).filter(id => mine.has(id)))];
    const sort = ['created', 'activity', 'stale', 'updated'].includes(input.sort) ? input.sort : '';
    if (bool(input.reset)) await cfgPut(db, scope, `layout:${p.id}`, null);
    else await cfgPut(db, scope, `layout:${p.id}`, JSON.stringify({ widths, folded, sort }));
    return bool(input.reset) ? { reset: true } : { widths, folded, sort };
  });
}

// ---------- what each card shows ----------
// items: the board's deals (readPipeline rows plus .tags); dealFields: record id -> { field_key: text }; fieldMeta: [{key:'cf:x', label}].
// Returns cells[dealId] = [{ key, label, text }] in the chosen order (empty ones dropped when hide_empty) and counts[dealId].
const dayText = (v) => (v ? new Date(v).toISOString().slice(0, 10) : '');
const daysSince = (v) => (v ? Math.max(0, Math.floor((Date.now() - new Date(v).getTime()) / 86400000)) : '');
export async function cardData(scope, items, cfg, { hideMoney = false, dealFields = {}, fieldMeta = [], money = (c) => String(c) } = {}) {
  const label = new Map([...CARD_FIELDS, ...fieldMeta.map(f => [f.key, f.label])]);
  const cells = {}; const counts = {};
  const ids = items.map(d => Number(d.id));
  if (cfg.counters.length && ids.length) {
    const ph = ids.map(() => '?').join(',');
    const by = (rows, key = 'k') => new Map(rows.map(r => [Number(r[key]), Number(r.n)]));
    const tasks = cfg.counters.includes('tasks') ? by(await q(`SELECT opportunity_id AS k, COUNT(*) AS n FROM crm_tasks WHERE workspace_id=? AND project_id=? AND completed_at IS NULL AND opportunity_id IN (${ph}) GROUP BY opportunity_id`, [scope.workspaceId, scope.projectId, ...ids])) : new Map();
    const notes = cfg.counters.includes('notes') ? by(await q(`SELECT opportunity_id AS k, COUNT(*) AS n FROM crm_notes WHERE workspace_id=? AND opportunity_id IN (${ph}) GROUP BY opportunity_id`, [scope.workspaceId, ...ids])) : new Map();
    const fls = cfg.counters.includes('files') ? by(await q(`SELECT opportunity_id AS k, COUNT(*) AS n FROM crm_opportunity_files WHERE workspace_id=? AND project_id=? AND opportunity_id IN (${ph}) GROUP BY opportunity_id`, [scope.workspaceId, scope.projectId, ...ids])) : new Map();
    const ctc = cfg.counters.includes('contacts') ? by(await q(`SELECT opportunity_id AS k, COUNT(*) AS n FROM crm_opportunity_contacts WHERE workspace_id=? AND project_id=? AND opportunity_id IN (${ph}) GROUP BY opportunity_id`, [scope.workspaceId, scope.projectId, ...ids])) : new Map();
    for (const d of items) counts[d.id] = { tasks: tasks.get(Number(d.id)) || 0, notes: notes.get(Number(d.id)) || 0, tags: (d.tags || []).length, files: fls.get(Number(d.id)) || 0, contacts: 1 + (ctc.get(Number(d.id)) || 0) };
  }
  for (const d of items) {
    const out = [];
    for (const key of cfg.fields) {
      let text = '';
      if (key.startsWith('cf:')) text = String((dealFields[d.id] || {})[key.slice(3)] ?? '');
      else if (key === 'contact') text = d.contact_name || '';
      else if (key === 'phone') text = d.contact_phone || '';
      else if (key === 'value') text = hideMoney ? '' : money(d.amount_cents);
      else if (key === 'status') text = d.status && d.status !== 'open' ? d.status : 'open';
      else if (key === 'owner') text = d.assignee_name || '';
      else if (key === 'source') text = d.contact_source || '';
      else if (key === 'lost_reason') text = d.lost_reason_name || '';
      else if (key === 'close') text = dayText(d.close_date);
      else if (key === 'created') text = dayText(d.created_at);
      else if (key === 'updated') text = dayText(d.updated_at);
      else if (key === 'stage_changed') text = dayText(d.stage_changed_at);
      else if (key === 'days_in_stage') text = String(daysSince(d.stage_changed_at));
      else if (key === 'days_idle') text = String(daysSince(d.last_activity_at));
      if (cfg.hide_empty && text === '') continue;
      out.push({ key, label: label.get(key) || key, text });
    }
    cells[d.id] = out;
  }
  return { cells, counts };
}
