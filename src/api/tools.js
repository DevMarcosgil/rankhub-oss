// Tool runner shared by REST (/api/v1/tools/...) and MCP (/mcp). Every ia.js tool is reachable; the
// handler is the same one the HTML page calls, with the same ctx, so the JSON is the view model the page
// renders. Gates, stricter than a page view on purpose because the caller is a script:
//   - without "run": true the handler sees a read-only GET: no run/action/confirm fields reach it and the
//     DataForSEO client answers from cache only (an un-cached call is refused, listed in spend.blocked);
//   - with "run": true it is the Run button: POST, run=1, action passed through; plan caps still apply
//     inside the DataForSEO client (plans.canSpend), exactly as in the app;
//   - "confirm": true is the price/consent tick box (confirm=1). It is never implied.
import { randomUUID } from 'node:crypto';
import { getConstitution } from '../harness/constitution.js';
import { getPolicy, getEnvelope, reserveEnvelopeCall } from '../harness/policy.js';
import { guardCall, issueBrief, validBrief, structuredArgs, invalidScope } from '../harness/runtime-gate.js';
import { assertHarnessActive } from '../harness/controls.js';
import { canonicalKey, allTools, findTool, findToolkit, JOB_ENGINE_TOOLKITS } from '../ia.js';
import { appsFor, APP_LABELS } from '../entitlements.js';
import { getTool, placeholder, registeredKeys } from '../tools/registry.js';
import { catalog } from '../tools/playbook.js';
import { planFor, monthStartUtc, monthSpend } from '../plans.js';
import { worklogEnabled, writeEntry as writeWorkLogEntry } from '../harness/worklog.js'; // Harness Wave 2 (HARNESS_WORKLOG)
import { policyEnabled, evaluateCall as evaluatePolicyCall, chargeEnvelope, setToolExecutor, classifyCall, roleOf } from '../harness/policy.js'; // Harness Wave 3 (HARNESS_POLICY)
import * as CT8 from '../harness/custom-tools.js';
import { customToolsEnabled, resolveActiveTool } from '../harness/custom-tools.js'; // Harness Wave 8a (HARNESS_CUSTOM_TOOLS)
import { seatsEnabled, seatForAuth, postureAllowsTool } from '../harness/seats.js'; // Harness Wave 8c (HARNESS_SEATS)
import { executeCustomTool, validateArgs as validateCustomArgs } from '../harness/custom-tools-run.js';
import { keysEnabled, parseKeyScopes, keyAllowsTool, keyLabel, keyProfileName, runtimeKeyReady, confinedProjects } from './keys.js'; // Harness Wave 4 (HARNESS_KEYS)
import { config } from '../config.js';
import { makeClient } from '../data/dataforseo.js';
import { buildInput } from '../tools/input.js';
import { toCsv } from '../util/csv.js';
import { q, withAdvisoryLock } from '../db.js';
import { humanOwner } from '../harness/approval-identity.js';
import { claimIdempotency, completeIdempotency, abandonIdempotency } from '../harness/idempotency.js'; // B4 (CEO audit F10)
import { inspectBulkIds } from '../crm/bulk-ids.js';
import { withFlags } from '../context.js';
import { fieldMoneyNet } from '../field/money-scrub.js';
import { jobParamGate } from '../field/job-access.js'; // BUG-002: assigned-only roles

// JSON-schema fragment for each ia.js header input.
const INPUT_SCHEMA = {
  domain: { type: 'string', description: 'Target domain, e.g. acmeroofing.example. Default: the project domain.' },
  keyword: { type: 'string', description: 'Seed or target keyword.' },
  url: { type: 'string', description: 'Page URL.' },
  competitors: { type: 'array', items: { type: 'string' }, maxItems: 4, description: 'Up to 4 competitor domains.' },
  location: { type: 'integer', description: 'DataForSEO location code (US 2840, KY 21150, Lexington 1017818, Richmond 1017874). Default: the project location.' },
  device: { type: 'string', enum: ['desktop', 'mobile'] },
  date: { type: 'string', description: 'Period, e.g. 30d.' },
  range: { type: 'string', enum: ['1m', '6m', '1y', '2y', 'all'] },
  prompt: { type: 'string', description: 'Prompt text (AI toolkit).' },
};
const COMMON_SCHEMA = {
  ...(config.harness.runtime ? { brief_receipt: { type: 'string', description: 'For writes, pass the receipt from harness/brief for this key, project and session (15 minutes).' },
    session: { type:'string', description:'Use the same session on the Brief and on subsequent writes.' } } : {}),
  project: { type: 'integer', description: 'Project id (GET /api/v1/projects). Business tools (crm, field, books, concierge, pm, harness) REQUIRE it: an unscoped call is refused project_required, never silently served from another project. Other reads default to the first project of the workspace. When run is true, the JSON body must name either project or project_domain.' },
  project_domain: { type: 'string', description: 'Pick the project by its domain instead of id.' },
  tab: { type: 'string', description: 'Sub-tab key (the response lists tabs[].key).' },
  run: { type: 'boolean', description: 'Press Run: allows paid calls (DataForSEO, Claude) and writes for this request. Plan caps still apply. Default false = cached/read-only.' },
  action: { type: 'string', description: 'The page button to press with run=true (e.g. start, check, fetch, post). See the tool page or playbook.' },
  confirm: { type: 'boolean', description: 'The price/consent tick box some runs require. Never implied.' },
  request_id: { type: 'string', description: 'Idempotency key for a write (B4): generate one per intended write and reuse it on retries. A repeat call with the same request_id returns the original result with idempotent_replay=true and writes nothing; the same request_id with different arguments is refused 409 request_id_conflict. Stored 24h. Without it, a retry duplicates the write.' },
  params: { type: 'object', additionalProperties: true, description: 'Any other page field the tool reads (draft, list, preset, ...), passed through as is.' },
  skip_automations: { type: 'boolean', description: 'CRM/field writes in this request raise no workflow events, so no workflow starts from them. Default false.' },
};

const COST = Object.fromEntries(catalog().map((c) => [c.key, c.playbook?.cost_class || 'unknown']));

// B5 (CEO audit F13/N1): the business toolkits. A call into one of these with no
// project and no project_domain is refused project_required in EVERY mode —
// never silently served from the workspace's first project (an unscoped
// field_jobs call answered for Project 1, a different business, in the audit).
// Tools that are genuinely workspace-scoped declare so by living outside this
// set; the MCP schema sweep (test/harness.ceo-project-scope.test.js) holds the
// named-tool side of the same rule.
export const BUSINESS_TOOLKITS = new Set(['crm', 'field', 'books', 'concierge', 'pm', 'harness']);

export function toolKey(t) {
  return `${t.toolkit}/${t.slug}`;
}

export function inputSchemaFor(tool) {
  const props = {};
  for (const i of tool.inputs || []) if (INPUT_SCHEMA[i]) props[i] = INPUT_SCHEMA[i];
  return {
    type: 'object',
    properties: { ...props, ...COMMON_SCHEMA },
    additionalProperties: false,
    // B5: project-scoped (business) tools name project as required in the schema
    // itself, not only in prose — the schema is what an agent plans against.
    ...(BUSINESS_TOOLKITS.has(tool.toolkit) ? { required: ['project'] } : {}),
    if: { required: ['run'], properties: { run: { const: true } } },
    then: { anyOf: [{ required: ['project'] }, { required: ['project_domain'] }] },
  };
}

function describeTool(t) {
  return {
    key: toolKey(t),
    toolkit: t.toolkit,
    slug: t.slug,
    title: t.title,
    description: t.blurb,
    source: t.source || 'own data',
    cost_class: COST[toolKey(t)] || 'unknown',
    // Harness Wave 3: every catalog entry carries its policy classification (assigned by
    // src/harness/policy.js, never by the caller). Per-action tiers resolve at call time in
    // the gateway; these are the tool's read tier and its no-named-action write tier.
    ...(policyEnabled() ? { classification: { read: classifyCall({ tool: toolKey(t), run: false }), write_default: classifyCall({ tool: toolKey(t), run: true }) } } : {}),
    page: `/${t.toolkit}/${t.slug}`,
    endpoint: `/api/v1/tools/${t.toolkit}/${t.slug}`,
    handler: !!getTool(toolKey(t)),
    inputs: t.inputs,
    input_schema: inputSchemaFor(t),
  };
}

/** Every ia.js tool with its API shape. */
export function toolList() {
  return allTools().map(describeTool);
}

// B2 canonical tool counts (CEO audit F11): healthz once said 403, the REST
// catalog 400 and the MCP server 412, with no stated relationship. There is
// ONE counting source now — this function — and healthz, list_tools and the
// MCP instructions all derive from it. `catalog` is the canonical headline
// count (the tools an agent can discover and call). The other two numbers are
// different surfaces over the same registry, and the delta is data, not drift:
// handler_only names every registered handler key with no catalog entry
// (page-only endpoints and internal tools, each with a disposition in
// src/ui/app-registry.js), and mcp_named counts the named MCP wrapper tools
// (wrappers + meta tools over the catalog), filled in by the MCP layer.
export function toolCounts() {
  const catalogKeys = new Set(allTools().map((t) => `${t.toolkit}/${t.slug}`));
  const handlers = registeredKeys();
  const handlerSet = new Set(handlers);
  return {
    catalog: catalogKeys.size,
    handlers: handlers.length,
    handler_only: handlers.filter((k) => !catalogKeys.has(k)).sort(),
    catalog_only: [...catalogKeys].filter((k) => !handlerSet.has(k)).sort(),
    delta_rule: 'tools = the IA catalog count (what list_tools and the REST catalog describe). handlers counts every registered handler key. handler_only names registered handlers with no catalog entry (page-only endpoints and internal tools; dispositions in src/ui/app-registry.js); catalog_only names catalog entries with no registered handler. mcp_named counts the named MCP tools an external Bearer api-key client actually receives from tools/list under the current flags — under HARNESS_RUNTIME that is exactly list_tools, run_tool and (when the key allows it) harness_brief, with the full catalog reachable through run_tool; mcp_named_session counts the named tools a session caller receives. The numbers differ by these named deltas only; any unexplained difference is a bug.',
  };
}

// Harness Wave 8a: the workspace's ACTIVE custom tools in the same catalog shape
// (the registrar half of the wave — a custom tool hangs on the same wall as the
// bought ones). Workspace-scoped, so only workspace-aware listings call this;
// the static toolList() above stays byte-identical. Only verified definitions
// list (the Codex runtime's integrity rule): an active version whose stored
// bytes no longer hash to its approved content is invisible here.
export async function customToolList(workspaceId) {
  if (!customToolsEnabled()) return [];
  const tools = await CT8.listTools(workspaceId, { verifiedOnly: true }).catch(() => []);
  return tools.filter((t) => t.status === 'active' && t.active_version).map((t) => ({
    key: t.key, toolkit: 'custom', slug: t.slug, title: t.title,
    ...(t.active_version.kind === 'endpoint' ? { fixed_cost_usd: t.active_version.endpoint?.cost_usd ?? 0 } : {}),
    description: t.description, source: t.active_version.kind === 'code' ? 'custom code tool' : 'custom endpoint tool', cost_class: 'unknown',
    ...(policyEnabled() ? { classification: { read: classifyCall({ tool: t.key, run: false }), write_default: { tier: t.active_version.tier, reason: 'resolved at activation from the definition\u2019s declared flags', classified_by: 'custom-tools' } } } : {}),
    page: `/harness/custom-tools`, endpoint: `/api/v1/tools/custom/${t.slug}`,
    handler: true, inputs: [], input_schema: { type: 'object', properties: { ...COMMON_SCHEMA, params: t.active_version.input_schema }, additionalProperties: true },
    custom_tool_id: t.id, version: t.active_version.version_num, author_user_id: t.author_user_id ?? null,
  }));
}

/** The canonical schema for a registry tool, including legacy names. */
export function toolDefinition(toolkit, slug) {
  const found = findTool(toolkit, slug);
  return found ? describeTool({ ...found.tool, toolkit: found.toolkit.key }) : null;
}

// JSON/MCP arguments -> the query object a page handler reads. A list of objects (measure facets, edges) travels as one JSON
// string, which the page parses like a posted form field; a list of scalars stays a list of strings.
export function toQuery(args = {}, run) {
  const out = {};
  const put = (k, v) => {
    if (v === undefined || v === null || v === '') return;
    if (Array.isArray(v)) out[k] = k === 'competitors' ? v.join(',') : v.some((x) => x && typeof x === 'object') ? JSON.stringify(v) : v.map(String);
    else if (typeof v === 'boolean') { if (v) out[k] = '1'; }
    else if (typeof v === 'object') return;
    else out[k] = String(v);
  };
  for (const [k, v] of Object.entries(args.params || {})) put(k, v);
  for (const [k, v] of Object.entries(args)) if (!['params', 'run', 'confirm', 'action', 'project_domain', 'skip_automations'].includes(k)) put(k, v);
  if (run) {
    out.run = '1';
    if (args.action) out.action = String(args.action);
    if (args.confirm === true) out.confirm = '1';
  } else {
    for (const k of ['run', 'action', 'wa_action', 'confirm', 'save']) delete out[k];
  }
  return out;
}

function normDomain(v) {
  return String(v || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0];
}

export async function projectsOf(workspaceId) {
  return q('SELECT id, name, domain, location_code, location_name FROM projects WHERE workspace_id = ? ORDER BY id', [workspaceId]);
}

/**
 * Runs one tool for an authenticated caller. Returns { status, body }.
 * auth = req.auth ({ user, workspace }); args = JSON body or MCP arguments.
 */

// Harness Wave 2 (HARNESS_WORKLOG, default off): the per-call meter + the append-only work-log
// write. With the flag off this returns null and writes nothing. A logging failure never breaks
// the caller's call — the log is evidence about the call, not a gate on it.
async function harnessMeterAndLog({ auth, workspace, plan, key, args, project, status, body, elapsedMs, logState = null, approverOverride = null, policyLog = null, workItem = null }) {
  if (!worklogEnabled()) return null;
  try {
    const month = monthStartUtc();
    const keyId = auth.apiKeyId || auth.apiKey?.id || null;
    let keyMonth = null, keyCap = null;
    if (keyId) {
      const { one } = await import('../db.js');
      const row = await one(`SELECT COALESCE(SUM(CASE WHEN state = 'settled' THEN COALESCE(actual_usd, estimated_usd, 0)
        WHEN state IN ('reserved','uncertain') THEN COALESCE(estimated_usd, 0) ELSE 0 END), 0) AS s
        FROM spend_reservations WHERE workspace_id = ? AND api_key_id = ? AND created_at >= ?`, [workspace.id, keyId, month]).catch(() => null);
      keyMonth = row ? Math.round(Number(row.s) * 100) / 100 : null;
      keyCap = auth.apiKey?.max_spend_usd_month == null ? null : Number(auth.apiKey.max_spend_usd_month);
    }
    const wsMonth = await monthSpend(workspace.id).then(v => Math.round(Number(v)*100)/100).catch(() => null);
    const wsCap = plan?.dataUsdPerMonth ?? null;
    const run = args.run === true;
    // Tools whose call IS a write by construction (no read mode): a memory update/restore or a
    // chain anchor mutates whenever it succeeds, with or without an `action` argument — logging
    // it as 'read' misstates the record (found live 2026-12-15: memory-update logged 'read').
    const WRITE_STATE_TOOLS = new Set(['harness/memory-update', 'harness/memory-restore', 'harness/chain-anchor', 'harness/verify-outcomes', 'harness/payouts', 'harness/detectors']);
    const state = logState || (status >= 400 ? 'refused' : (Number(body?.source?.cost_usd || 0) > 0 ? 'spent' : ((run && (args.action || key.startsWith('custom/'))) || WRITE_STATE_TOOLS.has(key) ? 'written' : 'read')));
    const meter = {
      state, cost_usd: Number(body?.source?.cost_usd || 0), elapsed_ms: elapsedMs,
      key: { month_spend_usd: keyMonth, cap_usd_month: keyCap, remaining_usd: keyCap == null || keyMonth == null ? null : Math.round((keyCap - keyMonth) * 100) / 100 },
      workspace: { month_spend_usd: wsMonth, cap_usd_month: wsCap, remaining_usd: wsCap == null || wsMonth == null ? null : Math.round((wsCap - wsMonth) * 100) / 100 },
    };
    const keyScopes = (() => { try { return typeof auth.apiKey?.scopes === 'string' ? JSON.parse(auth.apiKey.scopes) : (auth.apiKey?.scopes || {}); } catch { return {}; } })();
    // Harness Wave 4 (flag on only): the actor identity carries the owner-set agent label
    // and the key's scaffolding-profile override, so the log reads "External User's Claude —
    // read-only" instead of a bare key id. Identity still comes only from the credential.
    // It also carries `key_id`: the Wave 2 redactor blanks any field named like a credential
    // (api_key_id included — the id is not the secret, but the redactor is deliberately
    // blunt), so the key list's per-key activity read needs this unredacted twin to group by.
    const agentLabel = keysEnabled() && auth.apiKey ? keyLabel(auth.apiKey.scopes) : null;
    const agentProfile = keysEnabled() && auth.apiKey ? keyProfileName(auth.apiKey.scopes) : null;
    // Harness Wave 7 (HARNESS_ORG, default off): role stamping resolves the
    // role the way the Wave 3 gateway does (roleOf — credential first, the
    // key's `role:<slug>` scope in array OR object form), so a hired package's
    // calls land on its role instead of "no role", and the actor identity
    // carries the role too. With the flag off the stamp below is byte-identical
    // to the Wave 4 state.
    // Harness Stage 4 (V110/V124): the seat default role is the fallback stamp.
    // A seat-bound key whose seat profile names a default_role_id gets that
    // role on its work-log entries even with HARNESS_ORG off — the credential's
    // own role:<slug> scope still wins (roleOf runs first), and when neither
    // names a role the stamp stays null ("no role" remains honest). The seat
    // role rides auth from the seat resolution in runTool (seats flag only),
    // so with HARNESS_SEATS off this is byte-identical to the Wave 7 state.
    const stampedRole = config.harness?.org || key.startsWith('custom/') || auth.seatRoleId
      ? (roleOf(auth, args) || auth.seatRoleId || null) : null;
    // Harness Wave 8a: a set-secret call's VALUE is a credential in transit — the
    // generic key-name redactor cannot see it (the field is named `value`), so the
    // logged request for that one action carries the reference name only. The
    // value itself goes to the vault envelope and nowhere else, the log included.
    let logArgs = args;
    if (key === 'harness/custom-tools' && args?.action === 'set-secret') {
      logArgs = { ...args };
      if (logArgs.params && typeof logArgs.params === 'object' && logArgs.params.value != null) logArgs.params = { ...logArgs.params, value: '[redacted]' };
      if (logArgs.value != null) logArgs.value = '[redacted]';
    }
    // Phase 6.2: the automatic attribution stamps. `via` is the transport the
    // credential arrived on (auth.via — derived server-side in src/auth.js
    // from the request URL, 'mcp' | 'rest', and carried through internal
    // re-entry by the signed token, so an MCP call that re-enters via REST
    // still stamps 'mcp'); `session_label` mirrors the entry's session_label
    // column into the actor, so one read of the actor says who acted, through
    // which door, in which session. Both ride the same HARNESS_KEYS gate as
    // the key_id stamp: with the flag off the actor is byte-identical to the
    // Wave 2 state.
    const sessionLabel = args.session || args.session_label || null;
    await writeWorkLogEntry({
      workspaceId: workspace.id, projectId: project?.id ?? null, tool: key,
      actor: { workspace_id: workspace.id, user_id: auth.user?.id ?? null, api_key_id: keyId, kind: auth.kind || null, ...(keysEnabled() && keyId ? { key_id: keyId } : {}), ...(keysEnabled() && auth.via ? { via: auth.via } : {}), ...(keysEnabled() && sessionLabel ? { session_label: sessionLabel } : {}), ...(agentLabel ? { agent_label: agentLabel } : {}), ...(agentProfile ? { profile: agentProfile } : {}), ...(stampedRole ? { role_id: stampedRole } : {}), ...(auth.seatUserId ? { seat_user_id: auth.seatUserId } : {}) },
      request: config.harness.runtime || key === 'harness/custom-tools' || key.startsWith('custom/') ? { tool: key, write: run } : { tool: key, args: logArgs }, response: { state: body?.state || null, status, ...(body?.code ? { code: body.code } : {}) },
      approver: approverOverride || { kind: 'auto', note: 'Wave 3 policy gateway not live; per-call gates applied by dispatch' },
      resultState: { state, status, tool: key, ...(policyLog ? { policy: policyLog } : {}), ...(body?.custom_tool ? { custom_tool: body.custom_tool } : {}), ...(workItem ? { work_item: workItem } : {}) }, state,
      summary: `${key} — ${state}${project ? ` (project ${project.id})` : ''}`,
      roleId: stampedRole || (keyScopes && !Array.isArray(keyScopes) ? keyScopes.role : null) || null,
      costUsd: meter.cost_usd,
      verified: { verified: [], not_checked: ['outcome not independently verified by the harness (Wave 2 dispatch record)'] },
      sessionLabel,
      constitutionVersion: key === 'harness/brief' ? (body?.brief?.snapshot?.constitution_version ?? null) : null,
      profileName: key === 'harness/brief' ? (body?.brief?.snapshot?.profile ?? null) : null,
    });
    return meter;
  } catch { return null; }
}

export async function runTool({ auth, toolkit, slug, args = {}, log = console, format = 'json', table = 0 }) {
  let found = findTool(toolkit, slug);
  if (!found && toolkit === 'custom' && CT8.customToolsEnabled() && /^[a-z0-9][a-z0-9-]{0,79}$/.test(slug)) {
    const customDef = await CT8.resolveActiveTool(auth.workspace.id, slug);
    if (customDef) found = {customDef,toolkit:{key:'custom'},tool:{slug,title:customDef.tool.title}};
  }
  if (!found) return { status: 404, body: { error: 'unknown_tool', message: `No tool ${toolkit}/${slug}. GET /api/v1/tools lists them.` } };
  const { tool } = found;
  const workspace = auth.workspace;
  const key = canonicalKey(`${toolkit}/${slug}`);
  // B4 (CEO audit F10/N7): a caller-generated request_id makes a write retry-safe.
  // Claimed after project resolution below (a scoping refusal must not burn the
  // key), completed with the stored result after dispatch. Exempt: approval
  // executions (server-built replays of an already-decided call), custom tools
  // (their own runtime), and harness/delegate — delegation create has carried
  // its own request_id since Wave 5 and keeps that exact contract.
  const requestId = typeof args.request_id === 'string' && args.request_id.trim() ? args.request_id.trim().slice(0, 128) : null;
  const idemEligible = !!requestId && args.run === true && !auth.harnessApproval && !found.customDef && key !== 'harness/delegate';
  if (idemEligible) delete args.request_id; // dispatch-level field; handlers never see it
  let idemClaimed = false;
  const idemFinish = async (r) => {
    if (!idemClaimed) return r;
    try {
      if (r && r.status < 300 && r.body && !['error', 'refused'].includes(r.body.state)) {
        await completeIdempotency({ workspaceId: workspace.id, toolKey: key, requestId, status: r.status, body: r.body });
      } else {
        await abandonIdempotency({ workspaceId: workspace.id, toolKey: key, requestId });
      }
    } catch { /* the write already happened; a lost claim record must not fail it */ }
    return r;
  };
  if(config.harness.runtime && auth.kind==='api-key' && !runtimeKeyReady(auth.apiKey)) {
    return {status:403,body:{error:'runtime_key_required'}};
  }
  if (config.harness.runtime && (found.customDef || key === 'harness/custom-tools') && (!policyEnabled() || !keysEnabled() || !worklogEnabled())) {
    return {status:503,body:{error:'harness_dependencies_missing'}};
  }
  if (found.customDef && auth.kind !== 'api-key' && !auth.harnessApproval && !humanOwner(auth,auth.workspace.id)) {
    return {status:403,body:{error:'owner_only'}};
  }
  const strict = config.harness.runtime && (!!found.customDef || auth.kind === 'api-key' || auth.harnessApproval || auth.delegatedRunId);
  const startedAt = new Date(Math.min(Date.now(), ...[auth.harnessApproval?.createdAt, auth.delegatedStartedAt].filter(Boolean).map(v => new Date(v).getTime())));
  if (strict && (!policyEnabled() || !worklogEnabled() || !keysEnabled() || !config.harness.brief ||
      !process.env.HARNESS_SIGNING_KEY || (auth.kind === 'api-key' && (!auth.apiKey || !auth.apiKeyId)))) {
    return {status:503,body:{error:'harness_dependencies_missing'}};
  }
  if (strict && args.run !== true && ['harness/chain-anchor','harness/memory-update','harness/memory-restore',
    'harness/sop-propose','harness/delegate-evaluate','harness/brain-ingest','harness/brain-connect',
    'harness/brain-learn','harness/brain-constitution','harness/verify-outcomes'].includes(key)) {
    return {status:400,body:{error:'run_required'}};
  }
  if (strict && invalidScope(args)) return {status:400,body:{error:'invalid_project_parameter'}};
  if (strict && args.project == null && !args.project_domain) return {status:400,body:{error:'project_required'}};
  // Reconciled scoping semantics (Dec 19): a wrong param NAME (project_id,
  // projectId, project-* keys) or conflicting scope keys refuse 400 above via
  // invalidScope; a MALFORMED project value (non-numeric, decimal, signed,
  // unsafe integer) refuses 400 here. A value that is all digits is a
  // well-formed id reference — leading zeros are just a spelling of the
  // number ("01" names project 1) — and flows to the workspace resolution
  // below, which answers 404 unknown_project when the id is not in this
  // workspace (the same answer project=999 gets in every mode).
  if (strict && args.project != null && (!['number','string'].includes(typeof args.project) ||
      !/^\d+$/.test(String(args.project)) || !Number.isSafeInteger(Number(args.project)))) {
    return {status:400,body:{error:'invalid_project_parameter'}};
  }
  if (strict && args.project_domain != null && (typeof args.project_domain!=='string' || !args.project_domain.trim())) {
    return {status:400,body:{error:'invalid_project_parameter'}};
  }
  if (key.startsWith('harness/delegate')) args = structuredArgs(args);
  const plan = planFor(workspace);
  // Harness Wave 8c (HARNESS_SEATS, default off): the caller's seat, resolved
  // from the credential (a seat-bound key's `seat:` entry, or the session
  // user's own profile). Resolved once, here, so every work-log entry this
  // call writes — refusals included — stamps seat_user_id, and the posture
  // intersection below has the profile at hand. With the flag off this block
  // does not exist and dispatch is byte-identical to the Wave 8a state.
  let seatCtx = null;
  if (seatsEnabled()) {
    seatCtx = await seatForAuth(workspace.id, auth).catch(() => null);
    if (seatCtx?.user_id) auth.seatUserId = seatCtx.user_id;
    // Stage 4: the seat profile's default role becomes the fallback stamp for
    // this call's work-log entries (consumed in harnessMeterAndLog).
    if (seatCtx?.profile?.default_role_id) auth.seatRoleId = String(seatCtx.profile.default_role_id).slice(0, 80);
  }
  // program P1: a locked app is refused before the project lookup, the plan check and any handler (REST and MCP both
  // come through here: src/api/mcp.js re-enters /api/v1 with app.inject).
  const tkApp = findToolkit(found.toolkit.key)?.app;
  if (tkApp && !(await appsFor(workspace.id, { plan: workspace.plan })).has(tkApp)) return { status: 403, body: { error: 'app_not_enabled', app: tkApp, message: `${APP_LABELS[tkApp]} is not enabled for this workspace. Settings › Apps lists what is on.` } };
  const allProjects = await projectsOf(workspace.id);
  // Phase 6.2 (G2): a key carrying project: entries in its scopes JSON is
  // confined to those projects (confinedProjects — HARNESS_KEYS-gated, API
  // keys only). The filter sits at the ONE place every project resolution
  // below reads from, so a confined key's world simply does not contain the
  // other projects: a named confined-out project resolves exactly like a
  // foreign one (the 404 unknown_project refusal below, work-logged like
  // every dispatch refusal), a named domain likewise, and an unnamed call
  // defaults to the first ALLOWLISTED project — never a project the key may
  // not touch. A key with no project entries keeps allProjects untouched.
  const confinedTo = confinedProjects(auth);
  const projects = confinedTo ? allProjects.filter((p) => confinedTo.includes(p.id)) : allProjects;
  // Battery Fail 2 (type 201): an unknown scoping param (project_id & friends)
  // used to be silently ignored outside the strict runtime, and the call was
  // served from the workspace's first project. The invalidScope rule now holds
  // in every mode: refuse loudly, write the refusal to the work log like every
  // other dispatch refusal, and never serve a project the caller did not name
  // through the contract parameters (project / project_domain).
  if (!strict && invalidScope(args)) {
    const m = await harnessMeterAndLog({ auth, workspace, plan, key, args, project: null, status: 400, body: { state: 'refused' }, elapsedMs: 0, logState: 'refused' });
    return { status: 400, body: { error: 'invalid_project_parameter', message: 'Scope a call with "project" (id) or "project_domain" only. project_id and other project-* parameters are not supported and are never silently ignored — nothing was served.', ...(m ? { harness_meter: m } : {}) } };
  }
  // Stress #22 (owner decision, Dec 8): a WRITE that names no project in the body is a
  // hard 400 — never a silent fallback to the workspace's first project. A `project`
  // sent only in the URL query string does not count: the POST route builds args from
  // the JSON body, so a query-only project used to create rows in Project 1.
  const projectGiven = (args.project != null && args.project !== '') || !!args.project_domain;
  // B5 (CEO audit F13/N1): the no-silent-default rule now covers READS of business
  // tools too. An unscoped field_jobs read answered for Project 1 (Workspace Owner
  // Realty) in the audit — a silently-wrong-business answer is worse than any
  // error. Non-business reads keep the first-project default, as documented.
  if (!projectGiven && BUSINESS_TOOLKITS.has(found.toolkit.key)) {
    const m = await harnessMeterAndLog({ auth, workspace, plan, key, args, project: null, status: 400, body: { state: 'refused' }, elapsedMs: 0, logState: 'refused' });
    return { status: 400, body: { error: 'project_required', message: `${key} is a business tool: name the project with "project": <id> (or "project_domain"). Nothing was served — an unscoped business call is never answered from another project.`, ...(m ? { harness_meter: m } : {}) } };
  }
  if (args.run === true && !projectGiven) {
    return { status: 400, body: { error: 'project_required', message: 'A write must name its project: send "project": <id> (or "project_domain") in the JSON body. Nothing was written.' } };
  }
  let project = projects[0] || null;
  if (args.project != null && args.project !== '') {
    project = projects.find((p) => p.id === Number(args.project)) || null;
    if (!project) { const m = await harnessMeterAndLog({ auth, workspace, plan, key, args, project: null, status: 404, body: { state: 'refused' }, elapsedMs: 0 }); return { status: 404, body: { error: 'unknown_project', message: `Project ${args.project} is not in this workspace.`, ...(m ? { harness_meter: m } : {}) } }; }
  } else if (args.project_domain) {
    project = projects.find((p) => p.domain === normDomain(args.project_domain)) || null;
    if (!project) return { status: 404, body: { error: 'unknown_project', message: `No project for ${normDomain(args.project_domain)} in this workspace.` } };
  }
  if (auth.approvedProjectId != null && Number(project?.id) !== Number(auth.approvedProjectId)) {
    return {status:404,body:{error:'unknown_project'}};
  }
  // B4: claim the request_id now that scoping has resolved. A replay answers
  // from the stored result — the handler, the policy gateway and any spend all
  // stay untouched, so a retried Tier-3 create returns its original approval
  // instead of queueing a second one.
  if (idemEligible) {
    const verdict = await claimIdempotency({ workspaceId: workspace.id, toolKey: key, requestId, args });
    if (verdict.state === 'replay') return { status: verdict.status, body: { ...verdict.body, idempotent_replay: true } };
    if (verdict.state === 'conflict') return { status: 409, body: { error: 'request_id_conflict', message: `request_id "${requestId}" is already bound to a different ${key} call in this workspace. Generate a new request_id for a new write; reuse one only to retry the exact same call.` } };
    if (verdict.state === 'in_progress') return { status: 409, body: { error: 'request_in_progress', message: `A ${key} call with request_id "${requestId}" is still in flight. Retry shortly — if it completed, the retry returns its stored result.` } };
    idemClaimed = true;
  }
  const control = {workspaceId:workspace.id, projectId:project?.id, tool:key, apiKeyId:auth.apiKeyId,
    roleId:roleOf(auth, {}), runId:auth.delegatedRunId, startedAt};
  const active = () => assertHarnessActive(control);
  const dispatch = () => dispatchResolved({auth, workspace, plan, key, args, project, projects, found, tool, log,
    format, table, toolkit, slug, active, strict, seatCtx});
  // Serialize priced custom calls per role through the final meter write.
  // Concurrent attempts receive a retryable refusal before any egress.
  const execute = async () => {
    if (!found.customDef || !control.roleId || args.run !== true || found.customDef.version.kind !== 'endpoint' || !found.customDef.version.endpoint?.cost_usd) return dispatch();
    const lock = await withAdvisoryLock('custom-budget:'+workspace.id+':'+control.roleId,dispatch,{waitSeconds:0});
    return lock.acquired ? lock.value : {status:429,body:{error:'role_budget_busy'}};
  };
  if (!strict) return idemFinish(await execute());
  const trace = randomUUID();
  const record = (state,status) => writeWorkLogEntry({
    workspaceId:workspace.id,projectId:project?.id,tool:key,roleId:control.roleId,
    // Phase 6.2: the strict-path entries carry the same automatic stamps as
    // the meter entries (via + session_label, HARNESS_KEYS-gated).
    actor:{kind:auth.kind,key_id:auth.apiKeyId,user_id:auth.user?.id,run_id:control.runId,...(keysEnabled() && auth.via ? {via:auth.via} : {}),...(keysEnabled() && (args.session || args.session_label) ? {session_label:args.session || args.session_label} : {})},
    request:{trace,write:args.run === true},response:{status:status ?? null},state,callCount:0,
    sessionLabel: args.session || args.session_label || null,
    summary:`${key} — ${state} (${trace})`,verified:{verified:[],not_checked:['Business outcome requires a resource receipt']},
  });
  const guarded = await guardCall({record,active,execute:async () => {
    const {brief_receipt: proof, ...clean} = args;
    args = clean;
    const needsBrief = args.run === true && !auth.harnessApproval && !humanOwner(auth,workspace.id);
    if (!needsBrief && key !== 'harness/brief') return execute();
    if (!project) return {status:400,body:{error:'project_required'}};
    const {hash} = await getPolicy(workspace.id);
    const context = {workspace:workspace.id,project:project.id,key:auth.apiKeyId,
      session:String(args.session || args.session_label || ''),policy:hash};
    const secret = process.env.HARNESS_SIGNING_KEY;
    if (needsBrief) {
      const {version} = await getConstitution(workspace.id,project.id);
      if (!validBrief(proof,{...context,constitution:version},secret)) {
        return {status:428,body:{error:'brief_required',message:'Read harness/brief for this project and session. Pass brief_receipt on the write.'}};
      }
    }
    const result = await execute();
    const brief = result.body?.brief;
    if (key === 'harness/brief' && brief?.snapshot && result.status === 200) {
      result.body.brief_receipt = issueBrief({...context,constitution:brief.snapshot.constitution_version},brief,secret);
    }
    return result;
  }});
  return idemFinish(guarded);
}

const HARNESS_READ_ACTIONS = {
  'harness/profile-update': new Set(['read']),
  'harness/policy': new Set(['get']),
  'harness/approvals': new Set(['list', 'get', 'session']),
  'harness/shift-review': new Set(['preview']),
  'harness/delegate': new Set(['list', 'get']),
  'harness/delegate-progress': new Set(['get', 'status']),
  'harness/brain-ingest': new Set(['manifest']),
  'harness/brain': new Set(['status']),
  'harness/brain-vault': new Set(['manifest', 'pull', 'sync', 'conflicts']),
  'harness/custom-tools': new Set(['validate', 'package-preview', 'package-export', 'bundles']),
  'harness/seats': new Set(['list']),
  'harness/field-capture': new Set(['list']),
  'harness/payouts': new Set(['list', 'calendar']),
  'harness/detectors': new Set(['run']),
  'harness/rehearsal': new Set(['status']),
  'harness/vertical-pack': new Set(['list']),
  'harness/routines': new Set(['list', 'inbox', 'preflight']),
  'harness/agent-bridge': new Set(['client-kit', 'readiness', 'preview', 'export']),
  // G-09: the event spine's reads (assembled context / raw event list) ride the
  // run=false channel; action=append is a write and requires run=true.
  'harness/event-spine': new Set(['context', 'list']),
  // Phase 6.1 (2026-12-24): apps/factory's read actions ride the same
  // run=false mode channel — toQuery strips `action` on read calls, so the
  // dispatcher carries the named read action in query.mode for every tool
  // registered here, and a write action sent without run=true refuses
  // run_required below instead of silently returning the default view.
  'apps/factory': new Set(['listideas', 'getidea', 'listspecs', 'listitems', 'listpackets', 'getpacket']),
};

const HARNESS_WRITE_ONLY_TOOLS = new Set([
  'harness/chain-anchor', 'harness/verify-outcomes', 'harness/memory-update',
  'harness/memory-restore', 'harness/sop-propose', 'harness/delegate-evaluate',
  'harness/brain-connect', 'harness/brain-learn', 'harness/brain-constitution',
]);

async function dispatchResolved({auth,workspace,plan,key,args,project,projects,found,tool,log,format,table,toolkit,slug,active,strict,seatCtx}) {
  // Harness Wave 4 (HARNESS_KEYS, default off): a key with a toolkit allowlist in its scopes
  // JSON may call only those toolkits/tools. The refusal is the same 404 an unknown tool
  // gets — the response never confirms the tool exists or why it refused — and it is
  // written to the Wave 2 work log as refused, under the resolved project, like every other
  // dispatch refusal. Session callers (no API key) are never allowlist-checked. With the
  // flag off this block does not exist and dispatch is byte-identical to the Wave 3 state.
  if (keysEnabled() && auth.kind === 'api-key' && auth.apiKey && !keyAllowsTool(auth.apiKey.scopes, key)) {
    const m = await harnessMeterAndLog({ auth, workspace, plan, key, args, project, status: 404, body: { state: 'refused' }, elapsedMs: 0, logState: 'refused' });
    return { status: 404, body: { error: 'unknown_tool', message: `No tool ${toolkit}/${slug}. GET /api/v1/tools lists them.`, ...(m ? { harness_meter: m } : {}) } };
  }
  // Harness Wave 8c (HARNESS_SEATS, default off): the seat posture intersects
  // the key allowlist — effective scope is the INTERSECTION, so a posture can
  // narrow a key but can never widen it. The refusal is the same 404 an
  // unknown tool gets (the response never confirms the tool exists or that a
  // posture refused it) and lands in the work log as refused, stamped with
  // the seat. Only seat-bound keys are postured; session callers and unbound
  // keys are untouched. With the flag off this block does not exist.
  if (seatsEnabled() && seatCtx?.bound && seatCtx.profile && !postureAllowsTool(seatCtx.profile.posture, key)) {
    const m = await harnessMeterAndLog({ auth, workspace, plan, key, args, project, status: 404, body: { state: 'refused' }, elapsedMs: 0, logState: 'refused' });
    return { status: 404, body: { error: 'unknown_tool', message: `No tool ${toolkit}/${slug}. GET /api/v1/tools lists them.`, ...(m ? { harness_meter: m } : {}) } };
  }
  // Harness Wave 7 (HARNESS_ORG, default off): a review-only Agent Library
  // package holds zero acting power — the credential-scope record has always
  // said so (review_only drops acting scopes at package validation); this
  // block makes it true at dispatch. When the calling key's role resolves to
  // a package in THIS workspace whose credential mode is review_only, a write
  // (run: true) is refused before the handler and before the policy gateway,
  // and the refusal is logged under the role. Reads still work — reviewing is
  // the job. The package lookup is workspace-scoped: another tenant's
  // review-only package governs nothing here. With the flag off this block
  // does not exist.
  if ((config.harness?.org || found.customDef || key === 'harness/custom-tools') && auth.kind === 'api-key' && args.run === true) {
    const role = roleOf(auth, args);
    if (role) {
      const pkgRows = await q('SELECT credential_scope_json FROM va_agent_packages WHERE workspace_id = ? AND slug = ? LIMIT 1', [workspace.id, role]);
      let mode = null;
      try { mode = (typeof pkgRows[0]?.credential_scope_json === 'string' ? JSON.parse(pkgRows[0].credential_scope_json) : pkgRows[0]?.credential_scope_json)?.mode || null; } catch { mode = null; }
      if (mode === 'review_only') {
        const m = await harnessMeterAndLog({ auth, workspace, plan, key, args, project, status: 403, body: { state: 'refused' }, elapsedMs: 0, logState: 'refused' });
        return { status: 403, body: { error: 'role_review_only', message: `Role ${role} is a review-only agent package: it holds zero acting scopes, so writes are refused. Reads and drafts are its job.`, ...(m ? { harness_meter: m } : {}) } };
      }
    }
  }
  const run = args.run === true;
  if (found.customDef || key === 'harness/custom-tools') {
    if (run && auth.kind === 'api-key') {
      const scopes = parseKeyScopes(auth.apiKey.scopes).entries;
      if (!scopes.includes('run') || (!scopes.includes('write') && !scopes.includes('publish'))) return {status:403,body:{error:'key_scope'}};
    }
    if (found.customDef) {
      const {version} = found.customDef;
      if (run && (Buffer.byteLength(JSON.stringify(args.params ?? {})) > 65536 ||
          validateCustomArgs(version.input_schema,args.params ?? {}).length || CT8.containsCredential(args.params))) {
        return {status:422,body:{state:'error',code:'invalid_args',message:'Provide only the declared fields, without credentials.'}};
      }
      const pin = {version_id:version.id,content_hash:version.content_hash,url:version.endpoint?.url ?? null,tier:version.tier,cost_usd:version.endpoint?.cost_usd ?? 0};
      if (auth.harnessApproval && (args.custom_pin?.version_id !== pin.version_id || args.custom_pin?.content_hash !== pin.content_hash)) {
        return {status:409,body:{error:'approval_changed'}};
      }
      args = {...args,custom_pin:pin};
    } else if (run) {
      const action = args.action ?? args.params?.action;
      if (typeof action !== 'string' || args.params?.action && args.action !== args.params.action) return {status:400,body:{error:'invalid_action'}};
      if (action === 'activate') {
        const params = await CT8.activationParams(workspace.id,args.params?.tool_id,args.params?.version_id);
        if (!params) return {status:404,body:{error:'not_found'}};
        if (auth.harnessApproval && (params.version_id !== args.params.version_id || params.content_hash !== args.params.content_hash)) {
          return {status:409,body:{error:'approval_changed'}};
        }
        args = {project:project.id,run,action,params,session:args.session || args.session_label,envelope_id:args.envelope_id};
      }
    }
  }
  if (key === 'field/board' && (args.action ?? args.params?.action) === 'create') {
    if (!run) return { status: 400, body: { error: 'run_required', message: 'Creating a job requires "run": true. No job was created.' } };
    if (!project) return { status: 400, body: { error: 'project_required', message: 'Choose a project before creating a job.' } };
  }
  const rawHarnessAction = (key.startsWith('harness/') || Object.hasOwn(HARNESS_READ_ACTIONS, key)) ? String(args.action ?? args.params?.action ?? '').trim() : '';
  if (!run && rawHarnessAction && (
    HARNESS_WRITE_ONLY_TOOLS.has(key)
    || (Object.hasOwn(HARNESS_READ_ACTIONS, key) && !HARNESS_READ_ACTIONS[key].has(rawHarnessAction))
  )) {
    const m = await harnessMeterAndLog({ auth, workspace, plan, key, args, project, status: 400, body: { state: 'refused', code: 'run_required' }, elapsedMs: 0, logState: 'refused' });
    return { status: 400, body: { error: 'run_required', state: 'error', code: 'run_required', message: `Action "${rawHarnessAction}" on ${key} requires "run": true. Nothing was changed.`, ...(m ? { harness_meter: m } : {}) } };
  }
  const query = toQuery(args, run);
  if (!run && rawHarnessAction && Object.hasOwn(HARNESS_READ_ACTIONS, key) && !query.mode) {
    query.mode = rawHarnessAction;
  }
  if (key === 'harness/custom-tools' && ['define','update','validate','package-import','package-preview','package-export','test-run'].includes(query.action || query.mode)) {
    for (const name of ['endpoint','code','input_schema','flags','bundle','tool_ids','input']) {
      const value = args.params?.[name] ?? args[name];
      if (value && typeof value === 'object') query[name] = JSON.stringify(value);
    }
  }
  if (key === 'harness/agent-bridge') {
    for (const name of ['bundle', 'files', 'skills', 'record']) {
      const value = args.params?.[name] ?? args[name];
      if (value && typeof value === 'object') query[name] = JSON.stringify(value);
    }
  }
  if (key === 'harness/profile-update') {
    // The patch's two object-valued fields ride as JSON, like agent-bridge's
    // record: toQuery drops plain objects, and the handler parses them back.
    for (const name of ['business', 'service_areas']) {
      const value = args.params?.[name] ?? args[name];
      if (value && typeof value === 'object') query[name] = JSON.stringify(value);
    }
  }
  // r13-seo review: a report cadence change sends email on a schedule, so it needs "confirm": true like every
  // other publish/send through the API (the publish permission itself is checked by security.permissionFor).
  if (key === 'reports/schedules' && run && query.action === 'cadence' && args.confirm !== true) return { status: 409, body: { error: 'confirm_required', class: 'publish', message: 'Changing a report email schedule sends email outside RankHub. Re-send with "run": true and "confirm": true.' } };
  // Tasks bugfix (2026-12-19): a bulk-tasks call queues as a Tier 3 approval BEFORE
  // the handler runs, so its ids are validated here, ahead of the gateway — an
  // approval must never be stored holding null or garbage ids (approval #189 was
  // queued with ids [null, null]). The engine (bulkTasks) rejects them again at
  // execution time; this keeps the bad call from ever queueing.
  if (run && key === 'crm/tasks' && (args.action ?? args.params?.action) === 'bulk-tasks') {
    const p = args.params || {};
    const chk = inspectBulkIds(p.ids ?? p['ids[]'] ?? args.ids);
    if (chk.error) return { status: 400, body: { error: 'invalid_bulk_ids', message: chk.error === 'empty' ? 'Select at least one task for a bulk action. Nothing was queued.' : 'Every task id in a bulk action must be a positive number. Nothing was queued.' } };
    if ((p.op ?? args.op) === 'assign') {
      const achk = inspectBulkIds(p.assignee_ids ?? p.assignee_id);
      if (achk.error) return { status: 400, body: { error: 'invalid_bulk_ids', message: 'Every assignee id in a bulk assign must be a positive number. Nothing was queued.' } };
    }
  }
  // Harness Wave 3 (HARNESS_POLICY, default off): the deterministic policy gateway evaluates
  // every call before the handler runs. Tier 3 queues in harness_approvals and returns 202 —
  // the handler never runs on the model's say-so; a refusal (role budget / envelope / key
  // scope) returns 403. An approval execution re-enters with a server-built auth marker
  // (auth.harnessApproval — set only by the approval executor below, never from args), which
  // is the one path past the gateway, and its approver is the owner who decided. With the
  // flag off none of this exists and dispatch is byte-identical to the Wave 2 state.
  let policyDecision = null;
  if (policyEnabled()) {
    if (auth.harnessApproval) {
      const envelope = auth.harnessApproval.envelopeId ? await getEnvelope(workspace.id,auth.harnessApproval.envelopeId) : null;
      if (auth.harnessApproval.envelopeId && (!envelope || envelope.project_id !== Number(project?.id))) return {status:403,body:{error:'envelope_scope'}};
      policyDecision = { envelope, decision: 'allow', tier: null, policy_version: null, policy_hash: null, approver: { kind: 'owner', approval_id: auth.harnessApproval.id, decision: 'approved_execution' } };
    } else {
      policyDecision = await evaluatePolicyCall({ workspaceId: workspace.id, projectId: project?.id ?? null, tool: key, action: args.action ?? args.params?.action ?? null, run, args, auth, customTier:found.customDef?.version.tier });
      if (policyDecision.decision === 'refuse') {
        const m = await harnessMeterAndLog({ auth, workspace, plan, key, args, project, status: 403, body: { state: 'refused' }, elapsedMs: 0, logState: 'refused', approverOverride: policyDecision.approver, policyLog: { tier: policyDecision.tier, decision: 'refused', code: policyDecision.code, policy_hash: policyDecision.policy_hash } });
        return { status: 403, body: { error: policyDecision.code || 'policy_refused', message: policyDecision.reason, tool: key, harness_policy: { tier: policyDecision.tier, policy_version: policyDecision.policy_version }, ...(m ? { harness_meter: m } : {}) } };
      }
      if (policyDecision.decision === 'queue') {
        const m = await harnessMeterAndLog({ auth, workspace, plan, key, args, project, status: 202, body: { state: 'queued' }, elapsedMs: 0, logState: 'queued', approverOverride: policyDecision.approver, policyLog: { tier: policyDecision.tier, decision: 'queued', approval_id: policyDecision.approval?.id, policy_hash: policyDecision.policy_hash } });
        return { status: 202, body: { state: 'queued', error: 'owner_approval_required', message: `Tier ${policyDecision.tier} action queued for the owner: ${policyDecision.reason}. Nothing executed. Approval #${policyDecision.approval?.id} expires ${policyDecision.approval?.expires_at}.`, approval_id: policyDecision.approval?.id, expires_at: policyDecision.approval?.expires_at, tool: key, harness_policy: { tier: policyDecision.tier, policy_version: policyDecision.policy_version }, ...(m ? { harness_meter: m } : {}) } };
      }
    }
  }
  const input = buildInput(query, project);
  const blocked = [];
  const dfs = makeClient({ workspaceId: workspace.id, workspace, plan, cacheOnly: !run, onBlocked: (e) => blocked.push({ endpoint: e.endpoint, estimate_usd: e.estimate }) });
  // Live check 10/12: a handler that would make a paid call other than DataForSEO (Google Geocoding on field/map)
  // reads ctx.noSpend and, when it skips the call, lists it here the same way a refused DataForSEO call is listed.
  const refusePaid = (endpoint, estimate) => blocked.push({ endpoint, estimate_usd: estimate });
  // api: true tells a page handler the caller is the API, where "run": true is the consent a form's Run button gives.
  const req = { method: run ? 'POST' : 'GET', query, body: query, headers: {}, cookies: {}, url: `/${key}`, auth, log, api: true };

  const reg = getTool(key);
  const t0 = Date.now();
  // 106 (JN-184): the API's actor (key:<id> for an API key, else user:<id>) lands on every workflow event this
  // request raises; skip_automations=1 raises none.
  const skipAutomations = [true, 1, '1', 'true'].includes(args.skip_automations ?? args.params?.skip_automations);
  const flags = { ...(strict ? {priceAuth:auth,workspaceId:workspace.id,projectId:project?.id} : {}), actor: auth.kind === 'api-key' && auth.apiKeyId ? `key:${auth.apiKeyId}` : `user:${auth.user.id}`, via: 'api', ...(skipAutomations ? { skipAutomations: true } : {}) }; // via: RX-w1-15, the creation source of any job this call makes
  let vm;
  try {
    const jobGate = JOB_ENGINE_TOOLKITS.has(found.toolkit.key) && project ? await jobParamGate({ workspaceId: workspace.id, projectId: project.id, userId: auth.user.id }, query) : null; // BUG-002
    // Approval executions never reserve against the proposer's run envelope:
    // FM1 (src/harness/policy.js executionIdentity) separates AUTHORITY from
    // RUN CONTEXT — the owner's signature supersedes the run the action was
    // queued inside, and envelope existence + project match are already
    // enforced as integrity checks in the harnessApproval branch above.
    // Reserving here made every approval queued under a session envelope
    // unexecutable once the envelope aged past its wall clock (default
    // max_wall_ms is one hour; approvals live 24) — live #400-#402,
    // Dec 22, 2026, all failed 'envelope_exhausted' at decide time.
    if (strict && !auth.harnessApproval && policyDecision?.envelope && !await reserveEnvelopeCall(policyDecision.envelope, found.customDef?.version.endpoint?.cost_usd ?? 0)) {
      return {status:403,body:{error:'envelope_exhausted'}};
    }
    if (strict) await active();
    vm = jobGate || (found.customDef ? (run ? await executeCustomTool({
        workspaceId: workspace.id, projectId: project.id, slug, args: args.params ?? {}, expected: found.customDef.version, active,
        actor: { user_id: auth.user?.id ?? null, api_key_id: auth.apiKeyId ?? null, role_id: roleOf(auth, {}) },
      }) : { state: 'ok', title: tool.title, custom_tool: args.custom_pin, input_schema: found.customDef.version.input_schema })
      : (reg ? await withFlags(flags, () => reg.handler({ req, user: auth.user, workspace, plan, project, projects, input, dfs, log, noSpend: !run, refusePaid })) : placeholder(tool)));
  } catch (e) {
    if (strict && e.code === 'harness_paused') return {status:423,body:{error:e.code}};
    if (strict && e.code !== 'needs_run') return {status:503,body:{error:'outcome_uncertain'}};
    if (e.code === 'needs_run') vm = { state: 'spend_gate', message: e.message };
    else {
      log.error?.({ err: e, tool: key }, 'api tool handler failed');
      vm = { state: 'error', message: e.code === 'needs_credentials' ? e.message : `This tool hit an error: ${e.message}`, needs: e.code === 'needs_credentials' ? { what: 'DataForSEO credentials', envVar: 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD' } : undefined };
    }
  }
  vm = vm || placeholder(tool);
  // A handler that caught the refused paid call itself shows it as empty or error; it is the spend gate.
  if (blocked.length && (vm.state === 'error' || vm.state === 'empty')) vm = { ...vm, state: 'spend_gate' };
  // Stress #56: a page this role may not see at all (team.denied and the other page-level permission refusals,
  // all shaped state 'empty' + statusCode 403) is hidden from API/MCP callers, not explained: the answer is the
  // same 404 an unknown tool gets, so the response never confirms the app exists or why it refused. The web UI
  // does not come through runTool and still shows the friendly note. Action-level refusals (perform's flash/403,
  // no 'empty' state) keep their real code below.
  if (vm.state === 'empty' && vm.statusCode === 403) {
    const m = await harnessMeterAndLog({ auth, workspace, plan, key, args, project, status: 403, body: { state: 'refused' }, elapsedMs: Date.now() - t0 });
    return { status: 404, body: { error: 'unknown_tool', message: `No tool ${toolkit}/${slug}. GET /api/v1/tools lists them.`, ...(m ? { harness_meter: m } : {}) } };
  }

  // Field money net (#83, PR #101): the same scrub the tool page applies to its JSON/CSV (src/field/money-scrub.js).
  if (JOB_ENGINE_TOOLKITS.has(found.toolkit.key)) vm = await fieldMoneyNet(vm, auth, { workspaceId: workspace.id, projectId: project?.id || null });

  if (format === 'csv') {
    if (vm.canExport === false) return { status: 403, body: { error: 'export_forbidden', message: 'You do not have export access to this view.' } };
    const t = vm.tables?.[Number(table) || 0];
    if (!t) return { status: 404, body: { error: 'no_table', message: 'This view has no table at that index.' } };
    return { status: 200, csv: toCsv(t.columns, t.rows), filename: `${toolkit}-${slug}-${Number(table) || 0}.csv` };
  }

  const { view, source, ...rest } = vm;
  const now = new Date();
  const src = source ? { name: source.name ?? (tool.source || null), fetched_at: source.fetchedAt ?? null, cost_usd: source.cost ?? null, cached: source.cached ?? null } : { name: tool.source || 'own data', fetched_at: null, cost_usd: 0, cached: null };
  const finalStatus = (found.customDef || strict || (run && query.action)) && vm.statusCode >= 400 ? vm.statusCode :
    strict && vm.state === 'error' ? 500 : 200;
  // Wave 3: an allowed call inside an envelope is charged to it (calls + settled cost).
  // Approval executions are exempt (see the reserve above): the envelope bounds the
  // proposer's autonomous run, not the owner's approved execution of a queued action.
  if (!auth.harnessApproval && policyDecision?.envelope?.id) await chargeEnvelope(policyDecision.envelope, { calls: strict ? 0 : 1, costUsd: found.customDef ? 0 : Number(src.cost_usd || 0), tokens: Number(args.token_count || args.params?.token_count || 0) }).catch(e => { if (strict) throw e; });
  // Phase 6.2: record-level attribution for the two write families whose
  // records live outside the work log — an apps/factory write stamps the
  // work-item it created or edited (the factory store is the app's own
  // schema, 6.1's no-fork rule, so the stamp rides the log entry instead of
  // a forked column), and a custom-tool define/update stamps the tool +
  // version it produced. Only on success: a refused write created nothing.
  const workItem = finalStatus < 300 && run ? (
    key === 'apps/factory'
      ? (vm.spec?.id ? { kind: 'spec', id: Number(vm.spec.id) } : vm.item?.id ? { kind: 'item', id: Number(vm.item.id) } : vm.idea?.id ? { kind: 'idea', id: Number(vm.idea.id) } : null)
      : key === 'harness/custom-tools' && vm.tool?.id
        ? { kind: 'custom_tool', tool_id: Number(vm.tool.id), version_id: Number(vm.version?.id ?? vm.tool.versions?.[vm.tool.versions.length - 1]?.id ?? 0) || null }
        : null
  ) : null;
  const harness_meter = await harnessMeterAndLog({ auth, workspace, plan, key, args, project, status: finalStatus, body: { state: vm.state, source: src, custom_tool:vm.custom_tool, ...(vm.code ? { code: vm.code } : {}) }, elapsedMs: Date.now() - t0, workItem, ...(policyDecision ? { approverOverride: policyDecision.approver, policyLog: { tier: policyDecision.tier, decision: 'allow', policy_hash: policyDecision.policy_hash } } : {}) });
  return {
    status: finalStatus, // a refused button is not a success: same code the page answers with
    body: {
      ...(harness_meter ? { harness_meter } : {}),
      ...(policyDecision ? { harness_policy: { tier: policyDecision.tier, policy_version: policyDecision.policy_version, ...(policyDecision.budget_warning ? { budget_warning: policyDecision.budget_warning } : {}) } } : {}),
      tool: key,
      title: tool.title,
      page: `/${key}`,
      project: project ? { id: project.id, domain: project.domain } : null,
      input: { ...input, draft: input.draft ? `${input.draft.length} chars` : '' },
      ...rest,
      state: vm.state || 'ok',
      source: src,
      fetched_at: src.fetched_at || now,
      spend: {
        run,
        cost_class: COST[key] || 'unknown',
        blocked: blocked,
        note: blocked.length ? 'Paid calls were refused because "run" was not true. Re-send with "run": true to spend (plan caps apply).' : undefined,
      },
      automations: skipAutomations ? 'skipped' : 'on',
      elapsed_ms: Date.now() - t0,
    },
  };
}

// Harness Wave 3: the approval executor. When the owner approves a queued call, the stored
// payload re-enters this same dispatch with the server-built harnessApproval marker on the
// auth object (never in args, so no model can forge it). Registered into policy.js so the
// policy module never imports the dispatcher.
setToolExecutor(async ({ approval, decidedBy, auth }) => {
  const p = approval.payload || {};
  if (p.kind !== 'tool') throw Object.assign(new Error(`payload kind ${p.kind} is not executable by the tool executor`), { code: 'bad_payload' });
  const execAuth = { ...(auth || {}), harnessApproval: { envelopeId:approval.envelope_id, createdAt: new Date(approval.created_at), id: approval.id, decided_by: decidedBy || null } };
  // The dispatch flattens args into form fields and drops plain-object values (toQuery);
  // a stored call's object-valued params are JSON-encoded so they survive the re-dispatch
  // byte-exact (handlers that take structured params parse them back).
  const args = { ...(p.args || {}) };
  if (p.toolkit !== 'custom' && args.params && typeof args.params === 'object') {
    const params = {};
    for (const [k, v] of Object.entries(args.params)) params[k] = v && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : v;
    args.params = params;
  }
  return runTool({ auth: execAuth, toolkit: p.toolkit, slug: p.slug, args });
});
