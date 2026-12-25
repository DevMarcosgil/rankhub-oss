// Gap-closure lane 4 routes (2026-10-01). One Fastify plugin, registered from app.js after routes/laneb.js.
// Same rules as extra.js: authed, workspace-scoped, redirect back, no paid call without an explicit Run.
//   POST /x/reports/:id/snapshot        store the owner-only widgets for the current share token (G110)
//   POST /x/reports/:id/compare         report-wide "Compare to" period (G106)
//   POST /x/traffic/sitemaps            queue one competitor sitemap diff for a project now (G53, $0)
//   POST /x/social/youtube[/:id/delete] YouTube channels to track (G105); the API is read only on Refresh
//   POST /x/social/youtube/:id/auto-refresh enable or disable the weekly channel snapshot (G105)
//   POST /x/social/recommendations      queue this week's AI social recommendations now (G107, gated)
import { q, one } from '../db.js';
import { currentUser } from '../auth.js';
import { enqueue } from '../jobs.js';
import { snapshotReport, COMPARE } from '../tools/reports.js';
import { parseChannelRef } from '../integrations/youtube.js';
import '../jobs/index-gaps4.js';

export default async function gapsLane4Routes(app) {
  async function auth(req, reply) {
    if (!req.auth) req.auth = await currentUser(req).catch(() => null);
    if (!req.auth) { reply.redirect(`/login?next=${encodeURIComponent(req.url)}`); return null; }
    return req.auth;
  }
  async function ownProject(req) {
    const id = Number(req.body?.project || req.query?.project || 0);
    if (!id) return null;
    return one('SELECT * FROM projects WHERE id = ? AND workspace_id = ?', [id, req.auth.workspace.id]);
  }
  const ownReport = (req) => one('SELECT * FROM reports WHERE id = ? AND workspace_id = ?', [Number(req.params.id), req.auth.workspace.id]);

  // ---------- Reports ----------
  app.post('/x/reports/:id/snapshot', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    if (a.user.role !== 'owner') return reply.code(403).send('Only the workspace owner can publish a share snapshot.');
    const report = await ownReport(req);
    if (!report) return reply.code(404).send('No such report.');
    const r = await snapshotReport(report);
    return reply.redirect(`/reports/my-reports?snapshot=${r ? r.id : 'none'}`);
  });
  app.post('/x/reports/:id/compare', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const v = COMPARE.includes(req.body?.compare_to) ? req.body.compare_to : 'none';
    const res = await q('UPDATE reports SET compare_to = ? WHERE id = ? AND workspace_id = ?', [v, Number(req.params.id), a.workspace.id]);
    if (!res.affectedRows) return reply.code(404).send('No such report.');
    return reply.redirect('/reports/my-reports');
  });

  // ---------- Traffic: competitor sitemap diff now ----------
  app.post('/x/traffic/sitemaps', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req); if (!project) return reply.code(404).send('Project not found');
    const id = await enqueue('competitor_sitemaps', { key: `competitor-sitemaps:${project.id}`, projectId: project.id, once: true }, { workspaceId: a.workspace.id, dedupe: true });
    return reply.redirect(`/traffic/competitor-monitoring?project=${project.id}&sitemaps=${id}`);
  });

  // ---------- Social: YouTube channels, weekly recommendations ----------
  app.post('/x/social/youtube', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req); if (!project) return reply.code(404).send('Project not found');
    const ref = parseChannelRef(req.body?.channel);
    if (ref) {
      const count = await one('SELECT COUNT(*) AS n FROM youtube_channels WHERE project_id = ?', [project.id]);
      if (Number(count?.n || 0) < 25) await q(`INSERT INTO youtube_channels (project_id,channel_ref,channel_id,ours,auto_refresh) VALUES (?,?,?,?,?)
        ON DUPLICATE KEY UPDATE auto_refresh=GREATEST(auto_refresh,VALUES(auto_refresh))`, [project.id, ref.value, ref.type === 'id' ? ref.value : null, req.body?.ours === '1' ? 1 : 0, req.body?.auto_refresh === '1' ? 1 : 0]);
    }
    return reply.redirect(`/social/tracker?project=${project.id}`);
  });
  app.post('/x/social/youtube/:id/delete', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const row = await one('SELECT c.id, c.project_id FROM youtube_channels c JOIN projects p ON p.id = c.project_id WHERE c.id = ? AND p.workspace_id = ?', [Number(req.params.id), a.workspace.id]);
    if (row) {
      await q('DELETE FROM youtube_channel_stats WHERE channel_ref_id = ?', [row.id]);
      await q('DELETE FROM youtube_channels WHERE id = ?', [row.id]);
    }
    return reply.redirect(`/social/tracker${row ? `?project=${row.project_id}` : ''}`);
  });
  app.post('/x/social/youtube/:id/auto-refresh', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req); if (!project) return reply.code(404).send('Project not found');
    const result = await q('UPDATE youtube_channels SET auto_refresh=? WHERE id=? AND project_id=?', [req.body?.auto_refresh === '1' ? 1 : 0, Number(req.params.id), project.id]);
    if (!result.affectedRows) return reply.code(404).send('YouTube channel not found.');
    return reply.redirect(`/social/tracker?project=${project.id}`);
  });
  app.post('/x/social/recommendations', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await ownProject(req); if (!project) return reply.code(404).send('Project not found');
    await enqueue('social_reco', { key: `social-reco:${project.id}`, projectId: project.id, once: true }, { workspaceId: a.workspace.id, dedupe: true });
    return reply.redirect(`/social/dashboard?project=${project.id}&reco=1`);
  });
}
