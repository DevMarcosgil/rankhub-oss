// Publish gate wiring for the Social toolkit. This plugin is registered BEFORE routes/extra.js and skips
// Fastify's encapsulation so its preHandler hook applies to the existing /x/social/* form handlers
// without editing them. A blocked draft is stored as a draft with the failing rule ids (never lost, never
// published); the publish job re-runs the same gate (src/jobs/social_publish.js).
import { q, one } from '../db.js';
import { currentUser } from '../auth.js';
import { prePublishQA } from '../harvest/qa.js';
import { qaContextFor } from '../harvest/qa-db.js';

export function draftFromPost(post, projectId, extra = {}) {
  return { channel: post.channel, text: post.body, mediaUrl: post.media_url || '', profile: `project:${projectId}`, ...extra };
}

/** Runs the gate for a stored post row. Returns { result, ids }. */
export async function gatePost(post, workspaceId) {
  const ctx = await qaContextFor({ projectId: post.project_id, workspaceId, excludeId: post.id });
  const result = prePublishQA(draftFromPost(post, post.project_id), ctx);
  return { result, ids: result.failing.join(', ') };
}

async function harvestRoutes(app) {
  app.addHook('preHandler', async (req, reply) => {
    if (req.method !== 'POST') return;
    const path = req.url.split('?')[0];
    const isQueue = path === '/x/social/posts';
    const pub = /^\/x\/social\/posts\/(\d+)\/publish$/.exec(path);
    if (!isQueue && !pub) return;
    const auth = req.auth || (await currentUser(req).catch(() => null));
    if (!auth) return; // the original handler redirects to /login
    const wid = auth.workspace.id;
    if (isQueue) {
      const projectId = Number(req.body?.project || 0);
      const project = projectId ? await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [projectId, wid]) : null;
      if (!project) return;
      const text = String(req.body?.body || '').trim().slice(0, 5000);
      if (!text) return;
      const channel = req.body?.channel === 'instagram' ? 'instagram' : 'facebook';
      const media = String(req.body?.media_url || '').trim().slice(0, 1000) || null;
      const verified = req.body?.verified === '1' || req.body?.verified === 'on';
      const ctx = await qaContextFor({ projectId, workspaceId: wid });
      const res = prePublishQA({ channel, text, mediaUrl: media || '', profile: `project:${projectId}`, audio: String(req.body?.audio || ''), verified: { claims: verified } }, ctx);
      if (res.ok) return; // fall through to the original handler
      await q('INSERT INTO social_posts (project_id, channel, body, media_url, scheduled_at, status, error) VALUES (?, ?, ?, ?, NULL, "draft", ?)', [projectId, channel, text, media, `blocked by publish gate: ${res.failing.join(', ')}`.slice(0, 500)]);
      return reply.redirect(`/social/poster?project=${projectId}&qa=${encodeURIComponent(res.failing.join(', '))}`);
    }
    const post = await one('SELECT s.* FROM social_posts s JOIN projects p ON p.id = s.project_id WHERE s.id = ? AND p.workspace_id = ?', [Number(pub[1]), wid]);
    if (!post) return;
    const { result, ids } = await gatePost(post, wid);
    if (result.ok) return;
    await q('UPDATE social_posts SET error = ? WHERE id = ?', [`blocked by publish gate: ${ids}`.slice(0, 500), post.id]);
    return reply.redirect(`/social/poster?project=${post.project_id}&qa=${encodeURIComponent(ids)}`);
  });
}
harvestRoutes[Symbol.for('skip-override')] = true;
export default harvestRoutes;
