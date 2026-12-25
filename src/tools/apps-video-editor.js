// Apps > Video Editor (Dec 25, 2026, migration 942): the in-app video
// editor as a real catalog tool — the same store (src/video/store.js)
// the Classic and ROS editor pages use, so an agent's edit and the
// owner's edit are one record. Projects hold a media bin (uploads in the
// file pipeline, job photos/videos from field_photos), one timeline
// (video / text / audio tracks, millisecond clips) and render rows.
// queue_render enqueues the internal ffmpeg job (src/video/render.js);
// a finished render is a file in the project's pipeline — there is
// deliberately NO publish/post action (posting stays with the existing
// Shorts flow and its gates).
//
// Actions:
//   reads:  list_projects · get_project (id) · list_media (project_id)
//           · get_render (render_id)
//   writes: create_project (title, aspect?, job_id?) · update_project
//           add_media (project_id, source_type, storage_key | photo_id |
//           content_base64+filename) · set_timeline (project_id, timeline)
//           queue_render (project_id)
// Writes ride the run=true contract; classification lives in
// src/harness/policy.js (reads Tier 0, writes Tier 2).
import { registerTool } from './registry.js';
import * as store from '../video/store.js';
import { probeDurationMs, registerVideoRenderJob } from '../video/render.js';
import * as files from '../field/files.js';

registerVideoRenderJob();

const READ_ACTIONS = new Set(['list_projects', 'get_project', 'list_media', 'get_render']);
const WRITE_ACTIONS = new Set(['create_project', 'update_project', 'add_media', 'set_timeline', 'queue_render']);

registerTool('apps/video-editor', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Choose a project first. Video projects live in a project scope.' };
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const field = (k) => body[k] ?? query[k] ?? ctx.input?.params?.[k];
  const action = String(field('action') || query.mode || field('mode') || '').toLowerCase();
  const scope = { workspaceId: ctx.project.workspace_id ?? ctx.workspace?.id, projectId: ctx.project.id, userId: ctx.user?.id };
  if (action && !READ_ACTIONS.has(action) && !WRITE_ACTIONS.has(action)) {
    return { state: 'error', statusCode: 400, message: `Unknown apps/video-editor action '${action}'. Reads: list_projects, get_project, list_media, get_render. Writes: create_project, update_project, add_media, set_timeline, queue_render.` };
  }
  if (WRITE_ACTIONS.has(action) && !ctx.input?.run) {
    return { state: 'error', statusCode: 400, message: `${action} is a write: send "run": true (API keys also pass a brief_receipt from harness/brief for the same project and session). Nothing was changed.` };
  }
  try {
    if (!action || action === 'list_projects') {
      const projects = await store.listProjects(scope);
      return {
        state: 'ok', projects,
        computed: 'The Video Editor projects in this project scope, newest first. Actions: list_projects, get_project, list_media, get_render (reads); create_project, update_project, add_media, set_timeline, queue_render (writes, run=true).',
      };
    }
    if (action === 'get_project') {
      const project = await store.getProject(scope, field('id') ?? field('project_id'));
      if (!project) return { state: 'empty', statusCode: 404, message: `No video project #${field('id') ?? field('project_id')} in this project.` };
      return { state: 'ok', project };
    }
    if (action === 'list_media') {
      const project = await store.getProject(scope, field('project_id') ?? field('id'));
      if (!project) return { state: 'empty', statusCode: 404, message: `No video project #${field('project_id') ?? field('id')} in this project.` };
      return { state: 'ok', media: project.media };
    }
    if (action === 'get_render') {
      const render = await store.getRender(scope, field('render_id') ?? field('id'));
      if (!render) return { state: 'empty', statusCode: 404, message: `No render #${field('render_id') ?? field('id')} in this project.` };
      return { state: 'ok', render };
    }
    if (action === 'create_project') {
      const project = await store.createProject(scope, { title: field('title'), aspect: field('aspect') || '16:9', job_id: field('job_id') ?? null });
      return { state: 'ok', project, flash: `Video project #${project.id} created (${project.aspect}).` };
    }
    if (action === 'update_project') {
      const project = await store.updateProject(scope, field('id') ?? field('project_id'), {
        title: field('title'), aspect: field('aspect'), status: field('status'),
        job_id: field('job_id') === undefined ? undefined : field('job_id'),
      });
      return { state: 'ok', project, flash: `Video project #${project.id} updated.` };
    }
    if (action === 'add_media') {
      const projectId = field('project_id') ?? field('video_project_id');
      const sourceType = String(field('source_type') || 'upload');
      let storageKey = field('storage_key') || null;
      // An upload can arrive as bytes: they land in the file pipeline
      // first (same store every upload uses), then the bin row points at
      // the key — the bin never holds bytes itself.
      if (!storageKey && typeof field('content_base64') === 'string' && field('content_base64')) {
        const buffer = Buffer.from(field('content_base64'), 'base64');
        const stored = await files.putBytes({ workspaceId: scope.workspaceId, projectId: scope.projectId }, buffer);
        storageKey = stored.storage_key;
      }
      const media = await store.addMedia(scope, {
        video_project_id: projectId, source_type: sourceType,
        name: field('name') || field('filename') || '', storage_key: storageKey,
        photo_id: field('photo_id') ?? null, duration_ms: field('duration_ms') ?? null,
      });
      // Best-effort duration probe for local files; a miss leaves the
      // duration null (the editor shows it as unknown, never a guess).
      if (media.duration_ms == null) {
        const p = store.resolveMediaPath(media);
        if (p) {
          const dur = await probeDurationMs(p).catch(() => null);
          if (dur) { await store.updateMediaDuration(scope, media.id, dur).catch(() => {}); media.duration_ms = dur; }
        }
      }
      return { state: 'ok', media, flash: `Media #${media.id} added to the bin (${media.source_type}).` };
    }
    if (action === 'set_timeline') {
      let timeline = field('timeline');
      if (typeof timeline === 'string') { try { timeline = JSON.parse(timeline); } catch { return { state: 'error', statusCode: 400, message: 'timeline must be a JSON object with a tracks array.' }; } }
      const saved = await store.setTimeline(scope, field('project_id') ?? field('video_project_id'), timeline);
      return { state: 'ok', timeline: saved, flash: `Timeline saved (version ${saved.version}, ${store.timelineDurationMs(saved)} ms).` };
    }
    if (action === 'queue_render') {
      const render = await store.queueRender(scope, field('project_id') ?? field('video_project_id'), { format: field('format') || 'mp4' });
      return { state: 'ok', render, flash: `Render #${render.id} queued — the worker walks it to done and the MP4 lands in the project files.` };
    }
  } catch (e) {
    if (e.code === 'invalid_args') return { state: 'error', statusCode: 400, message: `Video Editor: ${e.message}` };
    if (e.code === 'not_found') return { state: 'error', statusCode: 404, message: `Video Editor: ${e.message}` };
    if (e.statusCode) return { state: 'error', statusCode: e.statusCode, message: `Video Editor: ${e.message}` };
    return { state: 'error', message: `Video Editor: ${e.message}` };
  }
});
