// Workspace settings for Jobs (JobNimbus parity batch 6, migration 109: JN-259 261 262 263 266 271). Key/value rows
// in field_workspace_kv (workspace_id, k, v): feature toggles and labs, branding, the default time zone.
// Locations live in workspace_locations. Reads never fail a page: a missing table or row falls back to defaults.
import { q, one } from '../db.js';
import { fail, tx } from '../crm/store.js';
import { clearMemberships } from './membership-cache.js';
import { requireJobAccess } from './job-access.js'; // r11: assigned-only roles
import { projectBrandKey } from './project-branding.js'; // per-project proposal branding (project KV keys win over workspace)

// ---- feature toggles + labs (JN-262, JN-263) ----
// Each toggle is a row k='feature.<key>' v='1'|'0'; no row means the default. Views check vm.extra.features[key].
export const FEATURES = [
  { key: 'jobs.material_order_conversion', label: 'Convert material orders', help: 'Copy material order lines into a new draft estimate, invoice or work order.', default: true, lab: false },
  { key: 'jobs.material_order_charges', label: 'Material order taxes and delivery fees', help: 'Add purchase tax and a flat delivery fee to a material order and its supplier bills.', default: true, lab: false },
  { key: 'jobs.document_questions', label: 'Questions in document templates', help: 'Prompt for answers from job forms while generating a document.', default: true, lab: false },
  { key: 'jobs.insurance_tab', label: 'Insurance tab on jobs', help: 'Carrier, claim, adjuster and the claim money (ACV, RCV, depreciation, supplement) on each job.', default: true, lab: false },
  { key: 'jobs.location_filter', label: 'Location filter on the Job Board', help: 'Pick a location to see only its jobs. Needs at least one location.', default: true, lab: false },
  { key: 'jobs.financing_calc', label: 'Financing line on shared estimates', help: 'Shows "as low as $X/mo" for each financing option on the customer estimate page. Display only: no lender, no application.', default: false, lab: true },
  { key: 'labs.workspace_switcher', label: 'Workspace switcher in the top bar', help: 'People who belong to more than one workspace can switch between them.', default: true, lab: true },
];
const FEATURE_KEYS = new Set(FEATURES.map(f => f.key));

// rows: [{ k, v }] -> { key: boolean } over every known toggle.
export function featureMap(rows = []) {
  const set = new Map(rows.filter(r => String(r.k).startsWith('feature.')).map(r => [String(r.k).slice(8), String(r.v) === '1']));
  return Object.fromEntries(FEATURES.map(f => [f.key, set.has(f.key) ? set.get(f.key) : f.default]));
}
export async function features(workspaceId, db = null) {
  const sql = "SELECT k, v FROM field_workspace_kv WHERE workspace_id=? AND k LIKE 'feature.%'";
  const rows = db ? await db.all(sql, [workspaceId]) : await q(sql, [workspaceId]).catch(() => []);
  return featureMap(rows);
}
export async function setFeature(workspaceId, key, on) {
  if (!FEATURE_KEYS.has(String(key))) fail(400, 'Unknown feature');
  await setSetting(workspaceId, `feature.${key}`, on ? '1' : '0');
  if (key === 'labs.workspace_switcher') clearMemberships(); // the menu is cached per member
  return { key, on: !!on };
}

// ---- plain key/value ----
export async function getSetting(workspaceId, k, fallback = null) {
  const r = await one('SELECT v FROM field_workspace_kv WHERE workspace_id=? AND k=?', [workspaceId, k]).catch(() => null);
  return r && r.v != null ? r.v : fallback;
}
export async function setSetting(workspaceId, k, v) {
  await q('INSERT INTO field_workspace_kv (workspace_id, k, v) VALUES (?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)', [workspaceId, String(k).slice(0, 80), v == null ? null : String(v)]);
}

// ---- time zones (JN-266) ----
// One zone per workspace: workspaces.timezone (migration 110, VARCHAR(48)), the same value fmtLocal renders with.
// No per-user override (nothing renders one). Fallback America/New_York.
export const DEFAULT_TZ = 'America/New_York';
export function validTimezone(tz) {
  if (!tz || typeof tz !== 'string' || tz.length > 48) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}
export function resolveTz(userTz, workspaceTz) {
  if (validTimezone(userTz)) return userTz;
  if (validTimezone(workspaceTz)) return workspaceTz;
  return DEFAULT_TZ;
}
// scope = { workspaceId }. The workspace zone, or America/New_York.
export async function tzFor(scope) {
  return resolveTz(null, (await one('SELECT timezone FROM workspaces WHERE id=?', [scope.workspaceId]).catch(() => null))?.timezone);
}
export const COMMON_TZ = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix', 'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu', 'America/Puerto_Rico', 'America/Toronto', 'America/Vancouver', 'UTC'];
export async function setWorkspaceTz(workspaceId, tz) {
  if (!validTimezone(tz)) fail(400, 'Use a valid time zone, such as America/New_York');
  await q('UPDATE workspaces SET timezone=? WHERE id=?', [tz, workspaceId]);
  return { tz };
}

// ---- branding (JN-261) ----
// A logo is a small image data URL (PNG, JPEG, WebP or GIF; SVG is refused because it can carry script) up to
// 200 KB, or an https URL. The brand colour is #rrggbb only, so the <style> block built from it cannot carry CSS.
export const MAX_LOGO_BYTES = 200 * 1024;
const LOGO_DATA = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;
export function logoBytes(b64) {
  return Math.floor(b64.length * 3 / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);
}
export function logoOf(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  if (s.startsWith('data:')) {
    const m = s.match(LOGO_DATA);
    if (!m) fail(400, 'The logo must be a PNG, JPEG, WebP or GIF image');
    if (logoBytes(m[2]) > MAX_LOGO_BYTES) fail(400, 'The logo must be 200 KB or smaller');
    return s;
  }
  if (s.length > 500 || !/^https:\/\/[^\s"'<>()\\]+$/.test(s)) fail(400, 'The logo link must be an https:// address');
  return s;
}
export function colorOf(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  if (!/^#[0-9a-fA-F]{6}$/.test(s)) fail(400, 'The brand colour is a hex colour like #0f6b5c');
  return s.toLowerCase();
}
// Token overrides only: the colour replaces --accent and --link; nothing else is styled from here.
export function brandCss(color, secondary = '') {
  const primary = /^#[0-9a-f]{6}$/.test(color || '') ? `--accent:${color};--link:${color};` : '';
  const second = /^#[0-9a-f]{6}$/.test(secondary || '') ? `--link:${secondary};` : '';
  return primary || second ? `:root{${primary}${second}}` : '';
}
export async function branding(workspaceId, db = null) {
  const read = db ? (sql, args) => db.all(sql, args) : q;
  const rows = await read("SELECT k, v FROM field_workspace_kv WHERE workspace_id=? AND k IN ('branding.logo','branding.color','branding.secondary')", [workspaceId]).catch(() => []);
  const m = Object.fromEntries(rows.map(r => [r.k, r.v || '']));
  const color = /^#[0-9a-f]{6}$/.test(m['branding.color'] || '') ? m['branding.color'] : '';
  const secondary = /^#[0-9a-f]{6}$/.test(m['branding.secondary'] || '') ? m['branding.secondary'] : '';
  return { logo: m['branding.logo'] || '', color, secondary_color: secondary, css: brandCss(color, secondary) };
}
// A public document may use an office only through its own job, in the same project and for its customer.
// Older sent documents keep their existing workspace-brand behavior. A new location-branded send freezes
// the merged colors and logo, including defaults, so later moves between offices cannot retheme it.
export async function documentBranding(doc, db = null) {
  const frozen = doc.snapshot?.location_brand;
  if (frozen) return { ...frozen, css: brandCss(frozen.color, frozen.secondary_color) };
  const base = await branding(doc.workspace_id, db);
  if (doc.snapshot || !doc.field_job_id) return base;
  const read = db ? (sql, args) => db.get(sql, args) : one;
  const branch = await read(`SELECT l.id, l.brand_logo, l.brand_color, l.secondary_color
    FROM field_jobs j JOIN workspace_locations l ON l.id=j.location_id AND l.workspace_id=j.workspace_id
    WHERE j.id=? AND j.workspace_id=? AND j.project_id=? AND (j.contact_id IS NULL OR j.contact_id=?)`,
    [doc.field_job_id, doc.workspace_id, doc.project_id, doc.contact_id ?? null]);
  if (!branch) return base;
  const color = branch.brand_color || base.color;
  const secondary = branch.secondary_color || base.secondary_color;
  return { location_id: Number(branch.id), location_color: branch.brand_color || '', logo: branch.brand_logo || base.logo, color, secondary_color: secondary, css: brandCss(color, secondary) };
}

export async function freezeLocationBrand(db, scope, jobId, contactId) {
  if (!jobId) return {};
  const brand = await documentBranding({ workspace_id: scope.workspaceId, project_id: scope.projectId, field_job_id: jobId, contact_id: contactId }, db);
  if (!brand.location_id) return {};
  return { location_brand: { location_id: brand.location_id, location_color: brand.location_color, logo: brand.logo, color: brand.color, secondary_color: brand.secondary_color } };
}
export async function saveBranding(workspaceId, input) {
  const color = colorOf(input.brand_color);
  const secondary = input.secondary_color === undefined ? undefined : colorOf(input.secondary_color);
  // A file picked on the form arrives as a data URL (the form's small script reads it); a typed link wins.
  const logo = input.remove_logo === '1' ? '' : logoOf(input.logo_url || input.logo_data || (await getSetting(workspaceId, 'branding.logo', '')));
  await setSetting(workspaceId, 'branding.color', color);
  if (secondary !== undefined) await setSetting(workspaceId, 'branding.secondary', secondary);
  // 113 widened the value to MEDIUMTEXT so a 200 KB logo fits; a database still on TEXT answers with a 400, not a 500.
  try { await setSetting(workspaceId, 'branding.logo', logo); }
  catch (e) { if (e.code === 'ER_DATA_TOO_LONG') fail(400, 'The logo is too large to store; use a smaller image or an https:// link'); throw e; }
  return { color, logo: !!logo };
}
// Per-project branding: same validation as the workspace save, written to the project KV keys
// (branding.logo.project.<id> / branding.color.project.<id>). Read side: readProjectBranding
// in ./project-branding.js — the project keys win, then the workspace keys, then the built-in
// brand-default logo for the project's brand_key.
export async function saveProjectBranding(workspaceId, projectId, input) {
  const pid = Number(projectId);
  if (!Number.isInteger(pid) || pid <= 0) fail(400, 'Pick a project first');
  const color = colorOf(input.brand_color);
  const logoKey = projectBrandKey(pid, 'logo');
  const logo = input.remove_logo === '1' ? '' : logoOf(input.logo_url || input.logo_data || (await getSetting(workspaceId, logoKey, '')));
  await setSetting(workspaceId, projectBrandKey(pid, 'color'), color);
  try { await setSetting(workspaceId, logoKey, logo); }
  catch (e) { if (e.code === 'ER_DATA_TOO_LONG') fail(400, 'The logo is too large to store; use a smaller image or an https:// link'); throw e; }
  return { color, logo: !!logo, project_id: pid };
}

// ---- locations (JN-030, JN-259) ----
export async function listLocations(workspaceId, { all = false } = {}) {
  return q(`SELECT id, workspace_id, name, address, phone, timezone, active, revision, created_at, location_code, brand_color, secondary_color,
    COALESCE(brand_logo <> '', 0) AS has_logo FROM workspace_locations WHERE workspace_id=?${all ? '' : ' AND active=1'} ORDER BY active DESC, name LIMIT 200`, [workspaceId]).catch(() => []);
}
export async function saveLocation(workspaceId, input) {
  const name = String(input.name ?? '').trim();
  if (!name || name.length > 120) fail(400, 'Location name is required (up to 120 characters)');
  const address = String(input.address ?? '').trim().slice(0, 255); const phone = String(input.phone ?? '').trim().slice(0, 40);
  const tz = String(input.timezone || DEFAULT_TZ);
  if (!validTimezone(tz)) fail(400, 'Use a valid time zone, such as America/New_York');
  const active = input.active === undefined ? 1 : (['1', 'true', 'on'].includes(String(input.active)) ? 1 : 0);
  const code = input.location_code == null ? null : String(input.location_code).trim();
  if (code != null && !/^[a-zA-Z0-9._-]{0,32}$/.test(code)) fail(400, 'Use up to 32 letters, digits, dots, hyphens or underscores for the location code.');
  const primary = input.brand_color == null ? null : colorOf(input.brand_color);
  const secondary = input.secondary_color == null ? null : colorOf(input.secondary_color);
  const logo = input.remove_logo === '1' ? '' : input.logo_url || input.logo_data ? logoOf(input.logo_url || input.logo_data) : null;
  if (input.location_id) {
    const row = await one('SELECT * FROM workspace_locations WHERE id=? AND workspace_id=?', [Number(input.location_id) || 0, workspaceId]);
    if (!row) fail(404, 'Location not found');
    if (input.revision != null && input.revision !== '' && Number(input.revision) !== Number(row.revision)) fail(409, 'This location changed. Refresh before saving.');
    let r;
    try { r = await q(`UPDATE workspace_locations SET name=?, address=?, phone=?, timezone=?, active=?, revision=revision+1,
      location_code=COALESCE(?,location_code), brand_color=COALESCE(?,brand_color), secondary_color=COALESCE(?,secondary_color), brand_logo=COALESCE(?,brand_logo)
      WHERE id=? AND workspace_id=? AND revision=?`, [name, address, phone, tz, active, code, primary, secondary, logo, row.id, workspaceId, row.revision]); }
    catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'A location with this name exists'); throw e; } // rename onto another location's name
    if (!r.affectedRows) fail(409, 'This location changed. Refresh before saving.');
    return { id: row.id };
  }
  try {
    const r = await q('INSERT INTO workspace_locations (workspace_id, name, address, phone, timezone, active, location_code, brand_color, secondary_color, brand_logo) VALUES (?,?,?,?,?,?,?,?,?,?)', [workspaceId, name, address, phone, tz, active, code || '', primary || '', secondary || '', logo]);
    return { id: r.insertId };
  } catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'A location with this name exists'); throw e; }
}
// A peer batch may add field_jobs.deleted_at (trash). New job queries leave trashed jobs out when the column
// exists; checked once per process through information_schema.
let trashColumn = null;
// r11 BUG-054 (2026-10-05): a location no job references (any project, archived and trashed jobs included) can be
// deleted; one in use answers 409 with how many jobs hold it, and deactivating stays the way to retire it.
export async function deleteLocation(workspaceId, input) {
  const id = Number(input.location_id) || 0;
  return tx(async db => {
    const row = await db.get('SELECT id, name FROM workspace_locations WHERE id=? AND workspace_id=? FOR UPDATE', [id, workspaceId]);
    if (!row) fail(404, 'Location not found');
    const used = Number((await db.get('SELECT COUNT(*) AS n FROM field_jobs WHERE workspace_id=? AND location_id=?', [workspaceId, row.id]))?.n || 0);
    if (used) fail(409, `${row.name} is on ${used} job${used === 1 ? '' : 's'} (archived and trashed jobs count). Move ${used === 1 ? 'it' : 'them'} to another location first, or set this location to inactive instead.`);
    const product = await db.get('SELECT id FROM crm_products WHERE workspace_id=? AND location_id=? UNION ALL SELECT id FROM field_catalog WHERE workspace_id=? AND location_id=? LIMIT 1', [workspaceId, id, workspaceId, id]);
    if (product) fail(409, 'This office has catalog items. Reassign them or deactivate the office.');
    await db.run('DELETE FROM workspace_locations WHERE id=? AND workspace_id=?', [row.id, workspaceId]);
    return { id: row.id, name: row.name, deleted: true };
  });
}
export async function jobsHaveTrash() {
  if (trashColumn === null) {
    const r = await one("SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'field_jobs' AND column_name = 'deleted_at'").catch(() => null);
    trashColumn = r ? Number(r.n || 0) > 0 : null;
  }
  return !!trashColumn;
}
export async function jobCountsByLocation(scope) {
  const trash = (await jobsHaveTrash()) ? ' AND deleted_at IS NULL' : '';
  const rows = await q(`SELECT location_id, COUNT(*) AS n FROM field_jobs WHERE workspace_id=? AND project_id=? AND archived_at IS NULL${trash} GROUP BY location_id`, [scope.workspaceId, scope.projectId]).catch(() => []);
  return new Map(rows.map(r => [r.location_id == null ? 0 : Number(r.location_id), Number(r.n)]));
}
export async function setJobLocation(scope, input) {
  const jobId = Number(input.job_id) || 0;
  const loc = input.location_id === '' || input.location_id == null ? null : Number(input.location_id) || 0;
  if (loc !== null && !await one('SELECT id FROM workspace_locations WHERE id=? AND workspace_id=?', [loc, scope.workspaceId])) fail(404, 'Location not found');
  const trash = (await jobsHaveTrash()) ? ' AND deleted_at IS NULL' : '';
  const job = await one(`SELECT id, revision, archived_at FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?${trash}`, [jobId, scope.workspaceId, scope.projectId]);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(scope, job.id); // r11: assigned-only roles
  if (job.archived_at) fail(409, 'This job is archived.');
  if (input.revision != null && input.revision !== '' && Number(input.revision) !== Number(job.revision)) fail(409, 'This job changed. Refresh before saving.');
  const r = await q('UPDATE field_jobs SET location_id=?, revision=revision+1 WHERE id=? AND revision=?', [loc, job.id, job.revision]);
  if (!r.affectedRows) fail(409, 'This job changed. Refresh before saving.');
  const name = loc ? (await one('SELECT name FROM workspace_locations WHERE id=?', [loc]))?.name : null;
  await q("INSERT INTO field_log (workspace_id, project_id, job_id, kind, said, next_action, source) VALUES (?,?,?,'update_job',?,'','app')", [scope.workspaceId, scope.projectId, job.id, name ? `Location: ${name}` : 'Location cleared']);
  return { job_id: job.id };
}

// ---- workspace membership + switcher (JN-271) ----
export async function memberships(userId) {
  return q('SELECT w.id, w.name, m.role FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? ORDER BY w.name LIMIT 50', [userId]).catch(() => []);
}
// Moves the signed-in user to another workspace they are a member of. The role they hold where they are now is
// written back to their membership first, so switching back restores it. Returns the user row for a new session.
// #83/096: permissions are per workspace (users.role + that workspace's field_user_roles row), so after a switch
// the target's field role applies, never the old one. A deactivated login cannot switch (and cannot sign in).
export async function switchWorkspace(userId, targetWorkspaceId) {
  const target = Number(targetWorkspaceId);
  if (!Number.isSafeInteger(target) || target <= 0) fail(400, 'Pick a workspace');
  return tx(async db => {
    const u = await db.get('SELECT id, workspace_id, home_workspace_id, role, session_version, deactivated_at FROM users WHERE id=? FOR UPDATE', [userId]);
    if (!u || u.deactivated_at) fail(403, 'This login is not active');
    if (Number(u.workspace_id) === target) return u;
    const m = await db.get('SELECT role FROM workspace_members WHERE user_id=? AND workspace_id=?', [u.id, target]);
    if (!m) fail(403, 'You are not a member of that workspace');
    // W1.6 D-A1-132: a support visitor (moved in by a time-limited grant, no membership row) leaving must NOT be recorded as a member of the workspace it visited.
    const visitor = u.home_workspace_id != null && Number(u.home_workspace_id) !== Number(u.workspace_id) && !(await db.get('SELECT 1 AS x FROM workspace_members WHERE user_id=? AND workspace_id=?', [u.id, u.workspace_id]));
    if (!visitor) await db.run('INSERT INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?) ON DUPLICATE KEY UPDATE role=VALUES(role)', [u.id, u.workspace_id, u.role]);
    // 113: the workspace the login was created in stays its home (set on the first switch when still NULL).
    await db.run('UPDATE users SET home_workspace_id=COALESCE(home_workspace_id, workspace_id), workspace_id=?, role=? WHERE id=?', [target, m.role, u.id]);
    db.after?.(() => clearMemberships(u.id));
    return { ...u, workspace_id: target, role: m.role };
  });
}
