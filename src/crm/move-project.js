// src/crm/move-project.js — "Move to project" (Marcos, 2026-11-25): move an Instant Estimator lead and everything tied to it to
// another project of the SAME workspace. Owner/admin (a manager) only, checked here against the users table (the route also
// checks). Never across workspaces. One transaction: any failure rolls every row back. Re-running on records that already
// moved is a no-op. previewMove() returns the same plan and writes nothing.
//
// What moves (project_id set to the target):
//   crm_contacts (revision + 1), crm_contact_profile, crm_contact_followers
//   crm_opportunities (onto the chosen stage of the target), crm_deal_followers, crm_opportunity_contacts
//   field_jobs (onto the target's default workflow, same status label; revision + 1), field_log, field_notices,
//   field_job_codes (a job's Job ID record, migration 585 — it belongs to the job and moves with it)
//   field_estimator_submissions, crm_tasks (and their subtasks), crm_task_assignees, crm_task_comments
//   field_estimators + field_estimator_events, only when the whole link moves (estimator_id seed)
// What follows without a write (no project column): crm_notes, crm_contact_tags, crm_contact_consents.
// What stays where it happened (history): crm_activity, crm_opportunity_stage_moves, crm_workflow_events, crm_engagement_log,
//   crm_tag_log, field_idempotency, crm_bulk_job_items, finished crm_workflow_runs.
// Anything else tied to these records (money, Books, documents, photos, proposals, appointments, conversations, an active
// workflow run...) BLOCKS the move with its table and row count: a person decides those, the move never guesses.
// A contact whose email (or external id) already exists in the target blocks too; the move never merges or deletes. A
// matching phone is only a warning. The move emits no workflow event and queues nothing (no email, SMS or reminder).
import { q, one } from '../db.js';
import { tx, fail, activity, idOf } from './store.js';
import { bumpSeq } from '../field/store.js';

export const moveHooks = { afterTable: null, beforeWrite: null }; // tests: throw from afterTable to prove the rollback; beforeWrite inserts a mid-move collision

const MOVED = new Set(['crm_contacts', 'crm_contact_profile', 'crm_contact_followers', 'crm_opportunities', 'crm_deal_followers', 'crm_opportunity_contacts',
  'field_jobs', 'field_log', 'field_notices', 'field_job_codes', 'field_estimator_submissions', 'crm_tasks', 'crm_task_assignees', 'crm_task_comments', 'field_estimators', 'field_estimator_events']);
const FOLLOWS = new Set(['crm_notes', 'crm_contact_tags', 'crm_contact_consents']);
const HISTORY = new Set(['crm_activity', 'crm_opportunity_stage_moves', 'crm_workflow_events', 'crm_engagement_log', 'crm_tag_log', 'field_idempotency', 'crm_bulk_job_items']);
const LINK_COLS = { contact_id: 'contacts', related_contact_id: 'contacts', owner_contact_id: 'contacts', adjuster_contact_id: 'contacts', provider_contact_id: 'contacts', agent_contact_id: 'contacts', to_contact_id: 'contacts', opportunity_id: 'opportunities', deal_id: 'opportunities', job_id: 'jobs', field_job_id: 'jobs', task_id: 'tasks', parent_task_id: 'tasks' };
// Per-project references a moved row may carry. A set value would point into the old project, so it blocks.
const REFS = {
  crm_contacts: ['company_id', 'location_id'],
  crm_opportunities: ['lost_reason_id', 'property_id'],
  field_jobs: ['location_id', 'property_id', 'unit_id', 'subcontractor_member_id', 'cover_photo_id'],
  crm_tasks: ['task_type_id', 'series_id', 'company_id', 'photo_id'],
};

const list = (v) => [].concat(v ?? []).flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean);
const ids = (v, label) => [...new Set(list(v).map((x) => idOf(x, label)))];
const sorted = (s) => [...s].map(Number).sort((a, b) => a - b);
const digits = (p) => String(p || '').replace(/\D/g, '').slice(-10);
const emailKey = (e) => String(e || '').trim().toLowerCase(); // same TRIM+LOWER as src/crm/contact-dupes.js (lower()); JS trim, not MySQL TRIM (which is only 0x20)
const forUpdate = (lock) => (lock ? ' FOR UPDATE' : '');
function duplicateEmailMessage(contact, dup, targetName) {
  return `Contact ${contact.id}'s email already belongs to contact ${dup.id} (${dup.name}) in ${targetName}. Merge or change one by hand first; the move never merges or deletes.`;
}

// A manager is an owner or admin of the workspace, read from the database (a scope's role is never trusted). A call with no
// person behind it is refused: a move is always somebody's decision.
async function requireManager(exec, scope) {
  const u = scope.userId == null ? null : await exec.get('SELECT role FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]);
  if (!u || !['owner', 'admin'].includes(u.role)) fail(403, 'Only an owner or admin (a manager) can move records to another project.');
}

let colCache = null;
async function linkColumns(exec) {
  if (colCache) return colCache;
  const rows = await exec.all(`SELECT c.table_name AS t, c.column_name AS c FROM information_schema.columns c
    WHERE c.table_schema=DATABASE() AND c.column_name IN (?) AND EXISTS (SELECT 1 FROM information_schema.columns w WHERE w.table_schema=c.table_schema AND w.table_name=c.table_name AND w.column_name='workspace_id')`, [Object.keys(LINK_COLS)]);
  const map = new Map();
  for (const r of rows) { const t = r.t ?? r.TABLE_NAME; const c = r.c ?? r.COLUMN_NAME; if (!map.has(t)) map.set(t, []); map.get(t).push(c); }
  colCache = map;
  return map;
}

async function plan(exec, scope, input, { lock = false } = {}) {
  await requireManager(exec, scope);
  const ws = scope.workspaceId; const A = Number(scope.projectId);
  const B = idOf(input.target_project_id, 'Target project');
  if (B === A) fail(400, 'Pick a different project: these records are already in this one.');
  const target = await exec.get('SELECT id, name FROM projects WHERE id=? AND workspace_id=?', [B, ws]);
  if (!target) fail(404, 'That project is not in this workspace. Records never move to another workspace.');
  const source = await exec.get('SELECT id, name FROM projects WHERE id=? AND workspace_id=?', [A, ws]);
  if (!source) fail(404, 'Project not found');
  let stage = null;
  if (input.stage_id != null && input.stage_id !== '') {
    stage = await exec.get('SELECT s.id, s.name, p.name AS pipeline FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id WHERE s.id=? AND s.workspace_id=? AND p.project_id=?', [idOf(input.stage_id, 'Stage'), ws, B]);
    if (!stage) fail(400, 'That stage is not in the target project. Pick a stage of one of its pipelines.');
  }
  const seedContacts = ids(input.contact_id, 'Contact'); const seedSubs = ids(input.submission_id, 'Submission');
  const linkId = input.estimator_id != null && input.estimator_id !== '' ? idOf(input.estimator_id, 'Estimator link') : null;
  if (!seedContacts.length && !seedSubs.length && !linkId) fail(400, 'Pick a contact, an estimator submission or an estimator link to move.');

  // Every seed must be in this workspace: in this project (to move) or already in the target (moved before: a no-op).
  const seedRows = [
    ...(seedContacts.length ? (await exec.all('SELECT id, project_id FROM crm_contacts WHERE workspace_id=? AND id IN (?)', [ws, seedContacts])).map((r) => ({ ...r, kind: 'Contact' })) : []),
    ...(seedSubs.length ? (await exec.all('SELECT id, project_id FROM field_estimator_submissions WHERE workspace_id=? AND id IN (?)', [ws, seedSubs])).map((r) => ({ ...r, kind: 'Submission' })) : []),
  ];
  let link = linkId ? await exec.get(`SELECT * FROM field_estimators WHERE id=? AND workspace_id=?${forUpdate(lock)}`, [linkId, ws]) : null;
  if (linkId && !link) fail(404, 'Estimator link not found');
  if (linkId) seedRows.push({ id: link.id, project_id: link.project_id, kind: 'Estimator link' });
  if (seedRows.length < seedContacts.length + seedSubs.length + (linkId ? 1 : 0)) fail(404, 'Record not found');
  const elsewhere = seedRows.find((r) => Number(r.project_id) !== A && Number(r.project_id) !== B);
  if (elsewhere) fail(409, `${elsewhere.kind} ${elsewhere.id} is in another project, not this one. Open it there to move it.`);

  // Closure inside the source project: contacts -> their deals and jobs -> the submissions on any of them -> back again.
  const C = new Set(seedRows.filter((r) => r.kind === 'Contact' && Number(r.project_id) === A).map((r) => Number(r.id)));
  const S = new Set(seedRows.filter((r) => r.kind === 'Submission' && Number(r.project_id) === A).map((r) => Number(r.id)));
  const O = new Set(); const J = new Set();
  if (link && Number(link.project_id) === A) for (const r of await exec.all('SELECT id FROM field_estimator_submissions WHERE workspace_id=? AND project_id=? AND estimator_id=?', [ws, A, link.id])) S.add(Number(r.id));
  const inA = (sql, args) => exec.all(sql, [ws, A, ...args]);
  for (let size = -1; size !== C.size + O.size + J.size + S.size;) {
    size = C.size + O.size + J.size + S.size;
    if (S.size) for (const r of await inA('SELECT contact_id, opportunity_id, job_id FROM field_estimator_submissions WHERE workspace_id=? AND project_id=? AND id IN (?)', [sorted(S)])) { if (r.contact_id) C.add(Number(r.contact_id)); if (r.opportunity_id) O.add(Number(r.opportunity_id)); if (r.job_id) J.add(Number(r.job_id)); }
    if (C.size || O.size) for (const r of await inA('SELECT id, contact_id FROM crm_opportunities WHERE workspace_id=? AND project_id=? AND (contact_id IN (?) OR id IN (?))', [sorted(C).concat(0), sorted(O).concat(0)])) { O.add(Number(r.id)); C.add(Number(r.contact_id)); }
    if (C.size || O.size) for (const r of await inA('SELECT id, contact_id, opportunity_id FROM field_jobs WHERE workspace_id=? AND project_id=? AND (contact_id IN (?) OR opportunity_id IN (?) OR id IN (?))', [sorted(C).concat(0), sorted(O).concat(0), sorted(J).concat(0)])) { J.add(Number(r.id)); if (r.contact_id) C.add(Number(r.contact_id)); if (r.opportunity_id) O.add(Number(r.opportunity_id)); }
    if (C.size || O.size || J.size) for (const r of await inA('SELECT id FROM field_estimator_submissions WHERE workspace_id=? AND project_id=? AND (contact_id IN (?) OR opportunity_id IN (?) OR job_id IN (?))', [sorted(C).concat(0), sorted(O).concat(0), sorted(J).concat(0)])) S.add(Number(r.id));
  }
  const T = new Set();
  if (C.size || O.size || J.size) for (const r of await inA('SELECT id FROM crm_tasks WHERE workspace_id=? AND project_id=? AND (contact_id IN (?) OR opportunity_id IN (?) OR job_id IN (?))', [sorted(C).concat(0), sorted(O).concat(0), sorted(J).concat(0)])) T.add(Number(r.id));
  for (let size = -1; T.size && size !== T.size;) { size = T.size; for (const r of await inA('SELECT id FROM crm_tasks WHERE workspace_id=? AND project_id=? AND parent_task_id IN (?)', [sorted(T)])) T.add(Number(r.id)); }

  const out = {
    dry_run: !lock, noop: false,
    source_project: { id: A, name: source.name }, target_project: { id: B, name: target.name },
    stage: stage ? { id: Number(stage.id), name: stage.name, pipeline: stage.pipeline } : null,
    ids: { contacts: sorted(C), opportunities: sorted(O), jobs: sorted(J), submissions: sorted(S), tasks: sorted(T), notes: [], job_log: [], estimator_links: [] },
    counts: {}, blockers: [], warnings: [], jobs: [], target_stages: [],
  };
  const moveLink = !!(link && Number(link.project_id) === A);
  if (moveLink) out.ids.estimator_links = [Number(link.id)];
  if (!C.size && !S.size && !moveLink) {
    out.noop = true;
    out.counts = Object.fromEntries(Object.keys(out.ids).map((k) => [k, 0]));
    return out;
  }
  const cIds = sorted(C).concat(0); const oIds = sorted(O).concat(0); const jIds = sorted(J).concat(0); const tIds = sorted(T).concat(0);
  out.ids.notes = (await exec.all('SELECT id FROM crm_notes WHERE workspace_id=? AND contact_id IN (?) ORDER BY id', [ws, cIds])).map((r) => Number(r.id));
  out.ids.job_log = (await inA('SELECT id FROM field_log WHERE workspace_id=? AND project_id=? AND job_id IN (?) ORDER BY id', [jIds])).map((r) => Number(r.id));
  out.counts = Object.fromEntries(Object.entries(out.ids).map(([k, v]) => [k, v.length]));

  const contacts = await inA(`SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? AND id IN (?)${forUpdate(lock)}`, [cIds]);
  const deals = await inA(`SELECT * FROM crm_opportunities WHERE workspace_id=? AND project_id=? AND id IN (?)${forUpdate(lock)}`, [oIds]);
  const jobs = await inA(`SELECT * FROM field_jobs WHERE workspace_id=? AND project_id=? AND id IN (?)${forUpdate(lock)}`, [jIds]);
  const tasks = await inA(`SELECT * FROM crm_tasks WHERE workspace_id=? AND project_id=? AND id IN (?)${forUpdate(lock)}`, [tIds]);
  if (lock && S.size) await inA('SELECT id FROM field_estimator_submissions WHERE workspace_id=? AND project_id=? AND id IN (?) FOR UPDATE', [sorted(S)]);
  out.rows = { contacts, deals, jobs, tasks };

  // Same email / external id in the target: the unique keys would refuse it, and a person must decide (merge by hand, fix one).
  for (const c of contacts) {
    const email = emailKey(c.email);
    if (email) {
      // Compare in JS with the same emailKey(): MySQL TRIM() only strips 0x20, so a SQL LOWER(TRIM(email))=? misses tab/NBSP on the target.
      const dup = (out.targetEmails ||= await exec.all('SELECT id, name, email FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email IS NOT NULL AND email<>?', [ws, B, ''])).find((d) => emailKey(d.email) === email);
      if (dup) out.blockers.push({ kind: 'duplicate_email', contact_id: Number(c.id), target_contact_id: Number(dup.id), message: duplicateEmailMessage(c, dup, target.name) });
    }
    if (c.external_source && c.external_id && await exec.get('SELECT id FROM crm_contacts WHERE project_id=? AND external_source=? AND external_id=?', [B, c.external_source, c.external_id])) out.blockers.push({ kind: 'duplicate_external_id', contact_id: Number(c.id), message: `Contact ${c.id}'s ${c.external_source} id is already used in ${target.name}.` });
    const ph = digits(c.phone);
    if (ph.length === 10) for (const d of await exec.all('SELECT id, name, phone FROM crm_contacts WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND phone IS NOT NULL AND phone<>\'\'', [ws, B])) {
      if (digits(d.phone) === ph) out.warnings.push({ kind: 'duplicate_phone', contact_id: Number(c.id), target_contact_id: Number(d.id), message: `Contact ${c.id} shares a phone number with contact ${d.id} (${d.name}) in ${target.name}. Both stay; nothing is merged.` });
    }
  }
  for (const [table, rows] of [['crm_contacts', contacts], ['crm_opportunities', deals], ['field_jobs', jobs], ['crm_tasks', tasks]]) {
    for (const r of rows) for (const col of REFS[table]) if (r[col] != null) out.blockers.push({ kind: 'project_ref', table, id: Number(r.id), column: col, message: `${table} ${r.id} has ${col} ${r[col]}, which belongs to ${source.name}. Clear it first.` });
  }
  if (deals.length) {
    out.target_stages = (await exec.all('SELECT s.id, s.name, p.name AS pipeline FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id WHERE s.workspace_id=? AND p.project_id=? ORDER BY p.is_default DESC, p.id, s.position, s.id', [ws, B])).map((s) => ({ id: Number(s.id), name: s.name, pipeline: s.pipeline }));
    if (!stage) out.blockers.push({ kind: 'stage_required', message: `Pick the ${target.name} stage the ${deals.length} opportunit${deals.length === 1 ? 'y' : 'ies'} should sit on.` });
  }
  for (const r of await exec.all('SELECT contact_id FROM crm_opportunity_contacts WHERE workspace_id=? AND opportunity_id IN (?) AND contact_id NOT IN (?)', [ws, oIds, cIds])) out.blockers.push({ kind: 'deal_contact_outside', contact_id: Number(r.contact_id), message: `Contact ${r.contact_id} is attached to one of these opportunities but is not part of this move.` });
  if (jobs.length) {
    const occupied = await exec.all(`SELECT src.field_job_id, src.job_code FROM field_job_codes src
      JOIN field_job_codes dst ON dst.workspace_id=src.workspace_id AND dst.project_id=? AND dst.job_code=src.job_code
      WHERE src.workspace_id=? AND src.project_id=? AND src.field_job_id IN (?) ORDER BY src.field_job_id`, [B, ws, A, jIds]);
    for (const row of occupied) out.blockers.push({ kind: 'job_reference_taken', job_id: Number(row.field_job_id),
      message: `Job reference ${row.job_code} is already used in ${target.name}.` });
    const flow = await exec.get('SELECT id, name FROM field_workflows WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY is_default DESC, id LIMIT 1', [ws, B]);
    const statuses = flow ? await exec.all('SELECT label FROM field_statuses WHERE workspace_id=? AND project_id=? AND workflow_id=? AND archived_at IS NULL', [ws, B, flow.id]) : [];
    if (!flow) out.blockers.push({ kind: 'no_workflow', message: `${target.name} has no job workflow yet. Open its Jobs page once, then move.` });
    for (const j of jobs) {
      const label = statuses.find((s) => String(s.label).toLowerCase() === String(j.status || '').toLowerCase())?.label;
      if (flow && !label) out.blockers.push({ kind: 'job_status', job_id: Number(j.id), message: `Job ${j.job_code} is "${j.status}", a status ${target.name}'s ${flow.name} workflow does not have.` });
      if (j.job_code && await exec.get('SELECT id FROM field_jobs WHERE project_id=? AND job_code=?', [B, j.job_code])) out.blockers.push({ kind: 'job_code_taken', job_id: Number(j.id), message: `Job ID ${j.job_code} is already used in ${target.name}.` });
      out.jobs.push({ id: Number(j.id), job_code: j.job_code, status: j.status, to_status: label || null, workflow_from: j.workflow_id == null ? null : Number(j.workflow_id), workflow_to: flow ? Number(flow.id) : null });
    }
  }
  // Every other table that points at these records: fail closed.
  const want = { contacts: cIds, opportunities: oIds, jobs: jIds, tasks: tIds };
  for (const [table, cols] of await linkColumns(exec)) {
    if (MOVED.has(table) || FOLLOWS.has(table) || HISTORY.has(table)) continue;
    const use = cols.filter((c) => !(table === 'crm_tasks' && c === 'parent_task_id'));
    if (!use.length) continue;
    const where = use.map((c) => `\`${c}\` IN (?)`).join(' OR ');
    const extra = table === 'crm_workflow_runs' ? " AND status IN ('active','waiting')" : '';
    const row = await exec.get(`SELECT COUNT(*) AS n FROM \`${table}\` WHERE workspace_id=? AND (${where})${extra}`, [ws, ...use.map((c) => want[LINK_COLS[c]])]);
    if (Number(row.n)) out.blockers.push({ kind: 'linked_rows', table, rows: Number(row.n), message: `${row.n} ${table} row${Number(row.n) === 1 ? '' : 's'} tied to these records${extra ? ' (a workflow still running)' : ''}. The move does not carry those; settle them first.` });
  }
  // Tables that point at a record by (kind, id) or by a bare record_id, so the column scan above cannot see them. Custom field values
  // and files hang on the SOURCE project's fields, and object/activity links carry the source project_id: moving the contact would
  // strand them where the target project never reads. Fail closed.
  const poly = [
    ['crm_custom_field_values', "SELECT COUNT(*) AS n FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id AND f.workspace_id=v.workspace_id WHERE v.workspace_id=? AND ((f.object_type='contact' AND v.record_id IN (?)) OR (f.object_type='opportunity' AND v.record_id IN (?)))", [ws, cIds, oIds]],
    ['crm_field_files', "SELECT COUNT(*) AS n FROM crm_field_files WHERE workspace_id=? AND ((object_type='contact' AND record_id IN (?)) OR (object_type='opportunity' AND record_id IN (?)))", [ws, cIds, oIds]],
    ['crm_object_links', "SELECT COUNT(*) AS n FROM crm_object_links WHERE workspace_id=? AND ((target_kind='contact' AND target_id IN (?)) OR (target_kind='opportunity' AND target_id IN (?)))", [ws, cIds, oIds]],
    ['crm_activity_links', "SELECT COUNT(*) AS n FROM crm_activity_links WHERE workspace_id=? AND kind='task' AND activity_id IN (?)", [ws, tIds]],
  ];
  for (const [table, sql, args] of poly) {
    const row = await exec.get(sql, args);
    if (Number(row.n)) out.blockers.push({ kind: 'linked_rows', table, rows: Number(row.n), message: `${row.n} ${table} row${Number(row.n) === 1 ? '' : 's'} (custom fields, files or links of ${source.name}) tied to these records. The move does not carry those; settle them first.` });
  }
  // The estimator link: moves only as a whole (every submission with it), and only without a booking calendar or showcase of the old project.
  if (moveLink) {
    if (link.booking_calendar_id != null || link.showcase_link_id != null) out.blockers.push({ kind: 'link_refs', message: `Estimator link ${link.id} uses a booking calendar or showcase of ${source.name}. Unset it first.` });
    const prices = await exec.get('SELECT COUNT(*) AS n FROM field_estimator_prices WHERE workspace_id=? AND project_id=?', [ws, B]);
    const materials = await exec.get('SELECT COUNT(*) AS n FROM field_estimator_materials WHERE workspace_id=? AND project_id=?', [ws, B]);
    out.warnings.push({ kind: 'link_prices', message: `Estimator link ${link.id} will price with ${target.name}'s estimator prices (${Number(prices.n)} rows there now) and materials (${Number(materials.n)}).` });
  } else if (S.size) {
    const staying = await exec.all('SELECT DISTINCT estimator_id FROM field_estimator_submissions WHERE workspace_id=? AND id IN (?)', [ws, sorted(S)]);
    for (const r of staying) out.warnings.push({ kind: 'link_stays', estimator_id: Number(r.estimator_id), message: `Estimator link ${r.estimator_id} stays in ${source.name}; on the moved estimates the homeowner's "request a proposal" step will no longer find them. Move the whole link to avoid that.` });
  }
  return out;
}

function publicPlan(p) { const { rows, targetEmails, ...rest } = p; return rest; }

async function moveJobReferences(db, workspaceId, sourceId, target, jobIds) {
  if (!jobIds.length) return;
  // The allocator has one counter per project across all prefixes and years.
  // Reserve incoming serials before moving their references, in the same transaction.
  await db.run(`INSERT INTO field_job_id_sequences (workspace_id, project_id, next_number)
    SELECT ?, ?, MAX(CAST(SUBSTRING_INDEX(job_code, '-', -1) AS UNSIGNED)) + 1 FROM field_job_codes
    WHERE workspace_id=? AND project_id=? AND field_job_id IN (?) GROUP BY workspace_id, project_id
    ON DUPLICATE KEY UPDATE next_number=GREATEST(next_number, VALUES(next_number))`,
    [workspaceId, target.id, workspaceId, sourceId, jobIds]);
  try {
    await db.run('UPDATE field_job_codes SET project_id=? WHERE workspace_id=? AND project_id=? AND field_job_id IN (?)',
      [target.id, workspaceId, sourceId, jobIds]);
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY' && /uq_fjc_code/.test(err.message)) {
      fail(409, `A job reference is already used in ${target.name}. Refresh the move preview.`);
    }
    throw err;
  }
}

export async function previewMove(scope, input = {}) {
  const exec = { all: q, get: one };
  return publicPlan(await plan(exec, scope, input || {}, { lock: false }));
}

export async function moveToProject(scope, input = {}) {
  if (input && (input.dry_run === true || input.dry_run === '1' || input.dry_run === 'true')) return previewMove(scope, input);
  return tx(async (db) => {
    const p = await plan(db, scope, input || {}, { lock: true });
    if (p.noop) return { moved: false, noop: true, plan: publicPlan(p) };
    if (p.blockers.length) { const e = new Error(`Nothing moved: ${p.blockers[0].message}${p.blockers.length > 1 ? ` (and ${p.blockers.length - 1} more; run the preview for the list)` : ''}`); Object.assign(e, { crm: true, statusCode: 409, plan: publicPlan(p) }); throw e; }
    const ws = scope.workspaceId; const A = p.source_project.id; const B = p.target_project.id;
    const step = async (table) => { if (moveHooks.afterTable) await moveHooks.afterTable(table); };
    const must = (r, n, what) => { if (Number(r.affectedRows) !== n) fail(409, `${what} changed while moving; nothing moved. Try again.`); };
    const by = (table, col, list) => (list.length ? db.run(`UPDATE \`${table}\` SET project_id=? WHERE workspace_id=? AND project_id=? AND \`${col}\` IN (?)`, [B, ws, A, list]) : null);
    const { contacts, opportunities, jobs, submissions, tasks } = p.ids;
    if (moveHooks.beforeWrite) await moveHooks.beforeWrite(db);
    try {
      if (contacts.length) must(await db.run('UPDATE crm_contacts SET project_id=?, revision=revision+1 WHERE workspace_id=? AND project_id=? AND id IN (?)', [B, ws, A, contacts]), contacts.length, 'A contact');
    } catch (e) {
      // Backstop: the unique key is the last word if a same-email row appears after the plan (or the guard misses a variant).
      // The statement fails, then we throw a 409 and tx() rolls the whole move back.
      if ((e.code === 'ER_DUP_ENTRY' || e.errno === 1062) && /uq_crm_contact_email/.test(String(e.message || e.sqlMessage || ''))) {
        const dups = await db.all('SELECT id, name, email FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email IS NOT NULL AND email<>?', [ws, B, '']);
        const hit = (p.rows.contacts || []).find((c) => emailKey(c.email) && dups.some((d) => emailKey(d.email) === emailKey(c.email)));
        const dup = hit && dups.find((d) => emailKey(d.email) === emailKey(hit.email));
        fail(409, hit && dup ? duplicateEmailMessage(hit, dup, p.target_project.name) : `A contact's email already belongs to a contact in ${p.target_project.name}. Merge or change one by hand first; the move never merges or deletes.`);
      }
      throw e;
    }
    await step('crm_contacts');
    await by('crm_contact_profile', 'contact_id', contacts); await by('crm_contact_followers', 'contact_id', contacts);
    if (opportunities.length) must(await db.run('UPDATE crm_opportunities SET project_id=?, stage_id=? WHERE workspace_id=? AND project_id=? AND id IN (?)', [B, p.stage.id, ws, A, opportunities]), opportunities.length, 'An opportunity');
    await step('crm_opportunities');
    await by('crm_deal_followers', 'opportunity_id', opportunities); await by('crm_opportunity_contacts', 'opportunity_id', opportunities);
    for (const j of p.jobs) {
      must(await db.run('UPDATE field_jobs SET project_id=?, workflow_id=?, status=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [B, j.workflow_to, j.to_status, j.id, ws, A]), 1, `Job ${j.job_code}`);
      if (j.job_code) await bumpSeq(db, { workspaceId: ws, projectId: B }, j.job_code); // the target never hands out a moved Job ID again
    }
    await step('field_jobs');
    await by('field_log', 'job_id', jobs); await by('field_notices', 'job_id', jobs);
    await moveJobReferences(db, ws, A, p.target_project, jobs);
    await step('field_log');
    if (submissions.length) must(await db.run('UPDATE field_estimator_submissions SET project_id=? WHERE workspace_id=? AND project_id=? AND id IN (?)', [B, ws, A, submissions]), submissions.length, 'A submission');
    await step('field_estimator_submissions');
    if (tasks.length) must(await db.run('UPDATE crm_tasks SET project_id=? WHERE workspace_id=? AND project_id=? AND id IN (?)', [B, ws, A, tasks]), tasks.length, 'A task');
    await by('crm_task_assignees', 'task_id', tasks); await by('crm_task_comments', 'task_id', tasks);
    await step('crm_tasks');
    for (const linkId of p.ids.estimator_links) {
      must(await db.run('UPDATE field_estimators SET project_id=? WHERE id=? AND workspace_id=? AND project_id=?', [B, linkId, ws, A]), 1, 'The estimator link');
      await db.run('UPDATE field_estimator_events SET project_id=? WHERE workspace_id=? AND project_id=? AND estimator_id=?', [B, ws, A, linkId]);
    }
    await step('field_estimators');
    for (const src of new Set(p.rows.contacts.map((c) => c.source).filter(Boolean))) await db.run('INSERT IGNORE INTO crm_lead_sources (workspace_id, project_id, name) VALUES (?,?,?)', [ws, B, String(src).slice(0, 80)]);
    const what = Object.entries({ contacts, deals: opportunities, jobs, submissions, tasks, link: p.ids.estimator_links }).filter(([, v]) => v.length).map(([k, v]) => `${k} ${v.join(',')}`).join('; ');
    await activity(db, scope, 'records.moved_out', contacts[0] ?? null, `Moved to project ${B} (${p.target_project.name}): ${what}`);
    await activity(db, { ...scope, projectId: B }, 'records.moved_in', contacts[0] ?? null, `Moved from project ${A} (${p.source_project.name}): ${what}`);
    await step('crm_activity');
    return { moved: true, noop: false, plan: { ...publicPlan(p), dry_run: false } };
  });
}
