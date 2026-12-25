// Database half of Log File Analysis (SEO lane S5): save an analysed import, list and delete imports, read rows back
// for the views. Every query is scoped by workspace_id and project_id. Pure maths is in log-analysis.js.
import { q, one } from '../db.js';

export const HISTORY_DAYS_DEFAULT = 90;
export const IMPORTS_PER_PROJECT = 200;

export async function saveImport(scope, { filename = null, userId = null, analysis, note = null }) {
  const name = filename ? String(filename).replace(/[^\w.\- ]+/g, '_').slice(0, 191) : null;
  const a = analysis;
  const imp = await q('INSERT INTO log_imports (workspace_id, project_id, filename, gzip, bytes_in, bytes_raw, lines_total, lines_parsed, lines_bot, lines_unparsed, first_day, last_day, note, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [scope.workspaceId, scope.projectId, name, a.gzip ? 1 : 0, a.bytesIn || 0, a.bytesRaw || 0, a.lines, a.parsed, a.bot, a.unparsed, a.firstDay, a.lastDay, note ? String(note).slice(0, 255) : null, userId]);
  const id = imp.insertId;
  for (let i = 0; i < a.rows.length; i += 500) {
    const chunk = a.rows.slice(i, i + 500);
    await q(`INSERT INTO log_hits (workspace_id, project_id, import_id, day, bot, kind, path, status, hits) VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')} ON DUPLICATE KEY UPDATE hits = hits + VALUES(hits)`,
      chunk.flatMap((r) => [scope.workspaceId, scope.projectId, id, r.day, r.bot, r.kind, r.path, r.status, r.hits]));
  }
  // Keep the newest IMPORTS_PER_PROJECT imports; a project that uploads a log every day for years stays bounded.
  const old = await q('SELECT id FROM log_imports WHERE workspace_id = ? AND project_id = ? ORDER BY id DESC LIMIT 100000 OFFSET ?', [scope.workspaceId, scope.projectId, IMPORTS_PER_PROJECT]);
  for (const o of old) await deleteImport(scope, o.id);
  return id;
}

export async function deleteImport(scope, id) {
  const own = await one('SELECT id FROM log_imports WHERE id = ? AND workspace_id = ? AND project_id = ?', [Number(id) || 0, scope.workspaceId, scope.projectId]);
  if (!own) return false;
  await q('DELETE FROM log_hits WHERE import_id = ? AND workspace_id = ? AND project_id = ?', [own.id, scope.workspaceId, scope.projectId]);
  await q('DELETE FROM log_imports WHERE id = ? AND workspace_id = ? AND project_id = ?', [own.id, scope.workspaceId, scope.projectId]);
  return true;
}

export const listImports = (scope, limit = 50) => q(`SELECT id, filename, gzip, bytes_in, bytes_raw, lines_total, lines_parsed, lines_bot, lines_unparsed, first_day, last_day, created_at FROM log_imports WHERE workspace_id = ? AND project_id = ? ORDER BY id DESC LIMIT ${Math.max(1, Math.min(200, Number(limit) || 50))}`, [scope.workspaceId, scope.projectId]);

// Rows for a window. A day is a DATE; `days` counts back from the newest day we hold for the project, so an old log
// still shows when it is the only one. Optional import id narrows to one file.
export async function hitRows(scope, { days = HISTORY_DAYS_DEFAULT, importId = null } = {}) {
  const last = await one(`SELECT DATE_FORMAT(MAX(day), '%Y-%m-%d') AS d FROM log_hits WHERE workspace_id = ? AND project_id = ?`, [scope.workspaceId, scope.projectId]);
  if (!last?.d) return { rows: [], from: null, to: null };
  const to = String(last.d);
  const from = new Date(new Date(`${to}T00:00:00Z`).getTime() - (Math.max(1, Math.min(730, Number(days) || HISTORY_DAYS_DEFAULT)) - 1) * 86400000).toISOString().slice(0, 10);
  const rows = await q(`SELECT DATE_FORMAT(day, '%Y-%m-%d') AS day, bot, kind, path, status, SUM(hits) AS hits FROM log_hits WHERE workspace_id = ? AND project_id = ? AND day BETWEEN ? AND ?${importId ? ' AND import_id = ?' : ''} GROUP BY day, bot, kind, path, status`,
    importId ? [scope.workspaceId, scope.projectId, from, to, importId] : [scope.workspaceId, scope.projectId, from, to]);
  return { rows: rows.map((r) => ({ ...r, hits: Number(r.hits), status: Number(r.status) })), from, to };
}

export async function latestCrawlPages(scope) {
  const crawl = await one('SELECT id, finished_at FROM crawls WHERE workspace_id = ? AND project_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [scope.workspaceId, scope.projectId]);
  if (!crawl) return null;
  const pages = await q('SELECT url, status, noindex FROM crawl_pages WHERE crawl_id = ? LIMIT 20000', [crawl.id]);
  return { crawlId: crawl.id, finishedAt: crawl.finished_at, pages: pages.map((p) => ({ url: p.url, status: Number(p.status) || 0, noindex: !!p.noindex })) };
}
