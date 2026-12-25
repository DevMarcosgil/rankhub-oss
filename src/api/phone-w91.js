// W9.1 phone endpoints: texts analytics and restriction history (read only), and working hours for inbound calls (read, and an owner or
// admin write). Each one calls the same function the Phone page calls, scoped to the caller's workspace and project. Each route
// answers 404 while its flag is off, so with every flag off the API is what it was on main. Saving hours is an owner or admin session
// action: an API key never holds the admin permission (security.js can()), so a key gets 403 on the POST.
// Mounted from src/api/v1.js: GET /api/v1/phone/messaging, GET and POST /api/v1/phone/call-hours. Lane C (2026-11-13) adds, each behind
// its own flag: analytics_v2 (CRM_SMS_ANALYTICS_V2), quality (CRM_SMS_QUALITY) and daily_limit (CRM_SMS_RAMP) on the messaging read.
import { one } from '../db.js';
import { can } from '../security.js';
import * as CH from '../crm/phone/call-hours-db.js';
import * as MSG from '../crm/phone/messaging-report.js';
import * as SQ from '../crm/phone/sms-quality.js'; // lane C D-A2-011 / D-A2-053 / D-A2-055 (each behind its own flag)

const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
const off = (reply) => reply.code(404).send({ error: 'not_found', message: 'Not available on this server.' });

export function phoneW91Routes(app, { sendError }) {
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
    if (admin && !can(req.auth, 'admin')) return sendError(reply, 403, 'permission_denied', 'Only an owner or admin can change working hours.');
    try { return await handler(req, scope, reply); } catch (e) {
      if (!e.crm) throw e;
      return sendError(reply, e.statusCode || 400, 'phone_refused', e.message);
    }
  };

  app.get('/api/v1/phone/messaging', withScope(() => MSG.analyticsOn() || MSG.restrictionLogOn() || SQ.qualityOn() || SQ.rampOn(), async (req, scope) => {
    const range = MSG.RANGES[req.query.range] ? req.query.range : '30d';
    const out = { project: scope.projectId, range };
    if (MSG.analyticsOn()) out.analytics = await MSG.messagingAnalytics(scope, range);
    if (MSG.analyticsOn() && MSG.analyticsV2On()) out.analytics_v2 = await MSG.analyticsV2(scope, range); // lane C D-A2-055
    if (MSG.restrictionLogOn()) out.restrictions = await MSG.restrictionHistory(scope, range);
    if (SQ.qualityOn()) { const e = await SQ.evaluate(scope); out.quality = { level: e.level, reasons: e.reasons, attempted: e.attempted, failed_rate: e.failed_rate, opt_out_rate: e.opt_out_rate, settings: e.settings }; } // lane C D-A2-011 (read only: no log line)
    if (SQ.rampOn()) out.daily_limit = await SQ.capProgress(scope); // lane C D-A2-053
    return out;
  }));
  app.get('/api/v1/phone/call-hours', withScope(() => CH.hoursOn(), async (req, scope) => ({ project: scope.projectId, hours: await CH.listHours(scope) })));
  app.post('/api/v1/phone/call-hours', withScope(() => CH.hoursOn(), async (req, scope) => CH.saveHours(scope, body(req)), { admin: true }));
}
