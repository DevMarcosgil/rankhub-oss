// SITE_LIVE_EDIT service layer: the one handler layer behind both the REST routes
// (src/api/site-live-edit.js) and the MCP site_* tools (which are thin calls into those routes).
// It edits a native site's DRAFT settings only: theme tokens, the live-edit CSS layer and the
// site's real feature toggles. A write is effective for the draft/preview render immediately —
// pages are drawn from the database per request and page HTML is never cached, so there is no
// cache to bust. Nothing here publishes: publish() is a thin call into store.publishSite, and
// the API layer makes it confirm-gated. Every write snapshots the full draft settings into
// site_style_versions (migration 905) and lands on the same activity log the builder writes to.
import { q } from '../db.js';
import { tx, fail, activity } from '../crm/store.js';
import { ownedSite, getSite, cleanSettings, parseSettings, publishSite } from './store.js';
import * as R from './rules.js';
import { FONTS } from './blocks.js';

const json = (o) => JSON.stringify(o);
const adminOnly = (scope) => { if (!scope.admin) fail(403, 'Only an owner or admin can change a site\'s style'); };

// ---------- theme tokens ----------
const COLOR_KEYS = ['primary', 'bg', 'text', 'accent'];
const THEME_KEYS = [...COLOR_KEYS, 'font', 'radius', 'mode', 'spacing'];
const RADII = ['sharp', 'soft', 'round'];
const MODES = ['light', 'dark'];
const SPACINGS = ['compact', 'normal', 'roomy'];

export function themeOf(settings) { return (settings && settings.theme) || {}; }

export async function getTheme(scope, input) {
  const s = await getSite(scope, input.site_id);
  return { site_id: s.id, theme: themeOf(s.settings), fonts: Object.keys(FONTS), radii: RADII, modes: MODES, spacings: SPACINGS, published_theme: s.published_settings ? themeOf(s.published_settings) : null };
}

function cleanThemePatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(400, 'Send a theme object');
  const patch = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!THEME_KEYS.includes(k)) fail(400, `Unknown theme token "${k}". Tokens: ${THEME_KEYS.join(', ')}`);
    if (COLOR_KEYS.includes(k)) { patch[k] = v === '' && k === 'accent' ? '' : R.color(v, ''); if (k !== 'accent' && !patch[k]) fail(400, `${k} must be a colour like #1f6feb`); }
    else if (k === 'font') { if (!Object.keys(FONTS).includes(String(v))) fail(400, `font must be one of: ${Object.keys(FONTS).join(', ')} (uploaded fonts apply per element in the builder)`); patch.font = String(v); }
    else if (k === 'radius') patch.radius = R.pick(v, RADII, '', 'Corners');
    else if (k === 'mode') patch.mode = R.pick(v, MODES, '', 'Colour mode');
    else if (k === 'spacing') patch.spacing = R.pick(v, SPACINGS, '', 'Spacing');
  }
  if (!Object.keys(patch).length) fail(400, `Send at least one theme token: ${THEME_KEYS.join(', ')}`);
  return patch;
}

// ---------- the write path every live-edit write shares ----------
async function writeSettings(scope, siteId, kind, summary, mutate) {
  adminOnly(scope);
  return tx(async (db) => {
    const s = await ownedSite(scope, siteId, db);
    const existing = parseSettings(s.settings);
    const draft = JSON.parse(JSON.stringify(existing));
    mutate(draft);
    const cleaned = cleanSettings(draft, { existing, canCode: !!scope.admin });
    await db.run('UPDATE site_sites SET settings=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [json(cleaned), s.id, scope.workspaceId, scope.projectId]);
    const v = await db.run('INSERT INTO site_style_versions (workspace_id, project_id, site_id, kind, summary, settings, created_by) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, s.id, kind, String(summary).slice(0, 255), json(cleaned), scope.userId ?? null]);
    await activity(db, scope, 'site.style', s.id, `${kind}: ${summary}`);
    return { site_id: s.id, version_id: Number(v.insertId), settings: cleaned };
  });
}

export async function setTheme(scope, input) {
  const patch = cleanThemePatch(input.theme);
  const r = await writeSettings(scope, input.site_id, 'theme', Object.entries(patch).map(([k, v]) => `${k}=${v || '(cleared)'}`).join(', '), (draft) => { draft.theme = { ...themeOf(draft), ...patch }; });
  return { site_id: r.site_id, version_id: r.version_id, theme: themeOf(r.settings) };
}

// ---------- custom CSS (the live-edit layer, settings.live_css) ----------
export async function getCss(scope, input) {
  const s = await getSite(scope, input.site_id);
  return { site_id: s.id, css: s.settings.live_css || '', builder_css: s.settings.css || '', max_chars: 20000 };
}

export async function setCss(scope, input) {
  if (typeof input.css !== 'string') fail(400, 'Send css as a string (an empty string clears the layer)');
  const css = R.cleanCss(input.css); // the sanitizer, shared with the builder: refuses <, @import, expression(), javascript:/vbscript: URLs, behavior:, -moz-binding; url() must be https://; 20,000 characters at most
  const r = await writeSettings(scope, input.site_id, 'css', css ? `${css.length} characters` : 'cleared', (draft) => { draft.live_css = css; });
  return { site_id: r.site_id, version_id: r.version_id, css };
}

// ---------- feature toggles (only switches the site model really has) ----------
export const FEATURES = [
  { name: 'white_label', label: 'White label (no RankHub name on public pages)', path: ['white_label'] },
  { name: 'agent_documents', label: 'Agent documents (llms.txt / markdown for AI agents)', path: ['agent_documents'] },
  { name: 'hide_from_search', label: 'Hide the whole site from search engines (noindex)', path: ['seo', 'noindex'] },
  { name: 'cookie_banner', label: 'Cookie consent banner', path: ['cookie', 'enabled'] },
  { name: 'business_schema', label: 'Automatic LocalBusiness schema from the business details', path: ['business', 'auto'] },
  { name: 'blog_search', label: 'Blog search box', path: ['blog', 'search'] },
  { name: 'blog_comments', label: 'Blog comments', path: ['blog', 'comments'] },
  { name: 'blog_subscribe', label: 'Blog subscribe box', path: ['blog', 'subscribe'] },
  { name: 'blog_toc', label: 'Blog table of contents', path: ['blog', 'toc'] },
  { name: 'blog_author_box', label: 'Blog author box', path: ['blog', 'author_box'] },
  { name: 'blog_related', label: 'Blog related posts', path: ['blog', 'related'] },
];
const featureByName = (name) => FEATURES.find((f) => f.name === name);
const atPath = (o, path) => path.reduce((a, k) => (a && typeof a === 'object' ? a[k] : undefined), o);
function setPath(o, path, v) { let a = o; for (const k of path.slice(0, -1)) { if (!a[k] || typeof a[k] !== 'object') a[k] = {}; a = a[k]; } a[path[path.length - 1]] = v; }

export async function listFeatures(scope, input) {
  const s = await getSite(scope, input.site_id);
  return { site_id: s.id, features: FEATURES.map((f) => ({ name: f.name, label: f.label, enabled: atPath(s.settings, f.path) === true, published_enabled: s.published_settings ? atPath(s.published_settings, f.path) === true : null })) };
}

export async function setFeature(scope, input) {
  const f = featureByName(String(input.feature || ''));
  if (!f) fail(400, `Unknown feature "${input.feature}". Features: ${FEATURES.map((x) => x.name).join(', ')}`);
  if (typeof input.enabled !== 'boolean') fail(400, 'Send enabled as true or false');
  const r = await writeSettings(scope, input.site_id, 'feature', `${f.name} ${input.enabled ? 'on' : 'off'}`, (draft) => setPath(draft, f.path, input.enabled));
  return { site_id: r.site_id, version_id: r.version_id, feature: f.name, enabled: atPath(r.settings, f.path) === true };
}

// ---------- history + rollback ----------
export async function history(scope, input) {
  const s = await ownedSite(scope, input.site_id);
  const rows = await q('SELECT id, kind, summary, created_by, created_at FROM site_style_versions WHERE workspace_id=? AND project_id=? AND site_id=? ORDER BY id DESC LIMIT 60', [scope.workspaceId, scope.projectId, s.id]);
  return { site_id: s.id, versions: rows.map((r) => ({ id: Number(r.id), kind: r.kind, summary: r.summary, actor: r.created_by != null ? Number(r.created_by) : null, created_at: r.created_at })) };
}

export async function rollback(scope, input) {
  adminOnly(scope);
  return tx(async (db) => {
    const s = await ownedSite(scope, input.site_id, db);
    const v = await db.get('SELECT * FROM site_style_versions WHERE id=? AND workspace_id=? AND project_id=? AND site_id=?', [Number(input.version_id) || 0, scope.workspaceId, scope.projectId, s.id]);
    if (!v) fail(404, 'That style version is not in this site\'s history');
    const restored = parseSettings(v.settings); // snapshots were cleaned when written; restore is verbatim
    await db.run('UPDATE site_sites SET settings=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [json(restored), s.id, scope.workspaceId, scope.projectId]);
    const summary = `Back to version ${Number(v.id)} (${v.kind})`;
    const nv = await db.run('INSERT INTO site_style_versions (workspace_id, project_id, site_id, kind, summary, settings, created_by) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, s.id, 'rollback', summary, json(restored), scope.userId ?? null]);
    await activity(db, scope, 'site.style', s.id, `rollback: ${summary}`);
    return { site_id: s.id, version_id: Number(nv.insertId), restored_version_id: Number(v.id), theme: themeOf(restored), css: restored.live_css || '' };
  });
}

// ---------- publish (thin call into the existing path; the API layer confirm-gates it) ----------
export async function publish(scope, input) {
  adminOnly(scope);
  const r = await publishSite(scope, { site_id: input.site_id });
  return { site_id: r.id, pages: r.pages, published: true };
}
