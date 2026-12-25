// Share Links, Photo Reports and Text Snippets tool pages (photos lane 5, 2026-10-04). Same request shape as src/tools/field.js:
// reads on GET, writes are POSTs with an `action` field, `?format=json` / REST / MCP get the same view model.
//   field/share     create + list + revoke gallery / timeline / guest / showcase links, with widget snippets
//   field/reports   Photo Report, Daily Log, Progress Recap (and Walkthrough Note display): create, edit, finalize -> public page
//   field/snippets  the text snippets library (insertion lives in public/field-share.js, data-snippets on any textarea)
// Store: src/field/share.js, src/field/photo-reports.js (lane 1) and src/field/share-pages.js (lane 5).
import { registerTool } from './registry.js';
import { q } from '../db.js';
import { config } from '../config.js';
import * as field from '../field/store.js';
import * as photos from '../field/photos.js';
import * as share from '../field/share.js';
import * as reports from '../field/photo-reports.js';
import { driveMirrorOn } from '../field/drive-gate.js';
import * as pages from '../field/share-pages.js';
// field-permissions-enforce (photos, 2026-10-04): each page needs jobs.view; every action needs jobs.edit (team.guard).
import * as team from '../field/team.js';
const edit = (fn, what) => team.guard('jobs.edit', fn, what);
const viewDenied = async (ctx, what) => ((await team.can(scopeOf(ctx), 'jobs.view')) ? null : team.denied('jobs.view', what));

const scopeOf = ctx => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
const noProject = { state: 'empty', message: 'Create a project first. Photos belong to a project (one per brand or business).' };
const source = name => ({ name, fetchedAt: new Date().toISOString(), cost: 0 });
const list = v => (v == null || v === '' ? [] : [].concat(v));
const origin = () => config.appUrl;

const DONE = {
  create: 'Share link made.', revoke: 'Share link turned off.', save: 'Saved.', finalize: 'Report is final. Copy its public link below: it is shown once.', 'report-link': 'New public link made: copy it below (shown once). The earlier address no longer works.',
  'copy-report': 'Drive copy queued.', 'make-report': 'Report started.', 'save-snippet': 'Snippet saved.', 'delete-snippet': 'Snippet removed.',
};
async function perform(ctx, actions) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  const fn = actions[action];
  if (!fn) return { error: 'Unknown action', statusCode: 400 };
  try { return { action, result: await fn(req.query, scopeOf(ctx)) }; }
  catch (e) { if (e.crm) return { action, error: e.message, statusCode: e.statusCode }; throw e; }
}
function finish(vm, done, back) {
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.action) { vm.result = done.result; vm.flash = DONE[done.action] || 'Saved.'; if (back) vm.redirect = back; }
  return vm;
}
const backTo = (ctx, path, extra = {}) => `${path}?${new URLSearchParams({ project: String(ctx.project.id), ...extra, saved: String(ctx.req.query.action || '1') })}`;
const endOfDay = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? `${v}T23:59:59` : v);

// ---------------------------------------------------------------- Share Links
const linkState = l => (l.revoked_at ? 'turned off' : l.expires_at && new Date(l.expires_at) <= new Date() ? 'expired' : 'live');
// Only a showcase link keeps its token (public by design); every other link is hashed, so the list cannot show a working
// address: it shows the last 6 characters, and the full address only once, in the panel that follows making the link.
const linkUrl = l => (l.token ? `${origin()}/${pages.prefixOf(l.kind)}/${l.token}` : null);
const widgetScript = l => (l.token && (l.kind === 'showcase' || l.kind === 'gallery') ? `<script src="${origin()}/widgets/gallery.js?token=${l.token}"></script>` : null);
const mapScript = l => (l.token && l.kind === 'showcase' ? `<script src="${origin()}/widgets/map.js?token=${l.token}"></script>` : null);

registerTool('field/share', async (ctx) => {
  if (!ctx.project) return noProject;
  const denied = await viewDenied(ctx, 'Share links'); if (denied) return denied;
  const done = await perform(ctx, {
    create: edit((b, s) => share.createShareLink(s, {
      kind: b.kind, job_id: b.job_id || null, title: b.title,
      photo_ids: (b.kind === 'gallery' || (b.kind === 'showcase' && list(b.photo_ids).length)) ? list(b.photo_ids) : null,
      allow_upload: b.kind === 'guest' && !!b.allow_upload, allow_comment: b.kind !== 'showcase' && !!b.allow_comment, expires_at: endOfDay(b.expires_at) || null,
    }), 'Making a share link'),
    revoke: edit((b, s) => share.revokeShareLink(s, { id: b.id }), 'Turning off a share link'),
  });
  const s = scopeOf(ctx); const qy = ctx.req.query;
  const jobs = await field.listJobs(s, {});
  const jobId = qy.job ? Number(qy.job) : (done.action === 'create' && done.result?.job_id) || null;
  const picker = jobId ? await pages.jobPhotos(s, jobId) : [];
  const preselect = new Set(list(qy.photos).flatMap(v => String(v).split(',')).map(Number).filter(Boolean));
  const links = (await share.listShareLinks(s, jobId && qy.all !== '1' ? { job_id: jobId } : {})).map(l => ({ ...l, state: linkState(l), url: linkUrl(l), script: widgetScript(l), map_script: mapScript(l) }));
  const vm = {
    state: 'ok', view: 'field-share',
    kpis: [
      { label: 'Live links', value: links.filter(l => l.state === 'live').length },
      { label: 'Views', value: links.reduce((a, l) => a + l.views, 0) },
      { label: 'Showcases', value: links.filter(l => l.kind === 'showcase' && l.state === 'live').length },
    ],
    source: source('RankHub share links (own records)'),
    extra: { jobs, job_id: jobId, picker, preselect: [...preselect], links, kinds: share.SHARE_KINDS, origin: origin(), all: qy.all === '1', created: done.action === 'create' && done.result ? { ...done.result, url: linkUrl(done.result), script: widgetScript(done.result), map_script: mapScript(done.result) } : null },
  };
  // A new link stays on this page (its URL is the result); other actions go back to the same job filter.
  return finish(vm, done, done.action && done.action !== 'create' ? backTo(ctx, '/field/share', jobId ? { job: String(jobId) } : {}) : null);
}, { cost: 'local' });

// ---------------------------------------------------------------- Photo Reports
const KIND_LABEL = pages.REPORT_LABEL;
const REPORT_STATUS = r => (r.status === 'final' ? 'final' : 'draft');

// The photo set for a new report: the picked ids when there are any (r11 photos BUG-050: also with no job, e.g.
// "Make report" from a selection on the Photos page), else a day's photos for a Daily Log or a date range for a
// Progress Recap. createReport checks every id (same project, and the login's job access).
async function seedPhotos(s, b) {
  const picked = list(b.photo_ids).flatMap(v => String(v).split(',')).map(Number).filter(Boolean);
  if (picked.length) return [...new Set(picked)];
  if (!b.job_id) return [];
  if (b.kind === 'daily_log' && b.for_date) return (await photos.listPhotos(s, { job_id: b.job_id, from: b.for_date, to: b.for_date, limit: 200 })).items.map(p => p.id).reverse();
  if (b.kind === 'progress_recap') return (await photos.listPhotos(s, { job_id: b.job_id, from: b.from || undefined, to: b.to || undefined, limit: 200 })).items.map(p => p.id).reverse();
  return list(b.photo_ids).map(Number).filter(Boolean);
}
// Save the editor form: photo set + order + captions, then the report row. Returns the saved report.
async function saveReport(s, b) {
  const sel = list(b.photo_sel).map(Number).filter(Boolean);
  const prior = (await reports.readReport(s, b.id)).photo_ids || [];
  const rank = id => { const o = b[`order_${id}`]; return o !== undefined && o !== '' ? Number(o) : 1000 + (prior.indexOf(id) >= 0 ? prior.indexOf(id) : 500); };
  const ids = [...new Set(sel)].sort((x, y) => rank(x) - rank(y) || x - y);
  const rows = new Map((await pages.photosByIds(s, ids)).map(p => [p.id, p]));
  for (const id of ids) {
    const row = rows.get(id); const cap = b[`caption_${id}`];
    if (row && cap !== undefined && String(cap).trim() !== String(row.caption || '').trim()) await photos.updatePhoto(s, { id, revision: row.revision, caption: String(cap).trim() });
  }
  const upd = { id: b.id, revision: b.revision, title: b.title, for_date: b.for_date || null, body_md: b.body_md ?? '' };
  if (sel.length || b.photo_form === '1') upd.photo_ids = ids;
  return reports.updateReport(s, upd);
}

registerTool('field/reports', async (ctx) => {
  if (!ctx.project) return noProject;
  const denied = await viewDenied(ctx, 'Photo reports'); if (denied) return denied;
  const done = await perform(ctx, {
    'make-report': edit(async (b, s) => {
      const kind = b.kind || 'photo_report';
      const body_md = kind === 'daily_log' ? pages.dailyLogBody(b) : (b.body_md || '');
      return reports.createReport(s, { job_id: b.job_id || null, kind, title: b.title, for_date: b.for_date || null, body_md, photo_ids: await seedPhotos(s, { ...b, kind }) });
    }, 'Starting a photo report'),
    save: edit((b, s) => saveReport(s, b), 'Saving a photo report'),
    finalize: edit(async (b, s) => { const saved = await saveReport(s, b); return reports.finalizeReport(s, { id: saved.id }); }, 'Finalizing a photo report'),
    'copy-report': edit(async (b, s) => {
      const report = await reports.readReport(s, b.id);
      if (!await reports.queueReportCopy(s, report)) throw Object.assign(new Error('A final job report and Drive copies enabled for this project are required.'), { crm: true, statusCode: 409 });
      return { id: report.id };
    }, 'Copying a photo report to Drive'),
    'report-link': edit((b, s) => reports.newReportLink(s, { id: b.id }), 'Making a new report address'),
  });
  const s = scopeOf(ctx); const qy = ctx.req.query;
  const jobs = await field.listJobs(s, {});
  const jobBy = new Map(jobs.map(j => [j.id, j]));
  const editId = (done.action && done.result?.id) || qy.report || qy.id;
  let editing = null; let picker = [];
  if (editId) {
    try {
      editing = await reports.readReport(s, editId);
      const mine = editing.job_id ? await pages.jobPhotos(s, editing.job_id) : [];
      const extra = await pages.photosByIds(s, editing.photo_ids.filter(id => !mine.some(p => p.id === id)));
      picker = [...mine, ...extra];
    } catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  }
  const rows = (await reports.listReports(s, { kind: qy.kind || undefined })).map(r => ({ ...r, kind_label: KIND_LABEL[r.kind], job_code: jobBy.get(r.job_id)?.job_code || '', state: REPORT_STATUS(r), url: null, print_url: null })); // report addresses are hashed at rest and shown once (migration 253)
  const vm = {
    state: 'ok', view: 'field-reports',
    kpis: [{ label: 'Reports', value: rows.length }, { label: 'Drafts', value: rows.filter(r => r.state === 'draft').length }, { label: 'Final', value: rows.filter(r => r.state === 'final').length }],
    source: source('RankHub photo reports (own records)'),
    extra: { jobs, reports: rows, editing, drive_copy: !!editing?.job_id && editing.status === 'final' && await driveMirrorOn(s.workspaceId, s.projectId) && await team.can(s, 'jobs.edit'), new_report_url: (done.action === 'finalize' || done.action === 'report-link') && done.result?.public_token ? `${origin()}/r/${done.result.public_token}` : null, picker, kinds: reports.REPORT_KINDS, labels: KIND_LABEL, kind_filter: qy.kind || '', origin: origin(), preselect: list(qy.photos).flatMap(v => String(v).split(',')).filter(Boolean), job_id: qy.job || '', today: pages.dayOf(new Date()), enterprise_rollup: (await team.can(s, 'money.view')) ? await (async () => { try { const { buildEnterpriseRollup } = await import('../field/jn-enterprise-rollup.js'); const locRows = await q(`SELECT p.id AS location_id, p.name AS name, COUNT(j.id) AS jobs_count, COALESCE(SUM(CASE WHEN j.status IN ('Sold','Invoiced','Paid') THEN j.price_cents ELSE 0 END),0) AS sold_revenue_cents, COALESCE(SUM(CASE WHEN j.status='Invoiced' THEN j.price_cents ELSE 0 END),0) AS open_ar_cents, 0 AS actual_cost_cents FROM projects p LEFT JOIN field_jobs j ON j.project_id=p.id AND j.workspace_id=p.workspace_id AND j.deleted_at IS NULL WHERE p.workspace_id=? GROUP BY p.id, p.name ORDER BY p.id`, [s.workspaceId]); return buildEnterpriseRollup(locRows, { canViewMoney: true }); } catch { return null; } })() : null },
  };
  const oneTime = (done.action === 'finalize' || done.action === 'report-link') && !done.statusCode && done.result?.public_token; // the address is in the response, shown once: no redirect
  const back = done.action && editId && !oneTime ? backTo(ctx, '/field/reports', { report: String(editId) }) : null;
  return finish(vm, done, back);
}, { cost: 'local' });

// ---------------------------------------------------------------- Text Snippets
registerTool('field/snippets', async (ctx) => {
  if (!ctx.project) return noProject;
  const denied = await viewDenied(ctx, 'Text snippets'); if (denied) return denied;
  const done = await perform(ctx, {
    'save-snippet': edit((b, s) => reports.upsertSnippet(s, { id: b.id || undefined, name: b.name, body: b.body }), 'Saving a snippet'),
    'delete-snippet': edit((b, s) => reports.removeSnippet(s, { id: b.id }), 'Removing a snippet'),
  });
  const s = scopeOf(ctx); const qy = ctx.req.query;
  const items = await reports.listSnippets(s);
  const editing = qy.snippet && !done.action ? items.find(i => String(i.id) === String(qy.snippet)) || null : null;
  const vm = {
    state: 'ok', view: 'field-snippets',
    kpis: [{ label: 'Snippets', value: items.length }],
    source: source('RankHub text snippets (own records)'),
    extra: { snippets: items, editing },
  };
  return finish(vm, done, done.action ? backTo(ctx, '/field/snippets') : null);
}, { cost: 'local' });
