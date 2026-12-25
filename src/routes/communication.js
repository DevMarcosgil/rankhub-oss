// Communication routes (JobNimbus parity jn107) that are not generic tool pages: the open pixel and the unsubscribe
// page (public), the notification center and the workspace email settings (signed in).
import { recordOpen, unsubscribe, emailStatus, saveEmailSettings, checkSenderDns, ensureInboundToken, inboundAddress } from '../crm/email-out.js';
import { startEmailIn, EMAIL_IN_JOB } from '../crm/email-in.js';
import { unsubPageInfo, landingFor, resubPageInfo, resubscribe, campaignExport } from '../crm/email-w22.js'; // W2.2
import { UNSUB_REASONS, cleanReason } from '../crm/email-rules-w22.js';
import { prefLinkFor } from '../crm/email-w23.js'; // W2.3 D-A2-043: the topic preferences link on the unsubscribe page
import { looksLikeBot } from '../crm/account-w16.js';
import { localDayStart } from '../crm/comm-rules.js';
import { config } from '../config.js';
import { consumeRateLimit, wantsJson, safeRedirect, can } from '../security.js';
import { q, one } from '../db.js';
import { findToolkit } from '../ia.js';
import { isConfigured as smtpReady } from '../integrations/mail.js';
import * as notes from '../crm/notifications.js';

// 1x1 transparent GIF.
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

// Signed-in page locals: the CRM rail and a page-head like any CRM tool page.
async function pageBase(req, slug, title) {
  const projects = await q('SELECT id, name, domain, location_code, location_name FROM projects WHERE workspace_id=? ORDER BY id', [req.auth.workspace.id]);
  const wanted = Number(req.query.project || req.cookies?.rh_project || 0);
  const project = projects.find((p) => p.id === wanted) || projects[0] || null;
  return { title, auth: req.auth, projects, project, embed: false, toolkit: findToolkit('crm'), tool: { slug, title, source: 'own CRM records' }, query: req.query };
}
const userOf = (req) => ({ workspaceId: req.auth.workspace.id, userId: req.auth.user.id });
const auth = async (req, reply) => { if (!req.auth) return reply.code(401).send({ error: 'authentication_required' }); };

export default async function communicationRoutes(app) {
  // Open tracking: only messages sent with track_opens ON carry a token. Always answers the pixel, never an error.
  app.get('/o/:file', async (req, reply) => {
    const m = /^([a-f0-9]{32})\.gif$/.exec(String(req.params.file || ''));
    if (m && await consumeRateLimit(`open:${req.ip}`, { limit: 120, seconds: 60 }).catch(() => false)) await recordOpen(m[1], { userAgent: String(req.headers['user-agent'] || '') }).catch((e) => req.log.error({ err: e }, 'open pixel'));
    return reply.header('Content-Type', 'image/gif').header('Cache-Control', 'no-store').send(PIXEL);
  });

  // Unsubscribe: GET shows a confirm button (link scanners must not unsubscribe anyone), POST suppresses the address.
  // W2.2 GHL-794: the workspace picks the style. two_step (default) is the page above; one_step unsubscribes on the click itself (a scanner or
  // privacy-proxy visit still only sees the button); preference adds an optional reason. The workspace's own words and an optional https
  // landing page replace the plain confirmation. A mail app's one-tap POST (RFC 8058) is answered with a bare 200.
  const unsubPage = (reply, extra) => reply.view('public/unsubscribe.ejs', { title: 'Unsubscribe', done: false, valid: true, mode: 'two_step', text: '', already: false, resubToken: '', prefToken: '', reasons: UNSUB_REASONS, ...extra }, { layout: 'layout-public.ejs' });
  const finish = async (reply, token, out) => {
    const land = await landingFor(out.workspace_id);
    if (land.redirect) return reply.redirect(land.redirect, 303);
    const info = await unsubPageInfo(token);
    return unsubPage(reply, { valid: true, done: true, token, text: land.text, resubToken: info.resubToken || '', prefToken: await prefLinkFor(token) });
  };
  app.get('/u/:token', async (req, reply) => {
    const info = await unsubPageInfo(req.params.token);
    if (!info.valid) { reply.code(404); return unsubPage(reply, { valid: false, token: req.params.token }); }
    if (info.mode === 'one_step' && !info.already && !looksLikeBot({ userAgent: String(req.headers['user-agent'] || ''), sentAt: info.sentAt })) {
      if (!await consumeRateLimit(`unsub:${req.ip}`, { limit: 30, seconds: 900 })) return reply.code(429).send({ error: 'rate_limited' });
      const out = await unsubscribe(req.params.token);
      if (out) return finish(reply, req.params.token, out);
    }
    return unsubPage(reply, { valid: true, token: req.params.token, mode: info.mode, text: info.text, already: info.already, resubToken: info.resubToken, prefToken: await prefLinkFor(req.params.token) });
  });
  app.post('/u/:token', async (req, reply) => {
    if (!await consumeRateLimit(`unsub:${req.ip}`, { limit: 30, seconds: 900 })) return reply.code(429).send({ error: 'rate_limited' });
    const out = await unsubscribe(req.params.token, { reason: cleanReason(req.body?.reason) });
    if (!out) { reply.code(404); return unsubPage(reply, { valid: false, token: req.params.token }); }
    if (String(req.body?.['List-Unsubscribe'] || '') === 'One-Click') return reply.code(200).type('text/plain').send('ok');
    return finish(reply, req.params.token, out);
  });
  // Resubscribe (W2.2 D-A2-042): the contact's own signed link, per message. GET asks, POST does it. Staff have no bulk version of this.
  const resubPage = (reply, extra) => reply.view('public/resubscribe.ejs', { title: 'Email preferences', valid: true, done: false, can: false, subscribed: false, ...extra }, { layout: 'layout-public.ejs' });
  app.get('/resub/:token', async (req, reply) => {
    const info = await resubPageInfo(req.params.token);
    if (!info.valid) { reply.code(404); return resubPage(reply, { valid: false, token: req.params.token }); }
    return resubPage(reply, { token: req.params.token, can: info.canResubscribe, subscribed: info.subscribed });
  });
  app.post('/resub/:token', async (req, reply) => {
    if (!await consumeRateLimit(`resub:${req.ip}`, { limit: 20, seconds: 900 })) return reply.code(429).send({ error: 'rate_limited' });
    const out = await resubscribe(req.params.token);
    if (!out) { reply.code(404); return resubPage(reply, { valid: false, token: req.params.token }); }
    return resubPage(reply, { token: req.params.token, done: out.resubscribed, can: false });
  });

  // W2.2 D-A2-113: opens, clicks, replies, bounces, complaints and unsubscribes of one campaign, one row per recipient. Signed in, this project's campaign only.
  app.get('/crm/campaigns/:id/export.csv', { preHandler: auth, config: { permission: 'read' } }, async (req, reply) => {
    const base = await pageBase(req, 'campaigns', 'Campaigns');
    if (!base.project) return reply.code(404).send({ error: 'not_found' });
    try {
      const out = await campaignExport({ workspaceId: req.auth.workspace.id, projectId: base.project.id, userId: req.auth.user.id, role: req.auth.user.role }, Number(req.params.id));
      const name = out.name.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60) || 'campaign';
      return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${name}-results.csv"`).header('Cache-Control', 'private, no-store').send(out.csv);
    } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); }
  });

  // W2.2 D-A2-118: a template share link opens the library's Share tab with the link filled in (you must be signed in; nothing is copied until you press Add).
  app.get('/crm/email-template-share/:token', { preHandler: auth }, async (req, reply) => {
    const base = await pageBase(req, 'email-library', 'Email library');
    const token = /^[a-f0-9]{32}$/.test(String(req.params.token)) ? req.params.token : '';
    return reply.redirect(`/crm/email-library?${new URLSearchParams({ ...(base.project ? { project: String(base.project.id) } : {}), tab: 'share', share: token })}`, 303);
  });

  // ---------- notification center ----------
  // Marking your own notifications read is a read-level action (viewers get notifications too).
  const DONE = { 'mark-read': 'Marked read.', 'mark-all': 'All marked read.', 'save-prefs': 'Saved.', 'channel-off': 'That channel is off for every kind.' };
  app.get('/crm/notifications', { preHandler: auth }, async (req, reply) => {
    const filter = req.query.filter === 'unread' ? 'unread' : 'all';
    const me = userOf(req);
    const extra = { filter, items: await notes.listNotifications(me, { unreadOnly: filter === 'unread', limit: 100 }), unread: await notes.unreadCount(me), prefs: await notes.getPrefs(me), labels: notes.KIND_LABELS, smtp: smtpReady() };
    if (wantsJson(req)) return { unread: extra.unread, items: extra.items, prefs: extra.prefs };
    const base = await pageBase(req, 'notifications', 'Notifications');
    const pq = base.project ? `project=${base.project.id}&` : '';
    const vm = { state: 'ok', extra, flash: DONE[req.query.saved] || null, source: { name: 'RankHub notifications (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
      head: { title: 'Notifications', tabs: [{ label: 'All', href: `/crm/notifications?${pq}filter=all`, active: filter === 'all' }, { label: 'Unread', href: `/crm/notifications?${pq}filter=unread`, active: filter === 'unread' }], actions: [{ label: 'Email settings', href: `/crm/email-settings?${pq}`.replace(/[?&]$/, '') }] } };
    return reply.page('crm/notifications.ejs', { ...base, vm });
  });
  app.post('/crm/notifications', { preHandler: auth, config: { permission: 'read' } }, async (req, reply) => {
    const b = req.body || {}; const me = userOf(req);
    const action = String(b.action || req.query.action || '');
    let result;
    if (action === 'mark-read') result = await notes.markRead(me, { id: b.id });
    else if (action === 'mark-all') result = await notes.markRead(me, { all: true });
    else if (action === 'save-prefs') result = await notes.savePrefs(me, b);
    else if (action === 'channel-off') { try { result = await notes.setChannelAll(me, String(b.channel || ''), false); } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); } } // lane I: RX-w6-06
    else return reply.code(400).send({ error: 'Unknown action' });
    if (wantsJson(req)) return { result };
    const qs = new URLSearchParams({ ...(req.query.project ? { project: String(req.query.project) } : {}), filter: b.filter === 'unread' ? 'unread' : 'all', saved: action });
    return reply.redirect(`/crm/notifications?${qs}${['save-prefs', 'channel-off'].includes(action) ? '#prefs' : ''}`, 303);
  });
  // ---------- workspace email settings ----------
  const SAVED = { 'save-email-settings': 'Email settings saved.', 'check-dns': 'DNS checked.', 'poll-now': 'Mailbox check queued. Refresh in a minute.' };
  app.get('/crm/email-settings', { preHandler: auth }, async (req, reply) => {
    const wid = req.auth.workspace.id;
    if (config.imap?.host && config.imap?.user && config.imap?.pass) { await ensureInboundToken(wid); await startEmailIn().catch((e) => req.log.error({ err: e }, 'email-in start')); }
    const st = await emailStatus(wid);
    const sent = await one("SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=? AND channel='email' AND status IN ('sending','sent') AND sent_at>=?", [wid, localDayStart(new Date(), st.settings.quiet_tz).toISOString().slice(0, 23).replace('T', ' ')]);
    const lastPoll = st.imap ? await one('SELECT state, updated_at, last_error FROM jobs WHERE type=? ORDER BY id DESC LIMIT 1', [EMAIL_IN_JOB]) : null;
    const extra = { on: st.on, reason: st.reason, smtp: st.smtp, imap: st.imap, settings: st.settings, sentToday: Number(sent?.n || 0), inbound: inboundAddress(st.settings), defaultFrom: config.smtp.from || config.smtp.user || '', imapUser: config.imap?.user || '', lastPoll, canManage: can(req.auth, 'admin') };
    if (wantsJson(req)) { const { dns_result: _drop, ...settings } = st.settings; return { on: st.on, reason: st.reason, adapter: st.adapter, smtp: st.smtp, imap: st.imap, settings, sent_today: extra.sentToday, inbound_address: extra.inbound }; }
    const base = await pageBase(req, 'email-settings', 'Email settings');
    const pq = base.project ? `?project=${base.project.id}` : '';
    const vm = { state: 'ok', extra, flash: SAVED[req.query.saved] || (req.query.error ? String(req.query.error).slice(0, 200) : null), source: { name: 'RankHub settings + public DNS', fetchedAt: new Date().toISOString(), cost: 0 },
      head: { title: 'Email settings', tabs: [], actions: [{ label: 'Conversations', href: `/crm/conversations${pq}` }, { label: 'Notifications', href: `/crm/notifications${pq}` }] } };
    return reply.page('crm/email-settings.ejs', { ...base, vm });
  });
  app.post('/crm/email-settings', { preHandler: auth }, async (req, reply) => {
    const b = req.body || {}; const action = String(b.action || req.query.action || '');
    const wid = req.auth.workspace.id;
    const scope = { workspaceId: wid, projectId: Number(req.query.project || b.project) || null, userId: req.auth.user.id };
    if (scope.projectId && !await one('SELECT id FROM projects WHERE id=? AND workspace_id=?', [scope.projectId, wid])) scope.projectId = null;
    let result; let status = 200; let error = null;
    try {
      if (!['save-email-settings', 'check-dns', 'poll-now'].includes(action)) { status = 400; error = 'Unknown action'; }
      else if (action !== 'check-dns' && !can(req.auth, 'admin')) { status = 403; error = 'Only an owner or admin can change email settings.'; }
      else if (action === 'save-email-settings') result = await saveEmailSettings(scope, { ...b, outbound_email: b.outbound_email ?? '0', track_opens: b.track_opens ?? '0' });
      else if (action === 'check-dns') result = await checkSenderDns(wid);
      else result = { job_id: await startEmailIn(), configured: !!(config.imap?.host && config.imap?.user && config.imap?.pass) };
    } catch (e) { if (!e.crm) throw e; status = e.statusCode; error = e.message; }
    if (wantsJson(req)) return error ? reply.code(status).send({ error }) : { result };
    const qs = new URLSearchParams({ ...(scope.projectId ? { project: String(scope.projectId) } : {}), ...(error ? { error } : { saved: action }) });
    return reply.redirect(`/crm/email-settings?${qs}`, 303);
  });

  // Opening a notification marks it read and follows its in-app link.
  app.get('/crm/notifications/:id/open', { preHandler: auth }, async (req, reply) => {
    const me = userOf(req);
    const n = await one('SELECT id, url FROM crm_notifications WHERE id=? AND workspace_id=? AND user_id=?', [Number(req.params.id) || 0, me.workspaceId, me.userId]);
    if (!n) return reply.redirect('/crm/notifications', 303);
    await notes.markRead(me, { id: n.id });
    return reply.redirect(safeRedirect(n.url, '/crm/notifications'), 303);
  });
}
