// SITE_LIVE_EDIT endpoints: live-edit a native site's DRAFT design tokens, custom CSS layer and
// feature toggles over REST — the exact surface the MCP site_* tools call, so both stay in parity.
// Every route answers 404 while SITE_LIVE_EDIT is off. Writes change the draft only and are
// effective in the preview render immediately (pages are drawn from the database per request;
// there is no cache to bust). Going live is POST /publish: a thin call into the existing
// store.publishSite, refused without "confirm": true and owner/admin only, like every other
// publish-class action. Writes need an owner or admin: an API key never holds the admin
// permission (security.js can()), so a key gets 403 on the POSTs. Mounted from src/api/v1.js:
//   GET  /api/v1/sites/live-edit/theme     the draft theme tokens (+ the published ones)
//   POST /api/v1/sites/live-edit/theme     set theme tokens on the draft (versioned)
//   GET  /api/v1/sites/live-edit/css       the draft live-edit CSS layer
//   POST /api/v1/sites/live-edit/css       set it (sanitized; "" clears; versioned)
//   GET  /api/v1/sites/live-edit/features  the site's real feature toggles with draft/live states
//   POST /api/v1/sites/live-edit/feature   flip one toggle by name (versioned)
//   GET  /api/v1/sites/live-edit/history   the style version history
//   POST /api/v1/sites/live-edit/rollback  restore one version exactly (versioned itself)
//   POST /api/v1/sites/live-edit/publish   confirm-gated publish of the draft
import { one } from '../db.js';
import { can } from '../security.js';
import { config } from '../config.js';
import * as LE from '../sites/live-edit.js';

const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
const off = (reply) => reply.code(404).send({ error: 'not_found', message: 'Not available on this server.' });

export function siteLiveEditRoutes(app, { sendError }) {
  // Project scoping, the established API semantics: a missing or malformed "project" is a 400;
  // a well-formed project that is not in this workspace is a 404 (ids never leak across workspaces).
  const scopeFor = async (req, reply, rawProject) => {
    if (rawProject === undefined || rawProject === null || rawProject === '' || !/^\d+$/.test(String(rawProject))) {
      sendError(reply, 400, 'bad_request', 'Send "project": <id> of a project in this workspace.');
      return null;
    }
    const p = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [Number(rawProject), req.auth.workspace.id]);
    if (!p) { sendError(reply, 404, 'unknown_project', 'No such project in this workspace.'); return null; }
    return { workspaceId: req.auth.workspace.id, projectId: Number(p.id), userId: req.auth.user?.id ?? null, admin: can(req.auth, 'admin') };
  };
  const withScope = (handler, { admin = false } = {}) => async (req, reply) => {
    if (!config.crm?.siteLiveEdit) return off(reply);
    const raw = req.method === 'GET' ? req.query.project : body(req).project;
    const scope = await scopeFor(req, reply, raw);
    if (!scope) return undefined;
    if (admin && !scope.admin) return sendError(reply, 403, 'permission_denied', 'Only an owner or admin can change a site\'s style.');
    try { return await handler(req, scope, reply); } catch (e) {
      if (!e.crm) throw e;
      return sendError(reply, e.statusCode || 400, 'site_live_edit_refused', e.message);
    }
  };
  const siteIdOf = (req) => (req.method === 'GET' ? req.query.site_id : body(req).site_id);

  app.get('/api/v1/sites/live-edit/theme', withScope(async (req, scope) => ({ project: scope.projectId, ...(await LE.getTheme(scope, { site_id: siteIdOf(req) })) })));
  app.post('/api/v1/sites/live-edit/theme', withScope(async (req, scope) => ({ project: scope.projectId, ...(await LE.setTheme(scope, { site_id: siteIdOf(req), theme: body(req).theme })) }), { admin: true }));
  app.get('/api/v1/sites/live-edit/css', withScope(async (req, scope) => ({ project: scope.projectId, ...(await LE.getCss(scope, { site_id: siteIdOf(req) })) })));
  app.post('/api/v1/sites/live-edit/css', withScope(async (req, scope) => ({ project: scope.projectId, ...(await LE.setCss(scope, { site_id: siteIdOf(req), css: body(req).css })) }), { admin: true }));
  app.get('/api/v1/sites/live-edit/features', withScope(async (req, scope) => ({ project: scope.projectId, ...(await LE.listFeatures(scope, { site_id: siteIdOf(req) })) })));
  app.post('/api/v1/sites/live-edit/feature', withScope(async (req, scope) => ({ project: scope.projectId, ...(await LE.setFeature(scope, { site_id: siteIdOf(req), feature: body(req).feature, enabled: body(req).enabled })) }), { admin: true }));
  app.get('/api/v1/sites/live-edit/history', withScope(async (req, scope) => ({ project: scope.projectId, ...(await LE.history(scope, { site_id: siteIdOf(req) })) })));
  app.post('/api/v1/sites/live-edit/rollback', withScope(async (req, scope) => ({ project: scope.projectId, ...(await LE.rollback(scope, { site_id: siteIdOf(req), version_id: body(req).version_id })) }), { admin: true }));
  app.post('/api/v1/sites/live-edit/publish', withScope(async (req, scope, reply) => {
    if (body(req).confirm !== true) return sendError(reply, 409, 'confirm_required', 'Publishing puts the draft live on the public site. Re-send with "confirm": true.');
    return { project: scope.projectId, ...(await LE.publish(scope, { site_id: siteIdOf(req) })) };
  }, { admin: true }));
}
