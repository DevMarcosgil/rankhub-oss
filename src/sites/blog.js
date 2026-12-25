// Blogs (GHL parity wave 2, lane 11: posts, categories, author pages, scheduling, import by address, WordPress migration, RSS).
// A blog is a site (kind blog; a website may carry posts too). Members write drafts; only an owner or admin may publish or
// schedule. Imports always arrive as drafts. Public reads are in the second half of this file and take the site row itself.
import { q, one } from '../db.js';
import { safeFetch } from '../util/safe-fetch.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import { ownedSite } from './store.js';
import * as R from './rules.js';
import { cleanPost, articleFromHtml, isLive, summarize } from './blog-rules.js';
import { htmlToContent } from './import-html.js';
import { cleanContent } from './blocks.js';

const BLOG_KINDS = ['blog', 'website'];
export const LIVE_SQL = "(p.deleted_at IS NULL AND (p.status='published' OR (p.status='scheduled' AND p.publish_at <= CURRENT_TIMESTAMP(3))))";
async function blogSite(scope, id, db) {
  const s = await ownedSite(scope, id, db);
  if (!BLOG_KINDS.includes(s.kind)) fail(400, 'Posts belong to a blog or a website');
  return s;
}

// ---------- categories ----------
export async function listCategories(scope, siteId) {
  return q('SELECT c.*, (SELECT COUNT(*) FROM site_blog_posts p WHERE p.category_id=c.id AND p.workspace_id=c.workspace_id AND p.project_id=c.project_id AND p.deleted_at IS NULL) AS posts FROM site_blog_categories c WHERE c.workspace_id=? AND c.project_id=? AND c.site_id=? ORDER BY c.name',
    [scope.workspaceId, scope.projectId, idOf(siteId, 'Blog')]);
}
export async function saveCategory(scope, input) {
  const name = R.text(input.name, { max: 80, min: 1, label: 'Category name' });
  const slug = R.slugOf(input.slug || name, { max: 60, label: 'Category address' });
  const description = R.text(input.description, { max: 300, label: 'Description' });
  return tx(async (db) => {
    const s = await blogSite(scope, input.site_id, db);
    try {
      if (input.category_id) {
        const r = await db.run('UPDATE site_blog_categories SET name=?, slug=?, description=? WHERE id=? AND site_id=? AND workspace_id=? AND project_id=?', [name, slug, description, idOf(input.category_id, 'Category'), s.id, scope.workspaceId, scope.projectId]);
        if (!r.affectedRows) fail(404, 'Category not found');
        return { id: Number(input.category_id), slug };
      }
      const r = await db.run('INSERT INTO site_blog_categories (workspace_id, project_id, site_id, slug, name, description) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, s.id, slug, name, description]);
      await activity(db, scope, 'site.category_saved', r.insertId, name);
      return { id: r.insertId, slug };
    } catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'That category address is already used'); throw e; }
  });
}
export async function deleteCategory(scope, input) {
  return tx(async (db) => {
    const s = await blogSite(scope, input.site_id, db);
    const id = idOf(input.category_id, 'Category');
    await db.run('UPDATE site_blog_posts SET category_id=NULL WHERE category_id=? AND site_id=? AND workspace_id=? AND project_id=?', [id, s.id, scope.workspaceId, scope.projectId]);
    const r = await db.run('DELETE FROM site_blog_categories WHERE id=? AND site_id=? AND workspace_id=? AND project_id=?', [id, s.id, scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'Category not found');
    return { deleted: true };
  });
}

// ---------- posts (staff) ----------
export async function listPosts(scope, siteId) {
  return q(`SELECT p.id, p.slug, p.title, p.status, p.publish_at, p.author_name, p.category_id, p.featured, c.name AS category_name, p.updated_at, p.autosave_at, ${LIVE_SQL} AS live
    FROM site_blog_posts p LEFT JOIN site_blog_categories c ON c.id=p.category_id AND c.workspace_id=p.workspace_id
    WHERE p.workspace_id=? AND p.project_id=? AND p.site_id=? AND p.deleted_at IS NULL ORDER BY COALESCE(p.publish_at, p.created_at) DESC, p.id DESC LIMIT 500`, [scope.workspaceId, scope.projectId, idOf(siteId, 'Blog')]);
}
export async function getPost(scope, id) {
  const p = await one('SELECT * FROM site_blog_posts WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Post'), scope.workspaceId, scope.projectId]);
  if (!p) fail(404, 'Post not found');
  return p;
}
async function categoryFor(db, scope, siteId, id) {
  if (!id) return null;
  const c = await db.get('SELECT id FROM site_blog_categories WHERE id=? AND site_id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Category'), siteId, scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Category not found');
  return c.id;
}
// One featured (hero) post per blog: setting it clears the old one. Only an owner or admin calls this.
async function setFeatured(db, scope, siteId, postId, on) {
  if (on) await db.run('UPDATE site_blog_posts SET featured=0 WHERE site_id=? AND workspace_id=? AND project_id=? AND id<>?', [siteId, scope.workspaceId, scope.projectId, postId]);
  await db.run('UPDATE site_blog_posts SET featured=? WHERE id=? AND workspace_id=? AND project_id=?', [on ? 1 : 0, postId, scope.workspaceId, scope.projectId]);
}
export async function savePost(scope, input) {
  const p = cleanPost(input);
  if (p.status !== 'draft' && !scope.admin) fail(403, 'Only an owner or admin can publish or schedule a post');
  return tx(async (db) => {
    const s = await blogSite(scope, input.site_id, db);
    const category = await categoryFor(db, scope, s.id, input.category_id);
    // W5.4 D-A4-061: choosing an author profile sets the name and address from it, so the author page and the box under the post agree.
    let authorId = null;
    if (input.author_id) {
      const a = await db.get('SELECT id, name, slug FROM site_blog_authors WHERE id=? AND site_id=? AND workspace_id=? AND project_id=?', [idOf(input.author_id, 'Author'), s.id, scope.workspaceId, scope.projectId]);
      if (!a) fail(404, 'Author not found');
      authorId = a.id; p.author_name = a.name; p.author_slug = a.slug;
    }
    const publishAt = p.status === 'published' ? (p.publish_at || new Date()) : p.publish_at;
    if (input.post_id) {
      const old = await db.get('SELECT id, status FROM site_blog_posts WHERE id=? AND site_id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [idOf(input.post_id, 'Post'), s.id, scope.workspaceId, scope.projectId]);
      if (!old) fail(404, 'Post not found');
      if (old.status !== 'draft' && p.status !== old.status && !scope.admin) fail(403, 'Only an owner or admin can change when a post is live');
      if (old.status !== 'draft' && !scope.admin) fail(403, 'Only an owner or admin can edit a post that is live or scheduled');
      try {
        await db.run('UPDATE site_blog_posts SET slug=?, title=?, excerpt=?, body=?, image_url=?, author_name=?, author_slug=?, author_id=?, category_id=?, status=?, publish_at=?, canonical_url=?, meta_title=?, meta_description=?, noindex=?, autosave_json=NULL, autosave_at=NULL, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?',
          [p.slug, p.title, p.excerpt, p.body, p.image_url, p.author_name, p.author_slug, authorId, category, p.status, publishAt, p.canonical_url, p.meta_title, p.meta_description, p.noindex, old.id, scope.workspaceId, scope.projectId]);
        if (scope.admin && input.featured !== undefined) await setFeatured(db, scope, s.id, old.id, R.flag(input.featured));
      } catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'Another post already uses that address'); throw e; }
      await activity(db, scope, 'site.post_saved', old.id, `${p.title} (${p.status})`);
      return { id: old.id, slug: p.slug };
    }
    try {
      const r = await db.run('INSERT INTO site_blog_posts (workspace_id, project_id, site_id, slug, title, excerpt, body, image_url, author_name, author_slug, author_id, category_id, status, publish_at, canonical_url, meta_title, meta_description, noindex, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, s.id, p.slug, p.title, p.excerpt, p.body, p.image_url, p.author_name, p.author_slug, authorId, category, p.status, publishAt, p.canonical_url, p.meta_title, p.meta_description, p.noindex, scope.userId ?? null]);
      if (scope.admin && input.featured !== undefined) await setFeatured(db, scope, s.id, r.insertId, R.flag(input.featured));
      await activity(db, scope, 'site.post_created', r.insertId, `${p.title} (${p.status})`);
      return { id: r.insertId, slug: p.slug };
    } catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'Another post already uses that address'); throw e; }
  });
}
// D-A4-062: a deleted post goes to Recently deleted (listTrash). It leaves every list and the public site at once; restorePost brings it back as a
// draft and purgePost (owner or admin) removes it for good together with its comments.
export async function deletePost(scope, input) {
  const p = await getPost(scope, input.post_id);
  if (p.deleted_at) return { deleted: true };
  if (p.status !== 'draft' && !scope.admin) fail(403, 'Only an owner or admin can delete a post that is live or scheduled');
  await q('UPDATE site_blog_posts SET deleted_at=CURRENT_TIMESTAMP(3), featured=0 WHERE id=? AND workspace_id=? AND project_id=?', [p.id, scope.workspaceId, scope.projectId]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'site.post_deleted',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, p.id, p.title.slice(0, 480)]);
  return { deleted: true, recoverable: true };
}
export async function listTrash(scope, siteId) {
  return q('SELECT p.id, p.slug, p.title, p.status, p.author_name, p.deleted_at FROM site_blog_posts p WHERE p.workspace_id=? AND p.project_id=? AND p.site_id=? AND p.deleted_at IS NOT NULL ORDER BY p.deleted_at DESC LIMIT 200', [scope.workspaceId, scope.projectId, idOf(siteId, 'Blog')]);
}
export async function restorePost(scope, input) {
  const p = await getPost(scope, input.post_id);
  if (!p.deleted_at) fail(409, 'That post is not in Recently deleted');
  if (p.status !== 'draft' && !scope.admin) fail(403, 'Only an owner or admin can restore a post that was live or scheduled');
  await q("UPDATE site_blog_posts SET deleted_at=NULL, status='draft', updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?", [p.id, scope.workspaceId, scope.projectId]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'site.post_restored',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, p.id, p.title.slice(0, 480)]);
  return { id: p.id, status: 'draft' };
}
export async function purgePost(scope, input) {
  if (!scope.admin) fail(403, 'Only an owner or admin can delete a post for good');
  const p = await getPost(scope, input.post_id);
  if (!p.deleted_at) fail(409, 'Move the post to Recently deleted first');
  await tx(async (db) => {
    await db.run('DELETE FROM site_blog_comments WHERE post_id=? AND workspace_id=? AND project_id=?', [p.id, scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM site_blog_posts WHERE id=? AND workspace_id=? AND project_id=?', [p.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'site.post_purged', p.id, p.title);
  });
  return { purged: true };
}

// ---------- import: one article by address, and a whole WordPress site ----------
export async function uniquePostSlug(db, scope, siteId, base) {
  for (let i = 0; i < 8; i++) {
    const cand = i === 0 ? base : `${base.slice(0, 72)}-${i + 1}`;
    if (!await db.get('SELECT id FROM site_blog_posts WHERE site_id=? AND slug=? AND workspace_id=? AND project_id=?', [siteId, cand, scope.workspaceId, scope.projectId])) return cand;
  }
  return `${base.slice(0, 70)}-${Date.now().toString(36).slice(-6)}`;
}
async function insertImported(db, scope, site, a, sourceUrl) {
  const slug = await uniquePostSlug(db, scope, site.id, R.slugOf(a.title, { max: 80, label: 'Title' }));
  const author = String(a.author || '').slice(0, 80);
  const r = await db.run("INSERT INTO site_blog_posts (workspace_id, project_id, site_id, slug, title, excerpt, body, image_url, author_name, author_slug, status, publish_at, canonical_url, source_url, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,'draft',?,?,?,?)",
    [scope.workspaceId, scope.projectId, site.id, slug, a.title.slice(0, 200), (a.excerpt || summarize(a.body)).slice(0, 400), a.body, a.image || '', author, author ? R.slugOf(author, { max: 60, allowEmpty: true }) : '', a.published || null, '', String(sourceUrl).slice(0, 500), scope.userId ?? null]);
  return { id: r.insertId, slug };
}
const NEEDS_HTTPS = () => fail(400, 'Enter the full address, starting with https://');
export async function importPostFromUrl(scope, input, { fetcher = safeFetch } = {}) {
  let u; try { u = new URL(String(input.url || '').trim()); } catch { NEEDS_HTTPS(); }
  if (u.protocol !== 'https:') NEEDS_HTTPS();
  const site = await blogSite(scope, input.site_id);
  let res;
  try { res = await fetcher(u.toString(), { maxBytes: 3 * 1024 * 1024, timeoutMs: 15000, headers: { 'User-Agent': 'RankHub post import', Accept: 'text/html' } }); } catch (e) { fail(502, `Could not fetch that page: ${String(e.message).slice(0, 120)}`); }
  if (res.status >= 400) fail(502, `That page answered ${res.status}`);
  if (!/html/i.test(res.headers.get('content-type') || '')) fail(400, 'That address is not a web page');
  const a = articleFromHtml(await res.text(), u.toString());
  if (!a.body) fail(422, 'No article text was found on that page');
  return tx(async (db) => {
    const out = await insertImported(db, scope, site, a, u.toString());
    await activity(db, scope, 'site.post_imported', out.id, a.title);
    return out;
  });
}
// WordPress migration: reads the site's public REST API (posts and pages). Drafts only; nothing is copied back or changed there.
export async function importWordPress(scope, input, { fetcher = safeFetch } = {}) {
  let u; try { u = new URL(String(input.url || '').trim()); } catch { NEEDS_HTTPS(); }
  if (u.protocol !== 'https:') NEEDS_HTTPS();
  const site = await blogSite(scope, input.site_id);
  const get = async (kind, per) => {
    const res = await fetcher(`${u.origin}/wp-json/wp/v2/${kind}?per_page=${per}&_embed=1`, { maxBytes: 8 * 1024 * 1024, timeoutMs: 20000, headers: { Accept: 'application/json', 'User-Agent': 'RankHub WordPress import' } }).catch((e) => fail(502, `Could not reach that WordPress site: ${String(e.message).slice(0, 100)}`));
    if (res.status === 404) fail(404, 'That address does not have a WordPress REST API. Check the address, or the site may block it');
    if (res.status >= 400) fail(502, `The WordPress site answered ${res.status}`);
    try { const j = await res.json(); return Array.isArray(j) ? j : []; } catch { return fail(502, 'The WordPress site did not answer with a list'); }
  };
  const posts = (await get('posts', 50)).slice(0, 50);
  const pages = input.include_pages ? (await get('pages', 20)).slice(0, 20) : [];
  let made = 0; let pagesMade = 0;
  for (const wp of posts) {
    const html = String(wp.content?.rendered || '');
    if (!html) continue;
    const a = articleFromHtml(`<article>${html}</article>`, u.origin);
    a.title = R.text(String(wp.title?.rendered || '').replace(/<[^>]+>/g, ''), { max: 200 }) || a.title;
    a.author = wp._embedded?.author?.[0]?.name || '';
    a.published = wp.date_gmt && !Number.isNaN(Date.parse(`${wp.date_gmt}Z`)) ? new Date(`${wp.date_gmt}Z`) : null;
    if (!a.body) continue;
    await tx(async (db) => { const out = await insertImported(db, scope, site, a, wp.link || u.origin); made += 1; await activity(db, scope, 'site.post_imported', out.id, a.title); });
  }
  for (const wp of pages) {
    const html = String(wp.content?.rendered || '');
    if (!html) continue;
    const parsed = htmlToContent(`<main>${html}</main>`, u.origin);
    const title = R.text(String(wp.title?.rendered || '').replace(/<[^>]+>/g, ''), { max: 160 }) || parsed.title;
    const { importContent } = await import('./store.js');
    await importContent(scope, { site_id: site.id, title, content: cleanContent({ sections: parsed.sections }), slug: wp.slug });
    pagesMade += 1;
  }
  return { posts: made, pages: pagesMade };
}

// ---------- public reads ----------
export const PAGE_SIZE = 10;
export async function livePosts(site, { categorySlug = '', authorSlug = '', page = 1, search = '', exclude = 0, limit = PAGE_SIZE } = {}) {
  const args = [site.workspace_id, site.project_id, site.id];
  let where = `p.workspace_id=? AND p.project_id=? AND p.site_id=? AND ${LIVE_SQL}`;
  if (categorySlug) { where += ' AND c.slug=?'; args.push(categorySlug); }
  if (authorSlug) { where += ' AND p.author_slug=?'; args.push(authorSlug); }
  if (search) { where += ' AND (p.title LIKE ? OR p.excerpt LIKE ? OR p.body LIKE ?)'; const like = `%${String(search).replace(/[%_\\]/g, ' ').slice(0, 60)}%`; args.push(like, like, like); } // wildcard characters in the search are blanked, so LIKE needs no escape clause
  if (exclude) { where += ' AND p.id<>?'; args.push(Number(exclude)); }
  const from = 'FROM site_blog_posts p LEFT JOIN site_blog_categories c ON c.id=p.category_id AND c.workspace_id=p.workspace_id';
  const total = Number((await one(`SELECT COUNT(*) AS n ${from} WHERE ${where}`, args)).n);
  const per = Math.max(1, Math.min(50, Number(limit) || PAGE_SIZE));
  const pg = Math.max(1, Math.min(500, Number(page) || 1));
  const rows = await q(`SELECT p.id, p.slug, p.title, p.excerpt, p.image_url, p.author_name, p.author_slug, p.status, p.publish_at, p.created_at, p.featured, c.slug AS category_slug, c.name AS category_name ${from} WHERE ${where} ORDER BY COALESCE(p.publish_at, p.created_at) DESC, p.id DESC LIMIT ${per} OFFSET ${(pg - 1) * per}`, args);
  return { rows, total, page: pg, pages: Math.max(1, Math.ceil(total / per)) };
}
// The hero post of a blog, when the owner chose one and it is live.
export async function liveFeatured(site) {
  return one(`SELECT p.id, p.slug, p.title, p.excerpt, p.image_url, p.author_name, p.author_slug, p.publish_at, p.created_at, p.featured, c.slug AS category_slug, c.name AS category_name FROM site_blog_posts p LEFT JOIN site_blog_categories c ON c.id=p.category_id AND c.workspace_id=p.workspace_id
    WHERE p.workspace_id=? AND p.project_id=? AND p.site_id=? AND p.featured=1 AND ${LIVE_SQL} LIMIT 1`, [site.workspace_id, site.project_id, site.id]);
}
export async function livePost(site, slug) {
  if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(String(slug))) return null;
  return one(`SELECT p.*, c.slug AS category_slug, c.name AS category_name FROM site_blog_posts p LEFT JOIN site_blog_categories c ON c.id=p.category_id AND c.workspace_id=p.workspace_id
    WHERE p.workspace_id=? AND p.project_id=? AND p.site_id=? AND p.slug=? AND ${LIVE_SQL}`, [site.workspace_id, site.project_id, site.id, slug]);
}
export async function liveCategory(site, slug) {
  if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(String(slug))) return null;
  return one('SELECT * FROM site_blog_categories WHERE site_id=? AND slug=? AND workspace_id=? AND project_id=?', [site.id, slug, site.workspace_id, site.project_id]);
}
export async function liveCategories(site) {
  return q(`SELECT c.slug, c.name, COUNT(p.id) AS posts FROM site_blog_categories c JOIN site_blog_posts p ON p.category_id=c.id AND p.workspace_id=c.workspace_id AND ${LIVE_SQL}
    WHERE c.workspace_id=? AND c.project_id=? AND c.site_id=? GROUP BY c.slug, c.name ORDER BY c.name`, [site.workspace_id, site.project_id, site.id]);
}
export async function liveAuthor(site, slug) {
  if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(String(slug))) return null;
  return one(`SELECT p.author_name, p.author_slug FROM site_blog_posts p WHERE p.workspace_id=? AND p.project_id=? AND p.site_id=? AND p.author_slug=? AND ${LIVE_SQL} LIMIT 1`, [site.workspace_id, site.project_id, site.id, slug]);
}
export { isLive };
