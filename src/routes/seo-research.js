// Research desk writes. Signed-in, workspace-scoped, no DataForSEO call.
//   GET  /robots.txt  and GET /sitemap.xml     public files for the configured app address
//   POST /x/research/plan                      keyword list -> tracking + briefs + work
//   POST /x/research/issue-state               mute or unmute one issue
//   POST /x/research/gsc-pair                  pair Search Console queries in positions 4-20
//   POST /x/research/gap-work                  work items from cached keyword-gap responses
import { one, q } from '../db.js';
import { currentUser } from '../auth.js';
import { config } from '../config.js';
import { robotsTxt, sitemapXml, publicUrls } from '../engines/research-loop.js';
import { ALL_MARKETING_PAGES } from '../marketing/catalog.js';
import { applyKeywordPlan, setIssueStatus, pairGscRows, workFromStoredGaps } from '../seo/research-store.js';
import { gscQueryPairs } from '../tools/seo-research.js';

export default async function researchRoutes(app) {
  app.get('/robots.txt', async (req, reply) => {
    return reply.type('text/plain; charset=utf-8').send(robotsTxt({ origin: config.appUrl }));
  });
  app.get('/sitemap.xml', async (req, reply) => {
    // App pages + /changelog + the ad-matched marketing pages (src/routes/marketing-pages.js).
    const marketing = ALL_MARKETING_PAGES.map((p) => `${config.appUrl}${p.path}`);
    return reply.type('application/xml; charset=utf-8').send(sitemapXml([...publicUrls(config.appUrl), `${config.appUrl}/changelog`, ...marketing]));
  });

  async function auth(req, reply) {
    if (!req.auth) req.auth = await currentUser(req).catch(() => null);
    if (!req.auth) { reply.redirect(`/login?next=${encodeURIComponent(req.url.split('?')[0])}`); return null; }
    return req.auth;
  }
  async function ownProject(a, id) {
    const n = Number(id || 0);
    if (!n) return null;
    return one('SELECT * FROM projects WHERE id = ? AND workspace_id = ?', [n, a.workspace.id]);
  }

  app.post('/x/research/plan', async (req, reply) => {
    const a = await auth(req, reply);
    if (!a) return;
    const project = await ownProject(a, req.query?.project || req.body?.project);
    const listId = Number(req.query?.list || req.body?.list || 0);
    if (!project || !listId) return reply.redirect('/seo/keyword-strategy');
    const list = await one('SELECT id, location_code FROM keyword_lists WHERE id = ? AND workspace_id = ? AND (project_id <=> ?)', [listId, a.workspace.id, project.id]);
    if (!list) return reply.redirect(`/seo/keyword-strategy?project=${project.id}`);
    const items = await q('SELECT keyword, cluster, role, volume, difficulty, intent FROM keyword_list_items WHERE list_id = ?', [listId]);
    const result = await applyKeywordPlan({ project, items, locationCode: list.location_code, listId });
    return reply.redirect(`/seo/research-desk?project=${project.id}&tab=work&started=1&tracked=${result.tracked}&briefs=${result.briefs}&opened=${result.opened}`);
  });

  app.post('/x/research/issue-state', async (req, reply) => {
    const a = await auth(req, reply);
    if (!a) return;
    const project = await ownProject(a, req.query?.project || req.body?.project);
    if (!project) return reply.redirect('/seo/research-desk');
    await setIssueStatus(project, Number(req.query?.id || req.body?.id || 0), String(req.query?.status || req.body?.status || ''));
    return reply.redirect(`/seo/research-desk?project=${project.id}&tab=issues&muted=1`);
  });

  app.post('/x/research/gsc-pair', async (req, reply) => {
    const a = await auth(req, reply);
    if (!a) return;
    const project = await ownProject(a, req.query?.project || req.body?.project);
    if (!project) return reply.redirect('/seo/research-desk');
    const got = await gscQueryPairs(a.workspace, project);
    if (got.error) return reply.redirect(`/seo/research-desk?project=${project.id}&tab=pages&notice=${encodeURIComponent(got.error)}`);
    const saved = await pairGscRows(project, got.rows);
    return reply.redirect(`/seo/research-desk?project=${project.id}&tab=pages&paired=${saved.pairs}`);
  });

  app.post('/x/research/gap-work', async (req, reply) => {
    const a = await auth(req, reply);
    if (!a) return;
    const project = await ownProject(a, req.query?.project || req.body?.project);
    if (!project) return reply.redirect('/seo/research-desk');
    const saved = await workFromStoredGaps(project);
    return reply.redirect(`/seo/research-desk?project=${project.id}&tab=work&gaps=${saved.found}&opened=${saved.opened}`);
  });
}
