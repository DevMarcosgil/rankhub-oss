// Phase E routes as one Fastify plugin. app.js registers it with:
//   await app.register((await import('./routes/extra.js')).default)
// Public: GET /connect/google, GET /connect/google/callback, POST /api/ghl/webhook,
//         GET /reports/share/:token, GET /auth/magic/:token
// Authed form handlers (POST, redirect back): /x/ai/*, /x/traffic/*, /x/pr/*, /x/social/*, /x/reports/*, /x/apps/*
import { config } from '../config.js';
import { q, one } from '../db.js';
import { currentUser, setSessionCookie } from '../auth.js';
import { enqueue } from '../jobs.js';
import { ENGINES, DEFAULT_ENGINE_KEYS, pickEngines, enqueueAiRun } from '../jobs/ai_run.js';
import * as google from '../integrations/google.js';
import * as ghl from '../integrations/ghl.js';
import { webhookPlan } from '../billing.js';
import * as mail from '../integrations/mail.js';
import { renderReport, SCHEDULE_CADENCES, nextRunFor, moneyLocked, reportByShareToken } from '../tools/reports.js';
import { scheduleFor as scheduleNews } from '../jobs/news_watch.js';
import { APPS } from '../tools/apps.js';
import { setStatus as setDiscoveryStatus, addDiscovery } from '../discoveries.js';

export default async function extraRoutes(app) {
  // Auth helper independent of app.js hook order (the hook may or may not have run yet).
  async function auth(req, reply) {
    if (!req.auth) req.auth = await currentUser(req).catch(() => null);
    if (!req.auth) { reply.redirect(`/login?next=${encodeURIComponent(req.url)}`); return null; }
    return req.auth;
  }
  const back = (req, fallback) => {
    const b = req.body?.back || req.headers.referer || '';
    return typeof b === 'string' && b.startsWith('/') && !b.startsWith('//') ? b : (b.startsWith(config.appUrl) ? b.slice(config.appUrl.length) || fallback : fallback);
  };
  const withProject = (path, req) => `${path}${req.body?.project ? `?project=${Number(req.body.project)}` : ''}`;
  async function ownProject(req) {
    const id = Number(req.body?.project || 0);
    if (!id) return null;
    return one('SELECT * FROM projects WHERE id = ? AND workspace_id = ?', [id, req.auth.workspace.id]);
  }

  // ---------- Google OAuth ----------
  app.get('/connect/google', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    if (!google.isConfigured()) return reply.code(503).send('GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are not set on this deployment.');
    // gmail.readonly only when a project of this workspace turned on Google LSA leads (src/crm/lsa.js).
    const { workspaceWantsGmail } = await import('../crm/lsa.js');
    // Only known same-origin destinations survive OAuth. LSA and saved-content copies return to the page that started consent.
    const wantedNext = String(req.query.next || '');
    const next = /^\/crm\/lsa(\?project=\d+)?$/.test(wantedNext) || /^\/content\/my-content\?doc=\d+(?:&project=\d+)?$/.test(wantedNext) ? wantedNext : null;
    // Field Calendar sync (migration 263): ?calendar=1 asks for the user's own Calendar consent (events + calendar list only), kept apart
    // from the workspace connector. It returns to the Field calendar; the project comes from ?next=/field/calendar?project=N, the project cookie or the first project.
    if (String(req.query.calendar || '') === '1') {
      const calNext = /^\/field\/calendar(\?project=\d+)?$/.test(wantedNext) ? wantedNext : '/field/calendar';
      const wantedPid = Number(/project=(\d+)/.exec(calNext)?.[1] || req.cookies?.rh_project || 0);
      const project = (wantedPid && await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [wantedPid, a.workspace.id])) || await one('SELECT id FROM projects WHERE workspace_id = ? ORDER BY id LIMIT 1', [a.workspace.id]);
      if (!project) return reply.code(400).send('Create a project first. The Field calendar belongs to a project.');
      return reply.redirect(google.authUrl({ workspaceId: a.workspace.id, userId: a.user.id, calendar: true, projectId: project.id, next: `/field/calendar?project=${project.id}` }));
    }
    // Google Photos import (photo-inbox, migration 320): ?gphotos=1 asks for the user's own Photos Picker consent and returns to
    // the Photo Inbox (or the job's Photos page) that started it, which then opens the picker.
    if (String(req.query.gphotos || '') === '1') {
      const gp = await import('../field/gphotos.js');
      const wantedPid = Number(/project=(\d+)/.exec(wantedNext)?.[1] || req.cookies?.rh_project || 0);
      const project = (wantedPid && await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [wantedPid, a.workspace.id])) || await one('SELECT id FROM projects WHERE workspace_id = ? ORDER BY id LIMIT 1', [a.workspace.id]);
      if (!project) return reply.code(400).send('Create a project first. Photos belong to a project.');
      const back = gp.safeNext(wantedNext) && Number(/project=(\d+)/.exec(wantedNext)[1]) === Number(project.id) ? wantedNext : `/field/photo-inbox?project=${project.id}`;
      return reply.redirect(google.authUrl({ workspaceId: a.workspace.id, userId: a.user.id, gphotos: true, projectId: project.id, next: back }));
    }
    return reply.redirect(google.authUrl({ workspaceId: a.workspace.id, userId: a.user.id, gmail: await workspaceWantsGmail(a.workspace.id), next }));
  });

  app.get('/connect/google/callback', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const st = google.readState(req.query.state);
    if (!st || st.wid !== a.workspace.id || st.uid !== a.user.id) return reply.code(400).send('OAuth state does not match this account. Start again from Traffic -> Get Started.');
    if (st.contractor) {
      const { finishGoogle } = await import('../saas/contractor-google.js');
      return finishGoogle(req, reply, st);
    }
    if (st.gp) { // Google Photos Picker consent: the user's own token goes to field_gphotos_accounts; the workspace connector is not touched
      const gp = await import('../field/gphotos.js');
      const project = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [Number(st.pid) || 0, a.workspace.id]);
      if (!project) return reply.code(400).send('That project is not in this workspace. Start again from the Photo Inbox.');
      const back = gp.safeNext(st.n) || `/field/photo-inbox?project=${project.id}`;
      const sep = back.includes('?') ? '&' : '?';
      if (req.query.error) return reply.redirect(`${back}${sep}gphotos=denied`);
      try {
        const done = await gp.completeConnect(a.workspace.id, a.user.id, await google.exchangeCode(String(req.query.code || '')));
        return reply.redirect(`${back}${sep}gphotos=${done.ok ? 'start' : done.error}`);
      } catch (e) {
        app.log.error({ err: e }, 'google photos consent failed');
        return reply.redirect(`${back}${sep}gphotos=error`);
      }
    }
    if (!st.cal && req.query.error) return reply.redirect(`/traffic/get-started?error=${encodeURIComponent(String(req.query.error))}`);
    if (st.cal) { // Field Calendar consent: the user's own token goes to field_gcal_accounts; the workspace connector is not touched
      const back = typeof st.n === 'string' && /^\/field\/calendar(\?project=\d+)?$/.test(st.n) ? st.n : '/field/calendar';
      const sep = back.includes('?') ? '&' : '?';
      if (req.query.error) return reply.redirect(`${back}${sep}gcal=denied`);
      try {
        const tokens = await google.exchangeCode(String(req.query.code || ''));
        if (!tokens.refresh_token) return reply.redirect(`${back}${sep}gcal=norefresh`);
        const project = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [Number(st.pid) || 0, a.workspace.id]);
        if (!project) return reply.code(400).send('That project is not in this workspace. Start again from the Field calendar.');
        const gs = await import('../field/gcal-sync.js');
        const done = await gs.completeCalendarConnect({ workspaceId: a.workspace.id, projectId: project.id, userId: a.user.id }, a.user.id, tokens);
        return reply.redirect(`/field/calendar?project=${project.id}&gcal=${done.error ? 'error' : 'connected'}`);
      } catch (e) {
        app.log.error({ err: e }, 'google calendar consent failed');
        return reply.redirect(`${back}${sep}gcal=error`);
      }
    }
    try {
      const tokens = await google.exchangeCode(String(req.query.code || ''));
      if (!tokens.refresh_token) {
        const existing = await google.getConnector(a.workspace.id);
        if (!existing?.refresh_token) return reply.code(400).send('Google did not return a refresh token. Start Connect Google again and grant consent.');
        tokens.refresh_token = existing.refresh_token;
      }
      await google.completeConnect(a.workspace.id, tokens);
      // include_granted_scopes hands back an earlier Gmail grant with a plain Analytics reconnect. Keep it only while a
      // project still imports Google LSA leads (review of #145: after Disconnect Gmail, a reconnect must not restore it).
      const lsaMod = await import('../crm/lsa.js');
      if (!await lsaMod.workspaceWantsGmail(a.workspace.id)) await lsaMod.dropGmailGrant(a.workspace.id, { stopJobs: false });
      if (typeof st.n === 'string' && (/^\/crm\/lsa(\?project=\d+)?$/.test(st.n) || /^\/content\/my-content\?doc=\d+(?:&project=\d+)?$/.test(st.n))) return reply.redirect(`${st.n}${st.n.includes('?') ? '&' : '?'}connected=1`);
      return reply.redirect('/traffic/get-started?connected=1');
    } catch (e) {
      app.log.error({ err: e }, 'google oauth callback failed');
      return reply.code(502).send(`Google connection failed: ${e.message}`);
    }
  });

  app.post('/x/traffic/google-select', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    await google.selectTargets(a.workspace.id, { projectId: Number(req.body?.project || req.cookies?.rh_project) || undefined, propertyId: String(req.body?.propertyId || '').trim() || null, siteUrl: String(req.body?.siteUrl || '').trim() || null });
    return reply.redirect('/traffic/get-started');
  });

  app.post('/x/traffic/google-disconnect', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    await google.disconnect(a.workspace.id);
    return reply.redirect('/traffic/get-started');
  });

  // ---------- GoHighLevel webhook ----------
  app.post('/api/ghl/webhook', async (req, reply) => {
    const secret = config.ghl.webhookSecret;
    if (!secret) { reply.code(503); return { ok: false, error: 'GHL_WEBHOOK_SECRET is not set' }; }
    const given = String(req.headers['x-rankhub-secret'] || '');
    if (given.length !== secret.length || !timingSafe(given, secret)) { reply.code(403); return { ok: false, error: 'bad secret' }; }
    const body = req.body || {};
    // GHL workflows post either flat fields or a nested contact; accept both.
    const email = body.email || body.contact?.email || body.customData?.email;
    // program P1: `product` is the plan only when it is a plan name (free/pro/agency); "rankhub-crm" is an app purchase
    // and the plan is then optional (the workspace keeps its current plan).
    const plan = webhookPlan(body);
    const action = body.action || body.customData?.action || body.event || 'provision';
    const name = body.name || body.full_name || [body.first_name, body.last_name].filter(Boolean).join(' ') || body.contact?.name;
    try {
      const custom = body.customData || {};
      const r = await ghl.handleWebhook({ email, plan, action, name,
        eventId: body.eventId || body.id || custom.eventId,
        customerId: body.customerId || custom.customerId || body.contact?.id,
        subscriptionId: body.subscriptionId || custom.subscriptionId,
        occurredAt: body.occurredAt || body.createdAt || custom.occurredAt,
        currentPeriodEnd: body.currentPeriodEnd || custom.currentPeriodEnd,
        apps: body.apps || custom.apps,
        product: body.products || body.product_names || custom.products || body.product,
      }, { log: (lvl, msg) => app.log[lvl === 'error' ? 'error' : 'info'](msg) });
      return r;
    } catch (e) {
      reply.code(e.code === 'bad_request' ? 400 : e.code === 'mapping_conflict' ? 409 : 500);
      return { ok: false, error: e.message };
    }
  });

  // ---------- Magic link ----------
  app.get('/auth/magic/:token', async (req, reply) => {
    const user = await ghl.consumeMagicLink(req.params.token);
    if (!user) return reply.code(410).send('This sign-in link is invalid or has expired. Ask for a new one from your GoHighLevel receipt or use the password reset.');
    await q('UPDATE users SET email_verified_at = COALESCE(email_verified_at, NOW()) WHERE id = ?', [user.id]);
    await setSessionCookie(reply, user);
    return reply.redirect('/seo/dashboard');
  });

  // ---------- Report share (no auth) ----------
  app.get('/reports/share/:token', async (req, reply) => {
    const report = await reportByShareToken(req.params.token);
    if (!report) return reply.code(404).send('No such report.');
    // A signed-in viewer of the same workspace sees CRM money as themself; anyone else as the report's creator.
    if (!req.auth) req.auth = await currentUser(req).catch(() => null);
    const data = await renderReport(report, { log: () => {}, withAiSummary: req.query.ai === '1', viewer: req.auth?.user || null });
    return reply.view('report.ejs', { ...data, standalone: true });
  });

  // ---------- AI prompt tracking ----------
  app.post('/x/ai/prompts', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req); if (!project) return reply.code(404).send('Project not found');
    const engines = pickEngines(req.body?.engines).engines.filter((e) => !ENGINES[e].parked); // opt-in engines allowed; Grok stays parked
    const lines = String(req.body?.prompts || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 100);
    for (const p of lines) await q('INSERT IGNORE INTO ai_prompts (project_id, prompt, engines) VALUES (?, ?, ?)', [project.id, p.slice(0, 500), (engines.length ? engines : DEFAULT_ENGINE_KEYS).join(',')]);
    return reply.redirect(withProject('/ai/prompt-tracking', req));
  });
  app.post('/x/ai/prompts/:id/delete', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    await q('DELETE p FROM ai_prompts p JOIN projects pr ON pr.id = p.project_id WHERE p.id = ? AND pr.workspace_id = ?', [Number(req.params.id), a.workspace.id]);
    return reply.redirect(withProject('/ai/prompt-tracking', req));
  });
  app.post('/x/ai/run', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req); if (!project) return reply.code(404).send('Project not found');
    // engines[] from the Run form (opt-in engines included) override each prompt's own engines; none posted = unchanged.
    const asked = pickEngines(req.body?.engines, { runnable: true });
    if (req.body?.engines && !asked.engines.length) return reply.redirect(withProject('/ai/prompt-tracking', req)); // nothing runnable was picked
    await enqueueAiRun({ projectId: project.id, workspaceId: a.workspace.id, engines: asked.engines });
    return reply.redirect(withProject('/ai/prompt-tracking', req));
  });

  // ---------- Traffic: watchlist + page groups ----------
  app.post('/x/traffic/watch', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req); if (!project) return reply.code(404).send('Project not found');
    const domains = String(req.body?.domains || '').split(/[\s,]+/).map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0]).filter((s) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(s) && s !== project.domain).slice(0, 25);
    for (const d of domains) await q('INSERT IGNORE INTO competitor_watch (project_id, domain) VALUES (?, ?)', [project.id, d]);
    return reply.redirect(withProject('/traffic/competitor-monitoring', req));
  });
  app.post('/x/traffic/watch/:id/delete', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    await q('DELETE w FROM competitor_watch w JOIN projects p ON p.id = w.project_id WHERE w.id = ? AND p.workspace_id = ?', [Number(req.params.id), a.workspace.id]);
    return reply.redirect(withProject('/traffic/competitor-monitoring', req));
  });
  app.post('/x/traffic/page-groups', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req); if (!project) return reply.code(404).send('Project not found');
    const name = String(req.body?.name || '').trim().slice(0, 191);
    const patterns = String(req.body?.patterns || '').trim().slice(0, 4000);
    if (name && patterns) await q('INSERT INTO page_groups (project_id, name, patterns) VALUES (?, ?, ?)', [project.id, name, patterns]);
    return reply.redirect(withProject('/traffic/page-groups', req));
  });
  app.post('/x/traffic/page-groups/:id/delete', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    await q('DELETE g FROM page_groups g JOIN projects p ON p.id = g.project_id WHERE g.id = ? AND p.workspace_id = ?', [Number(req.params.id), a.workspace.id]);
    return reply.redirect(withProject('/traffic/page-groups', req));
  });

  // ---------- PR ----------
  app.post('/x/pr/news-watch', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const pid = Number(req.query?.project || req.body?.project || 0);
    const project = await one('SELECT * FROM projects WHERE id = ? AND workspace_id = ?', [pid, a.workspace.id]);
    if (!project) return reply.code(404).send('Project not found');
    // Re-queue for "now": the daily job dedupes on key; pull an existing one forward.
    const existing = await one('SELECT id FROM jobs WHERE type = "news_watch" AND state = "queued" AND JSON_EXTRACT(payload, "$.key") = ?', [`news:${project.id}`]);
    if (existing) await q('UPDATE jobs SET run_after = NOW() WHERE id = ?', [existing.id]);
    else await scheduleNews(project.id, a.workspace.id);
    return reply.redirect(`/pr/media-monitoring?project=${project.id}`);
  });
  app.post('/x/pr/alerts', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req); if (!project) return reply.code(404).send('Project not found');
    const email = String(req.body?.email || '').trim().slice(0, 191) || null;
    const frequency = ['daily', 'weekly', 'none'].includes(req.body?.frequency) ? req.body.frequency : 'daily';
    await q('INSERT INTO alert_settings (project_id, email, frequency, include_mentions, include_ranks) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE email = VALUES(email), frequency = VALUES(frequency), include_mentions = VALUES(include_mentions), include_ranks = VALUES(include_ranks)', [project.id, email, frequency, req.body?.include_mentions ? 1 : 0, req.body?.include_ranks ? 1 : 0]);
    if (req.body?.test && email && mail.isConfigured()) {
      const r = await mail.sendMail({ to: email, subject: `${config.appName} test digest for ${project.name}`, text: `This is a test digest from ${config.appName}. Alerts for ${project.name} are set to ${frequency}.` });
      return reply.redirect(`/pr/alerts?project=${project.id}&test=${r.sent ? 'sent' : encodeURIComponent(r.reason)}`);
    }
    return reply.redirect(withProject('/pr/alerts', req));
  });

  // ---------- Social ----------
  app.post('/x/social/posts', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req); if (!project) return reply.code(404).send('Project not found');
    const body = String(req.body?.body || '').trim().slice(0, 5000);
    if (!body) return reply.redirect(withProject('/social/poster', req));
    const channel = req.body?.channel === 'instagram' ? 'instagram' : 'facebook';
    const media = String(req.body?.media_url || '').trim().slice(0, 1000) || null;
    const when = req.body?.scheduled_at ? new Date(String(req.body.scheduled_at).length === 16 ? `${req.body.scheduled_at}:00Z` : req.body.scheduled_at) : null;
    const valid = when && !Number.isNaN(when.getTime());
    await q('INSERT INTO social_posts (project_id, channel, body, media_url, scheduled_at, status) VALUES (?, ?, ?, ?, ?, ?)', [project.id, channel, body, media, valid ? when : null, valid ? 'scheduled' : 'draft']);
    return reply.redirect(withProject('/social/poster', req));
  });
  app.post('/x/social/posts/:id/publish', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const post = await one('SELECT s.id FROM social_posts s JOIN projects p ON p.id = s.project_id WHERE s.id = ? AND p.workspace_id = ? AND s.status IN ("draft","scheduled","failed") AND s.external_id IS NULL', [Number(req.params.id), a.workspace.id]);
    if (!post) return reply.code(409).send('This post cannot be resubmitted. Review its provider status before creating a new draft.');
    if (post) await enqueue('social_publish', { key: `post:${post.id}`, postId: post.id }, { workspaceId: a.workspace.id, dedupe: true });
    return reply.redirect(withProject('/social/poster', req));
  });
  app.post('/x/social/posts/:id/delete', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    await q('DELETE s FROM social_posts s JOIN projects p ON p.id = s.project_id WHERE s.id = ? AND p.workspace_id = ? AND s.status IN ("draft","scheduled","failed") AND s.external_id IS NULL', [Number(req.params.id), a.workspace.id]);
    return reply.redirect(withProject('/social/poster', req));
  });

  // ---------- Reports ----------
  // PR #142 review blocker 1: a role without money.view cannot send or re-route a CRM report (it renders as its creator).
  const REPORT_LOCKED = 'This report shows CRM money. Your role cannot see money (money.view), so its share link, exports and email are for a role that can. Ask the workspace owner to change your role on Team.';
  app.post('/x/reports', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req); if (!project) return reply.code(404).send('Project not found');
    const name = String(req.body?.name || '').trim().slice(0, 191) || `${project.name} report`;
    const widgets = [].concat(req.body?.widgets || []).map(String).filter((w) => /^[a-z]+\/[a-z-]+$/.test(w)).slice(0, 40);
    // r13-seo review: every cadence the Schedules page offers is kept (daily/monthly used to fall back to none).
    const schedule = SCHEDULE_CADENCES.includes(req.body?.schedule) ? req.body.schedule : 'none';
    const recipient = String(req.body?.recipient || '').trim().slice(0, 191) || null;
    const r = await q('INSERT INTO reports (workspace_id, project_id, name, widgets, share_token, schedule, recipient, created_by) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)', [a.workspace.id, project.id, name, JSON.stringify(widgets), schedule, recipient, a.user?.id ?? null]);
    const firstRun = nextRunFor(schedule);
    if (firstRun) await enqueue('report_email', { key: `report:${r.insertId}`, reportId: r.insertId }, { workspaceId: a.workspace.id, runAfter: firstRun, dedupe: true });
    return reply.redirect('/reports/my-reports');
  });
  app.post('/x/reports/:id/delete', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    await q('DELETE FROM reports WHERE id = ? AND workspace_id = ?', [Number(req.params.id), a.workspace.id]);
    await q('DELETE FROM jobs WHERE type = "report_email" AND state = "queued" AND JSON_EXTRACT(payload, "$.reportId") = ?', [Number(req.params.id)]);
    return reply.redirect('/reports/my-reports');
  });
  app.post('/x/reports/:id/send', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const report = await one('SELECT id, workspace_id, widgets FROM reports WHERE id = ? AND workspace_id = ?', [Number(req.params.id), a.workspace.id]);
    if (report && await moneyLocked(report, a.user, a.workspace.id)) return reply.code(403).send(REPORT_LOCKED);
    if (report) await enqueue('report_email', { reportId: report.id, once: true }, { workspaceId: a.workspace.id });
    return reply.redirect(back(req, '/reports/my-reports'));
  });
  app.post('/x/reports/:id/schedule', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const id = Number(req.params.id);
    const locked = await one('SELECT id, workspace_id, widgets FROM reports WHERE id = ? AND workspace_id = ?', [id, a.workspace.id]);
    if (locked && await moneyLocked(locked, a.user, a.workspace.id)) return reply.code(403).send(REPORT_LOCKED);
    // r13-seo review: daily and monthly are kept (they used to be reset to none here).
    const schedule = SCHEDULE_CADENCES.includes(req.body?.schedule) ? req.body.schedule : 'none';
    const recipient = String(req.body?.recipient || '').trim().slice(0, 191) || null;
    const r = await q('UPDATE reports SET schedule = ?, recipient = ? WHERE id = ? AND workspace_id = ?', [schedule, recipient, id, a.workspace.id]);
    if (r.affectedRows) {
      await q('DELETE FROM jobs WHERE type = "report_email" AND state = "queued" AND JSON_EXTRACT(payload, "$.key") = ?', [`report:${id}`]);
      const when = nextRunFor(schedule);
      if (when) await enqueue('report_email', { key: `report:${id}`, reportId: id }, { workspaceId: a.workspace.id, runAfter: when, dedupe: true });
    }
    return reply.redirect('/reports/schedules');
  });

  // ---------- Discoveries (owner only) ----------
  app.post('/reports/discoveries/:id/status', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    if (a.user.role !== 'owner') return reply.code(403).send('Only the workspace owner can change a discovery status.');
    const r = await setDiscoveryStatus(String(req.params.id || '').toUpperCase(), String(req.body?.app_status || ''), req.body?.commit_hash || null);
    if (!r.ok) return reply.code(400).send('Unknown discovery id or status.');
    return reply.redirect(back(req, '/reports/discoveries'));
  });
  app.post('/reports/discoveries/add', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    if (a.user.role !== 'owner') return reply.code(403).send('Only the workspace owner can add a discovery.');
    const r = await addDiscovery({ date: req.body?.date || null, kind: req.body?.kind, discovery: req.body?.discovery, source: req.body?.source, action: req.body?.action, status: req.body?.status });
    if (!r.ok) return reply.code(400).send(r.error || 'Could not add the discovery.');
    return reply.redirect(`/reports/discoveries?added=${encodeURIComponent(r.id)}`);
  });

  // ---------- Apps ----------
  app.post('/x/apps/toggle', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const key = String(req.body?.app || '');
    if (APPS.some((x) => x.key === key)) {
      const ex = await one('SELECT app_key FROM apps_enabled WHERE workspace_id = ? AND app_key = ?', [a.workspace.id, key]);
      if (ex) await q('DELETE FROM apps_enabled WHERE workspace_id = ? AND app_key = ?', [a.workspace.id, key]);
      else await q('INSERT INTO apps_enabled (workspace_id, app_key) VALUES (?, ?)', [a.workspace.id, key]);
    }
    return reply.redirect(back(req, '/apps/store'));
  });
}

function timingSafe(a, b) {
  const x = Buffer.from(a); const y = Buffer.from(b);
  if (x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
