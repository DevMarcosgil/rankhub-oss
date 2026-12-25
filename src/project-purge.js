// BUG-057 (unblocks CFG-006): owner-only "Delete test project". Hard-deletes one project and every row scoped to it,
// so a TEST project left by an e2e run can be removed instead of archived row by row.
//
// What counts as the project's rows, found from the live schema (information_schema), so a table a later migration
// adds is covered without editing this file:
//   1. every base table with a project_id column: rows WHERE project_id = <id>;
//   2. child tables with no project_id that point at one of those tables through a foreign key (up to 3 levels):
//      rows whose key is in the parent's doomed ids;
//   3. per-project keys in field_workspace_kv (k ending in ".project.<id>") and the projects row itself.
// Refused, with the reason, when the project still syncs to the Roofing Books sheet (field_sync_settings.enabled) or
// mirrors to the shared Drive folder (drive_mirror.project.<id> = '1'): those reach live business data outside RankHub.
// The owner types the project name to confirm. Everything runs in one transaction on one connection.
import { q, one, getPool } from './db.js';

// information_schema is queried with the schema name as a literal and no joins: on a MariaDB server holding many
// databases a JOIN of COLUMNS with TABLES (or DATABASE() in the filter) scans every schema and can take minutes.
async function schemaName(run) { const r = await run('SELECT DATABASE() AS db', []); return r[0].db; }
export async function projectTables(conn = null) {
  const run = (sql, p) => (conn ? conn.query(sql, p).then(([r]) => r) : q(sql, p));
  const db = await schemaName(run);
  const rows = await run("SELECT TABLE_NAME AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND COLUMN_NAME = 'project_id'", [db]);
  const views = new Set((await run("SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE <> 'BASE TABLE'", [db])).map((r) => r.t || r.TABLE_NAME));
  return [...new Set(rows.map((r) => r.t || r.TABLE_NAME))].filter((t) => t !== 'projects' && !views.has(t)).sort();
}

async function childLinks(run, parents) {
  if (!parents.length) return [];
  const db = await schemaName(run);
  const rows = await run(`SELECT TABLE_NAME AS child, COLUMN_NAME AS col, REFERENCED_TABLE_NAME AS parent, REFERENCED_COLUMN_NAME AS pcol
    FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IN (${parents.map(() => '?').join(',')})`, [db, ...parents]);
  return rows.map((r) => ({ child: r.child || r.TABLE_NAME, col: r.col || r.COLUMN_NAME, parent: r.parent || r.REFERENCED_TABLE_NAME, pcol: r.pcol || r.REFERENCED_COLUMN_NAME }));
}

const ident = (s) => `\`${String(s).replace(/`/g, '')}\``;

// Child tables with no project_id and no foreign key, tied to a project-scoped parent by an id column (read from the
// migrations). Each is applied only when both tables and the column exist and the child still has no project_id, so a
// later migration that adds project_id (or drops a table) cannot make this delete the wrong rows.
export const NAMED_CHILDREN = [
  ...['audit_probes', 'crawl_issues', 'crawl_links', 'crawl_pages', 'crawl_queue'].map((child) => ({ child, col: 'crawl_id', parent: 'crawls' })),
  ...['field_idempotency', 'field_job_custom_values', 'field_job_group_links', 'field_job_label_links'].map((child) => ({ child, col: 'job_id', parent: 'field_jobs' })),
  { child: 'field_checklist_template_items', col: 'template_id', parent: 'field_checklist_templates' },
  { child: 'field_template_items', col: 'template_id', parent: 'field_templates' },
  { child: 'field_template_options', col: 'template_id', parent: 'field_templates' },
  { child: 'field_checklist_items', col: 'checklist_id', parent: 'field_checklists' },
  { child: 'field_photo_tags', col: 'photo_id', parent: 'field_photos' },
  { child: 'field_material_order_lines', col: 'order_id', parent: 'field_material_orders' },
  { child: 'crm_contact_tags', col: 'contact_id', parent: 'crm_contacts' },
  { child: 'crm_notes', col: 'contact_id', parent: 'crm_contacts' },
  { child: 'keyword_list_items', col: 'list_id', parent: 'keyword_lists' },
  { child: 'media_list_items', col: 'list_id', parent: 'media_lists' },
  { child: 'content_doc_versions', col: 'doc_id', parent: 'content_docs' },
  { child: 'onpage_campaign_pages', col: 'campaign_id', parent: 'onpage_campaigns' },
  { child: 'pr_topic_runs', col: 'search_id', parent: 'pr_topic_searches' },
  { child: 'report_snapshots', col: 'report_id', parent: 'reports' },
];
async function namedChildren(run, tables) {
  const db = await schemaName(run);
  const cols = await run('SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ?', [db]);
  const has = new Set(cols.map((r) => `${r.t || r.TABLE_NAME}.${r.c || r.COLUMN_NAME}`));
  const scoped = new Set(tables);
  return NAMED_CHILDREN.filter((l) => scoped.has(l.parent) && has.has(`${l.child}.${l.col}`) && !has.has(`${l.child}.project_id`) && has.has(`${l.parent}.id`));
}

// Why a purge is refused (null = allowed). Pure checks over the database; no writes.
export async function purgeBlockers(project) {
  const out = [];
  const sync = await one('SELECT enabled FROM field_sync_settings WHERE project_id = ? AND enabled = 1 LIMIT 1', [project.id]).catch(() => null);
  if (sync) out.push('Roofing Books sheet sync is ON for this project. Turn it off in Jobs > Sheet sync first.');
  const drive = await one('SELECT v FROM field_workspace_kv WHERE workspace_id = ? AND k = ? LIMIT 1', [project.workspace_id, `drive_mirror.project.${project.id}`]).catch(() => null);
  if (drive && String(drive.v) === '1') out.push('Drive mirroring is ON for this project (Company settings > Drive). Turn it off first.');
  return out;
}

// counts per table of what a purge would delete (for the confirm page and the result).
export async function purgePreview(projectId) {
  const tables = await projectTables();
  const counts = [];
  for (const t of tables) {
    const r = await one(`SELECT COUNT(*) AS n FROM ${ident(t)} WHERE project_id = ?`, [projectId]).catch(() => ({ n: 0 }));
    if (Number(r.n)) counts.push({ table: t, rows: Number(r.n) });
  }
  return counts;
}

// The delete body of purgeProject, inside the caller's open transaction (FOREIGN_KEY_CHECKS already 0). Also used by
// the workspace purge (src/account-delete.js). Deletes the project row last. Returns [{ table, rows }].
export async function purgeProjectRows(run, project) {
  const deleted = [];
  const tables = await projectTables({ query: (sql, p) => run(sql, p).then((r) => [r]) });
  // Children without project_id, deepest first: each level is the rows pointing at the level above.
  const levels = [];
  let parents = tables.map((t) => ({ table: t, where: `${ident(t)}.project_id = ?`, params: [project.id] }));
  const seen = new Set(['projects', ...tables]);
  for (let depth = 0; depth < 3 && parents.length; depth++) {
    const links = (await childLinks(run, [...new Set(parents.map((p) => p.table))])).filter((l) => !seen.has(l.child));
    const next = [];
    for (const l of links) {
      const par = parents.find((p) => p.table === l.parent);
      if (!par) continue;
      next.push({ table: l.child, where: `${ident(l.child)}.${ident(l.col)} IN (SELECT ${ident(l.pcol)} FROM ${ident(l.parent)} WHERE ${par.where})`, params: par.params });
    }
    for (const n of next) seen.add(n.table);
    if (next.length) levels.push(next);
    parents = next;
  }
  const named = (await namedChildren(run, tables)).filter((l) => !seen.has(l.child))
    .map((l) => ({ table: l.child, where: `${ident(l.child)}.${ident(l.col)} IN (SELECT id FROM ${ident(l.parent)} WHERE ${ident(l.parent)}.project_id = ?)`, params: [project.id] }));
  if (named.length) { if (levels.length) levels[0].push(...named); else levels.push(named); }
  for (const level of levels.reverse()) for (const c of level) {
    const r = await run(`DELETE FROM ${ident(c.table)} WHERE ${c.where}`, c.params);
    if (r.affectedRows) deleted.push({ table: c.table, rows: r.affectedRows });
  }
  for (const t of tables) {
    const r = await run(`DELETE FROM ${ident(t)} WHERE project_id = ?`, [project.id]);
    if (r.affectedRows) deleted.push({ table: t, rows: r.affectedRows });
  }
  const kv = await run('DELETE FROM field_workspace_kv WHERE workspace_id = ? AND k LIKE ?', [project.workspace_id, `%.project.${project.id}`]).catch(() => ({ affectedRows: 0 }));
  if (kv.affectedRows) deleted.push({ table: 'field_workspace_kv', rows: kv.affectedRows });
  const p = await run('DELETE FROM projects WHERE id = ? AND workspace_id = ?', [project.id, project.workspace_id]);
  deleted.push({ table: 'projects', rows: p.affectedRows });
  return deleted;
}

/**
 * purgeProject({ auth, projectId, confirmName }) -> { ok, error?, deleted: [{table, rows}] }
 * auth: req.auth (owner of the project's workspace, browser session). confirmName must equal the project name.
 */
export async function purgeProject({ auth, projectId, confirmName }) {
  if (!auth || auth.kind === 'api-key') return { ok: false, status: 403, error: 'A browser session is required; an API key cannot delete a project.' };
  if (auth.user?.role !== 'owner') return { ok: false, status: 403, error: 'Only the workspace owner can delete a project.' };
  const project = await one('SELECT * FROM projects WHERE id = ? AND workspace_id = ?', [Number(projectId), auth.workspace.id]);
  if (!project) return { ok: false, status: 404, error: 'No such project in this workspace.' };
  if (String(confirmName ?? '').trim() !== String(project.name).trim()) return { ok: false, status: 400, error: `Type the project name exactly ("${project.name}") to confirm.` };
  const blockers = await purgeBlockers(project);
  if (blockers.length) return { ok: false, status: 409, error: blockers.join(' ') };

  const conn = await getPool().getConnection();
  const run = (sql, p = []) => conn.query(sql, p).then(([r]) => r);
  const deleted = [];
  try {
    await run('SET FOREIGN_KEY_CHECKS = 0');
    await conn.beginTransaction();
    deleted.push(...await purgeProjectRows(run, project));
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    return { ok: false, status: 500, error: `Nothing was deleted: ${e.message}` };
  } finally {
    await run('SET FOREIGN_KEY_CHECKS = 1').catch(() => {});
    conn.release();
  }
  return { ok: true, project: { id: project.id, name: project.name }, deleted };
}
