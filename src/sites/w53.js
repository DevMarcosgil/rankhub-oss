// GHL parity W5.3 data layer: version history of a page draft, saved single elements, uploaded fonts, and the pageview workflow trigger.
// Every function takes scope = { workspaceId, projectId, userId, admin } from the signed-in session (same as store.js); nothing here reads a
// workspace or project from request input. The public side (font file, pageview) takes its scope from the site row it was asked about.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import { consumeRateLimit } from '../security.js';
import { normalizeIngest, raiseIngest } from '../crm/workflow-ingest.js';
import * as R from './rules.js';
import { cleanContent, cleanElement, parseContent, collectRefs, walkElements } from './blocks.js';
import { FONT_TYPES, fontKind, cleanFontName, cleanFontList, MAX_FONTS, MAX_FONT_BYTES } from './w53-rules.js';
import { ownedPage, ownedSite, verifyRefs, parseSettings, savePageContent } from './store.js';

const json = (o) => JSON.stringify(o);
export const MAX_VERSIONS = 50;
export const MAX_SAVED_ELEMENTS = 200;
export { cleanFontList };

// ---------- version history (D-A4-001) ----------
// Called inside the save transaction with the content that is about to be replaced.
export async function snapshotVersion(db, scope, page, kind, content, revision) {
  if (!content) return;
  await db.run('INSERT INTO site_page_versions (workspace_id, project_id, site_id, page_id, kind, revision, content, created_by) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, page.site_id, page.id, kind, Number(revision) || 0, String(content), scope.userId ?? null]);
  await db.run(`DELETE FROM site_page_versions WHERE workspace_id=? AND project_id=? AND page_id=? AND kind<>'auto' AND id NOT IN (SELECT id FROM (SELECT id FROM site_page_versions WHERE workspace_id=? AND project_id=? AND page_id=? AND kind<>'auto' ORDER BY id DESC LIMIT ${MAX_VERSIONS}) keep)`, [scope.workspaceId, scope.projectId, page.id, scope.workspaceId, scope.projectId, page.id]);
}
export async function listVersions(scope, pageId) {
  const p = await ownedPage(scope, pageId);
  return q('SELECT id, kind, revision, created_at, created_by, LENGTH(content) AS bytes FROM site_page_versions WHERE workspace_id=? AND project_id=? AND page_id=? ORDER BY id DESC LIMIT 60', [scope.workspaceId, scope.projectId, p.id]);
}
// The timed auto-save: one slot per page, kept apart from the draft (so the draft, its revision and what is live do not change).
export async function autosavePage(scope, input) {
  const raw = typeof input.content === 'string' ? (() => { try { return JSON.parse(input.content); } catch { return fail(400, 'The page could not be read'); } })() : input.content;
  const content = cleanContent(raw, { canCode: !!scope.admin });
  return tx(async (db) => {
    const p = await ownedPage(scope, input.page_id, db);
    const body = json(content);
    const slot = await db.get("SELECT id FROM site_page_versions WHERE workspace_id=? AND project_id=? AND page_id=? AND kind='auto' LIMIT 1", [scope.workspaceId, scope.projectId, p.id]);
    if (slot) await db.run('UPDATE site_page_versions SET content=?, revision=?, created_by=?, created_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [body, Number(p.revision), scope.userId ?? null, slot.id, scope.workspaceId, scope.projectId]);
    else await db.run("INSERT INTO site_page_versions (workspace_id, project_id, site_id, page_id, kind, revision, content, created_by) VALUES (?,?,?,?,'auto',?,?,?)", [scope.workspaceId, scope.projectId, p.site_id, p.id, Number(p.revision), body, scope.userId ?? null]);
    return { id: p.id, autosaved: true };
  });
}
// Puts an earlier version back as the draft. The draft it replaces is kept as a version first, so a restore can itself be undone.
export async function restoreVersion(scope, input) {
  return tx(async (db) => {
    const p = await ownedPage(scope, input.page_id, db);
    const v = await db.get('SELECT * FROM site_page_versions WHERE id=? AND workspace_id=? AND project_id=? AND page_id=?', [idOf(input.version_id, 'Version'), scope.workspaceId, scope.projectId, p.id]);
    if (!v) fail(404, 'Version not found');
    let content;
    try { content = cleanContent(parseContent(v.content), { canCode: true }); } catch { fail(400, 'That version can no longer be opened'); }
    const before = parseContent(p.content);
    if (!scope.admin) content.head_code = before.head_code || ''; // a member cannot change or erase the tracking code by restoring
    await verifyRefs(db, scope, collectRefs(content));
    await snapshotVersion(db, scope, p, 'restore', p.content, p.revision);
    await db.run('UPDATE site_pages SET content=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [json(content), p.id, scope.workspaceId, scope.projectId]);
    await db.run('UPDATE site_sites SET updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [p.site_id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'site.page_restored', p.id, `${p.title}: version ${v.id}`);
    return { id: p.id, revision: Number(p.revision) + 1 };
  });
}

// ---------- saved single elements (D-A4-009) ----------
export async function listSavedElements(scope) {
  return q('SELECT id, name, element_type, workspace_wide, project_id, created_at FROM site_saved_elements WHERE workspace_id=? AND (project_id=? OR workspace_wide=1) AND archived_at IS NULL ORDER BY name LIMIT 300', [scope.workspaceId, scope.projectId]);
}
async function getSavedElement(scope, id, db = { get: one }) {
  const r = await db.get('SELECT * FROM site_saved_elements WHERE id=? AND workspace_id=? AND (project_id=? OR workspace_wide=1) AND archived_at IS NULL', [idOf(id, 'Saved element'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Saved element not found');
  return r;
}
const hasToggle = (el) => { let found = el.type === 'button' && el.action === 'toggle'; walkElements([{ columns: [{ elements: [el] }] }], (e) => { if (e.type === 'button' && e.action === 'toggle') found = true; }); return found; };
// Saves one element of a page (by its id) or a pasted element to the library.
export async function saveElement(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Name' });
  const wide = R.flag(input.workspace_wide) ? 1 : 0;
  let raw;
  if (input.page_id) {
    const page = await ownedPage(scope, input.page_id);
    let found = null;
    walkElements(parseContent(page.content).sections, (e) => { if (!found && e.id === String(input.element_id)) found = e; });
    if (!found) fail(404, 'Element not found on that page. Save the page first');
    raw = found;
  } else raw = typeof input.content === 'string' ? (() => { try { return JSON.parse(input.content); } catch { return fail(400, 'Element is not valid JSON'); } })() : input.content;
  if (raw?.type === 'saved') fail(400, 'A saved section cannot be saved as an element');
  const el = cleanElement(raw);
  if (hasToggle(el)) fail(400, 'A button that shows or hides other elements points at things on one page, so it cannot be saved on its own');
  return tx(async (db) => {
    await verifyRefs(db, scope, collectRefs({ sections: [{ columns: [{ elements: [el] }] }] }));
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM site_saved_elements WHERE workspace_id=? AND project_id=? AND archived_at IS NULL', [scope.workspaceId, scope.projectId])).n);
    if (n >= MAX_SAVED_ELEMENTS) fail(400, `Use up to ${MAX_SAVED_ELEMENTS} saved elements per project`);
    const r = await db.run('INSERT INTO site_saved_elements (workspace_id, project_id, name, element_type, workspace_wide, content, created_by) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, el.type, wide, json(el), scope.userId ?? null]);
    await activity(db, scope, 'site.element_saved', r.insertId, `${el.type}: ${name}`);
    return { id: r.insertId };
  });
}
export async function deleteSavedElement(scope, input) {
  const r = await q('UPDATE site_saved_elements SET archived_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.saved_id, 'Saved element'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Saved element not found');
  return { deleted: true };
}
// Adds a copy (with fresh ids) to the end of a page, in a section of its own.
export async function insertSavedElement(scope, input) {
  const saved = await getSavedElement(scope, input.saved_id);
  const page = await ownedPage(scope, input.page_id);
  const el = JSON.parse(String(saved.content).replace(/"id":"[a-f0-9]{8}"/g, () => `"id":"${crypto.randomBytes(4).toString('hex')}"`));
  const content = parseContent(page.content);
  content.sections = [...(content.sections || []), { pad: 'small', width: 'normal', columns: [{ span: 12, elements: [el] }] }];
  return savePageContent(scope, { page_id: page.id, content });
}

// ---------- custom fonts (D-A4-012) ----------
export async function uploadFont(scope, input) {
  const name = cleanFontName(input.name);
  const b64 = String(input.data ?? '').replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
  if (!b64 || b64.length > Math.ceil(MAX_FONT_BYTES * 4 / 3) + 8 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) fail(400, `Choose a font file up to ${Math.round(MAX_FONT_BYTES / 1024)} KB`);
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length || buf.length > MAX_FONT_BYTES) fail(400, `Choose a font file up to ${Math.round(MAX_FONT_BYTES / 1024)} KB`);
  const ext = fontKind(buf);
  if (!ext) fail(400, 'That is not a font file. Use .woff2, .woff, .ttf or .otf');
  return tx(async (db) => {
    const s = await ownedSite(scope, input.site_id, db);
    const settings = parseSettings(s.settings);
    const list = cleanFontList(settings.fonts);
    if (list.length >= MAX_FONTS) fail(400, `Use up to ${MAX_FONTS} fonts per site`);
    if (list.some((f) => f.name.toLowerCase() === name.toLowerCase())) fail(409, 'A font with that name is already on this site');
    const r = await db.run('INSERT INTO site_fonts (workspace_id, project_id, site_id, name, ext, bytes, data, created_by) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, s.id, name, ext, buf.length, buf, scope.userId ?? null]);
    settings.fonts = [...list, { name, id: String(r.insertId), ext }];
    await db.run('UPDATE site_sites SET settings=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [json(settings), s.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'site.font_added', r.insertId, `${s.name}: ${name}`);
    return { id: r.insertId, name, ext };
  });
}
export async function deleteFont(scope, input) {
  return tx(async (db) => {
    const s = await ownedSite(scope, input.site_id, db);
    const id = idOf(input.font_id, 'Font');
    const row = await db.get('SELECT id, name FROM site_fonts WHERE id=? AND site_id=? AND workspace_id=? AND project_id=?', [id, s.id, scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Font not found');
    await db.run('DELETE FROM site_fonts WHERE id=? AND site_id=? AND workspace_id=? AND project_id=?', [id, s.id, scope.workspaceId, scope.projectId]);
    const settings = parseSettings(s.settings);
    settings.fonts = cleanFontList(settings.fonts).filter((f) => String(f.id) !== String(id));
    await db.run('UPDATE site_sites SET settings=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [json(settings), s.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'site.font_removed', id, `${s.name}: ${row.name}`);
    return { deleted: true };
  });
}
// Public: the file of a font that belongs to THIS site (the site came from the address, the font must be its own). Safe type, no sniffing.
export async function serveFont(reply, site, fontId, ext) {
  const f = await one('SELECT ext, data FROM site_fonts WHERE id=? AND site_id=? AND workspace_id=? AND project_id=?', [Number(fontId), site.id, site.workspace_id, site.project_id]);
  if (!f || f.ext !== ext || !FONT_TYPES[f.ext]) return reply.code(404).type('text/plain; charset=utf-8').header('Cache-Control', 'no-store').send('Not found');
  return reply.code(200).type(FONT_TYPES[f.ext]).header('Cache-Control', 'public, max-age=86400').header('X-Content-Type-Options', 'nosniff')
    .header('Access-Control-Allow-Origin', '*').header('Cross-Origin-Resource-Policy', 'cross-origin').header('Content-Security-Policy', "default-src 'none'; sandbox").send(f.data);
}

// ---------- pageview workflow trigger (D-A4-024) ----------
// A visit by a person we can name: they arrived through a link signed for them (?rhc=<contact>.<signature>). The signature covers the
// contact AND this site's workspace and project, so a link made for one workspace opens nothing in another.
const secret = () => config.sessionSecret || 'dev-only-secret';
export const pageviewSig = (workspaceId, projectId, contactId) => crypto.createHmac('sha256', secret()).update(`pageview:${workspaceId}:${projectId}:${contactId}`).digest('hex').slice(0, 20);
export const pageviewKey = (workspaceId, projectId, contactId) => `${contactId}.${pageviewSig(workspaceId, projectId, contactId)}`;
export function contactOfPageviewKey(site, key) {
  const m = /^(\d{1,15})\.([a-f0-9]{20})$/.exec(String(key || ''));
  if (!m) return null;
  const want = Buffer.from(pageviewSig(site.workspace_id, site.project_id, m[1])); const got = Buffer.from(m[2]);
  return want.length === got.length && crypto.timingSafeEqual(want, got) ? Number(m[1]) : null;
}
// Staff action: a link to one of this project's pages that raises the trigger for one of this project's contacts.
export async function pageviewLink(scope, input) {
  const page = await ownedPage(scope, input.page_id);
  const site = await ownedSite(scope, page.site_id);
  const c = await one('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL', [idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Contact not found');
  const base = String(config.appUrl || '').replace(/\/+$/, '');
  return { url: `${base}/site/${site.slug}/${page.slug}?rhc=${pageviewKey(scope.workspaceId, scope.projectId, c.id)}` };
}
// Public, never throws. The scope comes from the site row (the address the visitor asked for), never from anything the visitor sent.
export async function raisePageview(site, { url, title, referrer, query, contactId }) {
  try {
    if (!contactId) return false;
    if (!await consumeRateLimit(`site-pv:${site.id}`, { limit: 300, seconds: 60 })) return false;
    const live = await one("SELECT 1 AS x FROM crm_workflows WHERE workspace_id=? AND project_id=? AND status='published' AND trigger_type='funnel_website_pageview' LIMIT 1", [site.workspace_id, site.project_id]);
    if (!live) return false;
    const payload = normalizeIngest('funnel_website_pageview', { url, title, referrer, utm_source: query?.utm_source, utm_medium: query?.utm_medium, utm_campaign: query?.utm_campaign });
    const scope = { workspaceId: site.workspace_id, projectId: site.project_id, userId: null };
    return await tx(async (db) => {
      const c = await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL', [contactId, scope.workspaceId, scope.projectId]);
      return c ? raiseIngest(db, scope, 'funnel_website_pageview', c.id, { ...payload, source: 'site' }) : false;
    });
  } catch (e) { if (!e.crm && !e.status) console.error('site pageview failed:', e.message); return false; }
}
