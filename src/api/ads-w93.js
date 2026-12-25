// D-A5-039 (GHL parity W9.4, Batch T): the Ad Manager public API. REST over /api/v1/ads plus the MCP tools
// ads_list_campaigns / ads_get_campaign / ads_save_draft / ads_submit_campaign (src/api/mcp-tools.js). Every route
// answers 404 while CRM_ADS_API is off, so with the flag off the API is exactly what it was before. Submitting a
// campaign needs confirm=true in the body AND an owner/admin caller: an API key never holds the admin permission
// (security.js can()), so a key alone can draft but never submit. Mounted from src/api/v1.js.
import { one } from '../db.js';
import { can } from '../security.js';
import { config } from '../config.js';
import * as ads from '../ads/manager.js';

const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
const off = (reply) => reply.code(404).send({ error: 'not_found', message: 'Not available on this server.' });

export function adsW93Routes(app, { sendError }) {
  const scopeFor = async (req, projectId) => {
    const p = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [Number(projectId) || 0, req.auth.workspace.id]);
    return p ? { workspaceId: req.auth.workspace.id, projectId: Number(p.id), userId: req.auth.user?.id ?? null, role: req.auth.user?.role } : null;
  };
  const withScope = (handler, { admin = false } = {}) => async (req, reply) => {
    if (!config.crm?.adsApi) return off(reply);
    const projectId = req.method === 'GET' ? req.query.project : body(req).project;
    const scope = await scopeFor(req, projectId);
    if (!scope) return sendError(reply, 404, 'unknown_project', 'Send "project": <id> of a project in this workspace.');
    if (admin && !can(req.auth, 'admin')) return sendError(reply, 403, 'permission_denied', 'Only an owner or admin can submit a campaign.');
    try { return await handler(req, scope, reply); } catch (e) {
      if (e.code === 'needs_credentials') return sendError(reply, 409, 'needs_credentials', e.message);
      if (!e.crm) throw e;
      return sendError(reply, e.statusCode || 400, 'ads_refused', e.message);
    }
  };

  app.get('/api/v1/ads/campaigns', withScope(async (req, scope) => ({ project: scope.projectId, campaigns: await ads.list(scope) })));
  app.get('/api/v1/ads/campaigns/:id', withScope(async (req, scope) => {
    const c = await ads.read(scope, req.params.id);
    return { project: scope.projectId, campaign: { id: Number(c.id), platform: c.platform, name: c.name, objective: c.objective, daily_budget_cents: Number(c.daily_budget_cents || 0), status: c.status, spec: c.spec, external_ids: c.external_ids, error: c.error } };
  }));
  app.post('/api/v1/ads/campaigns', withScope(async (req, scope) => {
    const b = body(req);
    const saved = await ads.saveDraft(scope, b.platform === 'google' ? 'google' : 'meta', b.spec || {}, { id: b.id || null });
    return { project: scope.projectId, ...saved };
  }));
  app.post('/api/v1/ads/campaigns/:id/submit', withScope(async (req, scope, reply) => {
    const b = body(req);
    if (b.confirm !== true) return sendError(reply, 400, 'confirm_required', 'Send "confirm": true to submit this campaign (it is created PAUSED at the platform).');
    const r = await ads.submitCampaign(scope, req.params.id, { verified: b.verified === true });
    return { project: scope.projectId, id: Number(req.params.id), submitted: true, ids: r.ids };
  }, { admin: true }));
}
