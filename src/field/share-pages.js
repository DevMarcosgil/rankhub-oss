// src/field/share-pages.js
// Everything the public share pages, widgets and report pages read (lane 5). Table level on top of src/field/share.js
// and src/field/photo-reports.js; no HTTP here. Public output never carries a street address (city only) and never
// names a job that has no live link: every reader starts from a link / report token, never from a job id.
import fs from 'node:fs';
import { cityOf } from './address.js';
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';
import { addComment, readThumb } from './photos.js';
import { ZIP_MAX_BYTES } from './zip.js';
import { MAX_FILE, MAX_THUMB } from './photo-ingest.js';
import { stripMetadata } from './exif-strip.js';
import { photoFilterSql } from './job-access.js'; // r11 photos: assigned-only roles in the internal pickers

const TZ = 'America/New_York';
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
export const dayOf = (d) => (d ? dayFmt.format(new Date(d)) : '');
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const prettyDay = (day) => { const [y, m, d] = day.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }); };

// "123 Main St, Richmond, KY 40475" -> "Richmond". Street-only or unparseable -> ''. Never returns the street.
// The shared parser (src/field/address.js, live check 10/12).
export { cityOf };

const PHOTO_COLS = 'p.id, p.caption, p.stage, p.kind, p.taken_at, p.job_id, p.bytes';
const idsSql = ids => ids.map(() => '?').join(',');

// The photos a link shows, oldest first. gallery = its fixed ids; showcase = its curated ids, else the whole job; timeline
// and guest = the whole job (live), or the ids when the link has no job. Trashed photos never show.
export async function linkPhotos(link) {
  if (!link) return [];
  const ids = link.photo_ids || [];
  const base = 'FROM field_photos p WHERE p.workspace_id=? AND p.project_id=? AND p.deleted_at IS NULL';
  const useIds = link.kind === 'gallery' || (link.kind === 'showcase' && ids.length) || !link.job_id;
  if (useIds) {
    if (!ids.length) return [];
    return q(`SELECT ${PHOTO_COLS} ${base} AND p.id IN (${idsSql(ids)}) ORDER BY p.taken_at, p.id`, [link.workspace_id, link.project_id, ...ids]);
  }
  return q(`SELECT ${PHOTO_COLS} ${base} AND p.job_id=? ORDER BY p.taken_at, p.id LIMIT 1000`, [link.workspace_id, link.project_id, link.job_id]);
}
export async function linkHasPhoto(link, id) {
  const n = Number(id);
  return !!n && (await linkPhotos(link)).some(p => p.id === n);
}

export async function brandOf(workspaceId) {
  const w = await one('SELECT name FROM workspaces WHERE id=?', [workspaceId]);
  return w?.name || 'Our team';
}
// Job facts safe for a public page: code, type, status, city, dates. No address, no customer, no money.
export async function publicJob(workspaceId, projectId, jobId) {
  if (!jobId) return null;
  const j = await one('SELECT job_code, type, status, address, date_build_start, date_build_end, date_completed FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [jobId, workspaceId, projectId]);
  if (!j) return null;
  const d = v => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
  return { job_code: j.job_code, type: j.type || '', status: j.status || '', city: cityOf(j.address), started: d(j.date_build_start), finished: d(j.date_completed || j.date_build_end) };
}

export const prefixOf = (kind) => (kind === 'showcase' ? 's' : 'g');

function shape(prefix, token, p) {
  return { id: p.id, caption: p.caption || '', stage: p.stage, kind: p.kind, taken_at: p.taken_at, day: dayOf(p.taken_at),
    thumb_url: `/${prefix}/${token}/thumb/${p.id}`, download_url: `/${prefix}/${token}/download/${p.id}` };
}
export const groupByDay = (photos) => {
  const out = [];
  for (const p of photos) {
    const day = p.day || dayOf(p.taken_at);
    let g = out[out.length - 1];
    if (!g || g.day !== day) { g = { day, label: day ? prettyDay(day) : 'No date', photos: [] }; out.push(g); }
    g.photos.push(p);
  }
  return out;
};

async function commentsFor(link, ids) {
  if (!ids.length) return {};
  const rows = await q(`SELECT photo_id, author, body, created_at FROM field_photo_comments WHERE workspace_id=? AND project_id=? AND author NOT REGEXP '^[0-9]+$' AND photo_id IN (${idsSql(ids)}) ORDER BY id LIMIT 2000`, [link.workspace_id, link.project_id, ...ids]);
  const by = {};
  for (const r of rows) (by[r.photo_id] ||= []).push({ author: r.author, body: r.body, created_at: r.created_at });
  return by;
}

// Before/after pairs whose two photos are both visible on this link.
async function pairsFor(link, photos, prefix = prefixOf(link.kind), token = link.token) {
  if (!link.job_id) return [];
  const by = new Map(photos.map(p => [p.id, p]));
  const rows = await q('SELECT id, before_photo_id, after_photo_id, title FROM field_photo_pairs WHERE workspace_id=? AND project_id=? AND job_id=? ORDER BY id', [link.workspace_id, link.project_id, link.job_id]);
  return rows.filter(r => by.has(r.before_photo_id) && by.has(r.after_photo_id)).map(r => ({
    id: r.id, title: r.title || '', before: shape(prefix, token, by.get(r.before_photo_id)), after: shape(prefix, token, by.get(r.after_photo_id)),
  }));
}

// The model every public link page (and its JSON, and the widgets) is drawn from.
export async function viewOfLink(link) {
  const prefix = prefixOf(link.kind);
  const rows = await linkPhotos(link);
  const photos = rows.map(p => shape(prefix, link.token, p));
  const [brand, job, pairs] = await Promise.all([brandOf(link.workspace_id), publicJob(link.workspace_id, link.project_id, link.job_id), pairsFor(link, rows)]);
  const comments = link.kind !== 'showcase' && link.allow_comment ? await commentsFor(link, photos.map(p => p.id)) : {};
  for (const p of photos) p.comments = comments[p.id] || [];
  const paired = new Set(pairs.flatMap(p => [p.before.id, p.after.id]));
  const cover = photos.find(p => p.stage === 'after' && p.kind === 'photo') || photos.find(p => p.kind === 'photo') || photos[0] || null;
  return {
    kind: link.kind, token: link.token, prefix, title: link.title || (job?.city ? `Project in ${job.city}` : 'Project photos'), brand,
    job: job ? { type: job.type, status: job.status, city: job.city, started: job.started, finished: job.finished } : null,
    allow_upload: !!link.allow_upload && link.kind === 'guest' && !!link.job_id, allow_comment: !!link.allow_comment && link.kind !== 'showcase',
    download_parts: link.kind === 'showcase' ? 0 : galleryParts(rows).length,
    photos, pairs, singles: photos.filter(p => !paired.has(p.id)), days: groupByDay(photos), cover, count: photos.length, updated_at: new Date().toISOString(),
  };
}

// Published showcases for /showcase: a showcase link that is not revoked and not expired. One card each.
export async function listPublishedShowcases(workspaceId, { limit = 60 } = {}) {
  const links = (await q('SELECT * FROM field_share_links WHERE workspace_id=? AND kind=\'showcase\' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW()) ORDER BY id DESC LIMIT ?', [Number(workspaceId), Math.min(200, limit)]))
    .map(r => ({ ...r, photo_ids: parseIds(r.photo_ids) }));
  const cards = [];
  for (const link of links) {
    const v = await viewOfLink(link);
    if (!v.count) continue;
    cards.push({ token: link.token, title: v.title, brand: v.brand, city: v.job?.city || '', count: v.count, cover: v.cover ? v.cover.thumb_url : null, pairs: v.pairs.length });
  }
  return cards;
}
function parseIds(v) { if (v == null) return null; if (Array.isArray(v)) return v; try { return JSON.parse(v); } catch { return null; } }

// City-level pins for the map widget: the cities of the workspace project's published showcases. No street, no job code.
export async function cityPins(link) {
  const rows = await q('SELECT l.job_id, j.address FROM field_share_links l JOIN field_jobs j ON j.id=l.job_id WHERE l.workspace_id=? AND l.project_id=? AND l.kind=\'showcase\' AND l.revoked_at IS NULL AND (l.expires_at IS NULL OR l.expires_at > NOW())', [link.workspace_id, link.project_id]);
  const by = new Map();
  for (const r of rows) { const c = cityOf(r.address); if (c) by.set(c, (by.get(c) || 0) + 1); }
  const own = link.job_id ? (await publicJob(link.workspace_id, link.project_id, link.job_id))?.city : '';
  if (own && !by.has(own)) by.set(own, 1);
  return [...by].map(([city, jobs]) => ({ city, jobs })).sort((a, b) => b.jobs - a.jobs || a.city.localeCompare(b.city));
}

export async function guestComment(link, { photo_id, author, body } = {}) {
  if (!link.allow_comment || link.kind === 'showcase') fail(403, 'Comments are turned off on this link.');
  body = String(body ?? '').trim().slice(0, 500);
  const name = String(author ?? '').trim().slice(0, 120);
  if (!name) fail(400, 'Your name is required');
  if (/^\d+$/.test(name)) fail(400, 'Your name is required');
  if (!await linkHasPhoto(link, photo_id)) fail(404, 'Photo not found');
  const c = await addComment({ workspaceId: link.workspace_id, projectId: link.project_id, userId: null }, { photo_id, author: name, body });
  return { id: c.id, author: c.author, body: c.body, created_at: c.created_at };
}

// A photo's thumb for a link, or null. Only photos the link shows.
export async function thumbForLink(link, id) {
  if (!link || !await linkHasPhoto(link, id)) return null;
  const t = await readThumb({ workspaceId: link.workspace_id, projectId: link.project_id }, id).catch(() => null);
  if (!t) return null;
  const clean = stripMetadata(t.buffer); // thumbs are made on the phone, but a client could send one with EXIF
  return clean ? { ...t, buffer: clean } : null;
}
// Download: the stored original when its file is still on disk (before the Drive mirror removes it), else the thumb.
// Originals go out with every EXIF/XMP/IPTC block removed (GPS = the customer's street address) and only Orientation kept.
// A type that cannot be cleaned (HEIC/HEIF, video, a damaged file) is never sent as is: the preview goes out instead.
export async function downloadForLink(link, id) {
  if (!link || !await linkHasPhoto(link, id)) return null;
  return downloadVisiblePhoto(link, id);
}

async function downloadVisiblePhoto(link, id) {
  const liveJob = link.job_id && (link.kind === 'timeline' || link.kind === 'guest');
  const row = await one('SELECT storage_path, mime, original_name, kind FROM field_photos WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL' + (liveJob ? ' AND job_id=?' : ''),
    [Number(id), link.workspace_id, link.project_id, ...(liveJob ? [link.job_id] : [])]);
  if (!row) return null;
  const mime = String(row.mime || '').toLowerCase();
  if (row.storage_path && fs.existsSync(row.storage_path) && /^image\/(jpe?g|png|webp|gif)$/.test(mime)) {
    const clean = stripMetadata(await fs.promises.readFile(row.storage_path).catch(() => null));
    if (clean) {
      const ext = row.storage_path.split('.').pop();
      return { buffer: clean, mime: row.mime, name: safeName(row.original_name || `photo-${id}.${ext}`), original: true };
    }
  }
  const t = await readThumb({ workspaceId: link.workspace_id, projectId: link.project_id }, id).catch(() => null);
  const clean = t && stripMetadata(t.buffer);
  return clean ? { buffer: clean, mime: t.mime, name: `photo-${id}-preview.jpg`, original: false } : null;
}
// Reserve room for ZIP headers and for a thumbnail when the original is smaller or no longer local.
export function galleryParts(photos, limit = ZIP_MAX_BYTES) {
  const parts = [];
  let bytes = 0;
  for (const photo of photos) {
    const original = photo.kind === 'video' ? 0 : Number(photo.bytes) || MAX_FILE;
    const estimate = Math.max(original, MAX_THUMB) + 1024;
    if (!parts.length || bytes + estimate > limit) { parts.push([]); bytes = 0; }
    parts[parts.length - 1].push(photo);
    bytes += estimate;
  }
  return parts;
}
// The authorized snapshot comes from linkPhotos. Read one file at a time and use the same cleaned bytes as a single download.
export async function* galleryEntries(link, photos) {
  const extensions = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
  const missing = [];
  for (const photo of photos) {
    const file = await downloadVisiblePhoto(link, photo.id);
    if (!file) { missing.push(photo.id); continue; }
    const ext = extensions[file.mime] || 'jpg';
    yield { name: 'photo-' + photo.id + (file.original ? '' : '-preview') + '.' + ext, data: file.buffer, when: new Date(photo.taken_at) };
  }
  if (missing.length) yield { name: 'unavailable.txt', data: Buffer.from('No downloadable preview for photo IDs: ' + missing.join(', ') + '\n') };
}
const safeName = (n) => String(n).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || 'photo';

// ---------- reports ----------
export const REPORT_LABEL = { photo_report: 'Photo Report', daily_log: 'Daily Log', progress_recap: 'Progress Recap', walkthrough: 'Walkthrough Note' };

export async function reportView(report) {
  const ids = report.photo_ids || [];
  let rows = [];
  if (ids.length) {
    rows = await q(`SELECT ${PHOTO_COLS} FROM field_photos p WHERE p.workspace_id=? AND p.project_id=? AND p.deleted_at IS NULL AND p.id IN (${idsSql(ids)})`, [report.workspace_id, report.project_id, ...ids]);
    const by = new Map(rows.map(r => [r.id, r]));
    rows = ids.map(i => by.get(i)).filter(Boolean); // the report's own order
  }
  const photos = rows.map(p => shape('r', report.public_token, p));
  const [brand, job, pairs] = await Promise.all([brandOf(report.workspace_id), publicJob(report.workspace_id, report.project_id, report.job_id), pairsFor(report, rows, 'r', report.public_token)]);
  return {
    kind: report.kind, label: REPORT_LABEL[report.kind] || 'Report', title: report.title, for_date: report.for_date ? dayOf(report.for_date instanceof Date ? report.for_date : `${String(report.for_date).slice(0, 10)}T12:00:00Z`) : null,
    body_md: report.body_md || '', body_html: mdHtml(report.body_md), brand, job, photos, pairs, days: report.kind === 'progress_recap' ? groupByDay(photos) : null, token: report.public_token, count: photos.length,
  };
}
export async function reportHasPhoto(report, id) {
  const n = Number(id);
  return !!n && (report.photo_ids || []).includes(n) && !!(await one('SELECT id FROM field_photos WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [n, report.workspace_id, report.project_id]));
}
// Same rule as thumbForLink (PR #101 review): a public report thumb goes out with its metadata stripped, or not at all.
export async function thumbForReport(report, id) {
  if (!report || !await reportHasPhoto(report, id)) return null;
  const t = await readThumb({ workspaceId: report.workspace_id, projectId: report.project_id }, id).catch(() => null);
  if (!t) return null;
  const clean = stripMetadata(t.buffer);
  return clean ? { ...t, buffer: clean } : null;
}

// Small safe markdown: # / ## / ### headings, "- " lists, **bold**, paragraphs and line breaks. Everything escaped first.
export function mdHtml(md) {
  const text = String(md ?? '').replace(/\r\n?/g, '\n').trim();
  if (!text) return '';
  const inline = s => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  const out = [];
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split('\n');
    let para = []; let list = [];
    const flushPara = () => { if (para.length) { out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; } };
    const flushList = () => { if (list.length) { out.push(`<ul>${list.map(i => `<li>${inline(i)}</li>`).join('')}</ul>`); list = []; } };
    for (const line of lines) {
      const h = line.match(/^(#{1,3})\s+(.*)$/);
      const li = line.match(/^\s*[-*]\s+(.*)$/);
      if (h) { flushPara(); flushList(); out.push(`<h${h[1].length + 1}>${inline(h[2])}</h${h[1].length + 1}>`); }
      else if (li) { flushPara(); list.push(li[1]); }
      else { flushList(); if (line.trim()) para.push(line); }
    }
    flushPara(); flushList();
  }
  return out.join('\n');
}

// A Daily Log's body from its two answers.
export const dailyLogBody = ({ work_done, next_steps } = {}) => `## Work done\n${String(work_done ?? '').trim()}\n\n## Next steps\n${String(next_steps ?? '').trim()}`;

// ---------- widgets ----------
const BS = String.fromCharCode(92);
const safeJson = (v) => JSON.stringify(v).replace(/</g, BS + 'u003c').replace(new RegExp(String.fromCharCode(0x2028), 'g'), BS + 'u2028').replace(new RegExp(String.fromCharCode(0x2029), 'g'), BS + 'u2029');
const WIDGET_BOX = 'var box=document.createElement("div");box.className="rh-widget";';
const WIDGET_CSS = '.rh-widget{--rh-ink:#17191e;--rh-muted:#737985;--rh-line:#e3e5e9;--rh-surface:#fff;--rh-accent:#0f6b5c;font:14px/1.45 system-ui,sans-serif;color:var(--rh-ink)}'
  + '.rh-widget h3{margin:0 0 8px;font-size:16px}.rh-widget .rh-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:8px}'
  + '.rh-widget figure{margin:0;background:var(--rh-surface);border:1px solid var(--rh-line);border-radius:6px;overflow:hidden}.rh-widget img{display:block;width:100%;aspect-ratio:4/3;object-fit:cover}'
  + '.rh-widget figcaption{padding:4px 8px;font-size:12px;color:var(--rh-muted)}.rh-widget a{color:var(--rh-accent)}.rh-widget ul{margin:0;padding-left:18px}';
function widgetShell(body) {
  return `(function(){try{var s=document.currentScript;var d=${body};${WIDGET_BOX}`
    + `var st=document.createElement("style");st.textContent=${safeJson(WIDGET_CSS)};box.appendChild(st);`
    + 'var host=document.getElementById(d.target)||null;'
    + 'var root=document.createElement("div");box.appendChild(root);d.render(root);'
    + 'if(host){host.appendChild(box)}else if(s&&s.parentNode){s.parentNode.insertBefore(box,s.nextSibling)}else{document.body.appendChild(box)}'
    + '}catch(e){if(window.console)console.warn("RankHub widget",e)}})();';
}
export function galleryWidgetJs(origin, view) {
  const data = { target: 'rankhub-gallery', title: view.title, link: `${origin}/${view.prefix}/${view.token}`, photos: view.photos.filter(p => p.kind === 'photo').slice(0, 60).map(p => ({ src: origin + p.thumb_url, caption: p.caption })) };
  return widgetShell(`${safeJson(data)};d.render=function(root){var h=document.createElement("h3");h.textContent=d.title;root.appendChild(h);var g=document.createElement("div");g.className="rh-grid";`
    + 'd.photos.forEach(function(p){var f=document.createElement("figure");var i=document.createElement("img");i.loading="lazy";i.alt=p.caption||d.title;i.src=p.src;f.appendChild(i);if(p.caption){var c=document.createElement("figcaption");c.textContent=p.caption;f.appendChild(c)}g.appendChild(f)});'
    + 'root.appendChild(g);var a=document.createElement("a");a.href=d.link;a.textContent="See the full project";a.target="_blank";a.rel="noopener";root.appendChild(a)}');
}
export function mapWidgetJs(origin, pins, title) {
  const data = { target: 'rankhub-map', title: title || 'Where we work', pins: pins.map(p => ({ city: p.city, jobs: p.jobs })), origin };
  return widgetShell(`${safeJson(data)};d.render=function(root){var h=document.createElement("h3");h.textContent=d.title;root.appendChild(h);var u=document.createElement("ul");`
    + 'd.pins.forEach(function(p){var l=document.createElement("li");var a=document.createElement("a");a.href="https://www.google.com/maps/search/?api=1&query="+encodeURIComponent(p.city);a.target="_blank";a.rel="noopener";a.textContent=p.city;l.appendChild(a);l.appendChild(document.createTextNode(" ("+p.jobs+" project"+(p.jobs===1?"":"s")+")"));u.appendChild(l)});'
    + 'root.appendChild(u);if(!d.pins.length){root.appendChild(document.createTextNode("No projects to show yet."))}}');
}
export const loaderJs = (origin, file) => `(function(){var s=document.currentScript;var t=s&&s.getAttribute("data-token");if(!t)return;var n=document.createElement("script");n.src=${safeJson(`${origin}/widgets/${file}`)}.replace(/$/,"?token="+encodeURIComponent(t));if(s&&s.parentNode)s.parentNode.insertBefore(n,s.nextSibling)})();`;

// ---------- internal pickers ----------
// r11 photos: both pickers honour assigned-only roles (photoFilterSql: photos on the login's jobs + its own unfiled ones).
export async function jobPhotos(scope, jobId, { limit = 200 } = {}) {
  if (!jobId) return [];
  const only = await photoFilterSql(scope, 'p');
  return q(`SELECT p.id, p.caption, p.stage, p.kind, p.taken_at, p.revision FROM field_photos p WHERE p.workspace_id=? AND p.project_id=? AND p.job_id=? AND p.deleted_at IS NULL${only.sql} ORDER BY p.taken_at, p.id LIMIT ?`, [scope.workspaceId, scope.projectId, Number(jobId), ...only.args, limit]);
}
export async function photosByIds(scope, ids) {
  if (!ids.length) return [];
  const only = await photoFilterSql(scope, 'p');
  return q(`SELECT p.id, p.caption, p.stage, p.kind, p.taken_at, p.revision, p.job_id FROM field_photos p WHERE p.workspace_id=? AND p.project_id=? AND p.id IN (${idsSql(ids)})${only.sql}`, [scope.workspaceId, scope.projectId, ...ids, ...only.args]);
}
