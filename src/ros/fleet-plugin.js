import { buildRosNativeShellLocals } from './ros-native-shell.js';
import { directOwner } from '../launch/feature-panel.js';
import { readFleet, changeFleet } from './fleet-care.js';
import { toCsv } from '../util/csv.js';
import { fleetCalendar } from './fleet-schedule.js';

export function registerFleetRoutes(app, store) {
  async function owner(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    if (!directOwner(req.auth)) return reply.code(403).send({ error: 'owner_only' });
    if (req.query.project !== String(req.packScope.projectId)) return reply.code(404).send({ error: 'project_not_found' });
  }
  async function page(req, reply, error = null) {
    const projectId = req.packScope.projectId;
    const csv = req.method === 'GET' && req.query.format === 'csv';
    const view = await readFleet(req.packScope, req.query.key, csv ? req.query.year || '' : null);
    if (csv) {
      const fields = ['unit', 'key', 'on', 'action', 'title', 'miles', 'hours', 'insurance', 'registration', 'note', 'vendor'];
      if (view.money) fields.push('costCents');
      return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="fleet-log-' + view.year + '.csv"')
        .send(toCsv(fields.map(key => ({ key })), view.history.map(row => ({ ...row, unit: view.selected.name, key: view.selected.key }))));
    }
    if (req.query.format === 'json') return reply.send({ view });
    if (req.method === 'GET' && req.query.format === 'ics') {
      return reply.type('text/calendar; charset=utf-8').header('Content-Disposition', 'attachment; filename="fleet-dates.ics"')
        .send(fleetCalendar(req.packScope, view));
    }
    const settings = await store.getSettingsData({ projectId });
    const shell = buildRosNativeShellLocals(req, settings, {
      projectId, classicHref: '/ros/equipment?project=' + projectId,
      backHref: '/ros/grow/resources?project=' + projectId, backLabel: 'Resource board'
    });
    return reply.view('ros/page-fleet.ejs', { ...shell, view, projectId, error });
  }
  app.get('/ros/grow/fleet', { preHandler: owner }, async (req, reply) => {
    try { return await page(req, reply); }
    catch (err) { if (!err.crm) throw err; return reply.code(err.statusCode).send({ error: err.message }); }
  });
  app.post('/ros/grow/fleet', { preHandler: owner }, async (req, reply) => {
    try {
      const result = await changeFleet(req.packScope, req.body);
      return reply.redirect('/ros/grow/fleet?project=' + req.packScope.projectId + '&key=' + encodeURIComponent(result.key) + '#unit', 303);
    } catch (err) {
      if (!err.crm) throw err;
      reply.code(err.statusCode);
      if ([400, 409].includes(err.statusCode) && req.headers.accept?.includes('text/html')) return page(req, reply, err.message);
      return reply.send({ error: err.message });
    }
  });
}
