// Lane B routes (one Fastify plugin, registered from app.js after routes/extra.js):
//   POST /x/traffic/gsc-links          Search Console Links CSV import (source 'gsc')
//   POST /x/local/...                  review-reply + GBP post drafts, listing audit
//   POST /x/reports/... GET /reports/export/:id   report CSV / PDF
// Same rules as extra.js: authed, workspace-scoped, redirect back, no paid call without an explicit Run.
import { config } from '../config.js';
import { q, one } from '../db.js';
import { currentUser } from '../auth.js';
import { storeGscLinks } from '../data/gsc-links.js';
import { schedulePost } from '../social/scheduler.js';
import { enqueue } from '../jobs.js';
import { renderReport, reportCsv, makeShareLink, reportByShareToken, nextRunFor, moneyLocked } from '../tools/reports.js';
import { reportDoc, sendDoc } from './view-exports.js';

export default async function laneBRoutes(app) {
  async function auth(req, reply) {
    if (!req.auth) req.auth = await currentUser(req).catch(() => null);
    if (!req.auth) { reply.redirect(`/login?next=${encodeURIComponent(req.url)}`); return null; }
    return req.auth;
  }
  const back = (req, fallback) => {
    const b = req.body?.back || req.headers.referer || '';
    return typeof b === 'string' && b.startsWith('/') && !b.startsWith('//') ? b : (b.startsWith(config.appUrl) ? b.slice(config.appUrl.length) || fallback : fallback);
  };
  async function ownProject(req) {
    const id = Number(req.body?.project || req.query?.project || 0);
    if (!id) return null;
    return one('SELECT * FROM projects WHERE id = ? AND workspace_id = ?', [id, req.auth.workspace.id]);
  }
  const withProject = (path, project) => `${path}${project ? `?project=${project.id}` : ''}`;

  // ---------- Search Console links CSV ----------
  app.post('/x/traffic/gsc-links', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req); if (!project) return reply.code(404).send('Project not found');
    const text = String(req.body?.csv || '');
    if (!text.trim()) return reply.redirect(`${withProject('/traffic/get-started', project)}&gsc=empty`);
    const r = await storeGscLinks({ workspaceId: a.workspace.id, domain: project.domain, filename: req.body?.filename, text });
    return reply.redirect(`${withProject('/traffic/get-started', project)}&gsc=${r.ok ? `ok-${r.stored}` : encodeURIComponent(r.error)}`);
  });
  app.post('/x/traffic/gsc-links/clear', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req); if (!project) return reply.code(404).send('Project not found');
    await q('DELETE FROM link_rows WHERE workspace_id = ? AND domain = ? AND source = "gsc"', [a.workspace.id, project.domain]);
    return reply.redirect(`${withProject('/traffic/get-started', project)}&gsc=cleared`);
  });

  // ---------- Social scheduler ----------
  app.post('/x/social/schedule', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req); if (!project) return reply.code(404).send('Project not found');
    const b = req.body || {};
    const on = (v) => v === '1' || v === 'on';
    const r = await schedulePost({ workspaceId: a.workspace.id, projectId: project.id, channel: String(b.channel || 'facebook'), body: b.body, mediaUrl: b.media_url, scheduledAt: b.scheduled_at, verified: on(b.verified), allowOverCap: on(b.allow_over_cap), gbp: b.channel === 'gbp' ? { type: b.gbp_type || 'STANDARD', ctaType: b.gbp_cta || null, ctaUrl: String(b.gbp_cta_url || '').trim() || null } : null });
    const base = `/social/poster?project=${project.id}`;
    if (r.ok) return reply.redirect(`${base}&scheduled=${r.status}`);
    if (r.reason === 'gate') return reply.redirect(`${base}&qa=${encodeURIComponent(r.failing.join(', '))}`);
    if (r.reason === 'cap') return reply.redirect(`${base}&cap=${encodeURIComponent(`${r.cap.channel} already has ${r.cap.have} on ${r.cap.day}; the safe cadence is ${r.cap.perDay}/day (${r.cap.rule}). Pick another day or tick the override.`)}`);
    return reply.redirect(base);
  });

  // ---------- Reports: monthly cadence, share-link rotation, CSV / PDF export ----------
  const SCHEDULES = ['none', 'daily', 'weekly', 'monthly', 'quarterly'];
  async function reQueue(report, schedule) {
    await q('DELETE FROM jobs WHERE type = "report_email" AND state = "queued" AND JSON_EXTRACT(payload, "$.key") = ?', [`report:${report.id}`]);
    const when = nextRunFor(schedule);
    if (when) await enqueue('report_email', { key: `report:${report.id}`, reportId: report.id }, { workspaceId: report.workspace_id, runAfter: when, dedupe: true });
  }
  app.post('/x/reports/new', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req); if (!project) return reply.code(404).send('Project not found');
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 191) || `${project.name} report`;
    const widgets = [].concat(b.widgets || []).map(String).filter((w) => /^[a-z]+\/[a-z0-9-]+$/.test(w)).slice(0, 40);
    const schedule = SCHEDULES.includes(b.schedule) ? b.schedule : 'none';
    const recipient = String(b.recipient || '').trim().slice(0, 191) || null;
    const r = await q('INSERT INTO reports (workspace_id, project_id, name, widgets, share_token, schedule, recipient, created_by) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)', [a.workspace.id, project.id, name, JSON.stringify(widgets), schedule, recipient, a.user?.id ?? null]);
    await reQueue({ id: r.insertId, workspace_id: a.workspace.id }, schedule);
    return reply.redirect('/reports/my-reports');
  });
  // PR #142 review blocker 1: a role without money.view cannot re-route, send or re-link a CRM report.
  const LOCKED = 'This report shows CRM money. Your role cannot see money (money.view), so its share link, exports and email are for a role that can. Ask the workspace owner to change your role on Team.';
  const lockedFor = async (a, id) => { const r = await one('SELECT id, workspace_id, widgets FROM reports WHERE id = ? AND workspace_id = ?', [id, a.workspace.id]); return r ? moneyLocked(r, a.user, a.workspace.id) : false; };
  app.post('/x/reports/:id/cadence', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const id = Number(req.params.id);
    if (await lockedFor(a, id)) return reply.code(403).send(LOCKED);
    const schedule = SCHEDULES.includes(req.body?.schedule) ? req.body.schedule : 'none';
    const recipient = String(req.body?.recipient || '').trim().slice(0, 191) || null;
    const res = await q('UPDATE reports SET schedule = ?, recipient = ? WHERE id = ? AND workspace_id = ?', [schedule, recipient, id, a.workspace.id]);
    if (res.affectedRows) await reQueue({ id, workspace_id: a.workspace.id }, schedule);
    return reply.redirect('/reports/schedules');
  });
  app.post('/x/reports/:id/rotate-token', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    if (await lockedFor(a, Number(req.params.id))) return reply.code(403).send(LOCKED);
    // The new address is shown once: the redirect carries it to the My Reports page, which echoes it only if it matches.
    const token = await makeShareLink(a.workspace.id, Number(req.params.id));
    if (!token) return reply.code(404).send('No such report.');
    return reply.redirect(`/reports/my-reports?new_link=${token}`);
  });
  // viewer: the signed-in login (CRM money renders as it); none: the report's creator (src/tools/reports.js).
  const csvReply = async (reply, report, viewer = null) => {
    const data = await renderReport(report, { log: () => {}, viewer });
    reply.header('Content-Type', 'text/csv; charset=utf-8').header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Disposition', `attachment; filename="report-${report.id}.csv"`);
    return reportCsv(data);
  };
  app.get('/reports/export/:id', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const report = await one('SELECT * FROM reports WHERE id = ? AND workspace_id = ?', [Number(req.params.id), a.workspace.id]);
    if (!report) return reply.code(404).send('No such report.');
    // SEO lane S4: a real server-made PDF (src/engines/doc-pdf.js) or Excel file of the report, rendered as the signed-in
    // viewer exactly like the page (CRM money masks without money.view). The share token never leaves in a redirect.
    if (req.query.format === 'pdf' || req.query.format === 'xlsx') return sendDoc(reply, await reportDoc(report, a.user), req.query.format);
    return csvReply(reply, report, a.user);
  });
  // Public, read-only: same token as the share page, CSV of the same render.
  app.get('/reports/share/:token/csv', async (req, reply) => {
    const report = await reportByShareToken(req.params.token);
    if (!report) return reply.code(404).send('No such report.');
    if (!req.auth) req.auth = await currentUser(req).catch(() => null);
    return csvReply(reply, report, req.auth?.user || null);
  });

  // Public, read-only: the same token as the share page, a server-made PDF / Excel of the same render (lane S4).
  for (const format of ['pdf', 'xlsx']) {
    app.get(`/reports/share/:token/${format}`, async (req, reply) => {
      const report = await reportByShareToken(req.params.token);
      if (!report) return reply.code(404).send('No such report.');
      if (!req.auth) req.auth = await currentUser(req).catch(() => null);
      return sendDoc(reply, await reportDoc(report, req.auth?.user || null), format, { shared: true, inline: format === 'pdf' });
    });
  }

  // (further lane B routes are appended below)
  app.decorate('laneB', { auth, back, ownProject, withProject });
}
