// Field photos HTTP (CompanyCam parity lane 1, 2026-10-04): docs/superpowers/specs/2026-10-04-photos-contract.md "HTTP".
//   /api/v1/field/...   signed-in session or Bearer rh_ key. Auth, key scopes, CSRF and rate limits are the app-wide
//                       hooks (src/security.js classifies every non-GET /api/v1 path as a write). The project is
//                       ?project= (or body/multipart field `project`), default the workspace's first project, exactly
//                       like the field tools over /api/v1/tools (src/api/tools.js).
//   upload              multipart, all rules in src/field/photo-ingest.js ingestUpload(): client_uuid (required),
//                       metadata fields, files `original` (allowlisted image/video types, magic bytes checked, 25 MB
//                       image / 120 MB video) and `thumb` (image/jpeg, 150 KB). Response { id, duplicate, upload_status, photo }.
//   /g /s /r/:token     public JSON for now (lane 5 replaces with pages): never an address, never a job list.
import fs from 'node:fs';
import path from 'node:path';
import multipart from '@fastify/multipart';
import { q } from '../db.js';
import { enqueue } from '../jobs.js';
import { storageDir as photoStorageDir } from '../field/photo-ingest.js';
import { consumeRateLimit } from '../security.js';
import * as photos from '../field/photos.js';
import { ingestUpload, httpError, MULTIPART_LIMITS, MAX_VIDEO } from '../field/photo-ingest.js';
import * as share from '../field/share.js';
import * as reports from '../field/photo-reports.js';
import * as detail from '../field/photos-detail.js'; // lane 4
import * as feed from '../field/photos-feed.js'; // lane 3
import * as team from '../field/team.js'; // field-permissions-enforce (photos): jobs.view reads, jobs.edit writes
import * as inbox from '../field/photo-inbox.js'; // photo-inbox (2026-10-23): folders + GPS auto-file
import { photoReportPdf } from '../field/photo-report-pdf.js';
import { photosByIds } from '../field/share-pages.js';
import * as gphotos from '../field/gphotos.js'; // photo-inbox: Google Photos Picker import
import * as automations from '../field/photo-automations.js'; // 523: Assistant Automations rules + execution log

// Every upload rule (types, magic bytes, size caps, thumb cap, storage, idempotent insert) is in src/field/photo-ingest.js,
// shared with the guest upload on share links. Re-exported here for callers that imported them from this module.
export { MAX_FILE, MAX_VIDEO, MAX_FILES, MAX_THUMB, limitFor, storageDir, SNIFF } from '../field/photo-ingest.js';
const CODES = { 400: 'bad_request', 401: 'unauthorized', 403: 'forbidden', 404: 'not_found', 409: 'conflict', 413: 'too_large', 415: 'unsupported_type', 429: 'rate_limited' };
const bad = (message) => httpError(400, message);

export default async function fieldPhotoRoutes(app) {
  // @fastify/multipart is registered ONCE at the app root (src/app.js; re-registering in this child scope throws
  // FST_ERR_DEC_ALREADY_PRESENT). The upload route below sets config.rawMultipart so the root buffering hook leaves
  // the stream alone, and ingestUpload() reads req.parts({ limits: MULTIPART_LIMITS }) with this lane's own caps.
  // Standalone use (a test app without the root registration): register it here.
  if (!app.hasRequestDecorator('isMultipart')) await app.register(multipart, { limits: MULTIPART_LIMITS });

  const send = (reply, status, message, extra = {}) => reply.code(status).send({ error: CODES[status] || 'error', message, ...extra });
  async function guard(reply, fn) {
    try { return await fn(); } catch (e) {
      if (e.crm || e.statusCode === 413) return send(reply, e.statusCode || 400, e.message, e.limit ? { limit: e.limit } : {});
      if (e.code === 'FST_REQ_FILE_TOO_LARGE' || e.code === 'FST_FILES_LIMIT' || e.code === 'FST_PARTS_LIMIT' || e.code === 'FST_FIELDS_LIMIT') return send(reply, 413, e.message, { limit: MAX_VIDEO });
      if (e.code === 'FST_INVALID_MULTIPART_CONTENT_TYPE') return send(reply, 400, 'Send multipart/form-data.');
      throw e;
    }
  }
  const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
  // Same project rule as src/api/tools.js: ?project= / body.project, else the workspace's first project.
  async function scopeOf(req, reply, fromFields = {}) {
    const ws = req.auth.workspace.id;
    const want = req.query?.project ?? body(req).project ?? fromFields.project;
    const rows = await q('SELECT id FROM projects WHERE workspace_id=? ORDER BY id', [ws]);
    let project = rows[0] || null;
    if (want != null && want !== '') project = rows.find(p => p.id === Number(want)) || null;
    if (!project) { send(reply, 404, want != null && want !== '' ? `Project ${want} is not in this workspace.` : 'Create a project first.', { error: 'unknown_project' }); return null; }
    return { workspaceId: ws, projectId: project.id, userId: req.auth.user.id };
  }
  // field-permissions-enforce (photos, 2026-10-04): the Jobs role permission each route needs, checked after the
  // project resolves (same 403 shape and message as main's document routes: team.can + team.denied). Default: GET =
  // jobs.view, writes = jobs.edit. Crew writes (upload, tag, comment) say perm 'jobs.view'; own-photo writes say
  // perm 'own' (jobs.view + created_by = me, else jobs.edit: photos.requireOwnOrEdit). `perm: null` opts out (purge).
  async function permitted(scope, reply, perm, what = 'Photos') {
    if (!perm || perm === 'own' || await team.can(scope, perm)) return true;
    send(reply, 403, team.denied(perm, what).message, { permission: perm });
    return false;
  }
  // GET/POST/PATCH/DELETE helper: resolve the scope, check the permission, run fn(scope, req), map store errors to JSON.
  const route = (method, url, fn, { perm = method === 'GET' ? 'jobs.view' : 'jobs.edit', ...opts } = {}) => app.route({ method, url, ...opts, handler: async (req, reply) => guard(reply, async () => {
    const scope = await scopeOf(req, reply);
    if (!scope) return reply;
    if (!(await permitted(scope, reply, perm, method === 'GET' ? 'Photos' : 'Changing photos'))) return reply;
    // BUG-002: an assigned-only role reaches only photos and jobs it may see (404 like a missing one).
    if (url.startsWith('/api/v1/field/photos/:id')) await team.requirePhotoAccess(scope, req.params.id);
    const a = args(req);
    for (const k of ['job_id', 'jobId']) if (a[k] != null && a[k] !== '' && a[k] !== 'none') await team.requireJobAccess(scope, a[k]);
    return fn(scope, req, reply);
  }) });
  const args = (req) => { const { project, ...rest } = { ...(req.query || {}), ...body(req) }; return rest; };

  // ---------- upload ----------
  app.post('/api/v1/field/photos/upload', { config: { rawMultipart: true } }, async (req, reply) => guard(reply, async () => {
    // repair-11 (2026-10-07): when the client names the project in the query (camera.js, photo-editor.js do), the project
    // and the jobs.view permission are checked BEFORE up to 120 MB is streamed to disk; a wrong project or a forbidden
    // role is refused with the body unread. Without ?project the checks still run after the stream, as before.
    let early = null;
    if (req.query?.project != null && String(req.query.project) !== '') {
      early = await scopeOf(req, reply, {});
      if (!early) { try { req.raw.resume(); } catch { /* closed */ } return null; }
      await team.requirePerm(early, 'jobs.view', 'Uploading photos');
      if (req.query?.job_id) await team.requireJobAccess(early, req.query.job_id);
    }
    const out = await ingestUpload(req, { resolve: async (fields) => {
      const scope = early || await scopeOf(req, reply, fields);
      if (scope) await team.requirePerm(scope, 'jobs.view', 'Uploading photos'); // field-permissions-enforce: crews upload; 403 via guard()
      if (scope && fields.job_id) await team.requireJobAccess(scope, fields.job_id); // BUG-002: assigned-only roles upload to their jobs only
      return scope;
    } });
    return out || reply; // null: scopeOf already answered (unknown project)
  }));

  // ---------- photo inbox (2026-10-23) ----------
  // Folders group how unfiled photos arrived (an upload batch, a Google Photos import). Making one is part of uploading
  // (jobs.view, like the upload itself); renaming, archiving and filing photos to jobs need jobs.edit.
  route('GET', '/api/v1/field/photo-inbox', (s, req) => inbox.inboxView(s, args(req)));
  route('GET', '/api/v1/field/photo-folders', (s) => inbox.listFolders(s).then(items => ({ items })));
  route('POST', '/api/v1/field/photo-folders', (s, req) => inbox.createFolder(s, { name: args(req).name, source: 'upload' }), { perm: 'jobs.view' });
  route('PATCH', '/api/v1/field/photo-folders/:id', async (s, req) => {
    const a = args(req);
    if (a.name !== undefined) await inbox.renameFolder(s, { id: req.params.id, name: a.name });
    if (a.archived !== undefined) await inbox.archiveFolder(s, { id: req.params.id, archived: a.archived === true || a.archived === 'true' || a.archived === '1' || a.archived === 1 });
    return inbox.readFolder(s, req.params.id);
  });
  route('POST', '/api/v1/field/photo-inbox/autofile', (s, req) => inbox.autoFile(s, { folder_id: args(req).folder_id, apply: args(req).apply }));
  // Google Photos: start a Picker session (needs_connect + connect_url when this login has not connected Google Photos),
  // poll it (the import job starts once the picking is done), disconnect. Importing onto a job checks that job's access.
  route('GET', '/api/v1/field/gphotos', (s) => gphotos.status(s));
  route('POST', '/api/v1/field/gphotos/sessions', (s, req) => gphotos.startSession(s, { job_id: args(req).job_id, next: args(req).next }), { perm: 'jobs.view' });
  route('GET', '/api/v1/field/gphotos/sessions/:id', (s, req) => gphotos.pollSession(s, { id: req.params.id }));
  route('DELETE', '/api/v1/field/gphotos/account', (s) => gphotos.disconnect(s), { perm: 'jobs.view' });

  // ---------- photos ----------
  route('GET', '/api/v1/field/photos', (s, req) => photos.listPhotos(s, args(req)));
  route('GET', '/api/v1/field/photos/:id', (s, req) => photos.readPhoto(s, req.params.id));
  // lane 4: PATCH validates annotations (array of shapes) and the annotated JPEG (base64 in JSON, ≤ 150 KB) first.
  route('PATCH', '/api/v1/field/photos/:id', async (s, req) => { await photos.requireOwnOrEdit(s, req.params.id, 'Editing a photo'); return detail.savePhoto(s, { ...args(req), id: req.params.id }); }, { perm: 'own' });
  route('DELETE', '/api/v1/field/photos/:id', async (s, req) => { await photos.requireOwnOrEdit(s, req.params.id, 'Trashing a photo'); return photos.trashPhoto(s, { id: req.params.id }); }, { perm: 'own' });
  route('POST', '/api/v1/field/photos/:id/restore', async (s, req) => { await photos.requireOwnOrEdit(s, req.params.id, 'Restoring a photo'); return photos.restorePhoto(s, { id: req.params.id }); }, { perm: 'own' });
  route('GET', '/api/v1/field/photos/:id/thumb', async (s, req, reply) => {
    const t = await photos.readThumb(s, req.params.id, { annotated: ['1', 'true'].includes(String(req.query.annotated)) });
    return reply.type(t.mime).header('Cache-Control', 'private, max-age=300').send(t.buffer);
  });
  route('GET', '/api/v1/field/photos/:id/comments', (s, req) => photos.listComments(s, req.params.id).then(items => ({ items })));
  // lane 4: a comment's @mentions each add a notification (customer_actions row); only the author (or an owner/admin) deletes.
  route('POST', '/api/v1/field/photos/:id/comments', (s, req) => detail.addCommentWithMentions(s, { ...args(req), photo_id: req.params.id }), { perm: 'jobs.view' });
  route('DELETE', '/api/v1/field/photos/:id/comments/:commentId', (s, req) => detail.removeOwnComment(s, { id: req.params.commentId, role: req.auth.user.role }), { perm: 'jobs.view' }); // own only (removeOwnComment)
  // Download the original: ONE route (lanes 3 and 4 both added it; integration keeps the stricter union).
  // Local file only when it resolves inside the photo storage dir; inline only for the image/video allowlist (and not
  // ?download=1), otherwise attachment + application/octet-stream; always CSP sandbox + nosniff. Once mirrored, a
  // redirect only to an https Drive URL; anything else is a 404.
  const ORIGINAL_INLINE = /^(image\/(jpeg|png|webp|gif|heic|heif)|video\/(mp4|quicktime|webm|3gpp))$/i;
  route('GET', '/api/v1/field/photos/:id/original', async (s, req, reply) => {
    const o = await feed.originalOf(s, req.params.id); // 404 for another workspace/project
    if (o.storage_path) {
      const root = path.resolve(photoStorageDir());
      const abs = path.resolve(o.storage_path);
      if ((abs === root || abs.startsWith(root + path.sep)) && fs.existsSync(abs)) {
        const base = String(o.name || '').replace(/[^\w.\- ]+/g, '_') || `photo-${req.params.id}`;
        const name = path.extname(base) ? base : base + path.extname(abs);
        const mime = String(o.mime || '').toLowerCase();
        const inline = ORIGINAL_INLINE.test(mime) && !req.query.download;
        return reply.type(ORIGINAL_INLINE.test(mime) ? mime : 'application/octet-stream')
          .header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${name}"`)
          .header('X-Content-Type-Options', 'nosniff').header('Content-Security-Policy', "sandbox; default-src 'none'")
          .header('Cache-Control', 'private, max-age=300').send(fs.createReadStream(abs));
      }
    }
    if (o.drive_url && /^https:\/\//i.test(String(o.drive_url))) return reply.redirect(o.drive_url);
    return send(reply, 404, 'The original is not available yet.');
  });
  // lane 4: duplicate as a new photo.
  route('POST', '/api/v1/field/photos/:id/duplicate', async (s, req) => {
    await photos.requireOwnOrEdit(s, req.params.id, 'Duplicating a photo');
    const row = await detail.duplicatePhoto(s, { id: req.params.id, caption: args(req).caption });
    if (row.job_id && await photos.storagePathOf(s, row.id)) await enqueue('field/photo-mirror', { photo_id: row.id, workspaceId: s.workspaceId, projectId: s.projectId }, { workspaceId: s.workspaceId });
    return row;
  }, { perm: 'own' });
  route('POST', '/api/v1/field/photos/tag', (s, req) => photos.tagPhotos(s, args(req)), { perm: 'jobs.view' }); // crews tag
  route('POST', '/api/v1/field/photos/move', (s, req) => photos.movePhotos(s, args(req)));
  // Hard delete: admins only, and never anything trashed less than 30 days ago.
  route('POST', '/api/v1/field/photos/purge', (s, req) => {
    const days = Number(args(req).olderThanDays ?? args(req).older_than_days ?? 30);
    if (!Number.isInteger(days) || days < 30) throw bad('olderThanDays must be a whole number, 30 or more.');
    return photos.purgeTrash(s, { olderThanDays: days });
  }, { config: { permission: 'admin' }, perm: null }); // admin-only route permission (unchanged); no extra field gate
  route('GET', '/api/v1/field/photos/counts', (s, req) => photos.photoCounts(s, args(req)).then(items => ({ items })));

  // lane 3: recap opt-in, pair by selection, original download. The Feed / Photos pages call these.
  route('POST', '/api/v1/field/recap', async (s, req) => {
    const on = ['1', 'true', 'on', 'yes'].includes(String(args(req).on).toLowerCase()) || args(req).on === true;
    const emails = await feed.setRecap(s, req.auth.user.email, on);
    return { on, emails };
  });
  // r11 photos (BUG-022): a crew makes a before/after pair: the photos permission (jobs.view, like tagging) plus access
  // to both photos and the job (createPair / requirePhotoAccess; an assigned-only crew gets 404 for other jobs).
  route('POST', '/api/v1/field/photos/pair', (s, req) => feed.pairSelected(s, args(req)), { perm: 'jobs.view' });
  // (lane 3's GET /api/v1/field/photos/:id/original is merged into the single route above.)

  // r11 photos (BQ-13): a job's Camera auto-filing radius. Read = jobs.view; change = jobs.edit; job access as usual.
  route('GET', '/api/v1/field/photos/geofence', (s, req) => photos.readGeofence(s, args(req).job_id));
  route('POST', '/api/v1/field/photos/geofence', (s, req) => photos.setGeofence(s, { job_id: args(req).job_id, radius_m: args(req).radius_m }));

  // ---------- Assistant Automations (523) ----------
  // Per-workspace photo-event rules: WHEN photo_uploaded/photo_tagged IF conditions THEN one internal
  // action (tag / stage / job task / job note). Reads = jobs.view, writes = jobs.edit (route defaults).
  route('GET', '/api/v1/field/photo-automations', (s) => automations.listRules(s).then(items => ({ items })));
  route('POST', '/api/v1/field/photo-automations', (s, req) => automations.createRule(s, args(req)));
  route('PATCH', '/api/v1/field/photo-automations/:id', (s, req) => automations.updateRule(s, { ...args(req), id: req.params.id }));
  route('DELETE', '/api/v1/field/photo-automations/:id', (s, req) => automations.deleteRule(s, { id: req.params.id }));
  route('GET', '/api/v1/field/photo-automations/executions', (s, req) => automations.listExecutions(s, args(req)).then(items => ({ items })));

  // ---------- tags ----------
  route('GET', '/api/v1/field/tags', (s) => photos.listTags(s).then(items => ({ items })));
  route('POST', '/api/v1/field/tags', (s, req) => photos.upsertTag(s, args(req)), { perm: 'jobs.view' }); // a crew's "new tag"

  // ---------- pairs ----------
  route('GET', '/api/v1/field/pairs', (s, req) => photos.listPairs(s, req.query.job_id).then(items => ({ items })));
  route('POST', '/api/v1/field/pairs', (s, req) => photos.createPair(s, args(req)), { perm: 'jobs.view' }); // r11 BUG-022
  route('DELETE', '/api/v1/field/pairs', (s, req) => photos.removePair(s, { id: args(req).id }));
  route('DELETE', '/api/v1/field/pairs/:id', (s, req) => photos.removePair(s, { id: req.params.id }));

  // ---------- share links ----------
  route('GET', '/api/v1/field/share-links', (s, req) => share.listShareLinks(s, args(req)).then(items => ({ items })));
  route('POST', '/api/v1/field/share-links', (s, req) => share.createShareLink(s, args(req)));
  route('DELETE', '/api/v1/field/share-links', (s, req) => share.revokeShareLink(s, { id: args(req).id }));
  route('DELETE', '/api/v1/field/share-links/:id', (s, req) => share.revokeShareLink(s, { id: req.params.id }));

  // ---------- photo reports ----------
  route('GET', '/api/v1/field/photo-reports', (s, req) => reports.listReports(s, args(req)).then(items => ({ items })));
  route('GET', '/api/v1/field/photo-reports/:id', (s, req) => reports.readReport(s, req.params.id));
  route('POST', '/api/v1/field/photo-reports', (s, req) => reports.createReport(s, args(req)));
  route('PATCH', '/api/v1/field/photo-reports', (s, req) => reports.updateReport(s, args(req)));
  route('PATCH', '/api/v1/field/photo-reports/:id', (s, req) => reports.updateReport(s, { ...args(req), id: req.params.id }));
  // Staff can download visible report photos before and after finalization.
  route('GET', '/api/v1/field/photo-reports/:id/pdf', async (scope, req, reply) => {
    const report = await reports.readReport(scope, req.params.id);
    const visible = new Set((await photosByIds(scope, report.photo_ids)).map(p => Number(p.id)));
    const pdf = await photoReportPdf({ ...report, photo_ids: report.photo_ids.filter(id => visible.has(Number(id))) });
    return reply.type('application/pdf').header('Cache-Control', 'private, no-store')
      .header('Content-Disposition', 'attachment; filename="photo-report-' + report.id + '.pdf"').send(pdf);
  });
  route('POST', '/api/v1/field/photo-reports/:id/render', async (scope, req) => {
    const report = await reports.finalizeReport(scope, { id: req.params.id, pdf_drive_id: args(req).pdf_drive_id });
    const page = report.public_token ? '/r/' + report.public_token : null;
    return { report, pdf: '/api/v1/field/photo-reports/' + report.id + '/pdf?project=' + scope.projectId,
      page_url: page, print_url: page ? page + '?print=1' : null };
  });

  // ---------- snippets ----------
  route('GET', '/api/v1/field/snippets', (s) => reports.listSnippets(s).then(items => ({ items })));
  route('POST', '/api/v1/field/snippets', (s, req) => reports.upsertSnippet(s, args(req)));
  route('DELETE', '/api/v1/field/snippets', (s, req) => reports.removeSnippet(s, { id: args(req).id }));
  route('DELETE', '/api/v1/field/snippets/:id', (s, req) => reports.removeSnippet(s, { id: req.params.id }));

  // Public share/report pages, thumbs, guest routes, showcase and widgets: src/routes/field-share.js (lane 5).

  // ---- r13-photos ----
  // Bulk ZIP download (CC #45/#46): GET /api/v1/field/photos.zip?project=&ids=1,2,3 | &job_id=&stage=&tag=. jobs.view;
  // an assigned-only role gets 404 for a job or photo it may not see (job_id via the route helper, ids via zipPlan).
  // Store-only ZIP streamed photo by photo (src/field/zip.js): at most 500 photos / 1 GB, every file a metadata-stripped
  // copy (no EXIF/GPS), names <job id>_<tags>_<date>_<photo id>.<ext>. A GET that reads only; nothing is paid for.
  route('GET', '/api/v1/field/job-files.zip', async (s, req, reply) => {
    const files = await import('../field/job-files.js');
    const a = args(req);
    const plan = await files.planJobZip({ ...s, role: req.auth?.user?.role }, { job_id: a.job_id || a.job, all: a.all, pick: a.pick, group: a.group });
    const stream = files.streamJobZip(plan);
    stream.on('error', (e) => req.log?.warn?.({ err: e }, 'job file zip stopped'));
    req.raw.on('close', () => { if (!reply.raw.writableFinished && !stream.destroyed) stream.destroy(); });
    return reply.type('application/zip').header('Content-Disposition', `attachment; filename="${plan.filename}"`)
      .header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').send(stream);
  });
    route('GET', '/api/v1/field/photos.zip', async (s, req, reply) => {
    const zipLib = await import('../field/zip.js');
    const a = args(req);
    const plan = await zipLib.zipPlan(s, { ids: a.ids ?? a.photo_ids, job_id: a.job_id, stage: a.stage, tag: a.tag });
    const stream = zipLib.zipStoreStream(zipLib.photoEntries(s, plan.items));
    stream.on('error', (e) => req.log?.warn?.({ err: e }, 'photo zip stopped'));
    return reply.type('application/zip').header('Content-Disposition', `attachment; filename="${zipLib.zipFileName(plan.items)}"`)
      .header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').header('X-Photo-Count', String(plan.items.length)).send(stream);
  });
  // Document scan (JN #44): POST /api/v1/field/scans (JSON: job_id, title, pages[] = flattened JPEG/PNG pages as base64
  // or data URLs; multipart file uploads are accepted only on /field routes, so the Camera itself posts to /field/camera
  // action=scan-pdf). Every page's header is checked against the pixel cap before decoding. One PDF (@cantoo/pdf-lib),
  // filed on the job's Documents tab.
  // documents.edit (same as uploading a document). ?format=pdf answers the PDF itself instead (jobs.view, nothing filed).
  route('POST', '/api/v1/field/scans', async (s, req, reply) => {
    const a = args(req);
    const pages = [].concat(a.pages ?? a['pages[]'] ?? a.page ?? []);
    if (a.job_id && a.job_id !== 'none') await team.requireJobAccess(s, a.job_id);
    if (String(req.query?.format || a.format || '') === 'pdf') {
      const pdf = await detail.scanToPdf(pages, { title: a.title || 'Scan', at: new Date() });
      return reply.type('application/pdf').header('Content-Disposition', 'attachment; filename="scan.pdf"').header('X-Content-Type-Options', 'nosniff').send(pdf);
    }
    await team.requirePerm(s, 'documents.edit', 'Saving a scan to the job');
    return detail.fileScan({ ...s, role: req.auth.user.role }, { job_id: a.job_id && a.job_id !== 'none' ? a.job_id : null, pages, title: a.title });
  }, { perm: 'jobs.view' });
  // ---- end r13-photos ----
}
