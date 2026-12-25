// Harness Wave 8a — Custom Tools, endpoint kind (spec §3.10 / Wave 8 brief §8.1):
// a workspace-owned tool definition (custom/<slug>) that registers into the single
// dispatch (src/api/tools.js runTool) at activation, so the Wave 3 gateway tiers it,
// the Wave 4 key allowlists scope it, role budgets count it and the Wave 2 work log
// attributes it exactly like a native tool. This module is the definition store +
// validator + lifecycle; the executor (the egress-governed endpoint call) lives in
// custom-tools-run.js. NO customer code executes here or anywhere in v1: the
// customer hosts the code, RankHub calls their https endpoint with a signed envelope.
//
// Lifecycle: draft (inert, invisible to dispatch) → validate (deterministic gates,
// failures listed, never silently fixed) → activation is a Tier 3 owner act through
// the Wave 3 queue on the content-hashed version (author ≠ approver) → invoke →
// edit = a new draft version while the approved one keeps serving → rollback to a
// previously approved byte-identical version is Tier 1 → pause/kill is one tap,
// effective on the next call. Provenance (author, source lineage, version, content
// hash) mirrors va_agent_packages (migration 830) so Stage 3 reads both alike.
//
// Secrets are by reference only: a definition names a secret (secret_ref); the value
// is sealed with the tenant-bound vault envelope into harness_custom_tool_secrets
// and resolved server-side at call time. The value never appears in a definition
// read, a work-log entry, or an error message.
import crypto from 'node:crypto';
import { isIP } from 'node:net';
import { isPrivateIp } from '../security/ssrf-guard.js';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { canonical } from './worklog.js';
import { getApproval, queueApproval } from './policy.js';
import { encryptTenantSecret, decryptTenantSecret } from '../security/vault-envelope.js';

export const customToolsEnabled = () => !!config.harness?.customTools;
export const customCodeEnabled = () => !!config.harness?.customCode;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const fail = (code, message) => Object.assign(new Error(message), { code });
const assertEnabled = () => { if (!customToolsEnabled()) throw fail('custom_tools_disabled', 'Custom tools are not enabled in this workspace (HARNESS_CUSTOM_TOOLS is off).'); };

// ---------------------------------------------------------------- SSRF floor
// One implementation, used at validate time AND at call time (the executor
// re-checks — a definition planted around validation still cannot dial a
// private target). Literal checks live here (sync); name resolution happens in
// the executor's default transport.
export function ipIsPrivate(ip) {
  const address = String(ip).toLowerCase();
  if (!isIP(address) || isPrivateIp(address)) return true;
  // Refuse transition, translation, mapped, documentation and special-service prefixes.
  if (isIP(address) === 6) return !/^[23][0-9a-f]{3}:/.test(address) || /^(2001:(?:0?[0-1]?[0-9a-f]{1,2}|db8):|2002:|3fff:)/.test(address);
  return address.startsWith('192.88.99.') || address === '168.63.129.16';
}

export function endpointHostProblem(urlStr) {
  let u;
  try { u = new URL(String(urlStr || '')); } catch { return 'endpoint URL does not parse'; }
  if (u.protocol !== 'https:') return 'endpoint URL must be https';
  const host = u.hostname.toLowerCase();
  if (!host) return 'endpoint URL has no host';
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return `endpoint host ${host} is private (loopback / local names are refused)`;
  }
  if (u.username || u.password || u.port || u.search || u.hash || host.endsWith('.')) return 'Use HTTPS on port 443 without URL credentials, query or fragment';
  if (!host.includes('.') || (isIP(host) && ipIsPrivate(host))) return `endpoint host ${host} is a private, loopback or link-local address (refused)`;
  return null;
}

// ---------------------------------------------------------------- validation
const SLUG_RX = /^[a-z0-9][a-z0-9-]{0,79}$/;
// Secret-shaped strings anywhere in a definition are refused (the Brain
// quarantine rule applied to tools): a definition carries references, never values.
const SECRET_SHAPE_RX = /(sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{16,})/;

export const containsCredential = value => SECRET_SHAPE_RX.test(JSON.stringify(value ?? {}));

export function normalizeDefinition(input = {}) {
  const endpoint = input.endpoint && typeof input.endpoint === 'object' ? input.endpoint : {};
  const auth = endpoint.auth && typeof endpoint.auth === 'object' ? endpoint.auth : null;
  return {
    slug: String(input.slug || '').trim().toLowerCase(),
    title: String(input.title || '').trim().slice(0, 180),
    description: String(input.description || '').trim().slice(0, 1000),
    kind: input.kind === 'code' ? 'code' : 'endpoint',
    code: input.kind === 'code' ? {
      runtime: String((input.code && typeof input.code === 'object' ? input.code : {}).runtime || 'node'),
      source: typeof (input.code && typeof input.code === 'object' ? input.code : {}).source === 'string' ? input.code.source : '',
      secret_refs: [...new Set((Array.isArray((input.code && typeof input.code === 'object' ? input.code : {}).secret_refs) ? input.code.secret_refs : []).map((r) => String(r || '').trim().slice(0, 80)).filter(Boolean))],
    } : null,
    endpoint: {
      url: String(endpoint.url || '').trim(),
      method: String(endpoint.method || 'POST').toUpperCase(),
      cost_usd: endpoint.cost_usd ?? 0,
      ...(auth ? { auth: { type: ['bearer', 'header'].includes(auth.type) ? auth.type : 'bearer', ...(auth.type === 'header' ? { header: String(auth.header || 'X-Api-Key').slice(0, 60) } : {}), secret_ref: String(auth.secret_ref || '').trim().slice(0, 80) } } : {}),
    },
    input_schema: input.input_schema && typeof input.input_schema === 'object' ? input.input_schema : null,
    flags: input.flags && typeof input.flags === 'object' && ['moves_money','external_audience','reversible'].every(k => typeof input.flags[k] === 'boolean')
      ? { moves_money: input.flags.moves_money === true, external_audience: input.flags.external_audience === true, reversible: input.flags.reversible === true }
      : null,
    declared_class: ['read', 'action'].includes(input.declared_class) ? input.declared_class : 'action',
    timeout_ms: input.timeout_ms != null && input.timeout_ms !== '' ? Number(input.timeout_ms) : null,
  };
}

export function contentHashOf(def) {
  const { flags, ...rest } = def;
  const f = flags ? { moves_money: !!flags.moves_money, external_audience: !!flags.external_audience, reversible: !!flags.reversible } : null;
  return sha(canonical({ ...rest, flags: f }));
}

// The tier a version carries once approved. Assigned by these rules, never by the
// author's say-so: money-moving, external-facing or irreversible tools are Tier 3;
// a declared read is Tier 1; a reversible internal action is Tier 2. The author's
// proposed tier is advisory only and is never consulted here.
export function classifyCustomVersion(def) {
  const f = def.flags || {};
  if (f.moves_money || f.external_audience || !f.reversible) return 3;
  if (def.declared_class === 'read') return 1;
  return 2;
}

function validSchema(node, depth = 0) {
  if (!node || depth > 6 || !['object','array','string','boolean','number','integer','null'].includes(node.type)) return false;
  if (!Object.keys(node).every(k=>['type','properties','required','items','enum','description','additionalProperties'].includes(k))) return false;
  if (node.additionalProperties != null && node.additionalProperties !== false) return false;
  if (node.enum && !Array.isArray(node.enum)) return false;
  if (node.type === 'array') return validSchema(node.items, depth + 1);
  if (node.type !== 'object') return true;
  const props = node.properties ?? {};
  return typeof props === 'object' && !Array.isArray(props) && Object.entries(props).every(([k,v]) =>
    !['__proto__','constructor','prototype'].includes(k) && !/(password|passwd|secret|token|api[_-]?key|authorization|cookie|credential|private[_-]?key)/i.test(k) && validSchema(v,depth+1)) &&
    (!node.required || Array.isArray(node.required) && node.required.every(k => Object.hasOwn(props,k)));
}


// ---------------------------------------------------------------- code screening (Wave 8b)
// Static screening at draft-save time: defense in depth, NOT the boundary. It
// refuses the obvious escape shapes with a clear author-facing error so honest
// authors learn the sandbox's rules before the approval queue does. The
// sandbox (code-sandbox.js) must — and in the test battery does — hold even
// when a definition carrying these shapes is planted around this screen.
const CODE_SCREEN_RULES = [
  [/\brequire\s*\(\s*['"`][^'"`]*['"`]/, 'require() is not available inside code tools — v1 provides no modules at all (the code gets its input, its named secrets and log(), plus the JavaScript language itself)'],
  [/\bimport\s*\(/, 'dynamic import() is not available inside code tools'],
  [/^\s*import\s+[\w{'"']/m, 'import statements are not available inside code tools — the code is a function body, not a module'],
  [/\bprocess\s*[.[]/, 'process is not available inside code tools (no environment, no host)'],
  [/child_process/, 'child_process is not available inside code tools (no spawning, ever)'],
  [/\.constructor\b|\[\s*['"]constructor['"]\s*\]/, 'constructor-chain access is refused by screening — and blocked by the sandbox itself (string code generation is disabled in the context)'],
  [/__proto__/, '__proto__ access is refused by screening'],
  [/\beval\s*\(/, 'eval is not available inside code tools'],
  [/\bFunction\s*\(/, 'the Function constructor is not available inside code tools'],
  [/\bglobalThis\s*[.[]\s*['"]?(process|require|global)['"]?/, 'reaching for host globals is refused by screening — the sandbox context has none to reach'],
];
export function screenCodeSource(source) {
  const src = String(source ?? '');
  const problems = [];
  for (const [rx, message] of CODE_SCREEN_RULES) if (rx.test(src)) problems.push(message);
  return problems;
}

export function validateDefinition(input = {}) {
  const def = normalizeDefinition(input);
  const errors = [];
  if (!SLUG_RX.test(def.slug)) errors.push('slug must be 1-80 chars of a-z, 0-9 and hyphens, starting with a letter or digit (it becomes custom/<slug> everywhere: key allowlists, tiers, the log)');
  if (input.kind && !['endpoint', 'code'].includes(input.kind)) errors.push('kind must be endpoint or code');
  if (input.endpoint?.auth && ('value' in Object(input.endpoint.auth) || 'token' in Object(input.endpoint.auth))) errors.push('Use a secret reference only.');
  if (!def.title) errors.push('title is required (it is what the AI sees in the catalog)');
  if (!def.description) errors.push('description is required (written for the model, approved as part of the definition)');
  if (def.kind === 'code') {
    if (!customCodeEnabled()) errors.push('code tools are not enabled in this workspace (HARNESS_CUSTOM_CODE is off)');
    if (def.code.runtime !== 'node') errors.push('code.runtime must be "node" — the only runtime in v1');
    if (!def.code.source.trim()) errors.push('code.source is required for a code tool (the function body the sandbox runs)');
    if (def.code.source.length > 64000) errors.push('code.source exceeds the 64000 character limit');
    if (def.code.secret_refs.length > 8) errors.push('code.secret_refs names at most 8 secrets');
    for (const ref of def.code.secret_refs) if (!/^[a-z0-9_.-]{1,80}$/i.test(ref)) errors.push(`code.secret_refs entry ${ref} is not a valid secret reference name`);
    for (const problem of screenCodeSource(def.code.source)) errors.push(`code screening: ${problem}`);
  } else {
  const hostProblem = endpointHostProblem(def.endpoint.url);
  if (hostProblem) errors.push(hostProblem);
  if (def.endpoint.method !== 'POST') errors.push('Only signed HTTPS POST is supported.');
  if (!Number.isFinite(def.endpoint.cost_usd) || def.endpoint.cost_usd < 0 || def.endpoint.cost_usd > 10000 ||
      Number(def.endpoint.cost_usd.toFixed(4)) !== def.endpoint.cost_usd) errors.push('cost_usd must be a fixed call cost with up to four decimals.');
  if (def.endpoint.auth?.type === 'header' && !/^X-(?!(?:RankHub|Forwarded|Original|Real|Rewrite|HTTP|Accel)-)[a-z0-9-]{1,55}$/i.test(def.endpoint.auth.header)) errors.push('Use an X- header outside the RankHub namespace.');
  if (input.endpoint?.auth && (!['bearer','header'].includes(input.endpoint.auth.type) || !def.endpoint.auth)) errors.push('Choose bearer or header authentication.');
  if (def.endpoint.auth && !/^[a-z0-9_.-]{1,80}$/i.test(def.endpoint.auth.secret_ref)) errors.push('endpoint auth names a secret_ref (a reference, never a value)');
  }
  if (!def.input_schema || def.input_schema.type !== 'object') errors.push('input_schema must be a JSON Schema object with type: "object"');
  if (def.input_schema && !validSchema(def.input_schema)) errors.push('Declare typed properties and required fields, with array items for lists.');
  if (JSON.stringify(def.input_schema).length > 2000) errors.push('Input schema exceeds the exact owner review limit of 2000 characters.');
  if (def.kind !== 'code' && (Buffer.byteLength(JSON.stringify(def)) > 8192 || def.endpoint.url.length > 1024)) errors.push('Tool definition or URL is too large.');
  if (!def.flags) errors.push('flags are required: declare moves_money, external_audience and reversible — an undeclared tool cannot be classified');
  if (def.timeout_ms != null && (!Number.isInteger(def.timeout_ms) || def.timeout_ms < 10 || def.timeout_ms > 30000)) errors.push('timeout_ms must be between 10 and 30000');
  if (containsCredential(def)) errors.push('the definition contains a secret-shaped string — definitions carry secret references, never values');
  return { errors, def: errors.length ? null : { ...def, content_hash: contentHashOf(def), tier: classifyCustomVersion(def) } };
}

// ---------------------------------------------------------------- row shaping
const versionOut = (r) => (r ? {
  id: Number(r.id), tool_id: Number(r.tool_id), version_num: Number(r.version_num), kind: r.kind,
  endpoint: parseJson(r.endpoint_json), code: parseJson(r.code_json), input_schema: parseJson(r.input_schema_json),
  title: parseJson(r.flags_json)?.title, description: parseJson(r.flags_json)?.description,
  flags: parseJson(r.flags_json), declared_class: r.declared_class,
  tier: r.tier == null ? null : Number(r.tier), timeout_ms: r.timeout_ms == null ? null : Number(r.timeout_ms),
  content_hash: r.content_hash, status: r.status,
  created_by_user_id: r.created_by_user_id ?? null, created_by_api_key_id: r.created_by_api_key_id == null ? null : Number(r.created_by_api_key_id),
  // Phase 6.2 (migration 928): the transport the version was authored through
  // ('mcp' | 'rest'), stamped from the caller's auth at insert time — null on
  // versions authored before the stamp existed. `test_runs` is attached by
  // getTool (the version's draft test-run record: count + latest outcome).
  created_via: r.created_via ?? null, test_runs: r.test_runs ?? null,
  created_at: r.created_at,
} : null);

const toolOut = (r, { activeVersion = null, versions = null, usage = null } = {}) => (r ? {
  id: Number(r.id), workspace_id: Number(r.workspace_id), slug: r.slug, key: `custom/${r.slug}`,
  title: r.title, description: r.description, status: r.status,
  author_user_id: r.author_user_id ?? null, author_api_key_id: r.author_api_key_id == null ? null : Number(r.author_api_key_id),
  author_workspace_id: Number(r.author_workspace_id), source_tool_id: r.source_tool_id == null ? null : Number(r.source_tool_id),
  visibility: r.visibility,
  health_status: r.health_status, health_failures: Number(r.health_failures || 0),
  last_error: r.last_error || '', last_called_at: r.last_called_at || null,
  active_version: activeVersion, ...(versions ? { versions } : {}),
  month_calls: usage?.calls ?? 0, month_errors: usage?.errors ?? 0,
  created_at: r.created_at, updated_at: r.updated_at,
} : null);

const monthOf = (d = new Date()) => d.toISOString().slice(0, 7);

async function usageFor(workspaceId,toolId) {
  const r = await one('SELECT calls, errors FROM harness_custom_tool_usage WHERE workspace_id = ? AND tool_id = ? AND month = ?', [Number(workspaceId), Number(toolId), monthOf()]);
  return { calls: Number(r?.calls || 0), errors: Number(r?.errors || 0) };
}

async function toolRow(workspaceId, idOrSlug) {
  if (idOrSlug == null || idOrSlug === '') return null;
  const byId = typeof idOrSlug === 'number' ? idOrSlug : NaN;
  if (Number.isFinite(byId) && String(byId) === String(idOrSlug).trim()) {
    return one('SELECT * FROM harness_custom_tools WHERE id = ? AND workspace_id = ?', [byId, Number(workspaceId)]);
  }
  return one('SELECT * FROM harness_custom_tools WHERE workspace_id = ? AND slug = ?', [Number(workspaceId), String(idOrSlug).trim().toLowerCase()]);
}

export async function getTool(workspaceId, idOrSlug) {
  if (!customToolsEnabled()) return null;
  const row = await toolRow(workspaceId, idOrSlug);
  if (!row) return null;
  const versions = await q('SELECT * FROM harness_custom_tool_versions WHERE workspace_id = ? AND tool_id = ? ORDER BY version_num ASC', [row.workspace_id,row.id]);
  const active = versions.find((v) => Number(v.id) === Number(row.active_version_id)) || null;
  const shaped = versions.map(versionOut);
  // Phase 6.2: each version carries its draft test-run record (count + the
  // latest outcome) — the spec's "results record on the version". A missing
  // table (pre-928 database) reads as no runs rather than breaking the read.
  const runs = await q('SELECT version_id, state, code, created_at FROM harness_custom_tool_test_runs WHERE workspace_id = ? AND tool_id = ? ORDER BY id', [row.workspace_id, row.id]).catch(() => []);
  const byVersion = new Map();
  for (const r of runs) {
    const e = byVersion.get(Number(r.version_id)) || { count: 0, last: null };
    e.count += 1;
    e.last = { state: r.state, code: r.code || null, at: r.created_at };
    byVersion.set(Number(r.version_id), e);
  }
  for (const v of shaped) v.test_runs = byVersion.get(Number(v.id)) || { count: 0, last: null };
  return toolOut(row, { activeVersion: versionOut(active), versions: shaped, usage: await usageFor(workspaceId,row.id) });
}

// Phase 6.2: the test-run target — one version row of a tool in this
// workspace (the named version, or the latest by version_num). Returns the
// raw rows the executor needs; the DRAFT check is the caller's (the handler
// refuses any non-draft target before anything executes).
export async function getVersionRow(workspaceId, idOrSlug, versionId = null) {
  if (!customToolsEnabled()) return null;
  const row = await toolRow(workspaceId, idOrSlug);
  if (!row) return null;
  const version = versionId != null
    ? await one('SELECT * FROM harness_custom_tool_versions WHERE workspace_id = ? AND tool_id = ? AND id = ?', [row.workspace_id, row.id, Number(versionId)])
    : await one('SELECT * FROM harness_custom_tool_versions WHERE workspace_id = ? AND tool_id = ? ORDER BY version_num DESC LIMIT 1', [row.workspace_id, row.id]);
  if (!version) return null;
  // Shaped like resolveActiveTool's return, so the test-run executor reads
  // the same parsed definition fields (endpoint / code / input_schema).
  return { tool: toolOut(row), version: versionOut(version) };
}

// Phase 6.2: record one draft test-run (migration 928). This table is the
// test-run's ONLY trace: test-runs never write usage, health or spend rows.
export async function recordTestRun(workspaceId, { projectId = null, toolId, versionId, actorUserId = null, actorApiKeyId = null, via = null, sessionLabel = null, input = null, state, code = null, output = null, logs = null, durationMs = null } = {}) {
  const r = await q(`INSERT INTO harness_custom_tool_test_runs (workspace_id, project_id, tool_id, version_id, actor_user_id, actor_api_key_id, via, session_label, input_json, state, code, output_json, logs, duration_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [Number(workspaceId), projectId == null ? null : Number(projectId), Number(toolId), Number(versionId), actorUserId ?? null, actorApiKeyId ?? null,
     via === 'mcp' || via === 'rest' ? via : null, sessionLabel ? String(sessionLabel).slice(0, 120) : null,
     input == null ? null : JSON.stringify(input).slice(0, 16384), state === 'ok' ? 'ok' : 'error', code ? String(code).slice(0, 60) : null,
     output == null ? null : JSON.stringify(output).slice(0, 16384), logs ? String(logs).slice(0, 4000) : null, durationMs == null ? null : Math.max(0, Math.round(Number(durationMs) || 0))]);
  const row = await one('SELECT * FROM harness_custom_tool_test_runs WHERE id = ? AND workspace_id = ?', [Number(r.insertId), Number(workspaceId)]);
  return row ? {
    id: Number(row.id), project_id: row.project_id == null ? null : Number(row.project_id),
    tool_id: Number(row.tool_id), version_id: Number(row.version_id),
    actor_user_id: row.actor_user_id ?? null, actor_api_key_id: row.actor_api_key_id == null ? null : Number(row.actor_api_key_id),
    via: row.via || null, session_label: row.session_label || null,
    state: row.state, code: row.code || null, duration_ms: row.duration_ms == null ? null : Number(row.duration_ms), at: row.created_at,
  } : null;
}

export async function listTools(workspaceId,{verifiedOnly=false}={}) {
  if (!customToolsEnabled()) return [];
  // Discovery is hot. Read the tenant's catalog in a bounded number of
  // queries, including its active versions only, regardless of draft count.
  const ws = Number(workspaceId);
  const rows = await q(`SELECT t.*, u.calls AS month_calls, u.errors AS month_errors
    FROM harness_custom_tools t LEFT JOIN harness_custom_tool_usage u
      ON u.workspace_id = t.workspace_id AND u.tool_id = t.id AND u.month = ?
    WHERE t.workspace_id = ? AND (? = 0 OR t.status = 'active') ORDER BY t.id`,
    [monthOf(),ws,verifiedOnly ? 1 : 0]);
  if (!rows.length) return [];
  const current = await q(`SELECT v.* FROM harness_custom_tool_versions v JOIN harness_custom_tools t
    ON v.workspace_id = t.workspace_id AND v.tool_id = t.id AND v.id = t.active_version_id
    WHERE t.workspace_id = ? AND v.workspace_id = ?`,[ws,ws]);
  const versions = new Map(current.map(v => [String(v.id),versionOut(v)]));
  const out = [];
  for (const row of rows) {
    const active = versions.get(String(row.active_version_id));
    if (verifiedOnly && (active?.status !== 'approved' || !verified(row,active))) continue;
    out.push(toolOut(row,{activeVersion:active,usage:{calls:Number(row.month_calls),errors:Number(row.month_errors)}}));
  }
  return out;
}

// The dispatch seam: the ACTIVE definition for (workspace, slug), or null. Paused
// and retired tools resolve to null — dispatch answers them with the same 404 as
// an unknown tool, effective on the next call, no restart.
export async function resolveActiveTool(workspaceId, slug) {
  if (!customToolsEnabled()) return null;
  const row = await one('SELECT * FROM harness_custom_tools WHERE workspace_id = ? AND slug = ? AND status = ?', [Number(workspaceId), String(slug || '').trim().toLowerCase(), 'active']);
  if (!row || !row.active_version_id) return null;
  const v = await one('SELECT * FROM harness_custom_tool_versions WHERE workspace_id = ? AND id = ? AND tool_id = ?', [workspaceId, row.active_version_id, row.id]);
  if (!v || v.status !== 'approved' || !verified(row,versionOut(v))) return null;
  return { tool: toolOut(row), version: versionOut(v) };
}

// ---------------------------------------------------------------- authoring
// Owner/admin author by right; a member authors only with a per-seat grant
// (Decision 2). API-key callers author as the key (drafts are inert either way;
// activation is the real gate).
export async function canAuthor(workspaceId, { user = null, apiKeyId = null } = {}) {
  if (apiKeyId != null) return true;
  if (!user) return false;
  if (['owner', 'admin'].includes(user.role)) return true;
  const g = await one('SELECT id FROM harness_custom_tool_grants WHERE workspace_id = ? AND user_id = ?', [Number(workspaceId), Number(user.id)]);
  return !!g;
}

export async function grantAuthoring(workspaceId, userId, { grantedBy = null } = {}) {
  assertEnabled();
  if (!await one('SELECT id FROM users WHERE workspace_id = ? AND id = ? AND deactivated_at IS NULL',[workspaceId,userId])) throw fail('not_found','User not found.');
  await q('INSERT INTO harness_custom_tool_grants (workspace_id, user_id, granted_by_user_id) VALUES (?,?,?) ON DUPLICATE KEY UPDATE granted_by_user_id = VALUES(granted_by_user_id)',
    [Number(workspaceId), Number(userId), grantedBy ?? null]);
  return { workspace_id: Number(workspaceId), user_id: Number(userId), granted: true };
}

export async function revokeAuthoring(workspaceId, userId) {
  assertEnabled();
  await q('DELETE FROM harness_custom_tool_grants WHERE workspace_id = ? AND user_id = ?', [Number(workspaceId), Number(userId)]);
  return { workspace_id: Number(workspaceId), user_id: Number(userId), granted: false };
}

export async function listGrants(workspaceId) {
  if (!customToolsEnabled()) return [];
  const rows = await q('SELECT * FROM harness_custom_tool_grants WHERE workspace_id = ? ORDER BY id ASC', [Number(workspaceId)]);
  return rows.map((r) => ({ user_id: Number(r.user_id), granted_by_user_id: r.granted_by_user_id ?? null, created_at: r.created_at }));
}

// ---------------------------------------------------------------- secrets (by reference)
// The value is sealed with the codebase's tenant-bound envelope (brain crypto's
// convention) and exists in plaintext only in memory at call time.
const KID = 'ct1';
const CONNECTOR = 'custom-tools';
function keyBuf() {
  const seed = process.env.VAULT_MASTER_KEY || process.env.FLOWS_VAULT_KEY;
  if (seed) {
    if (Buffer.byteLength(seed) < 32) throw fail('vault_unavailable','A configured vault key is required.');
    return crypto.createHash('sha256').update(String(seed)).digest();
  }
  // No dedicated vault key configured: fall back to the app's own session
  // secret (always set on a real install) — never a published dev seed.
  const ss = process.env.SESSION_SECRET;
  if (!ss) throw fail('vault_unavailable','A configured vault key is required.');
  return crypto.createHash('sha256').update(String(ss)).digest();
}

export async function setSecret(workspaceId, name, value, { byUserId = null, byApiKeyId = null } = {}) {
  assertEnabled();
  const n = String(name || '').trim();
  if (!/^[a-z0-9_.-]{1,80}$/i.test(n) || SECRET_SHAPE_RX.test(n)) throw fail('secret_name_required', 'set-secret needs a name (the reference definitions point at)');
  if (typeof value !== 'string' || !/^[\x20-\x7e]{1,8192}$/.test(value)) throw fail('secret_value_required', 'set-secret needs the value to seal');
  const sealed = encryptTenantSecret({ plaintext: String(value), kid: KID, keyBuf: keyBuf(), workspaceId: Number(workspaceId), connector: CONNECTOR });
  await q(`INSERT INTO harness_custom_tool_secrets (workspace_id, name, sealed_value, created_by_user_id, created_by_api_key_id) VALUES (?,?,?,?,?)
    ON DUPLICATE KEY UPDATE sealed_value = VALUES(sealed_value)`,
    [Number(workspaceId), n, sealed, byUserId ?? null, byApiKeyId ?? null]);
  return { name: n, stored: true };
}

export async function listSecretNames(workspaceId) {
  if (!customToolsEnabled()) return [];
  const rows = await q('SELECT name, created_at, updated_at FROM harness_custom_tool_secrets WHERE workspace_id = ? ORDER BY name ASC', [Number(workspaceId)]);
  return rows.map((r) => ({ name: r.name, created_at: r.created_at, updated_at: r.updated_at }));
}

// Internal only — the executor's call-time resolution. Never routed to a read surface.
export async function resolveSecretValue(workspaceId, name) {
  const row = await one('SELECT sealed_value FROM harness_custom_tool_secrets WHERE workspace_id = ? AND name = ?', [Number(workspaceId), String(name || '')]);
  if (!row) return null;
  try {
    const { plaintext } = decryptTenantSecret({ envelope: String(row.sealed_value), keyring: { [KID]: keyBuf() }, workspaceId: Number(workspaceId), connector: CONNECTOR });
    return plaintext;
  } catch { return null; }
}

// ---------------------------------------------------------------- lifecycle
async function insertVersion(workspaceId, toolId, def, author) {
  const count = await one('SELECT COALESCE(MAX(version_num),0) AS n FROM harness_custom_tool_versions WHERE workspace_id = ? AND tool_id = ?', [workspaceId,Number(toolId)]);
  const versionNum = Number(count?.n || 0) + 1;
  const r = await q(`INSERT INTO harness_custom_tool_versions (tool_id, workspace_id, version_num, kind, endpoint_json, code_json, input_schema_json, flags_json, declared_class, tier, timeout_ms, content_hash, status, created_by_user_id, created_by_api_key_id, created_via)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [Number(toolId), Number(workspaceId), versionNum, def.kind, def.kind === 'endpoint' ? JSON.stringify(def.endpoint) : null, def.kind === 'code' ? JSON.stringify(def.code) : null, JSON.stringify(def.input_schema),
     JSON.stringify({ title:def.title, description:def.description, moves_money: def.flags.moves_money, external_audience: def.flags.external_audience, reversible: def.flags.reversible }),
     def.declared_class, def.tier, def.timeout_ms, def.content_hash, 'draft', author.user_id ?? null, author.api_key_id ?? null,
     // Phase 6.2: the authoring transport, from the caller's server-side auth
     // (author.via is plumbed from req.auth.via by the tool handler — never a
     // body field). Anything else (session authoring, imports) stamps null.
     author.via === 'mcp' || author.via === 'rest' ? author.via : null]);
  return one('SELECT * FROM harness_custom_tool_versions WHERE workspace_id = ? AND id = ?', [workspaceId,Number(r.insertId)]);
}

export async function createTool(workspaceId, input, author = {}) {
  assertEnabled();
  const { errors, def } = validateDefinition(input);
  if (errors.length) throw Object.assign(fail('invalid_definition', `the definition does not validate: ${errors.join('; ')}`), { errors });
  const ws = Number(workspaceId);
  const existing = await toolRow(ws, def.slug);
  if (existing) throw fail('slug_taken', `custom/${def.slug} already exists in this workspace — edit it to draft a new version`);
  const r = await q(`INSERT INTO harness_custom_tools (workspace_id, slug, title, description, status, author_user_id, author_api_key_id, author_workspace_id, source_tool_id, visibility)
    VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [ws, def.slug, def.title, def.description, 'draft', author.user_id ?? null, author.api_key_id ?? null, ws, input.source_tool_id ?? null, 'private']);
  const toolId = Number(r.insertId);
  await insertVersion(ws, toolId, def, author);
  return getTool(ws, toolId);
}

// An edit is a new draft version; the approved version keeps serving.
export async function createVersion(workspaceId, toolId, input, author = {}) {
  assertEnabled();
  const row = await toolRow(workspaceId, toolId);
  if (!row) throw fail('not_found', 'no such custom tool in this workspace');
  const { errors, def } = validateDefinition({ ...input, slug: row.slug });
  if (errors.length) throw Object.assign(fail('invalid_definition', `the definition does not validate: ${errors.join('; ')}`), { errors });
  if (def.content_hash === (await currentHash(row))) {
    // Same bytes as the current draft head: no new version is minted.
    const head = await one('SELECT * FROM harness_custom_tool_versions WHERE workspace_id = ? AND tool_id = ? ORDER BY version_num DESC LIMIT 1', [row.workspace_id,row.id]);
    return { tool: await getTool(workspaceId, row.id), version: versionOut(head), unchanged: true };
  }
  const v = await insertVersion(workspaceId, row.id, def, author);
  return { tool: await getTool(workspaceId, row.id), version: versionOut(v), unchanged: false };
}

async function currentHash(row) {
  const head = await one('SELECT content_hash FROM harness_custom_tool_versions WHERE workspace_id = ? AND tool_id = ? ORDER BY version_num DESC LIMIT 1', [row.workspace_id,row.id]);
  return head?.content_hash || null;
}

function verified(row,v) {
  if (!v || !['endpoint','code'].includes(v.kind)) return false;
  if (v.kind === 'code') return customCodeEnabled();
  if (!v.title || !v.description) return false;
  const {def} = validateDefinition({...v,slug:row.slug});
  if (!def || def.content_hash !== v.content_hash || def.tier !== v.tier) return false;
  if (v.kind === 'code' ? canonical(def.code) !== canonical(v.code) : canonical(def.endpoint) !== canonical(v.endpoint)) return false;
  return (v.status !== 'approved' || (v.title === row.title && v.description === row.description));
}

function activationFields(row,v) {
  return {tool_id:Number(row.id),version_id:v.id,content_hash:v.content_hash,kind:v.kind,
    title:v.title,description:v.description,slug:row.slug,
    endpoint:v.kind === 'endpoint' ? v.endpoint.url : null,method:v.kind === 'endpoint' ? v.endpoint.method : null,
    auth_reference:v.kind === 'endpoint' ? (v.endpoint.auth?.secret_ref || null) : null,auth_header:v.kind === 'endpoint' ? (v.endpoint.auth?.header || v.endpoint.auth?.type || null) : null,
    cost_usd:v.kind === 'endpoint' ? v.endpoint.cost_usd : 0,timeout_ms:v.timeout_ms,declared_class:v.declared_class,tier:v.tier,
    code_hash:v.kind === 'code' ? sha(String(v.code?.source || '')) : null,refs:v.kind === 'code' ? JSON.stringify(v.code?.secret_refs || []) : null,
    flags:JSON.stringify(v.flags),input_schema:JSON.stringify(v.input_schema),
    author:v.created_by_api_key_id ? 'key '+v.created_by_api_key_id : 'user '+v.created_by_user_id};
}

// The Wave 8a/8b queueing entry (kept for store-level callers): build the
// exact activation params and file the Tier 3 approval. Dispatch's own
// activate path computes the same params inline; both produce the identical
// payload, so an approval filed either way executes through the one path.
export async function requestActivation(workspaceId, toolId, versionId, { requester = {}, projectId = null } = {}) {
  assertEnabled();
  const row = await toolRow(workspaceId, toolId);
  if (!row) throw fail('not_found', 'no such custom tool in this workspace');
  const version = await one('SELECT * FROM harness_custom_tool_versions WHERE workspace_id = ? AND tool_id = ? AND id = ?', [row.workspace_id, row.id, Number(versionId)]);
  if (!version) throw fail('not_found', 'no such version of this tool');
  const v = versionOut(version);
  if (v.kind === 'code' && !customCodeEnabled()) {
    throw fail('custom_code_disabled', 'code tools are not enabled in this workspace (HARNESS_CUSTOM_CODE is off) — a code version cannot be activated');
  }
  if (version.status === 'approved' && Number(row.active_version_id) === Number(version.id)) {
    throw fail('already_active', `custom/${row.slug} v${version.version_num} is already the active version`);
  }
  const params = await activationParams(workspaceId, row.id, version.id);
  if (!params) throw fail('approval_changed', 'This version cannot be activated in its current state.');
  const approval = await queueApproval(workspaceId, {
    projectId,
    tool: 'harness/custom-tools',
    action: 'activate',
    entityRef: `custom_tool:${row.id}:v${v.version_num}`,
    payload: { kind: 'tool', toolkit: 'harness', slug: 'custom-tools', args: { project: projectId, run: true, action: 'activate', params } },
    requester,
    tier: 3,
    reason: `custom tool activation: custom/${row.slug} v${v.version_num} installs a new capability`,
    facts: [`Tool: custom/${row.slug} — ${v.title}`, `Kind: ${v.kind} · Tier ${v.tier} · content hash ${String(v.content_hash).slice(0, 16)}…`],
  });
  // Phase 6.3: the gate bundle rides this queueing path too — the newest
  // open bundle for the version attaches to the approval, exactly as on
  // the dispatcher's evaluateCall path. Best-effort (dynamic import +
  // catch): queueing never fails over an evidence table.
  const { attachLatestBundleForApproval } = await import('./gate-bundles.js').catch(() => ({}));
  if (attachLatestBundleForApproval) await attachLatestBundleForApproval(workspaceId, approval).catch(() => null);
  return { approval, version: v };
}

export async function activationParams(workspaceId,toolId,versionId) {
  const row = await toolRow(workspaceId,Number(toolId));
  if (!row || !['draft','active'].includes(row.status)) return null;
  const version = versionId == null
    ? await one('SELECT * FROM harness_custom_tool_versions WHERE workspace_id = ? AND tool_id = ? ORDER BY version_num DESC LIMIT 1',[workspaceId,row.id])
    : await one('SELECT * FROM harness_custom_tool_versions WHERE workspace_id = ? AND tool_id = ? AND id = ?',[workspaceId,row.id,Number(versionId)]);
  const v = versionOut(version);
  return verified(row,v) && v.status !== 'approved' ? activationFields(row,v) : null;
}

// Both paths enter the same dispatch. Only an independently claimed approval
// authorizes this specific draft. An edit cannot move the pending target.
export async function activateVersion(workspaceId, toolId, versionId, { approvalId, decidedBy } = {}) {
  assertEnabled();
  const approval = approvalId ? await getApproval(workspaceId,approvalId) : null;
  const approved = approval?.payload?.args?.params;
  const current = await activationParams(workspaceId,toolId,versionId);
  if (!current || approval?.status !== 'executing' || approval.tool !== 'harness/custom-tools' ||
      approval.action !== 'activate' || approval.decision?.by?.kind !== 'session' ||
      decidedBy?.kind !== 'session' || !decidedBy.user_id || decidedBy.api_key_id ||
      Number(approval.decision.by.user_id) !== Number(decidedBy.user_id) ||
      canonical(approved) !== canonical(current)) {
    throw fail('approval_changed','This version requires a current owner decision.');
  }
  // The requesting key can never approve its own activation, and an
  // authorless draft can never be approved. A session decider here has
  // already been proven a human owner by the approval executor; the
  // stricter endpoint author!=approver rule lives in policy's
  // executionIdentity, which refuses before this point is reached.
  if ((decidedBy.api_key_id != null && current.author === 'key '+decidedBy.api_key_id) || current.author === 'user null') {
    throw fail('self_approval_refused','A different owner must approve this draft.');
  }
  const update = await q(`UPDATE harness_custom_tools t JOIN harness_custom_tool_versions v
    ON v.workspace_id = t.workspace_id AND v.tool_id = t.id
    SET v.status = 'approved', t.status = 'active', t.title = ?, t.description = ?, t.active_version_id = v.id
    WHERE t.workspace_id = ? AND t.id = ? AND t.status IN ('draft','active')
    AND v.id = ? AND v.content_hash = ? AND v.status IN ('draft','pending')`,
    [current.title,current.description,workspaceId,toolId,current.version_id,current.content_hash]);
  if (!update.affectedRows) throw fail('approval_changed','Version or tool state changed.');
  return getTool(workspaceId,toolId);
}

// Rollback: re-activate a previously approved, byte-identical version. Tier 1 —
// nothing new is being trusted (the hash was approved before). A version that
// was never approved refuses here; its path is activation (Tier 3).
export async function rollbackToVersion(workspaceId, toolId, versionId) {
  assertEnabled();
  const row = await toolRow(workspaceId, toolId);
  if (!row) throw fail('not_found', 'no such custom tool in this workspace');
  const version = await one('SELECT * FROM harness_custom_tool_versions WHERE workspace_id = ? AND id = ? AND tool_id = ?', [row.workspace_id,Number(versionId), row.id]);
  if (!version) throw fail('not_found', 'no such version of this tool');
  if (version.status !== 'approved') {
    throw fail('version_not_approved', `v${version.version_num} was never approved — rollback only re-activates a previously approved version; use activation (Tier 3) for this one`);
  }
  const v = versionOut(version);
  if (!verified({...row,title:v.title,description:v.description},v)) throw fail('version_changed','Approved bytes changed.');
  const result = await q("UPDATE harness_custom_tools SET title = ?, description = ?, active_version_id = ? WHERE workspace_id = ? AND id = ? AND status = 'active'", [v.title,v.description,v.id,workspaceId,row.id]);
  if (!result.affectedRows) throw fail('not_active','Resume this tool before rolling back.');
  return getTool(workspaceId, row.id);
}

export async function pauseTool(workspaceId, toolId) {
  assertEnabled();
  const row = await toolRow(workspaceId, toolId);
  if (!row) throw fail('not_found', 'no such custom tool in this workspace');
  if (row.status !== 'active') throw fail('not_active', `custom/${row.slug} is ${row.status}, not active`);
  await q("UPDATE harness_custom_tools SET status = 'paused' WHERE workspace_id = ? AND id = ? AND status = 'active'", [workspaceId,row.id]);
  return getTool(workspaceId, row.id);
}

export async function resumeTool(workspaceId, toolId) {
  assertEnabled();
  const row = await toolRow(workspaceId, toolId);
  if (!row) throw fail('not_found', 'no such custom tool in this workspace');
  if (row.status !== 'paused') throw fail('not_paused', `custom/${row.slug} is ${row.status}, not paused`);
  if (!row.active_version_id) throw fail('no_active_version', 'this tool has no approved version to resume');
  await q("UPDATE harness_custom_tools SET status = 'active' WHERE workspace_id = ? AND id = ? AND status = 'paused'", [workspaceId,row.id]);
  return getTool(workspaceId, row.id);
}

export async function killTool(workspaceId, toolId) {
  assertEnabled();
  const row = await toolRow(workspaceId, toolId);
  if (!row) throw fail('not_found', 'no such custom tool in this workspace');
  await q("UPDATE harness_custom_tools SET status = 'retired' WHERE workspace_id = ? AND id = ?", [workspaceId,row.id]);
  return getTool(workspaceId, row.id);
}

// The incident brake: pause every active custom tool in the workspace.
export async function killAllTools(workspaceId) {
  assertEnabled();
  const r = await q("UPDATE harness_custom_tools SET status = 'paused' WHERE workspace_id = ? AND status = 'active'", [Number(workspaceId)]);
  return { paused: Number(r.affectedRows || 0) };
}

export async function autoPauseIfFailing(workspaceId, toolId) {
  const t = await getTool(workspaceId, toolId).catch(() => null);
  if (t && t.status === 'active' && Number(t.health_failures) >= 5) {
    await pauseTool(workspaceId, toolId).catch(() => {});
    return true;
  }
  return false;
}

// ---------------------------------------------------------------- outcome recording (executor)
// Usage is plan-readable from day one; health is the tab's per-tool state.
export async function recordOutcome(workspaceId, toolId, { ok: callOk, error = '' } = {}) {
  const ws = Number(workspaceId);
  await q(`INSERT INTO harness_custom_tool_usage (tool_id, workspace_id, month, calls, errors) VALUES (?,?,?,?,?)
    ON DUPLICATE KEY UPDATE calls = calls + 1, errors = errors + VALUES(errors)`,
    [Number(toolId), ws, monthOf(), 1, callOk ? 0 : 1]);
  if (callOk) {
    await q("UPDATE harness_custom_tools SET health_status = 'ok', health_failures = 0, last_error = '', last_called_at = CURRENT_TIMESTAMP(3) WHERE workspace_id = ? AND id = ?", [workspaceId,Number(toolId)]);
  } else {
    await q("UPDATE harness_custom_tools SET health_status = 'degraded', health_failures = health_failures + 1, last_error = ?, last_called_at = CURRENT_TIMESTAMP(3) WHERE workspace_id = ? AND id = ?",
      [String(error || '').slice(0, 300),workspaceId,Number(toolId)]);
  }
}
