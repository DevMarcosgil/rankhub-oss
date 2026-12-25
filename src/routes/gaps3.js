// Gap-closure lane 3 routes (2026-10-01). One Fastify plugin, registered from app.js after routes/laneb.js.
// Same rules as extra.js: authed, workspace-scoped, redirect back, no paid call without an explicit Run.
// AI PR form handlers (POST, redirect back with ?msg=):
//   /x/gaps3/pr/brand, /brand-bio, /expert, /expert/delete, /release, /release/delete   (G212 brand hub)
//   /x/gaps3/pr/pitch                                                                  (G211 drafts only)
//   /x/gaps3/pr/topic-search, /suggest-list                                            (G208, G210)
//   /x/gaps3/pr/competitor-terms, /competitor-terms/delete                             (G214)
import { one } from '../db.js';
import { currentUser } from '../auth.js';
import * as pr from '../tools/pr.js';
import { priceHint } from '../simple/prices.js';

export default async function gapsLane3Routes(app) {
  async function auth(req, reply) {
    if (!req.auth) req.auth = await currentUser(req).catch(() => null);
    if (!req.auth) { reply.redirect(`/login?next=${encodeURIComponent(req.url)}`); return null; }
    return req.auth;
  }
  async function ownProject(req) {
    const id = Number(req.body?.project || 0);
    if (!id) return null;
    return one('SELECT * FROM projects WHERE id = ? AND workspace_id = ?', [id, req.auth.workspace.id]);
  }
  const go = (reply, path, project, msg, extra = '') => reply.redirect(`${path}${path.includes('?') ? '&' : '?'}project=${project.id}${extra}${msg ? `&msg=${encodeURIComponent(String(msg).slice(0, 280))}` : ''}`);
  // Auth + project ownership around each handler; a thrown error is logged and answered plainly.
  const handle = (fn) => async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req);
    if (!project) return reply.code(404).send('Project not found');
    try { return await fn({ req, reply, project, workspace: a.workspace, body: req.body || {} }); } catch (e) {
      app.log.error({ err: e, url: req.url }, 'gaps3 handler failed');
      return reply.code(500).send(`Failed: ${e.message}`);
    }
  };
  const BRAND = '/pr/emails?tab=brand';
  const PITCH = '/pr/emails?tab=pitch';
  const TOPIC = '/pr/ai-cited-media?tab=topic';

  // ---------- G212 brand hub ----------
  app.post('/x/gaps3/pr/brand', handle(async ({ reply, project, workspace, body }) => {
    await pr.saveBrandProfile(project, workspace.id, { name: body.name, website: body.website, industry: body.industry, scope: body.scope, bio: body.bio });
    return go(reply, BRAND, project, 'Brand profile saved.');
  }));

  app.post('/x/gaps3/pr/brand-bio', handle(async ({ reply, project, workspace }) => {
    try {
      const r = await pr.draftBio(project, workspace.id);
      if (r.needs) return go(reply, BRAND, project, 'Bio drafting needs ANTHROPIC_API_KEY. Nothing was written.');
      if (r.error) return go(reply, BRAND, project, r.error);
      return go(reply, BRAND, project, 'Bio drafted by Claude from the homepage text. Edit it and save.');
    } catch (e) { return go(reply, BRAND, project, `Claude: ${e.message}`); }
  }));

  app.post('/x/gaps3/pr/expert', handle(async ({ reply, project, body }) => {
    const r = await pr.addExpert(project, body);
    return go(reply, BRAND, project, r.error || 'Expert voice added.');
  }));

  app.post('/x/gaps3/pr/expert/delete', handle(async ({ reply, project, body }) => {
    await pr.deleteExpert(project, body.id);
    return go(reply, BRAND, project, 'Expert voice removed.');
  }));

  app.post('/x/gaps3/pr/release', handle(async ({ reply, project, body }) => {
    const r = await pr.saveRelease(project, body);
    return go(reply, BRAND, project, r.error || (body.id ? 'Press release updated.' : 'Press release added.'));
  }));

  app.post('/x/gaps3/pr/release/delete', handle(async ({ reply, project, body }) => {
    await pr.deleteRelease(project, body.id);
    return go(reply, BRAND, project, 'Press release removed.');
  }));

  // ---------- G211 pitch drafter (drafts only) ----------
  app.post('/x/gaps3/pr/pitch', handle(async ({ reply, project, workspace, body }) => {
    try {
      const r = await pr.draftPitch({ project, workspace, outlet: body.outlet, angle: body.angle, expertId: body.expert, releaseId: body.release, listItemId: body.list_item });
      if (r.needs) return go(reply, PITCH, project, 'The pitch drafter needs ANTHROPIC_API_KEY. Nothing was drafted.');
      if (r.error) return go(reply, PITCH, project, r.error);
      return go(reply, PITCH, project, `Pitch draft #${r.id} saved. Review it, then send it yourself; RankHub never sends.`, `&doc=${r.id}`);
    } catch (e) { return go(reply, PITCH, project, `Claude: ${e.message}`); }
  }));

  // ---------- G208 / G210 topic search + suggested list ----------
  app.post('/x/gaps3/pr/topic-search', handle(async ({ req, reply, project, workspace, body }) => {
    if (body.confirm !== '1') return go(reply, TOPIC, project, 'Tick the price confirmation before running.');
    const r = await pr.startTopicSearch({ project, workspace, topic: body.topic, engines: [].concat(body.engines || []) });
    if (r.error) return go(reply, TOPIC, project, r.error);
    return go(reply, TOPIC, project, `Search #${r.id} queued (${r.quote.runs} runs${priceHint(r.quote.total, req.auth, { prefix: 'quoted', bare: true, sep: ', ' })}). Answers arrive on the next job ticks.`, `&search=${r.id}`);
  }));

  app.post('/x/gaps3/pr/suggest-list', handle(async ({ reply, project, workspace, body }) => {
    const domains = [].concat(body.domains || []).map(String).filter(Boolean);
    const r = await pr.addSuggestedList({ workspace, project, searchId: body.search, domains });
    if (r.error) return go(reply, TOPIC, project, r.error, `&search=${Number(body.search) || ''}`);
    return reply.redirect(`/pr/media-lists?project=${project.id}&msg=${encodeURIComponent(`${r.added} outlet(s) added to "${r.name}".`)}`);
  }));

  // ---------- G214 competitor terms ----------
  app.post('/x/gaps3/pr/competitor-terms', handle(async ({ reply, project, body }) => {
    const r = await pr.addCompetitorTerm(project, body.term);
    return go(reply, '/pr/media-monitoring', project, r.error || `Watching "${r.term}" in the daily Google News check from the next run.`);
  }));

  app.post('/x/gaps3/pr/competitor-terms/delete', handle(async ({ reply, project, body }) => {
    await pr.removeCompetitorTerm(project, body.id);
    return go(reply, '/pr/media-monitoring', project, 'Competitor term removed.');
  }));
}
