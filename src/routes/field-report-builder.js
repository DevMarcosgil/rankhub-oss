// Jobs reports lane routes (migration 108). One Fastify plugin, registered from app.js after routes/shell.js.
//   GET /x/field/report.xlsx?project=&report=   (or the builder's ad-hoc query) a report's rows as Excel
//   GET /x/field/export.zip?project=            every project table as CSV inside one zip, streamed table by table
// Both are signed-in, workspace-scoped, and need money.view (report.xlsx: jobs.view + money.view; export.zip: admin + money.view).
import { one, q } from '../db.js';
import { currentUser } from '../auth.js';
import { toCsv } from '../util/csv.js';
import { zipStream } from '../util/zip.js';
import { XLSX_TYPE } from '../util/xlsx.js';
import * as team from '../field/team.js';
import * as reports from '../field/reports.js';
import * as logPrivacy from '../field/log-privacy.js'; // r12: per-rep commission amounts in Job Log lines
import { definitionFromQuery, EXPORT_TABLES } from '../tools/field-report-builder.js';

// Columns never written to the export: public link tokens are capabilities, not data.
const SKIP_COLUMNS = new Set(['public_token', 'public_token_hash', 'public_token_hint', 'token', 'token_hash', 'token_hint', 'request_key']);
const CHUNK = 2000;

export default async function fieldReportRoutes(app) {
  async function scopeOf(req, reply, permission = 'money.view') {
    if (!req.auth) req.auth = await currentUser(req).catch(() => null);
    if (!req.auth) { reply.redirect(`/login?next=${encodeURIComponent(req.url)}`); return null; }
    const project = await one('SELECT id, name, domain FROM projects WHERE id = ? AND workspace_id = ?', [Number(req.query.project || 0), req.auth.workspace.id]);
    if (!project) { reply.code(404).send('No such project.'); return null; }
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    if (!(await team.can(scope, permission))) { reply.code(403).send(`Your role needs the ${permission} permission for this export.`); return null; }
    return { scope, project };
  }
  const fileName = s => String(s || 'report').replace(/[^\w.-]+/g, '_').slice(0, 80) || 'report';

  app.get('/x/field/report.xlsx', async (req, reply) => {
    // #83 round 5: the same two permissions as the Reports page it comes from: jobs.view, then money.view.
    const ctx = await scopeOf(req, reply, 'jobs.view');
    if (!ctx) return reply;
    if (!(await team.can(ctx.scope, 'money.view'))) return reply.code(403).send('Your role needs the money.view permission for this export.');
    try {
      let def; let name;
      if (req.query.report) { const r = await reports.readReport(ctx.scope, req.query.report); def = r.definition; name = r.name; }
      else { def = definitionFromQuery(req.query, await reports.caps(ctx.scope)); name = `${def.record_type} report`; }
      const data = await reports.exportRows(ctx.scope, def);
      reply.header('Content-Type', XLSX_TYPE);
      reply.header('Content-Disposition', `attachment; filename="${fileName(name)}.xlsx"`);
      return reports.exportXlsx(name, data);
    } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode).send(e.message); }
  });

  app.get('/x/field/export.zip', async (req, reply) => {
    // The whole project: admin only (#83), and every table carries money (*_cents), so money.view too, exactly like
    // report.xlsx (PR #101 review). A custom role holding 'admin' without money.view gets 403, not the books.
    const ctx = await scopeOf(req, reply, 'admin');
    if (!ctx) return reply;
    if (!(await team.can(ctx.scope, 'money.view'))) return reply.code(403).send('Your role needs the money.view permission for this export.');
    const { scope, project } = ctx;
    // One table at a time, read in id order in chunks, so memory holds one table's CSV, never the whole archive.
    async function* entries() {
      for (const [name, table] of EXPORT_TABLES) {
        const exists = await one('SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?', [table]);
        if (!exists) continue;
        let columns = null; const parts = []; let last = 0;
        for (;;) {
          const rows = await q(`SELECT * FROM ${table} WHERE workspace_id=? AND project_id=? AND id > ? ORDER BY id LIMIT ${CHUNK}`, [scope.workspaceId, scope.projectId, last]);
          if (!columns) columns = (rows[0] ? Object.keys(rows[0]) : (await q(`SELECT column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? ORDER BY ordinal_position`, [table])).map(r => r.c || r.COLUMN_NAME)).filter(c => !SKIP_COLUMNS.has(c)).map(k => ({ key: k, label: k }));
          for (const r of rows) for (const k of Object.keys(r)) if (r[k] instanceof Date) r[k] = r[k].toISOString();
          if (table === 'field_log') await logPrivacy.redactLogRows(scope, rows); // r12: admin sees every line; kept as the source rule
          const csv = toCsv(columns, rows);
          parts.push(parts.length ? csv.slice(csv.indexOf('\r\n') + 2) : csv);
          if (rows.length < CHUNK) break;
          last = rows[rows.length - 1].id;
        }
        yield { name: `${name}.csv`, data: parts.join('') };
      }
      yield { name: 'README.txt', data: `RankHub data export\r\nProject: ${project.name} (${project.domain})\r\nExported: ${new Date().toISOString()} (UTC)\r\nMoney columns are integer cents. Timestamps are UTC. Public link tokens are left out.\r\n` };
    }
    reply.header('Content-Type', 'application/zip');
    reply.header('Content-Disposition', `attachment; filename="rankhub-${fileName(project.domain)}-${new Date().toISOString().slice(0, 10)}.zip"`);
    return reply.send(zipStream(entries()));
  });
}
