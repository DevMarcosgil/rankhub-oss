// ai_run job: runs each active prompt of a project through the configured AI engines
// (DataForSEO AI Optimization llm_responses live for chatgpt / gemini / perplexity /
// claude; the Anthropic API directly for claude when DataForSEO is not configured)
// and stores one ai_runs row per (prompt, engine). Chunked: one call per step so a
// shared-hosting tick never runs past its budget.
import { registerJob, enqueue } from '../jobs.js';
import { q, one } from '../db.js';
import { makeClient, isConfigured as dfsConfigured } from '../data/dataforseo.js';
import { config, aiPrices } from '../config.js';
import { currentContext } from '../context.js';
import * as anthropicMin from '../integrations/anthropic-min.js';
import * as direct from '../integrations/llm-direct.js';

// Test hook: inject an http (DataForSEO) / anthropic fetch without touching config.
export const deps = { http: undefined, anthropicHttp: undefined, directHttp: undefined };

export const ENGINES = {
  chatgpt: { label: 'ChatGPT', endpoint: 'ai_optimization/chat_gpt/llm_responses/live', model: 'gpt-4.1-mini' },
  gemini: { label: 'Gemini', endpoint: 'ai_optimization/gemini/llm_responses/live', model: 'gemini-2.5-flash' },
  perplexity: { label: 'Perplexity', endpoint: 'ai_optimization/perplexity/llm_responses/live', model: 'sonar' },
  claude: { label: 'Claude', endpoint: 'ai_optimization/claude/llm_responses/live', model: 'claude-sonnet-4-0' },
  // Batch C (E57, E58): what users actually see, not an API answer. Both are DataForSEO-only and opt-in: they are
  // never added to a prompt's engines by default (DEFAULT_ENGINE_KEYS), so no existing run gets more expensive.
  // Field names follow the vendor's docs, re-read 2026-10-17 (parsers below + fixtures from those pages' examples); neither
  // has been run live from this build. perRun = the vendor price pages read 2026-10-17: AI Mode live $0.004 per task,
  // ChatGPT LLM Scraper live $0.004 per result (the earlier 0.02 / 0.03 were our own estimates).
  ai_mode: { label: 'Google AI Mode', endpoint: 'serp/google/ai_mode/live/advanced', model: 'google-ai-mode', kind: 'serp', optIn: true, perRun: 0.004 },
  chatgpt_ui: { label: 'ChatGPT (as users see it)', endpoint: 'ai_optimization/chat_gpt/llm_scraper/live/advanced', model: 'chatgpt-scraper', kind: 'scraper', optIn: true, perRun: 0.004 },
  // ---- r12-seo ---- BQ-16: Grok (xAI) adapter. No xAI key exists and this build reads none (no new environment
  // variable; parked for Marcos as XAI_API_KEY), so the engine is listed as 'not configured', is never queued and
  // never calls anything. optIn keeps it out of DEFAULT_ENGINE_KEYS.
  grok: { label: 'Grok', endpoint: null, model: 'grok', kind: 'xai', optIn: true, adapter: 'xai', parked: 'XAI_API_KEY' },
};
// Engines a new prompt / local set / topic search uses when nobody picks: the four API engines only.
export const DEFAULT_ENGINE_KEYS = Object.keys(ENGINES).filter((k) => !ENGINES[k].optIn);

// Brand-content rule travels with every generation prompt (OUTPUT.md).
export const SYSTEM_MESSAGE = 'Answer as a neutral, professional assistant. Cite sources when you can. No profanity, no religious content, no political content.';

// Which engines can run right now and why not otherwise. A provider key of our own wins over
// DataForSEO (cheaper, and it is the real model); DataForSEO is the fallback for all four engines.
export function engineStatus() {
  const dfs = dfsConfigured();
  const out = {};
  for (const [k, e] of Object.entries(ENGINES)) {
    if (e.adapter === 'xai') { out[k] = { ok: false, state: 'not configured', needs: `${e.parked} (not configured; parked for the owner)` }; continue; } // ---- r12-seo ----
    if (e.optIn) { out[k] = dfs ? { ok: true, via: 'DataForSEO', model: e.model } : { ok: false, needs: 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD' }; continue; }
    if (config.aiWorkspaceCaps && direct.isConfigured(k)) {
      out[k] = { ok: false, direct: true, needs: direct.UNBOUNDED_SEARCH };
      continue;
    }
    if (config.aiWorkspaceCaps && k === 'claude' && anthropicMin.isConfigured() && !aiPrices(config.anthropicModel)) {
      out[k] = { ok: false, direct: true, needs: 'Set Claude input and output prices for the configured model.' };
      continue;
    }
    if (k === 'chatgpt' && direct.isConfigured('chatgpt')) out[k] = { ok: true, via: 'OpenAI API', model: direct.RATES.chatgpt.model(), direct: true };
    else if (k === 'gemini' && direct.isConfigured('gemini')) out[k] = { ok: true, via: 'Gemini API', model: direct.RATES.gemini.model(), direct: true };
    else if (k === 'claude' && anthropicMin.isConfigured()) out[k] = { ok: true, via: 'Anthropic API', model: config.anthropicModel, direct: true };
    else if (dfs) out[k] = { ok: true, via: 'DataForSEO', model: e.model };
    else out[k] = { ok: false, needs: k === 'chatgpt' ? 'OPENAI_API_KEY (or DATAFORSEO_LOGIN/PASSWORD)' : k === 'gemini' ? 'GEMINI_API_KEY (or DATAFORSEO_LOGIN/PASSWORD)' : k === 'claude' ? 'ANTHROPIC_API_KEY (or DATAFORSEO_LOGIN/PASSWORD)' : 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD' };
  }
  return out;
}

// Price quote for N runs of one engine, shown BEFORE the owner presses Run. Estimate, not a bill: the stored
// cost per run is what the provider reported (DataForSEO) or tokens x rate (direct).
export function quoteEngine(engine) {
  const st = engineStatus()[engine];
  if (!st?.ok) return null;
  if (config.aiWorkspaceCaps && st.direct && engine === 'claude') {
    const rates = aiPrices(st.model);
    return { per: Math.round(60 * rates.input + 700 * rates.output) / 1e6, basis: `Anthropic API: ~60 tokens in, ~700 out at configured rates for ${st.model}` };
  }
  if (st.direct) return { per: direct.quotePerRun(engine), basis: `${st.via}: ~60 tokens in, ~700 out at published rates${direct.RATES[engine].toolFee ? ` + search fee ${direct.RATES[engine].toolFee}` : ''}` };
  if (ENGINES[engine].optIn) return { per: ENGINES[engine].perRun, basis: `DataForSEO ${ENGINES[engine].endpoint} (estimate, not yet billed live; the first run stores the real cost)` };
  return { per: 0.02, basis: 'DataForSEO AI Optimization llm_responses list price' };
}

// Engines a caller (page form, MCP params.engines, add-prompt form) asked for -> { engines, rejected }. Accepts a
// string ("a,b"), an array or nothing. An engine is accepted only when it exists in ENGINES (so Grok, which is
// parked, is never accepted for a run). With { runnable: true } it must also be runnable now (status ok).
export function pickEngines(requested, { runnable = false } = {}) {
  const asked = [].concat(requested ?? []).flatMap((v) => String(v).split(',')).map((s) => s.trim()).filter(Boolean);
  const status = runnable ? engineStatus() : null;
  const engines = [];
  const rejected = [];
  for (const k of new Set(asked)) {
    const known = Object.prototype.hasOwnProperty.call(ENGINES, k);
    if (known && (!runnable || status[k].ok)) engines.push(k); else rejected.push(k);
  }
  return { engines, rejected };
}

// Quote for running `engines` over `promptCount` prompts: one row per engine, runs = promptCount each.
export function quoteRun(promptCount, engines) {
  const lines = engines.map((k) => {
    const qu = quoteEngine(k);
    const per = qu?.per ?? 0;
    return { engine: ENGINES[k].label, key: k, runs: promptCount, per, total: Math.round(promptCount * per * 10000) / 10000, basis: qu?.basis };
  });
  return { lines, runs: lines.reduce((a, l) => a + l.runs, 0), total: Math.round(lines.reduce((a, l) => a + l.total, 0) * 10000) / 10000 };
}

// Queues an ai_run for a project. engines = already validated keys (pickEngines(..., { runnable: true })); empty or
// absent keeps each prompt's own engines. A run with its own engine set gets its own dedupe key, so an opt-in run is
// never swallowed by a default run that is still queued.
export async function enqueueAiRun({ projectId, workspaceId, engines = [], promptIds = null, keyBase = null }) {
  const sel = [...engines].sort();
  const base = keyBase || `ai:${projectId}`;
  const payload = { key: sel.length ? `${base}:${sel.join('+')}` : base, projectId };
  if (sel.length) payload.engines = sel;
  if (promptIds) payload.promptIds = promptIds;
  return enqueue('ai_run', payload, { workspaceId, dedupe: true });
}

export function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; }
}

// DataForSEO llm_responses result -> { text, cited: [domains], model }
export function parseLlmResult(result) {
  const r = Array.isArray(result) ? result[0] : result;
  const texts = [];
  const cited = new Set();
  for (const item of r?.items || []) {
    if (item.type !== 'message') continue;
    for (const s of item.sections || []) {
      if (s.type === 'text' && s.text) texts.push(s.text);
      for (const a of s.annotations || []) { const h = hostOf(a.url); if (h) cited.add(h); }
    }
  }
  const text = texts.join('\n');
  for (const m of text.matchAll(/https?:\/\/[^\s)\]"'<>]+/g)) { const h = hostOf(m[0]); if (h) cited.add(h); }
  return { text, cited: [...cited], model: r?.model_name || null };
}

// Google AI Mode SERP (serp/google/ai_mode/live/advanced) -> { text, cited, citedUrls, model, itemTypes }. Hardened against
// the vendor's documented response (docs.dataforseo.com/v3/serp/google/ai_mode/live/advanced, read 2026-10-17; fixture
// test/fixtures/dfs/serp-google-ai-mode.doc.json is that page's own example). The answer is ONE `ai_overview` item (the
// result type is "ai_mode", the item type is "ai_overview"): its markdown, then items[] of ai_overview_element (text,
// markdown, links[], references[]), ai_overview_expanded_element (components[] with their own references[]),
// ai_overview_table_element, ai_overview_shopping / ai_overview_paid (product and ad cards: NOT sources), and a block-level
// references[]. Sources = every reference and every in-text link_element outside Google itself; google.* domains are product
// cards and search links, never a site that can cite us. An empty or failed result returns empty fields, never throws.
const isGoogleHost = (h) => /(^|\.)google\./.test(String(h || ''));
function collectCitations(node, acc, depth = 0, inRefs = false) {
  if (!node || depth > 6) return;
  if (Array.isArray(node)) { for (const n of node) collectCitations(n, acc, depth + 1, inRefs); return; }
  if (typeof node !== 'object') return;
  if (node.type === 'ai_overview_shopping' || node.type === 'ai_overview_paid') return; // cards, not sources
  if ((inRefs || node.type === 'ai_overview_reference' || node.type === 'link_element' || node.type === 'ai_overview_organic_element') && (node.url || node.domain)) {
    const h = node.domain ? String(node.domain).replace(/^www\./, '').toLowerCase() : hostOf(node.url);
    if (h && !isGoogleHost(h)) { acc.cited.add(h); if (node.url) acc.urls.push(node.url); }
  }
  for (const k of ['references', 'links', 'items', 'components']) if (node[k]) collectCitations(node[k], acc, depth + 1, k === 'references');
}
export function parseAiModeResult(result) {
  const r = Array.isArray(result) ? result[0] : result;
  const texts = [];
  const acc = { cited: new Set(), urls: [] };
  const itemTypes = [];
  for (const item of Array.isArray(r?.items) ? r.items : []) {
    if (!item || (item.type !== 'ai_overview' && item.type !== 'ai_mode')) continue;
    itemTypes.push(item.type);
    if (item.markdown) texts.push(item.markdown);
    else if (item.text) texts.push(item.text);
    else for (const el of Array.isArray(item.items) ? item.items : []) if (el && (el.markdown || el.text)) texts.push(el.markdown || el.text);
    collectCitations(item.references, acc, 0, true);
    collectCitations(item.items, acc);
  }
  const text = texts.join('\n');
  for (const m of text.matchAll(/https?:\/\/[^\s)\]"'<>]+/g)) { const h = hostOf(m[0]); if (h && !isGoogleHost(h)) acc.cited.add(h); }
  return { text, cited: [...acc.cited], citedUrls: [...new Set(acc.urls)].slice(0, 50), model: 'google-ai-mode', itemTypes };
}

// ChatGPT LLM Scraper (ai_optimization/chat_gpt/llm_scraper/live/advanced) -> { text, cited, citedUrls, model, ... }.
// Hardened against the documented response (docs.dataforseo.com/v3/ai_optimization/chat_gpt/llm_scraper/live/advanced, read
// 2026-10-17; fixture test/fixtures/dfs/chatgpt-llm-scraper.doc.json). Result fields: model, markdown (the answer),
// sources[] (type chat_gpt_source: what the answer actually relied on), search_results[] (everything the model looked at,
// not necessarily cited), fan_out_queries[], brand_entities[] (chat_gpt_brand_entity {title, category}), items[] of
// chat_gpt_text / chat_gpt_table / chat_gpt_products / chat_gpt_local_businesses (elements: title, domain, url, phone,
// address, rating) / chat_gpt_navigation_list / chat_gpt_images / chat_gpt_ad. text = the result markdown (or the text items);
// cited = `sources` only; the extra fields feed the "who else was named" views.
export function parseScraperResult(result) {
  const r = Array.isArray(result) ? result[0] : result;
  const texts = [];
  const cited = new Set();
  const urls = [];
  if (r?.markdown) texts.push(r.markdown);
  const takeSources = (list) => { for (const src of Array.isArray(list) ? list : []) { const h = src?.domain ? String(src.domain).replace(/^www\./, '').toLowerCase() : hostOf(src?.url); if (h) cited.add(h); if (src?.url) urls.push(src.url); } };
  takeSources(r?.sources);
  const localBusinesses = [];
  for (const item of Array.isArray(r?.items) ? r.items : []) {
    if (!item) continue;
    if (!r?.markdown && item.markdown && item.type !== 'brand' && (item.type === 'chat_gpt_text' || !String(item.type || '').startsWith('chat_gpt_'))) texts.push(item.markdown);
    takeSources(item.sources);
    if (item.type === 'chat_gpt_local_businesses') {
      for (const b of Array.isArray(item.items) ? item.items : []) if (b) localBusinesses.push({ title: b.title || null, domain: b.domain ? String(b.domain).replace(/^www\./, '').toLowerCase() : hostOf(b.url) || null, url: b.url || null, phone: b.phone || null, address: b.address || null, rating: b.rating?.value ?? null, reviews: b.reviews_count ?? b.rating?.votes_count ?? null });
    }
  }
  const brands = [...new Set((r?.brand_entities || []).map((b) => b?.title).filter(Boolean))];
  const looked = [...new Set((r?.search_results || []).map((s) => (s?.domain ? String(s.domain).replace(/^www\./, '').toLowerCase() : hostOf(s?.url))).filter(Boolean))];
  return { text: texts.join('\n'), cited: [...cited], citedUrls: urls.slice(0, 50), model: r?.model || 'chatgpt-scraper', localBusinesses, brandEntities: brands, searchedDomains: looked, fanOut: [].concat(r?.fan_out_queries || []).filter(Boolean).slice(0, 20) };
}

// Mentions: brand name (project name, case-insensitive, word-bounded) and domain.
export function detectMentions(text, { brand, domain, cited = [] }) {
  const t = String(text || '').toLowerCase();
  const b = String(brand || '').toLowerCase().replace(/\s*\(.*?\)\s*$/, '').trim();
  const d = String(domain || '').toLowerCase().replace(/^www\./, '');
  const brandRe = b ? new RegExp(`(^|[^a-z0-9])${b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i') : null;
  const mentionsBrand = !!(brandRe && brandRe.test(t));
  const mentionsDomain = !!(d && (t.includes(d) || cited.includes(d)));
  return { mentionsBrand, mentionsDomain };
}

// Exported for the AI PR topic search (pr_topic_search job), which runs ad-hoc prompts through the same lanes.
export async function runOne({ engine, prompt, project, workspace, location = null }) {
  const e = ENGINES[engine];
  if (!e) throw new Error(`unknown engine ${engine}`);
  const st = engineStatus()[engine];
  // ---- r12-seo ---- BQ-16: the Grok adapter is not configured; refuse before any call.
  if (e.adapter === 'xai') throw Object.assign(new Error(`engine ${engine} is not configured (needs ${e.parked})`), { code: 'needs_credentials' });
  if (config.aiWorkspaceCaps) {
    const ctx = currentContext();
    if (ctx.allowPaid !== true) throw Object.assign(new Error('An authorized paid action is required.'), { code: 'run_required' });
    const wid = Number(workspace?.id), pid = Number(project?.id);
    if (!Number.isSafeInteger(wid) || wid <= 0 || !Number.isSafeInteger(pid) || pid <= 0 ||
        Number(ctx.workspaceId) !== wid || (ctx.projectId != null && Number(ctx.projectId) !== pid) ||
        !await one('SELECT id FROM projects WHERE workspace_id = ? AND id = ?', [wid, pid])) {
      throw Object.assign(new Error('The selected project must belong to the authorized workspace.'), { code: 'workspace_required' });
    }
  }
  if (st?.direct && engine !== 'claude') {
    const a = await direct.ask(engine, { prompt: prompt.slice(0, 500), system: SYSTEM_MESSAGE, http: deps.directHttp });
    return { text: a.text, cited: a.cited, citedUrls: a.citedUrls, model: a.model, cost: a.cost, via: engine === 'chatgpt' ? 'openai' : 'gemini' };
  }
  if (st?.direct && engine === 'claude') {
    const a = await anthropicMin.ask({ prompt: prompt.slice(0, 500), system: SYSTEM_MESSAGE, http: deps.anthropicHttp });
    const cited = []; const urls = [];
    for (const m of a.text.matchAll(/https?:\/\/[^\s)\]"'<>]+/g)) { const h = hostOf(m[0]); urls.push(m[0]); if (h && !cited.includes(h)) cited.push(h); }
    return { text: a.text, cited, citedUrls: urls, model: a.model, cost: a.cost ?? direct.estimateCost('claude', a.inputTokens, a.outputTokens), via: 'anthropic', note: 'no web search; citations only if the model wrote a URL' };
  }
  if (e.optIn) {
    if (!dfsConfigured()) throw Object.assign(new Error(`engine ${engine} needs DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD`), { code: 'needs_credentials' });
    const dfs = makeClient({ workspaceId: workspace.id, workspace });
    // AI Mode is a Google SERP: it takes the project's own location. ChatGPT scraper data is US-only (docs).
    const task = e.kind === 'serp'
      ? { keyword: prompt.slice(0, 700), location_code: Number(project?.location_code) || 2840, language_code: 'en' }
      : { keyword: prompt.slice(0, 2000), location_code: 2840, language_code: 'en' };
    const res = await dfs.call(e.endpoint, task, { force: true, ttlDays: 1, http: deps.http });
    const parsed = e.kind === 'serp' ? parseAiModeResult(res.result) : parseScraperResult(res.result);
    return { ...parsed, cost: res.cost, via: 'dataforseo' };
  }
  if (dfsConfigured()) {
    const dfs = makeClient({ workspaceId: workspace.id, workspace });
    const task = { user_prompt: prompt.slice(0, 500), model_name: e.model, max_output_tokens: 1024, system_message: SYSTEM_MESSAGE };
    if (engine !== 'perplexity') task.web_search = true; // Perplexity sonar searches by default
    const where = applyLocation(engine, task, location); // ---- r12-seo ---- BQ-16
    const res = await dfs.call(e.endpoint, task, { force: true, ttlDays: 1, http: deps.http });
    const parsed = parseLlmResult(res.result);
    return { ...parsed, cost: res.cost, via: 'dataforseo', location: where };
  }
  throw Object.assign(new Error(`engine ${engine} needs ${engineStatus()[engine].needs}`), { code: 'needs_credentials' });
}

// payload: { key, projectId, promptIds?, engines?, queue?: [{promptId, engine}], done?: n }
registerJob('ai_run', async (job, { deadline = Date.now() + 20000, log = () => {} } = {}) => {
  const p = job.payload || {};
  const projectSql = 'SELECT p.*, w.plan AS ws_plan FROM projects p JOIN workspaces w ON w.id = p.workspace_id WHERE p.id = ?';
  const project = config.aiWorkspaceCaps
    ? await one(projectSql + ' AND p.workspace_id = ?', [p.projectId, job.workspace_id])
    : await one(projectSql, [p.projectId]);
  if (!project) return { done: true, result: { error: 'project not found' } };
  const workspace = { id: project.workspace_id, plan: project.ws_plan };

  if (!Array.isArray(p.queue)) {
    const prompts = p.promptIds?.length
      ? await q(`SELECT id, prompt, engines FROM ai_prompts WHERE project_id = ? AND id IN (${p.promptIds.map(() => '?').join(',')})`, [project.id, ...p.promptIds])
      : await q('SELECT id, prompt, engines FROM ai_prompts WHERE project_id = ? AND active = 1', [project.id]);
    const status = engineStatus();
    const queue = [];
    const skipped = [];
    for (const pr of prompts) {
      const engines = (p.engines?.length ? p.engines : String(pr.engines || '').split(',')).map((s) => s.trim()).filter((s) => ENGINES[s]);
      for (const eng of engines) (status[eng].ok ? queue : skipped).push({ promptId: pr.id, engine: eng });
    }
    p.queue = queue;
    p.location = await aiLocationFor(project.id); // ---- r12-seo ---- BQ-16: a run keeps the location it was queued with
    p.skipped = skipped.length;
    p.completed = 0;
    p.failed = 0;
    if (!queue.length) return { done: true, result: { ran: 0, skipped: skipped.length, reason: 'no runnable (prompt, engine) pairs' }, payload: p };
  }

  while (p.queue.length && Date.now() < deadline - 8000) {
    const item = p.queue[0];
    const pr = config.aiWorkspaceCaps
      ? await one('SELECT a.id, a.prompt FROM ai_prompts a JOIN projects p ON p.id=a.project_id WHERE a.id=? AND a.project_id=? AND p.workspace_id=?', [item.promptId, project.id, workspace.id])
      : await one('SELECT id, prompt FROM ai_prompts WHERE id = ?', [item.promptId]);
    if (!pr) { p.queue.shift(); continue; }
    try {
      const out = await runOne({ engine: item.engine, prompt: pr.prompt, project, workspace, location: p.location || null });
      const m = detectMentions(out.text, { brand: project.name, domain: project.domain, cited: out.cited });
      // ---- r12-seo ---- BUG-039: store the cleaned cited list; BQ-16: and the location the answer was asked from.
      const ins = await q('INSERT INTO ai_runs (project_id, prompt_id, engine, model, prompt, answer, mentions_brand, mentions_domain, cited_domains, cost, via, cited_urls, location) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [project.id, pr.id, item.engine, out.model, pr.prompt, out.text, m.mentionsBrand ? 1 : 0, m.mentionsDomain ? 1 : 0, JSON.stringify(direct.cleanCited(out.cited)), out.cost || 0, out.via || null, JSON.stringify(out.citedUrls || []), out.location || null]);
      // AI-SEO Parity #4: store the engine's fan-out sub-queries for the Demand Desk coverage report.
      if (out.fanOut?.length && ins?.insertId) {
        try {
          const { storeRunFanoutQueries } = await import('../seo/aiseo-query-fanout.js');
          await storeRunFanoutQueries({ workspaceId: workspace.id, projectId: project.id }, { aiRunId: Number(ins.insertId), engine: item.engine, parentPrompt: pr.prompt, subQueries: out.fanOut, ownedPages: [], brandName: project.name, areas: [] });
        } catch (e) { log('error', `ai_run fanout store prompt ${pr.id}: ${e.message}`); }
      }
      p.completed++;
    } catch (e) {
      await q('INSERT INTO ai_runs (project_id, prompt_id, engine, prompt, error) VALUES (?, ?, ?, ?, ?)', [project.id, pr.id, item.engine, pr.prompt, String(e.message).slice(0, 500)]);
      p.failed++;
      log('error', `ai_run ${item.engine} prompt ${pr.id}: ${e.message}`);
    }
    p.queue.shift();
    // one call per step when the budget is tight; the loop above already respects the deadline
  }
  if (p.queue.length) return { done: false, payload: p };
  return { done: true, result: { ran: p.completed, failed: p.failed, skipped: p.skipped }, payload: p };
});

// ---- r12-seo ---- BQ-16: AI answer location. DataForSEO's llm_responses endpoints take a web-search country (ChatGPT,
// Claude, Perplexity) and a city (ChatGPT, Claude); Gemini takes neither (docs mirrored 2026-09-04), and the direct
// provider lanes send no location. A stored answer keeps the location it was asked from (ai_runs.location).
export const AI_COUNTRIES = ['AR', 'AT', 'AU', 'BE', 'BR', 'CA', 'CH', 'CL', 'CN', 'DE', 'DK', 'ES', 'FI', 'FR', 'GB', 'HK', 'ID', 'IN', 'IT', 'JP', 'KR', 'MX', 'MY', 'NL', 'NO', 'NZ', 'PH', 'PL', 'PT', 'RU', 'SA', 'SE', 'TR', 'TW', 'US', 'ZA'];
export const LOCATION_SUPPORT = { chatgpt: { country: true, city: true }, claude: { country: true, city: true }, perplexity: { country: true, city: false }, gemini: { country: false, city: false } };
export function normalizeAiLocation({ country, city } = {}) {
  const c = String(country || '').trim().toUpperCase();
  if (!AI_COUNTRIES.includes(c)) return null;
  const t = String(city || '').trim().replace(/[^\p{L}\p{N} .'-]/gu, '').slice(0, 80);
  return { country: c, city: t || null };
}
export const locationLabel = (l) => (l ? `${l.country}${l.city ? `, ${l.city}` : ''}` : 'engine default (no location sent)');
export async function aiLocationFor(projectId) {
  const r = await one('SELECT country_iso, city FROM ai_locations WHERE project_id = ?', [projectId]).catch(() => null);
  return r ? { country: r.country_iso, city: r.city || null } : null; // null = engine default, nothing sent
}
export async function setAiLocation(project, workspaceId, loc, userId = null) {
  if (!String(loc?.country || '').trim()) { await q('DELETE FROM ai_locations WHERE project_id = ? AND workspace_id = ?', [project.id, workspaceId]); return { ok: true, location: null }; }
  const l = normalizeAiLocation(loc);
  if (!l) return { ok: false, error: `Pick a country from the list (${AI_COUNTRIES.join(', ')}).` };
  await q('INSERT INTO ai_locations (project_id, workspace_id, country_iso, city, updated_by) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE country_iso = VALUES(country_iso), city = VALUES(city), updated_by = VALUES(updated_by)', [project.id, workspaceId, l.country, l.city, userId]);
  return { ok: true, location: l };
}
// Sets the task fields the engine accepts and returns the label actually applied (null when the engine takes none).
export function applyLocation(engine, task, loc) {
  const sup = LOCATION_SUPPORT[engine];
  if (!sup || !loc || !sup.country) return null;
  task.web_search_country_iso_code = loc.country;
  if (sup.city && loc.city) { task.web_search_city = loc.city; return locationLabel(loc); }
  return loc.country;
}
