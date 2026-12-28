// Public share pages (CompanyCat-parity lane 5, 2026-10-04): docs/superpowers/specs/2026-10-04-photos-contract.md "HTTP".
//   /g/<token>   gallery | timeline | guest   /s/<token> showcase   /showcase index   /r/<token> report (?print=1 = print-ready)
//   each also answers JSON on ?format=json or Accept: application/json (the timeline refreshes from it).
//   /g/<token>/thumb/<id>  /g/<token>/download/<id>  only photos the link shows; never the authenticated thumb route.
//   POST /g/<token>/upload and /g/<token>/comments: guest access, only when the link allows it.
//   /widgets/gallery.js?token=  /widgets/map.js?token=   self-contained scripts for a customer's own website.
// Public pages never carry a street address, a customer name or money; a job is only reachable through a live link.
import multipart from '@fastify/multipart';
import { consumeRateLimit, wantsJson } from '../security.js';
import { config } from '../config.js';
import { readShareLink, bumpViews } from '../field/share.js';
import { photoReportPdf } from '../field/photo-report-pdf.js';
import { zipStoreStream } from '../field/zip.js';
import { readReportPublic } from '../field/photo-reports.js';
import { publicListing } from '../crm/rentals.js';
import { rentalPage } from './rentals.js';
import * as pages from '../field/share-pages.js';
import { one } from '../db.js';
import { submitQuoteChangeRequest } from '../field/portal-client-hub.js';
import { ingestUpload, httpError, MAX_VIDEO } from '../field/photo-ingest.js';
import { branding as workspaceBranding, logoOf } from '../field/settings.js'; // r11 photos (BUG-026): logo + colour on /r

// The workspace's saved branding for a public report page: the logo (re-checked with logoOf: a data URL image or an
// https link, never SVG) and the brand colour as token overrides (layout-public.ejs prints branding.css). Never throws.
async function reportBranding(workspaceId) {
  try {
    const b = await workspaceBranding(workspaceId);
    let logo = '';
    try { logo = logoOf(b.logo); } catch { logo = ''; }
    return { logo, color: b.color || '', css: b.css || '' };
  } catch { return { logo: '', color: '', css: '' }; }
}

const GUEST_DAY_FILES = 50;
const GUEST_DAY_BYTES = 500 * 1024 * 1024;
const GUEST_LIMITS = { fileSize: MAX_VIDEO, files: 4, fields: 30, fieldSize: 64 * 1024, parts: 40 }; // per call (guest upload)

const view = (reply, name, vm) => reply.view(`public/${name}.ejs`, { title: vm.title || '', ...vm }, { layout: 'layout-public.ejs' });
const DL_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/gif', 'video/mp4', 'video/quicktime', 'video/webm']);
const origin = () => String(config.appUrl || '').replace(/\/+$/, '');

export default async function fieldSharePages(app) {
  // @fastify/multipart is registered ONCE at the app root (src/app.js); a second registration here would throw
  // FST_ERR_DEC_ALREADY_PRESENT. The guest upload sets config.rawMultipart (the root buffering hook skips it) and
  // streams with its own per-call limits (GUEST_LIMITS through ingestUpload). Standalone test apps: register it here.
  if (!app.hasRequestDecorator('isMultipart')) await app.register(multipart, { limits: GUEST_LIMITS });

  const limited = async (req, reply, key = 'field-public', limit = 300) => {
    if (await consumeRateLimit(`${key}:${req.ip}`, { limit, seconds: 900 })) return false;
    reply.code(429).send({ error: 'rate_limited', message: 'Too many requests. Try again in a few minutes.' });
    return true;
  };
  const gone = (req, reply, what = 'link') => {
    reply.code(404);
    if (wantsJson(req)) return { error: 'not_found', message: `This ${what} is not available.` };
    return view(reply, 'share-missing', { title: 'Not available', what });
  };
  // g = gallery | timeline | guest, s = showcase. A token of the wrong family is simply not found.
  async function linkFor(prefix, token) {
    const link = await readShareLink(token);
    if (!link) return null;
    return pages.prefixOf(link.kind) === prefix ? link : null;
  }
  const crmErr = (reply, e) => { if (e.crm) return reply.code(e.statusCode).send({ error: e.statusCode === 403 ? 'forbidden' : e.statusCode === 404 ? 'not_found' : 'bad_request', message: e.message }); throw e; };

  for (const prefix of ['g', 's']) {
    app.get(`/${prefix}/:token`, async (req, reply) => {
      if (await limited(req, reply)) return reply;
      const link = await linkFor(prefix, req.params.token);
      if (!link) return gone(req, reply);
      const vm = await pages.viewOfLink(link);
      const json = wantsJson(req);
      if (!json) await bumpViews(link.token);
      if (prefix === 'g') reply.header('X-Robots-Tag', 'noindex');
      if (json) { reply.header('Access-Control-Allow-Origin', '*'); return vm; }
      return view(reply, prefix === 's' ? 'showcase' : 'gallery', { ...vm, canonical: prefix === 's' ? `${origin()}/s/${link.token}` : null, showcaseHref: prefix === 's' ? `/showcase/${link.workspace_id}` : null });
    });
    const thumb = async (req, reply) => {
      if (await limited(req, reply, 'field-public-thumb', 3000)) return reply;
      const link = await linkFor(prefix, req.params.token);
      const t = await pages.thumbForLink(link, req.params.id);
      if (!t) return reply.code(404).send({ error: 'not_found' });
      if (prefix === 'g') reply.header('X-Robots-Tag', 'noindex');
      return reply.type(t.mime).header('Cache-Control', 'private, max-age=60').header('X-Content-Type-Options', 'nosniff').send(t.buffer);
    };
    app.get(`/${prefix}/:token/thumb/:id`, thumb);
    app.get(`/${prefix}/:token/photos/:id/thumb`, thumb);
  }
  // Originals carry phone EXIF GPS (a street address): downloads exist on /g only, never on showcases, and go out with the
  // metadata stripped (src/field/exif-strip.js; HEIC and video fall back to the preview).
  {
    const prefix = 'g';
    app.get(`/${prefix}/:token/download/:id`, async (req, reply) => {
      if (await limited(req, reply)) return reply;
      const link = await linkFor(prefix, req.params.token);
      const d = await pages.downloadForLink(link, req.params.id);
      if (!d) return reply.code(404).send({ error: 'not_found' });
      const mime = DL_MIME.has(String(d.mime).toLowerCase()) ? d.mime : 'application/octet-stream';
      reply.header('Content-Disposition', `attachment; filename="${d.name}"`).header('Cache-Control', 'private, max-age=60').header('Content-Security-Policy', "sandbox; default-src 'none'").header('X-Content-Type-Options', 'nosniff').type(mime);
      if (prefix === 'g') reply.header('X-Robots-Tag', 'noindex');
      return reply.send(d.stream || d.buffer);
    });
  }

  app.get('/g/:token/photos.zip', async (req, reply) => {
    if (await limited(req, reply, 'field-public-zip', 25)) return reply;
    const link = await linkFor('g', req.params.token);
    if (!link) return gone(req, reply);
    const parts = pages.galleryParts(await pages.linkPhotos(link));
    if (!parts.length) return reply.code(404).send({ error: 'no_photos' });
    if (parts.length > 1 && !req.query.part) return reply.redirect('/g/' + link.token + '#gallery-downloads');
    const part = Number(req.query.part ?? 1);
    if (!Number.isInteger(part) || part < 1 || part > parts.length) return reply.code(404).send({ error: 'unknown_part' });
    const filename = parts.length === 1 ? 'job-photos.zip' : 'job-photos-' + part + '-of-' + parts.length + '.zip';
    return reply.type('application/zip').header('Cache-Control', 'private, no-store').header('X-Robots-Tag', 'noindex')
      .header('Content-Disposition', 'attachment; filename="' + filename + '"')
      .send(zipStoreStream(pages.galleryEntries(link, parts[part - 1])));
  });

  // ---------- guest access ----------
  app.post('/g/:token/comments', async (req, reply) => {
    if (await limited(req, reply, 'field-guest-comment', 40)) return reply;
    const link = await linkFor('g', req.params.token);
    if (!link) return reply.code(404).send({ error: 'not_found' });
    try { return await pages.guestComment(link, { photo_id: req.body?.photo_id, author: req.body?.author, body: req.body?.body }); } catch (e) { return crmErr(reply, e); }
  });
  app.post('/g/:token/upload', { config: { rawMultipart: true } }, async (req, reply) => {
    if (await limited(req, reply, 'field-guest-upload', 30)) return reply;
    const link = await linkFor('g', req.params.token);
    if (!link) return reply.code(404).send({ error: 'not_found' });
    if (link.kind !== 'guest' || !link.allow_upload || !link.job_id) return reply.code(403).send({ error: 'forbidden', message: 'Uploads are turned off on this link.' });
    try {
      const extra = { job_id: link.job_id, stage: 'other' };
      const out = await ingestUpload(req, {
        guest: true, extra, limits: GUEST_LIMITS,
        resolve: async (fields) => {
          const name = String(fields.guest_name ?? '').trim().slice(0, 120);
          if (!name || /^\d+$/.test(name)) throw httpError(400, 'Your name is required');
          // Per-link daily quota (rolling 24 h): 50 files / 500 MB from guests on this job.
          const used = await one("SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS b FROM field_photos WHERE workspace_id=? AND project_id=? AND job_id=? AND created_by IS NULL AND device LIKE 'guest: %' AND created_at > NOW() - INTERVAL 1 DAY", [link.workspace_id, link.project_id, link.job_id]);
          if (Number(used.n) >= GUEST_DAY_FILES || Number(used.b) >= GUEST_DAY_BYTES) throw httpError(429, 'The upload limit for this link has been reached for today. Try again tomorrow.', { quota: true });
          extra.device = `guest: ${name}`;
          return { workspaceId: link.workspace_id, projectId: link.project_id, userId: null };
        },
      });
      if (!out) return reply;
      if (!out.duplicate) {
        const name = String(out.photo.device || '').replace(/^guest: /, '');
        await pages.guestComment({ ...link, allow_comment: true }, { photo_id: out.id, author: name, body: 'Uploaded this photo.' }).catch(() => null);
      }
      return { id: out.id, duplicate: out.duplicate, upload_status: out.upload_status };
    } catch (e) {
      if (e.crm || e.statusCode === 413) return reply.code(e.statusCode || 400).send({ error: e.quota ? 'quota' : e.statusCode === 413 ? 'too_large' : e.statusCode === 415 ? 'unsupported_type' : 'bad_request', message: e.message, ...(e.limit ? { limit: e.limit } : {}) });
      if (String(e.code || '').startsWith('FST_')) return reply.code(e.statusCode || 400).send({ error: 'bad_request', message: e.message });
      throw e;
    }
  });

  // ---------- showcase index ----------
  // Per workspace: /showcase/<workspace id> (or /showcase?w=<id>). A bare /showcase would mix every customer's work: 404.
  const showcaseIndex = async (req, reply) => {
    if (await limited(req, reply)) return reply;
    const w = Number(req.params.workspaceId ?? req.query.w);
    if (!Number.isInteger(w) || w <= 0) return gone(req, reply, 'page');
    const cards = await pages.listPublishedShowcases(w);
    if (wantsJson(req)) { reply.header('Access-Control-Allow-Origin', '*'); return { items: cards.map(c => ({ title: c.title, city: c.city, photos: c.count, url: `/s/${c.token}`, cover: c.cover })) }; }
    return view(reply, 'showcase-index', { title: 'Project showcase', cards, canonical: `${origin()}/showcase/${w}` });
  };
  app.get('/showcase', showcaseIndex);
  app.get('/showcase/:workspaceId', showcaseIndex);

  // ---------- reports ----------
  async function reportFor(token) { return readReportPublic(token); }
  app.get('/r/:token', async (req, reply) => {
    if (await limited(req, reply)) return reply;
    const report = await reportFor(req.params.token);
    if (!report) {
      if (await publicListing(req.params.token)) return rentalPage(req, reply); // wave 2 lane 18: a rental listing token shares this path (src/routes/rentals.js)
      return gone(req, reply, 'report');
    }
    reply.header('X-Robots-Tag', 'noindex');
    const vm = await pages.reportView(report);
    if (wantsJson(req)) return { kind: vm.kind, title: vm.title, for_date: vm.for_date, body_md: vm.body_md, job: vm.job, photos: vm.photos.map(p => ({ id: p.id, caption: p.caption, stage: p.stage, taken_at: p.taken_at, thumb_url: p.thumb_url })) };
    return view(reply, 'photo-report', { ...vm, print: req.query.print === '1', branding: await reportBranding(report.workspace_id) });
  });
  app.get('/r/:token/report.pdf', async (req, reply) => {
    if (await limited(req, reply, 'field-public-pdf', 40)) return reply;
    const report = await reportFor(req.params.token);
    if (!report) return gone(req, reply, 'report');
    return reply.type('application/pdf').header('X-Robots-Tag', 'noindex')
      .header('Cache-Control', 'private, no-store').header('Content-Disposition', 'attachment; filename="photo-report.pdf"')
      .send(await photoReportPdf(report));
  });
  const reportThumb = async (req, reply) => {
    if (await limited(req, reply)) return reply;
    const report = await reportFor(req.params.token);
    const t = report ? await pages.thumbForReport(report, req.params.id) : null;
    if (!t) return reply.code(404).send({ error: 'not_found' });
    reply.header('X-Robots-Tag', 'noindex');
    return reply.type(t.mime).header('Cache-Control', 'public, max-age=300').send(t.buffer);
  };
  app.get('/r/:token/thumb/:id', reportThumb);
  app.get('/r/:token/photos/:id/thumb', reportThumb);

  // ---------- widgets ----------
  const js = (reply, code) => reply.type('application/javascript; charset=utf-8').header('Cache-Control', 'public, max-age=300').header('Access-Control-Allow-Origin', '*').header('X-Content-Type-Options', 'nosniff').send(code);
  app.get('/widgets/gallery.js', async (req, reply) => {
    if (await limited(req, reply)) return reply;
    const token = String(req.query.token || '');
    if (!token) return js(reply, pages.loaderJs(origin(), 'gallery.js'));
    const link = await readShareLink(token);
    if (!link || !['gallery', 'showcase'].includes(link.kind)) return reply.code(404).type('application/javascript; charset=utf-8').send('/* RankHub gallery: link not available */');
    return js(reply, pages.galleryWidgetJs(origin(), await pages.viewOfLink(link)));
  });
  app.get('/widgets/map.js', async (req, reply) => {
    if (await limited(req, reply)) return reply;
    const token = String(req.query.token || '');
    if (!token) return js(reply, pages.loaderJs(origin(), 'map.js'));
    const link = await readShareLink(token);
    if (!link || link.kind !== 'showcase') return reply.code(404).type('application/javascript; charset=utf-8').send('/* RankHub map: link not available */');
    return js(reply, pages.mapWidgetJs(origin(), await pages.cityPins(link), link.title));
  });
  // ---- r12-jobs (round 12, track 2): the checklist PDF and the customer portal (below) ----
  await r12JobsRoutes(app);
  // ---- end r12-jobs ----
}

// ---- r12-jobs (round 12, track 2, migration 129) ----
// BQ-25  GET /field/checklist/:id.pdf   signed-in only: one checklist of a job as a PDF (jobs.view; an assigned-only
//        login gets a 404 for a job it is not on, like a missing checklist). Photo items carry their filed thumbnails.
async function r12JobsRoutes(app) {
  const { one: dbOne, q: dbQ } = await import('../db.js');
  const { ownedProject } = await import('../connections.js');
  const team = await import('../field/team.js');
  const store = await import('../field/store.js');
  const extras = await import('../field/checklists-extra.js');
  const photos = await import('../field/photos.js');
  const scopeOfReq = async (req) => {
    const project = await ownedProject(req.auth.workspace.id, Number(req.query.project || req.cookies?.rh_project) || null).catch(() => null);
    return project ? { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id } : null;
  };
  app.get('/field/checklist/:id.pdf', async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const s = await scopeOfReq(req);
    const id = Number(req.params.id);
    if (!s || !Number.isInteger(id) || id <= 0) return reply.code(404).send({ error: 'not_found' });
    if (!(await team.can(s, 'jobs.view'))) return reply.code(403).send(team.denied('jobs.view', 'Checklists'));
    const row = await dbOne('SELECT c.id, c.job_id, j.job_code, j.status FROM field_checklists c JOIN field_jobs j ON j.id=c.job_id WHERE c.id=? AND c.workspace_id=? AND c.project_id=?', [id, s.workspaceId, s.projectId]);
    if (!row || !(await team.canSeeJob(s, row.job_id))) return reply.code(404).send({ error: 'not_found' });
    const list = (await store.checklistsForJob(s, row.job_id)).find(l => Number(l.id) === id);
    if (!list) return reply.code(404).send({ error: 'not_found' });
    const thumbs = {};
    const photoItems = (list.items || []).filter(i => i.kind === 'photo' && i.visible !== false).map(i => Number(i.id));
    if (photoItems.length) {
      const rows = await dbQ(`SELECT id, checklist_item_id FROM field_photos WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND checklist_item_id IN (${photoItems.map(() => '?').join(',')}) ORDER BY taken_at, id`, [s.workspaceId, s.projectId, ...photoItems]);
      for (const p of rows) {
        const k = Number(p.checklist_item_id);
        if ((thumbs[k] || []).length >= 3) continue;
        try { (thumbs[k] = thumbs[k] || []).push((await photos.readThumb(s, p.id)).buffer); } catch { /* no thumb yet */ }
      }
    }
    const pdf = await extras.checklistPdf({ list, job: { job_code: row.job_code, status: row.status }, thumbs });
    const name = `Checklist-${String(row.job_code).replace(/[^A-Za-z0-9_-]+/g, '-')}-${id}.pdf`;
    return reply.header('Content-Type', 'application/pdf').header('Content-Disposition', `inline; filename="${name}"`).header('Cache-Control', 'private, no-store').send(pdf);
  });

  // BQ-22  /share/portal/<32 hex>   the customer portal of one job (public; src/field/portal.js says what it shows).
  //        /share/portal/<token>/thumb/<id>   a shared photo's thumb (metadata stripped)
  //        /share/portal/<token>/doc/<id>     a document with customer access, as a download
  const portal = await import('../field/portal.js');
  const { consumeRateLimit: rate, wantsJson: json } = await import('../security.js');
  const slow = async (req, reply, key, limit) => {
    if (await rate(`${key}:${req.ip}`, { limit, seconds: 900 })) return false;
    reply.code(429).send({ error: 'rate_limited', message: 'Too many requests. Try again in a few minutes.' });
    return true;
  };
  const portalGone = (req, reply) => {
    reply.code(404);
    if (json(req)) return { error: 'not_found', message: 'This portal is not available.' };
    return reply.view('public/share-missing.ejs', { title: 'Not available', what: 'portal' }, { layout: 'layout-public.ejs' });
  };
  // BQ-21  POST /field/offline/replay   one write queued offline by public/offline-queue.js, sent with its idempotency
  //        key. The key is claimed in field_idempotency (migration 122) first: a key already used answers
  //        { replayed: true } and writes nothing. The write itself runs through the same tool handler as the page form
  //        (src/api/tools.js runTool: permission gates, assigned-only job gate, locked weeks, required photos), so a
  //        refusal is the page's own message; the claim is released on a refusal so nothing is half-done.
  const { runTool } = await import('../api/tools.js');
  const OFFLINE = { job: ['add-note', 'toggle-item', 'set-value', 'note-item', 'add-task', 'complete-task', 'start-timer', 'stop-timer'], board: ['move'] };
  // G-18 (flag OFFLINE_FIELD): the extended action map + named conflict rules + the sync ledger.
  // Loaded always (pure helpers), used only when config.field.offlineField is on; flag off keeps
  // the exact legacy behaviour above the gate.
  const offlineField = await import('../field/offline-field.js');
  const runOfflineWrite = async (req, tool, fields, project, action) => {
    const out = await runTool({ auth: req.auth, toolkit: 'field', slug: tool, args: { ...fields, project, action, run: true }, log: req.log });
    const body = out.body || {};
    const code = Number(body.statusCode || 0) >= 400 ? Number(body.statusCode) : out.status >= 400 ? out.status : body.state === 'error' ? 400 : body.state === 'denied' ? 403 : 0;
    return { code, body, rid: Number(body.result?.id || 0) || null };
  };
  app.post('/field/offline/replay', async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const b = req.body || {};
    const tool = String(b.tool || ''); const action = String(b.action || '');
    const key = String(b.idem_key || '');
    const g18 = !!config.field?.offlineField;
    const syncClass = g18 ? offlineField.classifyOfflineAction(tool, action) : null;
    if (g18 ? !syncClass : (!OFFLINE[tool] || !OFFLINE[tool].includes(action))) return reply.code(400).send({ error: 'bad_request', message: 'This change cannot be sent from the offline queue.' });
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(key)) return reply.code(400).send({ error: 'bad_request', message: 'This change is missing its one-time key.' });
    const fields = {};
    for (const [k, v] of Object.entries(b.fields && typeof b.fields === 'object' ? b.fields : {})) if (!['action', '_csrf', 'run', 'confirm', 'format'].includes(k) && (typeof v === 'string' || typeof v === 'number')) fields[k] = String(v);
    const project = String(b.project || fields.project || req.query?.project || '');
    const jobId = Number(fields.job_id || fields.job || 0) || null;
    const wid = req.auth.workspace.id;
    const projectId = Number(project) || 0;
    const baseRevision = b.base_revision != null && b.base_revision !== '' ? Number(b.base_revision) : (fields.base_revision != null && fields.base_revision !== '' ? Number(fields.base_revision) : null);
    delete fields.base_revision;
    // G-18 conflict gate (money/state classes only; notes append-merge): decided BEFORE the
    // idempotency claim, so a conflicted write claims nothing and can be re-run by a resolve.
    let decision = null;
    if (g18 && syncClass !== 'note') {
      const serverRevision = await offlineField.jobRevision(wid, projectId, jobId);
      decision = offlineField.decideOfflineSync({ syncClass, baseRevision, serverRevision });
      if (!decision.apply) {
        await offlineField.recordSyncEvent({ workspaceId: wid, projectId, jobId, userId: req.auth.user?.id, idemKey: key, tool, action, syncClass, rule: decision.rule, outcome: 'conflict', baseRevision, serverRevision, fields, message: decision.message });
        return reply.code(409).send({ error: 'offline_conflict', rule: decision.rule, message: decision.message });
      }
    }
    const claimAs = `offline:${tool}:${action}`.slice(0, 40);
    const claimed = await dbQ('INSERT IGNORE INTO field_idempotency (workspace_id, idem_key, action, job_id) VALUES (?,?,?,?)', [wid, key, claimAs, jobId]);
    if (!claimed.affectedRows) {
      const prior = await dbOne('SELECT action, job_id, result_id FROM field_idempotency WHERE workspace_id=? AND idem_key=?', [wid, key]);
      if (prior && (prior.action !== claimAs || Number(prior.job_id || 0) !== Number(jobId || 0))) return reply.code(409).send({ error: 'conflict', message: 'This one-time key was already used for something else.' });
      if (g18) await offlineField.recordSyncEvent({ workspaceId: wid, projectId, jobId, userId: req.auth.user?.id, idemKey: key, tool, action, syncClass, rule: 'replayed', outcome: 'replayed' });
      return { ok: true, replayed: true, idem_key: key, result_id: prior?.result_id == null ? null : Number(prior.result_id) };
    }
    let out;
    try { out = await runOfflineWrite(req, tool, fields, project, action); }
    catch (e) { await dbQ('DELETE FROM field_idempotency WHERE workspace_id=? AND idem_key=?', [wid, key]); throw e; }
    const { code, body, rid } = out;
    if (code) {
      await dbQ('DELETE FROM field_idempotency WHERE workspace_id=? AND idem_key=?', [wid, key]);
      if (g18) await offlineField.recordSyncEvent({ workspaceId: wid, projectId, jobId, userId: req.auth.user?.id, idemKey: key, tool, action, syncClass, rule: 'refused', outcome: 'refused', baseRevision, message: body.error || body.message || body.flash || 'The server refused this change.' });
      return reply.code(code).send({ error: code === 403 ? 'forbidden' : code === 404 ? 'not_found' : 'refused', message: body.error || body.message || body.flash || 'The server refused this change.' });
    }
    if (rid) await dbQ('UPDATE field_idempotency SET result_id=? WHERE workspace_id=? AND idem_key=?', [rid, wid, key]);
    if (g18) await offlineField.recordSyncEvent({ workspaceId: wid, projectId, jobId, userId: req.auth.user?.id, idemKey: key, tool, action, syncClass, rule: decision?.rule || 'append_merge', outcome: 'applied', baseRevision });
    return { ok: true, replayed: false, idem_key: key, flash: body.flash || 'Saved.', result_id: rid };
  });

  // G-18 device snapshot (offline read model) + owner conflict inbox. All 404 with the flag off.
  app.get('/field/offline/snapshot', async (req, reply) => {
    if (!config.field?.offlineField) return reply.code(404).send({ error: 'not_found' });
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const projectId = Number(req.query?.project || 0);
    if (!projectId) return reply.code(400).send({ error: 'bad_request', message: 'A project is required.' });
    return offlineField.offlineSnapshot(req.auth.workspace.id, projectId);
  });
  app.get('/field/offline/conflicts', async (req, reply) => {
    if (!config.field?.offlineField) return reply.code(404).send({ error: 'not_found' });
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const projectId = Number(req.query?.project || 0);
    if (!projectId) return reply.code(400).send({ error: 'bad_request', message: 'A project is required.' });
    return { conflicts: await offlineField.listOpenConflicts(req.auth.workspace.id, projectId) };
  });
  app.post('/field/offline/conflicts/:id/resolve', async (req, reply) => {
    if (!config.field?.offlineField) return reply.code(404).send({ error: 'not_found' });
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const projectId = Number(req.query?.project || req.body?.project || 0);
    if (!projectId) return reply.code(400).send({ error: 'bad_request', message: 'A project is required.' });
    const wid = req.auth.workspace.id;
    const result = await offlineField.resolveConflict({
      workspaceId: wid, projectId, userId: req.auth.user?.id, conflictId: Number(req.params.id), resolution: String(req.body?.resolution || ''),
      runReplay: async ({ tool, action, fields }) => {
        const { code, body } = await runOfflineWrite(req, tool, { ...fields }, String(projectId), action);
        return code ? { ok: false, status: code, message: body.error || body.message || body.flash || 'The server refused this change.' } : { ok: true };
      },
    });
    if (!result.ok) return reply.code(result.status).send({ error: result.error, message: result.message });
    return result;
  });

  const renderPortal = (reply, vm, locals = {}) =>
    reply.view('public/portal.ejs', { ...vm, customerDoc: true, ...locals }, { layout: 'layout-public.ejs' });
  app.post('/share/portal/:token/change-request', async (req, reply) => {
    if (await slow(req, reply, 'field-portal-change', 30)) return reply;
    reply.header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer');
    const link = await portal.readPortalLink(req.params.token);
    if (!link) return portalGone(req, reply);
    try {
      const result = await submitQuoteChangeRequest(link, req.body || {});
      if (json(req)) return { id: result.id, status: 'open' };
      return reply.code(303).redirect(`/share/portal/${link.token}?changed=1#hub-change-request`);
    } catch (err) {
      if (!err.crm) throw err;
      if (err.statusCode === 404) return portalGone(req, reply);
      reply.code(err.statusCode);
      if (json(req)) return { error: err.message };
      const currentLink = await portal.readPortalLink(req.params.token);
      if (!currentLink) return portalGone(req, reply);
      return renderPortal(reply, await portal.portalView(currentLink), { changeError: err.message });
    }
  });
  app.get('/share/portal/:token', async (req, reply) => {
    if (await slow(req, reply, 'field-portal', 300)) return reply;
    const link = await portal.readPortalLink(req.params.token);
    if (!link) return portalGone(req, reply);
    const vm = await portal.portalView(link);
    reply.header('X-Robots-Tag', 'noindex').header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer');
    if (json(req)) return vm;
    await portal.bumpPortalViews(link);
    return renderPortal(reply, vm, { query: { changed: req.query?.changed } });
  });
  app.get('/share/portal/:token/thumb/:id', async (req, reply) => {
    if (await slow(req, reply, 'field-portal-thumb', 3000)) return reply;
    const link = await portal.readPortalLink(req.params.token);
    const t = link ? await portal.portalThumb(link, req.params.id) : null;
    if (!t) return reply.code(404).send({ error: 'not_found' });
    return reply.type(t.mime).header('Cache-Control', 'private, max-age=60').header('X-Content-Type-Options', 'nosniff').header('X-Robots-Tag', 'noindex').send(t.buffer);
  });
  app.get('/share/portal/:token/open/:id', async (req, reply) => {
    if (await slow(req, reply, 'field-portal-open', 120)) return reply;
    const link = await portal.readPortalLink(req.params.token);
    const to = link ? await portal.portalOpenDocument(link, req.params.id) : null;
    if (!to) return reply.code(404).send({ error: 'not_found' });
    return reply.header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer').redirect(to, 303);
  });
  app.get('/share/portal/:token/doc/:id', async (req, reply) => {
    if (await slow(req, reply, 'field-portal-doc', 300)) return reply;
    const link = await portal.readPortalLink(req.params.token);
    const d = link ? await portal.portalDocument(link, req.params.id) : null;
    if (!d) return reply.code(404).send({ error: 'not_found' });
    const name = String(d.doc.name || 'document').replace(/[^A-Za-z0-9._ -]+/g, '_').slice(0, 120) || 'document';
    return reply.header('Content-Disposition', `attachment; filename="${name}"`).header('Cache-Control', 'private, no-store').header('Content-Security-Policy', "sandbox; default-src 'none'")
      .header('X-Content-Type-Options', 'nosniff').header('X-Robots-Tag', 'noindex').type('application/octet-stream').send(d.bytes);
  });
}
// ---- end r12-jobs ----
