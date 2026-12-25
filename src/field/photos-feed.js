// src/field/photos-feed.js
// Lane 3 (CompanyCam parity, 2026-10-04): view-model builders for the Feed, the Photos page / job Photos tab and the
// field Dashboard, plus the few store functions lane 1's src/field/photos.js does not have (recap opt-in, pair by
// selection, photos per job, original lookup). Everything here is read through photos.js or plain scoped SQL.
// Every number on these pages comes from the tables; nothing is estimated.
import { q, one } from '../db.js';
import { tx, fail } from '../crm/store.js';
import * as photos from './photos.js';
import * as field from './store.js';
import { jobFilterSql } from './job-access.js'; // r11: assigned-only roles

export const VIEWS = ['cards', 'compact', 'user'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const dayOfEt = (v) => (v ? field.businessDay(v instanceof Date ? v : new Date(v)).date : 'Undated');
const clean = (v) => (v == null ? '' : String(v).trim());

async function workspaceUsers(scope) {
  const rows = await q('SELECT id, name, email FROM users WHERE workspace_id=? ORDER BY COALESCE(NULLIF(name, \'\'), email)', [scope.workspaceId]);
  return rows.map(r => ({ id: r.id, name: r.name || r.email, email: r.email }));
}
const userNamer = (users) => { const by = new Map(users.map(u => [String(u.id), u.name])); return (id) => (id == null || id === '' ? 'Unknown' : by.get(String(id)) || String(id)); };

// ---------- recap opt-in: projects.settings.field.recap_email (array of emails; lane 6 sends the daily digest) ----------
const jsonOf = (v) => { if (v && typeof v === 'object') return v; try { return v ? JSON.parse(v) : {}; } catch { return {}; } };
export async function recapList(scope) {
  const row = await one('SELECT settings FROM projects WHERE id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  const list = jsonOf(row?.settings)?.field?.recap_email;
  return Array.isArray(list) ? list.map(String) : [];
}
// on = true adds the email, false removes it. Returns the new list. Other settings keys are kept.
export async function setRecap(scope, email, on) {
  const e = clean(email).toLowerCase();
  if (!e) fail(400, 'Your account has no email address.');
  return tx(async db => {
    const row = await db.get('SELECT settings FROM projects WHERE id=? AND workspace_id=? FOR UPDATE', [scope.projectId, scope.workspaceId]);
    if (!row) fail(404, 'Project not found');
    const s = jsonOf(row.settings);
    const list = (Array.isArray(s.field?.recap_email) ? s.field.recap_email : []).map(x => String(x).toLowerCase());
    const next = on ? [...new Set([...list, e])] : list.filter(x => x !== e);
    s.field = { ...(s.field && typeof s.field === 'object' ? s.field : {}), recap_email: next };
    await db.run('UPDATE projects SET settings=? WHERE id=? AND workspace_id=?', [JSON.stringify(s), scope.projectId, scope.workspaceId]);
    return next;
  });
}

// Day buckets in Eastern time from COALESCE(taken_at, created_at) (comments: created_at). from/to are inclusive ET days.
export async function countsEt(scope, { from, to }) {
  const lo = photos.etDayStartUtc(from); const hi = photos.etDayStartUtc(to, 1);
  const [ph, cm] = await Promise.all([
    q(`SELECT COALESCE(taken_at, created_at) AS at, created_by AS user, kind FROM field_photos WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL
       AND COALESCE(taken_at, created_at) >= ? AND COALESCE(taken_at, created_at) < ?`, [scope.workspaceId, scope.projectId, lo, hi]),
    q('SELECT created_at AS at, author AS user FROM field_photo_comments WHERE workspace_id=? AND project_id=? AND created_at >= ? AND created_at < ?', [scope.workspaceId, scope.projectId, lo, hi]),
  ]);
  const out = new Map();
  const cell = (at, user) => { const day = dayOfEt(at); const k = `${day}|${user ?? ''}`; if (!out.has(k)) out.set(k, { day, user: user == null ? null : String(user), photos: 0, videos: 0, comments: 0 }); return out.get(k); };
  for (const r of ph) cell(r.at, r.user)[r.kind === 'video' ? 'videos' : 'photos']++;
  for (const r of cm) cell(r.at, r.user).comments++;
  return [...out.values()];
}

// ---------- pair by selection ----------
// Exactly two ids: the first is "before", the second "after" (swapped when only the first is staged "after").
export async function pairSelected(scope, { ids, job_id, title } = {}) {
  const list = [...new Set([].concat(ids ?? []).flatMap(x => String(x).split(',')).map(x => x.trim()).filter(Boolean))];
  if (list.length !== 2) fail(400, 'Pick exactly two photos to make a before/after pair.');
  const [a, b] = await Promise.all(list.map(id => photos.readPhoto(scope, id)));
  const ta = new Date(a.taken_at || 0).getTime(); const tb = new Date(b.taken_at || 0).getTime();
  const swap = a.stage === 'after' && b.stage !== 'after' ? true : (a.stage === b.stage && ta > tb); // equal stages: older = before
  return photos.createPair(scope, { job_id: job_id || undefined, before_photo_id: (swap ? b : a).id, after_photo_id: (swap ? a : b).id, title });
}

// Where an original can be served from: a file on disk, else the Drive link.
export async function originalOf(scope, id) {
  const p = await photos.readPhoto(scope, id);
  return { storage_path: await photos.storagePathOf(scope, p.id), drive_url: p.drive_url, mime: p.mime, name: p.original_name || `photo-${p.id}` };
}

// ---------- grouping ----------
function groupBy(items, keyOf, headOf) {
  const out = []; const idx = new Map();
  for (const it of items) {
    const k = keyOf(it);
    if (!idx.has(k)) { const g = { key: k, ...headOf(it), items: [] }; idx.set(k, g); out.push(g); }
    idx.get(k).items.push(it);
  }
  return out;
}
export const groupFeed = (items) => groupBy(items, i => `${i.job_id ?? 'none'}|${dayOfEt(i.taken_at)}`, i => ({ job_id: i.job_id, job_code: i.job_code, job_address: i.job_address, day: dayOfEt(i.taken_at) }));
export const groupByStage = (items) => {
  const order = photos.STAGES;
  const groups = groupBy(items, i => i.stage, i => ({ stage: i.stage }));
  groups.sort((x, y) => order.indexOf(x.stage) - order.indexOf(y.stage));
  for (const g of groups) g.days = groupBy(g.items, i => dayOfEt(i.taken_at), i => ({ day: dayOfEt(i.taken_at) }));
  return groups;
};

// ---------- Feed ----------
export async function feedView(scope, qy = {}, user = {}) {
  const view = await resolveFeedView(scope, qy.view); // r13-photos: grid / list / timeline / user / starred, remembered per login
  const filters = { tag: clean(qy.tag), user: clean(qy.user), stage: clean(qy.stage), from: clean(qy.from), to: clean(qy.to), job: clean(qy.job), q: clean(qy.q) };
  for (const k of ['from', 'to']) if (filters[k] && !DAY.test(filters[k])) filters[k] = '';
  const today = field.businessDay().date;
  const [page, tags, users, jobs, counts, recap] = await Promise.all([
    photos.listPhotos(scope, { job_id: filters.job || undefined, stage: filters.stage || undefined, tag: filters.tag || undefined, user: filters.user || undefined,
      from: filters.from || undefined, to: filters.to || undefined, q: filters.q || undefined, limit: 60, cursor: clean(qy.cursor) || undefined }),
    photos.listTags(scope), workspaceUsers(scope), field.listJobs(scope, {}),
    countsEt(scope, { from: today, to: today }), recapList(scope),
  ]);
  const nameOf = userNamer(users);
  for (const i of page.items) i.by = nameOf(i.created_by);
  const groups = view === 'user' ? groupBy(page.items, i => String(i.created_by ?? ''), i => ({ user: i.by, day: null })) : view === 'timeline' ? groupTimeline(page.items) : groupFeed(page.items);
  if (view === 'grid' || view === 'list') { // a before/after pair is shown once, in the day group that holds its after photo (else its before photo)
    const pairs = await photos.listPairs(scope);
    for (const g of groups) g.pairs = [];
    const where = (id) => groups.find(g => g.items.some(i => String(i.id) === String(id)));
    for (const pr of pairs) (where(pr.after_photo_id) || where(pr.before_photo_id))?.pairs.push(pr);
  }
  const sum = (k) => counts.reduce((a, c) => a + c[k], 0);
  return {
    view, filters, today, items: page.items, next: page.next,
    groups,
    counts: { photos: sum('photos'), videos: sum('videos'), comments: sum('comments') },
    tags, users, stages: photos.STAGES, jobs: jobs.map(j => ({ id: j.id, job_code: j.job_code, customer_name: j.customer_name })),
    recap: { on: recap.includes(clean(user.email).toLowerCase()), email: user.email || '' },
    // r13-photos: the star state of what is on the page, and the Starred list when that view is open
    views: FEED_VIEWS, view_labels: FEED_VIEW_LABELS,
    starred_jobs: [...await starredIds(scope, 'job')], starred_photos: [...await starredIds(scope, 'photo')],
    starred: view === 'starred' ? await starredView(scope) : null,
  };
}

// ---------- Photos page / job tab ----------
export async function photosView(scope, qy = {}) {
  const trash = ['1', 'true'].includes(String(qy.trash));
  const jobParam = clean(qy.job || qy.job_id);
  const filters = { stage: clean(qy.stage), tag: clean(qy.tag), q: clean(qy.q) };
  const [page, tags, jobs] = await Promise.all([
    photos.listPhotos(scope, { job_id: jobParam || undefined, stage: filters.stage || undefined, tag: filters.tag || undefined, q: filters.q || undefined, include_trash: trash ? 'only' : false, limit: 200, cursor: clean(qy.cursor) || undefined }),
    photos.listTags(scope), field.listJobs(scope, {}),
  ]);
  const job = /^\d+$/.test(jobParam) ? jobs.find(j => String(j.id) === jobParam) || null : null;
  const pairs = trash ? [] : await photos.listPairs(scope, /^\d+$/.test(jobParam) ? jobParam : undefined);
  const mapped = page.items.filter(i => i.lat != null && i.lng != null).map(i => ({ id: i.id, lat: i.lat, lng: i.lng, caption: i.caption, maps_url: `https://www.google.com/maps?q=${i.lat},${i.lng}` }));
  // r11 photos (BQ-13): the job's Camera auto-filing circle, editable with jobs.edit.
  let geofence = null; let canUpload = false;
  if (job && !trash) {
    const g = await photos.readGeofence(scope, job.id);
    const team = await import('./team.js');
    geofence = { ...g, can_edit: await team.can(scope, 'jobs.edit'), min_m: photos.MIN_GEOFENCE_M, max_m: photos.MAX_GEOFENCE_M };
    // fix-photos-camera: Add photos shows exactly when POST /api/v1/field/photos/upload would take a photo for this job
    // (jobs.view, the crew permission the Camera uses; the job is already one this user may see).
    canUpload = await team.can(scope, 'jobs.view');
  }
  return {
    trash, jobParam, job: job ? { id: job.id, job_code: job.job_code, address: job.address, customer_name: job.customer_name } : null, filters, geofence, can_upload: canUpload,
    items: page.items, next: page.next, groups: groupByStage(page.items), pairs, mapped, tags, stages: photos.STAGES,
    jobs: jobs.map(j => ({ id: j.id, job_code: j.job_code, customer_name: j.customer_name })),
  };
}

// ---------- Dashboard ----------
export async function photosPerJob(scope, limit = 10) {
  const only = await jobFilterSql(scope, 'j.id'); // r11: assigned-only roles
  const rows = await q(`SELECT j.id, j.job_code, c.name AS customer, COUNT(p.id) AS photos
    FROM field_photos p JOIN field_jobs j ON j.id=p.job_id LEFT JOIN crm_contacts c ON c.id=j.contact_id
    WHERE p.workspace_id=? AND p.project_id=? AND p.deleted_at IS NULL${only.sql} GROUP BY j.id, j.job_code, c.name ORDER BY photos DESC, j.id DESC LIMIT ?`, [scope.workspaceId, scope.projectId, ...only.args, limit]);
  return rows.map(r => ({ ...r, photos: Number(r.photos) }));
}
export async function dashboardView(scope, { now = new Date() } = {}) {
  const days = field.businessDays(14, now);
  const today = days[13];
  const from = days[0];
  const [counts, perJob, stale, progress, jobs, users] = await Promise.all([
    countsEt(scope, { from, to: today }), photosPerJob(scope, 10), photos.jobsWithoutRecentPhotos(scope, { days: 7 }).then(rows => rows.map(r => ({ ...r, last_photo_day: r.last_photo_at ? dayOfEt(r.last_photo_at) : null }))),
    field.checklistProgressByJob(scope), field.listJobs(scope, {}), workspaceUsers(scope),
  ]);
  const nameOf = userNamer(users);
  const byDay = new Map(days.map(d => [d, { day: d, photos: 0, videos: 0, comments: 0 }]));
  const byUser = new Map();
  for (const c of counts) {
    const d = byDay.get(c.day); if (d) { d.photos += c.photos; d.videos += c.videos; d.comments += c.comments; }
    const u = byUser.get(c.user ?? '') || { user: nameOf(c.user), photos: 0, videos: 0, comments: 0 };
    u.photos += c.photos; u.videos += c.videos; u.comments += c.comments; byUser.set(c.user ?? '', u);
  }
  const jobBy = new Map(jobs.map(j => [j.id, j]));
  const checklists = Object.entries(progress).map(([jobId, p]) => ({ job_id: Number(jobId), job_code: jobBy.get(Number(jobId))?.job_code || `#${jobId}`, ...p }))
    .filter(r => jobBy.has(r.job_id)).sort((a, b) => (a.done / a.total) - (b.done / b.total));
  const open = jobs.filter(j => !['Paid', 'Canceled'].includes(j.status));
  return {
    today, days: [...byDay.values()], by_user: [...byUser.values()].sort((a, b) => b.photos - a.photos), per_job: perJob, stale, checklists,
    totals: { photos: [...byDay.values()].reduce((a, d) => a + d.photos, 0), videos: [...byDay.values()].reduce((a, d) => a + d.videos, 0), comments: [...byDay.values()].reduce((a, d) => a + d.comments, 0) },
    open_jobs: open.length, open_items: checklists.reduce((a, r) => a + (r.total - r.done), 0),
  };
}

// ---- r13-photos ----
// Feed views (CC #23): grid (photo cards), list (one row per photo), timeline (by day and time), plus "by user" and
// "starred". The choice is remembered per login and project (field_user_prefs 'feed_view'): opening the Feed with no
// ?view= shows the last one picked. The old names still work (cards = grid, compact = list).
// Starred (CC #7): a login stars jobs and photos (field_stars); the Starred view lists them, newest star first. Only
// jobs and photos this login may still see are listed (assigned-only roles; trashed photos are left out).
export const FEED_VIEWS = ['grid', 'list', 'timeline', 'user', 'starred'];
export const FEED_VIEW_LABELS = { grid: 'Grid', list: 'List', timeline: 'Timeline', user: 'By user', starred: 'Starred' };
export const LEGACY_VIEWS = { cards: 'grid', compact: 'list' };
export const STAR_KINDS = ['job', 'photo'];
export const normView = v => { const s = String(v ?? '').trim().toLowerCase(); return LEGACY_VIEWS[s] || (FEED_VIEWS.includes(s) ? s : ''); };
export async function getPref(scope, key) {
  if (!scope.userId) return null;
  const r = await one('SELECT value FROM field_user_prefs WHERE workspace_id=? AND project_id=? AND user_id=? AND pref_key=?', [scope.workspaceId, scope.projectId, scope.userId, key]);
  return r ? r.value : null;
}
export async function setPref(scope, key, value) {
  if (!scope.userId) return;
  await q('INSERT INTO field_user_prefs (workspace_id, project_id, user_id, pref_key, value) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE value=VALUES(value), updated_at=CURRENT_TIMESTAMP(3)',
    [scope.workspaceId, scope.projectId, scope.userId, String(key).slice(0, 40), String(value).slice(0, 255)]);
}
// The view to show: ?view= (remembered when it differs from the saved one), else the saved one, else grid.
export async function resolveFeedView(scope, asked) {
  const want = normView(asked);
  const saved = normView(await getPref(scope, 'feed_view'));
  if (want) { if (want !== saved) await setPref(scope, 'feed_view', want); return want; }
  return saved || 'grid';
}
// Star or unstar. on: true/false (default true). The job or photo must be one this login may see (404 otherwise).
export async function setStar(scope, { kind, id, on = true } = {}) {
  const k = String(kind || '');
  if (!STAR_KINDS.includes(k)) fail(400, "Star a 'job' or a 'photo'.");
  if (!scope.userId) fail(400, 'Sign in to star.');
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) fail(400, 'Pick a job or photo.');
  if (k === 'photo') await photos.readPhoto(scope, n); // 404 for a photo this login may not see
  else {
    const job = await one('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [n, scope.workspaceId, scope.projectId]);
    if (!job) fail(404, 'Job not found');
    const { requireJobAccess } = await import('./job-access.js');
    await requireJobAccess(scope, job.id);
  }
  const yes = !(on === false || ['0', 'false', 'off', 'no'].includes(String(on).toLowerCase()));
  if (yes) await q('INSERT IGNORE INTO field_stars (workspace_id, project_id, user_id, kind, ref_id) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, scope.userId, k, n]);
  else await q('DELETE FROM field_stars WHERE workspace_id=? AND project_id=? AND user_id=? AND kind=? AND ref_id=?', [scope.workspaceId, scope.projectId, scope.userId, k, n]);
  return { kind: k, id: n, starred: yes };
}
export async function starredIds(scope, kind) {
  if (!scope.userId) return new Set();
  const rows = await q('SELECT ref_id FROM field_stars WHERE workspace_id=? AND project_id=? AND user_id=? AND kind=?', [scope.workspaceId, scope.projectId, scope.userId, kind]);
  return new Set(rows.map(r => Number(r.ref_id)));
}
export async function starredView(scope) {
  if (!scope.userId) return { jobs: [], photos: [] };
  const only = await jobFilterSql(scope, 'j.id');
  const jobs = await q(`SELECT j.id, j.job_code, j.address, j.status, c.name AS customer_name, s.created_at AS starred_at,
      (SELECT COUNT(*) FROM field_photos p WHERE p.job_id=j.id AND p.deleted_at IS NULL) AS photos
    FROM field_stars s JOIN field_jobs j ON j.id=s.ref_id AND j.workspace_id=s.workspace_id AND j.project_id=s.project_id LEFT JOIN crm_contacts c ON c.id=j.contact_id
    WHERE s.workspace_id=? AND s.project_id=? AND s.user_id=? AND s.kind='job'${only.sql} ORDER BY s.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId, scope.userId, ...only.args]);
  const pf = await (await import('./job-access.js')).photoFilterSql(scope, 'p');
  const ph = await q(`SELECT p.id, p.job_id, p.stage, p.caption, p.kind, p.taken_at, (p.thumb IS NOT NULL) AS has_thumb, p.project_id, j.job_code
    FROM field_stars s JOIN field_photos p ON p.id=s.ref_id AND p.workspace_id=s.workspace_id AND p.project_id=s.project_id LEFT JOIN field_jobs j ON j.id=p.job_id
    WHERE s.workspace_id=? AND s.project_id=? AND s.user_id=? AND s.kind='photo' AND p.deleted_at IS NULL${pf.sql} ORDER BY s.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId, scope.userId, ...pf.args]);
  return {
    jobs: jobs.map(j => ({ ...j, id: Number(j.id), photos: Number(j.photos) })),
    photos: ph.map(p => ({ ...p, id: Number(p.id), has_thumb: !!Number(p.has_thumb), thumb_url: `/api/v1/field/photos/${p.id}/thumb?project=${p.project_id}` })),
  };
}
// Timeline: the page's photos by Eastern day, newest first, each with its Eastern time of day.
const TIME_ET = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false });
export function groupTimeline(items) {
  const groups = groupBy(items, i => dayOfEt(i.taken_at), i => ({ day: dayOfEt(i.taken_at) }));
  for (const g of groups) for (const i of g.items) { const t = i.taken_at ? new Date(i.taken_at) : null; i.time_et = t && !Number.isNaN(t.getTime()) ? TIME_ET.format(t).replace(/^24/, '00') : ''; }
  return groups;
}
// ---- end r13-photos ----
