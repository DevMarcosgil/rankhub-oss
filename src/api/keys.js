// API keys (Settings > API keys). A key is `rh_` + 32 random base64url chars, shown once; only its
// SHA-256 is stored. A key acts as the user who created it (legacy rows without created_by act as the
// workspace owner), sees only that user's workspace, carries SaaS scopes (read/run/write/publish, capped by the user's
// role; NULL = pre-API legacy key = read only), and can be revoked or expire (expires_at). Rate limit: per key, per minute,
// in process memory (one Node process on the host); 429 with Retry-After when exceeded.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { monthStartUtc } from '../plans.js';
import { config } from '../config.js';
import { TOOLKITS } from '../ia.js';
import { PROFILES } from '../harness/profile.js';

export const KEY_RX = /^Bearer\s+(rh_[A-Za-z0-9_-]{16,})$/;
export const DEFAULT_RATE_PER_MIN = 60;

export function hashKey(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

// scopes: the SaaS permission list (read/run/write/publish), capped by the user's role at use (security.can).
// expiresDays: null = no expiry. The Settings form always sends both.
// maxSpendUsdMonth (migration 440): null = no key limit; otherwise paid calls made with this key stop once they would pass
// this many dollars in the calendar month (src/budgets.js reserveSpend). The workspace plan cap still applies on top.
export function parseSpendLimit(value) {
  if (value == null || String(value).trim() === '') return null;
  const n = Number(String(value).trim().replace(/^\$/, ''));
  if (!Number.isFinite(n) || n < 0 || n > 10000) throw Object.assign(new Error('The monthly spend limit must be between $0 and $10,000.'), { code: 'invalid_spend_limit' });
  return Math.round(n * 10000) / 10000;
}

export async function createKey({ workspaceId, userId = null, name = 'key', ratePerMin = DEFAULT_RATE_PER_MIN, scopes = ['read'], expiresDays = null, maxSpendUsdMonth = null, master = false }) {
  const raw = 'rh_' + crypto.randomBytes(24).toString('base64url');
  const days = expiresDays == null ? null : Number(expiresDays);
  const r = await q(`INSERT INTO api_keys (workspace_id, created_by, name, prefix, key_hash, rate_per_min, scopes, max_spend_usd_month, is_master, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${days ? 'DATE_ADD(NOW(), INTERVAL ? DAY)' : 'NULL'})`,
    [workspaceId, userId, String(name || 'key').trim().slice(0, 191) || 'key', raw.slice(0, 10), hashKey(raw), Math.max(1, Math.min(6000, Number(ratePerMin) || DEFAULT_RATE_PER_MIN)), JSON.stringify(scopes), parseSpendLimit(maxSpendUsdMonth), master ? 1 : 0, ...(days ? [days] : [])]);
  return { id: r.insertId, raw, prefix: raw.slice(0, 10) };
}

// ---------- Harness Wave 4: key scoping, finished (HARNESS_KEYS, default off) ----------
// A key's scopes JSON is an array: the SaaS capability scopes (read/run/write/publish,
// security.parseScopes filters to exactly those) plus convention entries the harness waves
// ride on the same array — `profile:<name>` (Wave 1 scaffolding override), `role:<id>`
// (Wave 3 role budgets) and, new in this wave, the toolkit allowlist (`toolkit:<key>` for a
// whole toolkit, `tool:<toolkit>/<slug>` for one tool) and the owner-set agent label
// (`label:<text>`). No migration: the column already holds this JSON. With HARNESS_KEYS off
// none of the new entries are read anywhere — keys behave exactly as before.
export const keysEnabled = () => !!config.harness?.keys;
export const keyToolkitOptions = () => [
  ...TOOLKITS.map(({key,title}) => ({key,title})),
  ...(config.harness?.customTools ? [{key:'custom',title:'Custom tools'}] : []),
];
export const TOOLKIT_KEYS = keyToolkitOptions().map(t => t.key);

const parseRawScopes = (raw) => {
  if (raw == null) return [];
  try { const v = typeof raw === 'string' ? JSON.parse(raw) : raw; return Array.isArray(v) ? v.map(String) : []; } catch { return []; }
};

// The one parse of a key's scopes JSON: capabilities plus every convention entry.
export function parseKeyScopes(raw) {
  const entries = parseRawScopes(raw);
  const pick = (rx) => { for (const s of entries) { const m = rx.exec(s.trim()); if (m) return m[1]; } return null; };
  const toolkits = entries.map((s) => /^toolkit:([a-z0-9-]+)$/.exec(s.trim())?.[1]).filter(Boolean);
  const tools = entries.map((s) => /^tool:([a-z0-9-]+)\/([a-z0-9-]+)$/.exec(s.trim()) ? s.trim().slice(5) : null).filter(Boolean);
  const projectIds = entries.map((s) => /^project:(\d+)$/.exec(s.trim())?.[1]).filter(Boolean).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
  const seatRaw = pick(/^seat:(\d+)$/);
  return {
    entries,
    capabilities: entries.filter((s) => ['read', 'run', 'write', 'publish'].includes(s)),
    toolkits: toolkits.length || tools.length ? [...new Set(toolkits)] : null,
    tools,
    // Phase 6.2 (Dec 24, 2026): the project allowlist (`project:<id>` entries,
    // the same scopes-JSON convention as toolkit:/tool:/seat:). null when the
    // key carries no project entries — the key then touches every project in
    // its workspace, exactly as every key behaved before this phase.
    projects: projectIds.length ? [...new Set(projectIds)].sort((a, b) => a - b) : null,
    profile: pick(/^profile:([a-z]+)$/),
    role: pick(/^role:([A-Za-z0-9._-]{1,80})$/),
    label: pick(/^label:(.{1,120})$/),
    // Harness Wave 8c: the optional seat binding (`seat:<user_id>`) — the key
    // acts as that seat, so dispatch loads the seat profile and intersects
    // its posture with this allowlist. Inert data while HARNESS_SEATS is off.
    seat: seatRaw != null ? Number(seatRaw) : null,
  };
}

export const keySeatId = (raw) => parseKeyScopes(raw).seat;

export const keyToolkits = (raw) => parseKeyScopes(raw).toolkits;
// Legacy integrations can have a null cap or implicit access to every toolkit.
// Strict agent deployments require an explicit limit (zero means free only).
export function runtimeKeyReady(key) {
  if (!key || Number(key.is_master) || key.max_spend_usd_month==null ||
      !Number.isFinite(Number(key.max_spend_usd_month)) || Number(key.max_spend_usd_month)<0) return false;
  const parsed=parseKeyScopes(key.scopes);
  return !!(parsed.tools.length || parsed.toolkits?.length);
}
export const keyLabel = (raw) => parseKeyScopes(raw).label;
export const keyProfileName = (raw) => parseKeyScopes(raw).profile;

// The dispatch question: may this key call `toolkit/slug`? No allowlist entries = no
// restriction (every key that exists today). A toolkit entry grants the whole toolkit;
// a tool entry grants exactly that one tool.
export function keyAllowsTool(raw, toolKeyStr) {
  const p = parseKeyScopes(raw);
  if (!p.toolkits && !p.tools.length) return true;
  const tk = String(toolKeyStr || '').split('/')[0];
  return (p.toolkits || []).includes(tk) || p.tools.includes(String(toolKeyStr || ''));
}

export const keyProjects = (raw) => parseKeyScopes(raw).projects;

// The project-side dispatch question (Phase 6.2): may this key touch project
// `projectId`? No project entries = no restriction (every key that exists
// today, the master key included). With entries, only the named projects.
export function keyAllowsProject(raw, projectId) {
  const projects = parseKeyScopes(raw).projects;
  return !projects || projects.includes(Number(projectId));
}

// The confinement the CALLER of this request carries, or null. Only API keys
// are confined, and only with HARNESS_KEYS on — the same gate as the toolkit
// allowlist above, so with the flag off project: entries are inert data and
// every key behaves exactly as before. Sessions are never confined (the
// owner in their own UI is not a developer key).
export function confinedProjects(auth) {
  if (!keysEnabled() || auth?.kind !== 'api-key' || !auth.apiKey) return null;
  return parseKeyScopes(auth.apiKey.scopes).projects;
}

// Builds the scopes array to store. Capability scopes come from `scopes` (or the existing
// array's); profile/label/toolkits are replaced wholesale (null clears); entries this
// function does not own (role:*, tool:*) are preserved from `existing`. The Wave 8c
// `seat:` binding is replaced wholesale too when `seat` is passed (null clears it)
// and preserved when it is not.
export function composeKeyScopes({ scopes = null, existing = null, profile = undefined, label = undefined, toolkits = undefined, tools = undefined, seat = undefined, projects = undefined } = {}) {
  const base = existing != null ? parseRawScopes(existing) : [];
  const caps = scopes != null ? [...new Set([].concat(scopes).map(String).filter((s) => ['read', 'run', 'write', 'publish'].includes(s)))] : base.filter((s) => ['read', 'run', 'write', 'publish'].includes(s));
  if (!caps.length) throw Object.assign(new Error('A key needs at least one capability scope.'), { code: 'invalid_scopes' });
  const out = [...caps];
  for (const s of base) if (/^role:/.test(s) || /^tool:/.test(s)) out.push(s);
  const seatVal = seat === undefined ? parseKeyScopes(base).seat : seat;
  if (seatVal != null) out.push(`seat:${Number(seatVal)}`);
  const prof = profile === undefined ? parseKeyScopes(base).profile : profile;
  if (prof != null && prof !== '') {
    if (!PROFILES[String(prof)]) throw Object.assign(new Error(`Unknown scaffolding profile "${prof}".`), { code: 'invalid_profile' });
    out.push(`profile:${prof}`);
  }
  const lab = label === undefined ? parseKeyScopes(base).label : label;
  if (lab != null && String(lab).trim() !== '') out.push(`label:${String(lab).trim().slice(0, 120)}`);
  const tks = toolkits === undefined ? parseKeyScopes(base).toolkits : toolkits;
  if (tks != null) {
    for (const tk of [...new Set([].concat(tks).map(String))]) {
      if (!TOOLKIT_KEYS.includes(tk)) throw Object.assign(new Error(`Unknown toolkit "${tk}".`), { code: 'invalid_toolkit' });
      out.push(`toolkit:${tk}`);
    }
  }
  if (tools !== undefined && tools != null) for (const t of [].concat(tools).map(String)) if (/^[a-z0-9-]+\/[a-z0-9-]+$/.test(t)) out.push(`tool:${t}`);
  // Phase 6.2: the project allowlist, same replace-wholesale semantics as
  // toolkits (undefined preserves the existing entries, null clears the
  // confinement, an array sets it). Ids must be positive integers — anything
  // else is refused at compose time, never stored as a silent no-op entry.
  const projs = projects === undefined ? parseKeyScopes(base).projects : projects;
  if (projs != null) {
    for (const id of [...new Set([].concat(projs).map((v) => Number(v)))]) {
      if (!Number.isSafeInteger(id) || id <= 0) throw Object.assign(new Error(`Unknown project "${id}" in the key project allowlist.`), { code: 'invalid_project_scope' });
      out.push(`project:${id}`);
    }
  }
  return [...new Set(out)];
}

// The key-creation presets the settings screens offer. 'read-only-ai' is the one the spec
// names: a key that can look at anything and change nothing (read capability only — the
// scope gate refuses run/write/publish before dispatch ever sees the call).
//
// G-24 (Dec 27, 2026): per-agent key templates. A template is a preset with a face — a
// default key name, an agent label (the `label:` scopes entry the work log shows) and a
// one-line blurb for the key screens and the public /connect-ai page. Templates change
// NOTHING about minting: the owner still creates the key through the existing flow, the
// template only prefills name/scopes/label, and the project allowlist stays whatever the
// owner ticks on the form. No template carries `publish` — customer-facing sends stay on
// the owner's own key and behind the approval gates. Resolved through presetScopes, so
// every create flow that honors presets (Classic settings, ROS API & MCP, harness tab)
// honors templates with no new plumbing; the HARNESS_KEYS gate on those flows applies
// exactly as it does to 'read-only-ai' today.
export const KEY_TEMPLATES = [
  {
    id: 'analyst', aliases: ['read-only-ai'],
    title: 'AI Analyst — read-only',
    keyName: 'AI Analyst (read-only)', label: 'AI analyst',
    blurb: 'Looks at anything, changes nothing. Reports, answers and audits from your real records.',
    scopes: ['read'],
  },
  {
    id: 'operator', aliases: [],
    title: 'AI Operator — read + run',
    keyName: 'AI Operator', label: 'AI operator',
    blurb: 'Reads your records and runs lookups and reports (paid data calls still stop at the key’s spend cap). Cannot change anything.',
    scopes: ['read', 'run'],
  },
  {
    id: 'operator-write', aliases: [],
    title: 'AI Operator + Write — no publish',
    keyName: 'AI Operator (write)', label: 'AI operator (write)',
    blurb: 'Everything the Operator can do, plus drafts and record updates — estimates, jobs, notes. Sends and publishes stay gated.',
    scopes: ['read', 'run', 'write'],
  },
];

export function keyTemplates() {
  return KEY_TEMPLATES.map((t) => ({ ...t, aliases: [...t.aliases], scopes: [...t.scopes] }));
}

export function keyTemplate(id) {
  const want = String(id || '').trim();
  if (!want) return null;
  const t = KEY_TEMPLATES.find((x) => x.id === want || x.aliases.includes(want));
  return t ? { ...t, aliases: [...t.aliases], scopes: [...t.scopes] } : null;
}

export function presetScopes(preset) {
  const t = keyTemplate(preset);
  return t ? [...t.scopes] : null;
}

// Owner edit of an existing key's harness entries (label / profile / toolkit allowlist),
// from the key screens. Capability scopes and role/tool entries are preserved; the update
// is workspace-scoped and returns the fresh row, or null when the key is not this
// workspace's (another tenant's key id is simply not found — nothing leaks).
export async function updateKeyHarness(workspaceId, id, { label = undefined, profile = undefined, toolkits = undefined, seat = undefined, projects = undefined } = {}) {
  const row = await one('SELECT id, scopes FROM api_keys WHERE id = ? AND workspace_id = ?', [Number(id), Number(workspaceId)]);
  if (!row) return null;
  const scopes = composeKeyScopes({ existing: row.scopes, label, profile, toolkits, seat, projects });
  await q('UPDATE api_keys SET scopes = ? WHERE id = ? AND workspace_id = ?', [JSON.stringify(scopes), Number(id), Number(workspaceId)]);
  return one('SELECT * FROM api_keys WHERE id = ? AND workspace_id = ?', [Number(id), Number(workspaceId)]);
}

// Month spend + last activity per key, read from the Wave 2 work log. Grouping key: the
// actor's `key_id` — the field the dispatch adds with HARNESS_KEYS on. (The actor's
// `api_key_id` cannot be used: the Wave 2 redactor blanks any field named like a
// credential before storage.) Entries written while the flag was off carry no key_id and
// so count toward no key here — the activity record starts when the flag turns on.
// Returns a Map keyId -> { month_spend_usd, entries, last_activity_at }. Any failure
// (the work-log table absent because Wave 2 never landed, etc.) reads as empty: the key
// list must never break over an activity lookup.
export async function keyWorkLogActivity(workspaceId) {
  const out = new Map();
  try {
    const rows = await q(`SELECT CAST(JSON_EXTRACT(actor_json, '$.key_id') AS UNSIGNED) AS key_id,
      COALESCE(SUM(cost_usd), 0) AS spend, COUNT(*) AS entries, MAX(created_at) AS last_at
      FROM harness_work_log WHERE workspace_id = ? AND created_at >= ? AND JSON_EXTRACT(actor_json, '$.key_id') IS NOT NULL
      GROUP BY key_id`, [Number(workspaceId), monthStartUtc(new Date())]);
    for (const r of rows) if (r.key_id != null) out.set(Number(r.key_id), { month_spend_usd: Math.round(Number(r.spend || 0) * 10000) / 10000, entries: Number(r.entries || 0), last_activity_at: r.last_at || null });
  } catch { /* work log not present — activity reads as none */ }
  return out;
}

// ---------- the owner MASTER key (migration 840) ----------
// One active master key per owner: it carries every scope and can act in any workspace the
// owner owns (ownedWorkspaces below), for the REST API and MCP alike. Creating a new one
// revokes the previous one (rotation). No expiry by default: revocation is its lifecycle,
// exactly like a normal key (shown once, revocable, listed in Settings > API & MCP).
export const MASTER_SCOPES = ['read', 'run', 'write', 'publish'];

export async function createMasterKey({ workspaceId, userId, name = 'Master key', maxSpendUsdMonth = null }) {
  // Rotation spans every workspace the owner owns (a master created from another owned
  // workspace's Settings page retires too) — the owned set is resolved through the same
  // ownedWorkspaces() the request path trusts, and the UPDATE names workspace_id like
  // every other key query.
  const owned = await ownedWorkspaces({ id: userId, workspace_id: workspaceId, role: 'owner' });
  const ids = [...new Set([Number(workspaceId), ...owned.map((w) => w.id)])];
  await q(`UPDATE api_keys SET revoked_at = NOW() WHERE workspace_id IN (${ids.map(() => '?').join(',')}) AND created_by = ? AND is_master = 1 AND revoked_at IS NULL`, [...ids, userId]);
  return createKey({ workspaceId, userId, name, scopes: MASTER_SCOPES, expiresDays: null, maxSpendUsdMonth, master: true });
}

// The workspaces a user OWNS: their workspace_members rows with role='owner', plus their home
// workspace when their login role there is owner (tolerant of a missing membership row).
// This is the ONLY reach a master key ever gets — a workspace owned by somebody else is
// never in the list, so a master key presented against it resolves to nothing (401).
export async function ownedWorkspaces(user) {
  const rows = await q('SELECT w.id, w.name, w.slug, w.plan FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? AND m.role = ? ORDER BY w.id', [user.id, 'owner']).catch(() => []);
  const out = rows.map((r) => ({ id: Number(r.id), name: r.name, slug: r.slug, plan: r.plan }));
  if (user.role === 'owner' && user.workspace_id && !out.some((w) => w.id === Number(user.workspace_id))) {
    const home = await one('SELECT id, name, slug, plan FROM workspaces WHERE id = ?', [user.workspace_id]);
    if (home) out.unshift({ id: Number(home.id), name: home.name, slug: home.slug, plan: home.plan });
  }
  return out;
}

// Where a master key acts on this request: the requested workspace (header x-rankhub-workspace
// or ?workspace=, an id or a slug) when the key's creator owns it, else the key's home
// workspace. A requested workspace the creator does NOT own returns null — the caller refuses
// the request; it never falls back silently and never reaches another tenant's data.
export async function resolveMasterWorkspace(key, user, requested) {
  const owned = await ownedWorkspaces(user);
  const want = String(requested || '').trim();
  if (!want) return { workspaceId: Number(key.workspace_id), owned };
  const hit = owned.find((w) => String(w.id) === want || w.slug === want);
  return hit ? { workspaceId: hit.id, owned } : null;
}

export async function revokeKey(workspaceId, id) {
  const r = await q('UPDATE api_keys SET revoked_at = NOW() WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL', [Number(id), workspaceId]);
  return r.affectedRows > 0;
}

// Read only. idle_blocked is computed here (never stored): true when the flag is on and the key would not be accepted
// for being idle. Turning the flag off makes every key accepted again, and nothing in the table has changed.
export async function listKeys(workspaceId) {
  const rows = await q('SELECT k.id, k.name, k.prefix, k.scopes, k.is_master, k.created_at, k.last_used_at, k.last_used_via, k.revoked_at, k.expires_at, k.rate_per_min, k.max_spend_usd_month, (SELECT COALESCE(SUM(CASE WHEN sr.state = "settled" THEN sr.actual_usd ELSE sr.estimated_usd END),0) FROM spend_reservations sr WHERE sr.api_key_id = k.id AND sr.state IN ("settled","reserved","uncertain") AND sr.created_at >= ?) AS month_spend_usd, u.email AS user_email FROM api_keys k LEFT JOIN users u ON u.id = k.created_by WHERE k.workspace_id = ? ORDER BY k.id DESC', [monthStartUtc(new Date()), workspaceId]);
  const since = idleExpiry();
  let out;
  if (!since) out = rows.map((r) => ({ ...r, idle_blocked: false }));
  else {
    const floor = Date.now() - IDLE_EXPIRY_DAYS * 86400000;
    out = rows.map((r) => {
      const last = Math.max(new Date(r.last_used_at || r.created_at).getTime(), Date.parse(`${since.replace(' ', 'T')}Z`));
      return { ...r, idle_blocked: !r.revoked_at && last < floor };
    });
  }
  // Harness Wave 4 (flag on only): each row gains the parsed harness entries (allowlist,
  // label, profile) and the key's month spend + last activity from the Wave 2 work log.
  // With the flag off the rows are exactly what they were before this wave.
  if (keysEnabled()) {
    const activity = await keyWorkLogActivity(workspaceId);
    for (const r of out) {
      const p = parseKeyScopes(r.scopes);
      r.harness = { toolkits: p.toolkits, tools: p.tools, profile: p.profile, label: p.label, seat: p.seat, projects: p.projects };
      const a = activity.get(Number(r.id));
      r.log_month_spend_usd = a ? a.month_spend_usd : 0;
      r.log_entries_month = a ? a.entries : 0;
      r.log_last_activity_at = a ? a.last_activity_at : null;
    }
  }
  return out;
}

// Where a Bearer key is accepted. The API and MCP endpoints, plus the older read-only
// `?format=json|csv` GETs on tool pages. Never the HTML form POSTs: a key reaches writes,
// spends and publishes only through /api/v1, where run/confirm gates apply.
export function bearerAllowed(req) {
  const path = String(req.url || '').split('?')[0];
  if (path === '/mcp' || path.startsWith('/api/')) return true;
  const m = req.method;
  return (m === 'GET' || m === 'HEAD') && ['json', 'csv'].includes(String(req.query?.format || ''));
}

/** Resolves an Authorization header to { key, user } or null. Revoked and unknown keys are null. */
export async function lookupKey(header) {
  const m = KEY_RX.exec(String(header || ''));
  if (!m) return null;
  const idle = idleKeyClause();
  const key = await one(`SELECT id, workspace_id, created_by, name, prefix, rate_per_min, scopes, is_master, max_spend_usd_month FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())${idle.sql}`, [hashKey(m[1]), ...idle.args]);
  if (!key) return null;
  const user = key.created_by
    ? await one('SELECT id, workspace_id, email, name, role, email_verified_at, session_version, deactivated_at, ui_mode FROM users WHERE id = ? AND workspace_id = ?', [key.created_by, key.workspace_id])
    : await one('SELECT id, workspace_id, email, name, role, email_verified_at, session_version, deactivated_at, ui_mode FROM users WHERE workspace_id = ? AND role = "owner" ORDER BY id LIMIT 1', [key.workspace_id]);
  if (!user) return null;
  return { key, user };
}

// W10.4 (D-A6-078): a key idle for 90 days is not accepted. Behind RANKHUB_KEY_IDLE_EXPIRY=1 AND RANKHUB_KEY_IDLE_SINCE=<date>.
// The clock is GREATEST(last use or creation, the since date), so enabling the feature never cuts off a key on its first
// day. Read-only: nothing is written to api_keys, so turning the flag off restores every key at once. Every place a key is
// accepted (lookupKey here, the internal session in src/auth.js, and the upload link in src/field/plan-upload-link.js)
// uses idleKeyClause(). No warning email is sent yet (the row's missing_what).
export const IDLE_EXPIRY_DAYS = 90;
let idleWarned = false;
// The since date as 'YYYY-MM-DD HH:MM:SS' in UTC, or null when the feature is off. Flag on without a valid date logs once and stays off.
export function idleExpiry() {
  if (process.env.RANKHUB_KEY_IDLE_EXPIRY !== '1') return null;
  const raw = String(process.env.RANKHUB_KEY_IDLE_SINCE || '').trim();
  const d = /^\d{4}-\d{2}-\d{2}/.test(raw) ? new Date(raw.length === 10 ? `${raw}T00:00:00Z` : raw) : null;
  if (!d || Number.isNaN(d.getTime())) {
    if (!idleWarned) { idleWarned = true; console.warn(JSON.stringify({ level: 'warn', msg: 'RANKHUB_KEY_IDLE_EXPIRY=1 needs RANKHUB_KEY_IDLE_SINCE=<ISO date>; idle key expiry stays OFF' })); }
    return null;
  }
  return d.toISOString().slice(0, 19).replace('T', ' ');
}
export const idleExpiryOn = () => idleExpiry() !== null;
// The shared condition for a WHERE clause on api_keys: { sql, args } to append. Empty when the feature is off.
export function idleKeyClause(alias = '') {
  const since = idleExpiry();
  if (!since) return { sql: '', args: [] };
  const a = alias ? `${alias}.` : '';
  return { sql: ` AND GREATEST(COALESCE(${a}last_used_at, ${a}created_at), CAST(? AS DATETIME)) >= DATE_SUB(NOW(), INTERVAL ? DAY)`, args: [since, IDLE_EXPIRY_DAYS] };
}

export async function touchKey(id, via) {
  await q('UPDATE api_keys SET last_used_at = NOW(), last_used_via = ? WHERE id = ?', [via, id]);
}

// ---------- rate limit: fixed one-minute window per key ----------
const windows = new Map();

export function rateCheck(key, now = Date.now()) {
  const limit = Number(key.rate_per_min) || DEFAULT_RATE_PER_MIN;
  const start = now - (now % 60000);
  let w = windows.get(key.id);
  if (!w || w.start !== start) { w = { start, count: 0 }; windows.set(key.id, w); }
  w.count++;
  const resetSec = Math.ceil((start + 60000 - now) / 1000);
  return { ok: w.count <= limit, limit, remaining: Math.max(0, limit - w.count), resetSec };
}

export function resetRateLimits() {
  windows.clear();
}
