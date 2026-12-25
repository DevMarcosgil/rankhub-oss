// Quick tools lane routes (2026-10-01). One Fastify plugin, registered from app.js after routes/gaps4.js.
//   GET /x/sitemap/:projectId.xml   the Sitemap Generator's XML (own crawl data, $0), authed + workspace-scoped
import { one } from '../db.js';
import { currentUser } from '../auth.js';
import { projectSitemap, sitemapXml } from '../tools/quick-tools.js';

export default async function gapsLane7Routes(app) {
  app.get('/x/sitemap/:file', async (req, reply) => {
    if (!req.auth) req.auth = await currentUser(req).catch(() => null);
    if (!req.auth) return reply.redirect(`/login?next=${encodeURIComponent(req.url)}`);
    const m = /^(\d+)\.xml$/.exec(String(req.params.file || ''));
    if (!m) return reply.code(404).send('Not found');
    const project = await one('SELECT id, domain FROM projects WHERE id = ? AND workspace_id = ?', [Number(m[1]), req.auth.workspace.id]);
    if (!project) return reply.code(404).send('No such project.');
    const { crawl, entries } = await projectSitemap(project.id);
    if (!crawl) return reply.code(404).send('No completed crawl yet. Run Site Audit first.');
    reply.header('Content-Type', 'application/xml; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="sitemap-${project.domain}.xml"`);
    return sitemapXml(entries);
  });
}
