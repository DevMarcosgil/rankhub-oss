// src/routes/mobile-k.js - lane K: the phone screens (GET pages, ?format=json for the same data). Each route answers 404 while its
// flag is off, so with every flag off the site is what it was. Reads are 'read'; the pin save and the file upload are 'write'
// (src/security.js permissionFor: a POST here is a write). Money screens need money.view (field roles), else 403.
import { ctx } from './simple.js';
import * as K from '../crm/mobile-k.js';
import * as team from '../field/team.js';

const wantsJson = (req) => String(req.query?.format || '') === 'json' || String(req.headers?.accept || '').startsWith('application/json');

export default async function mobileKRoutes(app) {
  const auth = async (req, reply) => { if (!req.auth) return reply.redirect('/login'); };
  const gate = (flag) => async (req, reply) => { if (!K.mobileOn(flag)) return reply.code(404).send({ error: 'not_found' }); };
  const scopeOf = async (req) => {
    const { projects, project } = await ctx(req);
    if (!project) return null;
    return { projects, project, scope: { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id, role: req.auth.user.role } };
  };
  const guard = (flag, fn) => ({ preHandler: [auth, gate(flag)] , handler: async (req, reply) => {
    const c = await scopeOf(req);
    if (!c) return reply.redirect('/onboarding');
    try { return await fn(req, reply, c); } catch (e) {
      if (!e.crm) throw e;
      if (wantsJson(req)) return reply.code(e.statusCode || 400).send({ error: e.message });
      return reply.code(e.statusCode || 400).page('mobile-k/error.ejs', { title: 'Phone', auth: req.auth, projects: c.projects, project: c.project, embed: false, message: e.message });
    }
  } });
  const moneyOf = async (scope) => (await team.permissionsFor(scope)).has('money.view');
  const page = (reply, view, c, req, title, vm) => reply.page(`mobile-k/${view}.ejs`, { title, auth: req.auth, projects: c.projects, project: c.project, embed: false, vm, query: req.query || {} });
  const pq = (c) => `?project=${c.project.id}`;

  // GHL-250: the phone home.
  app.get('/crm/mobile', guard('mobileHome', async (req, reply, c) => {
    const moneyView = await moneyOf(c.scope);
    const [pins, data] = await Promise.all([K.getPins(c.scope), K.homeData(c.scope, { moneyView })]);
    const vm = { ...data, tiles: K.pickTiles(pins, { moneyView }), all_tiles: K.TILES.filter((t) => (t.needs !== 'money' || moneyView) && (!t.flag || K.mobileOn(t.flag))), pinned: pins, money_view: moneyView };
    if (wantsJson(req)) return vm;
    return page(reply, 'home', c, req, 'Phone home', vm);
  }));
  app.post('/crm/mobile/pins', guard('mobileHome', async (req, reply, c) => {
    const r = await K.savePins(c.scope, req.body?.tiles ?? req.body?.keys);
    return wantsJson(req) ? r : reply.redirect(`/crm/mobile${pq(c)}`, 303);
  }));

  // GHL-184: invoices on the phone (money.view only).
  app.get('/crm/mobile/invoices', guard('mobileInvoices', async (req, reply, c) => {
    if (!(await moneyOf(c.scope))) return reply.code(403).send({ error: 'permission_denied', message: 'Invoices need the money.view permission.' });
    const vm = await K.phoneInvoices(c.scope, { view: String(req.query?.view || 'unpaid') });
    if (wantsJson(req)) return vm;
    return page(reply, 'invoices', c, req, 'Invoices', vm);
  }));

  // D-A6-114 (with GHL-258/259): one appointment screen, tabs for details, people, answers, notes, activity and payments.
  app.get('/crm/mobile/appointments/:id', guard('mobileAppointment', async (req, reply, c) => {
    const moneyView = await moneyOf(c.scope);
    const vm = await K.appointmentScreen(c.scope, req.params.id, { moneyView });
    vm.tab = K.APPT_TABS.includes(String(req.query?.tab)) ? String(req.query.tab) : 'details';
    vm.money_view = moneyView;
    if (wantsJson(req)) return vm;
    return page(reply, 'appointment', c, req, 'Appointment', vm);
  }));

  // D-A6-113: the files tab on a contact.
  app.get('/crm/mobile/contacts/:id/files', guard('mobileContactFiles', async (req, reply, c) => {
    const vm = await K.contactFiles(c.scope, req.params.id, { projectQuery: pq(c) });
    if (wantsJson(req)) return vm;
    return page(reply, 'files', c, req, 'Files', vm);
  }));
  app.post('/crm/mobile/contacts/:id/files', guard('mobileContactFiles', async (req, reply, c) => {
    const r = await K.addContactFile(c.scope, { ...(req.body || {}), contact_id: req.params.id });
    return wantsJson(req) ? r : reply.redirect(`/crm/mobile/contacts/${req.params.id}/files${pq(c)}`, 303);
  }));
  app.get('/crm/mobile/contact-files/:id', guard('mobileContactFiles', async (req, reply, c) => {
    const f = await K.readContactFile(c.scope, req.params.id);
    return reply.header('Content-Type', f.mime).header('Content-Disposition', `attachment; filename="${f.filename.replace(/["\r\n]/g, '')}"`).header('X-Content-Type-Options', 'nosniff').header('Cache-Control', 'private, no-store').send(f.buffer);
  }));

  app.post('/crm/mobile/contact-files/:id/delete', guard('mobileContactFiles', async (req, reply, c) => {
    const r = await K.deleteContactFile(c.scope, req.params.id);
    return wantsJson(req) ? r : reply.redirect(`/crm/mobile/contacts/${r.contact_id}/files${pq(c)}`, 303);
  }));

  // D-A6-106: notification problem checker. The test push is the existing POST /account/push/test (own devices only).
  app.get('/crm/mobile/notifications', guard('mobileNotifyCheck', async (req, reply, c) => {
    const server = await K.notifyServerFacts(c.scope);
    let browser = {};
    try { const b = JSON.parse(String(req.query?.browser || '{}')); browser = { permission: ['granted', 'denied', 'default', 'unsupported'].includes(b.permission) ? b.permission : undefined, online: typeof b.online === 'boolean' ? b.online : undefined, serviceWorker: typeof b.serviceWorker === 'boolean' ? b.serviceWorker : undefined, pushManager: typeof b.pushManager === 'boolean' ? b.pushManager : undefined, standalone: b.standalone === true, ios: b.ios === true, native: b.native === true }; } catch { /* no browser facts */ }
    const vm = { server, checks: K.notifyChecks(browser, server) };
    if (wantsJson(req)) return vm;
    return page(reply, 'notifications', c, req, 'Notification check', vm);
  }));
}
