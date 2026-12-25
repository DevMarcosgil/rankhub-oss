// Harness Stage 1 — the thin loop. A conversational surface over the SAME
// pieces the owner-goal worker already runs on: the BYO-key connection from
// goals.js (owner key sealed in harness_goal_connections, a scoped internal
// API key minted per project), the provider transport discipline of
// model-planner.js, spend reservation from src/budgets.js, and dispatch
// through runTool. The model proposes tool calls; every call executes (or
// queues) under the connection key's auth, so policy tiers, the approval
// queue, budgets and the work log bind exactly as they do for an external
// AI. This module holds no store writers of its own — no bypass.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { one } from '../db.js';
import { reserveSpend, settleSpend, markSpendUncertain, releaseSpend } from '../budgets.js';
import { decryptTenantSecret } from '../security/vault-envelope.js';
import { requireControlOwner, assertHarnessActive } from './controls.js';
import { checkWorkerAccess } from './delegated-worker.js';
import { writeEntry } from './worklog.js';
import { PLANNER_MODELS, plannerCostUsd } from './model-planner.js';
import { keyAllowsTool } from '../api/keys.js';
import { screenContent } from './brain/ingest.js';

export const chatEnabled = () => !!config.harness?.runtime;

const fail = code => { throw Object.assign(new Error(code), { code }); };
const validId = n => /^[1-9]\d*$/.test(String(n)) && Number.isSafeInteger(Number(n));
const positive = v => Number.isSafeInteger(v) && v > 0;
const seed = () => process.env.VAULT_MASTER_KEY || process.env.FLOWS_VAULT_KEY;
const MAX_ROUNDS = 5, MAX_OUTPUT = 2048, MAX_BODY = 30720, OVERHEAD = 1024, MAX_RESPONSE = 131072;
const KNOWN = new Set(['planner_model', 'planner_credentials', 'planner_request', 'planner_invalid', 'planner_usage',
  'planner_timeout', 'planner_cancelled', 'planner_rejected', 'planner_unavailable', 'chat_request']);

// The same derivation goals.js seals with (connector + kid 'goal1'),
// deterministic from the vault seed and scope, so the loop can open what
// the connect form sealed. goals.js keeps its copy; the format is shared.
function binding(ws, pid, kid, model) {
  const secret = seed();
  if (!secret || Buffer.byteLength(secret) < 32) fail('missing_vault');
  return { workspaceId: ws, connector: 'harness-planner-' + pid + '-' + kid + '-' + model,
    keyBuf: crypto.createHash('sha256').update(secret).digest() };
}
function sensitive(text) {
  return screenContent('', text).quarantined || /\b(?:rh_|sk-|AIza|ghp_|Bearer\s)[\w.-]{12,}|(?:token|password|secret|api[_ -]?key)\s*[:=]\s*\S+/i.test(text);
}
async function ownerScope(auth, pid) {
  requireControlOwner(auth);
  const ws = Number(auth.workspace.id), uid = Number(auth.user.id);
  if (!chatEnabled() || !validId(pid) || !await one(`SELECT p.id FROM projects p JOIN users u ON u.workspace_id=p.workspace_id
    WHERE p.workspace_id=? AND p.id=? AND u.id=? AND u.role='owner' AND u.deactivated_at IS NULL`, [ws, pid, uid])) fail('not_found');
  return [ws, Number(pid), uid];
}
function audit([ws, pid, uid], state, action, keyId, extra = {}) {
  return writeEntry({ workspaceId: ws, projectId: pid, tool: 'harness/chat', state,
    actor: { kind: 'api-key', user_id: uid, key_id: keyId },
    request: { action }, summary: 'Owner chat · ' + action,
    verified: { verified: [], not_checked: ['Business operations have separate receipts'] }, ...extra });
}

export async function chatPanelState(auth, pid) {
  const [ws, project, uid] = await ownerScope(auth, pid);
  const c = await one(`SELECT c.model, c.api_key_id,
    (c.credential IS NOT NULL AND k.revoked_at IS NULL AND k.id IS NOT NULL AND c.user_id=?) AS connected
    FROM harness_goal_connections c LEFT JOIN api_keys k ON k.workspace_id=c.workspace_id AND k.id=c.api_key_id
    WHERE c.workspace_id=? AND c.project_id=?`, [uid, ws, project]);
  const chosen = PLANNER_MODELS.find(m => m.model === c?.model);
  return { connected: !!Number(c?.connected), model: c?.model || null,
    label: chosen?.label || c?.model || null, api_key_id: c?.api_key_id || null };
}

// ------------------------------------------------------------ the tool set
// Server-owned: the model can only ever name tools from this catalog that are
// BOTH flag-enabled on this deployment AND permitted by the connection key's
// scopes. Arguments are re-validated field by field in validArgs before
// anything dispatches through runTool.
export const CHAT_TOOLS = Object.freeze([
  { name: 'brief', description: 'Read the current brief for this project (constitution, money, open counts). Read it before your first write in a turn.',
    params: { type: 'object', properties: {}, required: [], additionalProperties: false } },
  { name: 'search_brain', description: 'Search the project Brain knowledge base with provenance.',
    params: { type: 'object', properties: { query: { type: 'string' }, collection: { type: 'string' }, limit: { type: 'integer' } }, required: ['query'], additionalProperties: false } },
  { name: 'list_sops', description: 'List the project SOP binder (slugs, titles, descriptions, load counts).',
    params: { type: 'object', properties: {}, required: [], additionalProperties: false } },
  { name: 'read_sop', description: 'Load one SOP in full by slug.',
    params: { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'], additionalProperties: false } },
  { name: 'propose_sop', description: 'Draft a new or revised SOP. Always queues in owner approvals (Tier 3) — never goes live directly.',
    params: { type: 'object', properties: { title: { type: 'string' }, body_md: { type: 'string' }, slug: { type: 'string' }, description: { type: 'string' } }, required: ['title', 'body_md'], additionalProperties: false } },
  { name: 'list_memory', description: 'List working memory notes for this project.',
    params: { type: 'object', properties: {}, required: [], additionalProperties: false } },
  { name: 'save_memory', description: 'Save or update a working memory note (snapshot-first). No durable rules or secrets.',
    params: { type: 'object', properties: { body_md: { type: 'string' }, title: { type: 'string' }, note_id: { type: 'integer' } }, required: ['body_md'], additionalProperties: false } },
  { name: 'list_routines', description: 'Read the standing Routines Inbox findings and preflight readiness.',
    params: { type: 'object', properties: { status: { type: 'string' } }, required: [], additionalProperties: false } },
  { name: 'run_detectors', description: 'Run the Stage 7 detector suite (stale Needs Bid, aging draft estimates, old open A/R, expiring approvals, Brain conflicts, duplicate payouts). Read-only.',
    params: { type: 'object', properties: {}, required: [], additionalProperties: false } },
  { name: 'list_approvals', description: 'List items in the owner approval queue for this project.',
    params: { type: 'object', properties: { status: { type: 'string' } }, required: [], additionalProperties: false } },
  { name: 'create_task', description: 'Create a CRM follow-up task (linked to contact_id or job_id, or internal if neither is given).',
    params: { type: 'object', properties: { title: { type: 'string' }, contact_id: { type: 'integer' }, job_id: { type: 'integer' }, due_date: { type: 'string' }, priority: { type: 'string' }, description: { type: 'string' } }, required: ['title'], additionalProperties: false } },
  { name: 'create_job', description: 'Create a job on the board. Requires an address and either contact_id or customer_name.',
    params: { type: 'object', properties: { contact_id: { type: 'integer' }, customer_name: { type: 'string' }, address: { type: 'string' }, type: { type: 'string' }, description: { type: 'string' } }, required: ['address'], additionalProperties: false } },
  { name: 'add_job_note', description: "Add a note to a job's Job Log.",
    params: { type: 'object', properties: { job_id: { type: 'integer' }, said: { type: 'string' } }, required: ['job_id', 'said'], additionalProperties: false } },
  { name: 'add_job_bid', description: 'Add a draft bid option to a job. Amount is in dollars. A draft above the owner approval threshold queues for the owner instead of executing.',
    params: { type: 'object', properties: { job_id: { type: 'integer' }, label: { type: 'string' }, amount: { type: 'number' } }, required: ['job_id', 'label', 'amount'], additionalProperties: false } },
  { name: 'create_payout', description: 'Propose a money-out payout instruction (amount in dollars). Always queues for owner approval (Tier 3); no payment rail moves money automatically.',
    params: { type: 'object', properties: { payee: { type: 'string' }, amount: { type: 'number' }, method: { type: 'string' }, due_date: { type: 'string' }, job_id: { type: 'integer' }, memo: { type: 'string' } }, required: ['payee', 'amount'], additionalProperties: false } },
]);

const CHAT_TOOL_BINDING = {
  brief: { key: 'harness/brief', enabled: () => !!config.harness?.brief },
  search_brain: { key: 'harness/brain-search', enabled: () => !!config.harness?.brain },
  list_sops: { key: 'harness/sop-list', enabled: () => !!config.harness?.sops },
  read_sop: { key: 'harness/sop-get', enabled: () => !!config.harness?.sops },
  propose_sop: { key: 'harness/sop-propose', enabled: () => !!config.harness?.sops },
  list_memory: { key: 'harness/memory-list', enabled: () => !!config.harness?.worklog },
  save_memory: { key: 'harness/memory-update', enabled: () => !!config.harness?.worklog },
  list_routines: { key: 'harness/routines', enabled: () => !!config.flows?.routinesEnabled },
  run_detectors: { key: 'harness/detectors', enabled: () => !!config.harness?.detectors },
  list_approvals: { key: 'harness/approvals', enabled: () => !!config.harness?.policy },
  create_task: { key: 'crm/tasks', enabled: () => true },
  create_job: { key: 'field/board', enabled: () => true },
  add_job_note: { key: 'field/job', enabled: () => true },
  add_job_bid: { key: 'field/job', enabled: () => true },
  create_payout: { key: 'harness/payouts', enabled: () => !!config.harness?.moneyOut },
};

export function activeChatTools(keyScopes) {
  return CHAT_TOOLS.filter((t) => {
    const b = CHAT_TOOL_BINDING[t.name];
    return !!b && b.enabled() && (!keyScopes || keyAllowsTool(keyScopes, b.key));
  });
}

const SYSTEM = [
  'You are the AI operator inside RankHub, working for the owner of this business in one project.',
  'Use the provided tools to inspect the business and do the work. Read the brief before your first write in a turn.',
  'Never invent an ID, price, date or customer fact: use only IDs the owner gave you or a tool returned.',
  'Amounts are dollars. Tier-3 actions (bids above threshold, SOP proposals, payout instructions) queue for owner approval — say so plainly, never claim they executed.',
  'You cannot send external messages, move money or delete records from here. If asked, say what you cannot do and offer the closest governed draft.',
  'Keep replies short and concrete: name what was read, created, queued or refused, with its ID.',
].join(' ');
const STEPS = [{ operation: 'field/board.create' }, { operation: 'field/job.add-note' }, { operation: 'field/job.add-bid' }];

// ------------------------------------------------------- provider transport
function geminiSchema(s) {
  const up = t => String(t || 'string').toUpperCase();
  return { type: up(s.type), properties: Object.fromEntries(Object.entries(s.properties || {})
    .map(([k, v]) => [k, { type: up(v.type) }])), required: s.required || [] };
}
function providerTools(provider, tools = CHAT_TOOLS) {
  if (provider === 'openai') return tools.map(t => ({ type: 'function', name: t.name, description: t.description, parameters: t.params, strict: false }));
  if (provider === 'anthropic') return tools.map(t => ({ name: t.name, description: t.description, input_schema: t.params }));
  return [{ functionDeclarations: tools.map(t => ({ name: t.name, description: t.description, parameters: geminiSchema(t.params) })) }];
}
function buildRequest({ provider, model, tools = CHAT_TOOLS }, history) {
  let url, request;
  if (provider === 'openai') {
    url = 'https://api.openai.com/v1/responses';
    const input = [];
    for (const h of history) {
      if (h.text != null && h.role === 'user') input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: h.text }] });
      else if (h.text != null) input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: h.text }] });
      else if (h.calls) for (const c of h.calls) input.push({ type: 'function_call', call_id: c.id, name: c.name, arguments: JSON.stringify(c.args) });
      else if (h.results) for (const r of h.results) input.push({ type: 'function_call_output', call_id: r.id, output: r.result });
    }
    request = { model, store: false, instructions: SYSTEM, input, tools: providerTools('openai', tools), max_output_tokens: MAX_OUTPUT };
  } else if (provider === 'anthropic') {
    url = 'https://api.anthropic.com/v1/messages';
    const messages = [];
    for (const h of history) {
      if (h.text != null && h.role === 'user') messages.push({ role: 'user', content: h.text });
      else if (h.text != null) messages.push({ role: 'assistant', content: [{ type: 'text', text: h.text }] });
      else if (h.calls) messages.push({ role: 'assistant', content: h.calls.map(c => ({ type: 'tool_use', id: c.id, name: c.name, input: c.args })) });
      else if (h.results) messages.push({ role: 'user', content: h.results.map(r => ({ type: 'tool_result', tool_use_id: r.id, content: r.result })) });
    }
    request = { model, system: SYSTEM, messages, tools: providerTools('anthropic', tools), max_tokens: MAX_OUTPUT };
  } else if (provider === 'gemini') {
    url = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent';
    const contents = [];
    for (const h of history) {
      if (h.text != null && h.role === 'user') contents.push({ role: 'user', parts: [{ text: h.text }] });
      else if (h.text != null) contents.push({ role: 'model', parts: [{ text: h.text }] });
      else if (h.calls) contents.push({ role: 'model', parts: h.calls.map(c => ({ functionCall: { name: c.name, args: c.args } })) });
      else if (h.results) contents.push({ role: 'user', parts: h.results.map(r => ({ functionResponse: { name: r.name, response: { result: r.result } } })) });
    }
    request = { systemInstruction: { parts: [{ text: SYSTEM }] }, contents, tools: providerTools('gemini', tools),
      generationConfig: { maxOutputTokens: MAX_OUTPUT } };
  } else fail('planner_model');
  const body = JSON.stringify(request);
  if (Buffer.byteLength(body) > MAX_BODY) fail('chat_request');
  return { url, body };
}
function unpack(provider, value) {
  let text = '', input, output;
  const calls = [];
  if (provider === 'openai') {
    if (value.status !== 'completed' || !Array.isArray(value.output)) fail('planner_invalid');
    for (const item of value.output) {
      if (item.type === 'function_call') {
        let args; try { args = JSON.parse(item.arguments || '{}'); } catch { fail('planner_invalid'); }
        if (!args || typeof args !== 'object' || Array.isArray(args)) fail('planner_invalid');
        calls.push({ id: String(item.call_id || 'call-' + calls.length), name: String(item.name || ''), args });
      } else if (item.type === 'message') {
        const parts = (item.content || []).filter(p => p.type === 'output_text');
        if (!parts.length) fail('planner_invalid');
        text = parts.map(p => p.text).join('\n');
      }
    }
    input = value.usage?.input_tokens; output = value.usage?.output_tokens;
  } else if (provider === 'anthropic') {
    if (!Array.isArray(value.content)) fail('planner_invalid');
    for (const part of value.content) {
      if (part.type === 'tool_use') calls.push({ id: String(part.id || 'call-' + calls.length), name: String(part.name || ''), args: part.input || {} });
      else if (part.type === 'text') text = part.text;
      else fail('planner_invalid');
    }
    if (calls.length && value.stop_reason !== 'tool_use') fail('planner_invalid');
    input = value.usage?.input_tokens; output = value.usage?.output_tokens;
    if (value.usage?.cache_creation_input_tokens || value.usage?.cache_read_input_tokens) fail('planner_usage');
  } else {
    const candidate = value.candidates?.[0];
    if (value.candidates?.length !== 1 || candidate.finishReason !== 'STOP' || !Array.isArray(candidate.content?.parts)) fail('planner_invalid');
    for (const part of candidate.content.parts) {
      if (part.thought) continue;
      if (part.functionCall) calls.push({ id: 'gemini-' + calls.length, name: String(part.functionCall.name || ''), args: part.functionCall.args || {} });
      else if (typeof part.text === 'string') text = part.text;
      else fail('planner_invalid');
    }
    const usage = value.usageMetadata;
    input = usage?.promptTokenCount;
    const thoughts = usage?.thoughtsTokenCount ?? 0;
    if (!positive(usage?.candidatesTokenCount) || !Number.isSafeInteger(thoughts) || thoughts < 0) fail('planner_usage');
    output = usage.candidatesTokenCount + thoughts;
    if (usage.totalTokenCount !== input + output) fail('planner_usage');
  }
  return { text, calls, usage: { input, output } };
}
async function readBody(response) {
  if (!response?.ok || response.redirected || Number(response.headers?.get('content-length')) > MAX_RESPONSE) {
    void response?.body?.cancel?.().catch(() => {});
    fail('planner_rejected');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.byteLength) > MAX_RESPONSE) fail('planner_invalid');
      chunks.push(value);
    }
  } finally { void reader.cancel().catch(() => {}); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
// No retries, one 25s ceiling, never forwards provider bodies or headers —
// the same transport discipline as model-planner.planGoal.
async function callModel({ provider, model, apiKey, history, tools }, fetchImpl) {
  const req = buildRequest({ provider, model, tools }, history);
  if (typeof apiKey !== 'string' || !/^[!-~]{8,1024}$/.test(apiKey) || req.body.includes(apiKey)) fail('planner_credentials');
  const headers = { 'content-type': 'application/json' };
  if (provider === 'anthropic') Object.assign(headers, { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' });
  else if (provider === 'gemini') headers['x-goog-api-key'] = apiKey;
  else headers.authorization = 'Bearer ' + apiKey;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  try {
    const cancelled = new Promise((_, reject) => ctrl.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    const request = async () => {
      let response;
      try { response = await fetchImpl(req.url, { method: 'POST', headers, body: req.body, redirect: 'error', signal: ctrl.signal }); }
      catch { fail('planner_unavailable'); }
      const out = unpack(provider, await readBody(response));
      plannerCostUsd({ provider, model, usage: out.usage });
      return out;
    };
    return await Promise.race([cancelled, request()]);
  } catch (error) {
    if (ctrl.signal.aborted) fail('planner_timeout');
    if (typeof error?.code === 'string' && KNOWN.has(error.code)) fail(error.code);
    fail('planner_invalid');
  } finally { clearTimeout(timer); }
}

// -------------------------------------------------------------- dispatch
const READ_CHAT_TOOLS = new Set([
  'brief', 'search_brain', 'list_sops', 'read_sop',
  'list_memory', 'list_routines', 'run_detectors', 'list_approvals',
]);

function validArgs(name, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const str = (v, max) => typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null;
  const id = v => validId(v) ? Number(v) : null;
  const isoDate = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.trim()) ? v.trim() : null;
  switch (name) {
    case 'brief':
    case 'list_sops':
    case 'list_memory':
    case 'run_detectors':
      return {};
    case 'search_brain': {
      const query = str(args.query, 200);
      if (!query) return null;
      const out = { query };
      if (args.collection != null) { out.collection = str(args.collection, 60); if (!out.collection) return null; }
      if (args.limit != null) {
        const lim = Number(args.limit);
        if (!Number.isInteger(lim) || lim < 1 || lim > 20) return null;
        out.limit = lim;
      }
      return out;
    }
    case 'read_sop': {
      const slug = str(args.slug, 120);
      return slug && /^[a-z0-9][a-z0-9_-]*$/i.test(slug) ? { slug } : null;
    }
    case 'propose_sop': {
      const title = str(args.title, 160), body_md = str(args.body_md, 8000);
      if (!title || !body_md || sensitive(body_md)) return null;
      const out = { title, body_md };
      if (args.slug != null) {
        const slug = str(args.slug, 120);
        if (!slug || !/^[a-z0-9][a-z0-9_-]*$/i.test(slug)) return null;
        out.slug = slug;
      }
      if (args.description != null) { out.description = str(args.description, 400); if (!out.description) return null; }
      return out;
    }
    case 'save_memory': {
      const body_md = str(args.body_md, 4000);
      if (!body_md || sensitive(body_md)) return null;
      const out = { body_md };
      if (args.title != null) { out.title = str(args.title, 160); if (!out.title) return null; }
      if (args.note_id != null) { out.note_id = id(args.note_id); if (!out.note_id) return null; }
      return out;
    }
    case 'list_routines': {
      const out = {};
      if (args.status != null) {
        const s = str(args.status, 20);
        if (!['open', 'acked', 'done'].includes(s)) return null;
        out.status = s;
      }
      return out;
    }
    case 'list_approvals': {
      const out = {};
      if (args.status != null) {
        const s = str(args.status, 20);
        if (!['pending', 'approved', 'rejected', 'expired'].includes(s)) return null;
        out.status = s;
      }
      return out;
    }
    case 'create_task': {
      const title = str(args.title, 160);
      if (!title || sensitive(title)) return null;
      const out = { title };
      if (args.contact_id != null) { out.contact_id = id(args.contact_id); if (!out.contact_id) return null; }
      if (args.job_id != null) { out.job_id = id(args.job_id); if (!out.job_id) return null; }
      if (!out.contact_id && !out.job_id) out.internal = '1';
      if (args.due_date != null) { out.due_date = isoDate(args.due_date); if (!out.due_date) return null; }
      if (args.priority != null) {
        const p = str(args.priority, 20);
        if (!['low', 'normal', 'high'].includes(p)) return null;
        out.priority = p;
      }
      if (args.description != null) { out.description = str(args.description, 1000); if (!out.description) return null; }
      return out;
    }
    case 'create_job': {
      const address = str(args.address, 300);
      if (!address) return null;
      const out = { address };
      if (args.contact_id != null) { out.contact_id = id(args.contact_id); if (!out.contact_id) return null; }
      if (args.customer_name != null) { out.customer_name = str(args.customer_name, 200); if (!out.customer_name) return null; }
      if (!out.contact_id && !out.customer_name) return null;
      if (args.type != null) { out.type = str(args.type, 60); if (!out.type) return null; }
      if (args.description != null) { out.description = str(args.description, 1000); if (!out.description) return null; }
      return out;
    }
    case 'add_job_note': {
      const job_id = id(args.job_id), said = str(args.said, 2000);
      return job_id && said ? { job_id, said } : null;
    }
    case 'add_job_bid': {
      const job_id = id(args.job_id), label = str(args.label, 80);
      const amount = typeof args.amount === 'number' ? args.amount : NaN;
      return job_id && label && Number.isFinite(amount) && amount > 0 && amount <= 10000000 ? { job_id, label, amount } : null;
    }
    case 'create_payout': {
      const payee = str(args.payee, 200);
      const amount = typeof args.amount === 'number' ? args.amount : NaN;
      if (!payee || !Number.isFinite(amount) || amount <= 0 || amount > 10000000) return null;
      const amount_cents = Math.round(amount * 100);
      if (!Number.isSafeInteger(amount_cents) || amount_cents <= 0) return null;
      const out = { payee, amount_cents };
      if (args.method != null) {
        const m = str(args.method, 20);
        if (!['ach', 'check', 'card', 'wire', 'other'].includes(m)) return null;
        out.method = m;
      }
      if (args.due_date != null) { out.due_date = isoDate(args.due_date); if (!out.due_date) return null; }
      if (args.job_id != null) { out.job_id = id(args.job_id); if (!out.job_id) return null; }
      if (args.memo != null) { out.memo = str(args.memo, 400); if (!out.memo) return null; }
      return out;
    }
  }
  return null;
}

async function dispatch(auth, pid, session, name, rawArgs, briefState, allowedNames = null) {
  const refused = (label, error) => ({ chip: { kind: 'refused', label }, result: JSON.stringify({ error }) });
  if (allowedNames && !allowedNames.has(name)) return refused(name + ' refused: tool not active', 'unknown_tool');
  const args = validArgs(name, rawArgs);
  if (!args) return refused(name + ' refused: invalid arguments', 'invalid_arguments');
  const { runTool } = await import('../api/tools.js');
  const readBrief = async () => {
    const out = await runTool({ auth, toolkit: 'harness', slug: 'brief', args: { project: pid, session } });
    if (out.status === 200 && out.body?.brief_receipt) briefState.receipt = out.body.brief_receipt;
    return out;
  };
  if (name === 'brief') {
    const out = await readBrief();
    if (out.status !== 200) return refused('Brief unavailable', out.body?.error || 'brief_unavailable');
    return { chip: { kind: 'read', label: 'Read the brief' },
      result: JSON.stringify({ brief: out.body?.brief?.snapshot ?? {} }).slice(0, 4000) };
  }
  if (READ_CHAT_TOOLS.has(name)) {
    const [toolkit, slug] = CHAT_TOOL_BINDING[name].key.split('/');
    const out = await runTool({ auth, toolkit, slug, args: { project: pid, session, ...args, run: false } });
    if (out.status !== 200 || out.body?.state === 'error') {
      return refused(`${name} refused (${out.body?.error || out.body?.code || out.status})`, out.body?.error || out.body?.code || 'read_failed');
    }
    if (name === 'search_brain') {
      const results = (out.body?.results || []).slice(0, 6);
      return { chip: { kind: 'read', label: `Searched Brain ("${args.query}", ${results.length} hits)` },
        result: JSON.stringify({ query: args.query, results }).slice(0, 3500) };
    }
    if (name === 'list_sops') {
      const sops = (out.body?.sops || []).slice(0, 25).map(({ slug: s, title, description, load_count }) => ({ slug: s, title, description, load_count }));
      return { chip: { kind: 'read', label: `Listed SOP binder (${sops.length})` },
        result: JSON.stringify({ sops }).slice(0, 3500) };
    }
    if (name === 'read_sop') {
      if (!out.body?.sop) return refused(`SOP "${args.slug}" not found`, 'not_found');
      return { chip: { kind: 'read', label: `Read SOP "${args.slug}"` },
        result: JSON.stringify({ sop: out.body.sop, references: out.body.references || [] }).slice(0, 3500) };
    }
    if (name === 'list_memory') {
      const notes = (out.body?.notes || []).slice(0, 20);
      return { chip: { kind: 'read', label: `Listed working memory (${notes.length})` },
        result: JSON.stringify({ notes }).slice(0, 3500) };
    }
    if (name === 'list_routines') {
      const findings = (out.body?.findings || []).slice(0, 15);
      return { chip: { kind: 'read', label: `Read routines inbox (${findings.length} findings)` },
        result: JSON.stringify({ counts: out.body?.counts || {}, findings, preflight: out.body?.preflight?.summary || null }).slice(0, 3500) };
    }
    if (name === 'run_detectors') {
      const findings = (out.body?.findings || []).slice(0, 20);
      return { chip: { kind: 'read', label: `Ran detectors (${findings.length} findings)` },
        result: JSON.stringify({ thresholds: out.body?.thresholds || {}, by_detector: out.body?.by_detector || {}, findings }).slice(0, 3500) };
    }
    const approvals = (out.body?.approvals || []).slice(0, 20).map(({ id: aid, status, tool, action: act, decision_facts, expires_at }) => ({ id: aid, status, tool, action: act, decision_facts, expires_at }));
    return { chip: { kind: 'read', label: `Read approval queue (${approvals.length})` },
      result: JSON.stringify({ approvals }).slice(0, 3500) };
  }

  // Brief-receipt-first, enforced here as well as in dispatch: a write never
  // leaves this loop without a fresh receipt for this key, project, session.
  if (!briefState.receipt) {
    const out = await readBrief();
    if (!briefState.receipt) return refused('Brief unavailable', out.body?.error || 'brief_unavailable');
  }
  const writeMap = {
    propose_sop: ['harness', 'sop-propose', 'propose'],
    save_memory: ['harness', 'memory-update', null],
    create_task: ['crm', 'tasks', 'create'],
    create_job: ['field', 'board', 'create'],
    add_job_note: ['field', 'job', 'add-note'],
    add_job_bid: ['field', 'job', 'add-bid'],
    create_payout: ['harness', 'payouts', 'create'],
  };
  const [toolkit, slug, action] = writeMap[name];
  const out = await runTool({
    auth, toolkit, slug,
    args: {
      project: pid, session,
      ...(toolkit === 'harness' ? args : {}),
      params: args,
      run: true,
      ...(action ? { action } : {}),
      brief_receipt: briefState.receipt,
    },
  });
  if (out.status === 202 || out.body?.state === 'queued') {
    const aid = out.body?.approval_id ?? null;
    return { chip: { kind: 'queued', label: `Queued for owner approval (#${aid}) — not executed` },
      result: JSON.stringify({ queued: true, approval_id: aid, error: 'owner_approval_required' }) };
  }
  if (out.status !== 200 || out.body?.state === 'error') {
    return refused(`${name} refused (${out.body?.error || out.body?.code || out.status})`, out.body?.error || out.body?.code || 'dispatch_failed');
  }
  if (name === 'save_memory') {
    const n = out.body?.note || {};
    return { chip: { kind: 'done', label: `Working note #${n.id} saved` },
      result: JSON.stringify({ note_id: n.id ?? null, title: n.title ?? null, revision: n.revision ?? null }) };
  }
  if (name === 'create_task') {
    const r = out.body?.result || {};
    return { chip: { kind: 'done', label: `Task #${r.id} created` },
      result: JSON.stringify({ task_id: r.id ?? null, title: args.title }) };
  }
  const r = out.body?.result || {};
  if (name === 'create_job') return { chip: { kind: 'done', label: `Job #${r.id} created` },
    result: JSON.stringify({ job_id: r.id ?? null, job_code: r.job_code ?? null, status: r.status ?? null }) };
  if (name === 'add_job_note') return { chip: { kind: 'done', label: `Note added to job #${args.job_id}` },
    result: JSON.stringify({ note_id: r.id ?? null, job_id: args.job_id }) };
  return { chip: { kind: 'done', label: `Draft bid "${args.label}" ($${args.amount}) added to job #${args.job_id}` },
    result: JSON.stringify({ bid_id: r.id ?? null, job_id: args.job_id }) };
}

// ---------------------------------------------------------------- the turn
function sanitizeTranscript(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value.slice(-8)) {
    if (!entry || !['user', 'assistant'].includes(entry.role) || typeof entry.text !== 'string') return [];
    const text = entry.text.trim().slice(0, 2000);
    if (!text || sensitive(text)) return [];
    out.push({ role: entry.role, text });
  }
  return out;
}

export async function runChatTurn(auth, pid, input = {}, fetchImpl = fetch) {
  const scope = await ownerScope(auth, pid);
  const [ws, project, uid] = scope;
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  if (!message || message.length > 2000 || sensitive(message)) fail('invalid_message');
  const prior = sanitizeTranscript(input.transcript);
  const link = await one(`SELECT credential, provider, model, api_key_id, user_id FROM harness_goal_connections
    WHERE workspace_id=? AND project_id=?`, [ws, project]);
  if (!link?.credential || Number(link.user_id) !== uid) fail('not_connected');
  const kid = Number(link.api_key_id);
  const workerAuth = await checkWorkerAccess(ws, { kind: 'api-key', user_id: uid, api_key_id: kid, role_id: null }, STEPS);
  if (workerAuth.user.role !== 'owner' || Number(workerAuth.apiKey.is_master) || !(Number(workerAuth.apiKey.max_spend_usd_month) > 0)) fail('authority_revoked');
  await assertHarnessActive({ workspaceId: ws, projectId: project, apiKeyId: kid, tool: 'harness/brief', startedAt: new Date() });
  await audit(scope, 'intent', 'turn', kid);
  const tools = activeChatTools(workerAuth.apiKey.scopes);
  const allowedNames = new Set(tools.map((t) => t.name));
  const model = { provider: link.provider, model: link.model };
  const estimateUsd = MAX_ROUNDS * plannerCostUsd({ ...model, usage: { input: MAX_BODY + OVERHEAD, output: MAX_OUTPUT } });
  let reservation = null, called = false, settled = false, spentUsd = 0, dispatches = 0;
  const outcomes = [];
  try {
    const vault = binding(ws, project, kid, link.model);
    const { plaintext: apiKey } = decryptTenantSecret({ ...vault, keyring: { goal1: vault.keyBuf }, envelope: link.credential });
    reservation = await reserveSpend({ workspaceId: ws, provider: link.provider, endpoint: 'harness/chat',
      estimateUsd, apiKeyId: kid, idempotencyKey: 'chat-' + project + '-' + crypto.randomUUID() });
    const history = [...prior.map(t => ({ role: t.role, text: t.text })), { role: 'user', text: message }];
    const briefState = { receipt: null };
    const session = 'chat-' + crypto.randomUUID();
    let finalText = '';
    for (let round = 0; round < MAX_ROUNDS; round++) {
      called = true;
      const res = await callModel({ ...model, apiKey, history, tools }, fetchImpl);
      spentUsd += plannerCostUsd({ ...model, usage: res.usage });
      if (res.text) history.push({ role: 'assistant', text: res.text });
      if (!res.calls.length) { finalText = res.text || ''; break; }
      history.push({ calls: res.calls });
      const results = [];
      for (const call of res.calls) {
        dispatches++;
        const out = await dispatch(workerAuth, project, session, call.name, call.args, briefState, allowedNames);
        outcomes.push(out.chip);
        results.push({ id: call.id, name: call.name, result: out.result });
      }
      history.push({ results });
      if (round === MAX_ROUNDS - 1 && !finalText) {
        finalText = res.text || 'Step limit reached for one turn. What was done is listed below; send a follow-up to continue.';
      }
    }
    await settleSpend(reservation.id, { actualUsd: spentUsd });
    settled = true;
    if (apiKey && finalText.includes(apiKey)) finalText = 'Done. The outcomes are listed below.';
    await audit(scope, dispatches ? 'written' : 'read', 'turn', kid,
      { callCount: dispatches, costUsd: spentUsd, response: { outcomes: outcomes.map(o => o.label) } });
    return { transcript: [...prior, { role: 'user', text: message }, { role: 'assistant', text: finalText }].slice(-12),
      outcomes, costUsd: spentUsd, model: link.model };
  } catch (e) {
    if (reservation && !settled) {
      if (!called) await releaseSpend(reservation.id, { reason: 'Chat model never started' });
      else if (spentUsd > 0) await settleSpend(reservation.id, { actualUsd: spentUsd }).catch(() => markSpendUncertain(reservation.id));
      else await markSpendUncertain(reservation.id);
    }
    throw e;
  }
}
