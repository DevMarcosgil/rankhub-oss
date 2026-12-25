// Field photos tool pages (CompanyCam parity, 2026-10-04), one registration per key so routes, REST
// (/api/v1/tools/field/<tool>) and MCP see them: field/camera (lane 2), field/photo (lane 4),
// field/feed, field/photos, field/dashboard (lane 3).
// Data comes from src/field/photos.js; the upload and photo REST routes are in src/routes/field-photos.js.
import { registerTool } from './registry.js';
import { translator } from '../i18n.js'; // i18n-es-complete: vm KPI/chart labels render raw in templates
import * as fieldStore from '../field/store.js';
// lane 4
import * as photos from '../field/photos.js';
import * as detail from '../field/photos-detail.js';
import * as share from '../field/share.js';
import * as reports from '../field/photo-reports.js'; // r11 photos (BUG-047): snippets on the photo page
// lane 3
import * as feed from '../field/photos-feed.js';
// lane 6: "Copy text" reads the text in a photo through photo-ai.js extractText (same metered Claude client). The
// button is live only when the key and the model prices are set; otherwise the page shows the honest needs state.
import * as photoAi from '../field/photo-ai.js';
// r6 photoai: Caption (AI) and Translate caption buttons, saved results, cost shown first (src/field/photo-ai-runs.js).
import * as aiRuns from '../field/photo-ai-runs.js';
import { costLine, seesAiCost, scrubAiCost } from './field-photo-ai.js';
// field-permissions-enforce (photos, 2026-10-04): every page needs jobs.view; writes follow PHOTO_PERM below
// (crews tag, comment, copy text and change their own photos; someone else's photo or a share link needs jobs.edit).
import * as team from '../field/team.js';
import { fileableJobs } from '../field/photo-inbox.js'; // photo-inbox 2026-10-23: the Move to job picker

// The read gate for each photo page: a denied view model (statusCode 403) when the role lacks jobs.view, else the flags.
async function viewGate(ctx, what) {
  const perms = await team.permFlags({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
  return perms.jobs_view ? { perms } : { denied: team.denied('jobs.view', what) };
}

const noProject = { state: 'empty', message: 'Create a project first. Photos belong to a project (one per brand or business).' };

// ---- lane 2 (camera PWA), folded in from src/tools/field-camera.js at integration ----
// The handler only supplies the job list; capture, queue and upload run in public/camera.js against
// POST /api/v1/field/photos/upload. extra: { jobs[{ id, job_code, customer_name, address, lat, lng, ... }], preselect_job, checklist_item_id }.
const digits = v => (/^\d{1,18}$/.test(String(v ?? '')) ? String(v) : '');
const coord = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
registerTool('field/camera', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Photos belong to a job in a project.' };
  const gate = await viewGate(ctx, 'The Camera'); if (gate.denied) return gate.denied; // field-permissions-enforce
  const scope = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id };
  const all = await fieldStore.listJobs(scope, {}); // assigned-only roles: only their assigned jobs (BUG-002)
  const open = all.filter(j => !['Paid', 'Canceled'].includes(j.status));
  const radii = await photos.geofenceRadii(scope, open.map(j => j.id)); // r11 photos (BQ-13): per-job auto-filing radius
  const jobs = open.map(j => ({
    id: j.id, code: j.job_code, job_code: j.job_code, customer: j.customer_name || '', customer_name: j.customer_name || '', address: j.address || '',
    lat: coord(j.lat ?? j.latitude), lng: coord(j.lng ?? j.longitude), status: j.status || '', radius_m: radii.get(Number(j.id)) ?? photos.DEFAULT_GEOFENCE_M,
  }));
  return { state: 'ok', view: 'field-camera', kpis: [], source: { name: 'RankHub jobs (own records)', fetchedAt: new Date().toISOString(), cost: 0 }, extra: { perms: gate.perms, jobs, preselect_job: digits(ctx.req?.query?.job_id), checklist_item_id: digits(ctx.req?.query?.checklist_item_id), geofence: { default_m: photos.DEFAULT_GEOFENCE_M, max_accuracy_m: 100 } } };
}, { cost: 'local' });
// ---- end lane 2 ----
// ---------- lane 4: field/photo (photo detail) ----------
// GET /field/photo?id=<id>: preview (annotated thumb when there is one), caption + stage, tags, comments with
// @mentions, the annotation/edit editor (public/photo-editor.js), duplicate, download, share, trash. Writes are POSTs
// with an `action` field (CSRF via the app-wide hooks), same shape as src/tools/field.js.
const PHOTO_DONE = {
  update: 'Saved.', tag: 'Tag added.', untag: 'Tag removed.', 'new-tag': 'Tag added.', comment: 'Comment added.', 'remove-comment': 'Comment deleted.',
  move: 'Moved.', 'copy-text': 'Text read from the photo.', 'ai-caption': 'AI caption saved.', 'translate-caption': 'Caption translated and saved.', trash: 'Photo moved to trash.', restore: 'Photo restored.', duplicate: 'Duplicate made.', share: 'Share link made.',
};
// field-permissions-enforce: crews (jobs.view) tag, comment and read text; their own photos they also edit, duplicate
// and trash ('own'); someone else's photo and share links need jobs.edit.
const PHOTO_PERM = { move: 'jobs.edit', update: 'own', tag: 'jobs.view', untag: 'jobs.view', 'new-tag': 'jobs.view', comment: 'jobs.view', 'remove-comment': 'jobs.view', 'copy-text': 'jobs.view', 'ai-caption': 'own', 'translate-caption': 'jobs.view', trash: 'own', restore: 'own', duplicate: 'own', share: 'jobs.edit' };
const photoScope = ctx => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
registerTool('field/photo', async (ctx) => {
  if (!ctx.project) return noProject;
  const gate = await viewGate(ctx, 'Photos'); if (gate.denied) return gate.denied; // field-permissions-enforce
  const s = photoScope(ctx); const qy = ctx.req.query;
  const pid = ctx.project.id;
  const photoId = Number(qy.id || qy.photo_id || 0) || null;
  const back = (id, extra = {}) => `/field/photo?${new URLSearchParams({ project: String(pid), id: String(id), saved: String(qy.action || '1'), ...(qy.from === 'album' ? { from: 'album' } : {}), ...extra })}`;
  let done = {};
  if (ctx.req.method === 'POST') {
    const action = String(qy.action || '');
    const id = photoId;
    const run = {
      update: () => detail.savePhoto(s, { id, revision: qy.revision, caption: qy.caption, stage: qy.stage }),
      tag: () => photos.tagPhotos(s, { ids: [id], tag_ids: qy.tag_id }),
      untag: () => photos.tagPhotos(s, { ids: [id], tag_ids: qy.tag_id, remove: true }),
      'new-tag': async () => { const t = await photos.upsertTag(s, { name: qy.name }); return photos.tagPhotos(s, { ids: [id], tag_ids: [t.id] }); },
      comment: () => detail.addCommentWithMentions(s, { photo_id: id, body: qy.body, mentions: qy.mentions }),
      'remove-comment': () => detail.removeOwnComment(s, { id: qy.comment_id, role: ctx.user.role }),
      move: () => photos.movePhotos(s, { ids: [id], job_id: qy.job_id === '' || qy.job_id == null ? 'none' : qy.job_id }), // photo-inbox: sent to the wrong job
      trash: () => photos.trashPhoto(s, { id }),
      restore: () => photos.restorePhoto(s, { id }),
      duplicate: () => detail.duplicatePhoto(s, { id }),
      share: () => share.createShareLink(s, { kind: 'gallery', photo_ids: [id], title: `Photo #${id}`, created_by: s.userId }),
      'copy-text': () => aiRuns.runMetered(() => photoAi.extractText(s, { photo_id: id })), // r9: a budget refusal is a plain error, not a 500; // integration: lane 4 button -> lane 6 AI
      'ai-caption': () => aiRuns.runCaption(s, { photo_id: id }), // r6 photoai: writes the caption (caption_source 'ai')
      'translate-caption': () => aiRuns.runTranslate(s, { source: 'caption', source_id: id, to: qy.to }), // r6 photoai: saved translation
    }[action];
    if (!run) done = { error: 'Unknown action', statusCode: 400 };
    else if (!id) done = { action, error: 'Pick a photo', statusCode: 400 };
    else {
      try { await (PHOTO_PERM[action] === 'own' ? photos.requireOwnOrEdit(s, id, 'Changing this photo') : team.requirePerm(s, PHOTO_PERM[action], 'Changing photos')); done = { action, result: await run() }; } // field-permissions-enforce
      catch (e) { if (!e.crm) throw e; done = { action, error: e.message, statusCode: e.statusCode }; }
    }
  }
  const seeAi = seesAiCost(ctx, gate.perms); // r7 (#104): AI $ only with money.view and under the Simple-mode price rule
  if (done.error) done.error = aiRuns.aiErrorText(done.error, seeAi); // r9 (#104): budget refusals quote dollars ("AI run stopped: Monthly data cap reached ($5.00 ...)")
  const finishPhoto = (vm) => {
    if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
    else if (done.action) {
      vm.result = scrubAiCost(done.result, seeAi); vm.flash = PHOTO_DONE[done.action] || 'Saved.';
      if (done.action === 'copy-text') { // no redirect: the page renders the text (or the needs state) to copy
        if (done.result?.state === 'needs') vm.flash = `Copy text needs setup: ${done.result.needs?.what || done.result.message}.`;
        else vm.flash = done.result?.found ? PHOTO_DONE['copy-text'] : 'No readable text in this photo.';
      } else if (done.action === 'ai-caption' || done.action === 'translate-caption') { // r6 photoai: render the result (no redirect)
        if (done.result?.state === 'needs') vm.flash = `AI needs setup first: ${done.result.needs?.what || done.result.message}.`;
        else if (seeAi && done.result?.cost_usd != null) vm.flash = `${PHOTO_DONE[done.action]} Cost ${photoAi.fmtUsd(done.result.cost_usd)}.`;
      } else if (done.action === 'duplicate') vm.redirect = back(done.result.id, { saved: 'duplicate' });
      else if (done.action === 'share') vm.redirect = back(photoId, { shared: done.result.token });
      else if (done.action === 'move') vm.redirect = back(photoId, { saved: 'move', ...(qy.from === 'inbox' ? { from: 'inbox' } : {}) });
      else vm.redirect = back(photoId);
    }
    return vm;
  };
  const source = { name: 'RankHub photos (own records)', fetchedAt: new Date().toISOString(), cost: 0 };
  if (!photoId) {
    const recent = await photos.listPhotos(s, { limit: 24 });
    return finishPhoto({ state: 'ok', view: 'field-photo', source, kpis: [], tables: [], extra: { photo: null, recent: recent.items, perms: gate.perms } });
  }
  let photo;
  try { photo = await photos.readPhoto(s, photoId); }
  catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  // r11 photos (BUG-047): the text snippets library, so the caption and comment boxes offer "Insert snippet".
  const [tags, users, storagePath, snippets, moveJobs] = await Promise.all([photos.listTags(s), detail.workspaceUsers(s), photos.storagePathOf(s, photo.id), reports.listSnippets(s),
    gate.perms.jobs_edit ? fileableJobs(s) : Promise.resolve(null)]);
  const shareRouteReady = typeof share.createShareLink === 'function';
  return finishPhoto({
    state: 'ok', view: 'field-photo', source, kpis: [], tables: [],
    extra: {
      photo, tags, users, stages: photos.STAGES, perms: gate.perms, me: ctx.user.id, role: ctx.user.role, snippets,
      move_jobs: moveJobs, from_inbox: qy.from === 'inbox',
      workspace_name: ctx.workspace.name || '', logo_url: null,
      thumb_url: `/api/v1/field/photos/${photo.id}/thumb?project=${pid}${photo.has_annotated ? '&annotated=1' : ''}`,
      plain_thumb_url: `/api/v1/field/photos/${photo.id}/thumb?project=${pid}`,
      original_url: `/api/v1/field/photos/${photo.id}/original?project=${pid}`,
      original_is_local_image: photo.kind === 'photo' && !!storagePath && photo.upload_status !== 'mirrored',
      share_ready: shareRouteReady, shared_token: qy.shared || null,
      ai_needs: photoAi.aiReadiness(), ai_ready: !photoAi.aiReadiness(),
      copy_text: done.action === 'copy-text' ? done.result : null,
      // r6 photoai: Caption (AI) / Translate caption: the cost estimate beside each button, the saved translations.
      ai_cost: { caption: costLine(photoAi.estimateCost('caption', { photos: 1 }), seeAi), translate: costLine(photoAi.estimateCost('translate', { textChars: String(photo.caption || '').length }), seeAi), copy_text: costLine(photoAi.estimateCost('copy_text', { photos: 1 }), seeAi) },
      money_view: !!gate.perms.money_view, ai_cost_visible: seeAi,
      translation: done.action === 'translate-caption' && done.result?.state !== 'needs' ? scrubAiCost(done.result, seeAi) : null,
      translations: await aiRuns.listTranslations(s, { source: 'caption', source_id: photo.id, limit: 5 }),
      langs: aiRuns.TRANSLATE_LANGS,
    },
  });
}, { cost: 'local' });

// ---- lane 3: Feed, Photos, Dashboard ----
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id });
const source = { name: 'RankHub photos (own records)', cost: 0 };

registerTool('field/feed', async (ctx) => {
  if (!ctx.project) return noProject;
  const gate = await viewGate(ctx, 'The Feed'); if (gate.denied) return gate.denied; // field-permissions-enforce
  const f = await feed.feedView(scopeOf(ctx), ctx.req.query || {}, ctx.user);
  const tr = translator(ctx.req?.lang); // i18n-es-complete
  return { state: 'ok', view: 'field-feed', kpis: [
    { label: tr('Photos today'), value: f.counts.photos }, { label: tr('Videos today'), value: f.counts.videos }, { label: tr('Comments today'), value: f.counts.comments },
  ], source: { ...source, fetchedAt: new Date().toISOString() }, extra: { feed: f, perms: gate.perms } };
}, { cost: 'local' });

registerTool('field/photos', async (ctx) => {
  if (!ctx.project) return noProject;
  const gate = await viewGate(ctx, 'Photos'); if (gate.denied) return gate.denied; // field-permissions-enforce
  const ph = await feed.photosView(scopeOf(ctx), ctx.req.query || {});
  const tr = translator(ctx.req?.lang); // i18n-es-complete
  return { state: 'ok', view: 'field-photos', kpis: [{ label: tr(ph.trash ? 'In trash' : 'Photos shown'), value: ph.items.length }, { label: tr('Pairs'), value: ph.pairs.length }, { label: tr('With GPS'), value: ph.mapped.length }],
    source: { ...source, fetchedAt: new Date().toISOString() }, extra: { photos: ph, perms: gate.perms } };
}, { cost: 'local' });

registerTool('field/dashboard', async (ctx) => {
  if (!ctx.project) return noProject;
  const gate = await viewGate(ctx, 'The Photo Dashboard'); if (gate.denied) return gate.denied; // field-permissions-enforce
  const d = await feed.dashboardView(scopeOf(ctx));
  const labels = d.days.map(x => x.day.slice(5));
  const tr = translator(ctx.req?.lang); // i18n-es-complete
  return {
    state: 'ok', view: 'field-dashboard',
    kpis: [{ label: tr('Photos (14 days)'), value: d.totals.photos }, { label: tr('Videos (14 days)'), value: d.totals.videos }, { label: tr('Open jobs'), value: d.open_jobs }, { label: tr('Jobs with no photos in 7 days'), value: d.stale.length }, { label: tr('Open checklist items'), value: d.open_items }],
    charts: [{ id: 'photo-activity', type: 'bar', title: tr('Activity by day, last 14 days'), labels, height: 90, datasets: [
      { label: tr('Photos'), data: d.days.map(x => x.photos) }, { label: tr('Videos'), data: d.days.map(x => x.videos) }, { label: tr('Comments'), data: d.days.map(x => x.comments) }] }],
    source: { ...source, fetchedAt: new Date().toISOString() }, extra: { dash: d, perms: gate.perms },
  };
}, { cost: 'local' });

// ---- r12-jobs (round 12, track 2, migration 129): BQ-24 "Add task" on the photo page pins a job task to this photo ----
// jobs.edit (same as 'add-task' on the job's Tasks tab); the task is made by src/field/job-tasks.js (createTaskFull:
// assigned-only rule, Job activity, jn107 task_assigned notification). The page lists the tasks pinned to the photo.
{
  const { getTool } = await import('./registry.js');
  const jobTasks = await import('../field/job-tasks.js');
  const { q: dbQ } = await import('../db.js');
  const prev = getTool('field/photo')?.handler;
  registerTool('field/photo', async (ctx) => {
    const qy = ctx.req.query || {};
    const photoId = Number(qy.id || qy.photo_id || 0) || null;
    if (ctx.project && ctx.req.method === 'POST' && String(qy.action || '') === 'add-task') {
      const gate = await viewGate(ctx, 'Photos'); if (gate.denied) return gate.denied;
      const s = photoScope(ctx);
      let done;
      try {
        await team.requirePerm(s, 'jobs.edit', 'Adding a task');
        done = { result: await jobTasks.addPhotoTask(s, { ...qy, photo_id: photoId }) };
      } catch (e) { if (!e.crm) throw e; done = { error: e.message, statusCode: e.statusCode }; }
      const vm = await prev({ ...ctx, req: Object.create(ctx.req, { method: { value: 'GET' }, query: { value: { project: String(ctx.project.id), id: String(photoId || '') } } }) });
      if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; return vm; }
      vm.result = done.result; vm.flash = 'Task added and pinned to this photo.';
      vm.redirect = `/field/photo?${new URLSearchParams({ project: String(ctx.project.id), id: String(photoId), saved: 'add-task' })}`;
      return vm;
    }
    const vm = await prev(ctx);
    const p = vm?.extra?.photo;
    if (!ctx.project || vm?.state !== 'ok' || !p) return vm;
    const s = photoScope(ctx);
    const canAdd = !!(await team.can(s, 'jobs.edit'));
    let tasks = [];
    try { tasks = await jobTasks.tasksForPhoto(s, p); } catch (e) { if (!e.crm) throw e; }
    let hasContact = false;
    if (p.job_id) { const [j] = await dbQ('SELECT contact_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [p.job_id, s.workspaceId, s.projectId]); hasContact = !!j?.contact_id; }
    vm.extra.photo_tasks = { list: tasks.map(t => ({ id: t.id, title: t.title, assignee_name: t.assignee_name || '', due_at: t.due_at, completed_at: t.completed_at })), can_add: canAdd && !!p.job_id && hasContact, has_job: !!p.job_id, has_contact: hasContact, members: canAdd ? (vm.extra.users || []) : [] };
    return vm;
  }, { cost: 'local' });
}
// ---- end r12-jobs ----

// ---- r13-photos (round 13, track 6, migration 139) ----
// Feed: grid / list / timeline / by user / starred (remembered per login), star a job, the Daily Recap AI paragraph
//       (a priced POST Run, or the owner's per-project opt-in with a monthly cap). Photo page: star, video transcript
//       (TRANSCRIBE_URL service; not configured = no call), comment translation (cached), social draft. Photos page:
//       ZIP download link for the current filter and "Social draft from this job". Every AI call is a POST; GET reads.
{
  const { getTool } = await import('./registry.js');
  const recap = await import('../field/photo-recap-email.js');
  const social = await import('../field/photo-social.js');
  const transcribe = await import('../field/transcribe.js');
  const zip = await import('../field/zip.js');
  const { visibleJobIds } = await import('../field/job-access.js');
  const { fail } = await import('../crm/store.js');
  const asGet = (ctx, query) => ({ ...ctx, req: Object.create(ctx.req, { method: { value: 'GET' }, query: { value: query } }) });
  const keep = (qy, keys) => Object.fromEntries(keys.filter(k => qy[k] != null && qy[k] !== '').map(k => [k, String(qy[k])]));
  const yesterday = () => recap.addDays(fieldStore.businessDay().date, -1);
  const draftFlash = (r) => (r?.state === 'needs' ? `AI needs setup first: ${r.needs?.what || r.message}. Type a caption to make the draft without AI.`
    : r.gate?.ok ? `Draft #${r.draft_id} saved in Social > Poster with the photo attached. Nothing was published.`
      : `Draft #${r.draft_id} saved in Social > Poster but the publish gate blocked it (${(r.gate?.failing || []).join(', ')}). Fix the text before scheduling. Nothing was published.`);
  const socialPanel = (ctx, perms, see, n) => ({ channels: social.SOCIAL_CHANNELS, can: !!perms.jobs_edit, ai_ready: !photoAi.aiReadiness(), ai_needs: photoAi.aiReadiness(), cost: costLine(social.estimate(n), see), max: social.MAX_SOCIAL_PHOTOS, poster_url: `/social/poster?project=${ctx.project.id}` });

  // ---------- Feed ----------
  const prevFeed = getTool('field/feed')?.handler;
  registerTool('field/feed', async (ctx) => {
    if (!ctx.project) return prevFeed(ctx);
    const qy = ctx.req.query || {}; const action = String(qy.action || '');
    const s = scopeOf(ctx);
    let done = null;
    if (ctx.req.method === 'POST' && ['star', 'recap-ai', 'recap-ai-optin'].includes(action)) {
      const gate = await viewGate(ctx, 'The Feed'); if (gate.denied) return gate.denied;
      try {
        if (action === 'star') done = { action, result: await feed.setStar(s, { kind: qy.kind, id: qy.id, on: qy.on }) };
        else if (action === 'recap-ai') {
          await team.requirePerm(s, 'jobs.edit', 'The AI recap summary');
          if (await visibleJobIds(s)) fail(403, 'The AI recap covers every job in the project, so a role limited to its assigned jobs cannot run it.');
          done = { action, result: await recap.runRecapAi(s, { day: String(qy.day || yesterday()), trigger: 'run' }) };
        } else {
          if (ctx.user.role !== 'owner') fail(403, 'Only the workspace owner turns the automatic AI recap on or off.');
          done = { action, result: await recap.setRecapAi(s, { on: qy.on, cap_usd: qy.cap_usd }) };
        }
      } catch (e) { if (!e.crm) throw e; done = { action, error: e.message, statusCode: e.statusCode }; }
    }
    const vm = await prevFeed(done ? asGet(ctx, keep(qy, ['project', 'view', 'tag', 'user', 'stage', 'from', 'to', 'job', 'q'])) : ctx);
    if (vm?.state !== 'ok') return vm;
    const perms = vm.extra.perms || {};
    const see = seesAiCost(ctx, perms);
    const unrestricted = !(await visibleJobIds(s));
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(qy.day || '')) ? String(qy.day) : yesterday();
    const saved = unrestricted ? await recap.recapAiFor(s, day) : null;
    const mask = t => (perms.money_view ? t : team.maskMoneyText(t));
    vm.extra.recap_ai = {
      visible: unrestricted, can_run: unrestricted && !!perms.jobs_edit, owner: ctx.user.role === 'owner', day,
      paragraph: saved ? mask(saved.body) : null, saved_at: saved?.created_at || null,
      ai_ready: !photoAi.aiReadiness(), ai_needs: photoAi.aiReadiness(), cost: costLine(photoAi.estimateCost('recap', { textChars: 6000 }), see),
      settings: ctx.user.role === 'owner' ? await recap.recapAiSettings(s) : null,
      month_spend_usd: ctx.user.role === 'owner' && see ? await recap.recapAiMonthSpend(s) : null,
    };
    if (done) {
      if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = aiRuns.aiErrorText(done.error, see); vm.error = vm.flash; }
      else if (done.action === 'star') vm.redirect = `/field/feed?${new URLSearchParams({ ...keep(qy, ['project', 'view', 'tag', 'user', 'stage', 'from', 'to', 'job', 'q']), saved: 'star' })}`;
      else if (done.action === 'recap-ai-optin') { vm.result = done.result; vm.flash = done.result.on ? `Automatic AI recap on, capped at $${done.result.cap_usd.toFixed(2)} a month.` : 'Automatic AI recap off.'; vm.extra.recap_ai.settings = done.result; }
      else {
        const r = done.result;
        vm.result = scrubAiCost(r, see);
        if (r.state === 'needs') vm.flash = `AI needs setup first: ${r.needs?.what || r.message}.`;
        else if (r.state === 'empty') vm.flash = r.message;
        else {
          vm.flash = r.cached ? `AI summary for ${r.day} (already written; no new cost).` : `AI summary for ${r.day} written.${see && r.cost_usd != null ? ` Cost ${photoAi.fmtUsd(r.cost_usd)}.` : ''}`;
          vm.extra.recap_ai.day = r.day; vm.extra.recap_ai.paragraph = mask(r.paragraph);
        }
      }
    }
    return vm;
  }, { cost: 'local' });

  // ---------- Photo page ----------
  const prevPhoto = getTool('field/photo')?.handler;
  const PHOTO_ACTIONS = ['star', 'transcribe', 'translate-comment', 'social-draft'];
  registerTool('field/photo', async (ctx) => {
    const qy = ctx.req.query || {}; const action = String(qy.action || '');
    const photoId = Number(qy.id || qy.photo_id || 0) || null;
    let done = null;
    if (ctx.project && ctx.req.method === 'POST' && PHOTO_ACTIONS.includes(action)) {
      const gate = await viewGate(ctx, 'Photos'); if (gate.denied) return gate.denied;
      const s = photoScope(ctx);
      try {
        if (!photoId) fail(400, 'Pick a photo');
        if (action === 'star') done = { action, result: await feed.setStar(s, { kind: 'photo', id: photoId, on: qy.on }) };
        else if (action === 'transcribe') { await photos.requireOwnOrEdit(s, photoId, 'Transcribing this video'); done = { action, result: await transcribe.transcribeVideo(s, { photo_id: photoId }) }; }
        else if (action === 'translate-comment') {
          const c = await photos.listComments(s, photoId);
          if (!c.some(x => String(x.id) === String(qy.comment_id))) fail(404, 'Comment not found');
          done = { action, result: await aiRuns.runCommentTranslate(s, { source: 'comment', id: qy.comment_id, to: qy.to }) };
        } else {
          const p = await photos.readPhoto(s, photoId);
          const ids = [photoId];
          if (['1', 'on', 'true'].includes(String(qy.with_pair || '')) && p.pair) ids.splice(0, 1, p.pair.before_photo_id, p.pair.after_photo_id);
          done = { action, result: await social.draftFromPhotos(s, { photo_ids: [...new Set(ids.map(String))], channel: qy.channel, caption: qy.caption, project: ctx.project }) };
        }
      } catch (e) { if (!e.crm) throw e; done = { action, error: e.message, statusCode: e.statusCode }; }
    }
    const vm = await prevPhoto(done ? asGet(ctx, { project: String(ctx.project.id), id: String(photoId || '') }) : ctx);
    const p = vm?.extra?.photo;
    if (!ctx.project || vm?.state !== 'ok' || !p) {
      if (done?.statusCode && vm) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
      return vm;
    }
    const s = photoScope(ctx);
    const perms = vm.extra.perms || {};
    const see = seesAiCost(ctx, perms);
    vm.extra.starred = (await feed.starredIds(s, 'photo')).has(Number(p.id));
    vm.extra.comment_translations = Object.fromEntries(await aiRuns.translationsFor(s, 'comment', (p.comments || []).map(c => c.id)));
    vm.extra.comment_translate_cost = costLine(photoAi.estimateCost('translate', { textChars: 600 }), see);
    vm.extra.social = { ...socialPanel(ctx, perms, see, p.pair ? 2 : 1), has_pair: !!p.pair };
    vm.extra.zip_url = `/api/v1/field/photos.zip?project=${ctx.project.id}&ids=${p.id}`;
    if (p.kind === 'video') vm.extra.transcript = { ...(await transcribe.transcriptOf(s, p.id)), needs: transcribe.readiness(), provider_label: 'faster-whisper (self-hosted)' };
    if (done) {
      if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = aiRuns.aiErrorText(done.error, see); vm.error = vm.flash; }
      else if (done.action === 'star') vm.redirect = `/field/photo?${new URLSearchParams({ project: String(ctx.project.id), id: String(p.id), saved: 'star' })}`;
      else if (done.action === 'transcribe') {
        if (done.result?.state === 'needs') vm.flash = `Video transcripts are not configured: ${done.result.needs.how}`;
        else { vm.flash = 'Transcript saved.'; vm.extra.transcript = { ...done.result, needs: null, provider_label: 'faster-whisper (self-hosted)' }; }
      } else if (done.action === 'translate-comment') {
        const r = done.result; vm.result = scrubAiCost(r, see);
        if (r?.state === 'needs') vm.flash = `AI needs setup first: ${r.needs?.what || r.message}.`;
        else { vm.flash = r.cached ? 'Translation (saved earlier; no new cost).' : `Comment translated.${see && r.cost_usd != null ? ` Cost ${photoAi.fmtUsd(r.cost_usd)}.` : ''}`; vm.extra.comment_translations[r.source_id] = { ...(vm.extra.comment_translations[r.source_id] || {}), [r.lang]: r.text }; }
      } else { vm.result = scrubAiCost(done.result, see); vm.flash = draftFlash(done.result); }
    }
    return vm;
  }, { cost: 'local' });

  // ---------- Photos page / job Photos tab ----------
  const prevPhotos = getTool('field/photos')?.handler;
  registerTool('field/photos', async (ctx) => {
    const qy = ctx.req.query || {};
    let done = null;
    if (ctx.project && ctx.req.method === 'POST' && String(qy.action || '') === 'social-draft') {
      const gate = await viewGate(ctx, 'Photos'); if (gate.denied) return gate.denied;
      try { done = { result: await social.draftFromPhotos(scopeOf(ctx), { photo_ids: qy.photo_ids, job_id: qy.job || qy.job_id, channel: qy.channel, caption: qy.caption, project: ctx.project }) }; }
      catch (e) { if (!e.crm) throw e; done = { error: e.message, statusCode: e.statusCode }; }
    }
    const vm = await prevPhotos(done ? asGet(ctx, keep(qy, ['project', 'job', 'stage', 'tag', 'q'])) : ctx);
    if (!ctx.project || vm?.state !== 'ok') return vm;
    const ph = vm.extra.photos; const perms = vm.extra.perms || {}; const see = seesAiCost(ctx, perms);
    if (!ph.trash) {
      const zq = new URLSearchParams({ project: String(ctx.project.id), ...(ph.jobParam ? { job_id: ph.jobParam } : {}), ...(ph.filters.stage ? { stage: ph.filters.stage } : {}), ...(ph.filters.tag ? { tag: ph.filters.tag } : {}) });
      vm.extra.zip = { url: `/api/v1/field/photos.zip?${zq}`, max: zip.ZIP_MAX_PHOTOS, max_mb: Math.round(zip.ZIP_MAX_BYTES / 1048576), template: zip.NAME_TEMPLATE, shown: ph.items.length };
      if (ph.job) vm.extra.social = socialPanel(ctx, perms, see, 2);
    }
    if (done) {
      if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = aiRuns.aiErrorText(done.error, see); vm.error = vm.flash; }
      else { vm.result = scrubAiCost(done.result, see); vm.flash = draftFlash(done.result); }
    }
    return vm;
  }, { cost: 'local' });
}
// ---- end r13-photos ----

// ---- r13-photos: Camera Scan mode (JN #44) ----
// POST /field/camera action=scan-pdf (multipart from public/camera.js: job_id, title, pages = the flattened page images,
// at most 10). The pages become one PDF on the job's Documents tab (src/field/photos-detail.js fileScan). documents.edit.
{
  const { getTool } = await import('./registry.js');
  const prevCamera = getTool('field/camera')?.handler;
  registerTool('field/camera', async (ctx) => {
    const qy = ctx.req.query || {};
    if (!(ctx.project && ctx.req.method === 'POST' && String(qy.action || '') === 'scan-pdf')) {
      const vm = await prevCamera(ctx);
      if (vm?.state === 'ok') { vm.extra.scan = { max_pages: detail.SCAN_MAX_PAGES, can_file: !!vm.extra.perms?.documents_edit }; try { const { getImageQualityPrefs } = await import('../field/jn-image-quality.js'); vm.extra.image_quality = await getImageQualityPrefs(photoScope(ctx)); } catch { /* prefs are an enhancement */ } }
      return vm;
    }
    const gate = await viewGate(ctx, 'The Camera'); if (gate.denied) return gate.denied;
    const s = photoScope(ctx);
    try {
      await team.requirePerm(s, 'documents.edit', 'Saving a scan to the job');
      const body = ctx.req.body && typeof ctx.req.body === 'object' && !Buffer.isBuffer(ctx.req.body) ? ctx.req.body : {};
      const pages = [].concat(body.pages ?? qy.pages ?? []);
      const jobId = String(qy.job_id || '').trim();
      const result = await detail.fileScan({ ...s, role: ctx.user.role }, { job_id: /^\d+$/.test(jobId) ? jobId : null, pages, title: qy.title });
      return { state: 'ok', view: 'field-camera', kpis: [], result, flash: `Scan saved as ${result.name} (${result.pages} page${result.pages === 1 ? '' : 's'}) on the job's Documents tab.`, source: { name: 'RankHub documents (own records)', fetchedAt: new Date().toISOString(), cost: 0 }, extra: { jobs: [], perms: gate.perms } };
    } catch (e) { if (!e.crm) throw e; return { state: 'error', statusCode: e.statusCode, error: e.message, flash: e.message, message: e.message }; }
  }, { cost: 'local' });
}
// ---- end r13-photos: Camera Scan mode ----

// ---- CompanyCam completion part 2 (2026-11-29): Dual Video pairing on the photo page ----
// The two clips of one dual-video recording share a pair_id (front + rear). The iOS app pairs them at
// upload (form fields through the ingest); this is the repair path for clips already on a job, and the
// candidates list the detail page's Dual video panel renders. Both writes go through savePhoto, so the
// revision check and the trash guard apply to each half.
{
  const { getTool } = await import('./registry.js');
  const { randomUUID } = await import('node:crypto');
  const { fail } = await import('../crm/store.js');
  const prevDual = getTool('field/photo')?.handler;
  const asGetDual = (ctx, query) => ({ ...ctx, req: Object.create(ctx.req, { method: { value: 'GET' }, query: { value: query } }) });
  registerTool('field/photo', async (ctx) => {
    const qy = ctx.req.query || {};
    const action = String(qy.action || '');
    const photoId = Number(qy.id || qy.photo_id || 0) || null;
    let done = null;
    if (ctx.project && ctx.req.method === 'POST' && ['dual-pair', 'dual-unpair'].includes(action)) {
      const gate = await viewGate(ctx, 'Photos'); if (gate.denied) return gate.denied;
      const s = photoScope(ctx);
      try {
        if (!photoId) fail(400, 'Pick a photo');
        const me = await photos.readPhoto(s, photoId);
        if (me.kind !== 'video') fail(400, 'Dual video pairs videos, not photos');
        await photos.requireOwnOrEdit(s, photoId, 'Pairing this video');
        if (action === 'dual-unpair') {
          if (me.dual?.partner_id) {
            const partner = await photos.readPhoto(s, me.dual.partner_id);
            await photos.requireOwnOrEdit(s, partner.id, 'Unpairing this video');
            await detail.savePhoto(s, { id: partner.id, revision: partner.revision, pair_id: null, pair_role: null });
          }
          await detail.savePhoto(s, { id: me.id, revision: me.revision, pair_id: null, pair_role: null });
          done = { flash: 'Dual pairing removed.' };
        } else {
          const partnerId = Number(qy.partner_id || 0) || null;
          if (!partnerId || partnerId === photoId) fail(400, 'Pick the other clip of the pair');
          const role = String(qy.role || '') === 'rear' ? 'rear' : 'front';
          const partner = await photos.readPhoto(s, partnerId);
          if (partner.kind !== 'video') fail(400, 'Dual video pairs videos, not photos');
          if (me.job_id && partner.job_id && Number(me.job_id) !== Number(partner.job_id)) fail(400, 'The two clips are on different jobs');
          await photos.requireOwnOrEdit(s, partner.id, 'Pairing this video');
          const pairId = me.pair_id || partner.pair_id || randomUUID();
          await detail.savePhoto(s, { id: me.id, revision: me.revision, pair_id: pairId, pair_role: role });
          const fresh = await photos.readPhoto(s, partner.id);
          await detail.savePhoto(s, { id: partner.id, revision: fresh.revision, pair_id: pairId, pair_role: role === 'front' ? 'rear' : 'front' });
          done = { flash: 'Dual video paired. Both clips now play together.' };
        }
      } catch (e) { if (!e.crm) throw e; done = { error: e.message, statusCode: e.statusCode }; }
    }
    const vm = await prevDual(done ? asGetDual(ctx, { project: String(ctx.project.id), id: String(photoId || '') }) : ctx);
    const p = vm?.extra?.photo;
    if (!ctx.project || vm?.state !== 'ok' || !p) {
      if (done?.statusCode && vm) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
      return vm;
    }
    if (done?.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
    else if (done?.flash) vm.flash = done.flash;
    if (p.kind === 'video') {
      const s = photoScope(ctx);
      const page = await photos.listPhotos(s, { job_id: p.job_id || undefined, limit: 200 }).catch(() => ({ items: [] }));
      vm.extra.dual_candidates = page.items.filter(i => i.kind === 'video' && Number(i.id) !== Number(p.id))
        .map(i => ({ id: i.id, taken_at: i.taken_at || null, stage: i.stage, pair_id: i.pair_id || null }));
    }
    return vm;
  }, { cost: 'local' });
}
// ---- end CompanyCam completion part 2: dual pairing ----
