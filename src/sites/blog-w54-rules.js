// Pure rules for the W5.4 blog features: reader comments, author profiles, CSV import and export, table of contents, layout choices,
// auto-save. No database, no network. Post bodies stay in the blog's plain-text markup (src/sites/blog-rules.js), which can never
// carry markup of its own: whatever a CSV or a reader brings in is either that text or escaped when drawn.
import * as R from './rules.js';
import { bad, esc } from './rules.js';
import { parseCsv, csvCell } from '../util/csv.js';
import { cleanPost, summarize } from './blog-rules.js';

// ---------------- comments (D-A4-060) ----------------
export const COMMENT_STATUSES = ['pending', 'approved', 'spam'];
export const COMMENT_MAX = 2000;
// A public comment: a name and some text, nothing else. A filled hidden field is a bot; more than two web addresses is spam.
export function cleanComment(input) {
  const honeypot = String(input?.website ?? input?.url ?? '').trim() !== '';
  const name = R.text(input?.author_name ?? input?.name, { max: 80, min: 1, label: 'Name' });
  const body = R.text(input?.body, { max: COMMENT_MAX, min: 2, label: 'Comment', multiline: true });
  const links = (body.match(/https?:\/\/|www\./gi) || []).length;
  return { honeypot, name, body, spam: links > 2 || /<\s*\/?\s*(a|script|iframe|img)\b/i.test(body) };
}
// Top-level comments with their replies one level down. A reply to a reply attaches to the top-level comment.
export function commentTree(rows) {
  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  const top = []; const kids = new Map();
  for (const r of rows) {
    let pid = r.parent_id == null ? null : Number(r.parent_id);
    while (pid != null && byId.get(pid)?.parent_id != null) pid = Number(byId.get(pid).parent_id);
    if (pid == null || !byId.has(pid)) top.push(r); else { if (!kids.has(pid)) kids.set(pid, []); kids.get(pid).push(r); }
  }
  return top.map((c) => ({ ...c, replies: kids.get(Number(c.id)) || [] }));
}
export function commentsHtml(tree, { base = '', postSlug = '', open = true, notice = '' } = {}) {
  const when = (d) => (d ? new Date(d).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }) : '');
  const one = (c, cls = '') => `<li class="cmt${cls}" id="c${Number(c.id)}"><p class="cmt-by"><strong>${esc(c.author_name)}</strong>${Number(c.is_staff) ? ' <span class="muted">(site team)</span>' : ''} <span class="muted">${esc(when(c.created_at))}</span></p><p>${esc(c.body).replace(/\n/g, '<br>')}</p></li>`;
  const list = tree.length ? `<ol class="cmts">${tree.map((c) => `${one(c)}${c.replies.length ? `<li><ol class="cmts replies">${c.replies.map((x) => one(x, ' reply')).join('')}</ol></li>` : ''}`).join('')}</ol>` : '<p class="muted">No comments yet.</p>';
  const form = open ? `<form method="post" action="${esc(base)}/_comment" class="cmt-form"><input type="hidden" name="post" value="${esc(postSlug)}"><label>Name<input name="author_name" required maxlength="80" autocomplete="name"></label><label>Comment<textarea name="body" required minlength="2" maxlength="${COMMENT_MAX}" rows="4"></textarea></label><div class="hp" aria-hidden="true"><label>Leave empty<input name="website" tabindex="-1" autocomplete="off"></label></div><button class="btn btn-solid" type="submit">Post comment</button><p class="muted">Comments are read by the site team before they show.</p></form>` : '';
  return `<section class="comments" id="comments" aria-label="Comments"><h2>Comments (${tree.length + tree.reduce((a, c) => a + c.replies.length, 0)})</h2>${notice ? `<p role="status"><strong>${esc(notice)}</strong></p>` : ''}${list}${form}</section>`;
}

// ---------------- author profiles (D-A4-061) ----------------
export function cleanAuthor(input) {
  const name = R.text(input.name, { max: 80, min: 1, label: 'Author name' });
  const links = (Array.isArray(input.links) ? input.links : String(input.links || '').split('\n').filter(Boolean).map((l) => { const [label, ...u] = l.split('|'); return { label, url: u.join('|') }; })).slice(0, 5)
    .map((l) => ({ label: R.text(l.label, { max: 30, min: 1, label: 'Link label' }), url: R.href(l.url, { label: 'Link address', shortcuts: false, httpsOnly: true }) })).filter((l) => l.url);
  const photo = R.mediaUrl(input.photo_url, { label: 'Photo' });
  const alt = R.text(input.photo_alt, { max: 160, label: 'Photo description' });
  if (photo && !alt) bad('Describe the photo for screen readers');
  return { slug: R.slugOf(input.slug || name, { max: 60, label: 'Author address' }), name, bio: R.text(input.bio, { max: 600, label: 'Bio', multiline: true }), photo_url: photo, photo_alt: alt, links };
}
export function authorHtml(a, base = '') {
  if (!a) return '';
  const links = (() => { try { return JSON.parse(a.links || '[]'); } catch { return []; } })();
  return `<aside class="author-box">${a.photo_url ? `<img src="${esc(a.photo_url)}" alt="${esc(a.photo_alt)}" width="96" height="96" loading="lazy">` : ''}<div><h2><a href="${esc(base)}/blog/author/${esc(a.slug)}">${esc(a.name)}</a></h2>${a.bio ? `<p>${esc(a.bio).replace(/\n/g, '<br>')}</p>` : ''}${links.length ? `<p>${links.map((l) => `<a href="${esc(l.url)}" rel="noopener nofollow" target="_blank">${esc(l.label)}</a>`).join(' · ')}</p>` : ''}</div></aside>`;
}

// ---------------- table of contents (D-A4-063) ----------------
export function tocOf(body) {
  const seen = new Map(); const out = [];
  for (const raw of String(body || '').replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const m = /^(#{2,3})\s+(.{1,200})$/.exec(raw.trim());
    if (!m) continue;
    const text = m[2].replace(/\*\*/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim();
    let id = R.slugOf(text, { max: 50, allowEmpty: true }) || 'section';
    const n = (seen.get(id) || 0) + 1; seen.set(id, n); if (n > 1) id = `${id}-${n}`;
    out.push({ level: m[1].length, text, id });
  }
  return out;
}
export const tocHtml = (toc) => (toc.length >= 2 ? `<nav class="toc" aria-label="Contents"><strong>Contents</strong><ol>${toc.map((t) => `<li class="l${t.level}"><a href="#${esc(t.id)}">${esc(t.text)}</a></li>`).join('')}</ol></nav>` : '');
// The same body, with an id on every heading so the contents links land.
export function addHeadingIds(html, toc) {
  let i = 0;
  return String(html).replace(/<h([23])>/g, (m, lv) => (toc[i] && String(toc[i].level) === lv ? `<h${lv} id="${esc(toc[i++].id)}">` : m));
}

// ---------------- blog layout (D-A4-063) ----------------
export const BLOG_TEMPLATES = { list: 'List: one post under another', grid: 'Grid: cards side by side', magazine: 'Magazine: a large first post, then cards' };
export function cleanBlogLayout(raw) {
  const b = raw && typeof raw === 'object' ? raw : {};
  return {
    template: R.pick(b.template, Object.keys(BLOG_TEMPLATES), 'list', 'Blog template'),
    toc: R.flag(b.toc), search: R.flag(b.search), cat_nav: R.pick(b.cat_nav, ['top', 'none'], 'top', 'Category navigation'),
    comments: R.flag(b.comments), subscribe: R.flag(b.subscribe), author_box: b.author_box === undefined ? true : R.flag(b.author_box), related: R.flag(b.related),
  };
}
export const searchTerm = (v) => String(v ?? '').replace(/[%_\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);

// ---------------- CSV import and export (D-A4-059) ----------------
export const CSV_MAX_ROWS = 200;
export const CSV_MAX_BYTES = 1000000;
const HEAD = { title: 'title', slug: 'slug', body: 'body', content: 'body', text: 'body', excerpt: 'excerpt', summary: 'excerpt', description: 'excerpt', author: 'author_name', author_name: 'author_name', category: 'category', image: 'image_url', image_url: 'image_url', cover: 'image_url', publish_at: 'publish_at', date: 'publish_at', scheduled_at: 'publish_at', canonical: 'canonical_url', canonical_url: 'canonical_url', meta_title: 'meta_title', meta_description: 'meta_description' };
export const CSV_TEMPLATE = 'title,slug,body,excerpt,author,category,image_url,publish_at,meta_title,meta_description\n';
// Rows become post candidates. Nothing is written here: the caller shows the preview, then saves the valid rows.
// A row with a date in the future is marked to be scheduled (an owner or admin decides when it is saved); every other row is a draft.
export function postsFromCsv(text, { maxRows = CSV_MAX_ROWS, now = Date.now() } = {}) {
  let rows;
  try { rows = parseCsv(String(text ?? '').replace(/^﻿/, ''), { maxBytes: CSV_MAX_BYTES }); } catch (e) { return bad(e.message || 'That is not a CSV file'); }
  if (rows.length < 2) bad('The file needs a header row and at least one post');
  const map = rows[0].map((h) => HEAD[String(h).trim().toLowerCase().replace(/[\s-]+/g, '_')] || '');
  if (!map.includes('title')) bad('The first row must name a "title" column. Use the template.');
  if (rows.length - 1 > maxRows) bad(`Use up to ${maxRows} posts per file`);
  const slugs = new Set();
  return rows.slice(1).map((cells, i) => {
    const raw = {}; map.forEach((k, ci) => { if (k && cells[ci] !== undefined) raw[k] = cells[ci]; });
    const line = i + 2;
    try {
      const when = raw.publish_at ? Date.parse(String(raw.publish_at)) : NaN;
      const future = Number.isFinite(when) && when > now;
      const post = cleanPost({ ...raw, status: future ? 'scheduled' : 'draft', publish_at: future ? raw.publish_at : '' });
      if (!post.body) bad('The post has no text');
      let slug = post.slug; let n = 1;
      while (slugs.has(slug)) { n += 1; slug = `${post.slug.slice(0, 72)}-${n}`; }
      slugs.add(slug);
      return { line, ok: true, post: { ...post, slug, excerpt: post.excerpt || summarize(post.body) }, category: String(raw.category || '').trim().slice(0, 80), schedule: future };
    } catch (e) { if (!e.crm) throw e; return { line, ok: false, error: e.message, title: String(raw.title || '').slice(0, 60) }; }
  });
}
// Posts to CSV for download. Every cell goes through the shared formula guard (src/util/csv.js), so a title starting with = + - or @ opens as text.
export function postsToCsv(rows) {
  const head = ['title', 'slug', 'status', 'publish_at', 'author', 'category', 'excerpt', 'body'];
  const line = (r) => [r.title, r.slug, r.status, r.publish_at ? new Date(r.publish_at).toISOString() : '', r.author_name, r.category_name || '', r.excerpt, r.body].map(csvCell).join(',');
  return [head.join(','), ...rows.map(line)].join('\r\n');
}

// ---------------- auto-save (D-A4-065) ----------------
export const AUTOSAVE_FIELDS = ['title', 'slug', 'excerpt', 'body', 'image_url', 'author_name', 'category_id', 'meta_title', 'meta_description', 'canonical_url'];
// What a timed save keeps: plain strings only, capped, never a status or a publish time (the editor's Save button owns those).
export function cleanAutosave(input) {
  const out = {};
  for (const k of AUTOSAVE_FIELDS) {
    const v = input?.[k]; if (v === undefined || v === null) continue;
    out[k] = R.text(v, { max: k === 'body' ? 60000 : 500, label: k, multiline: k === 'body' });
  }
  if (!out.title && !out.body) bad('Nothing to save yet');
  return out;
}
