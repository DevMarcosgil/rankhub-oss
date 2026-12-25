// Brand Kit (Dec 20, 2026, owner ruling D1-D9 with the recommended defaults).
//
// ONE kit per project (D1): versioned rows in project_brand_kits -- at most one
// 'draft' and one 'approved' row per (workspace_id, project_id); approving a
// draft supersedes the previous approved row. Edits to an approved kit create
// a new draft version (D5); logo FILE swaps on the live kit save directly.
//
// ONE resolver (D4): brandKitFor(workspace, project) returns the approved kit
// when one exists, otherwise falls back to today's chain (project KV ->
// workspace KV -> brand_key palette -> neutral) so no existing surface changes
// appearance on day one. At approval the kit ALSO writes through to the legacy
// stores consumers already read (project KV branding keys, the default Brand
// Board, projects.settings.brand_voice, empty estimator link colours). Each
// consumer uses exactly one path, named here:
//   - Documents (proposals + invoices): RESOLVER-read via doc-brand.js seam.
//   - Estimator links + website builder: RESOLVER-read at render/create time.
//   - CRM emails / legacy surfaces: WRITE-THROUGH (Brand Board + KV).
//
// Extraction (D2): importing a website produces a DRAFT with per-field source
// + confidence. When a field disagrees with the existing document palette the
// draft pre-selects the EXISTING document palette; neither auto-wins -- the
// conflict is listed for the owner to pick per field on the review screen.
//
// Writes (D6): owner/admin only, plain-language 403 otherwise. AI/MCP callers
// may create/edit drafts and run extraction, but approveKit refuses unless the
// caller carries an owner/admin role (UI session or owner/admin-role key).
import { q, one } from './db.js';
import { fail, str, tx } from './crm/store.js';
import { docLogo } from './crm/doc-brand-core.js';
import { readProjectBranding } from './field/project-branding.js';
import { branding as workspaceBranding, setSetting } from './field/settings.js';
import { getBrandPaletteTokens } from './ros/d4.js';

export const KIT_FIELDS = ['primary', 'accent', 'background', 'surface', 'text', 'font_heading', 'font_body', 'font_utility', 'logo_light_bg', 'logo_dark_bg', 'logo_icon', 'voice', 'photo_style', 'credential_line'];
const COLOR_FIELDS = ['primary', 'accent', 'background', 'surface', 'text'];
const FONT_FIELDS = ['font_heading', 'font_body', 'font_utility'];
const LOGO_FIELDS = ['logo_light_bg', 'logo_dark_bg', 'logo_icon'];
const HEX = /^#[0-9a-f]{6}$/i;
const FONT = /^[A-Za-z0-9][A-Za-z0-9 _,'"-]{0,79}$/;

// Trade presets for the wizard's third door ("Start from a palette").
export const TRADE_PRESETS = Object.freeze([
  { key: 'roofing', label: 'Roofing — Navy & Amber', primary: '#0F2942', accent: '#D97706', background: '#FFFFFF', surface: '#F8FAFC', text: '#0F172A' },
  { key: 'trades', label: 'Trades — Charcoal & Burnt Orange', primary: '#111827', accent: '#C2410C', background: '#FFFFFF', surface: '#F9FAFB', text: '#111827' },
  { key: 'clean', label: 'Clean Local — Slate & Blue', primary: '#0F172A', accent: '#1E3A8A', background: '#FFFFFF', surface: '#F8FAFC', text: '#0F172A' },
  { key: 'green', label: 'Green Services — Deep Green & Gold', primary: '#14532D', accent: '#B45309', background: '#FFFFFF', surface: '#F7FEE7', text: '#1A2E1A' },
]);

export function normalizeHex(v, label = 'Colour') {
  const s = String(v ?? '').trim();
  if (!s) return '';
  if (!HEX.test(s)) fail(400, `${label} must be a hex colour like #0f2942.`);
  return s.toLowerCase();
}

// Logo validation reuses docLogo() for data URLs (PNG/JPEG, <=200 KB); an
// https URL is also accepted. SVG is refused, exactly as documents refuse it.
export function kitLogo(v, label = 'Logo') {
  const s = String(v ?? '').trim();
  if (!s) return '';
  if (s.startsWith('data:')) {
    if (!docLogo(s)) fail(400, `${label} must be a PNG or JPEG image up to 200 KB (SVG is not accepted).`);
    return s;
  }
  if (s.length > 500 || !/^https:\/\/[^\s"'<>()\\]+$/.test(s)) fail(400, `${label} must be an uploaded PNG/JPEG image or an https:// address (SVG is not accepted).`);
  return s;
}

// ---- WCAG contrast (design section 3 rule) ----
const lin = (c) => { const x = c / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
export function contrastRatio(a, b) {
  const lum = (hex) => { const n = parseInt(hex.slice(1), 16); return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255); };
  if (!HEX.test(a || '') || !HEX.test(b || '')) return null;
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
}
// Accents failing AA-normal on the kit background are flagged at approval.
export function accentWarning(kit) {
  const bg = kit.background || '#ffffff';
  const ratio = contrastRatio(kit.accent, bg);
  if (ratio == null) return null;
  return ratio >= 4.5 ? null : { field: 'accent', ratio, note: `Accent ${kit.accent} on ${bg} is ${ratio}:1 — headlines/buttons only, never body text.` };
}

// ---- normalization ----
export function normalizeKit(input = {}, { partial = false } = {}) {
  const out = {};
  for (const f of COLOR_FIELDS) {
    const raw = input[f] ?? input[f + '_hex'];
    if (raw === undefined && partial) continue;
    out[f] = normalizeHex(raw ?? '', f[0].toUpperCase() + f.slice(1));
  }
  for (const f of FONT_FIELDS) {
    const raw = input[f];
    if (raw === undefined && partial) continue;
    const v = str(raw ?? '', { max: 80, label: f.replace('_', ' ') });
    if (v && !FONT.test(v)) fail(400, `The ${f.replace('_', ' ')} name can use letters, numbers, spaces and - _ ' " only.`);
    out[f] = v;
  }
  for (const f of LOGO_FIELDS) {
    const raw = input[f];
    if (raw === undefined && partial) continue;
    out[f] = kitLogo(raw ?? '', f.replace(/_/g, ' '));
  }
  if (input.voice !== undefined || !partial) out.voice = str(input.voice ?? '', { max: 600, label: 'Brand voice' });
  if (input.photo_style !== undefined || !partial) out.photo_style = str(input.photo_style ?? '', { max: 300, label: 'Photo style' });
  if (input.credential_line !== undefined || !partial) out.credential_line = str(input.credential_line ?? '', { max: 300, label: 'Credential line' });
  return out;
}

export function normalizeProvenance(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const f of KIT_FIELDS) {
    const p = input[f];
    if (!p || typeof p !== 'object') continue;
    const confidence = ['high', 'medium', 'low'].includes(p.confidence) ? p.confidence : 'low';
    out[f] = { source: String(p.source || 'manual').slice(0, 300), confidence };
  }
  return out;
}

const parseProv = (raw) => { try { const v = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {}); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };

export function kitOut(r) {
  if (!r) return null;
  return {
    id: Number(r.id), version: Number(r.version), status: r.status,
    primary: r.primary_hex || '', accent: r.accent_hex || '', background: r.background_hex || '', surface: r.surface_hex || '', text: r.text_hex || '',
    font_heading: r.font_heading || '', font_body: r.font_body || '', font_utility: r.font_utility || '',
    logo_light_bg: r.logo_light_bg || '', logo_dark_bg: r.logo_dark_bg || '', logo_icon: r.logo_icon || '',
    voice: r.voice || '', photo_style: r.photo_style || '', credential_line: r.credential_line || '',
    provenance: parseProv(r.provenance_json),
    approved_by: r.approved_by ? Number(r.approved_by) : null,
    approved_at: r.approved_at ? new Date(r.approved_at).toISOString() : null,
    created_at: r.created_at ? new Date(r.created_at).toISOString() : null,
    updated_at: r.updated_at ? new Date(r.updated_at).toISOString() : null,
  };
}

const COLS = 'primary_hex, accent_hex, background_hex, surface_hex, text_hex, font_heading, font_body, font_utility, logo_light_bg, logo_dark_bg, logo_icon, voice, photo_style, credential_line, provenance_json';
const vals = (k, prov) => [k.primary || null, k.accent || null, k.background || null, k.surface || null, k.text || null, k.font_heading || null, k.font_body || null, k.font_utility || null, k.logo_light_bg || null, k.logo_dark_bg || null, k.logo_icon || null, k.voice || null, k.photo_style || null, k.credential_line || null, JSON.stringify(prov || {})];

async function rowsFor(scope, db = null) {
  const read = db ? (sql, a) => db.all(sql, a) : q;
  return read('SELECT * FROM project_brand_kits WHERE workspace_id=? AND project_id=? ORDER BY version DESC', [scope.workspaceId, scope.projectId]).catch(() => []);
}

export async function getKits(scope) {
  const rows = await rowsFor(scope);
  return {
    draft: kitOut(rows.find((r) => r.status === 'draft') || null),
    approved: kitOut(rows.find((r) => r.status === 'approved') || null),
    history: rows.filter((r) => r.status === 'superseded').map(kitOut),
  };
}

// Create or update the draft. Editing an approved kit starts a NEW draft
// version seeded from the approved kit; the live kit is untouched (D5).
export async function saveDraft(scope, input = {}, provenance = null) {
  const patch = normalizeKit(input, { partial: true });
  const provPatch = provenance ? normalizeProvenance(provenance) : null;
  return tx(async (db) => {
    const rows = await db.all('SELECT * FROM project_brand_kits WHERE workspace_id=? AND project_id=? ORDER BY version DESC FOR UPDATE', [scope.workspaceId, scope.projectId]);
    let draft = rows.find((r) => r.status === 'draft');
    if (!draft) {
      const base = rows.find((r) => r.status === 'approved');
      const version = (rows[0]?.version || 0) + 1;
      const seed = base ? { ...kitOut(base), ...(base ? {} : {}) } : {};
      const merged = { ...seed, ...patch };
      const prov = { ...(base ? parseProv(base.provenance_json) : {}), ...(provPatch || {}) };
      for (const f of Object.keys(patch)) if (!prov[f]) prov[f] = { source: 'manual', confidence: 'high' };
      await db.run(`INSERT INTO project_brand_kits (workspace_id, project_id, version, status, ${COLS}, created_by) VALUES (?,?,?, 'draft', ${COLS.split(',').map(() => '?').join(',')}, ?)`,
        [scope.workspaceId, scope.projectId, version, ...vals(merged, prov), scope.userId ?? null]);
      draft = await db.get('SELECT * FROM project_brand_kits WHERE workspace_id=? AND project_id=? AND status=?', [scope.workspaceId, scope.projectId, 'draft']);
      return kitOut(draft);
    }
    const merged = { ...kitOut(draft), ...patch };
    const prov = { ...parseProv(draft.provenance_json), ...(provPatch || {}) };
    for (const f of Object.keys(patch)) if (provPatch || !prov[f]) prov[f] = prov[f] && provPatch ? prov[f] : { source: 'manual', confidence: 'high' };
    await db.run(`UPDATE project_brand_kits SET ${COLS.split(',').map((c) => c.trim() + '=?').join(', ')} WHERE id=? AND workspace_id=? AND project_id=?`,
      [...vals(merged, prov), draft.id, scope.workspaceId, scope.projectId]);
    return kitOut(await db.get('SELECT * FROM project_brand_kits WHERE id=? AND workspace_id=? AND project_id=?', [draft.id, scope.workspaceId, scope.projectId]));
  });
}

// Logo FILE swaps on the approved kit save directly (D5) -- same validation.
export async function swapLogo(scope, input = {}) {
  const patch = {};
  for (const f of LOGO_FIELDS) if (input[f] !== undefined) patch[f] = kitLogo(input[f], f.replace(/_/g, ' '));
  if (!Object.keys(patch).length) fail(400, 'Choose a logo to update.');
  return tx(async (db) => {
    const approved = await db.get("SELECT * FROM project_brand_kits WHERE workspace_id=? AND project_id=? AND status='approved' FOR UPDATE", [scope.workspaceId, scope.projectId]);
    if (!approved) fail(404, 'No approved brand kit yet. Approve a kit first, then swap its logo.');
    const sets = Object.keys(patch).map((f) => `${f}=?`).join(', ');
    await db.run(`UPDATE project_brand_kits SET ${sets} WHERE id=? AND workspace_id=?`, [...Object.values(patch), approved.id, scope.workspaceId]);
    // Write-through so legacy consumers (KV readers) see the new logo too.
    if (patch.logo_light_bg !== undefined) await setSetting(scope.workspaceId, `branding.logo.project.${scope.projectId}`, patch.logo_light_bg);
    return kitOut(await db.get('SELECT * FROM project_brand_kits WHERE id=? AND workspace_id=? AND project_id=?', [approved.id, scope.workspaceId, scope.projectId]));
  });
}

// Approve the current draft. canApprove is computed by the caller from the
// caller's role (owner/admin UI session or owner/admin-role key) -- an AI/MCP
// caller without that role can draft and extract but can never approve (D6).
export async function approveKit(scope, { canApprove = false } = {}) {
  if (!canApprove) fail(403, 'Only an owner or admin can approve a brand kit. Your changes are saved as a draft for an owner or admin to approve.');
  return tx(async (db) => {
    const draft = await db.get("SELECT * FROM project_brand_kits WHERE workspace_id=? AND project_id=? AND status='draft' FOR UPDATE", [scope.workspaceId, scope.projectId]);
    if (!draft) fail(404, 'There is no draft brand kit to approve. Create or import a draft first.');
    const kit = kitOut(draft);
    if (!kit.primary && !kit.logo_light_bg) fail(400, 'Add at least a primary colour or a logo before approving this kit.');
    await db.run("UPDATE project_brand_kits SET status='superseded' WHERE workspace_id=? AND project_id=? AND status='approved'", [scope.workspaceId, scope.projectId]);
    await db.run("UPDATE project_brand_kits SET status='approved', approved_by=?, approved_at=NOW(3) WHERE id=? AND workspace_id=?", [scope.userId ?? null, draft.id, scope.workspaceId]);

    // ---- write-through to the legacy stores (D4) ----
    const wid = scope.workspaceId, pid = scope.projectId;
    if (kit.logo_light_bg) await setSetting(wid, `branding.logo.project.${pid}`, kit.logo_light_bg);
    if (kit.primary) await setSetting(wid, `branding.color.project.${pid}`, kit.primary);
    if (kit.accent) await setSetting(wid, `branding.secondary.project.${pid}`, kit.accent);
    // Default Brand Board (CRM emails read boards): update the default board,
    // or create an active default one from the kit.
    const colors = {}; if (kit.primary) colors.primary = kit.primary; if (kit.accent) colors.accent = kit.accent; if (kit.text) colors.text = kit.text; if (kit.background) colors.background = kit.background;
    const fonts = {}; if (kit.font_heading) fonts.heading = kit.font_heading; if (kit.font_body) fonts.body = kit.font_body;
    const board = await db.get('SELECT id FROM crm_brand_boards WHERE workspace_id=? AND project_id=? AND is_default=1 FOR UPDATE', [wid, pid]).catch(() => null);
    if (board) {
      await db.run('UPDATE crm_brand_boards SET colors=?, fonts=?, logo_url=? WHERE id=? AND workspace_id=?',
        [JSON.stringify(colors), JSON.stringify(fonts), /^https:\/\//.test(kit.logo_light_bg || '') ? kit.logo_light_bg : '', board.id, wid]);
    } else if (kit.primary || kit.logo_light_bg) {
      await db.run("INSERT INTO crm_brand_boards (workspace_id, project_id, title, status, is_default, logo_url, logo2_url, logo_alt, colors, fonts, button_radius, created_by) VALUES (?,?, 'Brand Kit', 'active', 1, ?, '', '', ?, ?, 6, ?)",
        [wid, pid, /^https:\/\//.test(kit.logo_light_bg || '') ? kit.logo_light_bg : '', JSON.stringify(colors), JSON.stringify(fonts), scope.userId ?? null]);
    }
    // Brand voice seed: projects.settings.brand_voice (brand-voice.js reads it).
    if (kit.voice) {
      const proj = await db.get('SELECT settings FROM projects WHERE workspace_id=? AND id=? FOR UPDATE', [wid, pid]);
      let settings = {}; try { settings = typeof proj?.settings === 'string' ? JSON.parse(proj.settings || '{}') : (proj?.settings || {}); } catch { settings = {}; }
      settings.brand_voice = kit.voice;
      await db.run('UPDATE projects SET settings=? WHERE workspace_id=? AND id=?', [JSON.stringify(settings), wid, pid]);
    }
    // Estimator default: only links with no colour of their own inherit the kit.
    let estimatorLinks = 0;
    if (kit.primary) {
      const r = await db.run("UPDATE field_estimators SET brand_color=? WHERE workspace_id=? AND project_id=? AND (brand_color IS NULL OR brand_color='')", [kit.primary, wid, pid]).catch(() => null);
      estimatorLinks = Number(r?.affectedRows || 0);
    }
    return { kit: kitOut(await db.get('SELECT * FROM project_brand_kits WHERE id=? AND workspace_id=? AND project_id=?', [draft.id, scope.workspaceId, scope.projectId])), writeThrough: { kv: true, brandBoard: !!board || !!(kit.primary || kit.logo_light_bg), voice: !!kit.voice, estimatorLinks }, accentWarning: accentWarning(kit) };
  });
}

// ---- assets ----
const ASSET_KINDS = ['logo', 'photo', 'template', 'other'];
export async function listAssets(scope) {
  const rows = await q('SELECT * FROM brand_assets WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 200', [scope.workspaceId, scope.projectId]).catch(() => []);
  return rows.map((r) => ({ id: Number(r.id), kit_id: r.kit_id ? Number(r.kit_id) : null, file_ref: r.file_ref, kind: r.kind, name: r.name, tags: r.tags, created_at: r.created_at ? new Date(r.created_at).toISOString() : null }));
}
export async function addAsset(scope, input = {}) {
  const kind = ASSET_KINDS.includes(input.kind) ? input.kind : 'other';
  const fileRef = str(input.file_ref ?? input.fileRef ?? '', { max: 500, min: 1, label: 'File reference' });
  if (!/^https:\/\/[^\s"'<>()\\]+$/.test(fileRef) && !fileRef.startsWith('files/')) fail(400, 'An asset needs an https:// file address or an existing storage reference.');
  const name = str(input.name ?? '', { max: 160, label: 'Asset name' });
  const tags = str(input.tags ?? '', { max: 300, label: 'Tags' });
  const kits = await getKits(scope);
  const r = await q('INSERT INTO brand_assets (workspace_id, project_id, kit_id, file_ref, kind, name, tags, created_by) VALUES (?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, kits.draft?.id || kits.approved?.id || null, fileRef, kind, name, tags, scope.userId ?? null]);
  return { id: Number(r.insertId) };
}
export async function deleteAsset(scope, id) {
  const r = await q('DELETE FROM brand_assets WHERE id=? AND workspace_id=? AND project_id=?', [Number(id) || 0, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Asset not found.');
  return { deleted: true };
}

// ---- the ONE resolver (D4) ----
// Pure merge: approved kit wins outright; otherwise today's chain, unchanged.
export function resolveBrandTokens({ kit = null, projectKv = {}, workspaceKv = {}, brandKey = null } = {}) {
  if (kit && kit.status === 'approved') {
    return {
      source: 'kit', kitId: kit.id, version: kit.version,
      primary: kit.primary || '#0F172A', accent: kit.accent || '', background: kit.background || '#FFFFFF', surface: kit.surface || '#F8FAFC', text: kit.text || '#0F172A',
      font_heading: kit.font_heading || '', font_body: kit.font_body || '', font_utility: kit.font_utility || '',
      logo: kit.logo_light_bg || '', logo_light_bg: kit.logo_light_bg || '', logo_dark_bg: kit.logo_dark_bg || '', logo_icon: kit.logo_icon || '',
      voice: kit.voice || '', photo_style: kit.photo_style || '', credential_line: kit.credential_line || '',
    };
  }
  const palette = getBrandPaletteTokens({ brand_key: brandKey });
  const logo = projectKv.logo || workspaceKv.logo || '';
  const primary = projectKv.color || workspaceKv.color || palette.primary;
  return {
    source: 'fallback', kitId: null, version: null,
    primary, accent: workspaceKv.secondary || palette.accent || '', background: '#FFFFFF', surface: palette.surface || '#F8FAFC', text: '#0F172A',
    font_heading: '', font_body: '', font_utility: '',
    logo, logo_light_bg: logo, logo_dark_bg: '', logo_icon: '',
    voice: '', photo_style: '', credential_line: '',
  };
}

export async function brandKitFor(workspaceId, projectId) {
  const scope = { workspaceId: Number(workspaceId), projectId: Number(projectId) };
  const [kits, projKv, wsBrand, project] = await Promise.all([
    getKits(scope).catch(() => ({ draft: null, approved: null })),
    readProjectBranding(q, scope.workspaceId, scope.projectId).catch(() => ({ logo: '', color: '' })),
    workspaceBranding(scope.workspaceId).catch(() => ({ logo: '', color: '', secondary_color: '' })),
    one('SELECT brand_key FROM projects WHERE workspace_id=? AND id=?', [scope.workspaceId, scope.projectId]).catch(() => null),
  ]);
  // readProjectBranding already merges project KV over workspace KV; keep the
  // raw workspace values separate so the pure resolver mirrors today's chain.
  const wsOnly = { logo: wsBrand.logo || '', color: wsBrand.color || '', secondary: wsBrand.secondary_color || '' };
  const projOnly = { logo: '', color: '' };
  const rows = await q("SELECT k, v FROM field_workspace_kv WHERE workspace_id=? AND k IN (?,?)", [scope.workspaceId, `branding.logo.project.${scope.projectId}`, `branding.color.project.${scope.projectId}`]).catch(() => []);
  for (const r of rows) { if (r.k.endsWith('.logo.project.' + scope.projectId) || r.k === `branding.logo.project.${scope.projectId}`) projOnly.logo = r.v || ''; if (r.k === `branding.color.project.${scope.projectId}`) projOnly.color = r.v || ''; }
  void projKv;
  return resolveBrandTokens({ kit: kits.approved, projectKv: projOnly, workspaceKv: wsOnly, brandKey: project?.brand_key || null });
}

// ---- extraction (design section 3 approach) ----
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function cssVar(css, names) {
  for (const n of names) {
    const m = new RegExp(escRe(n) + '\\s*:\\s*(#[0-9a-fA-F]{6})', 'i').exec(css);
    if (m) return m[1].toLowerCase();
  }
  return '';
}
function cssVarRaw(css, names) {
  for (const n of names) {
    const m = new RegExp(escRe(n) + '\\s*:\\s*([^;}]+)', 'i').exec(css);
    if (m) return m[1].trim().replace(/["']/g, '').split(',')[0].trim().slice(0, 80);
  }
  return '';
}
function frequentHex(text) {
  const counts = new Map();
  for (const m of String(text).matchAll(/#[0-9a-fA-F]{6}\b/g)) { const h = m[0].toLowerCase(); counts.set(h, (counts.get(h) || 0) + 1); }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([h]) => h);
}

// Pure extraction from fetched homepage HTML + CSS text. Provenance carries
// the source URL and a confidence per field.
export function extractBrandFromHtml({ html = '', css = '', baseUrl = '' } = {}) {
  const all = String(html) + '\n' + String(css);
  const prov = {}; const fields = {};
  const set = (f, v, confidence) => { if (v) { fields[f] = v; prov[f] = { source: `website:${baseUrl}`, confidence }; } };
  // Logo candidates: logo-named img first, then og:image, then favicon.
  const imgs = [...String(html).matchAll(/<img[^>]+src=["']([^"']+)["'][^>]*>/gi)].map((m) => m[1]);
  const logoImg = imgs.find((s) => /logo/i.test(s));
  const og = /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1];
  const icon = /<link[^>]+rel=["'][^"']*icon[^"']*["'][^>]+href=["']([^"']+)["']/i.exec(html)?.[1];
  const abs = (u) => { try { return u ? new URL(u, baseUrl).href : ''; } catch { return ''; } };
  if (logoImg) set('logo_light_bg', abs(logoImg), 'high');
  else if (og) set('logo_light_bg', abs(og), 'low');
  if (icon) set('logo_icon', abs(icon), 'medium');
  // Colours: CSS custom properties first, then frequency.
  const freq = frequentHex(all);
  set('primary', cssVar(css, ['--ink', '--primary', '--brand', '--color-primary', '--text']) || '', 'high');
  if (!fields.primary && freq[0]) set('primary', freq[0], 'low');
  set('accent', cssVar(css, ['--accent', '--brand-accent', '--color-accent', '--orange']) || '', 'high');
  if (!fields.accent) { const a = freq.find((h) => h !== fields.primary); if (a) set('accent', a, 'low'); }
  set('background', cssVar(css, ['--paper', '--bg', '--background', '--color-bg']) || '', 'medium');
  // Fonts: CSS variables, then font-family stacks, then Google Fonts links.
  set('font_heading', cssVarRaw(css, ['--display', '--font-display', '--heading', '--font-heading']), 'high');
  set('font_body', cssVarRaw(css, ['--body', '--font-body', '--font']), 'high');
  set('font_utility', cssVarRaw(css, ['--utility', '--font-utility', '--mono', '--font-mono']), 'medium');
  if (!fields.font_heading || !fields.font_body) {
    const gf = [...String(html).matchAll(/fonts\.googleapis\.com\/css2\?family=([A-Za-z0-9+ ]+)/g)].map((m) => decodeURIComponent(m[1].replace(/\+/g, ' ')).split(':')[0]);
    if (!fields.font_heading && gf[0]) set('font_heading', gf[0], 'medium');
    if (!fields.font_body && (gf[1] || gf[0])) set('font_body', gf[1] || gf[0], 'medium');
  }
  return { fields, provenance: prov };
}

function publicUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) fail(400, 'Enter your website address to import from.');
  let u; try { u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s); } catch { fail(400, 'That website address does not look right.'); }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) fail(400, 'Enter a public website address.');
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(host) || host === '::1') fail(400, 'Enter a public website address.');
  return u.href;
}

async function fetchText(url, fetcher, max = 400000) {
  const res = await fetcher(url, { redirect: 'follow', signal: AbortSignal.timeout(10000), headers: { 'user-agent': 'RankHub Brand Kit import' } });
  if (!res || res.ok === false) fail(502, `That page could not be read (${res?.status || 'no answer'}). Check the address and try again.`);
  const text = await res.text();
  return String(text).slice(0, max);
}

// Import a website into a DRAFT kit. Conflicts against the existing document
// palette are computed and the EXISTING palette is pre-selected (D2).
export async function proposeExtraction(scope, rawUrl, { fetcher = null } = {}) {
  const url = publicUrl(rawUrl);
  const doFetch = fetcher || ((u, o) => fetch(u, o));
  let html; try { html = await fetchText(url, doFetch); } catch (e) { if (e.crm) throw e; fail(502, 'That website could not be read. Check the address and try again.'); }
  const cssHrefs = [...html.matchAll(/<link[^>]+rel=["']stylesheet["'][^>]+href=["']([^"']+)["']/gi)].map((m) => m[1]).slice(0, 3);
  let css = '';
  for (const href of cssHrefs) { try { css += '\n' + await fetchText(new URL(href, url).href, doFetch, 300000); } catch { /* one bad stylesheet never blocks the import */ } }
  const styleBlocks = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join('\n');
  const { fields, provenance } = extractBrandFromHtml({ html, css: css + '\n' + styleBlocks, baseUrl: url });
  if (!Object.keys(fields).length) fail(422, 'Nothing brand-like was found on that page. Start from a palette or enter your colours by hand.');
  // Existing document palette = today's fallback resolution (pre-kit).
  const existing = await brandKitFor(scope.workspaceId, scope.projectId);
  const conflicts = [];
  const draftFields = { ...fields };
  for (const f of COLOR_FIELDS) {
    if (fields[f] && existing[f] && fields[f].toLowerCase() !== String(existing[f]).toLowerCase()) {
      conflicts.push({ field: f, extracted: fields[f], existing: existing[f], note: 'Your website and your documents disagree. The document colour is pre-selected — pick the website colour on the review screen if it should win.' });
      draftFields[f] = existing[f]; // D2: existing document palette pre-selected
    }
  }
  const draft = await saveDraft(scope, draftFields, provenance);
  return { draft, extracted: fields, provenance, conflicts, sourceUrl: url };
}
