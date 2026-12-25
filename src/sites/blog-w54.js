// Blog features added in GHL parity W5.4: reader comments with a moderation queue, author profiles, CSV bulk import and export,
// post auto-save, the subscribe box with its RSS email campaign. Rules (what is allowed in a comment, a CSV, a profile) are pure and
// live in blog-w54-rules.js; this file reads and writes, always inside one workspace and project.
// Who may do what: members write drafts (and may save authors, categories and auto-saves of their own drafts); only an owner or admin
// approves, hides or answers a comment, imports posts as scheduled, chooses the featured post, or deletes a post for good.
import { q, one } from '../db.js';
import { tx, fail, idOf, activity, createContact } from '../crm/store.js';
import { ownedSite, parseSettings } from './store.js';
import * as R from './rules.js';
import * as BL from './blog.js';
import { visitorHash } from './analytics.js';
import { cleanBlogLayout, cleanComment, commentTree, cleanAuthor, postsFromCsv, postsToCsv, cleanAutosave, CSV_MAX_ROWS } from './blog-w54-rules.js';
import { config } from '../config.js';

const blogSite = async (scope, id, db) => {
  const s = await ownedSite(scope, id, db);
  if (!['blog', 'website'].includes(s.kind)) fail(400, 'Posts belong to a blog or a website');
  return s;
};
const adminOnly = (scope, what) => { if (!scope.admin) fail(403, `Only an owner or admin can ${what}`); };

// ---------------- comments ----------------
const PER_VISITOR_DAY = 5; // pending or approved comments one visitor may leave on one post in a day
// Public. The post must be live on this site and the site's blog layout must have comments switched on. Comments wait for approval
// (pending); a filled honeypot is dropped silently; obvious link spam is stored as spam, which no page ever shows.
export async function submitComment(site, input, { ip = '', ua = '', settings = {} } = {}) {
  if (!settings.blog?.comments) fail(404, 'Comments are not open on this blog');
  const c = cleanComment(input);
  if (c.honeypot) return { honeypot: true };
  const post = await BL.livePost(site, String(input.post || ''));
  if (!post) fail(404, 'That post is not open for comments');
  const who = visitorHash(ip, ua);
  let parent = null;
  if (input.parent_id) {
    parent = await one("SELECT id, parent_id FROM site_blog_comments WHERE id=? AND post_id=? AND status='approved' AND workspace_id=? AND project_id=?", [idOf(input.parent_id, 'Comment'), post.id, site.workspace_id, site.project_id]);
    if (!parent) fail(404, 'That comment is not there any more');
  }
  const recent = await one("SELECT COUNT(*) AS n FROM site_blog_comments WHERE post_id=? AND visitor_hash=? AND status<>'spam' AND created_at >= (NOW() - INTERVAL 1 DAY) AND workspace_id=? AND project_id=?", [post.id, who, site.workspace_id, site.project_id]);
  if (Number(recent.n) >= PER_VISITOR_DAY) fail(429, 'You have left several comments here today. Please come back tomorrow');
  const r = await q('INSERT INTO site_blog_comments (workspace_id, project_id, site_id, post_id, parent_id, author_name, body, status, visitor_hash) VALUES (?,?,?,?,?,?,?,?,?)',
    [site.workspace_id, site.project_id, site.id, post.id, parent ? (parent.parent_id || parent.id) : null, c.name, c.body, c.spam ? 'spam' : 'pending', who]);
  return { id: Number(r.insertId), pending: !c.spam };
}
export async function liveComments(site, postId) {
  const rows = await q("SELECT id, parent_id, author_name, body, is_staff, created_at FROM site_blog_comments WHERE workspace_id=? AND project_id=? AND post_id=? AND status='approved' ORDER BY created_at, id LIMIT 300", [site.workspace_id, site.project_id, Number(postId)]);
  return commentTree(rows);
}
export async function listComments(scope, input = {}) {
  await ownedSite(scope, input.site_id); // another workspace's blog answers 404, not an empty list
  const status = ['pending', 'approved', 'spam'].includes(input.status) ? input.status : '';
  const args = [scope.workspaceId, scope.projectId, idOf(input.site_id, 'Blog')];
  let where = 'c.workspace_id=? AND c.project_id=? AND c.site_id=?';
  if (status) { where += ' AND c.status=?'; args.push(status); }
  return q(`SELECT c.id, c.post_id, c.parent_id, c.author_name, c.body, c.status, c.is_staff, c.created_at, p.title AS post_title FROM site_blog_comments c LEFT JOIN site_blog_posts p ON p.id=c.post_id AND p.workspace_id=c.workspace_id WHERE ${where} ORDER BY (c.status='pending') DESC, c.created_at DESC, c.id DESC LIMIT 200`, args);
}
export async function pendingCommentCount(scope, siteId) {
  return Number((await one("SELECT COUNT(*) AS n FROM site_blog_comments WHERE workspace_id=? AND project_id=? AND site_id=? AND status='pending'", [scope.workspaceId, scope.projectId, idOf(siteId, 'Blog')])).n);
}
const ownedComment = async (db, scope, id) => {
  const c = await db.get('SELECT * FROM site_blog_comments WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Comment'), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Comment not found');
  return c;
};
export async function moderateComment(scope, input) {
  adminOnly(scope, 'approve, hide or delete comments');
  const action = R.pick(input.decision, ['approve', 'spam', 'pending', 'delete'], '', 'Decision');
  if (!action) fail(400, 'Choose approve, spam, pending or delete');
  return tx(async (db) => {
    const c = await ownedComment(db, scope, input.comment_id);
    if (action === 'delete') {
      await db.run('DELETE FROM site_blog_comments WHERE (id=? OR parent_id=?) AND workspace_id=? AND project_id=?', [c.id, c.id, scope.workspaceId, scope.projectId]);
    } else {
      await db.run('UPDATE site_blog_comments SET status=? WHERE id=? AND workspace_id=? AND project_id=?', [action === 'approve' ? 'approved' : action, c.id, scope.workspaceId, scope.projectId]);
    }
    await activity(db, scope, `site.comment_${action}`, c.id, c.author_name);
    return { id: c.id, decision: action };
  });
}
// An owner's or admin's reply shows at once, under the comment it answers.
export async function replyToComment(scope, input) {
  adminOnly(scope, 'answer comments');
  const body = R.text(input.body, { max: 2000, min: 2, label: 'Reply', multiline: true });
  const name = R.text(input.author_name, { max: 80, label: 'Name' }) || 'Site team';
  return tx(async (db) => {
    const c = await ownedComment(db, scope, input.comment_id);
    const r = await db.run("INSERT INTO site_blog_comments (workspace_id, project_id, site_id, post_id, parent_id, author_name, body, status, is_staff, created_by) VALUES (?,?,?,?,?,?,?,'approved',1,?)", [scope.workspaceId, scope.projectId, c.site_id, c.post_id, c.parent_id || c.id, name, body, scope.userId ?? null]);
    await db.run("UPDATE site_blog_comments SET status='approved' WHERE id=? AND status='pending' AND workspace_id=? AND project_id=?", [c.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'site.comment_replied', c.id, name);
    return { id: Number(r.insertId) };
  });
}

// ---------------- author profiles ----------------
export async function listAuthors(scope, siteId) {
  return q('SELECT a.*, (SELECT COUNT(*) FROM site_blog_posts p WHERE p.site_id=a.site_id AND p.author_slug=a.slug AND p.deleted_at IS NULL AND p.workspace_id=a.workspace_id) AS posts FROM site_blog_authors a WHERE a.workspace_id=? AND a.project_id=? AND a.site_id=? ORDER BY a.name LIMIT 200', [scope.workspaceId, scope.projectId, idOf(siteId, 'Blog')]);
}
export async function saveAuthor(scope, input) {
  const a = cleanAuthor(input);
  return tx(async (db) => {
    const s = await blogSite(scope, input.site_id, db);
    try {
      if (input.author_id) {
        const r = await db.run('UPDATE site_blog_authors SET slug=?, name=?, bio=?, photo_url=?, photo_alt=?, links=? WHERE id=? AND site_id=? AND workspace_id=? AND project_id=?', [a.slug, a.name, a.bio, a.photo_url, a.photo_alt, JSON.stringify(a.links), idOf(input.author_id, 'Author'), s.id, scope.workspaceId, scope.projectId]);
        if (!r.affectedRows) fail(404, 'Author not found');
        // posts that point at this profile keep its current name and address
        await db.run('UPDATE site_blog_posts SET author_name=?, author_slug=? WHERE author_id=? AND site_id=? AND workspace_id=? AND project_id=?', [a.name, a.slug, Number(input.author_id), s.id, scope.workspaceId, scope.projectId]);
        return { id: Number(input.author_id), slug: a.slug };
      }
      const r = await db.run('INSERT INTO site_blog_authors (workspace_id, project_id, site_id, slug, name, bio, photo_url, photo_alt, links) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, s.id, a.slug, a.name, a.bio, a.photo_url, a.photo_alt, JSON.stringify(a.links)]);
      await activity(db, scope, 'site.author_saved', r.insertId, a.name);
      return { id: Number(r.insertId), slug: a.slug };
    } catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'That author address is already used'); throw e; }
  });
}
export async function deleteAuthor(scope, input) {
  return tx(async (db) => {
    const s = await blogSite(scope, input.site_id, db);
    const id = idOf(input.author_id, 'Author');
    await db.run('UPDATE site_blog_posts SET author_id=NULL WHERE author_id=? AND site_id=? AND workspace_id=? AND project_id=?', [id, s.id, scope.workspaceId, scope.projectId]);
    const r = await db.run('DELETE FROM site_blog_authors WHERE id=? AND site_id=? AND workspace_id=? AND project_id=?', [id, s.id, scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'Author not found');
    return { deleted: true };
  });
}
export async function liveAuthorProfile(site, slug) {
  if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(String(slug))) return null;
  return one('SELECT id, slug, name, bio, photo_url, photo_alt, links FROM site_blog_authors WHERE site_id=? AND slug=? AND workspace_id=? AND project_id=?', [site.id, slug, site.workspace_id, site.project_id]);
}

// ---------------- CSV bulk import and export ----------------
// Preview writes nothing. Import saves every valid row (a row with a mistake is skipped and reported); rows with a future date are scheduled
// only for an owner or admin and are drafts for anyone else.
export async function previewPostsCsv(scope, input) {
  await blogSite(scope, input.site_id);
  const rows = postsFromCsv(input.csv);
  return { rows: rows.map((r) => (r.ok ? { line: r.line, ok: true, title: r.post.title, slug: r.post.slug, schedule: r.schedule, publish_at: r.post.publish_at } : r)), valid: rows.filter((r) => r.ok).length, invalid: rows.filter((r) => !r.ok).length };
}
export async function importPostsCsv(scope, input) {
  const site = await blogSite(scope, input.site_id);
  const rows = postsFromCsv(input.csv);
  const ok = rows.filter((r) => r.ok);
  if (!ok.length) fail(422, 'No row in that file could be imported');
  const cats = await q('SELECT id, slug, name FROM site_blog_categories WHERE site_id=? AND workspace_id=? AND project_id=?', [site.id, scope.workspaceId, scope.projectId]);
  const catOf = (name) => { const n = String(name || '').trim().toLowerCase(); if (!n) return null; return cats.find((c) => c.name.toLowerCase() === n || c.slug === R.slugOf(n, { allowEmpty: true }))?.id ?? null; };
  const made = [];
  await tx(async (db) => {
    for (const r of ok) {
      const p = r.post;
      const slug = await BL.uniquePostSlug(db, scope, site.id, p.slug);
      const scheduled = r.schedule && scope.admin;
      const ins = await db.run('INSERT INTO site_blog_posts (workspace_id, project_id, site_id, slug, title, excerpt, body, image_url, author_name, author_slug, category_id, status, publish_at, canonical_url, meta_title, meta_description, noindex, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, site.id, slug, p.title, p.excerpt, p.body, p.image_url, p.author_name, p.author_slug, catOf(r.category), scheduled ? 'scheduled' : 'draft', r.schedule ? p.publish_at : null, p.canonical_url, p.meta_title, p.meta_description, 0, scope.userId ?? null]);
      made.push({ id: Number(ins.insertId), line: r.line, scheduled });
    }
    await activity(db, scope, 'site.posts_imported_csv', site.id, `${made.length} posts`);
  });
  return { imported: made.length, scheduled: made.filter((m) => m.scheduled).length, skipped: rows.length - ok.length, errors: rows.filter((r) => !r.ok).map((r) => ({ line: r.line, error: r.error })), max_rows: CSV_MAX_ROWS };
}
export async function exportPostsCsv(scope, siteId) {
  const rows = await q('SELECT p.title, p.slug, p.status, p.publish_at, p.author_name, c.name AS category_name, p.excerpt, p.body FROM site_blog_posts p LEFT JOIN site_blog_categories c ON c.id=p.category_id AND c.workspace_id=p.workspace_id WHERE p.workspace_id=? AND p.project_id=? AND p.site_id=? AND p.deleted_at IS NULL ORDER BY p.id LIMIT 2000', [scope.workspaceId, scope.projectId, idOf(siteId, 'Blog')]);
  return postsToCsv(rows);
}

// ---------------- auto-save ----------------
// A timed save of the post being written. For a post that exists, the text goes into a separate auto-save slot and the live text is not touched;
// the editor offers it back until the next real Save. A post that does not exist yet is created as a draft so nothing typed is lost.
export async function autosavePost(scope, input) {
  const fields = cleanAutosave(input);
  return tx(async (db) => {
    const s = await blogSite(scope, input.site_id, db);
    if (input.post_id) {
      const old = await db.get('SELECT id, status FROM site_blog_posts WHERE id=? AND site_id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [idOf(input.post_id, 'Post'), s.id, scope.workspaceId, scope.projectId]);
      if (!old) fail(404, 'Post not found');
      if (old.status !== 'draft' && !scope.admin) fail(403, 'Only an owner or admin can edit a post that is live or scheduled');
      await db.run('UPDATE site_blog_posts SET autosave_json=?, autosave_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(fields), old.id, scope.workspaceId, scope.projectId]);
      return { id: old.id, saved_at: new Date().toISOString(), created: false };
    }
    const title = fields.title || 'Untitled draft';
    const slug = await BL.uniquePostSlug(db, scope, s.id, R.slugOf(fields.slug || title, { max: 80, label: 'Post address' }));
    const r = await db.run("INSERT INTO site_blog_posts (workspace_id, project_id, site_id, slug, title, excerpt, body, status, created_by, autosave_json, autosave_at) VALUES (?,?,?,?,?,?,?,'draft',?,?,CURRENT_TIMESTAMP(3))",
      [scope.workspaceId, scope.projectId, s.id, slug, title.slice(0, 200), String(fields.excerpt || '').slice(0, 400), String(fields.body || ''), scope.userId ?? null, JSON.stringify(fields)]);
    return { id: Number(r.insertId), saved_at: new Date().toISOString(), created: true };
  });
}
// The auto-saved text of a post, when it is newer than the last real save; otherwise null.
export function autosaveOf(post) {
  if (!post?.autosave_json || !post.autosave_at) return null;
  if (post.updated_at && new Date(post.autosave_at) <= new Date(post.updated_at)) return null;
  try { return { at: post.autosave_at, fields: JSON.parse(post.autosave_json) }; } catch { return null; }
}

// ---------------- subscribe box and RSS email campaign ----------------
const tagFor = (siteId) => `blog-subscriber-${Number(siteId)}`;
const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
// Public. Adds the reader to the CRM as a contact tagged for this blog. The answer is the same whether or not the address was known, so the
// box cannot be used to find out who is a contact. Nothing is sent from here.
export async function subscribeReader(site, input, { settings = {} } = {}) {
  if (!settings.blog?.subscribe) fail(404, 'Subscribing is not open on this blog');
  if (String(input.website ?? '').trim()) return { honeypot: true };
  const email = String(input.email || '').trim().toLowerCase().slice(0, 254);
  if (!EMAIL.test(email)) fail(400, 'Enter a valid email address');
  const name = R.text(input.name, { max: 160, label: 'Name' }) || email.split('@')[0].slice(0, 160);
  const sc = { workspaceId: site.workspace_id, projectId: site.project_id, userId: null };
  await tx(async (db) => {
    let c = await db.get('SELECT id FROM crm_contacts WHERE project_id=? AND email=? AND workspace_id=? AND deleted_at IS NULL', [site.project_id, email, site.workspace_id]);
    if (!c) c = await createContact(db, sc, { name, email, source: 'blog-subscribe' });
    await db.run('INSERT IGNORE INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [site.workspace_id, c.id, tagFor(site.id)]);
  }).catch((e) => { if (!e.crm) throw e; });
  return { ok: true };
}
export async function feedStatus(scope, siteId) {
  const s = await blogSite(scope, siteId);
  const f = await one('SELECT * FROM site_blog_feeds WHERE site_id=? AND workspace_id=? AND project_id=?', [s.id, scope.workspaceId, scope.projectId]);
  const subs = Number((await one('SELECT COUNT(*) AS n FROM crm_contact_tags t JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id WHERE t.workspace_id=? AND t.tag=? AND c.project_id=? AND c.deleted_at IS NULL', [scope.workspaceId, tagFor(s.id), scope.projectId])).n);
  const rss = f?.rss_id ? await one('SELECT id, name, subject, every_hours, auto_send, status, last_checked_at, last_error, last_campaign_id FROM crm_rss_campaigns WHERE id=? AND workspace_id=? AND project_id=?', [f.rss_id, scope.workspaceId, scope.projectId]) : null;
  return { subscribers: subs, tag: tagFor(s.id), feed_url: `${String(config.appUrl || '').replace(/\/+$/, '')}/site/${s.slug}/blog/rss.xml`, rss };
}
// One press: the blog's subscribers become a smart list, and a feed campaign (src/crm/campaign-run.js) watches the blog's own RSS feed and makes an
// email draft from each new post. It is a draft unless auto send is on, and the usual send gate still decides what leaves.
export async function startFeedCampaign(scope, input) {
  const s = await blogSite(scope, input.site_id);
  const { saveSmartList } = await import('../crm/depth.js');
  const { saveRss } = await import('../crm/campaign-run.js');
  const subject = R.text(input.subject, { max: 200, label: 'Subject' }) || `New on ${s.name}: {title}`;
  const feed = await one('SELECT * FROM site_blog_feeds WHERE site_id=? AND workspace_id=? AND project_id=?', [s.id, scope.workspaceId, scope.projectId]);
  let listId = feed?.list_id || null;
  if (!listId) listId = (await saveSmartList(scope, { name: `Blog subscribers: ${s.name}`.slice(0, 80), filters: { tags_all: [tagFor(s.id)] } })).id;
  const body = { name: `${s.name} new posts`.slice(0, 120), feed_url: `${String(config.appUrl || '').replace(/\/+$/, '')}/site/${s.slug}/blog/rss.xml`, subject, list_id: listId, max_items: 3, every_hours: 24, auto_send: R.flag(input.auto_send) ? '1' : '' };
  const rss = await saveRss(scope, { ...body, rss_id: feed?.rss_id || undefined });
  await q('INSERT INTO site_blog_feeds (workspace_id, project_id, site_id, tag, list_id, rss_id) VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE list_id=VALUES(list_id), rss_id=VALUES(rss_id)', [scope.workspaceId, scope.projectId, s.id, tagFor(s.id), listId, rss.id]);
  return { rss_id: rss.id, list_id: listId, auto_send: !!body.auto_send };
}

// ---------------- blog layout (template, contents list, search, category bar, comments, subscribe box) ----------------
// Stored in the site's settings like the theme, so it goes live with the next Publish.
export async function saveBlogLayout(scope, input) {
  const layout = cleanBlogLayout({ template: input.template, toc: input.toc, search: input.search, cat_nav: input.cat_nav, comments: input.comments, subscribe: input.subscribe, author_box: input.author_box, related: input.related });
  return tx(async (db) => {
    const s = await blogSite(scope, input.site_id, db);
    const settings = parseSettings(s.settings);
    settings.blog = layout;
    await db.run('UPDATE site_sites SET settings=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(settings), s.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'site.blog_layout_saved', s.id, layout.template);
    return { id: s.id, layout };
  });
}
