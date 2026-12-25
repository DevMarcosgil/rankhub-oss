// Sites data layer (GHL parity wave 2, lane 11): websites, funnels, blogs, stores and webinar funnels all live in
// site_sites + site_pages. Every function takes scope = { workspaceId, projectId, userId, admin } resolved by the caller from
// the signed-in session; nothing here accepts a tenant id from request input. Pages are JSON (src/sites/blocks.js).
// Nothing goes public by editing: only publishSite() copies the draft into published_content, and only an admin may call it.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import { hashToken, newHexToken } from '../util/token-hash.js';
import * as R from './rules.js';
import { bad, SITE_KINDS, STEP_KINDS } from './rules.js';
import { cleanContent, cleanNav, cleanSeo, parseContent, collectRefs, emptyContent, FONTS } from './blocks.js';
import { buildTemplate, templateByKey } from './templates.js';
import { cleanBlogLayout } from './blog-w54-rules.js';
import { cleanBusiness, cleanCookie } from './w53-rules.js';
import { snapshotVersion, cleanFontList } from './w53.js';

export const MAX_SITES_PER_PROJECT = 100;
export const MAX_PAGES_PER_SITE = 60;
const json = (o) => JSON.stringify(o);
export const parseSettings = (s) => { try { const o = typeof s === 'string' ? JSON.parse(s) : s; return o && typeof o === 'object' ? o : {}; } catch { return {}; } };

// ---------- site settings ----------
export function cleanSettings(raw, { existing = {}, canCode = false } = {}) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const t = s.theme && typeof s.theme === 'object' ? s.theme : {};
  const out = {
    theme: {
      primary: R.color(t.primary, '#1f6feb') || '#1f6feb', bg: R.color(t.bg, '#ffffff') || '#ffffff', text: R.color(t.text, '#1a1a1a') || '#1a1a1a',
      accent: t.accent ? R.color(t.accent, '') : '', // SITE_LIVE_EDIT: a second colour role, drawn as --accent (falls back to primary)
      font: R.pick(t.font, Object.keys(FONTS), 'system', 'Font'), radius: R.pick(t.radius, ['sharp', 'soft', 'round'], 'soft', 'Corners'),
      mode: R.pick(t.mode, ['light', 'dark'], 'light', 'Colour mode'), spacing: R.pick(t.spacing, ['compact', 'normal', 'roomy'], 'normal', 'Spacing'),
    },
    nav: cleanNav(s.nav),
    footer: R.text(s.footer, { max: 600, label: 'Footer', multiline: true }),
    lang: /^[a-z]{2}(-[A-Z]{2})?$/.test(String(s.lang || '')) ? String(s.lang) : 'en',
    favicon: R.mediaUrl(s.favicon, { label: 'Favicon' }),
    white_label: R.flag(s.white_label),
    agent_documents: s.agent_documents === undefined ? existing.agent_documents === true : R.flag(s.agent_documents),
    seo: (() => { const x = cleanSeo(s.seo); return { description: x.description, og_image: x.og_image, noindex: x.noindex, meta_tags: x.meta_tags }; })(),
    css: R.cleanCss(s.css),
    live_css: R.cleanCss(s.live_css === undefined ? existing.live_css : s.live_css), // SITE_LIVE_EDIT: the API/MCP override layer, rendered after every other stylesheet so it wins; kept across builder saves like pickup
    blog: cleanBlogLayout(s.blog === undefined ? existing.blog : s.blog), // W5.4 D-A4-063: template, contents list, search, category bar, comments, subscribe box
    business: cleanBusiness(s.business === undefined ? existing.business : s.business), // W5.3 D-A4-005: automatic LocalBusiness markup
    cookie: cleanCookie(s.cookie === undefined ? existing.cookie : s.cookie), // W5.3 D-A4-004: consent banner
    fonts: cleanFontList(existing.fonts), // uploaded fonts are added and removed only by the font actions
    head_code: existing.head_code || '', body_code: existing.body_code || '',
    ...(existing.pickup !== undefined ? { pickup: existing.pickup } : {}), // W6.5 D-A4-050: set only by savePickup (store-w65.js), kept here so a page save does not drop it
  };
  if (canCode) {
    out.head_code = R.text(s.head_code ?? existing.head_code ?? '', { max: 20000, label: 'Head tracking code', multiline: true });
    out.body_code = R.text(s.body_code ?? existing.body_code ?? '', { max: 20000, label: 'Body tracking code', multiline: true });
  } else if ((s.head_code != null && String(s.head_code).trim() !== String(existing.head_code || '').trim()) || (s.body_code != null && String(s.body_code).trim() !== String(existing.body_code || '').trim())) {
    bad('Only an owner or admin can change tracking code', 403);
  }
  return out;
}

// ---------- references (forms, timers, saved sections, chat widgets) ----------
// Every outside record a page names must belong to this workspace and project (or be a workspace-wide saved section).
export async function verifyRefs(db, scope, refs) {
  const missing = [];
  for (const token of refs.forms) {
    if (!await db.get('SELECT id FROM crm_forms WHERE token=? AND workspace_id=? AND project_id=?', [token, scope.workspaceId, scope.projectId])) missing.push('form');
  }
  for (const id of refs.timers) {
    if (!await db.get('SELECT id FROM site_timers WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [Number(id), scope.workspaceId, scope.projectId])) missing.push('timer');
  }
  for (const id of refs.saved) {
    if (!await db.get('SELECT id FROM site_saved_sections WHERE id=? AND workspace_id=? AND (project_id=? OR workspace_wide=1) AND archived_at IS NULL', [Number(id), scope.workspaceId, scope.projectId])) missing.push('saved section');
  }
  for (const token of refs.widgets) {
    if (!await db.get('SELECT id FROM crm_chat_widgets WHERE token=? AND workspace_id=? AND project_id=?', [token, scope.workspaceId, scope.projectId])) missing.push('chat widget');
  }
  const extra = await (await import('./refs-extra.js')).verifyExtraRefs(db, scope, refs);
  missing.push(...extra);
  if (missing.length) fail(400, `This page uses a ${[...new Set(missing)].join(', ')} that is not in this project. Pick it again from the list`);
}
// Import path: drop elements whose reference is not in this project instead of refusing the whole page.
export async function stripUnknownRefs(db, scope, content) {
  let dropped = 0;
  const keep = async (e) => {
    try {
      const refs = collectRefs({ sections: [{ columns: [{ elements: [e] }] }] });
      await verifyRefs(db, scope, refs);
      return true;
    } catch (err) { if (err.crm) { dropped += 1; return false; } throw err; }
  };
  const walk = async (sections) => {
    for (const s of sections || []) for (const c of s.columns || []) {
      const next = [];
      for (const e of c.elements) if (await keep(e)) next.push(e);
      c.elements = next;
    }
  };
  await walk(content.sections); await walk(content.popup?.sections);
  if (content.popup?.enabled && !content.popup.sections.length) content.popup.enabled = false;
  return dropped;
}

// ---------- reading ----------
function withParsed(row) {
  if (!row) return row;
  return { ...row, settings: parseSettings(row.settings), published_settings: row.published_settings ? parseSettings(row.published_settings) : null };
}
export async function listSites(scope, { kind = '', archived = false } = {}) {
  const args = [scope.workspaceId, scope.projectId];
  let where = `workspace_id=? AND project_id=? AND archived_at IS ${archived ? 'NOT ' : ''}NULL`;
  if (kind) { if (!SITE_KINDS.includes(kind)) fail(400, 'Unknown kind'); where += ' AND kind=?'; args.push(kind); }
  const sites = await q(`SELECT id, kind, name, slug, folder, status, template_key, created_at, updated_at, published_at FROM site_sites WHERE ${where} ORDER BY updated_at DESC, id DESC LIMIT 200`, args);
  if (!sites.length) return [];
  const counts = await q('SELECT site_id, COUNT(*) AS pages FROM site_pages WHERE workspace_id=? AND project_id=? GROUP BY site_id', [scope.workspaceId, scope.projectId]);
  const views = await q("SELECT site_id, SUM(kind='view') AS views, SUM(kind IN ('lead','order')) AS conversions FROM site_events WHERE workspace_id=? AND project_id=? AND created_at >= (NOW() - INTERVAL 30 DAY) GROUP BY site_id", [scope.workspaceId, scope.projectId]);
  const pc = new Map(counts.map((r) => [Number(r.site_id), Number(r.pages)]));
  const ev = new Map(views.map((r) => [Number(r.site_id), r]));
  return sites.map((s) => ({ ...s, pages: pc.get(Number(s.id)) || 0, views_30d: Number(ev.get(Number(s.id))?.views || 0), conversions_30d: Number(ev.get(Number(s.id))?.conversions || 0) }));
}
export async function ownedSite(scope, id, db = { get: one }) {
  const s = await db.get('SELECT * FROM site_sites WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Site'), scope.workspaceId, scope.projectId]);
  if (!s) fail(404, 'Site not found');
  return s;
}
export async function getSite(scope, id) {
  const s = withParsed(await ownedSite(scope, id));
  const pages = await q('SELECT id, slug, title, step_kind, position, revision, updated_at, (published_content IS NOT NULL) AS live FROM site_pages WHERE workspace_id=? AND project_id=? AND site_id=? ORDER BY position, id', [scope.workspaceId, scope.projectId, s.id]);
  return { ...s, pages: pages.map((p) => ({ ...p, live: !!Number(p.live) })) };
}
export async function ownedPage(scope, id, db = { get: one }) {
  const p = await db.get('SELECT * FROM site_pages WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Page'), scope.workspaceId, scope.projectId]);
  if (!p) fail(404, 'Page not found');
  return p;
}
export async function getPage(scope, id) {
  const p = await ownedPage(scope, id);
  const site = withParsed(await ownedSite(scope, p.site_id));
  return { ...p, content: parseContent(p.content), site };
}

// ---------- creating ----------
async function uniqueSlug(base) {
  for (let i = 0; i < 8; i++) {
    const cand = i === 0 ? base : `${base.slice(0, 44)}-${crypto.randomBytes(2).toString('hex')}`;
    if (!(await one('SELECT id FROM site_sites WHERE slug=?', [cand]))) return cand; // global address; the row found is never read or returned
  }
  fail(409, 'Could not find a free site address. Choose another');
}
export async function createSite(scope, input) {
  const kind = SITE_KINDS.includes(input.kind) ? input.kind : fail(400, 'Choose website, funnel, blog, store or webinar');
  const name = str(input.name, { max: 160, min: 1, label: 'Name' });
  const wanted = input.slug ? R.siteSlug(input.slug) : R.slugOf(name, { max: 40, label: 'Name' }).padEnd(3, 'x');
  const explicit = !!input.slug;
  const folder = R.text(input.folder, { max: 80, label: 'Folder' });
  const tplKey = String(input.template_key || (kind === 'website' ? 'blank-website' : ''));
  const tpl = tplKey ? templateByKey(tplKey) : null;
  if (tplKey && !tpl) fail(400, 'Unknown template');
  if (tpl && tpl.kind !== kind) fail(400, 'That template is for a different kind of site');
  const slug = explicit ? (await one('SELECT id FROM site_sites WHERE slug=?', [wanted]) ? fail(409, 'That site address is taken. Choose another') : wanted) : await uniqueSlug(R.siteSlug(wanted));
  return tx(async (db) => {
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM site_sites WHERE workspace_id=? AND project_id=? AND archived_at IS NULL', [scope.workspaceId, scope.projectId])).n);
    if (n >= MAX_SITES_PER_PROJECT) fail(400, `Use up to ${MAX_SITES_PER_PROJECT} sites per project`);
    const opts = { form_token: input.form_token || '', product_ids: input.product_ids || [], webinar_id: input.webinar_id || '' };
    if (opts.form_token) await verifyRefs(db, scope, { forms: [String(opts.form_token)], timers: [], saved: [], widgets: [], products: [], webinars: [] });
    const built = tpl ? buildTemplate(tpl.key, opts) : { nav: [], pages: [{ slug: 'home', title: 'Home', step_kind: 'page', position: 0, content: emptyContent() }] };
    // Brand Kit (D9): a new site starts from the project's approved kit
    // tokens when one exists; with no kit the theme defaults are unchanged.
    let kitTheme = {};
    try { const kit = await (await import('../brand-kit.js')).brandKitFor(scope.workspaceId, scope.projectId); if (kit && kit.source === 'kit') kitTheme = { primary: kit.primary || undefined, bg: kit.background || undefined, text: kit.text || undefined }; } catch { /* no kit, no theme change */ }
    const settings = cleanSettings({ nav: built.nav, theme: kitTheme }, { canCode: false });
    let r;
    try {
      r = await db.run('INSERT INTO site_sites (workspace_id, project_id, kind, name, slug, folder, settings, template_key, created_by) VALUES (?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, kind, name, slug, folder, json(settings), tpl?.key || '', scope.userId ?? null]);
    } catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'That site address is taken. Choose another'); throw e; }
    for (const pg of built.pages) {
      await verifyRefs(db, scope, collectRefs(pg.content));
      await db.run('INSERT INTO site_pages (workspace_id, project_id, site_id, slug, title, step_kind, position, content) VALUES (?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, r.insertId, pg.slug, pg.title, pg.step_kind, pg.position, json(pg.content)]);
    }
    await activity(db, scope, 'site.created', r.insertId, `${kind}: ${name}`);
    return { id: r.insertId, slug };
  });
}

export async function updateSite(scope, input) {
  return tx(async (db) => {
    const s = await ownedSite(scope, input.site_id, db);
    if (input.revision !== undefined && Number(input.revision) !== Number(s.revision)) fail(409, 'Someone else changed this site. Reload and try again');
    const name = input.name !== undefined ? str(input.name, { max: 160, min: 1, label: 'Name' }) : s.name;
    const folder = input.folder !== undefined ? R.text(input.folder, { max: 80, label: 'Folder' }) : s.folder;
    let slug = s.slug;
    if (input.slug !== undefined && String(input.slug) !== s.slug) {
      slug = R.siteSlug(input.slug);
      if (await db.get('SELECT id FROM site_sites WHERE slug=? AND id<>?', [slug, s.id])) fail(409, 'That site address is taken. Choose another');
    }
    const existing = parseSettings(s.settings);
    let settings = existing;
    if (input.settings !== undefined) {
      const raw = typeof input.settings === 'string' ? (() => { try { return JSON.parse(input.settings); } catch { return fail(400, 'Settings are not valid JSON'); } })() : input.settings;
      settings = cleanSettings(raw, { existing, canCode: !!scope.admin });
    }
    try {
      await db.run('UPDATE site_sites SET name=?, folder=?, slug=?, settings=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [name, folder, slug, json(settings), s.id, scope.workspaceId, scope.projectId]);
    } catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'That site address is taken. Choose another'); throw e; }
    await activity(db, scope, 'site.updated', s.id, name);
    return { id: s.id, slug };
  });
}

export async function archiveSite(scope, input) {
  return tx(async (db) => {
    const s = await ownedSite(scope, input.site_id, db);
    const restore = R.flag(input.restore);
    await db.run('UPDATE site_sites SET archived_at=?, status=? WHERE id=? AND workspace_id=? AND project_id=?', [restore ? null : new Date(), restore ? s.status : 'draft', s.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, restore ? 'site.restored' : 'site.archived', s.id, s.name);
    return { id: s.id };
  });
}

export async function duplicateSite(scope, input) {
  const src = await ownedSite(scope, input.site_id);
  const pages = await q('SELECT slug, title, step_kind, position, content FROM site_pages WHERE workspace_id=? AND project_id=? AND site_id=? ORDER BY position, id', [scope.workspaceId, scope.projectId, src.id]);
  const name = R.text(input.name || `${src.name} copy`, { max: 160, min: 1, label: 'Name' });
  const slug = await uniqueSlug(R.siteSlug(`${R.slugOf(name, { max: 40 })}`.padEnd(3, 'x')));
  return tx(async (db) => {
    const settings = parseSettings(src.settings);
    const r = await db.run('INSERT INTO site_sites (workspace_id, project_id, kind, name, slug, folder, settings, template_key, created_by) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, src.kind, name, slug, src.folder, json(settings), src.template_key, scope.userId ?? null]);
    for (const p of pages) await db.run('INSERT INTO site_pages (workspace_id, project_id, site_id, slug, title, step_kind, position, content) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, r.insertId, p.slug, p.title, p.step_kind, p.position, p.content]);
    await activity(db, scope, 'site.duplicated', r.insertId, `${src.name} -> ${name}`);
    return { id: r.insertId, slug };
  });
}

// ---------- publishing (admin only; the tool layer enforces it, and so do we) ----------
export async function publishSite(scope, input) {
  if (!scope.admin) fail(403, 'Only an owner or admin can publish a site');
  return tx(async (db) => {
    const s = await ownedSite(scope, input.site_id, db);
    const pages = await db.all('SELECT id FROM site_pages WHERE workspace_id=? AND project_id=? AND site_id=?', [scope.workspaceId, scope.projectId, s.id]);
    if (!pages.length) fail(400, 'Add a page first');
    await db.run('UPDATE site_pages SET published_content=content, published_title=title WHERE workspace_id=? AND project_id=? AND site_id=?', [scope.workspaceId, scope.projectId, s.id]);
    await db.run('UPDATE site_page_variants SET published_content=content WHERE workspace_id=? AND project_id=? AND site_id=?', [scope.workspaceId, scope.projectId, s.id]);
    await db.run("UPDATE site_sites SET status='published', published_settings=settings, published_at=CURRENT_TIMESTAMP(3), revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?", [s.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'site.published', s.id, `${s.name}: ${pages.length} page${pages.length === 1 ? '' : 's'}`);
    return { id: s.id, pages: pages.length };
  });
}
export async function unpublishSite(scope, input) {
  if (!scope.admin) fail(403, 'Only an owner or admin can unpublish a site');
  return tx(async (db) => {
    const s = await ownedSite(scope, input.site_id, db);
    await db.run("UPDATE site_sites SET status='draft', revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?", [s.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'site.unpublished', s.id, s.name);
    return { id: s.id };
  });
}

// ---------- draft preview share link (white-label: no RankHub name is printed on a public page) ----------
export async function makeShareLink(scope, input) {
  if (!scope.admin) fail(403, 'Only an owner or admin can make a share link');
  return tx(async (db) => {
    const s = await ownedSite(scope, input.site_id, db);
    if (R.flag(input.revoke)) {
      await db.run('UPDATE site_sites SET share_hash=NULL WHERE id=? AND workspace_id=? AND project_id=?', [s.id, scope.workspaceId, scope.projectId]);
      await activity(db, scope, 'site.share_revoked', s.id, s.name);
      return { id: s.id, revoked: true };
    }
    const token = newHexToken();
    await db.run('UPDATE site_sites SET share_hash=? WHERE id=? AND workspace_id=? AND project_id=?', [hashToken(token), s.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'site.share_made', s.id, s.name);
    return { id: s.id, token, path: `/site/${s.slug}/_share/${token}` };
  });
}

// ---------- pages ----------
export async function createPage(scope, input) {
  return tx(async (db) => {
    const s = await ownedSite(scope, input.site_id, db);
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM site_pages WHERE workspace_id=? AND project_id=? AND site_id=?', [scope.workspaceId, scope.projectId, s.id])).n);
    if (n >= MAX_PAGES_PER_SITE) fail(400, `Use up to ${MAX_PAGES_PER_SITE} pages per site`);
    const title = str(input.title, { max: 160, min: 1, label: 'Page title' });
    const slug = R.pageSlug(input.slug || title);
    const stepKind = STEP_KINDS.includes(input.step_kind) ? input.step_kind : 'page';
    const last = await db.get('SELECT COALESCE(MAX(position), -1) AS p FROM site_pages WHERE workspace_id=? AND project_id=? AND site_id=?', [scope.workspaceId, scope.projectId, s.id]);
    let content = emptyContent();
    if (input.copy_from) { const src = await ownedPage(scope, input.copy_from, db); content = cleanContent(parseContent(src.content), { canCode: !!scope.admin }); }
    try {
      const r = await db.run('INSERT INTO site_pages (workspace_id, project_id, site_id, slug, title, step_kind, position, content) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, s.id, slug, title, stepKind, Number(last.p) + 1, json(content)]);
      await db.run('UPDATE site_sites SET updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [s.id, scope.workspaceId, scope.projectId]);
      await activity(db, scope, 'site.page_created', r.insertId, `${s.name}: ${title}`);
      return { id: r.insertId, slug };
    } catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'Another page already uses that address'); throw e; }
  });
}
export async function updatePageMeta(scope, input) {
  return tx(async (db) => {
    const p = await ownedPage(scope, input.page_id, db);
    const title = input.title !== undefined ? str(input.title, { max: 160, min: 1, label: 'Page title' }) : p.title;
    const slug = input.slug !== undefined ? R.pageSlug(input.slug) : p.slug;
    const stepKind = input.step_kind !== undefined ? (STEP_KINDS.includes(input.step_kind) ? input.step_kind : fail(400, 'Unknown step type')) : p.step_kind;
    try {
      await db.run('UPDATE site_pages SET title=?, slug=?, step_kind=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [title, slug, stepKind, p.id, scope.workspaceId, scope.projectId]);
    } catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'Another page already uses that address'); throw e; }
    await activity(db, scope, 'site.page_updated', p.id, title);
    return { id: p.id, slug };
  });
}
export async function savePageContent(scope, input) {
  const raw = typeof input.content === 'string' ? (() => { try { return JSON.parse(input.content); } catch { return fail(400, 'The page could not be read. Reload the editor'); } })() : input.content;
  const content = cleanContent(raw, { canCode: !!scope.admin });
  return tx(async (db) => {
    const p = await ownedPage(scope, input.page_id, db);
    if (input.revision !== undefined && Number(input.revision) !== Number(p.revision)) fail(409, 'Someone else changed this page. Reload and try again');
    // Keep the existing tracking code when a non-admin saves: they cannot change it, and cannot erase it either.
    const before = parseContent(p.content);
    if (!scope.admin) content.head_code = before.head_code || '';
    await verifyRefs(db, scope, collectRefs(content));
    if (p.content && String(p.content) !== json(content)) await snapshotVersion(db, scope, p, 'save', p.content, p.revision); // W5.3 D-A4-001: what this save replaces stays restorable
    await db.run('UPDATE site_pages SET content=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [json(content), p.id, scope.workspaceId, scope.projectId]);
    await db.run('UPDATE site_sites SET updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [p.site_id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'site.page_saved', p.id, p.title);
    return { id: p.id, revision: Number(p.revision) + 1 };
  });
}
export async function reorderPages(scope, input) {
  const ids = (Array.isArray(input.order) ? input.order : String(input.order || '').split(',')).map((x) => idOf(x, 'Page'));
  return tx(async (db) => {
    const s = await ownedSite(scope, input.site_id, db);
    const rows = await db.all('SELECT id FROM site_pages WHERE workspace_id=? AND project_id=? AND site_id=?', [scope.workspaceId, scope.projectId, s.id]);
    if (rows.length !== ids.length || new Set(ids).size !== ids.length || !ids.every((id) => rows.some((r) => Number(r.id) === id))) fail(400, 'The order must list every page of this site once');
    for (let i = 0; i < ids.length; i++) await db.run('UPDATE site_pages SET position=? WHERE id=? AND workspace_id=? AND project_id=? AND site_id=?', [i, ids[i], scope.workspaceId, scope.projectId, s.id]);
    await activity(db, scope, 'site.pages_reordered', s.id, s.name);
    return { id: s.id };
  });
}
export async function movePage(scope, input) {
  const s = await ownedSite(scope, input.site_id);
  const rows = await q('SELECT id FROM site_pages WHERE workspace_id=? AND project_id=? AND site_id=? ORDER BY position, id', [scope.workspaceId, scope.projectId, s.id]);
  const i = rows.findIndex((r) => Number(r.id) === idOf(input.page_id, 'Page'));
  if (i < 0) fail(404, 'Page not found');
  const j = input.dir === 'up' ? i - 1 : i + 1;
  if (j < 0 || j >= rows.length) return { id: s.id };
  const ids = rows.map((r) => Number(r.id)); [ids[i], ids[j]] = [ids[j], ids[i]];
  return reorderPages(scope, { site_id: s.id, order: ids });
}
export async function deletePage(scope, input) {
  return tx(async (db) => {
    const p = await ownedPage(scope, input.page_id, db);
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM site_pages WHERE workspace_id=? AND project_id=? AND site_id=?', [scope.workspaceId, scope.projectId, p.site_id])).n);
    if (n <= 1) fail(409, 'A site needs at least one page');
    await db.run('DELETE FROM site_page_variants WHERE page_id=? AND workspace_id=? AND project_id=?', [p.id, scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM site_ab_tests WHERE page_id=? AND workspace_id=? AND project_id=?', [p.id, scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM site_pages WHERE id=? AND workspace_id=? AND project_id=?', [p.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'site.page_deleted', p.id, p.title);
    return { deleted: true };
  });
}

// ---------- page export / import (step import) ----------
export async function exportPage(scope, pageId) {
  const p = await ownedPage(scope, pageId);
  return { format: 'rankhub-page', version: 1, title: p.title, step_kind: p.step_kind, content: parseContent(p.content) };
}
export async function importPage(scope, input) {
  let doc = input.document;
  if (typeof doc === 'string') { try { doc = JSON.parse(doc); } catch { fail(400, 'That is not a page file'); } }
  if (!doc || doc.format !== 'rankhub-page' || doc.version !== 1) fail(400, 'That is not a RankHub page file');
  return importContent(scope, { site_id: input.site_id, title: doc.title, step_kind: doc.step_kind, content: doc.content, slug: input.slug });
}
// Shared by file import, URL import and WordPress migration: clean the content, drop what points outside this project, add the page.
export async function importContent(scope, { site_id, title, step_kind, content, slug }) {
  const cleaned = cleanContent(content, { canCode: !!scope.admin });
  return tx(async (db) => {
    const s = await ownedSite(scope, site_id, db);
    const dropped = await stripUnknownRefs(db, scope, cleaned);
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM site_pages WHERE workspace_id=? AND project_id=? AND site_id=?', [scope.workspaceId, scope.projectId, s.id])).n);
    if (n >= MAX_PAGES_PER_SITE) fail(400, `Use up to ${MAX_PAGES_PER_SITE} pages per site`);
    const t = str(title || 'Imported page', { max: 160, min: 1, label: 'Page title' });
    const base = R.pageSlug(slug || t);
    const last = await db.get('SELECT COALESCE(MAX(position), -1) AS p FROM site_pages WHERE workspace_id=? AND project_id=? AND site_id=?', [scope.workspaceId, scope.projectId, s.id]);
    for (let i = 0; i < 6; i++) {
      const cand = i === 0 ? base : `${base.slice(0, 54)}-${crypto.randomBytes(2).toString('hex')}`;
      try {
        const r = await db.run('INSERT INTO site_pages (workspace_id, project_id, site_id, slug, title, step_kind, position, content) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, s.id, cand, t, STEP_KINDS.includes(step_kind) ? step_kind : 'page', Number(last.p) + 1, json(cleaned)]);
        await activity(db, scope, 'site.page_imported', r.insertId, `${s.name}: ${t}`);
        return { id: r.insertId, slug: cand, dropped };
      } catch (e) { if (e.code !== 'ER_DUP_ENTRY') throw e; }
    }
    return fail(409, 'Could not find a free page address');
  });
}

// ---------- saved sections ----------
export async function listSaved(scope) {
  return q('SELECT id, name, kind, workspace_wide, project_id, created_at, updated_at FROM site_saved_sections WHERE workspace_id=? AND (project_id=? OR workspace_wide=1) AND archived_at IS NULL ORDER BY name LIMIT 300', [scope.workspaceId, scope.projectId]);
}
export async function getSaved(scope, id) {
  const r = await one('SELECT * FROM site_saved_sections WHERE id=? AND workspace_id=? AND (project_id=? OR workspace_wide=1) AND archived_at IS NULL', [idOf(id, 'Saved section'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Saved section not found');
  return { ...r, sections: parseContent(r.content).sections || [] };
}
// Save one section of a page (or a pasted section) to the library. kind=global is shared live; saved is copied on insert.
export async function saveSection(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Name' });
  const kind = input.kind === 'global' ? 'global' : 'saved';
  const wide = R.flag(input.workspace_wide) ? 1 : 0;
  let sections;
  if (input.page_id) {
    const page = await ownedPage(scope, input.page_id);
    const found = (parseContent(page.content).sections || []).find((s) => s.id === String(input.section_id));
    if (!found) fail(404, 'Section not found on that page');
    sections = [found];
  } else {
    const raw = typeof input.content === 'string' ? (() => { try { return JSON.parse(input.content); } catch { return fail(400, 'Section is not valid JSON'); } })() : input.content;
    sections = (Array.isArray(raw?.sections) ? raw.sections : []);
  }
  const cleaned = cleanContent({ sections });
  if (!cleaned.sections.length) fail(400, 'Choose a section to save');
  if (cleaned.sections.some((s) => s.columns.some((c) => c.elements.some((e) => e.type === 'saved')))) fail(400, 'A saved section cannot contain another saved section');
  return tx(async (db) => {
    await verifyRefs(db, scope, collectRefs(cleaned));
    if (input.saved_id) {
      const own = await db.get('SELECT id FROM site_saved_sections WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.saved_id, 'Saved section'), scope.workspaceId, scope.projectId]);
      if (!own) fail(404, 'Saved section not found');
      await db.run('UPDATE site_saved_sections SET name=?, kind=?, workspace_wide=?, content=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [name, kind, wide, json({ sections: cleaned.sections }), own.id, scope.workspaceId, scope.projectId]);
      await activity(db, scope, 'site.section_updated', own.id, name);
      return { id: own.id };
    }
    const r = await db.run('INSERT INTO site_saved_sections (workspace_id, project_id, name, kind, workspace_wide, content, created_by) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, kind, wide, json({ sections: cleaned.sections }), scope.userId ?? null]);
    await activity(db, scope, 'site.section_saved', r.insertId, `${kind}: ${name}`);
    return { id: r.insertId };
  });
}
export async function deleteSaved(scope, input) {
  const r = await q('UPDATE site_saved_sections SET archived_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.saved_id, 'Saved section'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Saved section not found');
  return { deleted: true };
}
// Add a saved section to the end of a page: a global one becomes a pointer, a saved one is copied (with fresh ids).
export async function insertSaved(scope, input) {
  const saved = await getSaved(scope, input.saved_id);
  const page = await ownedPage(scope, input.page_id);
  const content = parseContent(page.content);
  const copy = saved.kind === 'global'
    ? { columns: [{ span: 12, elements: [{ type: 'saved', section_id: String(saved.id) }] }], pad: 'none', width: 'full' }
    : JSON.parse(JSON.stringify(saved.sections[0] || {}).replace(/"id":"[a-f0-9]{8}"/g, () => `"id":"${crypto.randomBytes(4).toString('hex')}"`));
  content.sections = [...(content.sections || []), copy];
  return savePageContent(scope, { page_id: page.id, content });
}

// ---------- audit log for sites (GHL-658): the CRM activity rows this module writes ----------
export async function siteAudit(scope, { limit = 200 } = {}) {
  return q("SELECT a.id, a.action, a.entity_id, a.detail, a.created_at, u.email AS actor FROM crm_activity a LEFT JOIN users u ON u.id=a.actor_id AND u.workspace_id=a.workspace_id WHERE a.workspace_id=? AND a.project_id=? AND a.action LIKE 'site.%' ORDER BY a.id DESC LIMIT ?",
    [scope.workspaceId, scope.projectId, Math.min(500, Math.max(1, Number(limit) || 200))]);
}

export { SITE_KINDS, STEP_KINDS };
