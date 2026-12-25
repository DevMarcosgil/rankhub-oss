// W9.2 phone endpoints: allowed calling countries, the calls report, and the pool change log. Each one calls the same function the Phone
// page calls, with the caller's own workspace and project. Each route answers 404 while its flag is off, so with every flag off the API
// is exactly what it was on main. Changing the countries is an owner or admin session action: an API key never holds the admin
// permission (security.js can()), so a key gets 403 on the POST.
// Mounted from src/api/v1.js: GET/POST /api/v1/phone/countries, GET /api/v1/phone/report, GET /api/v1/phone/pool-changes.
import { one } from '../db.js';
import { can } from '../security.js';
import * as P from '../crm/phone/store.js';
import * as W92 from '../crm/phone/w92.js';
import { config } from '../config.js';

const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
const off = (reply) => reply.code(404).send({ error: 'not_found', message: 'Not available on this server.' });

export function phoneW92Routes(app, { sendError }) {
  // The project must belong to the key's workspace; anything else looks like no project.
  const scopeFor = async (req, projectId) => {
    const p = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [Number(projectId) || 0, req.auth.workspace.id]);
    return p ? { workspaceId: req.auth.workspace.id, projectId: Number(p.id), userId: req.auth.user?.id ?? null, role: req.auth.user?.role } : null;
  };
  const withScope = (flag, handler, { admin = false } = {}) => async (req, reply) => {
    if (!flag()) return off(reply);
    const projectId = req.method === 'GET' ? req.query.project : body(req).project;
    const scope = await scopeFor(req, projectId);
    if (!scope) return sendError(reply, 404, 'unknown_project', 'Send "project": <id> of a project in this workspace.');
    if (admin && !can(req.auth, 'admin')) return sendError(reply, 403, 'permission_denied', 'Only an owner or admin can change the phone system.');
    try { return await handler(req, scope, reply); } catch (e) {
      if (!e.crm) throw e;
      return sendError(reply, e.statusCode || 400, 'phone_refused', e.message);
    }
  };

  app.get('/api/v1/phone/countries', withScope(() => !!config.crm?.phoneCountryGuard, async (req, scope) => ({
    project: scope.projectId, enabled: true, countries: await W92.listCallCountries(scope),
    options: W92.countryOptions(), // lane C D-A2-068: the W9.2 list, plus the Caribbean +1 countries with CRM_PHONE_NANP_SPLIT
  })));
  app.post('/api/v1/phone/countries', withScope(() => !!config.crm?.phoneCountryGuard, async (req, scope) => W92.saveCallCountries(scope, body(req)), { admin: true }));
  app.get('/api/v1/phone/report', withScope(() => !!config.crm?.callReportV2, async (req, scope) => P.callReport(scope, { range: req.query.range, viewer: { manager: can(req.auth, 'admin'), userId: scope.userId } })));
  app.get('/api/v1/phone/pool-changes', withScope(() => !!config.crm?.phonePoolLog, async (req, scope) => ({ project: scope.projectId, changes: await W92.listPoolChanges(scope) })));
}
