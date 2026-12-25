// Optional weekly refresh for explicitly selected YouTube channels (one free channels.list quota unit per channel).
import { registerJob, enqueue } from '../jobs.js';
import { q, one } from '../db.js';
import * as youtube from '../integrations/youtube.js';
import { refreshYoutube } from '../social/youtube-tracker.js';
import { nextMonday5 } from './social_reco.js';

export async function ensureYouTubeRefreshJobs() {
  if (!youtube.isConfigured()) return 0;
  const projects = await q(`SELECT DISTINCT p.id AS project_id,p.workspace_id
    FROM workspaces w JOIN projects p ON p.workspace_id=w.id
    JOIN youtube_channels c ON c.project_id=p.id WHERE c.auto_refresh=1`);
  for (const project of projects) {
    await enqueue('social_youtube_refresh', {
      key: `social-youtube-refresh:${project.project_id}`,
      projectId: Number(project.project_id),
    }, { workspaceId: project.workspace_id, runAfter: nextMonday5(), dedupe: true });
  }
  return projects.length;
}

registerJob('social_youtube_refresh', async (job, { log = () => {} } = {}) => {
  const projectId = Number(job.payload?.projectId) || 0;
  const project = await one('SELECT id FROM projects WHERE id=? AND workspace_id=?', [projectId, job.workspace_id]);
  if (!project || !projectId) return { done: true, result: { skipped: 'project_missing' } };
  if (!youtube.isConfigured()) return { done: true, result: { skipped: 'api_key_missing' } };
  const eligible = await one('SELECT COUNT(*) AS n FROM youtube_channels WHERE project_id=? AND auto_refresh=1', [projectId]);
  if (!Number(eligible?.n)) return { done: true, result: { skipped: 'weekly_refresh_off' } };
  const result = await refreshYoutube(projectId, { autoOnly: true });
  log(result.errors.length ? 'warn' : 'info', `YouTube weekly refresh p${projectId}: ${result.ok} updated, ${result.missing} not found, ${result.errors.length} error(s)`);
  return { done: false, payload: job.payload, next: nextMonday5() };
});
