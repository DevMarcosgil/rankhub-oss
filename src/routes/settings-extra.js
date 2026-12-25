// Settings pages added by GHL parity wave 2, lane 15 (migrations 304, 307): Domains, Lead scoring, Tracking script, Labs,
// WhatsApp, plus the agency's branded-app request. Everything under /settings is owner/admin only by security.js
// (permissionFor). The only public routes are the two tracking-script paths at the bottom; see the notes there.
import { q, one } from '../db.js';
import { consumeRateLimit, wantsJson } from '../security.js';
import { config } from '../config.js';
import * as core from '../agency/core.js';
import { AgencyError, cleanText, safeUrl } from '../agency/util.js';
import * as scoring from '../crm/scoring.js';
import * as ext from '../crm/ext-tracking.js';
import { getSetting, setSetting } from '../field/settings.js';
import { TOKEN_RE } from '../crm/chat-rules.js';
import { addVideo, deleteVideo } from '../launchpad-video.js';
import { launchpadSteps } from '../tools/crm-launchpad.js';
import * as WA from '../crm/whatsapp.js'; // 2026-10-31: Meta WhatsApp Cloud API connection, templates, webhook

// What an owner can opt into. Each entry is a switch that something in the product really reads.
export const LABS = [
  { key: 'workspace_switcher', title: 'Workspace switcher', body: 'Show the workspace switcher in the top bar when you belong to more than one workspace.', defaultOn: true },
];
const WA_STATUSES = ['draft', 'pending', 'approved', 'rejected'];

export default async function settingsExtraRoutes(app) {
  const projectFor = async (req) => {
    const want = Number(req.query?.project || req.body?.project || req.cookies?.rh_project || 0);
    const mine = await q('SELECT id, name, domain FROM projects WHERE workspace_id = ? ORDER BY id LIMIT 200', [req.auth.workspace.id]);
    const project = mine.find((p) => Number(p.id) === want) || mine[0] || null;
    return { project, projects: mine, scope: project ? { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id } : null };
  };
  const sessionOnly = (req) => { if (req.auth.kind !== 'session') throw new AgencyError(403, 'A signed-in browser session is required.', 'session_required'); };
  const back = (reply, path, project, kind, text) => reply.redirect(`${path}?${new URLSearchParams({ ...(project ? { project: String(project.id) } : {}), [kind]: text })}`, 303);
  const run = (path, fn, { project = true } = {}) => async (req, reply) => {
    const ctx = await projectFor(req);
    try {
      sessionOnly(req);
      if (project && !ctx.scope) throw new AgencyError(400, 'Create a project first.');
      const out = await fn(req, ctx);
      return wantsJson(req) ? (out ?? { ok: true }) : back(reply, path, ctx.project, 'message', out?.message || 'Saved.');
    } catch (e) {
      const status = e.status || e.statusCode;
      if (!(e instanceof AgencyError) && !e.scoring && !e.crm) throw e;
      return wantsJson(req) ? reply.code(status || 400).send({ error: e.code || 'bad_request', message: e.message }) : back(reply, path, ctx.project, 'error', e.message);
    }
  };
  const render = async (req, reply, slug, title, extra) => {
    const ctx = await projectFor(req);
    const data = { title, auth: req.auth, projects: [], project: null, embed: false, page: { slug, title }, slug, current: ctx.project, choices: ctx.projects, message: String(req.query.message || ''), error: String(req.query.error || ''), appUrl: config.appUrl, ...(await extra(ctx, req)) };
    if (wantsJson(req)) { const { auth, ...rest } = data; return reply.send(rest); }
    return reply.page('settings/extra.ejs', data);
  };

  // ------------------------------------------------------------------ domains
  app.get('/settings/domains', async (req, reply) => render(req, reply, 'domains', 'Domains', async () => ({ domains: await core.listDomains(req.auth.workspace.id), isAgency: !!Number((await core.agencyRow(req.auth.workspace.id)).is_agency) })));
  app.post('/settings/domains', run('/settings/domains', async (req) => {
    const purpose = String(req.body?.purpose || 'site');
    if (purpose === 'app' && !Number((await core.agencyRow(req.auth.workspace.id)).is_agency)) throw new AgencyError(403, 'Only an agency can connect an address for the app itself.', 'forbidden');
    const r = await core.addDomain(req.auth.workspace.id, req.auth.user.id, { domain: req.body?.domain, purpose });
    return { ...r, message: `Add the TXT record ${r.record.name} = ${r.record.value}, then press Check.` };
  }, { project: false }));
  app.post('/settings/domains/:id/verify', run('/settings/domains', async (req) => { const r = await core.verifyDomain(req.auth.workspace.id, req.params.id); return { ...r, message: r.note }; }, { project: false }));
  app.post('/settings/domains/:id/delete', run('/settings/domains', async (req) => { await core.removeDomain(req.auth.workspace.id, req.params.id); return { ok: true, message: 'Removed.' }; }, { project: false }));

  // ------------------------------------------------------------------ lead scoring
  app.get('/settings/scoring', async (req, reply) => render(req, reply, 'scoring', 'Lead scoring', async (ctx) => (ctx.scope ? { rules: await scoring.listRules(ctx.scope), top: await scoring.topScored(ctx.scope), KINDS: scoring.KINDS } : { rules: [], top: [], KINDS: scoring.KINDS })));
  app.post('/settings/scoring', run('/settings/scoring', async (req, ctx) => { if (!ctx.scope) throw new AgencyError(400, 'Create a project first.'); const r = await scoring.saveRule(ctx.scope, req.body || {}); return { ...r, message: 'Rule saved. Press Recalculate to apply it.' }; }));
  app.post('/settings/scoring/:id/delete', run('/settings/scoring', async (req, ctx) => { await scoring.deleteRule(ctx.scope, req.params.id); return { ok: true, message: 'Rule deleted.' }; }));
  app.post('/settings/scoring/recalculate', run('/settings/scoring', async (req, ctx) => { const r = await scoring.rescore(ctx.scope); return { ...r, message: `Checked ${r.contacts} contacts; ${r.changed} changed.${r.capped ? ' Stopped at the first 20,000.' : ''}` }; }));

  // ------------------------------------------------------------------ tracking script (settings side)
  app.get('/settings/tracking', async (req, reply) => render(req, reply, 'tracking', 'Tracking script', async (ctx) => {
    if (!ctx.scope) return { tracking: null };
    const t = await ext.trackingFor(ctx.scope);
    return { tracking: t, tag: t ? ext.scriptTag(config.appUrl, t.token) : '', events: t ? await ext.recentEvents(ctx.scope) : [], counts: t ? await ext.eventCounts(ctx.scope) : {} };
  }));
  app.post('/settings/tracking/on', run('/settings/tracking', async (req, ctx) => { await ext.turnOn(ctx.scope); return { ok: true, message: 'Tracking is on.' }; }));
  app.post('/settings/tracking', run('/settings/tracking', async (req, ctx) => { await ext.saveTracking(ctx.scope, req.body || {}); return { ok: true }; }));
  app.post('/settings/tracking/token', run('/settings/tracking', async (req, ctx) => { await ext.newToken(ctx.scope); return { ok: true, message: 'New script address made. Replace the tag on your site; the old one stopped working.' }; }));

  // ------------------------------------------------------------------ labs
  app.get('/settings/labs', async (req, reply) => render(req, reply, 'labs', 'Labs', async () => {
    const labs = [];
    for (const l of LABS) { const v = await getSetting(req.auth.workspace.id, `feature.labs.${l.key}`, null); labs.push({ ...l, on: v === null ? l.defaultOn : v === '1' }); }
    return { labs };
  }));
  app.post('/settings/labs', run('/settings/labs', async (req) => {
    const lab = LABS.find((l) => l.key === String(req.body?.key || ''));
    if (!lab) throw new AgencyError(400, 'Unknown lab.');
    await setSetting(req.auth.workspace.id, `feature.labs.${lab.key}`, String(req.body?.on) === '1' ? '1' : '0');
    return { ok: true };
  }, { project: false }));

  // ------------------------------------------------------------------ whatsapp
  // 2026-10-31 (GHL S-399 quick start): the page is the connection to Meta's WhatsApp Business platform, the webhook to paste
  // into Meta, the templates synced from Meta, and the switches that gate sending. Logic: src/crm/whatsapp.js.
  app.get('/settings/whatsapp', async (req, reply) => render(req, reply, 'whatsapp', 'WhatsApp', async (ctx) => {
    if (!ctx.scope) return { wa: null, st: null, templates: [], WA_STATUSES };
    const st = await WA.status(ctx.scope);
    const wa = await one('SELECT enabled, display_number, business_name, provider_status FROM crm_whatsapp_settings WHERE workspace_id = ? AND project_id = ?', [ctx.scope.workspaceId, ctx.scope.projectId]);
    return { wa: wa || { enabled: 0, display_number: '', business_name: '', provider_status: 'not_connected' }, st, templates: await q('SELECT id, name, language, category, body, status, synced_at FROM crm_whatsapp_templates WHERE workspace_id = ? AND project_id = ? ORDER BY name LIMIT 200', [ctx.scope.workspaceId, ctx.scope.projectId]), WA_STATUSES };
  }));
  app.post('/settings/whatsapp/connect', run('/settings/whatsapp', async (req, ctx) => {
    const r = await WA.saveConnection(ctx.scope, req.body || {});
    return { ...r, message: `Connected ${r.verified_name || 'the WhatsApp Business number'}. Next: paste the webhook address and verify token into Meta, then sync the templates.` };
  }));
  app.post('/settings/whatsapp/disconnect', run('/settings/whatsapp', async (req, ctx) => ({ ...(await WA.disconnect(ctx.scope)), message: 'Disconnected. Nothing is sent through WhatsApp until a number is connected again.' })));
  app.post('/settings/whatsapp/sync-templates', run('/settings/whatsapp', async (req, ctx) => {
    const r = await WA.syncTemplates(ctx.scope);
    return { ...r, message: `${r.synced} template${r.synced === 1 ? '' : 's'} read from Meta, ${r.approved} approved.` };
  }));
  app.post('/settings/whatsapp', run('/settings/whatsapp', async (req, ctx) => {
    if (!ctx.scope) throw new AgencyError(400, 'Create a project first.');
    const number = cleanText(req.body?.display_number, 40);
    if (number && !/^[0-9+().\-\s]{7,24}$/.test(number)) throw new AgencyError(400, 'That phone number does not look right.');
    await q('INSERT INTO crm_whatsapp_settings (project_id, workspace_id, enabled, display_number, business_name) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), display_number = VALUES(display_number), business_name = VALUES(business_name)', [ctx.scope.projectId, ctx.scope.workspaceId, String(req.body?.enabled) === '1' ? 1 : 0, number, cleanText(req.body?.business_name, 120)]);
    return { ok: true, message: 'Saved.' };
  }));
  app.post('/settings/whatsapp/templates', run('/settings/whatsapp', async (req, ctx) => {
    if (!ctx.scope) throw new AgencyError(400, 'Create a project first.');
    const name = cleanText(req.body?.name, 80, { required: true, label: 'Name' });
    if (!/^[a-z0-9_]{1,80}$/.test(name)) throw new AgencyError(400, 'A template name uses lowercase letters, numbers and underscores.');
    const lang = cleanText(req.body?.language || 'en_US', 10);
    if (!/^[a-z]{2}(_[A-Z]{2})?$/.test(lang)) throw new AgencyError(400, 'Language looks like en_US.');
    const category = ['utility', 'marketing', 'auth'].includes(req.body?.category) ? req.body.category : 'utility';
    const status = WA_STATUSES.includes(req.body?.status) ? req.body.status : 'draft';
    const body = cleanText(req.body?.body, 1024, { required: true, label: 'Text' });
    await q('INSERT INTO crm_whatsapp_templates (workspace_id, project_id, name, language, category, body, status) VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE category = VALUES(category), body = VALUES(body), status = VALUES(status)', [ctx.scope.workspaceId, ctx.scope.projectId, name, lang, category, body, status]);
    return { ok: true, message: 'Template saved.' };
  }));
  app.post('/settings/whatsapp/templates/:id/delete', run('/settings/whatsapp', async (req, ctx) => { await q('DELETE FROM crm_whatsapp_templates WHERE id = ? AND workspace_id = ? AND project_id = ?', [Number(req.params.id) || 0, ctx.scope.workspaceId, ctx.scope.projectId]); return { ok: true, message: 'Deleted.' }; }));

  // ------------------------------------------------------------------ Launchpad guided videos (owner / admin)
  const lpBack = (reply, project, kind, text) => reply.redirect(`/crm/launchpad?${new URLSearchParams({ project: String(project.id), [kind]: text })}`, 303);
  app.post('/crm/launchpad/videos', { config: { permission: 'admin' } }, async (req, reply) => {
    const ctx = await projectFor(req);
    if (!ctx.project || req.auth.kind !== 'session') return reply.code(403).send({ error: 'session_required' });
    try {
      const keys = (await launchpadSteps(ctx.scope)).flatMap((g) => g.steps.map((x) => x.key));
      const r = await addVideo(ctx.scope, req.auth.user.id, req.body || {}, keys);
      return wantsJson(req) ? r : lpBack(reply, ctx.project, 'message', 'Video added.');
    } catch (e) {
      if (!e.scoring) throw e;
      return wantsJson(req) ? reply.code(e.status).send({ error: 'bad_request', message: e.message }) : lpBack(reply, ctx.project, 'error', e.message);
    }
  });
  app.post('/crm/launchpad/videos/:id/delete', { config: { permission: 'admin' } }, async (req, reply) => {
    const ctx = await projectFor(req);
    if (!ctx.project || req.auth.kind !== 'session') return reply.code(403).send({ error: 'session_required' });
    try { await deleteVideo(ctx.scope, req.params.id); return wantsJson(req) ? { ok: true } : lpBack(reply, ctx.project, 'message', 'Video removed.'); }
    catch (e) { if (!e.scoring) throw e; return wantsJson(req) ? reply.code(e.status).send({ error: 'not_found' }) : lpBack(reply, ctx.project, 'error', e.message); }
  });

  // ------------------------------------------------------------------ branded app request (agency)
  app.post('/agency/app-requests', { config: { permission: 'admin' } }, async (req, reply) => {
    try {
      const { agency, user } = await core.requireAgency(req.auth, { ownerOnly: true });
      const b = req.body || {};
      const platform = ['ios', 'android'].includes(b.platform) ? b.platform : null;
      if (!platform) throw new AgencyError(400, 'Platform must be ios or android.');
      const bundle = cleanText(b.bundle_id, 120);
      if (bundle && !/^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z0-9-]+)+$/.test(bundle)) throw new AgencyError(400, 'The app identifier looks like com.youragency.app.');
      const r = await q('INSERT INTO app_build_requests (workspace_id, platform, app_name, bundle_id, icon_url, notes, created_by) VALUES (?,?,?,?,?,?,?)', [agency.id, platform, cleanText(b.app_name, 60, { required: true, label: 'App name' }), bundle, safeUrl(b.icon_url, { label: 'Icon address' }), cleanText(b.notes, 500), user.id]);
      return wantsJson(req) ? { id: r.insertId, status: 'requested' } : reply.redirect(`/agency?${new URLSearchParams({ tab: 'brand', message: 'Request recorded. A branded app needs Apple or Google developer accounts and a build, which the platform operator arranges.' })}`, 303);
    } catch (e) {
      if (!(e instanceof AgencyError)) throw e;
      return wantsJson(req) ? reply.code(e.status).send({ error: e.code, message: e.message }) : reply.redirect(`/agency?${new URLSearchParams({ tab: 'brand', error: e.message })}`, 303);
    }
  });

  // ------------------------------------------------------------------ tracking script (public side)
  // Two public paths, allow-listed in security.js. GET serves the script; POST receives a report from a visitor's browser on the
  // owner's own site. Limits: 8 KB body, per address and per script rate limits, the allowed-sites list, and a separate cap on
  // how many contacts one address can start.
  app.get('/x/t/:file', async (req, reply) => {
    const m = /^([a-f0-9]{32})\.js$/.exec(String(req.params.file || ''));
    if (!m || !await consumeRateLimit(`xt-js:${req.ip}`, { limit: 300, seconds: 900 })) return reply.code(m ? 429 : 404).type('application/javascript; charset=utf-8').send('/* not available */');
    const t = await ext.trackingByToken(m[1]);
    if (!t) return reply.code(404).type('application/javascript; charset=utf-8').send('/* not available */');
    return reply.header('Cache-Control', 'public, max-age=300').header('X-Content-Type-Options', 'nosniff').type('application/javascript; charset=utf-8').send(ext.trackingScript(t.token, config.appUrl));
  });
  app.post('/x/t/:token/hit', { bodyLimit: 8192 }, async (req, reply) => {
    const token = String(req.params.token || '');
    if (!TOKEN_RE.test(token)) return reply.code(404).send({ error: 'not_found' });
    const origin = req.headers.origin;
    if (!await consumeRateLimit(`xt-ip:${req.ip}`, { limit: 60, seconds: 60 }) || !await consumeRateLimit(`xt-tok:${token}`, { limit: 3000, seconds: 3600 })) return reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited' });
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { return reply.code(400).send({ error: 'bad_request' }); } }
    const t = await ext.trackingByToken(token);
    if (t && origin && typeof origin === 'string') {
      const { originAllowed } = await import('../crm/chat-rules.js');
      if (originAllowed(t.allowed_origins, origin)) reply.header('Access-Control-Allow-Origin', origin).header('Vary', 'Origin');
    }
    const r = await ext.recordHit(token, origin, body, { newContact: () => consumeRateLimit(`xt-new:${req.ip}`, { limit: 10, seconds: 3600 }) });
    return reply.code(r.status).send(r.body);
  });
}
