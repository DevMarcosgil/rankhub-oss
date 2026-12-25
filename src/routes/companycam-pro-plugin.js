/**
 * CompanyCam Pro — Fastify Plugin Routes (Waves 1–6 Complete: 34 Gated Routes)
 */

import { createCompanyCamStore } from '../cam/store.js';
import { matchJobsByGeofence } from '../cam/geo.js';
import { evaluateTemplateProgress } from '../cam/capture-templates.js';
import { STANDARD_TAG_TAXONOMY } from '../cam/smart-tags.js';
import { renderBeforeAfterSvg, BRAND_PALETTES } from '../cam/before-after.js';
import { verifyTimelineAccess, verifyGuestUploadAccess } from '../cam/timelines.js';
import { createAiVisionAdapter } from '../cam/ai-vision.js';
import { renderEvidenceWatermarkSvg } from '../cam/media-modes.js';
import { clusterPhotosForMap } from '../cam/map-cluster.js';
import {
  buildProposalPhotoPayload,
  buildEstimateDraftItemsFromWalkthrough,
  buildNeedsBidHandoff,
} from '../cam/rankhub-bridge.js';

export function mountCompanyCamPro(app, options = {}) {
  const env = options.env || process.env;
  const enabled = options.enabled !== undefined ? Boolean(options.enabled) : env.COMPANYCAM_PRO === '1';
  if (!enabled) {
    return { mounted: false, routeCount: 0 };
  }

  const store = options.store || createCompanyCamStore({ pool: options.pool || null });
  const aiVision = options.aiVision || createAiVisionAdapter({ env, liveProvider: options.aiVisionProvider || null });

  const rawGetScope =
    options.getScope ||
    ((req) => ({
      workspace_id: Number(req.headers['x-workspace-id'] || 1),
      project_id: Number(req.headers['x-project-id'] || 22),
      user_id: Number(req.headers['x-user-id'] || 1),
      user_name: String(req.headers['x-user-name'] || 'Field User'),
    }));

  const getScope = (req) => {
    const s = rawGetScope(req) || {};
    const workspaceId = Number(s.workspace_id ?? s.workspaceId ?? 0);
    const projectId = Number(s.project_id ?? s.projectId ?? 0);
    const userId = s.user_id ?? s.userId ?? req.auth?.user?.id ?? null;
    const userName = String(s.user_name ?? s.userName ?? req.auth?.user?.name ?? 'Field User');
    const brandKey = String(s.brand_key ?? s.brandKey ?? 'default');
    return {
      ...s,
      workspace_id: workspaceId,
      project_id: projectId,
      user_id: userId != null ? Number(userId) : null,
      user_name: userName,
      brand_key: brandKey,
      workspaceId,
      projectId,
      userId: userId != null ? Number(userId) : null,
    };
  };

  const verifyCsrf =
    options.verifyCsrf ||
    ((req) => {
      if (!options.requireCsrf) return true;
      const expected = req.csrfToken || req.headers['x-expected-csrf'] || options.csrfToken;
      const provided = req.headers['x-csrf-token'] || req.body?._csrf;
      return Boolean(expected && provided && provided === expected);
    });

  let routeCount = 0;
  function route(method, path, handler, { isPublic = false } = {}) {
    routeCount += 1;
    app[method.toLowerCase()](path, async (req, reply) => {
      if (!isPublic && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase())) {
        if (!verifyCsrf(req)) {
          return reply.code(403).send({ ok: false, error: 'csrf_invalid' });
        }
      }
      try {
        return await handler(req, reply);
      } catch (err) {
        return reply.code(400).send({ ok: false, error: err?.message || 'bad_request' });
      }
    });
  }

  route('GET', '/cam', async (req, reply) => {
    const scope = getScope(req);
    const shellCtx = typeof options.getShellContext === 'function' ? options.getShellContext(req, scope) : {};
    if (typeof reply.view === 'function') {
      return reply.view('cam/index.ejs', {
        tool: 'FieldCam Pro',
        toolkit: 'Field',
        toolPath: '/cam',
        query: req.query || {},
        project: { id: scope.project_id, brand_key: scope.brand_key || 'default' },
        auth: { user_id: scope.user_id, name: scope.user_name },
        icon: shellCtx.icon || 'camera',
        csrfToken: req.csrfToken || options.csrfToken || '',
        inRos: Boolean(shellCtx.inRos),
        backHref: shellCtx.backHref || `/field/photos?project=${encodeURIComponent(String(scope.project_id || ''))}`,
        backLabel: shellCtx.backLabel || 'Field Photos',
        libDock: shellCtx.libDock || null,
        currentPath: shellCtx.currentPath || '/cam',
      });
    }
    return reply.send({ ok: true, view: 'cam/index.ejs', scope });
  });

  route('GET', '/api/cam/jobs', async (req, reply) => {
    const scope = getScope(req);
    return reply.send({ ok: true, jobs: await store.listJobs(scope) });
  });

  route('POST', '/api/cam/jobs', async (req, reply) => {
    const scope = getScope(req);
    const job = await store.upsertJob(scope, req.body || {});
    return reply.code(201).send({ ok: true, job });
  });

  route('GET', '/api/cam/feed', async (req, reply) => {
    const scope = getScope(req);
    const q = req.query || {};
    const photos = await store.listPhotos(scope, {
      q: q.q,
      job_id: q.job_id ? Number(q.job_id) : null,
      tags: q.tags ? String(q.tags).split(',').filter(Boolean) : [],
      tagMode: q.tagMode || 'all',
      has_annotations: q.has_annotations === '1' || q.has_annotations === 'true',
      from: q.from,
      to: q.to,
    });
    const activity = await store.listActivity(scope, {
      job_id: q.job_id ? Number(q.job_id) : null,
      limit: Number(q.limit || 40),
    });
    return reply.send({ ok: true, count: photos.length, photos, activity });
  });

  route('POST', '/api/cam/photos', async (req, reply) => {
    const scope = getScope(req);
    const photo = await store.addPhoto(scope, req.body || {});
    return reply.code(201).send({ ok: true, photo });
  });

  route('GET', '/api/cam/photos/:id', async (req, reply) => {
    const scope = getScope(req);
    const photo = await store.getPhoto(scope, req.params.id);
    if (!photo) return reply.code(404).send({ ok: false, error: 'photo_not_found' });
    return reply.send({ ok: true, photo });
  });

  route('GET', '/api/cam/tags/taxonomy', async (_req, reply) => {
    return reply.send({ ok: true, taxonomy: STANDARD_TAG_TAXONOMY, palettes: BRAND_PALETTES });
  });

  route('POST', '/api/cam/photos/bulk-tags', async (req, reply) => {
    const scope = getScope(req);
    const body = req.body || {};
    const updated = await store.updatePhotoTags(scope, body.photo_ids || [], {
      add: body.add || [],
      remove: body.remove || [],
    });
    return reply.send({ ok: true, updated_count: updated.length, photos: updated });
  });

  route('POST', '/api/cam/photos/:id/annotations', async (req, reply) => {
    const scope = getScope(req);
    const saved = await store.saveAnnotations(scope, req.params.id, req.body?.layers || []);
    if (!saved) return reply.code(404).send({ ok: false, error: 'photo_not_found' });
    return reply.code(201).send({ ok: true, annotation: saved });
  });

  route('GET', '/api/cam/photos/:id/annotations', async (req, reply) => {
    const scope = getScope(req);
    const versions = await store.listAnnotationVersions(scope, req.params.id);
    return reply.send({ ok: true, versions });
  });

  route('POST', '/api/cam/photos/:id/comments', async (req, reply) => {
    const scope = getScope(req);
    const comment = await store.addComment(scope, req.params.id, req.body || {});
    if (!comment) return reply.code(404).send({ ok: false, error: 'photo_not_found' });
    return reply.code(201).send({ ok: true, comment });
  });

  route('POST', '/api/cam/comments/:id/resolve', async (req, reply) => {
    const scope = getScope(req);
    const comment = await store.resolveComment(scope, req.params.id, req.body?.resolved !== false);
    if (!comment) return reply.code(404).send({ ok: false, error: 'comment_not_found' });
    return reply.send({ ok: true, comment });
  });

  route('GET', '/api/cam/before-after', async (req, reply) => {
    const scope = getScope(req);
    const jobId = req.query?.job_id ? Number(req.query.job_id) : null;
    return reply.send({ ok: true, pairs: await store.listBeforeAfter(scope, jobId) });
  });

  route('POST', '/api/cam/before-after', async (req, reply) => {
    const scope = getScope(req);
    const pair = await store.createBeforeAfter(scope, req.body || {});
    const svg = renderBeforeAfterSvg(pair, {
      beforeUrl: req.body?.before_url || '',
      afterUrl: req.body?.after_url || '',
    });
    return reply.code(201).send({ ok: true, pair, svg });
  });

  route('GET', '/api/cam/templates', async (req, reply) => {
    const scope = getScope(req);
    return reply.send({ ok: true, templates: await store.listTemplates(scope, req.query?.trade || null) });
  });

  route('POST', '/api/cam/templates', async (req, reply) => {
    const scope = getScope(req);
    const template = await store.createTemplate(scope, req.body || {});
    return reply.code(201).send({ ok: true, template });
  });

  route('GET', '/api/cam/jobs/:jobId/template-progress/:templateKey', async (req, reply) => {
    const scope = getScope(req);
    const templates = await store.listTemplates(scope);
    const tpl = templates.find((t) => t.template_key === req.params.templateKey);
    if (!tpl) return reply.code(404).send({ ok: false, error: 'template_not_found' });
    const photos = await store.listPhotos(scope, { job_id: Number(req.params.jobId) });
    return reply.send({ ok: true, progress: evaluateTemplateProgress(tpl, photos) });
  });

  route('GET', '/api/cam/walkthroughs', async (req, reply) => {
    const scope = getScope(req);
    const jobId = req.query?.job_id ? Number(req.query.job_id) : null;
    return reply.send({ ok: true, walkthroughs: await store.listWalkthroughs(scope, jobId) });
  });

  route('POST', '/api/cam/walkthroughs', async (req, reply) => {
    const scope = getScope(req);
    const walkthrough = await store.createWalkthrough(scope, req.body || {});
    return reply.code(201).send({ ok: true, walkthrough });
  });

  route('GET', '/api/cam/pages', async (req, reply) => {
    const scope = getScope(req);
    const jobId = req.query?.job_id ? Number(req.query.job_id) : null;
    return reply.send({ ok: true, pages: await store.listFieldPages(scope, jobId) });
  });

  route('POST', '/api/cam/pages', async (req, reply) => {
    const scope = getScope(req);
    const page = await store.createFieldPage(scope, req.body || {});
    return reply.code(201).send({ ok: true, page });
  });

  route('GET', '/api/cam/reports', async (req, reply) => {
    const scope = getScope(req);
    const jobId = req.query?.job_id ? Number(req.query.job_id) : null;
    return reply.send({ ok: true, reports: await store.listReports(scope, jobId) });
  });

  route('POST', '/api/cam/reports', async (req, reply) => {
    const scope = getScope(req);
    const report = await store.generateReport(scope, req.body || {});
    return reply.code(201).send({ ok: true, report_id: report.id, title: report.title, photo_count: report.photo_count });
  });

  route('GET', '/api/cam/reports/:id/html', async (req, reply) => {
    const scope = getScope(req);
    const report = await store.getReport(scope, req.params.id);
    if (!report) return reply.code(404).send({ ok: false, error: 'report_not_found' });
    reply.header?.('content-type', 'text/html; charset=utf-8');
    return reply.send(report.html_snapshot);
  });

  route('POST', '/api/cam/geofence/match', async (req, reply) => {
    const scope = getScope(req);
    const jobs = await store.listJobs(scope);
    const result = matchJobsByGeofence(req.body || {}, jobs, req.body?.options || {});
    return reply.send({ ok: true, ...result });
  });

  route('GET', '/api/cam/map/clusters', async (req, reply) => {
    const scope = getScope(req);
    const q = req.query || {};
    const photos = await store.listPhotos(scope, { job_id: q.job_id ? Number(q.job_id) : null });
    const bounds =
      q.south != null && q.north != null && q.west != null && q.east != null
        ? { south: Number(q.south), north: Number(q.north), west: Number(q.west), east: Number(q.east) }
        : null;
    const clustered = clusterPhotosForMap(photos, { zoom: Number(q.zoom || 12), bounds });
    return reply.send({ ok: true, ...clustered });
  });

  route('POST', '/api/cam/photos/:id/analyze', async (req, reply) => {
    const scope = getScope(req);
    const photo = await store.getPhoto(scope, req.params.id);
    if (!photo) return reply.code(404).send({ ok: false, error: 'photo_not_found' });
    const analysis = await aiVision.analyzePhoto(photo);
    return reply.send({ ok: true, analysis });
  });

  route('GET', '/api/cam/photos/:id/watermark.svg', async (req, reply) => {
    const scope = getScope(req);
    const photo = await store.getPhoto(scope, req.params.id);
    if (!photo) return reply.code(404).send({ ok: false, error: 'photo_not_found' });
    const jobs = await store.listJobs(scope);
    const job = jobs.find((j) => Number(j.id) === Number(photo.job_id)) || {};
    const svg = renderEvidenceWatermarkSvg({
      captured_at: photo.captured_at,
      lat: photo.lat,
      lng: photo.lng,
      job_name: job.name || `Job #${photo.job_id}`,
      address: job.address || '',
      author_name: photo.author_name,
      brand_key: job.brand_key || 'default',
    });
    reply.header?.('content-type', 'image/svg+xml; charset=utf-8');
    return reply.send(svg);
  });

  route('GET', '/api/cam/jobs/:jobId/bridge/proposal', async (req, reply) => {
    const scope = getScope(req);
    const jobId = Number(req.params.jobId);
    const photos = await store.listPhotos(scope, { job_id: jobId });
    const pairs = await store.listBeforeAfter(scope, jobId);
    return reply.send({ ok: true, payload: buildProposalPhotoPayload({ job_id: jobId, photos, beforeAfterPairs: pairs }) });
  });

  route('POST', '/api/cam/jobs/:jobId/bridge/needs-bid', async (req, reply) => {
    const scope = getScope(req);
    const handoff = buildNeedsBidHandoff({
      workspace_id: scope.workspace_id,
      project_id: scope.project_id,
      source_job_id: Number(req.params.jobId),
      finding: req.body?.finding || {},
      photo_ids: req.body?.photo_ids || [],
    });
    return reply.code(201).send({ ok: true, handoff });
  });

  route('POST', '/api/cam/walkthroughs/:id/bridge/estimate-draft', async (req, reply) => {
    const scope = getScope(req);
    const list = await store.listWalkthroughs(scope);
    const wt = list.find((w) => Number(w.id) === Number(req.params.id));
    if (!wt) return reply.code(404).send({ ok: false, error: 'walkthrough_not_found' });
    const draft = buildEstimateDraftItemsFromWalkthrough({ job_id: wt.job_id, walkthrough: wt });
    return reply.send({ ok: true, draft });
  });

  route('POST', '/api/cam/timelines', async (req, reply) => {
    const scope = getScope(req);
    const created = await store.createTimeline(scope, req.body || {});
    return reply.code(201).send({
      ok: true,
      raw_token: created.raw_token,
      share_path: `/cam/share/${created.raw_token}`,
      timeline: {
        id: created.timeline.id,
        title: created.timeline.title,
        share_token_hint: created.timeline.share_token_hint,
        access_scope: created.timeline.access_scope,
        expires_at: created.timeline.expires_at,
      },
    });
  });

  route('POST', '/api/cam/timelines/:id/revoke', async (req, reply) => {
    const scope = getScope(req);
    const revoked = await store.revokeTimeline(scope, req.params.id);
    if (!revoked) return reply.code(404).send({ ok: false, error: 'timeline_not_found' });
    return reply.send({ ok: true, status: revoked.status });
  });

  route(
    'GET',
    '/cam/share/:token',
    async (req, reply) => {
      const timeline = await store.findTimelineByRawToken(req.params.token);
      const check = verifyTimelineAccess(timeline, req.params.token, req.query?.pin || null);
      if (!check.allowed) {
        return reply.code(check.reason === 'pin_required' ? 401 : 403).send({ ok: false, error: check.reason });
      }
      timeline.view_count += 1;
      const scope = { workspace_id: timeline.workspace_id, project_id: timeline.project_id };
      const photos = await store.listPhotos(scope, {
        job_id: timeline.job_id,
        tags: timeline.tag_filter || [],
      });
      return reply.send({
        ok: true,
        timeline: { title: timeline.title, access_scope: timeline.access_scope, view_count: timeline.view_count },
        photos: photos.map((p) => ({
          id: p.id,
          url: p.url,
          caption: p.caption,
          tags: p.tags,
          captured_at: timeline.show_timestamps ? p.captured_at : null,
          annotations: timeline.show_annotations ? p.annotations : [],
        })),
      });
    },
    { isPublic: true }
  );

  route('POST', '/api/cam/guest-links', async (req, reply) => {
    const scope = getScope(req);
    const created = await store.createGuestLink(scope, req.body || {});
    return reply.code(201).send({
      ok: true,
      raw_token: created.raw_token,
      guest_path: `/cam/guest/${created.raw_token}`,
      guest_link: {
        id: created.guest_link.id,
        label: created.guest_link.label,
        token_hint: created.guest_link.token_hint,
        max_uploads: created.guest_link.max_uploads,
        expires_at: created.guest_link.expires_at,
      },
    });
  });

  route(
    'POST',
    '/cam/guest/:token/upload',
    async (req, reply) => {
      const link = await store.findGuestLinkByRawToken(req.params.token);
      const check = verifyGuestUploadAccess(link, req.params.token);
      if (!check.allowed) return reply.code(403).send({ ok: false, error: check.reason });
      link.upload_count += 1;
      const scope = { workspace_id: link.workspace_id, project_id: link.project_id, user_name: req.body?.guest_name || 'Guest Upload' };
      const photo = await store.addPhoto(scope, {
        ...(req.body || {}),
        job_id: link.job_id,
        moderation_status: check.require_moderation ? 'pending_review' : 'approved',
      });
      return reply.code(201).send({ ok: true, photo_id: photo.id, moderation_status: photo.moderation_status });
    },
    { isPublic: true }
  );

  route('GET', '/api/cam/sync/queue', async (req, reply) => {
    const scope = getScope(req);
    return reply.send({ ok: true, queue: await store.listSyncQueue(scope) });
  });

  route('POST', '/api/cam/sync/enqueue', async (req, reply) => {
    const scope = getScope(req);
    const item = await store.enqueueOfflineItem(scope, req.body || {});
    return reply.code(201).send({ ok: true, item });
  });

  route('POST', '/api/cam/sync/flush', async (req, reply) => {
    const scope = getScope(req);
    const results = await store.processSyncBatch(scope, Number(req.body?.limit || 5));
    return reply.send({ ok: true, synced: results.length, results });
  });

  return { mounted: true, routeCount, store };
}
