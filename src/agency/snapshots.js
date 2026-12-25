// Snapshots (GHL-799, 802-806, 805; migration 304): export one project's CONFIGURATION and load it into another project.
//
// What goes in: pipelines + stages, custom fields, custom value labels (values are blanked), tag colours, lost reasons, task
// types, call dispositions, contact statuses, lead sources, message / email / contract templates, calendars, forms, workflows
// (as drafts). What never goes in, by construction: the export reads a FIXED allow-list of tables below, so contacts,
// companies, notes, messages, conversations, appointments, documents, invoices, payments, prices, estimate templates (their
// lines hold prices), reviews, users and every credential are not reachable. Inside workflow JSON, secret-looking keys and
// URLs carrying key parameters are blanked and reported.
//
// Loading is additive: a row whose natural key already exists in the target is skipped, never overwritten. Tokens (form,
// calendar) are generated fresh. Workflows arrive as drafts. People (owner_user_id, assignee_id, created_by) are dropped.
import crypto from 'node:crypto';
import { q, one, getPool } from '../db.js';
import { fail, sha256, randomToken, positiveInt, cleanText } from './util.js';
import { ownSub } from './core.js';
import { config } from '../config.js';
import { serverSecret } from '../auth.js';
import { stripCustomHeaders, clearOwnUrl } from '../crm/workflow-w43.js';
import { stripNotes } from '../crm/workflow-w44.js'; // W4.4: team notes never leave or come into a workspace by a snapshot // W4.3: webhook request fields never leave or come in

// GHL parity lane D D-A1-098: dashboards travel in a snapshot only with CRM_DASH_COPY (read when the app starts); with the flag off
// the list is the one before. A dashboard carries its layout, settings, notes and access by role, never any record.
export const SECTIONS = ['pipelines', 'fields', 'templates', 'calendars', 'forms', 'workflows', 'social', 'ads', ...(config.crm.dashCopy ? ['dashboards'] : [])];
export const SECTION_LABELS = { pipelines: 'Pipelines and stages', fields: 'Fields, tags and lists', templates: 'Message, email and contract templates', calendars: 'Calendars', forms: 'Forms and surveys', workflows: 'Workflows (as drafts)', social: 'Social planner setup (queues, recurring posts, post templates, hashtag groups; never published posts or account tokens)', ads: 'Ad campaigns (drafts only: the spec, never platform ids, status or credentials)', dashboards: 'Dashboards (layout and settings; no records, notes, text boxes or typed filter values)' };
const MAX_PAYLOAD_BYTES = 6 * 1024 * 1024;

// Columns never copied from one project to another, whatever the table.
const NEVER_COPY = new Set(['id', 'workspace_id', 'project_id', 'created_at', 'updated_at', 'created_by', 'owner_user_id', 'external_source', 'external_id', 'published_version_id', 'revision', 'last_used_at', 'use_count', 'source_document_id', 'archived_at', 'token', 'booking_secret', 'pipeline_id', 'stage_id']);

// [table, natural key columns, section, extra columns that are always dropped]
const FLAT = {
  fields: [
    ['crm_custom_fields', ['object_type', 'field_key']],
    ['crm_custom_values', ['value_key'], ['value_text']],
    ['crm_tag_colors', ['tag']],
    ['crm_lost_reasons', ['name']],
    ['crm_task_types', ['name']],
    ['crm_call_dispositions', ['label']],
    ['crm_contact_statuses', ['status_key']],
    ['crm_lead_sources', ['name']],
  ],
  templates: [
    ['crm_message_templates', ['name', 'channel']],
    ['crm_email_templates', ['name']],
    ['crm_contract_templates', ['name']],
    ['crm_whatsapp_templates', ['name', 'language'], ['remote_id', 'status', 'synced_at', 'submitted_at', 'cloned_from', 'rejected_reason']], // W2.4 D-A2-129: definitions only; they load as drafts to submit to Meta from the new project
  ],
  calendars: [['crm_calendars', ['name']]],
  // D-A5-019 (Batch S): the planner's SETUP travels — queues, recurring definitions, Library templates and hashtag
  // groups. Published/scheduled posts and social account connections (tokens) are never in a snapshot, by the same
  // allow-list construction as every other section.
  social: [
    ['social_queues', ['name']],
    ['social_recurrences', ['body', 'channels', 'freq'], ['last_run_at', 'last_run']],
    ['social_post_templates', ['name']],
    ['social_hashtag_groups', ['name']],
  ],
  // D-A5-047 (Batch T): ad campaign drafts travel as specs. external_ids, the error and the status never do —
  // a loaded campaign is a fresh draft in the new project (the column default), never a submitted one.
  ads: [
    ['ad_campaigns', ['name'], ['external_ids', 'error', 'status']],
  ],
};

const colCache = new Map();
async function columnsOf(db, table) {
  if (colCache.has(table)) return colCache.get(table);
  const [rows] = await db.query('SELECT COLUMN_NAME AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?', [table]);
  const cols = new Set(rows.map((r) => r.c));
  colCache.set(table, cols);
  return cols;
}

const plain = (v) => (v instanceof Date ? v.toISOString() : Buffer.isBuffer(v) ? v.toString('utf8') : v);

async function readRows(db, table, ws, project, keyCols, drop = []) {
  const cols = await columnsOf(db, table);
  if (!cols.size) return [];
  const archived = cols.has('archived_at') ? ' AND archived_at IS NULL' : '';
  const [rows] = await db.query(`SELECT * FROM \`${table}\` WHERE workspace_id = ? AND project_id = ?${archived} ORDER BY ${keyCols.map((c) => `\`${c}\``).join(', ')} LIMIT 2000`, [ws, project]);
  return rows.map((r) => {
    const out = {};
    for (const [k, v] of Object.entries(r)) {
      if (NEVER_COPY.has(k) || drop.includes(k)) continue;
      out[k] = plain(v);
    }
    for (const d of drop) if (cols.has(d) && /value_text/.test(d)) out[d] = ''; // custom values keep their label, not the value
    return out;
  });
}

// ---------------------------------------------------------------------------------------------------------- workflow JSON
const SECRET_KEY = /(secret|token|authorization|password|passwd|api[_-]?key|bearer|signature)/i;
const SECRET_URL = /[?&](token|key|secret|sig|signature|auth|password|apikey|api_key|access_token)=/i;
const REF_KEYS = { pipeline_id: 'pipeline', stage_id: 'stage', from_stage_id: 'stage', to_stage_id: 'stage', form_id: 'form', calendar_id: 'calendar' };

/** Export direction: ids become symbolic names, people ids are dropped, secrets are blanked. Returns the rewritten value. */
export function exportWorkflowJson(value, names, report) {
  if (Array.isArray(value)) return value.map((v) => exportWorkflowJson(v, names, report));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY.test(k) && v !== null && v !== '' && typeof v !== 'object') { out[k] = ''; report.redacted++; continue; }
      // A webhook step's custom headers are the owner's secrets: the value leaves, the step is marked for the headers to be typed again.
      if (k === 'headers' && typeof v === 'string' && v.trim()) { out[k] = ''; out.headers_pending = 'yes'; report.redacted++; continue; }
      if (REF_KEYS[k] && (typeof v === 'number' || /^\d+$/.test(String(v)))) {
        const name = names[REF_KEYS[k]]?.get(Number(v));
        if (name) out[k] = `@${REF_KEYS[k]}:${name}`; else { out[k] = null; report.dropped++; }
        continue;
      }
      if (/_id$/.test(k) && (typeof v === 'number' || /^\d+$/.test(String(v))) && !/^(step_id|wait_step_id|branch_id|node_id|id)$/.test(k)) { out[k] = null; report.dropped++; continue; }
      if (typeof v === 'string' && /^https?:\/\//i.test(v) && SECRET_URL.test(v)) { out[k] = ''; report.redacted++; continue; }
      out[k] = exportWorkflowJson(v, names, report);
    }
    return out;
  }
  return value;
}

/** Import direction: symbolic names resolve to this project's ids; an unknown name becomes null and is reported. */
export function importWorkflowJson(value, ids, report) {
  if (Array.isArray(value)) return value.map((v) => importWorkflowJson(v, ids, report));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = importWorkflowJson(v, ids, report);
    return out;
  }
  if (typeof value === 'string' && /^@(pipeline|stage|form|calendar):/.test(value)) {
    const kind = value.slice(1, value.indexOf(':'));
    const id = ids[kind]?.get(value.slice(value.indexOf(':') + 1));
    if (id == null) { report.unresolved++; return null; }
    return id;
  }
  return value;
}

// ---------------------------------------------------------------------------------------------------------- export
function parseSections(input, { fallbackAll = true } = {}) {
  const list = (Array.isArray(input) ? input : String(input || '').split(',')).map((s) => String(s).trim()).filter(Boolean);
  const out = [...new Set(list)];
  if (!out.length) return fallbackAll ? [...SECTIONS] : [];
  const bad = out.find((s) => !SECTIONS.includes(s));
  if (bad) fail(400, `Unknown section "${bad}".`);
  return SECTIONS.filter((s) => out.includes(s));
}
export { parseSections };

async function namesFor(db, ws, project) {
  const [pipes] = await db.query('SELECT id, name FROM crm_pipelines WHERE workspace_id = ? AND project_id = ?', [ws, project]);
  const [stages] = await db.query('SELECT s.id, s.name, p.name AS pipeline FROM crm_stages s JOIN crm_pipelines p ON p.id = s.pipeline_id AND p.workspace_id = s.workspace_id WHERE s.workspace_id = ? AND p.project_id = ?', [ws, project]);
  const [forms] = await db.query('SELECT id, title FROM crm_forms WHERE workspace_id = ? AND project_id = ?', [ws, project]);
  const [cals] = await db.query('SELECT id, name FROM crm_calendars WHERE workspace_id = ? AND project_id = ?', [ws, project]);
  return {
    pipeline: new Map(pipes.map((r) => [Number(r.id), r.name])),
    stage: new Map(stages.map((r) => [Number(r.id), `${r.pipeline}/${r.name}`])),
    form: new Map(forms.map((r) => [Number(r.id), r.title])),
    calendar: new Map(cals.map((r) => [Number(r.id), r.name])),
  };
}

export async function buildPayload(workspaceId, projectId, sectionsInput) {
  const ws = Number(workspaceId); const project = Number(projectId);
  const sections = parseSections(sectionsInput);
  const db = getPool();
  const owned = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [project, ws]);
  if (!owned) fail(404, 'Project not found.', 'not_found');
  const names = await namesFor(db, ws, project);
  const out = {};
  const counts = {};
  if (sections.includes('pipelines')) {
    const pipes = await readRows(db, 'crm_pipelines', ws, project, ['name']);
    const [stageRows] = await db.query('SELECT s.name, s.position, s.kind, s.journey_step, p.name AS pipeline FROM crm_stages s JOIN crm_pipelines p ON p.id = s.pipeline_id AND p.workspace_id = s.workspace_id WHERE s.workspace_id = ? AND p.project_id = ? ORDER BY s.position, s.id', [ws, project]).catch(async () => db.query('SELECT s.name, s.position, s.kind, p.name AS pipeline FROM crm_stages s JOIN crm_pipelines p ON p.id = s.pipeline_id AND p.workspace_id = s.workspace_id WHERE s.workspace_id = ? AND p.project_id = ? ORDER BY s.position, s.id', [ws, project]));
    out.pipelines = pipes.map((p) => ({ ...p, stages: stageRows.filter((s) => s.pipeline === p.name).map(({ pipeline, ...s }) => s) }));
    counts.pipelines = out.pipelines.length; counts.stages = stageRows.length;
  }
  for (const section of ['fields', 'templates', 'calendars', 'social', 'ads']) {
    if (!sections.includes(section)) continue;
    out[section] = {};
    for (const [table, key, drop] of FLAT[section]) {
      const rows = await readRows(db, table, ws, project, key, drop || []);
      out[section][table] = rows; counts[table] = rows.length;
    }
  }
  if (sections.includes('forms')) {
    const [rows] = await db.query('SELECT * FROM crm_forms WHERE workspace_id = ? AND project_id = ? ORDER BY title LIMIT 500', [ws, project]);
    out.forms = rows.map((r) => {
      const o = {};
      for (const [k, v] of Object.entries(r)) if (!NEVER_COPY.has(k)) o[k] = plain(v);
      o._stage = names.stage.get(Number(r.stage_id)) || null;
      return o;
    });
    counts.forms = out.forms.length;
  }
  const report = { redacted: 0, dropped: 0 };
  if (sections.includes('workflows')) {
    const [rows] = await db.query('SELECT name, folder, trigger_type, allow_reentry, canvas_layout, draft_definition FROM crm_workflows WHERE workspace_id = ? AND project_id = ? ORDER BY name LIMIT 500', [ws, project]);
    out.workflows = rows.map((r) => {
      let def; try { def = JSON.parse(r.draft_definition); } catch { def = null; }
      return { name: r.name, folder: r.folder, trigger_type: r.trigger_type, allow_reentry: r.allow_reentry, canvas_layout: r.canvas_layout, definition: def === null ? null : exportWorkflowJson(stripCustomHeaders(stripNotes(def)), names, report) };
    }).filter((w) => w.definition !== null);
    counts.workflows = out.workflows.length;
  }
  if (sections.includes('dashboards')) { // lane D D-A1-098 (only listed in SECTIONS with CRM_DASH_COPY)
    const DC = await import('../crm/dashboard-copy.js');
    out.dashboards = await DC.snapshotBundles(db, ws, project);
    for (const b of out.dashboards) { // an image or embed address carrying a key parameter stays behind, like a workflow URL
      report.redacted += DC.stripTeamText(b); // sticky notes, text boxes and typed filter values are team notes: they never leave the workspace
      const keep = b.elements.filter((e) => !(typeof e.config?.url === 'string' && SECRET_URL.test(e.config.url)));
      report.redacted += b.elements.length - keep.length;
      const gone = new Set(b.elements.filter((e) => !keep.includes(e)).map((e) => e.key));
      b.elements = keep; b.widgets = b.widgets.filter((k) => !gone.has(k));
    }
    counts.dashboards = out.dashboards.length;
  }
  const payload = { format: 'rankhub-snapshot', version: 1, exported_at: new Date().toISOString(), sections: out };
  const text = JSON.stringify(payload);
  if (Buffer.byteLength(text) > MAX_PAYLOAD_BYTES) fail(413, 'This configuration is too large for one snapshot. Pick fewer sections.');
  return { payload, text, sections, counts, report };
}

// ---------------------------------------------------------------------------------------------------------- version history (W10.3 D-A6-054)
// Flag CRM_AGENCY_SNAPSHOT_HISTORY. Each saved version stores only an index: item name -> short hash of its content. What a
// version added, removed or changed is worked out from two indexes, so no item content is kept twice. With the flag off nothing
// here runs and no query changes.
export const historyOn = () => config.crm.agencySnapshotHistory === true;

const itemHash = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 12);
/** The index of one payload: section -> { item key -> short hash }. Keys are names and table keys, never values. */
export function itemIndex(sections) {
  const out = {};
  for (const [sec, val] of Object.entries(sections || {})) {
    const idx = {};
    if (sec === 'pipelines') for (const p of val) idx[`pipeline:${p.name}`] = itemHash(p);
    else if (sec === 'forms') for (const f of val) idx[`form:${f.title || f.name || ''}`] = itemHash(f);
    else if (sec === 'workflows') for (const w of val) idx[`workflow:${w.name}`] = itemHash(w);
    else if (sec === 'dashboards') for (const d of val) idx[`dashboard:${d.name}`] = itemHash(d); // lane D D-A1-098
    else for (const [table, keyCols] of FLAT[sec] || []) for (const r of val[table] || []) idx[`${table}:${keyCols.map((c) => r[c]).join('|')}`] = itemHash(r);
    out[sec] = idx;
  }
  return out;
}
/** What changed between two indexes: keys added, removed, and changed (present in both, different content). */
export function diffIndex(prev, next) {
  const added = {}; const removed = {}; const changed = {};
  for (const sec of new Set([...Object.keys(prev || {}), ...Object.keys(next || {})])) {
    const a = prev?.[sec] || {}; const b = next?.[sec] || {};
    const add = Object.keys(b).filter((k) => !(k in a));
    const rem = Object.keys(a).filter((k) => !(k in b));
    const chg = Object.keys(b).filter((k) => k in a && a[k] !== b[k]);
    if (add.length) added[sec] = add;
    if (rem.length) removed[sec] = rem;
    if (chg.length) changed[sec] = chg;
  }
  return { added, removed, changed };
}
// Keeps item detail for the first HISTORY_CAP versions of a snapshot. Past the cap a version is recorded as a summary row only
// (counts, no item index), so nothing already stored is deleted and the diff for it reads as unknown. Called under the snapshot
// row lock (refreshSnapshot) or on the new row (createSnapshot).
export const HISTORY_CAP = 200;
async function recordVersion(exec, agencyId, snapshotId, version, built, userId) {
  if (!historyOn()) return;
  const [[c]] = await exec.query('SELECT COUNT(*) AS n FROM agency_snapshot_versions WHERE workspace_id = ? AND snapshot_id = ? AND items IS NOT NULL', [Number(agencyId), Number(snapshotId)]);
  const detail = Number(c.n) < HISTORY_CAP;
  await exec.query('INSERT IGNORE INTO agency_snapshot_versions (workspace_id, snapshot_id, version, counts, items, created_by) VALUES (?,?,?,?,?,?)',
    [Number(agencyId), Number(snapshotId), Number(version), JSON.stringify(built.counts), detail ? JSON.stringify(itemIndex(built.payload.sections)) : null, userId || null]);
}
/** The history panel: each version with what it added, removed and changed, how many account loads ran it, and which
 *  account runs which version (the newest load per account and project). Every query names the agency's workspace. */
export async function snapshotVersions(agencyId, snapshotId, actor) {
  if (!(await snapshotAllowed(agencyId, actor, 'share')) && !(await snapshotAllowed(agencyId, actor, 'create'))) fail(403, 'You need the share or create permission for this snapshot to see its history.', 'forbidden');
  const snap = await ownSnapshot(agencyId, snapshotId);
  const ws = Number(agencyId);
  const rows = await q('SELECT version, counts, items, created_by, created_at FROM agency_snapshot_versions WHERE workspace_id = ? AND snapshot_id = ? ORDER BY version DESC LIMIT 50', [ws, snap.id]);
  const loads = await q('SELECT l.snapshot_version AS version, l.target_workspace_id AS workspace_id, l.target_project_id AS project_id, w.name AS name, l.created_at FROM agency_snapshot_loads l LEFT JOIN workspaces w ON w.id = l.target_workspace_id WHERE l.workspace_id = ? AND l.snapshot_id = ? ORDER BY l.id DESC LIMIT 500', [ws, snap.id]);
  const synced = {};
  const latest = new Map();
  for (const l of loads) {
    synced[l.version] = (synced[l.version] || 0) + 1;
    const key = `${l.workspace_id}:${l.project_id}`;
    if (!latest.has(key)) latest.set(key, { workspace_id: Number(l.workspace_id), project_id: Number(l.project_id), name: l.name || '', version: Number(l.version), loaded_at: l.created_at, behind: Number(l.version) < Number(snap.version) });
  }
  const versions = rows.map((r, i) => {
    const prev = rows[i + 1];
    const next = JSON.parse(r.items || '{}');
    let diff = null; // null: not recorded in detail (before the flag, or past the cap)
    if (r.items == null) diff = null;
    else if (Number(r.version) === 1) diff = diffIndex({}, next);
    else if (prev && prev.items != null && Number(prev.version) === Number(r.version) - 1) diff = diffIndex(JSON.parse(prev.items), next);
    return { version: Number(r.version), counts: JSON.parse(r.counts || '{}'), created_at: r.created_at, created_by: r.created_by, diff, synced: synced[r.version] || 0 };
  });
  return { current: Number(snap.version), versions, targets: [...latest.values()] };
}

// ---------------------------------------------------------------------------------------------------------- load
async function exists(conn, table, ws, project, keyCols, row) {
  const [r] = await conn.query(`SELECT 1 AS x FROM \`${table}\` WHERE workspace_id = ? AND project_id = ? AND ${keyCols.map((c) => `\`${c}\` = ?`).join(' AND ')} LIMIT 1`, [ws, project, ...keyCols.map((c) => row[c] ?? '')]);
  return r.length > 0;
}

async function insertRow(conn, table, ws, project, row, extra = {}) {
  const cols = await columnsOf(conn, table);
  const names = ['workspace_id']; const vals = [ws];
  if (cols.has('project_id')) { names.push('project_id'); vals.push(project); } // crm_stages is scoped through its pipeline
  for (const [k, v] of Object.entries({ ...row, ...extra })) {
    if (!cols.has(k) || k.startsWith('_') || (NEVER_COPY.has(k) && !(k in extra))) continue;
    names.push(k);
    vals.push(v !== null && typeof v === 'object' ? JSON.stringify(v) : v);
  }
  const [r] = await conn.query(`INSERT INTO \`${table}\` (${names.map((n) => `\`${n}\``).join(',')}) VALUES (${names.map(() => '?').join(',')})`, vals);
  return r.insertId;
}

async function idMaps(conn, ws, project) {
  const names = await (async () => {
    const [pipes] = await conn.query('SELECT id, name FROM crm_pipelines WHERE workspace_id = ? AND project_id = ?', [ws, project]);
    const [stages] = await conn.query('SELECT s.id, s.name, p.name AS pipeline FROM crm_stages s JOIN crm_pipelines p ON p.id = s.pipeline_id AND p.workspace_id = s.workspace_id WHERE s.workspace_id = ? AND p.project_id = ?', [ws, project]);
    const [forms] = await conn.query('SELECT id, title FROM crm_forms WHERE workspace_id = ? AND project_id = ?', [ws, project]);
    const [cals] = await conn.query('SELECT id, name FROM crm_calendars WHERE workspace_id = ? AND project_id = ?', [ws, project]);
    return { pipes, stages, forms, cals };
  })();
  return {
    pipeline: new Map(names.pipes.map((r) => [r.name, Number(r.id)])),
    stage: new Map(names.stages.map((r) => [`${r.pipeline}/${r.name}`, Number(r.id)])),
    form: new Map(names.forms.map((r) => [r.title, Number(r.id)])),
    calendar: new Map(names.cals.map((r) => [r.name, Number(r.id)])),
  };
}

/** Applies a stored payload to a project in ONE transaction. Additive; returns what was created and skipped. */
export async function applyPayload(payload, { workspaceId, projectId, sections }) {
  if (!payload || payload.format !== 'rankhub-snapshot' || typeof payload.sections !== 'object') fail(400, 'This snapshot is not readable.');
  const ws = Number(workspaceId); const project = Number(projectId);
  const want = Array.isArray(sections) ? sections.filter((x) => SECTIONS.includes(x)) : parseSections(sections);
  const have = payload.sections;
  const created = {}; const skipped = {}; const warnings = [];
  const bump = (m, k) => { m[k] = (m[k] || 0) + 1; };
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const target = await conn.query('SELECT id FROM projects WHERE id = ? AND workspace_id = ? FOR UPDATE', [project, ws]);
    if (!target[0][0]) fail(404, 'Project not found.', 'not_found');

    if (want.includes('pipelines') && Array.isArray(have.pipelines)) {
      for (const p of have.pipelines) {
        if (!p?.name) continue;
        let [rows] = await conn.query('SELECT id FROM crm_pipelines WHERE workspace_id = ? AND project_id = ? AND name = ? LIMIT 1', [ws, project, p.name]);
        let pipeId;
        if (rows[0]) { pipeId = rows[0].id; bump(skipped, 'crm_pipelines'); }
        else {
          const { stages, ...row } = p;
          // A snapshot never makes the new pipeline the default over an existing one.
          const [def] = await conn.query('SELECT id FROM crm_pipelines WHERE workspace_id = ? AND project_id = ? AND is_default = 1 LIMIT 1', [ws, project]);
          pipeId = await insertRow(conn, 'crm_pipelines', ws, project, { ...row, is_default: def[0] ? 0 : row.is_default ? 1 : 0 });
          bump(created, 'crm_pipelines');
        }
        const [have2] = await conn.query('SELECT name FROM crm_stages WHERE workspace_id = ? AND pipeline_id = ?', [ws, pipeId]);
        const seen = new Set(have2.map((s) => s.name));
        let pos = have2.length;
        for (const s of p.stages || []) {
          if (!s?.name || seen.has(s.name)) { bump(skipped, 'crm_stages'); continue; }
          await insertRow(conn, 'crm_stages', ws, project, { ...s, position: Number(s.position ?? pos) }, { pipeline_id: pipeId });
          seen.add(s.name); pos++; bump(created, 'crm_stages');
        }
      }
    }
    for (const section of ['fields', 'templates', 'calendars', 'social', 'ads']) {
      if (!want.includes(section) || !have[section]) continue;
      for (const [table, key] of FLAT[section]) {
        for (const row of have[section][table] || []) {
          if (key.some((c) => row[c] === undefined || row[c] === null || row[c] === '')) continue;
          if (await exists(conn, table, ws, project, key, row)) { bump(skipped, table); continue; }
          const extra = table === 'crm_calendars' ? { token: crypto.randomBytes(16).toString('hex'), booking_secret: crypto.randomBytes(32).toString('hex') } : {};
          if (table === 'crm_whatsapp_templates') { // never approved here until Meta approves it for this business; a tracked-link button points at a link of the OLD project, so it is dropped
            Object.assign(extra, { status: 'draft', remote_id: '' });
            try {
              const spec = row.spec_json ? JSON.parse(row.spec_json) : null;
              if (spec && Array.isArray(spec.buttons) && spec.buttons.some((b) => b.type === 'trigger_link')) {
                spec.buttons = spec.buttons.filter((b) => b.type !== 'trigger_link');
                extra.spec_json = JSON.stringify(spec);
                warnings.push(`WhatsApp template "${row.name}": its tracked-link button was left out (trigger links are not in a snapshot). Add one again before submitting it.`);
              }
            } catch { /* an unreadable spec loads as it is */ }
          }
          await insertRow(conn, table, ws, project, row, extra);
          bump(created, table);
        }
      }
    }
    let maps = await idMaps(conn, ws, project);
    if (want.includes('forms') && Array.isArray(have.forms)) {
      for (const f of have.forms) {
        if (!f?.title) continue;
        if (await exists(conn, 'crm_forms', ws, project, ['title'], f)) { bump(skipped, 'crm_forms'); continue; }
        const stageId = maps.stage.get(f._stage);
        if (!stageId) { warnings.push(`Form "${f.title}" skipped: its stage "${f._stage || 'unknown'}" is not in this project. Load the pipelines section too.`); bump(skipped, 'crm_forms'); continue; }
        await insertRow(conn, 'crm_forms', ws, project, f, { token: crypto.randomBytes(32).toString('hex'), stage_id: stageId });
        bump(created, 'crm_forms');
      }
      maps = await idMaps(conn, ws, project);
    }
    if (want.includes('workflows') && Array.isArray(have.workflows)) {
      for (const w of have.workflows) {
        if (!w?.name || !w.definition) continue;
        const [dupe] = await conn.query('SELECT 1 AS x FROM crm_workflows WHERE workspace_id = ? AND project_id = ? AND name = ? AND folder = ? LIMIT 1', [ws, project, w.name, w.folder || '']);
        if (dupe[0]) { bump(skipped, 'crm_workflows'); continue; }
        const report = { unresolved: 0 };
        const def = clearOwnUrl(importWorkflowJson(stripNotes(w.definition), maps, report));
        if (report.unresolved) warnings.push(`Workflow "${w.name}": ${report.unresolved} reference${report.unresolved === 1 ? '' : 's'} to a pipeline, stage, form or calendar not in this project were cleared. Check it before publishing.`);
        await insertRow(conn, 'crm_workflows', ws, project, { name: w.name, folder: w.folder || '', trigger_type: w.trigger_type || '', allow_reentry: w.allow_reentry ? 1 : 0, canvas_layout: w.canvas_layout ?? null, status: 'draft', draft_definition: JSON.stringify(def) });
        bump(created, 'crm_workflows');
      }
    }
    if (want.includes('dashboards') && Array.isArray(have.dashboards)) { // lane D D-A1-098: additive, a dashboard whose name exists is skipped
      const r = await (await import('../crm/dashboard-copy.js')).loadSnapshotBundles(conn, ws, project, have.dashboards, { sameWorkspace: false });
      if (r.created) created.crm_dashboards = r.created;
      if (r.skipped) skipped.crm_dashboards = r.skipped;
      warnings.push(...r.warnings);
    }
    await conn.commit();
  } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally { conn.release(); }
  return { created, skipped, warnings };
}

// ---------------------------------------------------------------------------------------------------------- permissions
/** The owner can always; anyone else needs the flag the owner gave them (GHL-806). */
export async function snapshotAllowed(agencyId, user, what) {
  if (user.role === 'owner') return true;
  const col = { create: 'can_create', share: 'can_share', load: 'can_load' }[what];
  if (!col) return false;
  const row = await one(`SELECT ${col} AS ok FROM agency_snapshot_perms WHERE workspace_id = ? AND user_id = ?`, [Number(agencyId), user.id]);
  return !!(row && Number(row.ok));
}
export async function requireSnapshotPerm(agencyId, user, what) {
  if (!(await snapshotAllowed(agencyId, user, what))) fail(403, `You have not been given permission to ${what} snapshots. Ask the workspace owner.`, 'forbidden');
}
export async function listPerms(agencyId) {
  return q('SELECT u.id AS user_id, u.email, m.role, COALESCE(p.can_create, 0) AS can_create, COALESCE(p.can_share, 0) AS can_share, COALESCE(p.can_load, 0) AS can_load FROM workspace_members m JOIN users u ON u.id = m.user_id LEFT JOIN agency_snapshot_perms p ON p.user_id = m.user_id AND p.workspace_id = m.workspace_id WHERE m.workspace_id = ? AND u.deactivated_at IS NULL ORDER BY u.email LIMIT 200', [Number(agencyId)]);
}
export async function setPerms(agencyId, userId, flags) {
  const uid = positiveInt(userId, 'User');
  const member = await one('SELECT 1 AS x FROM workspace_members WHERE workspace_id = ? AND user_id = ?', [Number(agencyId), uid]);
  if (!member) fail(404, 'That person is not on the agency team.', 'not_found');
  const f = (v) => (v === true || v === '1' || v === 1 ? 1 : 0);
  await q('INSERT INTO agency_snapshot_perms (workspace_id, user_id, can_create, can_share, can_load) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE can_create = VALUES(can_create), can_share = VALUES(can_share), can_load = VALUES(can_load)', [Number(agencyId), uid, f(flags.can_create), f(flags.can_share), f(flags.can_load)]);
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------------------- snapshots
export async function listSnapshots(agencyId) {
  return q('SELECT id, name, description, version, sections, counts, source_workspace_id, source_project_id, created_at, updated_at FROM agency_snapshots WHERE workspace_id = ? ORDER BY id DESC LIMIT 200', [Number(agencyId)]);
}
export async function ownSnapshot(agencyId, snapshotId, { withPayload = false } = {}) {
  const row = await one(`SELECT id, workspace_id, name, description, version, sections, counts, source_workspace_id, source_project_id${withPayload ? ', payload' : ''} FROM agency_snapshots WHERE id = ? AND workspace_id = ?`, [positiveInt(snapshotId, 'Snapshot'), Number(agencyId)]);
  if (!row) fail(404, 'Snapshot not found.', 'not_found');
  return row;
}

/** Creates a snapshot from a project of THIS agency's own workspace or of one of its sub-accounts. */
export async function createSnapshot(agency, actor, { name, description, source_workspace_id, project_id, sections }) {
  await requireSnapshotPerm(agency.id, actor, 'create');
  const sourceWs = source_workspace_id ? Number(source_workspace_id) : agency.id;
  if (sourceWs !== agency.id) await ownSub(agency.id, sourceWs);
  const built = await buildPayload(sourceWs, positiveInt(project_id, 'Project'), sections);
  const r = await q('INSERT INTO agency_snapshots (workspace_id, name, description, source_workspace_id, source_project_id, sections, counts, payload, created_by) VALUES (?,?,?,?,?,?,?,?,?)',
    [agency.id, cleanText(name, 120, { required: true, label: 'Name' }), cleanText(description, 500), sourceWs, Number(project_id), built.sections.join(','), JSON.stringify({ ...built.counts, redacted: built.report.redacted, dropped_refs: built.report.dropped }), built.text, actor.id]);
  await recordVersion(getPool(), agency.id, r.insertId, 1, built, actor.id);
  return { id: r.insertId, counts: built.counts, redacted: built.report.redacted, dropped_refs: built.report.dropped };
}

/** Re-reads the source project and stores it as the next version. Earlier targets keep what they loaded until pushed. */
export async function refreshSnapshot(agency, actor, snapshotId) {
  await requireSnapshotPerm(agency.id, actor, 'create');
  const snap = await ownSnapshot(agency.id, snapshotId);
  if (!snap.source_workspace_id || !snap.source_project_id) fail(409, 'This snapshot has no source project to refresh from.', 'conflict');
  if (Number(snap.source_workspace_id) !== agency.id) await ownSub(agency.id, snap.source_workspace_id);
  // A section stored while its flag was on (dashboards) is skipped now that the flag is off, so the rest still refreshes.
  const keepSections = String(snap.sections).split(',').filter((x) => SECTIONS.includes(x));
  if (!keepSections.length) fail(409, 'None of the sections of this snapshot is available any more.', 'conflict');
  const built = await buildPayload(snap.source_workspace_id, snap.source_project_id, keepSections);
  // The version number is read under a row lock in the same transaction that writes the payload and the history row, so two
  // refreshes at once get two versions, one after the other.
  const conn = await getPool().getConnection();
  let next;
  try {
    await conn.beginTransaction();
    const [[locked]] = await conn.query('SELECT version FROM agency_snapshots WHERE id = ? AND workspace_id = ? FOR UPDATE', [snap.id, agency.id]);
    if (!locked) fail(404, 'Snapshot not found.', 'not_found');
    next = Number(locked.version) + 1;
    await conn.query('UPDATE agency_snapshots SET payload = ?, counts = ?, version = ? WHERE id = ? AND workspace_id = ?', [built.text, JSON.stringify({ ...built.counts, redacted: built.report.redacted, dropped_refs: built.report.dropped }), next, snap.id, agency.id]);
    await recordVersion(conn, agency.id, snap.id, next, built, actor.id);
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally { conn.release(); }
  return { id: snap.id, version: next, counts: built.counts };
}

export async function deleteSnapshot(agency, actor, snapshotId) {
  await requireSnapshotPerm(agency.id, actor, 'create');
  const snap = await ownSnapshot(agency.id, snapshotId);
  await q('UPDATE agency_snapshot_links SET revoked_at = NOW() WHERE snapshot_id = ? AND workspace_id = ? AND revoked_at IS NULL', [snap.id, agency.id]);
  await q('DELETE FROM agency_snapshots WHERE id = ? AND workspace_id = ?', [snap.id, agency.id]);
  return { ok: true };
}

async function logLoad(agency, snap, target, via, sections, result, userId) {
  await q('INSERT INTO agency_snapshot_loads (workspace_id, snapshot_id, snapshot_version, target_workspace_id, target_project_id, via, sections, result, loaded_by) VALUES (?,?,?,?,?,?,?,?,?)',
    [agency.id, snap.id, snap.version, target.workspaceId, target.projectId, via, sections.join(','), JSON.stringify(result).slice(0, 60000), userId || null]);
}

/** Loads a snapshot into a project of the agency's own workspace or of one of its sub-accounts. */
export async function loadSnapshot(agency, actor, snapshotId, target, { via = 'agency', sections } = {}) {
  await requireSnapshotPerm(agency.id, actor, 'load');
  const snap = await ownSnapshot(agency.id, snapshotId, { withPayload: true });
  const tws = Number(target.workspaceId);
  if (tws !== agency.id) await ownSub(agency.id, tws);
  const proj = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [positiveInt(target.projectId, 'Project'), tws]);
  if (!proj) fail(404, 'Project not found.', 'not_found');
  const use = sections ? parseSections(sections).filter((s) => String(snap.sections).split(',').includes(s)) : String(snap.sections).split(',').filter(Boolean);
  if (!use.length) fail(400, 'This snapshot has none of the sections you picked.');
  const result = await applyPayload(JSON.parse(snap.payload), { workspaceId: tws, projectId: proj.id, sections: use });
  await logLoad(agency, snap, { workspaceId: tws, projectId: proj.id }, via, use, result, actor.id);
  return { ok: true, ...result };
}

/** Pushes the current version to every account that loaded this snapshot before. Additive, so nothing they changed is lost. */
export async function pushUpdate(agency, actor, snapshotId) {
  await requireSnapshotPerm(agency.id, actor, 'load');
  const snap = await ownSnapshot(agency.id, snapshotId, { withPayload: true });
  const targets = await q("SELECT DISTINCT l.target_workspace_id AS ws, l.target_project_id AS project FROM agency_snapshot_loads l JOIN workspaces w ON w.id = l.target_workspace_id AND (w.parent_workspace_id = ? OR w.id = ?) WHERE l.snapshot_id = ? AND l.workspace_id = ? AND l.via = 'agency'", [agency.id, agency.id, snap.id, agency.id]);
  const out = [];
  for (const t of targets) {
    const stillThere = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [t.project, t.ws]);
    if (!stillThere) { out.push({ workspace_id: t.ws, ok: false, error: 'Project no longer exists.' }); continue; }
    try {
      const result = await applyPayload(JSON.parse(snap.payload), { workspaceId: t.ws, projectId: t.project, sections: String(snap.sections).split(',').filter(Boolean) });
      await logLoad(agency, snap, { workspaceId: t.ws, projectId: t.project }, 'agency', String(snap.sections).split(','), result, actor.id);
      out.push({ workspace_id: t.ws, ok: true, created: result.created });
    } catch (e) { out.push({ workspace_id: t.ws, ok: false, error: e.message }); }
  }
  return { version: snap.version, targets: out };
}

export async function listLoads(agencyId, snapshotId) {
  return q('SELECT l.id, l.snapshot_version, l.target_workspace_id, w.name AS target_name, l.via, l.sections, l.created_at FROM agency_snapshot_loads l LEFT JOIN workspaces w ON w.id = l.target_workspace_id WHERE l.workspace_id = ? AND l.snapshot_id = ? ORDER BY l.id DESC LIMIT 100', [Number(agencyId), positiveInt(snapshotId, 'Snapshot')]);
}

// ---------------------------------------------------------------------------------------------------------- share links
// GHL-803 (flag CRM_AGENCY_LINK_TYPES): who a link is for. anyone = the link as it always was; email = only the signed-in
// address given here may load it (stored as a hash, nothing is sent); agency = only into the agency's own account;
// sub_account = only into one of the agency's sub-accounts. The flag off means every link is anyone.
export const LINK_AUDIENCES = ['anyone', 'email', 'agency', 'sub_account'];
export const linkTypesOn = () => config.crm.agencyLinkTypes === true;
const normEmail = (v) => String(v ?? '').trim().toLowerCase();
// A one-email link keeps a keyed hash of the address (HMAC with the server secret), so a copy of the database alone cannot be
// used to test guessed addresses.
const emailKey = (v) => crypto.createHmac('sha256', serverSecret()).update('snapshot-link-email:' + normEmail(v)).digest('hex');

export async function createLink(agency, actor, snapshotId, { sections, max_uses = 0, expires_days = 7, audience = 'anyone', email = '' } = {}) {
  await requireSnapshotPerm(agency.id, actor, 'share');
  const snap = await ownSnapshot(agency.id, snapshotId);
  const have = String(snap.sections).split(',').filter((x) => SECTIONS.includes(x));
  const use = sections ? parseSections(sections).filter((s) => have.includes(s)) : have;
  if (!use.length) fail(400, 'Pick at least one section this snapshot contains.');
  const days = Math.max(1, Math.min(90, Number(expires_days) || 7));
  const max = Math.max(0, Math.min(1000, Number(max_uses) || 0));
  const token = randomToken(`rhs_${agency.id}.`, 32);
  if (linkTypesOn()) {
    const aud = String(audience || 'anyone');
    if (!LINK_AUDIENCES.includes(aud)) fail(400, 'Pick who the link is for: anyone, one email address, the agency account, or a sub-account.');
    let hash = null;
    if (aud === 'email') {
      const e = normEmail(email);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) || e.length > 190) fail(400, 'Enter the email address the link is for.');
      hash = emailKey(e);
    }
    const r = await q('INSERT INTO agency_snapshot_links (snapshot_id, workspace_id, token_hash, sections, max_uses, expires_at, created_by, audience, audience_hash) VALUES (?,?,?,?,?, DATE_ADD(NOW(), INTERVAL ? DAY), ?, ?, ?)', [snap.id, agency.id, sha256(token), use.join(','), max, days, actor.id, aud, hash]);
    return { id: r.insertId, token, sections: use, expires_days: days, max_uses: max, audience: aud };
  }
  const r = await q('INSERT INTO agency_snapshot_links (snapshot_id, workspace_id, token_hash, sections, max_uses, expires_at, created_by) VALUES (?,?,?,?,?, DATE_ADD(NOW(), INTERVAL ? DAY), ?)', [snap.id, agency.id, sha256(token), use.join(','), max, days, actor.id]);
  return { id: r.insertId, token, sections: use, expires_days: days, max_uses: max };
}
export async function listLinks(agencyId, snapshotId) {
  if (linkTypesOn()) return q('SELECT id, sections, max_uses, uses, expires_at, revoked_at, created_at, audience FROM agency_snapshot_links WHERE workspace_id = ? AND snapshot_id = ? ORDER BY id DESC LIMIT 50', [Number(agencyId), positiveInt(snapshotId, 'Snapshot')]);
  return q('SELECT id, sections, max_uses, uses, expires_at, revoked_at, created_at FROM agency_snapshot_links WHERE workspace_id = ? AND snapshot_id = ? ORDER BY id DESC LIMIT 50', [Number(agencyId), positiveInt(snapshotId, 'Snapshot')]);
}
export async function revokeLink(agency, actor, linkId) {
  await requireSnapshotPerm(agency.id, actor, 'share');
  const r = await q('UPDATE agency_snapshot_links SET revoked_at = NOW() WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL', [positiveInt(linkId, 'Link'), agency.id]);
  return { ok: r.affectedRows > 0 };
}

const TOKEN_RX = /^rhs_(\d{1,12})\.[A-Za-z0-9_-]{43}$/;
async function linkFor(token) {
  const m = TOKEN_RX.exec(String(token || ''));
  if (!m) return null;
  return one('SELECT l.id, l.snapshot_id, l.workspace_id, l.sections, l.max_uses, l.uses, l.expires_at, s.name, s.description, s.version, s.counts FROM agency_snapshot_links l JOIN agency_snapshots s ON s.id = l.snapshot_id AND s.workspace_id = l.workspace_id WHERE l.workspace_id = ? AND l.token_hash = ? AND l.revoked_at IS NULL AND (l.expires_at IS NULL OR l.expires_at > NOW()) AND (l.max_uses = 0 OR l.uses < l.max_uses)', [Number(m[1]), sha256(token)]);
}
/** What a signed-in person sees before loading: name, description, what is inside. Never the payload. */
export async function previewLink(token) {
  const l = await linkFor(token);
  if (!l) return null;
  const out = { name: l.name, description: l.description, version: l.version, sections: String(l.sections).split(',').filter((x) => SECTIONS.includes(x)), counts: l.counts ? JSON.parse(l.counts) : {} };
  if (linkTypesOn()) out.audience = (await audienceOf(l.id, l.workspace_id)).audience; // the type only, never the address
  return out;
}
async function audienceOf(linkId, agencyId) {
  return (await one('SELECT audience, audience_hash FROM agency_snapshot_links WHERE id = ? AND workspace_id = ?', [linkId, agencyId])) || { audience: 'anyone', audience_hash: null };
}
/** GHL-803: refuses a load the link's audience does not allow. Runs before the use count moves, so a refusal costs nothing. */
async function audienceAllows(l, auth) {
  const { audience, audience_hash: hash } = await audienceOf(l.id, l.workspace_id);
  if (audience === 'email') {
    if (!auth.user?.email_verified_at) fail(403, 'Verify your email address before you load this link. Open the verification email, then try again.', 'email_unverified');
    if (!hash || emailKey(auth.user?.email) !== hash) fail(403, 'This link is addressed to another email address.', 'forbidden');
  } else if (audience === 'agency') {
    if (Number(auth.workspace.id) !== Number(l.workspace_id)) fail(403, 'This link loads only into the agency account.', 'forbidden');
  } else if (audience === 'sub_account') {
    const sub = await one('SELECT id FROM workspaces WHERE id = ? AND parent_workspace_id = ?', [auth.workspace.id, l.workspace_id]);
    if (!sub) fail(403, 'This link loads only into a sub-account of the agency.', 'forbidden');
  }
}
/** A signed-in owner or admin loads a shared snapshot into one of THEIR OWN projects. Use count is taken atomically first. */
export async function redeemLink(token, auth, projectId) {
  if (!auth?.workspace || auth.kind !== 'session' || !['owner', 'admin'].includes(auth.user?.role)) fail(403, 'Sign in as an owner or admin to load a snapshot.', 'forbidden');
  const l = await linkFor(token);
  if (!l) fail(404, 'This link is not valid any more.', 'not_found');
  const proj = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [positiveInt(projectId, 'Project'), auth.workspace.id]);
  if (!proj) fail(404, 'Project not found.', 'not_found');
  await audienceAllows(l, auth); // always: a restriction set while the flag was on holds when the flag is off
  const take = await q('UPDATE agency_snapshot_links SET uses = uses + 1 WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW()) AND (max_uses = 0 OR uses < max_uses)', [l.id, l.workspace_id]);
  if (!take.affectedRows) fail(404, 'This link is not valid any more.', 'not_found');
  try {
    const snap = await one('SELECT id, workspace_id, version, sections, payload FROM agency_snapshots WHERE id = ? AND workspace_id = ?', [l.snapshot_id, l.workspace_id]);
    const result = await applyPayload(JSON.parse(snap.payload), { workspaceId: auth.workspace.id, projectId: proj.id, sections: String(l.sections).split(',').filter(Boolean) });
    await q('INSERT INTO agency_snapshot_loads (workspace_id, snapshot_id, snapshot_version, target_workspace_id, target_project_id, via, sections, result, loaded_by) VALUES (?,?,?,?,?,?,?,?,?)', [l.workspace_id, snap.id, snap.version, auth.workspace.id, proj.id, 'link', l.sections, JSON.stringify(result).slice(0, 60000), auth.user.id]);
    return { ok: true, ...result };
  } catch (e) {
    await q('UPDATE agency_snapshot_links SET uses = GREATEST(uses - 1, 0) WHERE id = ? AND workspace_id = ?', [l.id, l.workspace_id]);
    throw e;
  }
}
