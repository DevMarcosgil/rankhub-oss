// src/routes/pm-facility-links.js — PM Facility Links routes (migration 895, 2026-12-20).
// Dark behind PM_FACILITY_LINKS=1 (default OFF): with the flag off, EVERY endpoint below answers 404,
// public and staff alike. Public pages live under /share/ (the /share/ prefix is public in
// src/security.js; the token is the credential). Staff endpoints are session-authenticated by the
// global security hook and follow the repo's CSRF pattern (rh_csrf cookie + _csrf body field, enforced
// by src/security.js for every non-safe method). Scope rules follow the house pattern: a malformed
// scope parameter is a 400, a well-formed but unresolved one is a 404.
// The existing owner portal (src/routes/pm-share.js) and the Beattyville public page
// (src/routes/facility-public.js) are NOT touched by this file.
import { q } from '../db.js';
import { consumeRateLimit, wantsJson } from '../security.js';
import { createFacilityCardEditorService, listProjectAssigneeContacts } from '../field/facility-card-editor.js';
import * as maintStore from '../field/maintenance.js';
import * as jobsOrg from '../field/jobs-org.js';
import {
  isPmFacilityLinksEnabled, isPmFacilityRemindersEnabled,
  mintFacilityLink, readFacilityLink, revokeFacilityLink, bumpFacilityLinkViews,
  ownerFinancialView, workerView, completeCardFromLink, reportProblemFromLink,
  instantiateTemplate, getOnboarding, recordOnboardingStep,
  buildPmCardCalendar, sendDueReminders, propertyCardsPage,
  renderOwnerFinancialHtml, renderWorkerHtml, renderOnboardingHtml, renderCardsCalendarHtml,
  buildOwnerStatementPdfDoc,
  STARTER_TEMPLATES, PM_FACILITY_ROLES, ONBOARDING_STEPS,
} from '../pm/facility-links.js';
import { sendMail } from '../integrations/mail.js';
import { docPdf } from '../engines/doc-pdf.js';

const TOKEN = /^[a-f0-9]{32}$/;
const INT = /^\d+$/;

export default async function pmFacilityLinksPlugin(app, opts = {}) {
  const env = opts.env || process.env;
  const on = () => isPmFacilityLinksEnabled(env);
  const editor = opts.editor || createFacilityCardEditorService({
    maintStore, templateStore: jobsOrg,
    queryContacts: (scope) => listProjectAssigneeContacts(scope, q),
    // D5: the PM surface reuses the existing card editor service. It is surfaced here under the
    // PM_FACILITY_LINKS flag (the editor's own FACILITY_CARD_EDITOR flag stays as-is for the
    // field surface), so the service is constructed enabled for this mount only.
    env: { ...env, FACILITY_CARD_EDITOR: '1' },
  });

  const notFound = (req, reply) => { reply.code(404); return wantsJson(req) ? { error: 'not_found' } : 'Not found'; };
  const failOut = (req, reply, e) => {
    if (!e || (e.statusCode == null && !e.crm)) throw e;
    reply.code(e.statusCode || 400);
    return wantsJson(req) ? { error: e.message } : e.message;
  };
  // Staff scope: workspace from the session only; project/property from params.
  // Malformed (present, not a plain integer) -> 400; well-formed but not this workspace's -> 404.
  async function staffScope(req, reply) {
    const user = req.auth?.user || req.user || null;
    const workspaceId = Number(user?.workspace_id || user?.workspaceId || req.auth?.workspace?.id || 0);
    if (!user || !workspaceId) { reply.code(401).send({ error: 'Authentication required' }); return null; }
    const rawProject = req.body?.project_id ?? req.body?.project ?? req.query?.project_id ?? req.query?.project;
    const rawProperty = req.body?.property_id ?? req.query?.property_id ?? req.query?.property;
    if (rawProject != null && rawProject !== '' && !INT.test(String(rawProject))) { reply.code(400).send({ error: 'Malformed project parameter' }); return null; }
    if (rawProperty != null && rawProperty !== '' && !INT.test(String(rawProperty))) { reply.code(400).send({ error: 'Malformed property parameter' }); return null; }
    const projectId = Number(rawProject || 0);
    if (!projectId) { reply.code(400).send({ error: 'Project parameter is required' }); return null; }
    const proj = await q('SELECT id FROM projects WHERE id=? AND workspace_id=?', [projectId, workspaceId]).then((r) => r[0]).catch(() => null);
    if (!proj) { reply.code(404).send({ error: 'Project not found' }); return null; }
    const scope = { workspaceId, projectId, userId: Number(user.id || 0) };
    if (rawProperty != null && rawProperty !== '') {
      const prop = await q('SELECT id FROM pm_properties WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [Number(rawProperty), workspaceId, projectId]).then((r) => r[0]).catch(() => null);
      if (!prop) { reply.code(404).send({ error: 'Property not found' }); return null; }
      scope.propertyId = Number(rawProperty);
    }
    return scope;
  }
  const slow = async (req, reply, key, limit) => {
    if (await consumeRateLimit(`${key}:${req.ip}`, { limit, seconds: 900 })) return false;
    reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited' });
    return true;
  };
  const headers = (reply) => reply.header('X-Robots-Tag', 'noindex').header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer');

  // ---------- public: owner-financial link (D1/D2/D3) ----------
  app.get('/share/owner-financial/:token', async (req, reply) => {
    if (!on()) return notFound(req, reply);
    headers(reply);
    if (await slow(req, reply, 'pm-fin', 300)) return reply;
    const link = await readFacilityLink('owner_financial', req.params.token);
    if (!link) return notFound(req, reply);
    const vm = await ownerFinancialView(link, { asOf: String(req.query?.as_of || '') || undefined });
    if (wantsJson(req)) return vm;
    await bumpFacilityLinkViews(link);
    return reply.type('text/html').send(renderOwnerFinancialHtml({ ...vm, token_for_forms: link.token }));
  });

  // ---------- public: owner-statement PDF snapshot (owner-financial link only) ----------
  // Same token, same view model as the page, rendered through the shipped doc-PDF
  // engine (src/engines/doc-pdf.js). There is deliberately NO worker PDF route:
  // the worker link carries no financial data and gets no snapshot.
  app.get('/share/owner-financial/:token/pdf', async (req, reply) => {
    if (!on()) return notFound(req, reply);
    headers(reply);
    if (await slow(req, reply, 'pm-fin-pdf', 120)) return reply;
    const link = await readFacilityLink('owner_financial', req.params.token);
    if (!link) return notFound(req, reply);
    const vm = await ownerFinancialView(link, { asOf: String(req.query?.as_of || '') || undefined });
    const buf = await docPdf(buildOwnerStatementPdfDoc(vm));
    await bumpFacilityLinkViews(link);
    const fname = `owner-statement-${Number(link.property_id)}.pdf`;
    return reply.type('application/pdf').header('Content-Disposition', `attachment; filename="${fname}"`).send(buf);
  });

  // ---------- public: per-worker maintenance link (D4) ----------
  app.get('/share/worker/:token', async (req, reply) => {
    if (!on()) return notFound(req, reply);
    headers(reply);
    if (await slow(req, reply, 'pm-worker', 300)) return reply;
    const link = await readFacilityLink('worker', req.params.token);
    if (!link) return notFound(req, reply);
    const vm = await workerView(link);
    if (wantsJson(req)) return vm;
    await bumpFacilityLinkViews(link);
    return reply.type('text/html').send(renderWorkerHtml({ ...vm, token_for_forms: link.token }));
  });
  app.post('/share/worker/:token/report', async (req, reply) => {
    if (!on()) return notFound(req, reply);
    headers(reply);
    if (await slow(req, reply, 'pm-worker-post', 300)) return reply;
    const token = String(req.params.token || '');
    if (!TOKEN.test(token)) return notFound(req, reply);
    const link = await readFacilityLink('worker', token);
    if (!link) return notFound(req, reply);
    try {
      const out = await reportProblemFromLink(link, req.body || {});
      if (wantsJson(req)) return { ok: true, request: out };
      return reply.redirect(`/share/worker/${token}?saved=report`, 303);
    } catch (e) { return failOut(req, reply, e); }
  });
  app.post('/share/worker/:token/cards/:rule_id/complete', async (req, reply) => {
    if (!on()) return notFound(req, reply);
    headers(reply);
    if (await slow(req, reply, 'pm-worker-post', 300)) return reply;
    const token = String(req.params.token || '');
    if (!TOKEN.test(token)) return notFound(req, reply);
    if (!INT.test(String(req.params.rule_id))) { reply.code(400); return { error: 'Malformed card id' }; }
    const link = await readFacilityLink('worker', token);
    if (!link) return notFound(req, reply);
    try {
      const out = await completeCardFromLink(link, req.params.rule_id, req.body || {});
      if (wantsJson(req)) return { ok: true, completion: out };
      return reply.redirect(`/share/worker/${token}?saved=complete`, 303);
    } catch (e) { return failOut(req, reply, e); }
  });

  // ---------- staff (Classic): onboarding ----------
  app.get('/api/pm/facility/onboarding', async (req, reply) => {
    if (!on()) return notFound(req, reply);
    const scope = await staffScope(req, reply); if (!scope) return reply;
    if (!scope.propertyId) return reply.code(400).send({ error: 'Property parameter is required' });
    try { return await getOnboarding(scope, scope.propertyId); } catch (e) { return failOut(req, reply, e); }
  });
  app.post('/api/pm/facility/onboarding/step', async (req, reply) => {
    if (!on()) return notFound(req, reply);
    const scope = await staffScope(req, reply); if (!scope) return reply;
    if (!scope.propertyId) return reply.code(400).send({ error: 'Property parameter is required' });
    const b = req.body || {};
    const step = String(b.step || '');
    if (!ONBOARDING_STEPS.some((s) => s.key === step)) return reply.code(400).send({ error: 'Unknown onboarding step' });
    try {
      const data = {};
      let extra = {};
      if (step === 'template') {
        const key = String(b.template_key || '');
        if (!STARTER_TEMPLATES[key]) return reply.code(400).send({ error: 'Unknown template' });
        extra = await instantiateTemplate(scope, scope.propertyId, key, { saveCard: (s, p) => editor.saveCard(s, p), listTemplates: (s) => jobsOrg.listJobTemplates(s) });
        data.template_key = key; data.cards_seeded = extra.cards.length;
      }
      if (step === 'cards') {
        const rules = await q('SELECT COUNT(*) AS n FROM field_maintenance_rules WHERE workspace_id=? AND project_id=? AND property_id=? AND active=1', [scope.workspaceId, scope.projectId, scope.propertyId]);
        data.cards_present = Number(rules[0]?.n || 0);
      }
      if (step === 'people') {
        data.roles = PM_FACILITY_ROLES.map((r) => r.key);
        if (b.assignments != null) data.assignments = b.assignments;
      }
      if (step === 'links') {
        const owner = await mintFacilityLink(scope, { property_id: scope.propertyId, kind: 'owner_financial', contact_id: b.owner_contact_id });
        const worker = await mintFacilityLink(scope, { property_id: scope.propertyId, kind: 'worker', contact_id: b.worker_contact_id });
        extra = { links: { owner_financial: { path: owner.path, token: owner.token }, worker: { path: worker.path, token: worker.token } } };
        data.links_issued = ['owner_financial', 'worker'];
      }
      const state = await recordOnboardingStep(scope, scope.propertyId, step, data);
      return { ok: true, state, ...extra };
    } catch (e) { return failOut(req, reply, e); }
  });
  // Classic onboarding page (server-rendered stepper).
  app.get('/pm/facility/onboarding', async (req, reply) => {
    if (!on()) return notFound(req, reply);
    const scope = await staffScope(req, reply); if (!scope) return reply;
    if (!scope.propertyId) return reply.code(400).send({ error: 'Property parameter is required' });
    try {
      const state = await getOnboarding(scope, scope.propertyId);
      return reply.type('text/html').send(renderOnboardingHtml(state, { projectId: scope.projectId }));
    } catch (e) { return failOut(req, reply, e); }
  });

  // Classic task cards + calendar page (server-rendered HTML; the JSON API below stays as-is).
  app.get('/pm/facility/cards', async (req, reply) => {
    if (!on()) return notFound(req, reply);
    const scope = await staffScope(req, reply); if (!scope) return reply;
    if (!scope.propertyId) return reply.code(400).send({ error: 'Property parameter is required' });
    try {
      const vm = await propertyCardsPage(scope, scope.propertyId, { year: Number(req.query?.year) || undefined });
      return reply.type('text/html').send(renderCardsCalendarHtml(vm, { projectId: scope.projectId }));
    } catch (e) { return failOut(req, reply, e); }
  });

  // ---------- staff (Classic): task cards via the existing editor (D5) ----------
  app.get('/api/pm/facility/cards', async (req, reply) => {
    if (!on()) return notFound(req, reply);
    const scope = await staffScope(req, reply); if (!scope) return reply;
    if (!scope.propertyId) return reply.code(400).send({ error: 'Property parameter is required' });
    try {
      const state = await editor.getEditorState(scope);
      const rules = state.rules.filter((r) => Number(r.property_id || 0) === scope.propertyId);
      return { enabled: true, rules, contacts: state.contacts, frequencies: state.frequencies, calendar: buildPmCardCalendar(rules, { year: Number(req.query?.year) || undefined }) };
    } catch (e) { return failOut(req, reply, e); }
  });
  app.post('/api/pm/facility/cards', async (req, reply) => {
    if (!on()) return notFound(req, reply);
    const scope = await staffScope(req, reply); if (!scope) return reply;
    if (!scope.propertyId) return reply.code(400).send({ error: 'Property parameter is required' });
    try {
      const saved = await editor.saveCard(scope, { ...(req.body || {}), property_id: scope.propertyId });
      return { ok: true, rule: saved };
    } catch (e) { return failOut(req, reply, e); }
  });
  app.post('/api/pm/facility/cards/:rule_id/delete', async (req, reply) => {
    if (!on()) return notFound(req, reply);
    const scope = await staffScope(req, reply); if (!scope) return reply;
    if (!scope.propertyId) return reply.code(400).send({ error: 'Property parameter is required' });
    if (!INT.test(String(req.params.rule_id))) return reply.code(400).send({ error: 'Malformed card id' });
    try {
      const row = await q('SELECT id FROM field_maintenance_rules WHERE id=? AND workspace_id=? AND project_id=? AND property_id=?', [Number(req.params.rule_id), scope.workspaceId, scope.projectId, scope.propertyId]).then((r) => r[0]);
      if (!row) return reply.code(404).send({ error: 'Task card not found' });
      const result = await editor.removeCard(scope, { rule_id: req.params.rule_id });
      return { ok: true, deleted: result };
    } catch (e) { return failOut(req, reply, e); }
  });

  // ---------- staff (Classic): links ----------
  app.post('/api/pm/facility/links', async (req, reply) => {
    if (!on()) return notFound(req, reply);
    const scope = await staffScope(req, reply); if (!scope) return reply;
    if (!scope.propertyId) return reply.code(400).send({ error: 'Property parameter is required' });
    try {
      const out = await mintFacilityLink(scope, { property_id: scope.propertyId, kind: String(req.body?.kind || ''), contact_id: req.body?.contact_id });
      return { ok: true, link: out };
    } catch (e) { return failOut(req, reply, e); }
  });
  app.post('/api/pm/facility/links/revoke', async (req, reply) => {
    if (!on()) return notFound(req, reply);
    const scope = await staffScope(req, reply); if (!scope) return reply;
    if (!scope.propertyId) return reply.code(400).send({ error: 'Property parameter is required' });
    try {
      const out = await revokeFacilityLink(scope, { property_id: scope.propertyId, kind: String(req.body?.kind || ''), contact_id: req.body?.contact_id });
      return { ok: true, ...out };
    } catch (e) { return failOut(req, reply, e); }
  });

  // ---------- staff: reminders (D7). Sending requires PM_FACILITY_REMINDERS=1 as well; otherwise dry-run. ----------
  app.post('/api/pm/facility/reminders/run', async (req, reply) => {
    if (!on()) return notFound(req, reply);
    const scope = await staffScope(req, reply); if (!scope) return reply;
    try {
      const send = isPmFacilityRemindersEnabled(env) ? (msg) => sendMail(msg) : null;
      return await sendDueReminders(scope, { asOf: String(req.body?.as_of || '') || undefined, send, env, propertyId: scope.propertyId || null });
    } catch (e) { return failOut(req, reply, e); }
  });
}
