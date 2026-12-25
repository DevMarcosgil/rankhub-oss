// Direct provider calls for AI prompt tracking (lane B). Raw fetch, no SDKs, injectable http for tests.
//   OPENAI_API_KEY  -> OpenAI Responses API with the web_search tool (url_citation annotations)
//   GEMINI_API_KEY  -> Gemini generateContent with google_search grounding (groundingChunks)
//   ANTHROPIC_API_KEY -> handled by anthropic-min.js
// Cost is COMPUTED from the returned token usage x the published per-million rates below (overridable by env)
// plus the search-tool fee, and is labelled an estimate wherever it is shown. Nothing is invented: if a provider
// omits usage, cost stays 0 and the run says so.
import { config } from '../config.js';

// Neither adapter sets a hard ceiling on paid search calls. The quoted fee is for a single search.
export const UNBOUNDED_SEARCH = 'Direct web search is unavailable under AI caps because total search charges cannot be bounded.';
const env = () => process.env;

export const RATES = {
  chatgpt: { model: () => env().OPENAI_MODEL || 'gpt-4.1-mini', inPerM: 0.4, outPerM: 1.6, toolFee: 0.01, note: 'OpenAI web_search tool call ~$10 per 1,000' },
  gemini: { model: () => env().GEMINI_MODEL || 'gemini-2.5-flash', inPerM: 0.3, outPerM: 2.5, toolFee: 0.035, note: 'Gemini Google Search grounding ~$35 per 1,000 grounded prompts' },
  claude: { model: () => env().ANTHROPIC_MODEL || 'claude-sonnet-5-5', inPerM: 3, outPerM: 15, toolFee: 0, note: 'no web search tool; citations only when the model writes a URL' },
};

export function estimateCost(engine, inTok, outTok) {
  const r = RATES[engine];
  if (!r || (inTok == null && outTok == null)) return 0;
  return Math.round(((inTok || 0) * r.inPerM + (outTok || 0) * r.outPerM) / 1e6 * 1e6) / 1e6 + r.toolFee;
}

// A typical tracked prompt is ~60 tokens in and ~700 out; used ONLY to quote a price before the owner presses Run.
export function quotePerRun(engine) {
  const r = RATES[engine];
  return r ? Math.round(estimateCost(engine, 60, 700) * 10000) / 10000 : null;
}

export function isConfigured(engine) {
  if (engine === 'chatgpt') return !!env().OPENAI_API_KEY;
  if (engine === 'gemini') return !!env().GEMINI_API_KEY;
  return false;
}

export function needsKey(engine) {
  return engine === 'chatgpt' ? 'OPENAI_API_KEY' : engine === 'gemini' ? 'GEMINI_API_KEY' : 'ANTHROPIC_API_KEY';
}

const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; } };
// BUG-039: grounding redirect hosts (Gemini's vertexaisearch links, Google redirect wrappers) are not sources. They are
// resolved through the chunk title (parseGemini) or dropped; never counted as a cited or competitor domain.
const REDIRECT_HOST_RE = /(^|\.)(vertexaisearch\.cloud\.google\.com|grounding-api-redirect\.googleapis\.com)$/i;
export function isRedirectHost(h) { const d = String(h || '').trim().toLowerCase().replace(/^www\./, ''); return !!d && (REDIRECT_HOST_RE.test(d) || d === 'google.com/url'); }
export function cleanCited(list) { return [...new Set((Array.isArray(list) ? list : []).map((d) => String(d || '').trim().toLowerCase().replace(/^www\./, '')).filter((d) => d && !isRedirectHost(d)))]; }

export function parseOpenAI(json) {
  const texts = []; const urls = [];
  for (const o of json.output || []) {
    if (o.type !== 'message') continue;
    for (const c of o.content || []) {
      if (c.type === 'output_text') {
        texts.push(c.text || '');
        for (const a of c.annotations || []) if (a.type === 'url_citation' && a.url) urls.push(a.url);
      }
    }
  }
  return { text: texts.join('\n'), urls, inTok: json.usage?.input_tokens ?? null, outTok: json.usage?.output_tokens ?? null, model: json.model || null };
}

export function parseGemini(json) {
  const cand = json.candidates?.[0];
  const text = (cand?.content?.parts || []).map((p) => p.text || '').join('\n');
  const urls = []; const domains = [];
  for (const ch of cand?.groundingMetadata?.groundingChunks || []) {
    const w = ch.web; if (!w) continue;
    if (w.uri) urls.push(w.uri);
    // Grounding URIs are vertexaisearch redirects; the chunk title is the real site domain.
    if (w.title && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(w.title.trim())) domains.push(w.title.trim().toLowerCase().replace(/^www\./, ''));
  }
  return { text, urls, domains, inTok: json.usageMetadata?.promptTokenCount ?? null, outTok: json.usageMetadata?.candidatesTokenCount ?? null, model: json.modelVersion || null };
}

// ask(engine, { prompt, system, http }) -> { text, cited: [domains], citedUrls, model, cost, via }
export async function ask(engine, { prompt, system, http = fetch } = {}) {
  if (config.aiWorkspaceCaps) throw Object.assign(new Error(UNBOUNDED_SEARCH), { code: 'unbounded_search_cost' });
  if (engine === 'chatgpt') {
    if (!isConfigured('chatgpt')) throw Object.assign(new Error('OPENAI_API_KEY is not set'), { code: 'needs_credentials' });
    const res = await http('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env().OPENAI_API_KEY}` },
      body: JSON.stringify({ model: RATES.chatgpt.model(), instructions: system, input: prompt, tools: [{ type: 'web_search_preview' }], max_output_tokens: 1024 }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`OpenAI ${res.status}: ${json.error?.message || JSON.stringify(json).slice(0, 200)}`);
    const p = parseOpenAI(json);
    const cited = [...new Set(p.urls.map(host).filter(Boolean))];
    return { text: p.text, cited, citedUrls: p.urls, model: p.model || RATES.chatgpt.model(), cost: estimateCost('chatgpt', p.inTok, p.outTok), via: 'openai' };
  }
  if (engine === 'gemini') {
    if (!isConfigured('gemini')) throw Object.assign(new Error('GEMINI_API_KEY is not set'), { code: 'needs_credentials' });
    const model = RATES.gemini.model();
    const res = await http(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': env().GEMINI_API_KEY },
      body: JSON.stringify({ systemInstruction: system ? { parts: [{ text: system }] } : undefined, contents: [{ role: 'user', parts: [{ text: prompt }] }], tools: [{ google_search: {} }], generationConfig: { maxOutputTokens: 1024 } }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Gemini ${res.status}: ${json.error?.message || JSON.stringify(json).slice(0, 200)}`);
    const p = parseGemini(json);
    const cited = cleanCited([...p.domains, ...[...p.text.matchAll(/https?:\/\/[^\s)\]"'<>]+/g)].map((m) => host(m[0])).filter(Boolean)]);
    return { text: p.text, cited, citedUrls: p.urls, model: p.model || model, cost: estimateCost('gemini', p.inTok, p.outTok), via: 'gemini' };
  }
  throw new Error(`no direct provider for ${engine}`);
}
