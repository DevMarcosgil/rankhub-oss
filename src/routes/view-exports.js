// Server-made PDF / Excel and public read-only share links for reports and tool pages (SEO lane S4).
//   tool page      GET <tool>?format=pdf | ?format=xlsx            signed-in; handleToolExport() is called from src/app.js toolPage
//                  POST <tool> share_view=1 [days=N]               owner/admin: stores a snapshot, shows the link once
//   report         GET /reports/export/:id?format=pdf|xlsx         (src/routes/laneb.js calls reportDoc/sendDoc below)
//                  POST /x/shares/report/:id                       owner/admin: link to a snapshot of the report
//   manage         POST /x/shares/:id/revoke
//   public         GET /share/view/:token  and  /pdf  /csv  /xlsx  read-only, noindex, expiring; one stored row, no tool run
// Nothing here makes a paid call: a tool page is rendered with the same cache-only context a GET always has, a report
// through renderReport (allowPaid false), and a public link only reads its stored snapshot.
import { one } from '../db.js';
import { fmt } from '../app.js';
import { toolPath } from '../ia.js';
import { config } from '../config.js';
import { scrubPrices, stripInternal } from '../simple/prices.js';
import { renderReport, moneyLocked } from '../tools/reports.js';
import { docFromTool, docFromReport, docTables, docSlug, brandOf } from '../engines/view-doc.js';
import { docPdf } from '../engines/doc-pdf.js';
import { xlsxBuffer, XLSX_TYPE } from '../util/xlsx.js';
import { toCsv, csvCell } from '../util/csv.js';
import { createViewShare, revokeViewShare, resolveViewShare, shareableTool, clampDays, DEFAULT_DAYS } from '../engines/view-share.js';

export const canShareRole = (user) => !!user && ['owner', 'admin'].includes(user.role);
const notShared = (reply) => reply.code(404).type('text/plain').send('This link is not valid, has expired or was revoked.');

export async function sendDoc(reply, doc, format, { shared = false, inline = false } = {}) {
  const base = docSlug(doc);
  reply.header('Cache-Control', 'private, no-store');
  if (shared) reply.header('X-Robots-Tag', 'noindex, nofollow');
  if (format === 'xlsx') {
    const tables = docTables(doc);
    if (!tables.length) return reply.code(404).send('No table to export');
    reply.header('Content-Disposition', `attachment; filename="${base}.xlsx"`);
    return reply.type(XLSX_TYPE).send(xlsxBuffer(tables));
  }
  if (format === 'csv') {
    const tables = docTables(doc);
    if (!tables.length) return reply.code(404).send('No table to export');
    const out = [csvCell(doc.title), ''];
    tables.forEach((t, i) => { if (i) out.push(''); out.push(t.name, toCsv(t.columns, t.rows).trimEnd()); });
    reply.header('Content-Disposition', `attachment; filename="${base}.csv"`);
    return reply.type('text/csv; charset=utf-8').send(out.join('\r\n') + '\r\n');
  }
  reply.header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${base}.pdf"`);
  return reply.type('application/pdf').send(await docPdf(doc, { fmt, shared }));
}

// A tool page that asked for ?format=pdf / xlsx, or POSTed share_view=1. Returns null (not ours), { flash } (show the
// page with this message) or the sent reply.
export async function handleToolExport({ req, reply, toolkit, tool, project, vm, workspace, plan }) {
  const format = String(req.query.format || '');
  const isShare = req.method === 'POST' && req.query.share_view === '1';
  const allCsv = format === 'csv' && req.query.table === 'all';
  if (!isShare && !['pdf', 'xlsx'].includes(format) && !allCsv) return null;
  const brand = brandOf(workspace, plan);
  if (!isShare) return sendDoc(reply, docFromTool({ toolkit, tool, project, vm, brand }), format);

  const key = `${toolkit.key}/${tool.slug}`;
  if (!shareableTool(key)) return { flash: 'This page holds business or workspace data, so it cannot be turned into a public link.' };
  if (!canShareRole(req.auth.user)) return { flash: 'Only owners and admins can create a share link.' };
  const clean = stripInternal(scrubPrices({ ...vm }, null));
  if ((clean.state && clean.state !== 'ok') || !((clean.kpis || []).length || (clean.tables || []).length)) return { flash: 'There is nothing to share yet: open the view with data on screen first.' };
  const doc = docFromTool({ toolkit, tool, project, vm: clean, brand });
  const link = await createViewShare({ workspaceId: workspace.id, projectId: project?.id ?? null, kind: 'tool', ref: key, title: `${tool.title}${project ? ` - ${project.domain}` : ''}`, doc, userId: req.auth.user?.id ?? null, days: clampDays(req.query.days) });
  return reply.view('public/share-created.ejs', { title: 'Share link created', link: `${config.appUrl}${link.path}`, expiresAt: link.expiresAt, what: doc.title, backHref: `${toolPath(toolkit.key, tool.slug)}${project ? `?project=${project.id}` : ''}` }, { layout: 'layout-public.ejs' });
}

// Report -> document, as the viewer (CRM money renders as the viewer, or masked; same rule as the report page).
export async function reportDoc(report, viewer) {
  return docFromReport(await renderReport(report, { log: () => {}, viewer }));
}

export default async function viewExportRoutes(app) {
  app.post('/x/shares/report/:id', async (req, reply) => {
    if (!canShareRole(req.auth?.user)) return reply.code(403).send('Only owners and admins can create a share link.');
    const report = await one('SELECT * FROM reports WHERE id = ? AND workspace_id = ?', [Number(req.params.id), req.auth.workspace.id]);
    if (!report) return reply.code(404).send('No such report.');
    if (await moneyLocked(report, req.auth.user, req.auth.workspace.id)) return reply.code(403).send('This report shows CRM money. Your role cannot see money (money.view), so its link is for a role that can.');
    // Rendered with the signed-in viewer exactly as the report page renders: cache-only context, no paid call.
    const doc = await reportDoc(report, req.auth.user);
    const link = await createViewShare({ workspaceId: req.auth.workspace.id, projectId: report.project_id, kind: 'report', ref: String(report.id), title: report.name, doc, userId: req.auth.user?.id ?? null, days: clampDays(req.body?.days ?? DEFAULT_DAYS) });
    return reply.view('public/share-created.ejs', { title: 'Share link created', link: `${config.appUrl}${link.path}`, expiresAt: link.expiresAt, what: report.name, backHref: '/reports/my-reports' }, { layout: 'layout-public.ejs' });
  });

  app.post('/x/shares/:id/revoke', async (req, reply) => {
    if (!canShareRole(req.auth?.user)) return reply.code(403).send('Only owners and admins can revoke a share link.');
    await revokeViewShare(req.auth.workspace.id, req.params.id);
    const back = String(req.body?.back || '');
    return reply.redirect(back.startsWith('/') && !back.startsWith('//') ? back : '/reports/my-reports');
  });

  // ---------- public, read-only ----------
  const loadShare = async (req, reply, count) => {
    const s = await resolveViewShare(req.params.token, { count });
    if (!s) { notShared(reply); return null; }
    reply.header('X-Robots-Tag', 'noindex, nofollow');
    reply.header('Cache-Control', 'private, no-store');
    return s;
  };
  app.get('/share/view/:token', async (req, reply) => {
    const s = await loadShare(req, reply, true);
    if (!s) return;
    const tables = docTables(s.doc);
    return reply.view('tools/share-doc.ejs', { doc: s.doc, base: `/share/view/${req.params.token}`, hasTables: tables.length > 0, expiresAt: s.expiresAt, sharedAt: new Date(s.createdAt).toISOString().slice(0, 10) });
  });
  for (const format of ['pdf', 'csv', 'xlsx']) {
    app.get(`/share/view/:token/${format}`, async (req, reply) => {
      const s = await loadShare(req, reply, false);
      if (!s) return;
      return sendDoc(reply, s.doc, format, { shared: true, inline: format === 'pdf' });
    });
  }
}
