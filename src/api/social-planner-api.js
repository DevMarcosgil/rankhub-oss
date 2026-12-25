// Social Planner API (GHL parity W7.4 GHL-289, Batch S): REST over the planner — list, read, compose, edit,
// queue-add, approve, reject — calling the same planner functions the page calls. Every route answers 404 while
// CRM_SOCIAL_PLANNER_API is off. Writes that decide a post (approve/reject) are owner/admin only, like the page;
// composing creates drafts/scheduled rows through the planner's own gates — nothing here publishes.
import { one } from '../db.js';
import { can } from '../security.js';
import { config } from '../config.js';
import * as planner from '../social/planner.js';

const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
const off = (reply) => reply.code(404).send({ error: 'not_found', message: 'Not available on this server.' });

export function socialPlannerApiRoutes(app, { sendError }) {
  const scopeFor = async (req, projectId) => {
    const p = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [Number(projectId) || 0, req.auth.workspace.id]);
    return p ? { workspaceId: req.auth.workspace.id, projectId: Number(p.id), userId: req.auth.user?.id ?? null } : null;
  };
  const withScope = (handler, { admin = false } = {}) => async (req, reply) => {
    if (!config.crm?.socialPlannerApi) return off(reply);
    const projectId = req.method === 'GET' ? req.query.project : (body(req).project ?? req.query.project);
    const scope = await scopeFor(req, projectId);
    if (!scope) return sendError(reply, 404, 'unknown_project', 'Send "project": <id> of a project in this workspace.');
    if (admin && !can(req.auth, 'admin')) return sendError(reply, 403, 'permission_denied', 'Only an owner or admin can decide a post.');
    try { return await handler(req, scope, reply); } catch (e) {
      if (!e.crm) throw e;
      return sendError(reply, e.statusCode || 400, 'planner_refused', e.message);
    }
  };
  app.get('/api/v1/social/posts', withScope(async (req, scope) => ({ project: scope.projectId, posts: await planner.listPosts(scope, { status: req.query.status, channel: req.query.channel, limit: req.query.limit }) })));
  app.get('/api/v1/social/posts/:id', withScope(async (req, scope) => ({ post: await planner.getPost(scope, req.params.id) })));
  app.post('/api/v1/social/posts', withScope(async (req, scope) => {
    const b = body(req);
    return planner.compose(scope, { text: b.text, mediaUrl: b.media_url, title: b.title, link: b.link, story: !!b.story, channels: b.channels, scheduledAt: b.scheduled_at, requireApproval: !!b.require_approval, queueId: b.queue_id, category: b.category, firstComment: b.first_comment });
  }));
  app.patch('/api/v1/social/posts/:id', withScope(async (req, scope) => ({ post: await planner.editPost(scope, req.params.id, body(req)) })));
  app.post('/api/v1/social/posts/:id/queue', withScope(async (req, scope) => planner.addToQueue(scope, req.params.id, body(req).queue_id)));
  app.post('/api/v1/social/posts/:id/approve', withScope(async (req, scope) => planner.approve(scope, req.params.id, { allowOverCap: !!body(req).allow_over_cap }), { admin: true }));
  app.post('/api/v1/social/posts/:id/reject', withScope(async (req, scope) => planner.reject(scope, req.params.id, body(req).reason || ''), { admin: true }));
}
