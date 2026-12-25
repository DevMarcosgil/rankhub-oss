// src/routes/crm-today.js: /crm in Simple mode is the Today home (spec 2026-10-04-one-journey §5).
import { ctx } from './simple.js';
import { loadToday } from '../simple/crm-today.js';
import { addLead, followUp, reviewLinkCopied, stepDeal } from '../journey-actions.js';
import { ensurePipeline } from '../crm/store.js';
import { one } from '../db.js';

const scopeOf = (req, project) => ({ workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id, role: req.auth.user.role });
const SHOWS = ['leads', 'bids', 'visits', 'reviews'];

export async function renderCrmToday(req, reply, { error = null, status = 200 } = {}) {
  const { projects, project } = await ctx(req);
  if (!project) return reply.redirect('/onboarding');
  const scope = scopeOf(req, project);
  await ensurePipeline(scope);
  const vm = await loadToday(scope, { show: SHOWS.includes(req.query?.show) ? req.query.show : '' });
  let copied = null;
  if (req.query?.copied) copied = await one("SELECT r.id FROM crm_review_requests r WHERE r.id=? AND r.project_id=? AND r.status='copied'", [Number(req.query.copied) || 0, project.id]);
  return reply.code(status).page('simple/crm-today.ejs', { title: 'Today', auth: req.auth, projects, project, embed: false, vm, error, copied: copied ? vm.reviewUrl : null, done: req.query?.done || '' });
}

export default async function crmTodayRoutes(app) {
  const auth = async (req, reply) => { if (!req.auth) return reply.redirect('/login'); };
  const act = (fn, done) => async (req, reply) => {
    const { project } = await ctx(req);
    if (!project) return reply.redirect('/onboarding');
    try {
      const r = await fn(scopeOf(req, project), req.body || {});
      const extra = done === 'copied' ? `&copied=${r.request_id}` : `&done=${done}`;
      return reply.redirect(`/crm?project=${project.id}${extra}`);
    } catch (e) {
      if (!e.crm) throw e;
      return renderCrmToday(req, reply, { error: e.message, status: e.statusCode || 400 });
    }
  };
  app.post('/crm/today/lead', { preHandler: auth }, act(addLead, 'lead'));
  app.post('/crm/today/step', { preHandler: auth }, act(stepDeal, 'step'));
  app.post('/crm/today/follow-up', { preHandler: auth }, act(followUp, 'follow-up'));
  app.post('/crm/today/review-link', { preHandler: auth }, act(reviewLinkCopied, 'copied'));
}
