// Video Editor routes (Dec 25, 2026, migration 942, VIDEO_EDITOR): the
// editor in BOTH shells over the one store (src/video/store.js) the
// apps/video-editor tool also writes — Classic /apps/video-editor and
// ROS /ros/apps/video-editor. The page is a media bin + timeline editor;
// its JSON calls (same paths, format=json or a JSON POST body) run the
// exact store functions the harness tool runs, so the page and an agent
// can never drift into two editors. Media bytes move through the file
// pipeline: uploads arrive as base64 JSON (v1) and land via putBytes;
// job media is picked from the project's own field_photos rows.
import fs from 'node:fs';
import { q } from '../db.js';
import { config } from '../config.js';
import { currentContext } from '../context.js';
import { fail } from '../crm/store.js';
import { buildRosNativeShellLocals } from '../ros/ros-native-shell.js';
import * as store from '../video/store.js';
import { probeDurationMs } from '../video/render.js';
import * as files from '../field/files.js';

const guard = async (req, reply) => {
  reply.header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer');
  const auth = req.auth;
  if (!auth) return reply.redirect('/login?next=' + encodeURIComponent(req.url));
  if (auth.kind !== 'session' || auth.support || auth.impersonator || auth.internal)
    return reply.code(403).send('The Video Editor needs a signed-in workspace session.');
  if (!config.videoEditor) return reply.code(404).send('Not found');
};

async function scopeOf(req) {
  const workspaceId = req.auth.workspace.id;
  const supplied = [req.query?.project, req.body?.project].filter((v) => v !== undefined);
  if (supplied.some((v) => !/^[1-9]\d*$/.test(String(v)))) fail(400, 'Choose one business for this request.');
  const projects = await q('SELECT id, name, domain, brand_key FROM projects WHERE workspace_id=? ORDER BY id', [workspaceId]);
  const wanted = Number(supplied[0] || currentContext()?.projectId);
  const project = projects.find((p) => p.id === wanted) || projects[0] || null;
  if (!project) fail(404, 'Business not found.');
  return { workspaceId, projectId: project.id, project, projects, userId: req.auth.user.id, role: req.auth.user.role };
}

const MIME = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png' };
const mimeOf = (name) => MIME[String(name || '').split('.').pop().toLowerCase()] || 'application/octet-stream';

async function editorState(scope, videoProjectId) {
  const projects = await store.listProjects(scope);
  let project = null;
  if (videoProjectId) project = await store.getProject(scope, videoProjectId);
  if (!project && projects.length) project = await store.getProject(scope, projects[0].id);
  const jobMedia = await q(
    `SELECT id, job_id, kind, original_name, caption FROM field_photos
      WHERE workspace_id = ? AND project_id = ? AND deleted_at IS NULL AND storage_path IS NOT NULL
      ORDER BY id DESC LIMIT 100`, [scope.workspaceId, scope.projectId]);
  return { projects, project, jobMedia };
}

async function handleJson(req, reply, scope, base) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const action = String(body.action || req.query?.action || '');
  try {
    if (req.method === 'GET' || !action) {
      const state = await editorState(scope, Number(req.query?.id || body.id) || null);
      return reply.send({ ok: true, base, project_id: scope.projectId, ...state });
    }
    const projectId = body.project_id ?? body.video_project_id;
    if (action === 'create_project') {
      const project = await store.createProject(scope, { title: body.title, aspect: body.aspect || '16:9', job_id: body.job_id ?? null });
      return reply.send({ ok: true, project: await store.getProject(scope, project.id) });
    }
    if (action === 'update_project') {
      const project = await store.updateProject(scope, projectId, { title: body.title, aspect: body.aspect, status: body.status, job_id: body.job_id });
      return reply.send({ ok: true, project: await store.getProject(scope, project.id) });
    }
    if (action === 'add_media') {
      let storageKey = body.storage_key || null;
      if (!storageKey && typeof body.content_base64 === 'string' && body.content_base64) {
        const stored = await files.putBytes({ workspaceId: scope.workspaceId, projectId: scope.projectId }, Buffer.from(body.content_base64, 'base64'));
        storageKey = stored.storage_key;
      }
      const media = await store.addMedia(scope, {
        video_project_id: projectId, source_type: body.source_type || 'upload',
        name: body.name || body.filename || '', storage_key: storageKey,
        photo_id: body.photo_id ?? null, duration_ms: body.duration_ms ?? null,
      });
      if (media.duration_ms == null) {
        const p = store.resolveMediaPath(media);
        if (p) { const dur = await probeDurationMs(p).catch(() => null); if (dur) { await store.updateMediaDuration(scope, media.id, dur).catch(() => {}); media.duration_ms = dur; } }
      }
      return reply.send({ ok: true, media });
    }
    if (action === 'set_timeline') {
      const timeline = await store.setTimeline(scope, projectId, body.timeline);
      return reply.send({ ok: true, timeline });
    }
    if (action === 'queue_render') {
      const render = await store.queueRender(scope, projectId, { format: body.format || 'mp4' });
      return reply.send({ ok: true, render });
    }
    return reply.code(400).send({ ok: false, message: `Unknown video editor action '${action}'.` });
  } catch (e) {
    const status = e.statusCode || 500;
    return reply.code(status).send({ ok: false, message: e.message });
  }
}

async function handleMediaFile(req, reply, scope) {
  const mediaId = Number(req.query?.media_file);
  const project = await store.getProject(scope, Number(req.query?.id) || 0).catch(() => null);
  const media = project?.media?.find((m) => m.id === mediaId);
  if (!media) return reply.code(404).send('Media not found');
  const p = store.resolveMediaPath(media);
  if (!p) return reply.code(404).send('This media has no file on this host.');
  try {
    const buf = await fs.promises.readFile(p);
    return reply.type(mimeOf(media.name || p)).send(buf);
  } catch {
    return reply.code(404).send('Media file is not on this host.');
  }
}

async function handleRenderFile(req, reply, scope) {
  const render = await store.getRender(scope, Number(req.query?.render_file)).catch(() => null);
  if (!render?.output_key) return reply.code(404).send('Render not found');
  const buf = await files.readLocal(render.output_key).catch(() => null);
  if (!buf) return reply.code(404).send('Render file is not on this host.');
  return reply.type('video/mp4').header('Content-Disposition', `inline; filename="render-${render.id}.mp4"`).send(buf);
}

async function handle(req, reply) {
  const ros = req.url.startsWith('/ros/');
  const base = ros ? '/ros/apps/video-editor' : '/apps/video-editor';
  let scope;
  try {
    scope = await scopeOf(req);
  } catch (e) {
    if (req.method !== 'POST') return reply.code(e.statusCode || 500).send(e.message);
    return reply.code(e.statusCode || 500).send({ ok: false, message: e.message });
  }
  if (req.query?.media_file) return handleMediaFile(req, reply, scope);
  if (req.query?.render_file) return handleRenderFile(req, reply, scope);
  const wantsJson = req.query?.format === 'json' || req.method === 'POST';
  if (wantsJson) return handleJson(req, reply, scope, base);
  const vm = {
    title: 'Video Editor', auth: req.auth, project: scope.project, projects: scope.projects,
    projectId: scope.projectId, qs: '?project=' + scope.projectId, base, ros,
  };
  if (!ros) return reply.page('video-editor/page.ejs', vm);
  const shell = buildRosNativeShellLocals(req, scope, { projectId: scope.projectId, classicHref: '/apps/video-editor' + vm.qs, backHref: '/ros/apps' + vm.qs, backLabel: 'Apps' });
  return reply.view('ros/page-video-editor.ejs', { ...vm, ...shell });
}

export default async function videoEditorRoutes(app) {
  const g = { preHandler: guard };
  app.get('/apps/video-editor', g, handle);
  app.post('/apps/video-editor', g, handle);
  app.get('/ros/apps/video-editor', g, handle);
  app.post('/ros/apps/video-editor', g, handle);
}
