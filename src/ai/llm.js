// AI Employee: the one door to a language model, with the workspace switch, plan cap and per-feature usage metering.
//
//   runLlm(scope, { feature, system, user })        one text completion
//   runToolLoop(scope, { feature, system, user, tools })   a short tool-using run (Claude only)
//
// Underneath, Anthropic goes through src/integrations/claude.js (which already applies the standing brand rules to every
// system prompt, the run/workspace guard and the spend ledger in src/budgets.js). OpenAI, Gemini and Mistral are small
// fetch adapters behind the same door and the same ledger. Tests replace `aiDeps`; they never call a real model.
// Nothing here sends a message or posts anything: callers get text back and decide.
import { config, aiPrices } from '../config.js';
import { q, one } from '../db.js';
import { withFlags } from '../context.js';
import { fail } from '../crm/store.js';
import * as claude from '../integrations/claude.js';
import { reserveSpend, settleSpend, markSpendUncertain } from '../budgets.js';
import { RATES } from '../integrations/llm-direct.js';
import { brandHits, costMicro, microToCents, withMarkup } from './text.js';

export const PLANS = ['pay_per_use', 'capped', 'unlimited'];
export const PLAN_LABELS = { pay_per_use: 'Pay per use', capped: 'Monthly cap (Growth)', unlimited: 'No RankHub cap (Unlimited)' };
export const PROVIDER_LIST = ['anthropic', 'openai', 'gemini', 'mistral'];
export const PROVIDER_LABELS = { anthropic: 'Claude (Anthropic)', openai: 'OpenAI', gemini: 'Google Gemini', mistral: 'Mistral' };
export const PROVIDER_ENV = { anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', gemini: 'GEMINI_API_KEY', mistral: 'MISTRAL_API_KEY' };
export const FEATURES = ['conversation', 'agent', 'studio', 'reviews', 'ask', 'workflow', 'knowledge', 'voice', 'dashboard', 'setup'];

// Test seam. Production values call the real clients.
export const aiDeps = {
  complete: (a) => claude.complete(a),
  completeWithTools: (a) => claude.completeWithTools(a),
  configured: () => claude.isConfigured(),
  // OpenAI, Gemini and Mistral. { provider, system, user, maxTokens, fetch } -> { text, usage:{input,output}, model }
  chat: (a) => chatOther(a),
  providerConfigured: (p) => (p === 'anthropic' ? aiDeps.configured() : !!process.env[PROVIDER_ENV[p]]),
};

// ---------- settings ----------
export const DEFAULT_SETTINGS = Object.freeze({ enabled: 0, plan: 'pay_per_use', monthly_cap_cents: null, rebill_markup_bp: 0, workflow_ai_enabled: 0, provider: 'anthropic' });
export async function aiSettings(workspaceId) {
  const r = await one('SELECT * FROM crm_ai_settings WHERE workspace_id=?', [workspaceId]);
  const s = { ...DEFAULT_SETTINGS, ...(r || {}) };
  return { enabled: Number(s.enabled) ? 1 : 0, plan: PLANS.includes(s.plan) ? s.plan : 'pay_per_use', monthly_cap_cents: s.monthly_cap_cents == null ? null : Number(s.monthly_cap_cents),
    rebill_markup_bp: Number(s.rebill_markup_bp) || 0, workflow_ai_enabled: Number(s.workflow_ai_enabled) ? 1 : 0, provider: PROVIDER_LIST.includes(s.provider) ? s.provider : 'anthropic', saved: !!r };
}
const flag = (v) => ['1', 'true', 'on', 1, true].includes(v) ? 1 : 0;
export async function saveAiSettings(scope, input) {
  const cur = await aiSettings(scope.workspaceId);
  const plan = input.plan === undefined ? cur.plan : (PLANS.includes(input.plan) ? input.plan : fail(400, 'Plan is pay_per_use, capped or unlimited'));
  let cap = cur.monthly_cap_cents;
  if (input.monthly_cap_dollars !== undefined && input.monthly_cap_dollars !== '') {
    const t = String(input.monthly_cap_dollars).trim();
    if (!/^\d{1,6}(\.\d{1,2})?$/.test(t)) fail(400, 'The monthly cap is a dollar amount such as 50 or 50.00');
    const [whole, fraction = ''] = t.split('.');
    cap = Number(whole) * 100 + Number(fraction.padEnd(2,'0'));
  } else if (input.monthly_cap_dollars === '') cap = null;
  if (plan === 'capped' && !(cap > 0)) fail(400, 'A capped plan needs a monthly cap above zero');
  let bp = cur.rebill_markup_bp;
  if (input.rebill_markup_percent !== undefined && input.rebill_markup_percent !== '') {
    const t = String(input.rebill_markup_percent).trim();
    if (!/^\d{1,4}(\.\d{1,2})?$/.test(t) || Number(t) > 1000) fail(400, 'Markup is a percent from 0 to 1000');
    bp = Math.round(Number(t) * 100);
  }
  const provider = input.provider === undefined ? cur.provider : (PROVIDER_LIST.includes(input.provider) ? input.provider : fail(400, `Provider is ${PROVIDER_LIST.join(', ')}`));
  const enabled = input.enabled === undefined ? cur.enabled : flag(input.enabled);
  const wf = input.workflow_ai_enabled === undefined ? cur.workflow_ai_enabled : flag(input.workflow_ai_enabled);
  await q(`INSERT INTO crm_ai_settings (workspace_id, enabled, plan, monthly_cap_cents, rebill_markup_bp, workflow_ai_enabled, provider, updated_by) VALUES (?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE enabled=VALUES(enabled), plan=VALUES(plan), monthly_cap_cents=VALUES(monthly_cap_cents), rebill_markup_bp=VALUES(rebill_markup_bp), workflow_ai_enabled=VALUES(workflow_ai_enabled), provider=VALUES(provider), updated_by=VALUES(updated_by), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.workspaceId, enabled, plan, cap, bp, wf, provider, scope.userId ?? null]);
  return aiSettings(scope.workspaceId);
}

// ---------- usage ----------
export const monthStart = (month) => {
  const m = /^(\d{4})-(\d{2})$/.exec(String(month || ''));
  const d = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)) : (() => { const n = new Date(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1)); })();
  if (Number.isNaN(d.getTime())) fail(400, 'Month is YYYY-MM');
  return d;
};
const monthEnd = (start) => new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
export async function monthUsage(workspaceId, month) {
  const from = monthStart(month); const to = monthEnd(from);
  const r = await one("SELECT COUNT(*) AS calls, COALESCE(SUM(input_tokens),0) AS input_tokens, COALESCE(SUM(output_tokens),0) AS output_tokens, COALESCE(SUM(cost_micro),0) AS cost_micro FROM crm_ai_usage WHERE workspace_id=? AND created_at>=? AND created_at<? AND status='ok'", [workspaceId, from, to]);
  return { month: from.toISOString().slice(0, 7), calls: Number(r.calls), input_tokens: Number(r.input_tokens), output_tokens: Number(r.output_tokens), cost_micro: Number(r.cost_micro) };
}
export async function usageReport(scope, month) {
  const from = monthStart(month); const to = monthEnd(from);
  const W = scope.workspaceId;
  const total = await monthUsage(W, month);
  const byFeature = await q("SELECT feature, COUNT(*) AS calls, COALESCE(SUM(input_tokens),0) AS input_tokens, COALESCE(SUM(output_tokens),0) AS output_tokens, COALESCE(SUM(cost_micro),0) AS cost_micro FROM crm_ai_usage WHERE workspace_id=? AND created_at>=? AND created_at<? AND status='ok' GROUP BY feature ORDER BY cost_micro DESC", [W, from, to]);
  const failed = await one("SELECT COUNT(*) AS n FROM crm_ai_usage WHERE workspace_id=? AND created_at>=? AND created_at<? AND status<>'ok'", [W, from, to]);
  const settings = await aiSettings(W);
  const byProject = await q(`SELECT u.project_id, p.name AS project_name, COUNT(*) AS calls, COALESCE(SUM(u.input_tokens),0) AS input_tokens, COALESCE(SUM(u.output_tokens),0) AS output_tokens, COALESCE(SUM(u.cost_micro),0) AS cost_micro
    FROM crm_ai_usage u LEFT JOIN projects p ON p.id=u.project_id AND p.workspace_id=u.workspace_id WHERE u.workspace_id=? AND u.created_at>=? AND u.created_at<? AND u.status='ok' GROUP BY u.project_id, p.name ORDER BY cost_micro DESC`, [W, from, to]);
  const n = (r) => ({ ...r, calls: Number(r.calls), input_tokens: Number(r.input_tokens), output_tokens: Number(r.output_tokens), cost_micro: Number(r.cost_micro) });
  return {
    ...total, failed: Number(failed.n), settings,
    cap_cents: settings.plan === 'capped' ? settings.monthly_cap_cents : null,
    cap_used_pct: settings.plan === 'capped' && settings.monthly_cap_cents ? Math.min(100, Math.round((microToCents(total.cost_micro) / settings.monthly_cap_cents) * 1000) / 10) : null,
    byFeature: byFeature.map(n),
    // Rebilling statement: each project's metered cost plus the workspace markup. Nothing is charged by RankHub.
    statement: byProject.map((r) => ({ ...n(r), project_id: r.project_id, project_name: r.project_name || '(no project)', billable_micro: withMarkup(r.cost_micro, settings.rebill_markup_bp), billable_cents: microToCents(withMarkup(r.cost_micro, settings.rebill_markup_bp)) })),
  };
}
export async function recordUsage(scope, { feature, provider = 'anthropic', model = '', input = 0, output = 0, costMicro: cost = 0, status = 'ok', ref = '', reservationId = null }) {
  const usage = await q('INSERT INTO crm_ai_usage (workspace_id, project_id, feature, provider, model, input_tokens, output_tokens, cost_micro, status, ref) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId ?? null, String(feature).slice(0, 24), provider, String(model || '').slice(0, 60), Math.max(0, Math.floor(Number(input) || 0)), Math.max(0, Math.floor(Number(output) || 0)), Math.max(0, Math.round(Number(cost) || 0)), status, String(ref || '').slice(0, 60)]);
  // Until the link is written the reservation still holds budget, even if
  // the process stops immediately after the provider responds.
  if (reservationId) await q('UPDATE spend_reservations SET crm_ai_usage_id=? WHERE workspace_id=? AND id=? AND crm_ai_usage_id=0',
    [usage.insertId, scope.workspaceId, reservationId]);
}

// ---------- the guard in front of every call ----------
export async function gate(scope, { needsTools = false, provider } = {}) {
  const st = await aiSettings(scope.workspaceId);
  if (provider) { if (!PROVIDER_LIST.includes(provider)) fail(400, 'Unknown model vendor'); st.provider = provider; }
  if (!st.enabled) fail(409, 'AI Employee is off for this workspace. An owner or admin turns it on under AI Employee > Plan and usage.');
  if (!aiDeps.providerConfigured(st.provider)) fail(503, `${PROVIDER_LABELS[st.provider]} is not connected: ${PROVIDER_ENV[st.provider]} is not set on the server. Nothing was generated.`);
  if (config.aiWorkspaceCaps && scope.projectId != null &&
      !await one('SELECT id FROM projects WHERE workspace_id=? AND id=?',[scope.workspaceId,scope.projectId])) {
    fail(403, 'This project is outside the current workspace.');
  }
  if (st.plan === 'capped') {
    const used = await monthUsage(scope.workspaceId);
    // The existing early check is advisory. Every provider turn reserves
    // under the budget locks before transport, including tools and retries.
    const reached = config.aiWorkspaceCaps ? used.cost_micro >= (st.monthly_cap_cents || 0) * 10000
      : microToCents(used.cost_micro) >= (st.monthly_cap_cents || 0);
    if (reached) fail(402, `The monthly AI cap of $${((st.monthly_cap_cents || 0) / 100).toFixed(2)} is reached. It resets on the first of the month, or an owner can raise it under Plan and usage.`);
  }
  return { ...st, toolsOk: !needsTools || st.provider === 'anthropic' };
}
const priceOf = (provider, model) => {
  if (provider === 'anthropic') return aiPrices(model);
  if (provider === 'openai') return { input: RATES.chatgpt.inPerM, output: RATES.chatgpt.outPerM };
  if (provider === 'gemini') return { input: RATES.gemini.inPerM, output: RATES.gemini.outPerM };
  const i = Number(process.env.MISTRAL_INPUT_USD_PER_MILLION); const o = Number(process.env.MISTRAL_OUTPUT_USD_PER_MILLION);
  return i > 0 && o > 0 ? { input: i, output: o } : null;
};
function handleCap(error) {
  if (config.aiWorkspaceCaps && ['ai_cap_reached','cap_reached','global_cap_reached','key_cap_reached'].includes(error.code)) {
    fail(402, error.message);
  }
}
const capError = e => ['cap_reached', 'global_cap_reached'].includes(e.code);
const errMsg = (e) => String(e?.message || e).slice(0, 200);

/**
 * runLlm(scope, { feature, system, user, maxTokens, brandFacing, ref })
 * -> { text, held: [{kind,word}], usage:{input,output}, model, provider, costMicro }
 * brandFacing: the text may reach a customer, so the brand word lists are checked; a hit comes back in `held` (the caller
 * must not use the text).
 */
export async function runLlm(scope, { feature, system = '', user, maxTokens = 800, brandFacing = false, ref = '', fetch: fetchImpl, provider: forced, timeoutMs } = {}) {
  if (!user || !String(user).trim()) fail(400, 'Nothing to ask the model');
  const st = await gate(scope, { provider: forced });
  const employeeReservation = { workspaceId: scope.workspaceId };
  let res;
  try {
    res = await withFlags({ workspaceId: scope.workspaceId, allowPaid: true, employeeReservation }, () => (st.provider === 'anthropic'
      ? aiDeps.complete({ system, user: String(user), maxTokens, ...(timeoutMs ? { timeoutMs } : {}), ...(fetchImpl ? { fetch: fetchImpl } : {}) })
      : aiDeps.chat({ provider: st.provider, system: `${system}\n\n${claude.BRAND_RULES}`.trim(), user: String(user), maxTokens, fetch: fetchImpl, workspaceId: scope.workspaceId })));
  } catch (e) {
    handleCap(e);
    await recordUsage(scope, { feature, provider: st.provider, status: capError(e) ? 'blocked' : 'error', ref }).catch(() => {});
    fail(capError(e) ? 402 : e.code === 'needs_credentials' ? 503 : e.code === 'run_required' || e.code === 'workspace_required' ? 403 : 502, `The model call failed: ${errMsg(e)}`);
  }
  const usage = { input: res.usage?.input ?? 0, output: res.usage?.output ?? 0 };
  const price = priceOf(st.provider, res.model);
  const cost = costMicro(usage.input, usage.output, price) ?? 0;
  await recordUsage(scope, { feature, provider: st.provider, model: res.model, input: usage.input, output: usage.output, costMicro: cost, ref, reservationId: employeeReservation.id });
  const text = String(res.text || '').trim();
  return { text, held: brandFacing ? brandHits(text) : [], usage, model: res.model, provider: st.provider, costMicro: cost };
}

/**
 * runToolLoop(scope, { feature, system, user, tools:[{name, description, input_schema, run(input)}], maxSteps })
 * Claude only. Each tool call is run by US from the fixed list the caller passes; the model cannot reach anything else.
 */
export async function runToolLoop(scope, { feature, system = '', user, tools = [], maxSteps: wanted = 4, maxTokens = 900, ref = '' } = {}) {
  const maxSteps = Math.max(1, Math.min(8, Math.floor(Number(wanted)) || 4));
  if (!user || !String(user).trim()) fail(400, 'Nothing to ask the model');
  const st = await gate(scope, { needsTools: tools.length > 0 });
  if (tools.length && !st.toolsOk) {
    const r = await runLlm(scope, { feature, system, user, maxTokens, ref });
    return { text: r.text, steps: [], usage: r.usage, toolsUsed: false, note: 'Tools need the Claude provider; answered without them.', stopped: 'done' };
  }
  const defs = tools.map(({ name, description, input_schema }) => ({ name, description, input_schema }));
  const messages = [{ role: 'user', content: String(user) }];
  const steps = []; const total = { input: 0, output: 0 };
  let text = ''; let stopped = 'max_steps';
  for (let i = 0; i < maxSteps + 1; i++) {
    const employeeReservation = { workspaceId: scope.workspaceId };
    let res;
    try {
      res = await withFlags({ workspaceId: scope.workspaceId, allowPaid: true, employeeReservation }, () => aiDeps.completeWithTools({ system, messages, tools: defs, ...(i > maxSteps - 1 ? { toolChoice: 'none' } : {}), maxTokens, endpoint: `ai/${feature}/tools` }));
    } catch (e) {
      handleCap(e);
      await recordUsage(scope, { feature, provider: 'anthropic', status: capError(e) ? 'blocked' : 'error', ref }).catch(() => {});
      fail(capError(e) ? 402 : e.code === 'needs_credentials' ? 503 : 502, `The model call failed: ${errMsg(e)}`);
    }
    const u = { input: res.usage?.input ?? 0, output: res.usage?.output ?? 0 };
    total.input += u.input; total.output += u.output;
    await recordUsage(scope, { feature, provider: 'anthropic', model: res.model, input: u.input, output: u.output, costMicro: costMicro(u.input, u.output, priceOf('anthropic', res.model)) ?? 0, ref, reservationId: employeeReservation.id });
    text = String(res.text || '').trim();
    if (!res.toolUses?.length) { stopped = 'done'; break; }
    if (i >= maxSteps) break;
    messages.push({ role: 'assistant', content: res.content });
    const results = [];
    for (const tu of res.toolUses) {
      const tool = tools.find((t) => t.name === tu.name);
      let out; let isError = false;
      if (!tool) { out = `Unknown tool ${String(tu.name).slice(0, 40)}`; isError = true; }
      else {
        try { const v = await tool.run(tu.input || {}); out = typeof v === 'string' ? v : JSON.stringify(v); }
        catch (e) { out = String(e.message || e).slice(0, 300); isError = true; }
      }
      out = String(out).slice(0, 6000);
      steps.push({ tool: tu.name, input: tu.input || {}, output: out.slice(0, 600), error: isError });
      results.push({ type: 'tool_result', tool_use_id: tu.id, content: out, ...(isError ? { is_error: true } : {}) });
    }
    messages.push({ role: 'user', content: results });
  }
  return { text, steps, usage: total, toolsUsed: true, stopped };
}

// ---------- OpenAI, Gemini, Mistral ----------
async function chatOther({ provider, system, user, maxTokens = 800, fetch: fetchImpl = globalThis.fetch, workspaceId }) {
  const key = process.env[PROVIDER_ENV[provider]];
  if (!key) throw Object.assign(new Error(`${PROVIDER_ENV[provider]} is not set`), { code: 'needs_credentials' });
  let url; let headers; let body; let model;
  if (provider === 'gemini') {
    model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
    url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    headers = { 'content-type': 'application/json', 'x-goog-api-key': key };
    body = { systemInstruction: system ? { parts: [{ text: system }] } : undefined, contents: [{ role: 'user', parts: [{ text: user }] }], generationConfig: { maxOutputTokens: maxTokens } };
  } else {
    const openai = provider === 'openai';
    model = openai ? (process.env.OPENAI_MODEL || 'gpt-4.1-mini') : (process.env.MISTRAL_MODEL || 'mistral-small-latest');
    url = openai ? 'https://api.openai.com/v1/chat/completions' : 'https://api.mistral.ai/v1/chat/completions';
    headers = { 'content-type': 'application/json', authorization: `Bearer ${key}` };
    body = { model, max_tokens: maxTokens, messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: user }] };
  }
  const price = priceOf(provider, model);
  if (!price) throw Object.assign(new Error(`Set ${provider.toUpperCase()}_INPUT_USD_PER_MILLION and ${provider.toUpperCase()}_OUTPUT_USD_PER_MILLION before using ${PROVIDER_LABELS[provider]}`), { code: 'pricing_required' });
  if (config.aiWorkspaceCaps && (!Number.isSafeInteger(maxTokens) || maxTokens<=0 ||
      (provider === 'openai' && model !== 'gpt-4.1-mini') || (provider === 'gemini' && model !== 'gemini-2.5-flash'))) {
    throw new Error('A bounded output and verified model rates are required.');
  }
  if (config.aiWorkspaceCaps && provider === 'gemini') body.generationConfig.thinkingConfig = { thinkingBudget:0 };
  const inputBound = Buffer.byteLength(JSON.stringify(body)) + (config.aiWorkspaceCaps ? 1024 : 0);
  const estimate = inputBound * price.input + maxTokens * price.output;
  const estUsd = (config.aiWorkspaceCaps ? Math.ceil(estimate) : estimate) / 1e6;
  const reservation = workspaceId ? await reserveSpend({ workspaceId, provider, endpoint: `ai/${model}`, estimateUsd: estUsd }) : null;
  let res;
  try { res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body) }); }
  catch (e) { if (reservation) await markSpendUncertain(reservation.id, 'AI network failure; verify provider usage before retry'); throw e; }
  const json = await res.json().catch(() => ({}));
  const inTok = provider === 'gemini' ? json.usageMetadata?.promptTokenCount : json.usage?.prompt_tokens;
  let outTok = provider === 'gemini' ? json.usageMetadata?.candidatesTokenCount : json.usage?.completion_tokens;
  if (config.aiWorkspaceCaps && provider === 'gemini' && Number.isFinite(outTok)) outTok += json.usageMetadata?.thoughtsTokenCount ?? 0;
  if (config.aiWorkspaceCaps && res.ok && (!Number.isSafeInteger(inTok) || !Number.isSafeInteger(outTok) || inTok < 0 || outTok < 0 || inTok + outTok === 0)) {
    if (reservation) await markSpendUncertain(reservation.id,'Provider did not return valid token usage');
    throw new Error('Provider usage is unconfirmed.');
  }
  if (reservation) {
    if (res.ok && Number.isFinite(inTok) && Number.isFinite(outTok)) await settleSpend(reservation.id, { actualUsd: (inTok * price.input + outTok * price.output) / 1e6 });
    else await markSpendUncertain(reservation.id, `AI HTTP ${res.status}; usage unconfirmed`);
  }
  if (!res.ok) throw new Error(`${PROVIDER_LABELS[provider]} ${res.status}: ${json.error?.message || JSON.stringify(json).slice(0, 160)}`);
  const text = provider === 'gemini' ? (json.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('\n') : (json.choices?.[0]?.message?.content || '');
  return { text, usage: { input: inTok ?? 0, output: outTok ?? 0 }, model: json.model || json.modelVersion || model };
}

// What the Plan page shows about the model vendor: connected or not, never the key.
export function providerStatus() {
  return PROVIDER_LIST.map((p) => ({ key: p, label: PROVIDER_LABELS[p], env: PROVIDER_ENV[p], connected: !!aiDeps.providerConfigured(p), priced: !!priceOf(p, p === 'anthropic' ? config.anthropicModel : '') }));
}
