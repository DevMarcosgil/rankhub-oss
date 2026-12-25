// Site Audit extras (lane S1). One Fastify plugin, registered from app.js after routes/gaps2.js.
//   GET /x/audit/pdf?project=N                signed-in: server-made PDF of the latest finished audit
//   GET /share/site-audit/:token              public, read-only, noindex: the same audit as a page
//   GET /share/site-audit/:token/pdf          public, read-only: the PDF
// Creating and revoking the link is a POST on the Site Audit page itself (owner/admin only). A bad, malformed or
// revoked token answers the same 404 text, so a guess learns nothing. Nothing behind a token writes or spends.
import { one } from '../db.js';
import { currentUser } from '../auth.js';
import { resolveAuditShare } from '../engines/audit-share.js';
import { auditReport } from '../engines/audit-report-data.js';
import { auditPdf } from '../engines/audit-pdf.js';
import { HEALTH_SCORE_TEXT } from '../engines/rules.js';

const notShared = (reply) => reply.code(404).type('text/plain').send('This link is not valid or was revoked.');
const fileName = (domain) => `site-audit-${String(domain || 'site').replace(/[^a-z0-9.-]+/gi, '-').slice(0, 60)}.pdf`;

export function shareViewData(report, { pdfHref, sharedAt }) {
  const c = report.crawl;
  return {
    heading: `Site Audit: ${report.project.domain}`,
    subtitle: c ? `Crawl #${c.id} finished ${c.finishedAt ? new Date(c.finishedAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : ''} · ${c.pages} pages` : 'No finished crawl yet',
    kpis: c ? [
      { label: 'Health score', value: c.score == null ? null : c.score, sub: report.verdict },
      { label: 'Errors', value: report.counts.error || 0 },
      { label: 'Warnings', value: report.counts.warning || 0 },
      { label: 'Notices', value: report.counts.notice || 0 },
    ] : [],
    grids: [],
    tables: c ? [
      { title: 'Scores by theme', columns: [{ key: 'label', label: 'Theme' }, { key: 'score', label: 'Score', align: 'right' }, { key: 'failing', label: 'Checks failing', align: 'right' }, { key: 'rules', label: 'Checks', align: 'right' }], rows: report.themes },
      { title: 'Issues', columns: [{ key: 'severity', label: 'Severity' }, { key: 'sentence', label: 'Issue' }, { key: 'fix', label: 'How to fix' }, { key: 'example', label: 'Example' }], rows: report.groups.map((g) => ({ severity: g.severity, sentence: g.sentence, fix: g.fix, example: g.urls[0]?.url || '' })), note: 'Worst first. URL lists live in RankHub.' },
    ] : [],
    computed: HEALTH_SCORE_TEXT,
    source: 'RankHub crawler (RankHubBot/1.0), stored crawl rows; no new request was made',
    sharedAt,
    pdfHref,
  };
}

export default async function siteAuditRoutes(app) {
  app.get('/x/audit/pdf', async (req, reply) => {
    if (!req.auth) req.auth = await currentUser(req).catch(() => null);
    if (!req.auth) return reply.redirect(`/login?next=${encodeURIComponent(req.url)}`);
    const id = Number(req.query?.project || 0);
    const project = id ? await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [id, req.auth.workspace.id]) : null;
    if (!project) return reply.code(404).send('Not found');
    const report = await auditReport(req.auth.workspace.id, project.id);
    const buf = await auditPdf(report);
    reply.header('Cache-Control', 'private, no-store');
    reply.header('Content-Disposition', `attachment; filename="${fileName(report.project.domain)}"`);
    return reply.type('application/pdf').send(buf);
  });

  app.get('/share/site-audit/:token', async (req, reply) => {
    const s = await resolveAuditShare(req.params.token);
    if (!s) return notShared(reply);
    const report = await auditReport(s.workspace_id, s.project_id);
    if (!report) return notShared(reply);
    reply.header('X-Robots-Tag', 'noindex, nofollow');
    reply.header('Cache-Control', 'private, no-store');
    return reply.view('tools/share-view.ejs', shareViewData(report, { pdfHref: `/share/site-audit/${req.params.token}/pdf`, sharedAt: new Date().toISOString().slice(0, 10) }));
  });

  app.get('/share/site-audit/:token/pdf', async (req, reply) => {
    const s = await resolveAuditShare(req.params.token, { count: false });
    if (!s) return notShared(reply);
    const report = await auditReport(s.workspace_id, s.project_id);
    if (!report) return notShared(reply);
    reply.header('X-Robots-Tag', 'noindex, nofollow');
    reply.header('Cache-Control', 'private, no-store');
    reply.header('Content-Disposition', `inline; filename="${fileName(report.project.domain)}"`);
    return reply.type('application/pdf').send(await auditPdf(report, { shared: true }));
  });
}
