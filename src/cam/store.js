/**
 * CompanyCam Pro — Dual-Mode Multi-Tenant Data Store
 */

import { normalizeLayers, renderAnnotationsSvg } from './annotations.js';
import { normalizeBeforeAfterConfig } from './before-after.js';
import { listSystemCaptureTemplates, normalizeCaptureTemplate } from './capture-templates.js';
import { normalizeTags, suggestAutoTags, filterPhotos } from './smart-tags.js';
import { createWalkthroughRecord } from './walkthroughs.js';
import { buildTimelineRecord, buildGuestUploadLink, sha256Hex } from './timelines.js';
import { normalizeFieldPageBlocks, renderPhotoReportHtml } from './pages-reports.js';
import { createSyncQueueItem, transitionSyncItem, selectNextSyncBatch } from './offline-sync.js';

export function createCompanyCamStore({ pool = null } = {}) {
  let seq = 1;
  const nextId = () => seq++;

  const mem = {
    jobs: [],
    photos: [],
    annotations: [],
    beforeAfter: [],
    timelines: [],
    guestLinks: [],
    walkthroughs: [],
    pages: [],
    templates: [],
    comments: [],
    reports: [],
    syncQueue: [],
    activity: [],
    webhooks: [],
  };

  function scopeMatch(row, scope) {
    return Number(row.workspace_id) === Number(scope.workspace_id) && Number(row.project_id) === Number(scope.project_id);
  }

  function recordActivity(scope, { job_id = null, photo_id = null, actor_user_id = null, actor_name = 'Field User', event_type, summary, payload = {} }) {
    const entry = {
      id: nextId(),
      workspace_id: Number(scope.workspace_id),
      project_id: Number(scope.project_id),
      job_id: job_id != null ? Number(job_id) : null,
      photo_id: photo_id != null ? Number(photo_id) : null,
      actor_user_id,
      actor_name: String(actor_name || 'Field User').slice(0, 120),
      event_type: String(event_type || 'event').slice(0, 48),
      summary: String(summary || '').slice(0, 255),
      payload,
      created_at: new Date().toISOString(),
    };
    mem.activity.unshift(entry);
    return entry;
  }

  return {
    mode: pool ? 'mariadb' : 'memory',

    async upsertJob(scope, job) {
      const existing = mem.jobs.find((j) => scopeMatch(j, scope) && Number(j.id) === Number(job.id));
      if (existing) {
        Object.assign(existing, job);
        return existing;
      }
      const created = {
        id: Number(job.id || nextId()),
        workspace_id: Number(scope.workspace_id),
        project_id: Number(scope.project_id),
        name: String(job.name || `Job #${job.id || seq}`),
        address: job.address || null,
        lat: job.lat ?? null,
        lng: job.lng ?? null,
        radius_m: Number(job.radius_m ?? 150),
        brand_key: job.brand_key || 'default',
        created_at: new Date().toISOString(),
      };
      mem.jobs.push(created);
      return created;
    },

    async listJobs(scope) {
      if (pool) {
        const [rows] = await pool.query(
          `SELECT id, COALESCE(NULLIF(job_name, ''), NULLIF(company, ''), NULLIF(job_code, ''), CONCAT('Job #', id)) AS name, address, lat, lng
             FROM field_jobs
            WHERE workspace_id = ? AND project_id = ? AND deleted_at IS NULL
            ORDER BY id DESC LIMIT 200`,
          [scope.workspace_id, scope.project_id]
        );
        return rows;
      }
      return mem.jobs.filter((j) => scopeMatch(j, scope));
    },

    async addPhoto(scope, input) {
      const autoTags = suggestAutoTags(input);
      const photo = {
        id: nextId(),
        workspace_id: Number(scope.workspace_id),
        project_id: Number(scope.project_id),
        job_id: Number(input.job_id),
        filename: String(input.filename || `photo_${seq}.jpg`).slice(0, 255),
        url: input.url || `/static/placeholder-photo.svg`,
        caption: String(input.caption || '').slice(0, 500),
        shot_key: input.shot_key ? String(input.shot_key).slice(0, 64) : null,
        media_mode: ['standard', '360_pano', 'dual_cam', 'video_clip'].includes(input.media_mode) ? input.media_mode : 'standard',
        tags: normalizeTags([...(input.tags || []), ...autoTags]),
        lat: input.lat != null ? Number(input.lat) : null,
        lng: input.lng != null ? Number(input.lng) : null,
        uploaded_by: scope.user_id ?? null,
        author_name: String(input.author_name || scope.user_name || 'Field Tech').slice(0, 120),
        moderation_status: input.moderation_status || 'approved',
        captured_at: input.captured_at || new Date().toISOString(),
        created_at: new Date().toISOString(),
      };
      mem.photos.unshift(photo);
      recordActivity(scope, {
        job_id: photo.job_id,
        photo_id: photo.id,
        actor_user_id: scope.user_id,
        actor_name: photo.author_name,
        event_type: 'photo_added',
        summary: `Added photo "${photo.caption || photo.filename}"`,
        payload: { tags: photo.tags, media_mode: photo.media_mode },
      });
      return photo;
    },

    async getPhoto(scope, photoId) {
      const photo = mem.photos.find((p) => scopeMatch(p, scope) && Number(p.id) === Number(photoId));
      if (!photo) return null;
      const latestAnn = mem.annotations
        .filter((a) => scopeMatch(a, scope) && Number(a.photo_id) === Number(photoId))
        .sort((a, b) => b.version_num - a.version_num)[0];
      const comments = mem.comments.filter((c) => scopeMatch(c, scope) && Number(c.photo_id) === Number(photoId));
      return {
        ...photo,
        annotations: latestAnn ? latestAnn.layers : [],
        annotation_version: latestAnn ? latestAnn.version_num : 0,
        annotation_count: latestAnn ? latestAnn.layers.length : 0,
        comments,
      };
    },

    async listPhotos(scope, filters = {}) {
      const scoped = mem.photos
        .filter((p) => scopeMatch(p, scope))
        .map((p) => {
          const latestAnn = mem.annotations
            .filter((a) => scopeMatch(a, scope) && Number(a.photo_id) === Number(p.id))
            .sort((a, b) => b.version_num - a.version_num)[0];
          return {
            ...p,
            annotations: latestAnn ? latestAnn.layers : [],
            annotation_count: latestAnn ? latestAnn.layers.length : 0,
          };
        });
      return filterPhotos(scoped, filters);
    },

    async updatePhotoTags(scope, photoIds = [], { add = [], remove = [] } = {}) {
      const idSet = new Set(photoIds.map(Number));
      const removeKeys = new Set(normalizeTags(remove).map((t) => t.toLowerCase()));
      const addClean = normalizeTags(add);
      const updated = [];
      for (const p of mem.photos) {
        if (!scopeMatch(p, scope) || !idSet.has(Number(p.id))) continue;
        const kept = normalizeTags(p.tags || []).filter((t) => !removeKeys.has(t.toLowerCase()));
        p.tags = normalizeTags([...kept, ...addClean]);
        updated.push(p);
      }
      return updated;
    },

    async saveAnnotations(scope, photoId, layers = []) {
      const photo = mem.photos.find((p) => scopeMatch(p, scope) && Number(p.id) === Number(photoId));
      if (!photo) return null;
      const cleanLayers = normalizeLayers(layers);
      const prev = mem.annotations
        .filter((a) => scopeMatch(a, scope) && Number(a.photo_id) === Number(photoId))
        .sort((a, b) => b.version_num - a.version_num)[0];
      const version_num = prev ? prev.version_num + 1 : 1;
      const svg_cache = renderAnnotationsSvg(cleanLayers);

      if (pool) {
        await pool.query(
          `INSERT INTO ccam_photo_annotations (workspace_id, project_id, photo_id, job_id, version_num, layers_json, svg_cache, created_by, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [scope.workspace_id, scope.project_id, photoId, photo.job_id, version_num, JSON.stringify(cleanLayers), svg_cache, scope.user_id ?? null, scope.user_id ?? null]
        );
      }

      const rec = {
        id: nextId(),
        workspace_id: Number(scope.workspace_id),
        project_id: Number(scope.project_id),
        photo_id: Number(photoId),
        job_id: photo.job_id,
        version_num,
        layers: cleanLayers,
        svg_cache,
        created_by: scope.user_id ?? null,
        created_at: new Date().toISOString(),
      };
      mem.annotations.push(rec);
      recordActivity(scope, {
        job_id: photo.job_id,
        photo_id: photo.id,
        actor_user_id: scope.user_id,
        actor_name: scope.user_name || 'Field Tech',
        event_type: 'photo_annotated',
        summary: `Saved ${cleanLayers.length} annotation(s) (v${version_num})`,
      });
      return rec;
    },

    async listAnnotationVersions(scope, photoId) {
      return mem.annotations
        .filter((a) => scopeMatch(a, scope) && Number(a.photo_id) === Number(photoId))
        .sort((a, b) => b.version_num - a.version_num);
    },

    async addComment(scope, photoId, input) {
      const photo = mem.photos.find((p) => scopeMatch(p, scope) && Number(p.id) === Number(photoId));
      if (!photo) return null;
      const body = String(input.body || '').trim().slice(0, 2000);
      if (!body) throw new Error('Comment body is required');
      const mentions = Array.from(new Set((body.match(/@[a-zA-Z0-9._-]+/g) || []).map((m) => m.slice(1))));
      const rec = {
        id: nextId(),
        workspace_id: Number(scope.workspace_id),
        project_id: Number(scope.project_id),
        photo_id: Number(photoId),
        job_id: photo.job_id,
        parent_comment_id: input.parent_comment_id ? Number(input.parent_comment_id) : null,
        author_user_id: scope.user_id ?? null,
        author_name: String(input.author_name || scope.user_name || 'Field Tech').slice(0, 120),
        body,
        pin_x: input.pin_x != null ? Math.max(0, Math.min(1, Number(input.pin_x))) : null,
        pin_y: input.pin_y != null ? Math.max(0, Math.min(1, Number(input.pin_y))) : null,
        mentions,
        resolved: false,
        created_at: new Date().toISOString(),
      };
      mem.comments.push(rec);
      recordActivity(scope, {
        job_id: photo.job_id,
        photo_id: photo.id,
        actor_user_id: scope.user_id,
        actor_name: rec.author_name,
        event_type: 'comment_added',
        summary: `Commented on photo #${photo.id}${mentions.length ? ` (mentioned ${mentions.join(', ')})` : ''}`,
      });
      return rec;
    },

    async resolveComment(scope, commentId, resolved = true) {
      const c = mem.comments.find((x) => scopeMatch(x, scope) && Number(x.id) === Number(commentId));
      if (!c) return null;
      c.resolved = Boolean(resolved);
      c.resolved_at = c.resolved ? new Date().toISOString() : null;
      return c;
    },

    async createBeforeAfter(scope, input) {
      const cfg = normalizeBeforeAfterConfig(input);
      const rec = {
        id: nextId(),
        workspace_id: Number(scope.workspace_id),
        project_id: Number(scope.project_id),
        job_id: Number(input.job_id),
        ...cfg,
        created_by: scope.user_id ?? null,
        created_at: new Date().toISOString(),
      };
      mem.beforeAfter.unshift(rec);
      recordActivity(scope, {
        job_id: rec.job_id,
        actor_user_id: scope.user_id,
        actor_name: scope.user_name || 'Field Tech',
        event_type: 'before_after_created',
        summary: `Created Before/After "${rec.title}"`,
      });
      return rec;
    },

    async listBeforeAfter(scope, jobId = null) {
      return mem.beforeAfter.filter(
        (b) => scopeMatch(b, scope) && (jobId == null || Number(b.job_id) === Number(jobId))
      );
    },

    async listTemplates(scope, trade = null) {
      const system = listSystemCaptureTemplates(trade);
      const custom = mem.templates.filter(
        (t) => scopeMatch(t, scope) && (!trade || t.trade === String(trade).toLowerCase())
      );
      return [...custom, ...system];
    },

    async createTemplate(scope, input) {
      const norm = normalizeCaptureTemplate(input);
      const rec = {
        id: nextId(),
        workspace_id: Number(scope.workspace_id),
        project_id: Number(scope.project_id),
        ...norm,
        is_system: false,
        created_by: scope.user_id ?? null,
        created_at: new Date().toISOString(),
      };
      mem.templates.push(rec);
      return rec;
    },

    async createWalkthrough(scope, input) {
      const wt = createWalkthroughRecord(input);
      const rec = {
        id: nextId(),
        workspace_id: Number(scope.workspace_id),
        project_id: Number(scope.project_id),
        ...wt,
        recorded_by: scope.user_id ?? null,
        created_at: new Date().toISOString(),
      };
      mem.walkthroughs.unshift(rec);
      recordActivity(scope, {
        job_id: rec.job_id,
        actor_user_id: scope.user_id,
        actor_name: scope.user_name || 'Field Tech',
        event_type: 'walkthrough_recorded',
        summary: rec.summary,
      });
      return rec;
    },

    async listWalkthroughs(scope, jobId = null) {
      return mem.walkthroughs.filter(
        (w) => scopeMatch(w, scope) && (jobId == null || Number(w.job_id) === Number(jobId))
      );
    },

    async createFieldPage(scope, input) {
      const blocks = normalizeFieldPageBlocks(input.blocks || []);
      const rec = {
        id: nextId(),
        workspace_id: Number(scope.workspace_id),
        project_id: Number(scope.project_id),
        job_id: Number(input.job_id),
        page_type: String(input.page_type || 'inspection').slice(0, 40),
        title: String(input.title || 'Field Page').trim().slice(0, 180),
        blocks,
        status: 'draft',
        created_by: scope.user_id ?? null,
        created_at: new Date().toISOString(),
      };
      mem.pages.unshift(rec);
      return rec;
    },

    async listFieldPages(scope, jobId = null) {
      return mem.pages.filter((p) => scopeMatch(p, scope) && (jobId == null || Number(p.job_id) === Number(jobId)));
    },

    async generateReport(scope, input) {
      const job = mem.jobs.find((j) => scopeMatch(j, scope) && Number(j.id) === Number(input.job_id)) || {
        id: input.job_id,
        name: `Job #${input.job_id}`,
      };
      const allJobPhotos = await this.listPhotos(scope, { job_id: input.job_id });
      const selected =
        Array.isArray(input.photo_ids) && input.photo_ids.length > 0
          ? allJobPhotos.filter((p) => input.photo_ids.map(Number).includes(Number(p.id)))
          : allJobPhotos;
      const beforeAfterPairs = await this.listBeforeAfter(scope, input.job_id);
      const walkthroughs = await this.listWalkthroughs(scope, input.job_id);
      const walkthroughItems = walkthroughs.flatMap((w) => w.extracted_items || []);

      const html_snapshot = renderPhotoReportHtml({
        title: input.title || `${job.name} — Photo Report`,
        job,
        brand_key: input.brand_key || job.brand_key || 'default',
        summary: input.summary || '',
        photos: selected,
        beforeAfterPairs,
        walkthroughItems,
      });

      const rec = {
        id: nextId(),
        workspace_id: Number(scope.workspace_id),
        project_id: Number(scope.project_id),
        job_id: Number(input.job_id),
        report_type: String(input.report_type || 'photo_report'),
        title: String(input.title || `${job.name} — Photo Report`).slice(0, 180),
        brand_key: input.brand_key || job.brand_key || 'default',
        photo_count: selected.length,
        html_snapshot,
        status: 'draft',
        created_by: scope.user_id ?? null,
        created_at: new Date().toISOString(),
      };
      mem.reports.unshift(rec);
      return rec;
    },

    async listReports(scope, jobId = null) {
      return mem.reports
        .filter((r) => scopeMatch(r, scope) && (jobId == null || Number(r.job_id) === Number(jobId)))
        .map(({ html_snapshot, ...rest }) => rest);
    },

    async getReport(scope, reportId) {
      return mem.reports.find((r) => scopeMatch(r, scope) && Number(r.id) === Number(reportId)) || null;
    },

    async createTimeline(scope, input) {
      const { raw_token, record } = buildTimelineRecord(input);
      const saved = {
        id: nextId(),
        workspace_id: Number(scope.workspace_id),
        project_id: Number(scope.project_id),
        ...record,
        created_by: scope.user_id ?? null,
        created_at: new Date().toISOString(),
      };
      mem.timelines.unshift(saved);
      return { raw_token, timeline: saved };
    },

    async findTimelineByRawToken(rawToken) {
      const hash = sha256Hex(rawToken);
      return mem.timelines.find((t) => t.share_token_hash === hash) || null;
    },

    async revokeTimeline(scope, timelineId) {
      const t = mem.timelines.find((x) => scopeMatch(x, scope) && Number(x.id) === Number(timelineId));
      if (!t) return null;
      t.status = 'revoked';
      return t;
    },

    async createGuestLink(scope, input) {
      const { raw_token, record } = buildGuestUploadLink(input);
      const saved = {
        id: nextId(),
        workspace_id: Number(scope.workspace_id),
        project_id: Number(scope.project_id),
        ...record,
        created_by: scope.user_id ?? null,
        created_at: new Date().toISOString(),
      };
      mem.guestLinks.unshift(saved);
      return { raw_token, guest_link: saved };
    },

    async findGuestLinkByRawToken(rawToken) {
      const hash = sha256Hex(rawToken);
      return mem.guestLinks.find((g) => g.token_hash === hash) || null;
    },

    async enqueueOfflineItem(scope, input) {
      const existingHashes = new Set(
        mem.syncQueue
          .filter((i) => scopeMatch(i, scope) && i.status === 'synced' && i.content_sha256)
          .map((i) => i.content_sha256)
      );
      const item = createSyncQueueItem({ ...input, workspace_id: scope.workspace_id, project_id: scope.project_id }, existingHashes);
      const dupKey = mem.syncQueue.find((i) => scopeMatch(i, scope) && i.idempotency_key === item.idempotency_key);
      if (dupKey) return dupKey;
      const saved = {
        id: nextId(),
        workspace_id: Number(scope.workspace_id),
        project_id: Number(scope.project_id),
        user_id: scope.user_id ?? null,
        ...item,
        created_at: new Date().toISOString(),
      };
      mem.syncQueue.push(saved);
      return saved;
    },

    async listSyncQueue(scope) {
      return mem.syncQueue.filter((i) => scopeMatch(i, scope));
    },

    async processSyncBatch(scope, limit = 5) {
      const scoped = mem.syncQueue.filter((i) => scopeMatch(i, scope));
      const due = selectNextSyncBatch(scoped, { limit });
      const results = [];
      for (const item of due) {
        const photo = await this.addPhoto(scope, {
          job_id: item.job_id || 0,
          filename: item.filename,
          caption: item.metadata?.caption || item.filename,
          tags: item.metadata?.tags || [],
          lat: item.metadata?.lat ?? null,
          lng: item.metadata?.lng ?? null,
          captured_at: item.metadata?.captured_at || item.created_at,
        });
        const updated = transitionSyncItem(item, { ok: true, photo_id: photo.id });
        Object.assign(item, updated);
        results.push({ queue_id: item.id, status: item.status, photo_id: photo.id });
      }
      return results;
    },

    async listActivity(scope, { job_id = null, limit = 50 } = {}) {
      return mem.activity
        .filter((a) => scopeMatch(a, scope) && (job_id == null || Number(a.job_id) === Number(job_id)))
        .slice(0, Math.min(200, Number(limit) || 50));
    },
  };
}
