// Lane I (2026-10-30, migration 331): Settings > Company (profile, preferences, share defaults, seat cap, lead sources),
// the signed-in person's own profile (/account/profile) and the catalog CSV download. Logic: src/field/settings-i.js.
import { q } from '../db.js';
import { wantsJson } from '../security.js';
import * as si from '../field/settings-i.js';
import * as core from '../field/settings-core.js';
import * as team from '../field/team.js';
import * as emailChange from '../account-email.js';
import * as acct from '../crm/account-w16.js'; // W1.6

export default async function settingsIRoutes(app) {
  const projectFor = async (req) => {
    const want = Number(req.query?.project || req.body?.project || req.cookies?.rh_project || 0);
    const mine = await q('SELECT id, name FROM projects WHERE workspace_id = ? ORDER BY id LIMIT 200', [req.auth.workspace.id]);
    return mine.find((p) => Number(p.id) === want) || mine[0] || null;
  };
  const scopeOf = (req, project) => ({ workspaceId: req.auth.workspace.id, projectId: project?.id ?? null, userId: req.auth.user.id });
  const browser = (req) => { if (req.auth.kind !== 'session') { const e = new Error('A signed-in browser session is required.'); e.crm = true; e.statusCode = 403; throw e; } };
  const back = (reply, path, kind, text) => reply.redirect(`${path}?${new URLSearchParams({ [kind]: text })}`, 303);

  const companyPage = async (req, reply) => {
    const project = await projectFor(req);
    const s = scopeOf(req, project);
    const [profile, shares, sources] = await Promise.all([si.readProfile(s), si.listShareDefaults(s), project ? q('SELECT id, name, archived_at FROM crm_lead_sources WHERE workspace_id=? AND project_id=? ORDER BY position, name', [s.workspaceId, project.id]) : []]);
    const switches = await acct.getToggles(s.workspaceId); const sample = project ? await acct.sampleStatus(s) : { present: false, contacts: 0, companies: 0, deals: 0, tasks: 0 };
    const data = { title: 'Company', auth: req.auth, projects: [], project: null, embed: false, page: { slug: 'company', title: 'Company' }, current: project, switches, switchDefs: acct.TOGGLES, sample, registrationTypes: core.REGISTRATION_TYPES, profile, shares, sources, units: core.UNITS, currencies: core.CURRENCIES,
      message: String(req.query.message || ''), error: String(req.query.error || '') };
    if (wantsJson(req)) { const { auth, ...rest } = data; return reply.send(rest); }
    return reply.page('settings/company.ejs', data);
  };
  const run = (path, fn) => async (req, reply) => {
    try {
      browser(req);
      const project = await projectFor(req);
      const out = await fn(req, scopeOf(req, project), project);
      return wantsJson(req) ? (out ?? { ok: true }) : back(reply, path, 'message', 'Saved.');
    } catch (e) {
      if (!e.crm) throw e;
      return wantsJson(req) ? reply.code(e.statusCode || 400).send({ error: e.message }) : back(reply, path, 'error', e.message);
    }
  };
  app.get('/settings/company', companyPage);
  app.post('/settings/company', run('/settings/company', async (req, s) => {
    const b = req.body || {};
    const part = String(b.part || 'company');
    if (part === 'company') return si.saveCompany(s, b);
    if (part === 'preferences') {
      const controls = b.preferences_checkboxes === '1' ? { limit_costing_to_managers: '0', proposal_rep_signature: '0' } : {};
      return si.savePreferences(s, { ...controls, ...b });
    }
    if (part === 'share') return si.saveShareDefault(s, b);
    if (part === 'lead-source') return si.reassignLeadSource(s, b);
    if (part === 'switches') return acct.saveToggles(s, b); // W1.6 D-A1-102
    if (part === 'sample-add') return acct.addSampleData(s); // W1.6 D-A1-038
    if (part === 'sample-remove') return acct.removeSampleData(s);
    const e = new Error('Unknown form'); e.crm = true; throw e;
  }));

  const profilePage = async (req, reply) => {
    const s = scopeOf(req, null);
    const data = { title: 'Your profile', auth: req.auth, projects: [], project: null, embed: false, page: { slug: 'profile', title: 'Your profile' }, profile: await si.readUserProfile(s), signature: await acct.readSignature(s), signatureModes: acct.SIGNATURE_MODES, message: String(req.query.message || ''), error: String(req.query.error || '') };
    if (wantsJson(req)) { const { auth, ...rest } = data; return reply.send(rest); }
    return reply.page('account/profile.ejs', data);
  };
  app.get('/account/profile', profilePage);
  app.post('/account/profile', { config: { permission: 'read' } }, run('/account/profile', (req, s) => si.saveUserProfile(s, req.body || {})));

  // RX-w6-27: change the sign-in email with a code sent to the new address.
  app.post('/account/email-change', { config: { permission: 'read' } }, run('/account/profile', (req, s) => {
    const b = req.body || {}; const me = { userId: s.userId, workspaceId: s.workspaceId };
    return b.code ? emailChange.confirmEmailChange(me, b) : emailChange.requestEmailChange(me, b);
  }));

  // Catalog CSV: the import's own header with a uuid column, so the file can be edited and uploaded again.
  app.get('/field/catalog/export.csv', async (req, reply) => {
    const project = await projectFor(req);
    if (!project) return reply.code(404).send({ error: 'no_project' });
    const s = scopeOf(req, project);
    if (!(await team.can(s, 'money.view'))) return reply.code(403).send({ error: 'needs_money_view' });
    return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').header('Content-Disposition', 'attachment; filename="catalog.csv"').send(await si.exportCsv(s));
  });
}
