// src/field/facility-settings.js
// Facility Maintenance Pack (591): the page builder behind the public Maintenance Log page. Each facility
// page (field_facility_pages, 590) renders from resolved settings:
//     built-in DEFAULT theme  <-  organization defaults (field_facility_org_settings)  <-  per-page overrides
// Settings shape (JSON): { theme: { primary, accent, background }, layout, tabs: { open, current, history,
// inventory }, show_bid, header_image_key/mime, logo_key/mime }. Images are stored through the app's file
// store (src/field/files.js putBytes) and only their storage keys live in settings.
// Facilities anchor to the EXISTING property-management build: a page may name a pm_properties row (210) in
// its own workspace+project, and pages sharing (workspace_id, org_key) are siblings — the public page shows
// a location/building switcher when a facility has siblings. There is no second facility store.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import * as files from './files.js';

const SCOPE = 'workspace_id=? AND project_id=?';
const scopeArgs = (scope) => [scope.workspaceId, scope.projectId];

// The pre-built default theme: the calm blue/white of the facility-page prototype (Draft C, mobile stack).
export const FACILITY_LAYOUTS = ['mobile-stack', 'classic-list', 'photo-hero'];
export const DEFAULT_FACILITY_SETTINGS = Object.freeze({
  theme: Object.freeze({ primary: '#4a6da7', accent: '#2f6db3', background: '#ffffff' }),
  layout: 'mobile-stack',
  tabs: Object.freeze({ open: true, current: true, history: true, inventory: true }),
  show_bid: true,
  header_image_key: '', header_image_mime: '',
  logo_key: '', logo_mime: '',
});
export const TAB_KEYS = Object.keys(DEFAULT_FACILITY_SETTINGS.tabs);
const COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const STORAGE_KEY = /^\d+\/\d+\/[0-9a-f]{2}\/[0-9a-f]{64}$/;
const ORG_KEY = /^[a-z0-9][a-z0-9-]{0,59}$/;
const PAGE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

// ================= pure: sanitize + resolve =================
export function parseSettings(v) {
  if (v == null) return {};
  if (typeof v === 'object') return v;
  try { const p = JSON.parse(String(v)); return p && typeof p === 'object' ? p : {}; } catch { return {}; }
}
const boolOf = (v) => v === true || v === 1 || v === '1' || v === 'on' || v === 'true';
export function sanitizeSettingsLayer(input) {
  const s = parseSettings(input);
  const out = {};
  if (s.theme && typeof s.theme === 'object') {
    const t = {};
    for (const k of ['primary', 'accent', 'background']) if (typeof s.theme[k] === 'string' && COLOR.test(s.theme[k])) t[k] = s.theme[k].toLowerCase();
    if (Object.keys(t).length) out.theme = t;
  }
  if (FACILITY_LAYOUTS.includes(s.layout)) out.layout = s.layout;
  if (s.tabs && typeof s.tabs === 'object') {
    const t = {};
    for (const k of TAB_KEYS) if (typeof s.tabs[k] === 'boolean') t[k] = s.tabs[k];
    if (Object.keys(t).length) out.tabs = t;
  }
  if (typeof s.show_bid === 'boolean') out.show_bid = s.show_bid;
  for (const k of ['header_image_key', 'logo_key']) if (s[k] !== undefined) out[k] = typeof s[k] === 'string' && (s[k] === '' || STORAGE_KEY.test(s[k])) ? s[k] : '';
  for (const k of ['header_image_mime', 'logo_mime']) if (s[k] !== undefined) out[k] = PAGE_IMAGE_MIMES.has(s[k]) ? s[k] : '';
  return out;
}
export function resolveFacilitySettings(pageSettings, orgSettings) {
  const out = {
    theme: { ...DEFAULT_FACILITY_SETTINGS.theme },
    layout: DEFAULT_FACILITY_SETTINGS.layout,
    tabs: { ...DEFAULT_FACILITY_SETTINGS.tabs },
    show_bid: DEFAULT_FACILITY_SETTINGS.show_bid,
    header_image_key: '', header_image_mime: '', logo_key: '', logo_mime: '',
  };
  for (const layer of [sanitizeSettingsLayer(orgSettings), sanitizeSettingsLayer(pageSettings)]) {
    if (layer.theme) Object.assign(out.theme, layer.theme);
    if (layer.tabs) Object.assign(out.tabs, layer.tabs);
    for (const k of ['layout', 'show_bid', 'header_image_key', 'header_image_mime', 'logo_key', 'logo_mime']) if (layer[k] !== undefined) out[k] = layer[k];
  }
  return out;
}
const lastOf = (v) => (Array.isArray(v) ? v[v.length - 1] : v);
export function settingsLayerFromInput(input = {}) {
  const layer = {};
  const theme = {};
  for (const k of ['primary', 'accent', 'background']) { const v = lastOf(input[k]); if (v !== undefined && String(v).trim() !== '') theme[k] = String(v).trim(); }
  if (Object.keys(theme).length) layer.theme = theme;
  const layout = lastOf(input.layout);
  if (layout !== undefined && String(layout).trim() !== '') layer.layout = String(layout).trim();
  const tabs = {};
  for (const k of TAB_KEYS) if (input[`tab_${k}`] !== undefined) tabs[k] = boolOf(lastOf(input[`tab_${k}`]));
  if (Object.keys(tabs).length) layer.tabs = tabs;
  if (input.show_bid !== undefined) layer.show_bid = boolOf(lastOf(input.show_bid));
  return sanitizeSettingsLayer(layer);
}
export const orgKeyOf = (v) => {
  const k = String(v ?? '').trim().toLowerCase();
  return ORG_KEY.test(k) ? k : '';
};

// ================= stored rows =================
export async function facilityPageRow(scope) {
  return one(`SELECT * FROM field_facility_pages WHERE ${SCOPE}`, scopeArgs(scope)).catch(() => null);
}
export async function orgSettingsRow(scope, orgKey) {
  return one('SELECT * FROM field_facility_org_settings WHERE workspace_id=? AND org_key=?', [scope.workspaceId, orgKey || '']).catch(() => null);
}
export async function resolvedSettingsForPage(scope, page) {
  const org = page ? await orgSettingsRow(scope, page.org_key || '') : null;
  return resolveFacilitySettings(page?.settings, org?.settings);
}
export async function resolvedSettingsForScope(scope) {
  const page = await facilityPageRow(scope);
  if (!page) return { page: null, settings: resolveFacilitySettings(null, null), org_settings: {} };
  const org = await orgSettingsRow(scope, page.org_key || '');
  return { page, settings: resolveFacilitySettings(page.settings, org?.settings), org_settings: sanitizeSettingsLayer(org?.settings) };
}
export async function facilitySiblings(page) {
  if (!page) return [];
  const rows = await q(`SELECT f.slug, f.display_name, p.name AS project_name, pm.name AS property_name
    FROM field_facility_pages f
    JOIN projects p ON p.id = f.project_id AND p.workspace_id = f.workspace_id
    LEFT JOIN pm_properties pm ON pm.id = f.property_id AND pm.workspace_id = f.workspace_id AND pm.project_id = f.project_id
    WHERE f.workspace_id=? AND f.org_key=? AND f.enabled=1 AND f.workspace_id IS NOT NULL AND f.project_id IS NOT NULL
    ORDER BY f.display_name, p.name, f.slug`, [page.workspace_id, page.org_key || '']).catch(() => []);
  return rows.map(r => ({ slug: r.slug, name: r.display_name || r.property_name || r.project_name || r.slug, current: r.slug === page.slug }));
}
export async function facilityProperties(scope) {
  const rows = await q(`SELECT id, name, address_line1, city, state FROM pm_properties WHERE ${SCOPE} AND archived_at IS NULL ORDER BY name, id LIMIT 200`, scopeArgs(scope)).catch(() => []);
  return rows.map(r => ({ id: r.id, name: r.name, address: [r.address_line1, r.city, r.state].filter(Boolean).join(', ') }));
}

// ================= saves (admin; the tool layer gates) =================
async function storePageImage(scope, upload, label) {
  const list = [].concat(upload ?? []).filter(files.isUpload);
  if (!list.length) return null;
  const f = list[0];
  const mime = files.typeOf(f.filename || '', f.mimetype || '');
  if (!PAGE_IMAGE_MIMES.has(mime)) fail(400, `${label} must be a PNG, JPG, GIF or WebP image`);
  const stored = await files.putBytes(scope, f.buffer);
  return { key: stored.storage_key, mime };
}
export async function saveFacilityPageSettings(scope, input) {
  const page = await facilityPageRow(scope);
  if (!page) fail(404, 'Create the facility page first (address + keys), then its settings');
  const header = await storePageImage(scope, input.header_image, 'Header photo');
  const logo = await storePageImage(scope, input.logo_image, 'Logo');
  return tx(async db => {
    const row = await db.get(`SELECT * FROM field_facility_pages WHERE ${SCOPE} FOR UPDATE`, scopeArgs(scope));
    if (!row) fail(404, 'Facility page not found');
    const sets = {};
    if (input.display_name !== undefined) sets.display_name = str(input.display_name, { max: 160, label: 'Facility name' }) || '';
    if (input.address_line !== undefined) sets.address_line = str(input.address_line, { max: 255, label: 'Address' }) || '';
    if (input.contact_line !== undefined) sets.contact_line = str(input.contact_line, { max: 160, label: 'Contact line' }) || '';
    if (input.org_key !== undefined) {
      const k = String(input.org_key || '').trim().toLowerCase();
      if (k !== '' && !ORG_KEY.test(k)) fail(400, 'Organization key must be lowercase letters, numbers, hyphens');
      sets.org_key = k;
    }
    if (input.property_id !== undefined) {
      if (input.property_id === '' || input.property_id === null || Number(input.property_id) === 0) sets.property_id = null;
      else {
        const pid = idOf(input.property_id, 'Property');
        const prop = await db.get(`SELECT id FROM pm_properties WHERE id=? AND ${SCOPE} AND archived_at IS NULL`, [pid, ...scopeArgs(scope)]);
        if (!prop) fail(404, 'That property is not in this project');
        sets.property_id = pid;
      }
    }
    const layer = settingsLayerFromInput(input);
    if (header) { layer.header_image_key = header.key; layer.header_image_mime = header.mime; }
    if (logo) { layer.logo_key = logo.key; layer.logo_mime = logo.mime; }
    if (input.clear_header_image) { layer.header_image_key = ''; layer.header_image_mime = ''; }
    if (input.clear_logo_image) { layer.logo_key = ''; layer.logo_mime = ''; }
    if (Object.keys(layer).length) {
      const merged = { ...sanitizeSettingsLayer(row.settings) };
      if (layer.theme) merged.theme = { ...(merged.theme || {}), ...layer.theme };
      if (layer.tabs) merged.tabs = { ...(merged.tabs || {}), ...layer.tabs };
      for (const k of ['layout', 'show_bid', 'header_image_key', 'header_image_mime', 'logo_key', 'logo_mime']) if (layer[k] !== undefined) merged[k] = layer[k];
      sets.settings = JSON.stringify(merged);
    }
    if (!Object.keys(sets).length) return { id: row.id, saved: false };
    await db.run(`UPDATE field_facility_pages SET ${Object.keys(sets).map(k => `${k}=?`).join(', ')} WHERE id=? AND ${SCOPE}`, [...Object.values(sets), row.id, ...scopeArgs(scope)]);
    await activity(db, scope, 'field.facility_page.settings', row.id, row.slug);
    return { id: row.id, saved: true };
  });
}
export async function resetFacilityPageSettings(scope) {
  return tx(async db => {
    const row = await db.get(`SELECT id, slug FROM field_facility_pages WHERE ${SCOPE} FOR UPDATE`, scopeArgs(scope));
    if (!row) fail(404, 'Facility page not found');
    await db.run(`UPDATE field_facility_pages SET settings=NULL WHERE id=? AND ${SCOPE}`, [row.id, ...scopeArgs(scope)]);
    await activity(db, scope, 'field.facility_page.theme_reset', row.id, row.slug);
    return { id: row.id, reset: true };
  });
}
export async function saveFacilityOrgSettings(scope, input) {
  const orgKey = orgKeyOf(input.org_key);
  const layer = boolOf(lastOf(input.clear_org)) ? {} : settingsLayerFromInput(input);
  return tx(async db => {
    const row = await db.get('SELECT id FROM field_facility_org_settings WHERE workspace_id=? AND org_key=? FOR UPDATE', [scope.workspaceId, orgKey]);
    if (row) await db.run('UPDATE field_facility_org_settings SET settings=? WHERE id=? AND workspace_id=?', [JSON.stringify(layer), row.id, scope.workspaceId]);
    else await db.run('INSERT INTO field_facility_org_settings (workspace_id, org_key, settings) VALUES (?,?,?)', [scope.workspaceId, orgKey, JSON.stringify(layer)]);
    await activity(db, scope, 'field.facility_org.settings', row?.id || 0, orgKey || '(workspace default)');
    return { org_key: orgKey, settings: layer };
  });
}

// ================= previews =================
export function facilityPreviewToken(page, tier) {
  return createHmac('sha256', config.sessionSecret || '').update(`facility-preview:${page.slug}:${tier}:${page.elder_key_hash}:${page.volunteer_key_hash}`).digest('base64url');
}
export function facilityPreviewTier(page, token) {
  if (!token) return null;
  for (const tier of ['elder', 'volunteer']) {
    const a = Buffer.from(String(token)); const b = Buffer.from(facilityPreviewToken(page, tier));
    if (a.length === b.length && timingSafeEqual(a, b)) return tier;
  }
  return null;
}
export const facilityPreviewUrl = (page, tier) => `/facility/${page.slug}?preview=${tier}&pt=${facilityPreviewToken(page, tier)}`;
