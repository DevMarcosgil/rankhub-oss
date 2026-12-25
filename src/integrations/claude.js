// Anthropic Messages API client (raw HTTP, no SDK dependency). One entry point:
//   complete({ system, user, maxTokens }) -> { text, usage, model, stopReason }
// Every caller must check isConfigured() first and render state 'needs' with
// needsClaude() when the key is missing. Nothing here ever fabricates output.
import { config, aiPrices, aiCacheRates } from '../config.js';
import crypto from 'node:crypto';
import { currentContext } from '../context.js';
import { reserveSpend, settleSpend, markSpendUncertain } from '../budgets.js';

const API = 'https://api.anthropic.com/v1/messages';
const VERSION = '2023-06-01';

// Standing brand rules (OUTPUT.md): appended to every system prompt so no generated
// text for Acme Roofing, Acme Property Group or any client brand breaks them.
export const BRAND_RULES = [
  'Content rules that override everything else:',
  '- No profanity of any kind, not mild, not implied, not censored.',
  '- No religion: never reference faith, scripture, church or belief.',
  '- No politics: no candidates, parties, elections or hot-button issues.',
  '- No obscenity, innuendo or crude humour.',
  '- Neutral, professional, welcoming to everyone.',
  '- Never invent a statistic, price, award, credential, review or case study. If a fact is not in the input, leave it out.',
].join('\n');

export class ClaudeError extends Error {
  constructor(message, extra = {}) {
    super(message);
    Object.assign(this, extra);
  }
}

export function isConfigured() {
  return !!config.anthropicKey;
}

// The view-model `needs` block shown by every tool that wants Claude but has no key.
export function needsClaude() {
  return {
    what: 'Claude API key',
    envVar: 'ANTHROPIC_API_KEY',
    how: 'Add ANTHROPIC_API_KEY to the environment (or .env) and restart. Drafts are never faked while the key is missing.',
  };
}

// ---- prompt caching (2026-11-26) ----
const EPHEMERAL = Object.freeze({ type: 'ephemeral' }); // 5-minute lifetime, refreshed free on every read
const hasOwnBreakpoint = (body) => !!body.cache_control || JSON.stringify([body.system, body.tools, body.messages]).includes('"cache_control"');

/**
 * withPromptCache(body) -> a copy of the request body with cache breakpoints (the input is never mutated).
 *  - The system prompt is the stable prefix of every call, so it carries a breakpoint, but only when it is long enough
 *    to reach the model's minimum (3 bytes per token, a low guess so a borderline prompt is still marked).
 *  - A conversation that already has a reply in it (a tool loop) also gets the top-level field, which puts a second
 *    breakpoint on the last block and moves it forward each round. A single-turn call does not: its last block is
 *    the user message, which changes every call, so a write there would be paid for and never read.
 *  - A body that already sets cache_control anywhere is returned as it came.
 */
export function withPromptCache(body) {
  if (!body || hasOwnBreakpoint(body)) return body;
  const out = { ...body };
  const { minTokens } = aiCacheRates(body.model);
  if (typeof body.system === 'string' && Buffer.byteLength(body.system, 'utf8') >= minTokens * 3) {
    out.system = [{ type: 'text', text: body.system, cache_control: EPHEMERAL }];
  }
  if (Array.isArray(body.messages) && body.messages.length > 1) out.cache_control = EPHEMERAL;
  return out;
}

/**
 * billableInputTokens(usage, model) -> input tokens at the base input price that cost the same as this reply's
 * uncached input + cache writes + cache reads, rounded up. Every cost formula in the app is input x rate, so this one
 * number keeps them all exact. null when the reply carries no input count.
 */
export function billableInputTokens(usage, model) {
  if (!Number.isFinite(usage?.input_tokens)) return null;
  const r = aiCacheRates(model);
  const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  const write1h = n(usage.cache_creation?.ephemeral_1h_input_tokens);
  const write5m = Math.max(0, n(usage.cache_creation_input_tokens) - write1h);
  // toFixed first: 1000 x 0.05 must not land a hair over 50 and round up a whole token.
  return Math.ceil(Number((usage.input_tokens + write5m * r.write + write1h * r.write1h + n(usage.cache_read_input_tokens) * r.read).toFixed(6)));
}

/**
 * meteredAnthropicCall({ body, endpoint, estimatedInput, timeoutMs, fetch })
 * The one guarded, metered POST to the Messages API: run/workspace guards, price check, reserveSpend before,
 * settleSpend / markSpendUncertain after, HTTP error mapping. Returns the parsed JSON body of a 2xx reply.
 * complete() and the photo AI client (multi-turn / vision / tools) both go through it.
 */
export async function meteredAnthropicCall({ body, endpoint, estimatedInput, timeoutMs = 90000, fetch: fetchImpl = globalThis.fetch } = {}) {
  const scope = currentContext();
  if (scope.allowPaid === false) throw new ClaudeError('AI runs require an explicit Run action.', { code: 'run_required' });
  if (config.isProd() && (!scope.workspaceId || scope.allowPaid !== true)) throw new ClaudeError('AI runs require an authorized workspace action.', { code: 'workspace_required' });
  const prices = aiPrices(body.model); // r9: per-model defaults in src/config.js, env overrides
  const inputRate = prices ? prices.input : NaN;
  const outputRate = prices ? prices.output : NaN;
  const request = withPromptCache(body);
  let reservation;
  if (scope.workspaceId) {
    if (!(Number.isFinite(inputRate) && inputRate > 0 && Number.isFinite(outputRate) && outputRate > 0)) throw new ClaudeError('Set the current model input/output prices before enabling AI runs.', { code: 'pricing_required' });
    // A cache write can cost more than uncached input. Hold the maximum
    // write premium for the explicit TTL and settle using provider usage.
    const rates = aiCacheRates(body.model);
    const premium = config.aiWorkspaceCaps && hasOwnBreakpoint(request)
      ? (JSON.stringify(request).includes('"ttl":"1h"') ? rates.write1h : rates.write) : 1;
    const estimate = estimatedInput * inputRate * premium + body.max_tokens * outputRate;
    const estimateUsd = (config.aiWorkspaceCaps ? Math.ceil(estimate) : estimate) / 1e6;
    reservation = await reserveSpend({ workspaceId: scope.workspaceId, provider: 'anthropic', endpoint, estimateUsd,
      dedupeKey: crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex') });
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': config.anthropicKey, 'anthropic-version': VERSION },
      body: JSON.stringify(request),
      signal: ctrl.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    if (reservation) await markSpendUncertain(reservation.id, 'AI network failure; verify provider usage before retry');
    if (e.name === 'AbortError') throw new ClaudeError(`Claude timed out after ${timeoutMs} ms.`, { code: 'timeout' });
    throw new ClaudeError(`Claude request failed: ${e.message}`, { code: 'network' });
  }
  clearTimeout(timer);
  const json = await res.json().catch(() => ({}));
  // Cached tokens are not in input_tokens. Fold them in at their price so the ledger below and every caller's own
  // cost line stay right; the raw count stays in uncached_input_tokens beside the two cache_* fields.
  const billable = billableInputTokens(json.usage, body.model);
  if (billable != null && billable !== json.usage.input_tokens) {
    json.usage.uncached_input_tokens = json.usage.input_tokens;
    json.usage.input_tokens = billable;
  }
  if (reservation) {
    if (config.aiWorkspaceCaps && res.ok && (!Number.isSafeInteger(json.usage?.input_tokens) ||
        !Number.isSafeInteger(json.usage?.output_tokens) || json.usage.input_tokens < 0 || json.usage.output_tokens < 0 ||
        json.usage.input_tokens + json.usage.output_tokens === 0)) {
      await markSpendUncertain(reservation.id, 'Provider did not return valid token usage');
      throw new ClaudeError('Provider usage is unconfirmed.', { code: 'usage_unconfirmed' });
    }
    if (res.ok && Number.isFinite(json.usage?.input_tokens) && Number.isFinite(json.usage?.output_tokens)) {
      await settleSpend(reservation.id, { actualUsd: (json.usage.input_tokens * inputRate + json.usage.output_tokens * outputRate) / 1e6 });
    } else {
      await markSpendUncertain(reservation.id, `AI HTTP ${res.status}; usage unconfirmed`);
    }
  }
  if (!res.ok) {
    const msg = json?.error?.message || `HTTP ${res.status}`;
    throw new ClaudeError(`Claude API ${res.status}: ${msg}`, { code: res.status, retryable: res.status === 429 || res.status >= 500 });
  }
  return json;
}

/**
 * complete({ system, user, maxTokens = 4000, timeoutMs = 90000, fetch })
 * Single-turn text completion. `fetch` is injectable for tests.
 */
export async function complete({ system = '', user, maxTokens = 4000, timeoutMs = 90000, fetch: fetchImpl = globalThis.fetch } = {}) {
  if (!isConfigured()) throw new ClaudeError('Claude is not configured (ANTHROPIC_API_KEY).', { code: 'needs_credentials' });
  if (!user || !String(user).trim()) throw new ClaudeError('Empty prompt.');
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 32000) throw new ClaudeError('Output limit must be between 1 and 32,000 tokens.');
  if (Buffer.byteLength(String(user) + String(system), 'utf8') > 1000000) throw new ClaudeError('Prompt exceeds the one-megabyte limit.');
  const body = {
    model: config.anthropicModel,
    max_tokens: maxTokens,
    system: `${system}\n\n${BRAND_RULES}`.trim(),
    messages: [{ role: 'user', content: String(user) }],
  };
  const json = await meteredAnthropicCall({ body, endpoint: `ai/${config.anthropicModel}`, estimatedInput: Buffer.byteLength(body.system + String(user), 'utf8') + 1024, timeoutMs, fetch: fetchImpl });
  if (json.stop_reason === 'refusal') throw new ClaudeError('Claude declined this request.', { code: 'refusal', category: json.stop_details?.category || null });
  const text = (json.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
  return {
    text,
    usage: { input: json.usage?.input_tokens ?? null, output: json.usage?.output_tokens ?? null },
    model: json.model || config.anthropicModel,
    stopReason: json.stop_reason || null,
    truncated: json.stop_reason === 'max_tokens',
  };
}

/**
 * completeWithTools({ system, messages, tools, maxTokens = 1024, timeoutMs = 90000, fetch, endpoint })
 * One multi-turn Messages API call with tool definitions (Field chat, 2026-10-05). Same guards, price check and
 * spend ledger as complete() (meteredAnthropicCall), model from config. The caller runs the tool loop; nothing
 * here executes a tool. Returns { content, text, toolUses[{ id, name, input }], usage, model, stopReason }.
 */
export async function completeWithTools({ system = '', messages, tools = [], toolChoice, maxTokens = 1024, timeoutMs = 90000, fetch: fetchImpl = globalThis.fetch, endpoint } = {}) {
  if (!isConfigured()) throw new ClaudeError('Claude is not configured (ANTHROPIC_API_KEY).', { code: 'needs_credentials' });
  if (!Array.isArray(messages) || !messages.length) throw new ClaudeError('Empty prompt.');
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 32000) throw new ClaudeError('Output limit must be between 1 and 32,000 tokens.');
  const body = { model: config.anthropicModel, max_tokens: maxTokens, system: `${system}\n\n${BRAND_RULES}`.trim(), messages };
  if (tools.length) body.tools = tools;
  // toolChoice 'none' turns tools off for this one request. The tools list stays as it was sent before: it is the
  // start of the prompt, so changing it would miss the cache and break the model's earlier thinking (prefix check).
  if (tools.length && toolChoice === 'none') body.tool_choice = { type: 'none' };
  const size = Buffer.byteLength(JSON.stringify(body), 'utf8');
  if (size > 1000000) throw new ClaudeError('Prompt exceeds the one-megabyte limit.');
  const json = await meteredAnthropicCall({ body, endpoint: endpoint || `ai/${config.anthropicModel}/tools`, estimatedInput: size + 1024, timeoutMs, fetch: fetchImpl });
  if (json.stop_reason === 'refusal') throw new ClaudeError('Claude declined this request.', { code: 'refusal', category: json.stop_details?.category || null });
  const content = Array.isArray(json.content) ? json.content : [];
  return {
    content,
    text: content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim(),
    toolUses: content.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, input: b.input && typeof b.input === 'object' ? b.input : {} })),
    usage: { input: json.usage?.input_tokens ?? null, output: json.usage?.output_tokens ?? null },
    model: json.model || config.anthropicModel,
    stopReason: json.stop_reason || null,
  };
}

// Pulls a JSON object or array out of a model reply that may wrap it in prose or a code fence.
export function parseJsonLoose(text) {
  if (!text) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const candidates = [fenced?.[1], text];
  for (const c of candidates) {
    if (!c) continue;
    const start = Math.min(...['{', '['].map((ch) => { const i = c.indexOf(ch); return i < 0 ? Infinity : i; }));
    if (!Number.isFinite(start)) continue;
    const end = Math.max(c.lastIndexOf('}'), c.lastIndexOf(']'));
    if (end <= start) continue;
    try { return JSON.parse(c.slice(start, end + 1)); } catch { /* try next */ }
  }
  return null;
}
