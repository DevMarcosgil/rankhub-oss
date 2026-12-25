// Call tracking endpoints (CALL_TRACKING): the lead-source report and the two owner writes (a number's channel, a
// call's job link). Each route answers 404 while the flag is off, so with the flag off the API is exactly what it was
// on main. The writes are owner or admin session actions: an API key never holds the admin permission (security.js
// can()), so a key gets 403 on the POSTs. Mounted from src/api/v1.js:
//   GET  /api/v1/phone/lead-sources    the lead-source report (calls -> contacts -> jobs -> invoice value, per channel)
//   POST /api/v1/phone/number-channel  set or clear a tracking number's channel
//   POST /api/v1/phone/call-job        link a call to a field job (job_id null clears the link)
import { one } from '../db.js';
import { can } from '../security.js';
import { config } from '../config.js';
import * as CT from '../crm/phone/call-tracking.js';

const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
const off = (reply) => reply.code(404).send({ error: 'not_found', message: 'Not available on this server.' });

export function phoneCallTrackingRoutes(app, { sendError }) {
  // The project must belong to the key's workspace; anything else looks like no project.
  const scopeFor = async (req, projectId) => {
    const p = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [Number(projectId) || 0, req.auth.workspace.id]);
    return p ? { workspaceId: req.auth.workspace.id, projectId: Number(p.id), userId: req.auth.user?.id ?? null, role: req.auth.user?.role } : null;
  };
  const withScope = (handler, { admin = false } = {}) => async (req, reply) => {
    if (!config.crm?.callTracking) return off(reply);
    const projectId = req.method === 'GET' ? req.query.project : body(req).project;
    const scope = await scopeFor(req, projectId);
    if (!scope) return sendError(reply, 404, 'unknown_project', 'Send "project": <id> of a project in this workspace.');
    if (admin && !can(req.auth, 'admin')) return sendError(reply, 403, 'permission_denied', 'Only an owner or admin can change call tracking.');
    try { return await handler(req, scope, reply); } catch (e) {
      if (!e.crm) throw e;
      return sendError(reply, e.statusCode || 400, 'call_tracking_refused', e.message);
    }
  };

  app.get('/api/v1/phone/lead-sources', withScope(async (req, scope) => ({ project: scope.projectId, channel_options: CT.CHANNELS, ...(await CT.leadSourceReport(scope, { range: req.query.range })) })));
  app.post('/api/v1/phone/number-channel', withScope(async (req, scope) => CT.setNumberChannel(scope, body(req)), { admin: true }));
  app.post('/api/v1/phone/call-job', withScope(async (req, scope) => CT.linkCallToJob(scope, body(req)), { admin: true }));
}
