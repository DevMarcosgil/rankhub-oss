import { draftPayload, receiptView } from '../integrations/wordpress-receipt.js';
import { buildFormatPacket, FORMAT_PACKET_LIMITS } from '../content/aiseo-format-packet.js';
import { priceHint, priceText, showPrices } from '../simple/prices.js';
import crypto from 'node:crypto';
// Content toolkit (phase D): drafts and briefs from Claude, a page optimizer over the
// cached top-10 SERP, topic clusters from Labs keyword_ideas, and the saved-docs list.
// Claude is never faked: every generator renders state 'needs' without ANTHROPIC_API_KEY.
// Forms GET back to the same page with ?run=1&action=<name> (no POST routes in this phase).
import { registerTool, getTool } from './registry.js';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { safeFetch } from '../util/safe-fetch.js';
import { locationName } from '../data/locations.js';
import { cacheKey } from '../data/dataforseo.js';
import { resolveGotoUrlsFor, exactPageUrl } from '../data/goto-links.js';
import { isConfigured as claudeReady, needsClaude, complete as claudeComplete } from '../integrations/claude.js';
import { mindMapSvg } from '../util/mindmap.js';
import * as voice from '../engines/brand-voice.js';
import * as google from '../integrations/google.js';
import { htmlToText, fetchPage, sharedTerms, coverage, flesch, termFrequency, tokenize, STOPWORDS } from '../engines/content-text.js';

// gotoFetch: the fetch that resolves Google goto links (undefined = the global fetch); tests replace it.
export const deps = { claude: (args) => claudeComplete(args), fetchPage: (url, opts) => (opts?.browser ? fetchPageBrowser(url) : fetchPage(url)), gotoFetch: undefined };

// D-473: a Google result wrapped in a goto link carries only its site root (url_exact false) and the link (goto_url).
// The pages a tool is about to fetch are resolved first, one request each; a result that keeps only its site root is
// not fetched, because the home page is not the page that ranks.
const gotoOf = (it) => (it.goto_url ? { goto_url: it.goto_url, url_exact: it.url_exact !== false } : {});
async function exactPages(list) {
  await resolveGotoUrlsFor(list, { limit: list.length, fetchImpl: deps.gotoFetch });
  return list;
}
// Top-10 table rows: the title links to the result's page only when it is known (D-473), never to a site root.
const HIDDEN_NOTE = 'A title without a link: Google hid that page behind a goto link and only the site is known.';
function top10Rows(organic) {
  return (organic || []).map((o) => ({ ...o, href: exactPageUrl(o) }));
}
function fetchSerpPage(o) {
  if (o.url_exact === false || !o.url) return Promise.reject(new Error('Google hid the link to this page (goto link) and it could not be resolved'));
  return fetchWithFallback(o.url);
}

// G204: some sites refuse our honest RankHub user agent (bot block, 403/503). The second attempt sends
// an ordinary desktop-browser header set; it is still one plain GET, no rendering, no proxy.
export const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36';
export async function fetchPageBrowser(url, { timeoutMs = 15000, maxBytes = 2_000_000, fetch: fetchImpl = safeFetch } = {}) {
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) URLs can be fetched.');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(u.toString(), { redirect: 'follow', signal: ctrl.signal, headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const type = res.headers.get('content-type') || '';
    if (type && !/text\/html|application\/xhtml|text\/plain/.test(type)) throw new Error(`Not an HTML page (${type.split(';')[0]}).`);
    const buf = Buffer.from(await res.arrayBuffer());
    return { html: buf.subarray(0, maxBytes).toString('utf8'), status: res.status, bytes: buf.length, finalUrl: res.url || u.toString() };
  } finally {
    clearTimeout(timer);
  }
}

// Fetch with one retry under a browser user agent. Returns { ...page, via, firstError }; throws with both reasons.
export async function fetchWithFallback(url) {
  try {
    return { ...(await deps.fetchPage(url)), via: 'RankHub agent' };
  } catch (e1) {
    try {
      return { ...(await deps.fetchPage(url, { browser: true })), via: 'browser agent (retry)', firstError: e1.message };
    } catch (e2) {
      throw new Error(`${e1.message}; browser retry: ${e2.message}`);
    }
  }
}

const QUESTION_WORDS = new Set(['who', 'what', 'when', 'where', 'why', 'how', 'can', 'does', 'do', 'is', 'are', 'should', 'will', 'which', 'could', 'would']);

function parseJson(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return null; }
}

function dfsNeeds(e) {
  if (e?.code === 'needs_run') return { state: 'empty', message: e.message };
  if (e?.code === 'needs_credentials') return { state: 'needs', message: e.message, needs: { what: 'DataForSEO credentials', envVar: 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD' } };
  if (e?.code === 'cap_reached') return { state: 'error', message: e.message };
  return null;
}

// ---------- shared data pulls (identical task objects so the api_cache is shared across tools) ----------

// Top-10 organic SERP (advanced) for a keyword: organic items, PAA questions, related searches.
export async function serpTop10(dfs, keyword, locationCode) {
  const r = await dfs.call('serp/google/organic/live/advanced', serpTask(keyword, locationCode), { ttlDays: 7 });
  const items = r.result?.[0]?.items || [];
  const organic = items.filter((it) => it.type === 'organic').slice(0, 10).map((it) => ({ rank: it.rank_group, domain: it.domain, title: it.title, url: it.url, description: it.description || '', ...gotoOf(it) }));
  const paa = items.filter((it) => it.type === 'people_also_ask').flatMap((it) => (it.items || []).map((x) => x.title)).filter(Boolean);
  const related = items.filter((it) => it.type === 'related_searches').flatMap((it) => it.items || []).filter((x) => typeof x === 'string');
  const paid = items.filter((it) => it.type === 'paid').map((it) => ({ rank: it.rank_group, domain: it.domain, title: it.title, description: it.description || '', url: it.url }));
  return { organic, paa, related, paid, cost: r.cost, cached: r.cached, fetchedAt: r.fetchedAt, noResults: !!r.noResults };
}

export const serpTask = (keyword, locationCode) => ({ keyword, location_code: locationCode, language_code: 'en', device: 'desktop', depth: 10 });
export const SERP_PRICE = 0.003;
export const LABS_PRICE = 0.02;

// True when a call with this exact task is in api_cache and fresh, so the price shown before Run can say $0 for it.
export async function isCached(endpoint, task) {
  const key = cacheKey(endpoint + (config.dataforseo?.sandbox ? '#sandbox' : ''), task);
  const hit = await one('SELECT fetched_at, ttl_days FROM api_cache WHERE cache_key = ?', [key]);
  return !!hit && (Date.now() - new Date(hit.fetched_at).getTime()) / 86400000 <= hit.ttl_days;
}

// Labs keyword_ideas. The Labs keyword database is national; city codes are not accepted here, so 2840 is used
// and the page says so. limit 100 keeps it at the base price.
export const ideasTask = (keyword, limit = 100) => ({ keywords: [keyword], location_code: 2840, language_code: 'en', include_serp_info: false, limit, order_by: ['keyword_info.search_volume,desc'], filters: ['keyword_info.search_volume', '>', 0] });
export async function keywordIdeas(dfs, keyword, { limit = 100 } = {}) {
  const r = await dfs.call('dataforseo_labs/google/keyword_ideas/live', ideasTask(keyword, limit), { ttlDays: 30 });
  const items = (r.result?.[0]?.items || []).map((it) => ({ keyword: it.keyword, volume: it.keyword_info?.search_volume ?? null, cpc: it.keyword_info?.cpc ?? null, competition: it.keyword_info?.competition_level ?? null, difficulty: it.keyword_properties?.keyword_difficulty ?? null, intent: it.search_intent_info?.main_intent ?? null, core: it.keyword_properties?.core_keyword ?? null }));
  return { items, cost: r.cost, cached: r.cached, fetchedAt: r.fetchedAt, noResults: !!r.noResults };
}

// Labs broad match returns any idea that shares one word with the seed ("concrete repair" for "roof repair").
// Keep ideas that contain every seed word (prefix match on the first 4 letters, so roof/roofing/roofs agree);
// when fewer than 8 do, fall back to ideas that match at least half of the seed words. Returns the hidden count.
export function relevantIdeas(seed, items) {
  const seedTokens = tokenize(seed).filter((t) => !STOPWORDS.has(t));
  if (seedTokens.length < 2) return { items, hidden: 0 };
  const stem = (t) => (t.length >= 4 ? t.slice(0, 4) : t);
  const score = (kw) => {
    const words = tokenize(kw);
    const hit = seedTokens.filter((t) => words.some((w) => (t.length >= 4 ? w.startsWith(stem(t)) : w === t))).length;
    return hit / seedTokens.length;
  };
  const strict = items.filter((it) => score(it.keyword) === 1);
  const kept = strict.length >= 8 ? strict : items.filter((it) => score(it.keyword) >= 0.5);
  return { items: kept, hidden: items.length - kept.length };
}

// Groups ideas by their first head word outside the seed. Returns clusters + questions.
export function clusterIdeas(seed, items) {
  const seedTokens = new Set(tokenize(seed));
  const groups = new Map();
  const questions = [];
  for (const it of items) {
    const toks = tokenize(it.keyword);
    if (toks.length && QUESTION_WORDS.has(toks[0])) questions.push(it);
    const head = toks.find((t) => !seedTokens.has(t) && !STOPWORDS.has(t)) || 'core';
    if (!groups.has(head)) groups.set(head, { head, keywords: [], volume: 0 });
    const g = groups.get(head);
    g.keywords.push(it);
    g.volume += Number(it.volume || 0);
  }
  const clusters = [...groups.values()].sort((a, b) => b.volume - a.volume).map((g) => ({ ...g, count: g.keywords.length, top: g.keywords[0]?.keyword }));
  return { clusters, questions: questions.sort((a, b) => Number(b.volume || 0) - Number(a.volume || 0)) };
}

async function saveDoc(workspaceId, projectId, kind, title, body, meta) {
  const r = await q('INSERT INTO content_docs (workspace_id, project_id, kind, title, body, meta) VALUES (?, ?, ?, ?, ?, ?)', [workspaceId, projectId || null, kind, title.slice(0, 255), body, JSON.stringify(meta || {})]);
  return r.insertId;
}

async function getDoc(workspaceId, id) {
  const d = await one('SELECT * FROM content_docs WHERE workspace_id = ? AND id = ?', [workspaceId, id]);
  if (d) d.meta = parseJson(d.meta) || {};
  return d;
}

function docRow(d) {
  return { id: d.id, created: new Date(d.created_at).toISOString().slice(0, 16).replace('T', ' '), kind: d.kind, title: d.title, words: tokenize(d.body || '').length, href: `/content/my-content?doc=${d.id}`, score: 'Score', scoreHref: `/content/optimizer?doc=${d.id}${d.meta && parseJson(d.meta)?.keyword ? `&keyword=${encodeURIComponent(parseJson(d.meta).keyword)}` : ''}` }; // BUG-038: score a saved draft
}

const DOC_COLUMNS = [{ key: 'created', label: 'Created (UTC)' }, { key: 'kind', label: 'Kind' }, { key: 'title', label: 'Title', link: 'href' }, { key: 'words', label: 'Words', align: 'right' }, { key: 'score', label: 'Optimizer', link: 'scoreHref' }];

// ---------- content/dashboard ----------
registerTool('content/dashboard', async ({ workspace, project }) => {
  const byKind = await q('SELECT kind, COUNT(*) AS n FROM content_docs WHERE workspace_id = ? GROUP BY kind', [workspace.id]);
  const recent = await q('SELECT id, kind, title, body, created_at FROM content_docs WHERE workspace_id = ? ORDER BY id DESC LIMIT 15', [workspace.id]);
  const count = (k) => Number(byKind.find((r) => r.kind === k)?.n || 0);
  const total = byKind.reduce((n, r) => n + Number(r.n), 0);
  return {
    state: total ? 'ok' : 'empty',
    message: total ? undefined : 'No documents yet. Generate an article, a brief, or a repurpose to see them here.',
    kpis: [
      { label: 'Documents', value: total, sub: project ? `workspace-wide · project ${project.name}` : 'workspace-wide' },
      { label: 'Drafts', value: count('draft'), sub: 'AI Article Generator' },
      { label: 'Briefs', value: count('brief'), sub: 'SEO Brief Generator' },
      { label: 'Claude', value: claudeReady() ? 'connected' : 'missing', sub: claudeReady() ? config.anthropicModel : 'ANTHROPIC_API_KEY' },
    ],
    charts: total ? [{ id: 'kinds', type: 'bar', title: 'Documents by kind', labels: byKind.map((r) => r.kind), datasets: [{ label: 'Docs', data: byKind.map((r) => Number(r.n)) }], height: 70 }] : undefined,
    tables: [{ title: 'Recent documents', columns: DOC_COLUMNS, rows: recent.map(docRow) }],
    source: { name: 'RankHub database (content_docs)', fetchedAt: new Date(), cost: 0, cached: true },
    computed: 'Counts are rows in content_docs for this workspace. Word counts are whitespace tokens of the stored body.',
  };
});

// ---------- content/article-generator ----------
registerTool('content/article-generator', async ({ req, workspace, project, input }) => {
  const query = req?.query || {};
  const keyword = input.keyword;
  const recent = await q('SELECT id, kind, title, body, created_at FROM content_docs WHERE workspace_id = ? AND kind = "draft" ORDER BY id DESC LIMIT 10', [workspace.id]);
  const base = { view: 'content-editor', tables: [{ title: 'Recent drafts', columns: DOC_COLUMNS, rows: recent.map(docRow) }], source: { name: 'Claude API', fetchedAt: new Date(), cost: 0, cached: false }, computed: 'One Claude call per draft. The prompt carries the keyword, the location, the audience, the brand rules (no profanity, religion, politics) and a hard rule against invented facts, prices or statistics. Length target comes from the Words field (default 900). The draft is saved to content_docs (kind draft) and never published anywhere.' };
  // Batch W (E90): saved brand voice per project + the claims register from data/facts.json ($0, before any call).
  let voiceFlash;
  if (project && query.action === 'save-voice') {
    const r = await voice.saveVoice(project.id, query.voice);
    if (r.ok) { project = { ...project, settings: JSON.stringify({ ...(typeof project.settings === 'string' ? (() => { try { return JSON.parse(project.settings) || {}; } catch { return {}; } })() : project.settings || {}), brand_voice: r.voice }) }; voiceFlash = r.voice ? 'Brand voice saved for this project.' : 'Brand voice cleared.'; }
    else voiceFlash = r.error;
  }
  const savedVoice = voice.voiceOf(project);
  const reg = voice.claimsRegister(project);
  const voiceTable = { title: 'Brand voice and claims register', columns: [{ key: 'item', label: 'Item' }, { key: 'value', label: 'Value' }], rows: [
    { item: 'Brand voice (saved)', value: savedVoice || '(none saved: add ?action=save-voice&voice=... or use the Tone field)' },
    { item: 'Phones the writer may state', value: reg.phones.join(', ') || '(none on record)' },
    { item: 'Licences the writer may state', value: (reg.licenceText || reg.licences).join(', ') || (reg.roofing ? '(none: no roofing licence on record, so the writer states none)' : '(none on record for this domain)') },
    { item: 'Website', value: reg.website || '—' },
  ], note: 'Source: data/facts.json (the same register the social pre-publish gate uses). Every draft is checked against it; anything outside it is flagged, never published.' };
  base.tables = [...base.tables, voiceTable];
  base.flash = voiceFlash;
  if (!claudeReady()) return { ...base, state: 'needs', message: 'The article generator needs the Claude key.', needs: needsClaude(), extra: { doc: null, claude: false } };
  if (!input.run || !keyword) return { ...base, state: recent.length ? 'ok' : 'empty', message: 'Enter the target keyword and run to generate a draft.', extra: { doc: null, claude: true } };
  const words = Math.max(300, Math.min(2500, Number(query.words || 900) || 900));
  const audience = String(query.audience || 'homeowners and property managers').slice(0, 200);
  const tone = String(query.tone || savedVoice || 'plain, practical, local').slice(0, voice.VOICE_MAX);
  try {
    const out = await deps.claude({
      system: `You are a senior content writer for a local service business in ${locationName(input.location)}. Write in Markdown with an H1, 4-7 H2 sections, short paragraphs, and a closing call to action. Tone: ${tone}. Audience: ${audience}. Target length: about ${words} words. Use the target keyword naturally in the H1, the first paragraph and one H2. Do not invent prices, statistics, credentials, awards, or customer stories; if a fact is needed, write [confirm: ...] as a placeholder.${savedVoice && query.tone ? ` House brand voice: ${savedVoice}.` : ''} ${voice.registerPrompt(reg)}`,
      user: `Target keyword: ${keyword}${project ? `\nBusiness: ${project.name} (${project.domain})` : ''}${query.notes ? `\nNotes from the owner: ${String(query.notes).slice(0, 1500)}` : ''}`,
      maxTokens: Math.min(8000, Math.round(words * 2.2) + 800),
    });
    const id = await saveDoc(workspace.id, project?.id, 'draft', `Draft: ${keyword}`, out.text, { keyword, location: input.location, words, audience, tone, model: out.model, usage: out.usage, truncated: out.truncated });
    const doc = await getDoc(workspace.id, id);
    const fl = flesch(out.text);
    const cc = voice.claimsCheck(out.text, reg);
    const drafts = await q('SELECT id, kind, title, body, created_at FROM content_docs WHERE workspace_id = ? AND kind = "draft" ORDER BY id DESC LIMIT 10', [workspace.id]);
    return {
      ...base,
      tables: [{ title: 'Recent drafts', columns: DOC_COLUMNS, rows: drafts.map(docRow) }, { title: `Claims check (${cc.flags.length} flag(s), ${cc.placeholders} [confirm] placeholder(s))`, columns: [{ key: 'kind', label: 'Flag' }, { key: 'text', label: 'Text in the draft' }], rows: cc.flags, note: cc.flags.length ? 'Confirm or remove each flagged claim before this draft goes anywhere. The register is data/facts.json.' : 'Nothing outside the claims register.' }, voiceTable],
      claims: cc,
      state: 'ok',
      message: `Draft #${id} saved (${tokenize(out.text).length} words, ${out.usage.output ?? '?'} output tokens)${out.truncated ? ' - output hit the token limit; lower the word target' : ''}.`,
      kpis: [{ label: 'Words', value: tokenize(out.text).length, sub: `target ${words}` }, { label: 'Flesch', value: fl.score, sub: fl.grade }, { label: 'Keyword uses', value: (out.text.toLowerCase().match(new RegExp(keyword.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length, sub: 'exact phrase' }, { label: 'Model', value: out.model, sub: `${out.usage.input ?? '?'} in / ${out.usage.output ?? '?'} out` }],
      extra: { doc, claude: true },
    };
  } catch (e) {
    return { ...base, state: 'error', message: `Claude: ${e.message}`, extra: { doc: null, claude: true } };
  }
});

// ---------- G215: one content score 0-100 ----------
// Documented formula (also printed in the page's "How this is computed" drawer):
//   SEO (40)          term coverage % x 0.25 (25 pts) + keyword placement checks passed / 5 x 15
//   Readability (30)  Flesch 20 pts: full inside 60-80, minus 1 pt per 2 Flesch points outside it;
//                     length 10 pts: words / median competitor words (capped at 1)
//   AI SEO (30)       question-form heading (10) · direct answer: every keyword word inside the first
//                     60 words (10) · a heading that answers a People Also Ask question (10)
// A check whose input is missing (no competitor word count, no PAA box, no terms) is left out and the
// score is rescaled to the points that could be earned, so a missing input never counts as a fail.
export const SCORE_FORMULA = 'Content score (0-100) = points earned / points available x 100. SEO 40: term coverage % x 0.25 (25) + keyword placement checks passed / 5 x 15. Readability 30: Flesch 20 (full inside 60-80, minus 1 point per 2 Flesch points outside), length 10 (your words / median words of the fetched competitor pages, capped at 1). AI SEO 30: at least one question-form heading (10), a direct answer (every word of the keyword appears in the first 60 words) (10), a heading that matches a People Also Ask question from the SERP (10, 60% word overlap). Checks with no input (no PAA box, no competitor word count, no terms) are left out and the score is rescaled. The benchmark is the same formula run on the competitor pages we could fetch.';

const stem4 = (t) => (t.length >= 4 ? t.slice(0, 4) : t);
const sigTokens = (s) => tokenize(s).filter((t) => !STOPWORDS.has(t));

export function isQuestionHeading(text) {
  const t = String(text || '').trim();
  const toks = tokenize(t);
  return /\?\s*$/.test(t) || (toks.length > 1 && QUESTION_WORDS.has(toks[0]));
}

// Every significant keyword word (4-letter stem) appears in the first 60 words of the body.
export function directAnswer(text, keyword) {
  const first = tokenize(text).slice(0, 60);
  const kw = sigTokens(keyword);
  if (!kw.length) return { ok: false, first: first.join(' ') };
  const ok = kw.every((k) => first.some((w) => (k.length >= 4 ? w.startsWith(stem4(k)) : w === k)));
  return { ok, first: first.join(' ') };
}

// Headings that answer a PAA question: share >= 60% of the question's significant words.
export function paaMatches(headings, paa) {
  const out = [];
  for (const question of paa || []) {
    const qt = sigTokens(question);
    if (!qt.length) continue;
    for (const h of headings || []) {
      const ht = sigTokens(h.text);
      const hit = qt.filter((t) => ht.some((w) => stem4(w) === stem4(t))).length;
      if (hit / qt.length >= 0.6) { out.push({ question, heading: h.text }); break; }
    }
  }
  return out;
}

function sentencesOf(text) {
  return String(text || '').split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean);
}

export function placementChecks(page, url, keyword) {
  const kw = String(keyword || '').toLowerCase();
  const esc = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const h1 = (page.headings || []).find((h) => h.level === 1)?.text || '';
  let path = '';
  try { path = new URL(page.finalUrl || url).pathname; } catch { path = ''; }
  return [
    { where: 'Title tag', value: page.title || '', ok: (page.title || '').toLowerCase().includes(kw) },
    { where: 'H1', value: h1, ok: h1.toLowerCase().includes(kw) },
    { where: 'URL path', value: path, ok: path.toLowerCase().replace(/[-_/]/g, ' ').includes(kw) },
    { where: 'Meta description', value: page.metaDescription || '', ok: (page.metaDescription || '').toLowerCase().includes(kw) },
    { where: 'Body (exact phrase)', value: `${((page.text || '').toLowerCase().match(new RegExp(esc, 'g')) || []).length} occurrence(s)`, ok: (page.text || '').toLowerCase().includes(kw) },
  ];
}

export function contentScore({ text = '', headings = [], keyword = '', coveragePct = null, placement = [], targetWords = null, paa = [], targets = [] }) {
  const checks = [];
  const add = (group, check, max, earned, detail, fix, importance = 'medium') => checks.push({ group, check, max, earned: earned == null ? null : Math.round(earned * 10) / 10, detail, fix, importance });
  // SEO
  if (coveragePct != null) add('SEO', 'Recommended term coverage', 25, coveragePct * 0.25, `${coveragePct}% of the recommended terms are on the page`, coveragePct < 70 ? 'Work the missing recommended terms (table below) into the copy where they are true.' : null, coveragePct < 40 ? 'high' : 'medium');
  else add('SEO', 'Recommended term coverage', 25, null, 'no recommended terms to compare against', null);
  const passed = placement.filter((p) => p.ok);
  // Lane 8: with more than one target keyword, the exact phrases on the page are part of the SEO group (10 points).
  if (targets.length > 1) {
    const low = String(text || '').toLowerCase();
    const present = targets.filter((t) => low.includes(String(t).toLowerCase()));
    const missing = targets.filter((t) => !present.includes(t));
    add('SEO', 'Target keyword phrases (exact)', 10, (present.length / targets.length) * 10, `${present.length} of ${targets.length} target phrases appear word for word`, missing.length ? `Work these exact phrases into the copy where they are true: ${missing.join(', ')}.` : null, missing.length > targets.length / 2 ? 'high' : 'medium');
  }
  add('SEO', 'Keyword placement', 15, placement.length ? (passed.length / placement.length) * 15 : 0, `${passed.length} of ${placement.length} (title, H1, URL, meta, body)`, passed.length < placement.length ? `Add the exact keyword to: ${placement.filter((p) => !p.ok).map((p) => p.where).join(', ')}.` : null, passed.length <= 2 ? 'high' : 'medium');
  // Readability
  const fl = flesch(text);
  if (fl.score != null) {
    const dist = fl.score < 60 ? 60 - fl.score : fl.score > 80 ? fl.score - 80 : 0;
    add('Readability', 'Reading ease (Flesch 60-80)', 20, Math.max(0, 20 - dist / 2), `Flesch ${fl.score} (${fl.grade})`, dist ? (fl.score < 60 ? 'Shorten long sentences and prefer common words.' : 'The copy reads very simply; add specific detail so it does not sound thin.') : null, dist > 20 ? 'high' : 'low');
  } else add('Readability', 'Reading ease (Flesch 60-80)', 20, 0, 'no text found on the page', 'The page has no readable body text.', 'high');
  const words = tokenize(text).length;
  if (targetWords) add('Readability', 'Length vs competitors', 10, Math.min(1, words / targetWords) * 10, `${words} words vs median ${targetWords} on the fetched competitor pages`, words < targetWords * 0.8 ? `Expand toward about ${targetWords} words with content that answers the searcher.` : null, words < targetWords * 0.5 ? 'high' : 'low');
  else add('Readability', 'Length vs competitors', 10, null, 'no competitor page could be fetched for a word-count target', null);
  // AI SEO
  const qh = headings.filter((h) => isQuestionHeading(h.text));
  add('AI SEO', 'Question-form headings', 10, qh.length ? 10 : 0, qh.length ? `${qh.length}: ${qh.slice(0, 2).map((h) => h.text).join(' · ')}` : 'no heading is phrased as a question', qh.length ? null : 'Phrase at least one H2 as the question a searcher asks, then answer it in the next sentence.', 'high');
  const da = directAnswer(text, keyword);
  add('AI SEO', 'Direct answer in the first 60 words', 10, da.ok ? 10 : 0, da.ok ? 'every keyword word appears in the opening 60 words' : 'the opening 60 words do not contain the whole keyword', da.ok ? null : 'Open with one plain sentence that answers the query and names the keyword.', 'high');
  if (paa && paa.length) {
    const m = paaMatches(headings, paa);
    add('AI SEO', 'Answers a People Also Ask question', 10, m.length ? 10 : 0, m.length ? `${m.length} of ${paa.length}: ${m[0].question}` : `none of ${paa.length} PAA questions has a matching heading`, m.length ? null : `Add a heading that answers: ${paa[0]}`, 'medium');
  } else add('AI SEO', 'Answers a People Also Ask question', 10, null, 'the SERP had no People Also Ask box', null);
  const scored = checks.filter((c) => c.earned != null);
  const available = scored.reduce((n, c) => n + c.max, 0);
  const earned = scored.reduce((n, c) => n + c.earned, 0);
  const score = available ? Math.round((earned / available) * 100) : null;
  const longSentences = sentencesOf(text).map((x) => ({ x, n: tokenize(x).length })).filter((o) => o.n > 30).sort((a, b) => b.n - a.n).slice(0, 3);
  const improvements = checks.filter((c) => c.fix).map((c) => ({ group: c.group, importance: c.importance, check: c.check, fix: c.fix }));
  for (const l of longSentences) improvements.push({ group: 'Readability', importance: 'low', check: `Long sentence (${l.n} words)`, fix: `Split: "${l.x.slice(0, 140)}${l.x.length > 140 ? '...' : ''}"` });
  const order = { 'AI SEO': 0, SEO: 1, Readability: 2 };
  const imp = { high: 0, medium: 1, low: 2 };
  improvements.sort((a, b) => order[a.group] - order[b.group] || imp[a.importance] - imp[b.importance]);
  const byGroup = (g) => checks.filter((c) => c.group === g && c.earned != null).reduce((o, c) => ({ earned: o.earned + c.earned, max: o.max + c.max }), { earned: 0, max: 0 });
  return { score, earned: Math.round(earned * 10) / 10, available, checks, improvements, groups: { 'AI SEO': byGroup('AI SEO'), SEO: byGroup('SEO'), Readability: byGroup('Readability') }, words };
}

const median = (arr) => { const a = arr.filter((n) => n > 0).sort((x, y) => x - y); if (!a.length) return null; const m = Math.floor(a.length / 2); return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2); };

// ---------- lane 8: target keywords for an imported URL ----------
export const MAX_TARGETS = 5;
export const TITLE_RANGE = [30, 60];
export const META_RANGE = [120, 160];
export function parseTargets(...vals) {
  const out = [];
  for (const v of vals) for (const t of String(v || '').split(/[,;\n]+/)) { const k = t.trim().toLowerCase().replace(/\s+/g, ' '); if (k && !out.includes(k)) out.push(k); }
  return out.slice(0, MAX_TARGETS);
}
// Per target phrase: where it is (title, H1, H2, intro = first 100 words, body) and, when missing, the first slot it
// would fit: the title if title + " | " + phrase stays within 60 characters, else the H1, else a new H2, else the intro.
export function targetPhraseChecks(page, targets) {
  const has = (hay, t) => String(hay || '').toLowerCase().includes(t);
  const title = page.title || '';
  const h1 = (page.headings || []).filter((h) => h.level === 1).map((h) => h.text).join(' | ');
  const h2 = (page.headings || []).filter((h) => h.level === 2).map((h) => h.text).join(' | ');
  const intro = tokenize(page.text || '').slice(0, 100).join(' ');
  const body = String(page.text || '').toLowerCase();
  return targets.map((t) => {
    const at = { title: has(title, t), h1: has(h1, t), h2: has(h2, t), intro: intro.includes(tokenize(t).join(' ')), body: body.includes(t) };
    const count = (body.match(new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
    let fit = null;
    if (!at.title && title.length + 3 + t.length <= TITLE_RANGE[1]) fit = 'title';
    else if (!at.h1) fit = 'H1';
    else if (!at.h2) fit = 'H2';
    else if (!at.intro) fit = 'intro';
    return { phrase: t, title: at.title ? 'yes' : '—', h1: at.h1 ? 'yes' : '—', h2: at.h2 ? 'yes' : '—', intro: at.intro ? 'yes' : '—', body: count, status: at.body ? 'present' : 'missing', fit: fit || 'covered' };
  });
}
export function lengthChecks(page) {
  const tl = (page.title || '').length;
  const ml = (page.metaDescription || '').length;
  const verdict = (n, [lo, hi]) => (!n ? 'missing' : n < lo ? `short (under ${lo})` : n > hi ? `long (over ${hi}, likely truncated)` : 'ok');
  return [
    { item: 'Title tag', value: page.title || '', length: tl, target: `${TITLE_RANGE[0]}-${TITLE_RANGE[1]} characters`, verdict: verdict(tl, TITLE_RANGE) },
    { item: 'Meta description', value: page.metaDescription || '', length: ml, target: `${META_RANGE[0]}-${META_RANGE[1]} characters`, verdict: verdict(ml, META_RANGE) },
  ];
}
export async function rewriteMetaIntro({ page, targets, url }) {
  const intro = tokenize(page.text || '').length ? String(page.text).split(/\s+/).slice(0, 120).join(' ') : '';
  const out = await deps.claude({
    system: `You rewrite the meta description and the opening paragraph of an existing web page so it targets the given keywords. Keep every fact exactly as on the page; add nothing that is not there. Return plain text in exactly this shape:\nTITLE: <title tag, ${TITLE_RANGE[0]}-${TITLE_RANGE[1]} characters>\nMETA: <meta description, ${META_RANGE[0]}-${META_RANGE[1]} characters>\nINTRO: <opening paragraph, 40-80 words, first sentence answers the main keyword directly>`,
    user: `URL: ${url}\nTarget keywords (first = main): ${targets.join(', ')}\nCurrent title: ${page.title || '(none)'}\nCurrent meta description: ${page.metaDescription || '(none)'}\nCurrent opening text: ${intro}`,
    maxTokens: 700,
  });
  const text = String(out.text || '');
  const grab = (k) => (text.match(new RegExp(`^${k}:\\s*(.+)$`, 'mi')) || [])[1]?.trim() || null;
  return { title: grab('TITLE'), meta: grab('META'), intro: grab('INTRO'), raw: text, model: out.model, usage: out.usage };
}

// ---------- content/optimizer ----------
// BUG-038: a saved My Content draft (markdown-ish text) scored like a page: '#'/'##' lines become headings.
export function draftAsPage(doc) {
  const body = String(doc?.body || '');
  const headings = [];
  for (const line of body.split(/\r?\n/)) { const m = /^(#{1,3})\s+(.+)$/.exec(line.trim()); if (m) headings.push({ level: m[1].length, text: m[2].trim() }); }
  const text = body.replace(/^#{1,6}\s+/gm, '').replace(/\s+/g, ' ').trim();
  const h1 = headings.find((h) => h.level === 1)?.text;
  return { title: String(doc?.title || h1 || '').replace(/^Writing:\s*/, ''), metaDescription: '', headings, text, wordCount: tokenize(text).length, finalUrl: null, bytes: body.length, via: `My Content draft #${doc?.id}` };
}
// BUG-038: competitor pages from the top 3, and when fewer than 2 of those can be read, the next results (to #6).
export async function fetchCompetitorPages(organic, { want = 2, first = 3, max = 6 } = {}) {
  const read = async (list) => (await Promise.allSettled((await exactPages(list)).map((o) => fetchSerpPage(o)))).map((r, i) => (r.status === 'fulfilled' ? { rank: list[i].rank, domain: list[i].domain, url: list[i].url, via: r.value.via, finalUrl: r.value.finalUrl, ...htmlToText(r.value.html) } : { rank: list[i].rank, domain: list[i].domain, url: list[i].url, error: r.reason?.message || 'fetch failed' }));
  const out = await read(organic.slice(0, first));
  if (out.filter((p) => p.text).length < want && organic.length > first) out.push(...(await read(organic.slice(first, max))));
  return out;
}

registerTool('content/optimizer', async ({ dfs, input, req, workspace }) => {
  const query = req?.query || {};
  const { url } = input;
  const docId = Number(query.doc || 0);
  const draftDoc = docId && workspace ? await getDoc(workspace.id, docId) : null;
  const targets = parseTargets(input.keyword, query.targets);
  const keyword = targets[0] || '';
  const computed = `Recommended terms = words and two-word phrases that appear in at least 2 of the top-3 competitor pages, which are fetched now (visible text, 15 s timeout; a page that refuses the RankHub agent is retried once with a desktop-browser user agent); when fewer than 2 of them can be fetched, the terms fall back to those in at least 3 of the top-10 titles+snippets and the page says so. Stopwords are removed. Coverage % = share of those terms present on the page. Flesch Reading Ease = 206.835 - 1.015 (words/sentences) - 84.6 (syllables/words). Keyword placement checks the title, the first H1, the URL path, the meta description and the body. ${SCORE_FORMULA} Target keywords: up to ${MAX_TARGETS} comma-separated phrases; the first drives the SERP, placement and score, and with more than one the score adds an SEO check "Target keyword phrases (exact)" (10 points = share of the phrases found word for word in the visible text). Title length target ${TITLE_RANGE[0]}-${TITLE_RANGE[1]} characters, meta ${META_RANGE[0]}-${META_RANGE[1]}. Word-count target = median of the competitor pages fetched now; none when no page could be fetched. The meta + intro rewrite is one Claude call made only when you press its button; it is told to keep every fact from the page. Treat the term list as a prompt, not a rule.`;
  if (docId && !draftDoc) return { state: 'empty', message: `Draft #${docId} is not in this workspace's My Content.`, computed };
  if (!input.run || (!url && !draftDoc) || !keyword) return { state: 'empty', message: `${draftDoc ? `Draft #${draftDoc.id} "${draftDoc.title}" loaded. ` : ''}Enter ${draftDoc ? '' : 'the page URL (or open a saved draft from My Content) and '}the target keyword (up to 5, comma-separated; the first is the main one), then run. One cached SERP call` + priceText(req.auth, ' (about $0.003)', '') + ` plus a fetch of ${draftDoc ? 'the' : 'your page and the'} top-3 competitor pages.`, computed, extra: { draft: draftDoc ? { id: draftDoc.id, title: draftDoc.title } : null } };
  let page;
  if (draftDoc) page = draftAsPage(draftDoc);
  else {
    try {
      const f = await fetchWithFallback(url);
      page = { ...htmlToText(f.html), finalUrl: f.finalUrl, bytes: f.bytes, via: f.via };
    } catch (e) {
      return { state: 'error', message: `Could not fetch ${url}: ${e.message}`, computed };
    }
  }
  let serp;
  try { serp = await serpTop10(dfs, keyword, input.location); } catch (e) { const n = dfsNeeds(e); if (n) return { ...n, computed }; return { state: 'error', message: e.message, computed }; }
  const snippets = serp.organic.map((o) => `${o.title} ${o.description}`);
  // Terms come from the top-3 competitor pages themselves (fetched now, browser-agent retry); snippets are the fallback.
  const fetchedTop = await fetchCompetitorPages(serp.organic);
  const okTop = fetchedTop.filter((p) => p.text).slice(0, 3);
  const fromPages = okTop.length >= 2;
  const terms = fromPages ? sharedTerms(okTop.map((p) => p.text), { minDocs: 2, limit: 40 }) : sharedTerms(snippets, { minDocs: 3, limit: 40 });
  const termSource = fromPages ? `top-${okTop.length} competitor pages (fetched now)` : 'top-10 SERP snippets (competitor pages could not be fetched)';
  const cov = coverage(page.text, terms);
  const fl = flesch(page.text);
  const placement = placementChecks(page, url, keyword);
  const pageTerms = termFrequency(page.text).slice(0, 15);
  // G215: one score for the page, the same score for each fetched competitor (benchmark).
  const targetWords = median(okTop.map((p) => p.wordCount));
  const sc = contentScore({ text: page.text, headings: page.headings, keyword, coveragePct: cov.percent, placement, targetWords, paa: serp.paa, targets });
  // Lane 8: target phrases, title/meta length, word-count target and the Claude-gated meta + intro rewrite.
  const phraseRows = targetPhraseChecks(page, targets);
  const lengthRows = lengthChecks(page);
  const wordTarget = targetWords
    ? { target: targetWords, basis: `median word count of the ${okTop.length} competitor page(s) fetched now` }
    : { target: null, basis: 'no target: no competitor page could be fetched, and SERP snippets carry no page length, so none is estimated' };
  let rewrite = null;
  let rewriteNote;
  if (query.rewrite === '1') {
    if (!claudeReady()) rewriteNote = 'The meta and intro rewrite needs ANTHROPIC_API_KEY. Nothing is drafted without it.';
    else { try { rewrite = await rewriteMetaIntro({ page, targets, url }); } catch (e) { rewriteNote = `Claude: ${e.message}`; } }
  }
  const rewriteHref = `/content/optimizer?${new URLSearchParams({ url, keyword: targets.join(', '), location: String(input.location), run: '1', rewrite: '1' }).toString()}`;
  const compScores = okTop.map((p) => ({ domain: p.domain, score: contentScore({ text: p.text, headings: p.headings, keyword, coveragePct: coverage(p.text, terms).percent, placement: placementChecks(p, p.url, keyword), targetWords, paa: serp.paa }).score })).filter((x) => x.score != null);
  const benchmark = compScores.length ? Math.round(compScores.reduce((n, x) => n + x.score, 0) / compScores.length) : null;
  const failed = fetchedTop.filter((p) => p.error);
  const retried = fetchedTop.filter((p) => p.via && p.via !== 'RankHub agent');
  const fetchNote = failed.length ? `${failed.length} of ${fetchedTop.length} competitor pages could not be fetched even with a browser user agent (${failed.map((p) => p.domain).join(', ')}).${fromPages ? '' : ' Recommended terms and the benchmark therefore come from SERP snippets, not full pages.'}` : retried.length ? `${retried.length} competitor page(s) refused the RankHub agent and were read on the browser-agent retry.` : undefined;
  const g = sc.groups;
  return {
    state: serp.organic.length ? 'ok' : 'empty',
    message: serp.organic.length ? fetchNote : 'The SERP returned no organic results for this keyword and location.',
    verdict: sc.score == null ? undefined : { label: `Content score ${sc.score}`, tone: sc.score >= 70 ? 'good' : sc.score >= 45 ? 'warn' : 'bad', why: benchmark != null ? `Competitor benchmark ${benchmark}` : 'No competitor page fetched for a benchmark' },
    kpis: [
      { label: 'Content score', value: sc.score == null ? '—' : sc.score, sub: benchmark != null ? `of 100 · benchmark ${benchmark} (avg of ${compScores.length} fetched competitor page${compScores.length === 1 ? '' : 's'})` : 'of 100 · no competitor benchmark (pages not fetched)' },
      { label: 'Term coverage', value: cov.percent == null ? '—' : `${cov.percent}%`, sub: `${cov.rows.filter((r) => r.onPage).length} of ${cov.rows.length} top-10 terms` },
      { label: 'Words on page', value: page.wordCount, sub: `${page.headings.length} headings${targetWords ? ` · competitor median ${targetWords}` : ''}` },
      { label: 'Flesch', value: fl.score, sub: fl.grade },
      { label: 'Keyword placement', value: `${placement.filter((p) => p.ok).length}/${placement.length}`, sub: 'title, H1, URL, meta, body' },
      { label: 'AI SEO / SEO / Readability', value: `${g['AI SEO'].earned}/${g['AI SEO'].max} · ${g.SEO.earned}/${g.SEO.max} · ${g.Readability.earned}/${g.Readability.max}`, sub: 'points earned per group' },
    ],
    charts: cov.rows.length ? [{ id: 'cov', type: 'bar', title: 'Top-10 term frequency: in snippets vs on your page', labels: cov.rows.slice(0, 20).map((r) => r.term), datasets: [{ label: 'Top-10 docs containing', data: cov.rows.slice(0, 20).map((r) => r.docs) }, { label: 'On page', data: cov.rows.slice(0, 20).map((r) => r.onPage) }], height: 90 }] : undefined,
    tables: [
      { title: 'Keyword placement', columns: [{ key: 'where', label: 'Where' }, { key: 'status', label: 'Status' }, { key: 'value', label: 'Value' }], rows: placement.map((p) => ({ where: p.where, status: p.ok ? 'yes' : 'missing', value: p.value })) },
      { title: `Recommended terms (source: ${termSource})`, columns: [{ key: 'term', label: 'Term' }, { key: 'docs', label: 'Top-10 docs', align: 'right' }, { key: 'onPage', label: 'On page', align: 'right' }, { key: 'status', label: 'Status' }], rows: cov.rows, note: cov.rows.length ? undefined : 'No term appeared in enough sources.' },
      { title: 'Top-10 results', columns: [{ key: 'rank', label: '#', align: 'right' }, { key: 'title', label: 'Title', link: 'href' }, { key: 'domain', label: 'Domain' }, { key: 'description', label: 'Snippet' }], rows: top10Rows(serp.organic), note: HIDDEN_NOTE },
      { title: 'Competitor pages fetched', columns: [{ key: 'rank', label: '#', align: 'right' }, { key: 'domain', label: 'Domain' }, { key: 'wordCount', label: 'Words', align: 'right' }, { key: 'score', label: 'Score', align: 'right' }, { key: 'status', label: 'Fetch' }], rows: fetchedTop.map((p) => ({ rank: p.rank, domain: p.domain, wordCount: p.wordCount ?? null, score: compScores.find((x) => x.domain === p.domain)?.score ?? null, status: p.error ? `failed: ${p.error}` : `fetched (${p.via})` })), note: fetchNote },
      { title: 'Your page: most used terms', columns: [{ key: 'term', label: 'Term' }, { key: 'count', label: 'Count', align: 'right' }], rows: pageTerms },
      { title: `Improvements (${sc.improvements.length}) by group: AI SEO, SEO, Readability`, columns: [{ key: 'group', label: 'Group' }, { key: 'importance', label: 'Importance' }, { key: 'check', label: 'Check' }, { key: 'fix', label: 'What to do' }], rows: sc.improvements, note: sc.improvements.length ? undefined : 'No improvement found by these checks.' },
      { title: 'Content score breakdown', columns: [{ key: 'group', label: 'Group' }, { key: 'check', label: 'Check' }, { key: 'earned', label: 'Points', align: 'right' }, { key: 'max', label: 'Of', align: 'right' }, { key: 'detail', label: 'Finding' }], rows: sc.checks.map((c) => ({ ...c, earned: c.earned == null ? 'n/a' : c.earned })), note: 'n/a = no input for this check; it is left out of the score.' },
      { title: `Target keywords (${targets.length} of max ${MAX_TARGETS}): exact phrases`, columns: [{ key: 'phrase', label: 'Target phrase' }, { key: 'status', label: 'On page', kind: 'chip' }, { key: 'body', label: 'Times in body', align: 'right' }, { key: 'title', label: 'Title' }, { key: 'h1', label: 'H1' }, { key: 'h2', label: 'H2' }, { key: 'intro', label: 'Intro (first 100 words)' }, { key: 'fit', label: 'Where it would fit' }], rows: phraseRows, note: 'Add up to 5 targets as a comma-separated keyword list; the first is the main keyword (SERP, placement and score). "Where it would fit" = the first missing slot among title (only if it stays within 60 characters), H1, H2, intro.' },
      { title: 'Title, meta and length', columns: [{ key: 'item', label: 'Item' }, { key: 'length', label: 'Length', align: 'right' }, { key: 'target', label: 'Target' }, { key: 'verdict', label: 'Verdict' }, { key: 'value', label: 'Current' }], rows: [...lengthRows, { item: 'Word count', value: `${page.wordCount} words`, length: page.wordCount, target: wordTarget.target ? `about ${wordTarget.target} words` : '—', verdict: wordTarget.target ? (page.wordCount < wordTarget.target * 0.8 ? 'short' : 'ok') : 'no target', basis: wordTarget.basis }], note: `Word-count target: ${wordTarget.basis}.` },
      { title: 'Meta and intro rewrite (Claude)', columns: [{ key: 'item', label: 'Item' }, { key: 'current', label: 'Current' }, { key: 'suggested', label: 'Suggested' }], rows: rewrite ? [{ item: 'Title tag', current: page.title || '', suggested: rewrite.title }, { item: 'Meta description', current: page.metaDescription || '', suggested: rewrite.meta }, { item: 'Intro', current: String(page.text || '').split(/\s+/).slice(0, 60).join(' '), suggested: rewrite.intro }] : [], note: rewrite ? `Drafted by ${rewrite.model || 'Claude'} from the page's own text; check every fact before publishing.` : rewriteNote || (claudeReady() ? 'Press "Draft meta + intro rewrite" above (one Claude call).' : 'Needs ANTHROPIC_API_KEY. Nothing is drafted without it.') },
    ],
    actions: claudeReady() && !rewrite ? [{ label: 'Draft meta + intro rewrite with Claude (one call' + priceText(req.auth, ', about $0.01', '') + ')', href: rewriteHref }] : undefined,
    source: { name: `DataForSEO SERP organic (advanced, cached 7 days) · page fetch (${page.via})`, fetchedAt: serp.fetchedAt, cost: serp.cost, cached: serp.cached },
    computed,
  };
});

// ---------- content/repurpose ----------
registerTool('content/repurpose', async ({ req, workspace, project, input }) => {
  const query = req?.query || {};
  // AISEO-172: this explicit local mode returns before the legacy catalog query,
  // provider checks, URL fetching, and document writes.
  if (query.mode === 'format-packet') {
    const base = { view: 'content-repurpose', state: 'ok', source: { name: 'Approved source text you provide', fetchedAt: new Date(), cost: 0 }, extra: { packetMode: true, packet: null, limits: FORMAT_PACKET_LIMITS } };
    if (!project) return { ...base, state: 'empty', message: 'Choose a project to plan a packet.' };
    if (req.method !== 'POST') return base;
    const body = req.body || {};
    const packet = buildFormatPacket({title:body.title, sourceText:body.sourceText, canonicalUrl:body.canonicalUrl, readerAction:body.readerAction});
    return { ...base, extra: { ...base.extra, packet } };
  }
  const docs = await q('SELECT id, kind, title, body, created_at FROM content_docs WHERE workspace_id = ? AND kind IN ("draft", "brief", "repurpose") ORDER BY id DESC LIMIT 30', [workspace.id]);
  const base = { view: 'content-repurpose', tables: [{ title: 'Documents you can repurpose', columns: DOC_COLUMNS, rows: docs.map(docRow) }], source: { name: 'Claude API', fetchedAt: new Date(), cost: 0, cached: false }, computed: 'Input = a saved document (by id) or a fetched URL (visible text, capped at 12,000 characters). One Claude call per format; the brand rules travel in the system prompt. Output saved to content_docs (kind repurpose).' };
  const formats = { social: '3 social posts (one each for Facebook, LinkedIn and Instagram), each under 120 words, no hashtags spam (max 3), no phone numbers', email: 'one customer email: subject line + 150-220 word body + one call to action', summary: 'a 5-bullet executive summary plus a one-sentence takeaway', faq: '6 FAQ pairs (question + 2-3 sentence answer) suitable for a web page' };
  const format = formats[query.format] ? query.format : 'social';
  if (!claudeReady()) return { ...base, state: 'needs', message: 'Repurposing needs the Claude key.', needs: needsClaude(), extra: { docs, doc: null, claude: false, formats: Object.keys(formats), format } };
  if (!input.run || !(query.doc || query.url)) return { ...base, state: docs.length ? 'ok' : 'empty', message: 'Pick a document or paste a URL, choose a format, and run.', extra: { docs, doc: null, claude: true, formats: Object.keys(formats), format } };
  let sourceText = '';
  let sourceTitle = '';
  try {
    if (query.doc) {
      const d = await getDoc(workspace.id, Number(query.doc));
      if (!d) return { ...base, state: 'error', message: 'Document not found.', extra: { docs, doc: null, claude: true, formats: Object.keys(formats), format } };
      sourceText = d.body || '';
      sourceTitle = d.title;
    } else {
      const f = await deps.fetchPage(String(query.url));
      const t = htmlToText(f.html);
      sourceText = t.text;
      sourceTitle = t.title || String(query.url);
    }
  } catch (e) { return { ...base, state: 'error', message: `Could not load the source: ${e.message}`, extra: { docs, doc: null, claude: true, formats: Object.keys(formats), format } }; }
  try {
    const out = await deps.claude({
      system: `You repurpose existing marketing content for ${project ? `${project.name} (${project.domain})` : 'a local business'}. Produce ${formats[format]}. Keep every fact exactly as in the source; add nothing that is not there. Markdown, with a heading per piece.`,
      user: `Source title: ${sourceTitle}\n\nSource text:\n${sourceText.slice(0, 12000)}`,
      maxTokens: 2500,
    });
    const id = await saveDoc(workspace.id, project?.id, 'repurpose', `${format}: ${sourceTitle}`, out.text, { format, source: query.doc ? `doc:${query.doc}` : String(query.url), model: out.model, usage: out.usage });
    const doc = await getDoc(workspace.id, id);
    return { ...base, state: 'ok', message: `Saved #${id} (${format}).`, kpis: [{ label: 'Format', value: format, sub: sourceTitle.slice(0, 60) }, { label: 'Source words', value: tokenize(sourceText).length }, { label: 'Output words', value: tokenize(out.text).length }, { label: 'Tokens', value: `${out.usage.input ?? '?'} / ${out.usage.output ?? '?'}`, sub: out.model }], extra: { docs, doc, claude: true, formats: Object.keys(formats), format } };
  } catch (e) { return { ...base, state: 'error', message: `Claude: ${e.message}`, extra: { docs, doc: null, claude: true, formats: Object.keys(formats), format } }; }
});

// ---------- content/topic-finder ----------
// Lane 8 (gap 4): topic labels. Thresholds (documented in the page's computed drawer):
//   low-hanging fruit = avg KD < 30 and total volume >= 200
//   niche domination  = total volume < 200 and avg KD < 40
//   balanced growth   = avg KD 30-50 (anything not caught above)
//   competitive       = avg KD > 50; no label when no idea in the cluster has a KD.
export const TOPIC_THRESHOLDS = { lowKd: 30, lowVolume: 200, nicheKd: 40, balancedMaxKd: 50 };
export const TOPIC_LABEL_RULES = `Labels: low-hanging fruit = average KD < ${TOPIC_THRESHOLDS.lowKd} and total volume >= ${TOPIC_THRESHOLDS.lowVolume}; niche domination = total volume < ${TOPIC_THRESHOLDS.lowVolume} and average KD < ${TOPIC_THRESHOLDS.nicheKd}; balanced growth = average KD ${TOPIC_THRESHOLDS.lowKd}-${TOPIC_THRESHOLDS.balancedMaxKd}; competitive = average KD above ${TOPIC_THRESHOLDS.balancedMaxKd}. Rules are checked in that order. Average KD is the mean over the cluster ideas that have a KD (ideas without one are left out, and a cluster with none gets no label).`;
export function topicLabel(volume, avgKd) {
  if (avgKd == null) return null;
  const t = TOPIC_THRESHOLDS;
  if (avgKd < t.lowKd && volume >= t.lowVolume) return 'low-hanging fruit';
  if (volume < t.lowVolume && avgKd < t.nicheKd) return 'niche domination';
  if (avgKd <= t.balancedMaxKd) return 'balanced growth';
  return 'competitive';
}
export function topicStats(keywords) {
  const kds = keywords.map((k) => k.difficulty).filter((v) => v != null && Number.isFinite(Number(v))).map(Number);
  const avgKd = kds.length ? Math.round(kds.reduce((a, b) => a + b, 0) / kds.length) : null;
  const volume = keywords.reduce((n, k) => n + Number(k.volume || 0), 0);
  const mix = {};
  for (const k of keywords) { const i = k.intent || 'unknown'; mix[i] = (mix[i] || 0) + 1; }
  const intentMix = Object.entries(mix).sort((a, b) => b[1] - a[1]).map(([i, n]) => `${i} ${Math.round((n / keywords.length) * 100)}%`).join(' · ');
  return { volume, avgKd, kdCount: kds.length, intentMix, label: topicLabel(volume, avgKd) };
}
const cap1 = (x) => String(x || '').replace(/^./, (c) => c.toUpperCase());
// Template title ideas (no Claude): built only from the cluster's own keywords; labelled "template" on the card.
export function templateTitles(seed, card) {
  const kws = card.keywords.map((k) => k.keyword);
  const [k1 = seed, k2 = k1, k3 = k2] = kws;
  const qIdea = (card.questionIdeas || [])[0];
  const out = [
    `${cap1(k1)}: a local guide`,
    qIdea ? `${cap1(qIdea.replace(/\?$/, ''))}?` : `What to know before choosing ${k2}`,
    k3 !== k2 ? `${cap1(k2)} or ${k3}: how to choose` : `How to choose ${k2}`,
    `Questions to ask before ${k1}`,
    `${cap1(card.head)} checklist: ${seed}`,
  ];
  return [...new Set(out)].slice(0, 5);
}
export async function claudeTitles(seed, cards) {
  const input = cards.map((c) => ({ topic: c.head, keywords: c.keywords.map((k) => k.keyword), questions: c.questionIdeas || [] }));
  const out = await deps.claude({
    system: 'You write blog and landing-page title ideas for a local business. Return JSON only: an object whose keys are the topic names given and whose values are arrays of exactly 5 titles (each under 65 characters). Use the keywords given; never put a number, price, year, statistic, award or claim in a title unless it is in the input.',
    user: `Seed keyword: ${seed}\nTopics:\n${JSON.stringify(input)}`,
    maxTokens: 2000,
  });
  const m = String(out.text || '').match(/\{[\s\S]*\}/);
  let parsed = {};
  try { parsed = m ? JSON.parse(m[0]) : {}; } catch { parsed = {}; }
  const titles = {};
  for (const c of cards) if (Array.isArray(parsed[c.head])) titles[c.head] = parsed[c.head].map((t) => String(t).slice(0, 120)).filter(Boolean).slice(0, 5);
  return { titles, model: out.model, usage: out.usage };
}

registerTool('content/topic-finder', async ({ req, dfs, input, project, workspace }) => {
  const query = req?.query || {};
  const computed = 'Ideas = dataforseo_labs/google/keyword_ideas (broad match, up to 100 ideas with volume > 0, ordered by volume, US national database because Labs does not take city codes; cached 30 days). Clusters group ideas by the first head word that is not in the seed; a cluster card sums the monthly volume of its ideas. Ideas that match only part of the seed are hidden (stem match on every seed word; half the words when fewer than 8 ideas match all). Questions are ideas that start with a question word. The mind-map draws the seed, the top 8 clusters by volume and the 3 largest ideas. Nothing is estimated: a missing volume stays blank.';
  if (!input.keyword) return { state: 'empty', message: 'Enter a seed keyword. One Labs keyword_ideas call is run first' + priceText(req.auth, ', about $0.02 (list price)', '') + ', cached 30 days; a cached re-read is free.', computed, source: { name: 'DataForSEO Labs keyword_ideas (not run)', cost: 0 } };
  if (!input.run) return { state: 'empty', message: `Ready to run "${input.keyword}". ${priceText(req.auth, 'Price: about $0.02 for one un-cached Labs call; $0 if cached. ', 'Cached results are free. ')}Press Run to spend it.`, computed, source: { name: 'DataForSEO Labs keyword_ideas (not run)', cost: 0 } };
  let ideas;
  try { ideas = await keywordIdeas(dfs, input.keyword); } catch (e) { const n = dfsNeeds(e); if (n) return { ...n, computed }; return { state: 'error', message: e.message, computed }; }
  const rel = relevantIdeas(input.keyword, ideas.items);
  const { clusters, questions } = clusterIdeas(input.keyword, rel.items);
  const top = clusters.slice(0, 12);
  const briefHref = (kw) => `/content/brief-generator?keyword=${encodeURIComponent(kw)}&run=1${project ? `&project=${project.id}` : ''}`;
  const cards = clusters.slice(0, 12).map((c) => ({
    head: c.head, volume: c.volume, count: c.count, top: c.top,
    keywords: c.keywords.slice(0, 5).map((k) => ({ keyword: k.keyword, volume: k.volume })),
    questions: c.keywords.filter((k) => questions.includes(k)).length,
    questionIdeas: c.keywords.filter((k) => questions.includes(k)).slice(0, 3).map((k) => k.keyword),
    brief: briefHref(`${input.keyword} ${c.head}`.trim()),
    ...topicStats(c.keywords),
  }));
  // Lane 8: 5 title ideas per card. Claude only on action=titles (explicit, one call for all cards, saved per seed +
  // location in lane8_notes and re-read at $0); otherwise templates from the card's own keywords, labelled as such.
  const titleKey = `${input.keyword.toLowerCase()}|${input.location}`.slice(0, 191);
  let titleNote = null;
  let titleSource = 'template';
  let saved = workspace ? await one('SELECT body, model, created_at FROM lane8_notes WHERE workspace_id = ? AND kind = "topic_titles" AND cache_key = ? ORDER BY id DESC LIMIT 1', [workspace.id, titleKey]).catch(() => null) : null;
  if (String(query.action || '') === 'titles' && cards.length) {
    if (!claudeReady()) titleNote = 'Claude titles need ANTHROPIC_API_KEY; template titles are shown.';
    else {
      try {
        const t = await claudeTitles(input.keyword, cards);
        if (workspace) await q('INSERT INTO lane8_notes (workspace_id, project_id, kind, cache_key, body, model) VALUES (?, ?, "topic_titles", ?, ?, ?)', [workspace.id, project?.id || null, titleKey, JSON.stringify(t.titles), t.model || null]);
        saved = { body: JSON.stringify(t.titles), model: t.model, created_at: new Date() };
      } catch (e) { titleNote = `Claude: ${e.message}. Template titles are shown.`; }
    }
  }
  const savedTitles = saved ? (parseJson(saved.body) || {}) : {};
  for (const c of cards) {
    if (Array.isArray(savedTitles[c.head]) && savedTitles[c.head].length) { c.titles = savedTitles[c.head]; c.titleSource = `Claude${saved.model ? ` (${saved.model})` : ''}`; titleSource = 'claude'; }
    else { c.titles = templateTitles(input.keyword, c); c.titleSource = 'template from the cluster keywords'; }
  }
  const titlesHref = `/content/topic-finder?keyword=${encodeURIComponent(input.keyword)}&location=${input.location}&run=1&action=titles${project ? `&project=${project.id}` : ''}`;
  // G201: top-3 ranking headlines + PAA questions per card. One SERP call per card's top keyword, only on
  // action=headlines, priced first (cached calls are $0), cached 7 days and shared with the other SERP tools.
  const cardTasks = cards.map((c) => serpTask(c.top || input.keyword, input.location));
  const cachedFlags = await Promise.all(cardTasks.map((t) => isCached('serp/google/organic/live/advanced', t)));
  const uncached = cachedFlags.filter((x) => !x).length;
  const headlinePrice = { calls: cards.length, uncached, usd: Math.round(uncached * SERP_PRICE * 1000) / 1000 };
  const headlineHref = `/content/topic-finder?keyword=${encodeURIComponent(input.keyword)}&location=${input.location}&run=1&action=headlines${project ? `&project=${project.id}` : ''}`;
  let headlineCost = 0;
  let headlinesRan = false;
  let headlineErrors = 0;
  if (String(query.action || '') === 'headlines' && cards.length) {
    headlinesRan = true;
    const res = await Promise.allSettled(cards.map((c) => serpTop10(dfs, c.top || input.keyword, input.location)));
    res.forEach((r, i) => {
      if (r.status !== 'fulfilled') { headlineErrors++; cards[i].headlineError = r.reason?.message || 'SERP failed'; return; }
      headlineCost += Number(r.value.cost || 0);
      cards[i].headlines = r.value.organic.slice(0, 3).map((o) => ({ title: o.title, url: exactPageUrl(o), domain: o.domain }));
      cards[i].paa = r.value.paa.slice(0, 3);
    });
  }
  return {
    state: ideas.items.length ? 'ok' : 'empty',
    message: ideas.items.length ? undefined : `No keyword ideas with volume for "${input.keyword}".`,
    view: 'content-topic-finder',
    extra: { cards, svg: rel.items.length ? mindMapSvg(input.keyword, clusters) : '', headlinePrice, headlineHref, headlinesRan, headlineCost, headlineErrors, titlesHref, titleSource, titleNote, claude: claudeReady(), labelRules: TOPIC_LABEL_RULES },
    kpis: [
      { label: 'Ideas', value: rel.items.length, sub: rel.hidden ? `volume > 0, US; ${rel.hidden} off-topic hidden` : 'volume > 0, US' },
      { label: 'Clusters', value: clusters.length, sub: 'by head word' },
      { label: 'Questions', value: questions.length, sub: 'question-form ideas' },
      { label: 'Total volume', value: rel.items.reduce((n, i) => n + Number(i.volume || 0), 0), sub: 'monthly searches, summed' },
    ],
    charts: top.length ? [{ id: 'clusters', type: 'bar', title: 'Cluster volume (top 12)', labels: top.map((c) => c.head), datasets: [{ label: 'Monthly volume', data: top.map((c) => c.volume) }], height: 80 }] : undefined,
    tables: [
      { title: 'Clusters', columns: [{ key: 'head', label: 'Cluster' }, { key: 'count', label: 'Ideas', align: 'right' }, { key: 'volume', label: 'Volume', align: 'right' }, { key: 'avgKd', label: 'Avg KD', align: 'right' }, { key: 'label', label: 'Label', kind: 'chip' }, { key: 'intentMix', label: 'Intent mix' }, { key: 'top', label: 'Top keyword' }, { key: 'examples', label: 'Examples' }], rows: clusters.map((c) => { const st = topicStats(c.keywords); return { head: c.head, count: c.count, volume: c.volume, avgKd: st.avgKd, label: st.label, intentMix: st.intentMix, top: c.top, examples: c.keywords.slice(1, 4).map((k) => k.keyword).join(' · ') }; }) },
      { title: 'Questions', columns: [{ key: 'keyword', label: 'Question' }, { key: 'volume', label: 'Volume', align: 'right' }, { key: 'difficulty', label: 'KD', align: 'right' }, { key: 'intent', label: 'Intent' }], rows: questions, note: questions.length ? undefined : 'No question-form ideas.' },
      { title: 'All ideas', columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'volume', label: 'Volume', align: 'right' }, { key: 'cpc', label: 'CPC', align: 'right', kind: 'usd' }, { key: 'difficulty', label: 'KD', align: 'right' }, { key: 'intent', label: 'Intent' }], rows: rel.items },
    ],
    source: { name: `DataForSEO Labs keyword_ideas (US)${headlinesRan ? ` + ${cards.length} SERP calls for card headlines` : ''}`, fetchedAt: ideas.fetchedAt, cost: Math.round((Number(ideas.cost || 0) + headlineCost) * 10000) / 10000, cached: ideas.cached && headlinesRan ? headlineCost === 0 : ideas.cached },
    computed: `${computed} ${TOPIC_LABEL_RULES} Title ideas: Claude writes 5 per card only when you press "Write title ideas with Claude" (one call for all cards, saved per seed and location and re-shown at $0); otherwise 5 template titles are built from the card's own top keywords and question ideas, and the card says which. Card headlines (on request): one serp/google/organic/live/advanced call per card for the card's top keyword in ${locationName(input.location)} (depth 10, cached 7 days, $${SERP_PRICE} list price each); the card shows the top 3 organic titles and up to 3 People Also Ask questions from that SERP, plus question-form ideas from the cluster.`,
  };
});

// ---------- content/brief-generator ----------
// Keyword suggestion from a page (URL prefill): the H1, else the title before a "|" or " - " separator.
export function suggestKeyword({ title = '', headings = [] } = {}) {
  const h1 = headings.find((h) => h.level === 1)?.text || '';
  const base = (h1 || String(title).split(/\s[|\-–—:]\s|\s\|\s?/)[0] || '').toLowerCase().replace(/[^a-z0-9'\s-]/g, ' ').replace(/\s+/g, ' ').trim();
  return base.split(' ').slice(0, 8).join(' ');
}

// Pulls "Recommended title" and "Meta description" out of a brief written by Claude (same line after a colon,
// or the next non-empty line under a heading with that name). Returns '' when absent; nothing is made up.
export function extractTitleMeta(text) {
  const lines = String(text || '').split(/\r?\n/);
  const clean = (v) => String(v || '').replace(/^[\s>*#-]+/, '').replace(/\*\*/g, '').replace(/\s*\(\d+\s*char[a-z]*\)\s*$/i, '').trim().replace(/^["'“]+|["'”]+$/g, '').trim();
  const find = (re) => {
    for (let i = 0; i < lines.length; i++) {
      if (!re.test(lines[i])) continue;
      const after = lines[i].split(/:\s*/).slice(1).join(': ');
      if (clean(after)) return clean(after);
      for (let j = i + 1; j < lines.length; j++) if (lines[j].trim()) return clean(lines[j]);
    }
    return '';
  };
  return { title: find(/recommended title|^\W*title\b/i), meta: find(/meta description/i) };
}

export const STRUCTURE_MAX_PAGES = 6;

registerTool('content/brief-generator', async ({ req, dfs, workspace, project, input }) => {
  const query = req?.query || {};
  const computed = `Brief data = the top-10 organic results (title, URL, snippet), People Also Ask questions and related searches from one cached SERP call, plus the terms shared by 3+ snippets. Structure = the H1-H3 headings of the chosen competitor pages (default: the top 5), fetched now with our own HTTP fetch and parsed with cheerio (a page that refuses the RankHub agent is retried once with a browser user agent; a page that still fails shows no structure, never a guessed one). Secondary keywords = DataForSEO Labs keyword_ideas for the keyword (US database, up to 100 ideas, off-topic ideas hidden), shown with Labs intent, volume and keyword difficulty; free when the Topic Finder already fetched it (cached 30 days), otherwise one $${LABS_PRICE} call on request. With the Claude key the outline is generated from that data only (no outside facts); without it the raw brief data is shown and nothing is invented. Saved to content_docs (kind brief). Title 30-60 and meta description 50-160 characters are the length ranges the counters check.`;
  const claudeOn = claudeReady();
  // URL prefill: no keyword yet, a page URL given -> suggest the keyword from its H1/title. A plain fetch, no paid call.
  if (input.url && !input.keyword) {
    let prefill = { url: input.url, keyword: '', title: '', h1: '' };
    try {
      const f = await fetchWithFallback(input.url);
      const t = htmlToText(f.html);
      prefill = { url: input.url, keyword: suggestKeyword(t), title: t.title, h1: t.headings.find((h) => h.level === 1)?.text || '' };
    } catch (e) {
      return { state: 'empty', message: `Could not read ${input.url} to suggest a keyword (${e.message}). Type the target keyword and run.`, computed, view: 'content-editor', extra: { doc: null, claude: claudeOn, prefill } };
    }
    return { state: 'empty', message: prefill.keyword ? `Suggested keyword from the page: "${prefill.keyword}" (from its ${prefill.h1 ? 'H1' : 'title'}). Check it and press Run: one SERP call${priceText(req.auth, ` (about $${SERP_PRICE}, $0 if cached)`)}${claudeOn ? ' plus one Claude call' : ''}.` : 'The page has no H1 or title to suggest a keyword from. Type the target keyword and run.', computed, view: 'content-editor', extra: { doc: null, claude: claudeOn, prefill } };
  }
  if (!input.run || !input.keyword) return { state: 'empty', message: 'Enter the target keyword (or a page URL to suggest one) and run. One cached SERP call' + priceText(req.auth, ' (about $0.003)', '') + ' plus one Claude call when the key is present.', computed, view: 'content-editor', extra: { doc: null, claude: claudeOn } };
  let serp;
  try { serp = await serpTop10(dfs, input.keyword, input.location); } catch (e) { const n = dfsNeeds(e); if (n) return { ...n, computed }; return { state: 'error', message: e.message, computed }; }
  const terms = sharedTerms(serp.organic.map((o) => `${o.title} ${o.description}`), { minDocs: 3, limit: 30 });
  // G202: chosen competitor pages -> H1-H3 structure.
  const picked = [].concat(query.pick || []).map(Number).filter((n) => n > 0);
  const chosenSerp = await exactPages((picked.length ? serp.organic.filter((o) => picked.includes(Number(o.rank))) : serp.organic.slice(0, 5)).slice(0, STRUCTURE_MAX_PAGES));
  const chosen = chosenSerp.map((o) => ({ rank: o.rank, domain: o.domain, url: o.url, title: o.title, ...(o.url_exact === false ? { url_exact: false } : {}) }));
  const addUrl = String(query.add_url || '').trim();
  if (addUrl && /^https?:\/\//i.test(addUrl) && chosen.length < STRUCTURE_MAX_PAGES + 1) { let d = ''; try { d = new URL(addUrl).hostname.replace(/^www\./, ''); } catch { d = ''; } if (d) chosen.push({ rank: 'added', domain: d, url: addUrl, title: '' }); }
  const structure = (await Promise.allSettled(chosen.map((c) => fetchSerpPage(c)))).map((r, i) => {
    if (r.status !== 'fulfilled') return { ...chosen[i], error: r.reason?.message || 'fetch failed', headings: [] };
    const t = htmlToText(r.value.html);
    return { ...chosen[i], via: r.value.via, headings: t.headings.slice(0, 40), words: t.wordCount };
  });
  const structureRows = structure.flatMap((p) => (p.error ? [{ page: `#${p.rank} ${p.domain}`, level: '—', heading: `fetch failed: ${p.error} (no structure shown)`, url: exactPageUrl(p) }] : p.headings.length ? p.headings.map((h) => ({ page: `#${p.rank} ${p.domain}`, level: `H${h.level}`, heading: `${'  '.repeat(h.level - 1)}${h.text}`, url: p.url })) : [{ page: `#${p.rank} ${p.domain}`, level: '—', heading: 'no H1-H3 headings on this page', url: p.url }]));
  // G203: secondary keywords from Labs (cached = free; otherwise one priced call on request).
  const labsTask = ideasTask(input.keyword);
  const labsCached = await isCached('dataforseo_labs/google/keyword_ideas/live', labsTask);
  let secondary = null;
  let labsCost = 0;
  let labsError = null;
  if (labsCached || String(query.kw || '') === '1') {
    try {
      const ideas = await keywordIdeas(dfs, input.keyword);
      labsCost = Number(ideas.cost || 0);
      const rel = relevantIdeas(input.keyword, ideas.items);
      secondary = { rows: rel.items.filter((it) => it.keyword !== input.keyword.toLowerCase()).slice(0, 40), hidden: rel.hidden, cached: ideas.cached };
    } catch (e) { labsError = e.message; }
  }
  const base = `/content/brief-generator?keyword=${encodeURIComponent(input.keyword)}&location=${input.location}&run=1${project ? `&project=${project.id}` : ''}${picked.map((n) => `&pick=${n}`).join('')}`;
  const kwHref = `${base}&kw=1&step=structure`;
  const tables = [
    { title: 'Top-10 results', columns: [{ key: 'rank', label: '#', align: 'right' }, { key: 'title', label: 'Title', link: 'href' }, { key: 'domain', label: 'Domain' }, { key: 'description', label: 'Snippet' }], rows: top10Rows(serp.organic), note: HIDDEN_NOTE },
    { title: 'People also ask', columns: [{ key: 'q', label: 'Question' }], rows: serp.paa.map((x) => ({ q: x })), note: serp.paa.length ? undefined : 'No PAA box in this SERP.' },
    { title: 'Shared terms (3+ snippets)', columns: [{ key: 'term', label: 'Term' }, { key: 'docs', label: 'Docs', align: 'right' }, { key: 'count', label: 'Count', align: 'right' }], rows: terms },
    { title: 'Related searches', columns: [{ key: 'q', label: 'Search' }], rows: serp.related.map((x) => ({ q: x })), note: serp.related.length ? undefined : 'No related searches returned.' },
    { title: `Structure of the chosen competitor pages (${structure.filter((p) => !p.error).length} of ${structure.length} read)`, columns: [{ key: 'page', label: 'Page', link: 'url' }, { key: 'level', label: 'Level' }, { key: 'heading', label: 'Heading' }], rows: structureRows, note: 'H1-H3 headings as published on each page, in page order. Pick other pages in the panel above.' },
    { title: 'Secondary keywords', columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'intent', label: 'Intent' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'difficulty', label: 'KD', align: 'right' }, { key: 'cpc', label: 'CPC', align: 'right', kind: 'usd' }], rows: secondary?.rows || [], note: secondary ? `DataForSEO Labs keyword_ideas, US${secondary.cached ? priceText(req.auth, ' (cached, $0)') : ''}${secondary.hidden ? `; ${secondary.hidden} off-topic ideas hidden` : ''}.` : labsError ? `Labs call failed: ${labsError}` : `Not fetched yet. One Labs keyword_ideas call${priceText(req.auth, `, about $${LABS_PRICE}`)} (cached 30 days). Use "Fetch secondary keywords" above.` },
  ];
  const kpis = [
    { label: 'Results', value: serp.organic.length, sub: locationName(input.location) },
    { label: 'PAA questions', value: serp.paa.length },
    { label: 'Shared terms', value: terms.length, sub: 'in 3+ snippets' },
    { label: 'Structure', value: `${structure.filter((p) => !p.error).length}/${structure.length}`, sub: 'competitor pages read' },
    { label: 'Secondary keywords', value: secondary ? secondary.rows.length : '—', sub: secondary ? 'Labs, intent + volume + KD' : `not fetched${priceText(req.auth, ` ($${LABS_PRICE})`)}` },
    { label: 'Claude outline', value: claudeOn ? 'yes' : 'no key', sub: claudeOn ? config.anthropicModel : 'raw brief data only' },
  ];
  const source = { name: 'DataForSEO SERP organic (advanced)' + (secondary ? ' + Labs keyword_ideas' : '') + ' · page fetch' + (claudeOn ? ' · Claude' : ''), fetchedAt: serp.fetchedAt, cost: Math.round((Number(serp.cost || 0) + labsCost) * 10000) / 10000, cached: serp.cached && labsCost === 0 };
  const picker = { organic: serp.organic.map((o) => ({ rank: o.rank, domain: o.domain, title: o.title, url: o.url, checked: chosen.some((c) => c.rank === o.rank) })), addUrl, kwHref, labsCached, secondaryFetched: !!secondary };
  const extraBase = { claude: claudeOn, picker, editable: true };
  if (!serp.organic.length) return { state: 'empty', message: 'No organic results for this keyword and location.', kpis, tables, source, computed, view: 'content-editor', extra: { doc: null, ...extraBase } };
  const skipOutline = String(query.step || '') === 'structure';
  if (!claudeOn) return { state: 'ok', message: 'Brief data below. Add ANTHROPIC_API_KEY to get a written outline from it.', needs: needsClaude(), kpis, tables, source, computed, view: 'content-editor', extra: { doc: null, ...extraBase } };
  if (skipOutline) return { state: 'ok', message: 'Structure and keywords updated. Press "Write outline from this" to spend one Claude call.', kpis, tables, source, computed, view: 'content-editor', extra: { doc: null, ...extraBase } };
  try {
    const structureText = structure.filter((p) => !p.error && p.headings.length).map((p) => `#${p.rank} ${p.domain}:\n${p.headings.map((h) => `${'  '.repeat(h.level - 1)}H${h.level} ${h.text}`).join('\n')}`).join('\n\n');
    const secondaryText = secondary?.rows?.length ? secondary.rows.slice(0, 15).map((r) => `${r.keyword} (${r.intent || 'intent n/a'}, vol ${r.volume ?? 'n/a'}, KD ${r.difficulty ?? 'n/a'})`).join('\n') : '';
    const out = await deps.claude({
      system: 'You write SEO content briefs. From the SERP data provided (and nothing else), produce Markdown with: Search intent (one line), Recommended title (30-60 chars), Meta description (50-160 chars), Outline (H2/H3 with one line of guidance each; use the competitor structure to see what the top pages cover, never copy their headings word for word), Questions to answer, Terms to include, Secondary keywords to use (only from the list given), and Angle vs the top results (what they miss). Do not invent statistics or facts; where the writer must verify something write [verify].',
      user: `Target keyword: ${input.keyword}\nLocation: ${locationName(input.location)}${project ? `\nSite: ${project.domain}` : ''}\n\nTop 10:\n${serp.organic.map((o) => `${o.rank}. ${o.title} (${o.domain}) - ${o.description}`).join('\n')}\n\nPeople also ask:\n${serp.paa.join('\n') || '(none)'}\n\nRelated searches:\n${serp.related.join(', ') || '(none)'}\n\nShared terms: ${terms.map((t) => t.term).join(', ')}${structureText ? `\n\nCompetitor structure (H1-H3):\n${structureText.slice(0, 6000)}` : ''}${secondaryText ? `\n\nSecondary keywords (Labs):\n${secondaryText}` : ''}`,
      maxTokens: 2500,
    });
    const tm = extractTitleMeta(out.text);
    const id = await saveDoc(workspace.id, project?.id, 'brief', `Brief: ${input.keyword}`, out.text, { keyword: input.keyword, location: input.location, model: out.model, usage: out.usage, seo_title: tm.title, meta_description: tm.meta, serp: { organic: serp.organic, paa: serp.paa, related: serp.related, terms }, structure: structure.map((p) => ({ rank: p.rank, domain: p.domain, url: p.url, error: p.error || null, headings: p.headings })), secondary: secondary?.rows?.slice(0, 40) || null });
    const doc = await getDoc(workspace.id, id);
    return { state: 'ok', message: `Brief #${id} saved.`, kpis, tables, source, computed, view: 'content-editor', extra: { doc, ...extraBase } };
  } catch (e) {
    return { state: 'error', message: `Claude: ${e.message}. The brief data is still shown below.`, kpis, tables, source, computed, view: 'content-editor', extra: { doc: null, ...extraBase } };
  }
});

// ---------- G46: version history ----------
// Every overwrite of a content_docs body first copies the current text into content_doc_versions.
export async function snapshotVersion(workspaceId, doc, note) {
  await q('INSERT INTO content_doc_versions (doc_id, workspace_id, title, body, words, note) VALUES (?, ?, ?, ?, ?, ?)', [doc.id, workspaceId, String(doc.title || '').slice(0, 255), doc.body || '', tokenize(doc.body || '').length, note ? String(note).slice(0, 191) : null]);
}

export async function listVersions(workspaceId, docId) {
  return q('SELECT id, doc_id, title, words, note, created_at FROM content_doc_versions WHERE workspace_id = ? AND doc_id = ? ORDER BY id DESC LIMIT 50', [workspaceId, docId]);
}

export async function getVersion(workspaceId, versionId) {
  return one('SELECT * FROM content_doc_versions WHERE workspace_id = ? AND id = ?', [workspaceId, versionId]);
}

// Saves a body (and optional seo title / meta description) over a doc, keeping the previous text as a version.
export async function saveDocBody(workspaceId, doc, { body, title, seoTitle, metaDescription, note, autoCheckpoint = false } = {}) {
  const nextBody = String(body ?? doc.body ?? '').slice(0, 200000);
  const nextTitle = String(title || doc.title).slice(0, 255);
  const meta = { ...(doc.meta || {}), edited_at: new Date().toISOString() };
  if (seoTitle != null) meta.seo_title = String(seoTitle).slice(0, 300);
  if (metaDescription != null) meta.meta_description = String(metaDescription).slice(0, 500);
  const changed = nextBody !== String(doc.body || '') || nextTitle !== String(doc.title || '') ||
    (seoTitle != null && meta.seo_title !== String(doc.meta?.seo_title || '')) ||
    (metaDescription != null && meta.meta_description !== String(doc.meta?.meta_description || ''));
  if (!changed) return false;
  if (autoCheckpoint) {
    const last = await one('SELECT note, created_at FROM content_doc_versions WHERE workspace_id=? AND doc_id=? ORDER BY id DESC LIMIT 1', [workspaceId, doc.id]);
    const withinCheckpointWindow = last?.note === 'autosave checkpoint' && Date.now() - new Date(last.created_at).getTime() < 10 * 60 * 1000;
    if (!withinCheckpointWindow) await snapshotVersion(workspaceId, doc, 'autosave checkpoint');
  } else await snapshotVersion(workspaceId, doc, note || 'before save');
  meta.edited_at = new Date().toISOString();
  await q('UPDATE content_docs SET body = ?, title = ?, meta = ? WHERE id = ? AND workspace_id = ?', [nextBody, nextTitle, JSON.stringify(meta), doc.id, workspaceId]);
  return true;
}

const VERSION_COLUMNS = [{ key: 'created', label: 'Saved (UTC)' }, { key: 'words', label: 'Words', align: 'right' }, { key: 'note', label: 'Note' }, { key: 'open', label: '', link: 'href' }];

// ---------- content/my-content ----------
registerTool('content/my-content', async ({ req, workspace, project }) => {
  const query = req?.query || {};
  const kinds = ['draft', 'brief', 'repurpose', 'post', 'reply', 'writing', 'pitch'];
  const kind = kinds.includes(query.kind) ? query.kind : null;
  // Edit in place: POST action=save&doc_id=&body= (the tool page accepts POST bodies merged into the query).
  // The previous text is kept in content_doc_versions; action=restore&version= brings an old version back (also versioned).
  let flash = null;
  // New document (POST action=create): starts a blank draft (or one with pasted text) that opens in the editor.
  if (req?.method === 'POST' && query.action === 'create') {
    const newKind = kinds.includes(query.new_kind) ? query.new_kind : 'draft';
    const title = String(query.new_title || '').trim().slice(0, 255) || 'Untitled';
    const id = await saveDoc(workspace.id, project?.id, newKind, title, String(query.body ?? '').slice(0, 200000), { created_in: 'my-content' });
    query.doc = String(id);
    flash = `Created ${newKind} #${id}. Edit it below; every save keeps the previous text.`;
  }
  // Delete (POST action=delete): removes the document and its version history. Owner-scoped like every read.
  if (req?.method === 'POST' && query.action === 'delete' && query.doc_id) {
    const target = await getDoc(workspace.id, Number(query.doc_id));
    if (!target) flash = 'That document was not found.';
    else {
      await q('DELETE FROM content_doc_versions WHERE doc_id = ?', [target.id]);
      await q('DELETE FROM content_docs WHERE id = ? AND workspace_id = ?', [target.id, workspace.id]);
      delete query.doc;
      flash = `Deleted doc #${target.id} ("${target.title}") and its history.`;
    }
  }
  if (req?.method === 'POST' && ['save', 'autosave', 'restore'].includes(query.action) && query.doc_id) {
    const target = await getDoc(workspace.id, Number(query.doc_id));
    if (!target || !kinds.includes(target.kind)) flash = 'That document was not found.';
    else if (query.action === 'save' || query.action === 'autosave') {
      const body = String(query.body ?? '').slice(0, 200000);
      const changed = await saveDocBody(workspace.id, target, { body, seoTitle: query.seo_title, metaDescription: query.meta_description, note: 'before edit', autoCheckpoint: query.action === 'autosave' });
      query.doc = String(target.id);
      flash = query.action === 'autosave'
        ? (changed ? `Autosaved doc #${target.id}.` : 'No changes to save.')
        : (changed ? `Saved doc #${target.id} (${tokenize(body).length} words). The previous text is in the version history.` : 'No changes to save.');
    } else {
      const v = await getVersion(workspace.id, Number(query.version));
      if (!v || v.doc_id !== target.id) flash = 'That version was not found.';
      else {
        await saveDocBody(workspace.id, target, { body: v.body, note: `before restoring version #${v.id}` });
        query.doc = String(target.id);
        flash = `Restored version #${v.id} into doc #${target.id}.`;
      }
    }
  }
  const docs = await q(`SELECT id, kind, title, body, created_at FROM content_docs WHERE workspace_id = ? ${kind ? 'AND kind = ?' : ''} ORDER BY id DESC LIMIT 200`, kind ? [workspace.id, kind] : [workspace.id]);
  const doc = query.doc ? await getDoc(workspace.id, Number(query.doc)) : null;
  let versions = [];
  let viewVersion = null;
  if (doc) {
    versions = (await listVersions(workspace.id, doc.id)).map((v) => ({ id: v.id, created: new Date(v.created_at).toISOString().slice(0, 16).replace('T', ' '), words: v.words, note: v.note, open: 'view', href: `/content/my-content?doc=${doc.id}&version=${v.id}` }));
    if (query.version) { const v = await getVersion(workspace.id, Number(query.version)); if (v && v.doc_id === doc.id) viewVersion = v; }
  }
  const tables = [{ title: kind ? `${kind} documents` : 'All documents', columns: DOC_COLUMNS, rows: docs.map(docRow) }];
  if (doc) tables.push({ title: `Version history of doc #${doc.id} (${versions.length})`, columns: VERSION_COLUMNS, rows: versions, note: versions.length ? 'Each save keeps the text it replaced. Open a version to read it or restore it.' : 'No earlier versions yet; the first save creates one.' });
  return {
    state: docs.length ? 'ok' : 'empty',
    message: docs.length ? undefined : 'Nothing saved yet.',
    flash,
    kpis: kinds.map((k) => ({ label: k, value: docs.filter((d) => d.kind === k).length })).slice(0, 4),
    tables,
    view: 'content-editor',
    extra: { doc, claude: claudeReady(), kinds, kind, editable: true, versions, viewVersion },
    source: { name: 'RankHub database (content_docs, content_doc_versions)', fetchedAt: new Date(), cost: 0, cached: true },
    computed: 'Rows are content_docs for this workspace; open one to read the body. New creates a document (POST); Delete removes it and its history (POST). Save writes the body back to content_docs and first copies the text it replaces into content_doc_versions, so every earlier state can be read or restored (a restore is itself versioned).',
  };
});

// ---------- G46 + G206: Writing Assistant drafts, history and Smart Writer ----------
// Wraps the seo/writing-assistant handler (registered in seo.js, which loads first): drafts are saved as
// content_docs kind "writing" with a version per save; Smart Writer rephrases or continues a selected
// paragraph through the Claude lane (needs-key card without ANTHROPIC_API_KEY). The base scoring is unchanged.
export const SMART_MODES = {
  rephrase: { label: 'Rephrase', min: 5, max: 200, system: 'Rewrite the given passage so it reads more clearly. Keep every fact, number and name exactly as given; add nothing new. Keep roughly the same length. Return only the rewritten passage.' },
  simplify: { label: 'Simplify', min: 5, max: 200, system: 'Rewrite the given passage in plainer, shorter sentences for an 8th-grade reader. Keep every fact, number and name exactly as given; add nothing new. Return only the rewritten passage.' },
  compose: { label: 'Compose next', min: 3, max: 300, system: 'Write the next paragraph (about 100 words) that continues the given passage for the same reader and keyword. Use only facts that appear in the passage or the draft context; where a fact would be needed write [confirm: ...]. Return only the new paragraph.' },
};

export async function smartWrite({ mode, selection, keyword, context }) {
  const m = SMART_MODES[mode];
  if (!m) return { error: 'Unknown Smart Writer mode.' };
  const words = tokenize(selection).length;
  if (words < m.min) return { error: `Select at least ${m.min} words in the draft first (selected ${words}).` };
  if (words > m.max) return { error: `Select at most ${m.max} words (selected ${words}); work paragraph by paragraph.` };
  if (!claudeReady()) return { needs: needsClaude() };
  const out = await deps.claude({ system: `${m.system}${keyword ? ` Target keyword: ${keyword}.` : ''}`, user: `${context ? `Draft context (for facts only):\n${String(context).slice(0, 4000)}\n\n` : ''}Passage:\n${selection}`, maxTokens: 700 });
  return { text: out.text, usage: out.usage, model: out.model, words: tokenize(out.text).length };
}

// Originality, the part we can measure at $0: the draft against the pages that rank now. A shingle is
// SHINGLE_WORDS consecutive words (lowercased, punctuation stripped); overlap % = draft shingles found on a
// page / all draft shingles. This is not a web-wide plagiarism check (G45 needs a vendor index).
export const SHINGLE_WORDS = 6;
export const ORIGINALITY_PAGES = 10;
export function shingleSet(text, n = SHINGLE_WORDS) {
  const w = tokenize(text);
  const out = new Set();
  for (let i = 0; i + n <= w.length; i++) out.add(w.slice(i, i + n).join(' '));
  return out;
}
export function overlapReport(draft, pages, n = SHINGLE_WORDS) {
  const mine = shingleSet(draft, n);
  const seen = new Set();
  const rows = pages.map((p) => {
    if (!p.text) return { rank: p.rank, domain: p.domain, url: exactPageUrl(p), shared: null, pct: null, sample: '', status: p.error || 'not fetched' };
    const theirs = shingleSet(p.text, n);
    const shared = [...mine].filter((s) => theirs.has(s));
    shared.forEach((s) => seen.add(s));
    return { rank: p.rank, domain: p.domain, url: p.url, shared: shared.length, pct: mine.size ? Math.round((shared.length / mine.size) * 1000) / 10 : null, sample: shared.slice(0, 3).map((s) => `"${s}"`).join(' · '), status: p.via || 'fetched' };
  });
  const pct = mine.size ? Math.round((seen.size / mine.size) * 1000) / 10 : null;
  const fetched = rows.filter((r) => r.shared != null).length;
  return { shingles: mine.size, overlapping: seen.size, pct, original: pct == null ? null : Math.round((100 - pct) * 10) / 10, fetched, rows: rows.sort((a, b) => (b.pct ?? -1) - (a.pct ?? -1)) };
}
export async function originalityCheck(draft, serpUrls) {
  const list = await exactPages((serpUrls || []).slice(0, ORIGINALITY_PAGES).map((u) => ({ ...u })));
  const got = await Promise.allSettled(list.map((u) => fetchSerpPage(u)));
  const pages = list.map((u, i) => (got[i].status === 'fulfilled' ? { ...u, via: got[i].value.via, text: htmlToText(got[i].value.html).text } : { ...u, error: got[i].reason?.message || 'fetch failed' }));
  return overlapReport(draft, pages);
}

const waBase = getTool('seo/writing-assistant')?.handler;
if (waBase) {
  registerTool('seo/writing-assistant', async (ctx) => {
    const { req, workspace, project, input } = ctx;
    const query = req?.query || {};
    let flash = null;
    let doc = null;
    const docId = Number(query.wa_doc || 0);
    if (docId) { doc = await getDoc(workspace.id, docId); if (doc && doc.kind !== 'writing') doc = null; }
    // Autosave never runs a score action, even though the form carries run=1 for its Run button.
    if (req?.method === 'POST' && query.wa_action === 'autosave') { input.run = false; req.query = { ...query, run: '0' }; }
    // Save (POST only): new doc or a versioned edit of the open one; autosave checkpoints are rate limited.
    if (req?.method === 'POST' && ['save', 'autosave'].includes(query.wa_action)) {
      const body = String(query.draft || '').slice(0, 60000);
      const title = String(query.wa_title || input.keyword || 'Untitled draft').trim().slice(0, 200) || 'Untitled draft';
      if (!body.trim() && query.wa_action !== 'autosave') flash = 'Nothing to save: the draft is empty.';
      else if (doc) {
        const changed = await saveDocBody(workspace.id, doc, { body, title: `Writing: ${title}`.slice(0, 255), note: 'before save', autoCheckpoint: query.wa_action === 'autosave' });
        await q('UPDATE content_docs SET meta = JSON_SET(COALESCE(meta, JSON_OBJECT()), "$.keyword", ?) WHERE id = ?', [input.keyword || '', doc.id]);
        doc = await getDoc(workspace.id, doc.id);
        flash = query.wa_action === 'autosave'
          ? (changed ? `Autosaved draft #${doc.id}.` : 'No changes to save.')
          : (changed ? `Saved draft #${doc.id} (${tokenize(body).length} words); the previous text is in its history.` : 'No changes to save.');
      } else if (query.wa_action === 'save') {
        const id = await saveDoc(workspace.id, project?.id, 'writing', `Writing: ${title}`, body, { keyword: input.keyword || '', location: input.location });
        doc = await getDoc(workspace.id, id);
        flash = `Saved as draft #${id}.`;
      } else flash = 'Save this draft once before automatic saving can begin.';
    }
    // Open a saved draft (or one of its versions) when no text was posted.
    const vId = Number(query.wa_version || 0);
    if (doc && !String(query.draft || '').trim() && query.wa_action !== 'save') {
      let body = doc.body || '';
      if (vId) { const v = await getVersion(workspace.id, vId); if (v && v.doc_id === doc.id) body = v.body || ''; }
      req.query = { ...query, draft: body };
      if (!input.keyword && doc.meta?.keyword) ctx = { ...ctx, input: { ...input, keyword: doc.meta.keyword } };
    }
    // Smart Writer (G206): only on an explicit button press with a selection.
    let smart = null;
    if (SMART_MODES[query.wa_action]) {
      const selection = String(query.wa_selection || '').trim().slice(0, 4000);
      try {
        const r = await smartWrite({ mode: query.wa_action, selection, keyword: ctx.input.keyword, context: ctx.req.query.draft });
        smart = { mode: query.wa_action, label: SMART_MODES[query.wa_action].label, selection, ...r };
      } catch (e) { smart = { mode: query.wa_action, label: SMART_MODES[query.wa_action].label, selection, error: `Claude: ${e.message}` }; }
    }
    // No paid SERP call without an explicit Run: opening a saved draft only loads the text.
    const scoring = ctx.input.run && (!query.wa_action || query.wa_action === 'score');
    const waTask = { keyword: String(ctx.input.keyword || '').toLowerCase(), location_code: ctx.input.location, language_code: 'en', device: ctx.input.device || 'desktop', depth: 10 };
    // The scorer (seo.js) reads serp/google/organic/live/regular; the advanced key is kept for older cache rows.
    const canScore = scoring || (ctx.input.run && ctx.input.keyword && (await isCached('serp/google/organic/live/regular', waTask) || await isCached('serp/google/organic/live/advanced', waTask)));
    const vm = ctx.input.keyword && !canScore
      ? { state: 'empty', message: `${docId && query.wa_action !== 'save' ? 'Draft loaded. ' : ''}Press Run to score it against the live top 10 for "${ctx.input.keyword}" (one SERP call${priceText(req.auth, `, about $${SERP_PRICE}; $0 if fetched in the last day`)}).`, view: 'seo-writing-assistant', extra: {} }
      : ((await waBase(ctx)) || {});
    // Originality (explicit button, after a Run): fetch the ranking pages ($0, our own fetch) and measure overlap.
    let originality = null;
    if (query.wa_action === 'originality') {
      const draftText = String(ctx.req.query.draft || '');
      if (tokenize(draftText).length < SHINGLE_WORDS * 3) originality = { error: `Paste a draft of at least ${SHINGLE_WORDS * 3} words first.` };
      else if (!vm.extra?.serpUrls?.length) originality = { error: 'Press Run first: the overlap check reads the pages of the scored top 10 (the SERP is reused from that Run, free).' };
      else { try { originality = await originalityCheck(draftText, vm.extra.serpUrls); } catch (e) { originality = { error: e.message }; } }
      if (originality && !originality.error) {
        vm.kpis = [{ label: 'Original vs top 10', value: `${originality.original}%`, sub: `${originality.overlapping} of ${originality.shingles} ${SHINGLE_WORDS}-word sequences also appear on ${originality.fetched} fetched ranking page(s)` }, ...(vm.kpis || [])];
        vm.tables = [{ title: `Overlap with the ranking pages (${originality.fetched} fetched)`, columns: [{ key: 'rank', label: '#', align: 'right' }, { key: 'domain', label: 'Domain' }, { key: 'pct', label: 'Draft overlap %', align: 'right' }, { key: 'shared', label: 'Shared sequences', align: 'right' }, { key: 'sample', label: 'Examples' }, { key: 'status', label: 'Fetch' }, { key: 'url', label: 'URL', hidden: true }], rows: originality.rows, note: `Overlap % = the draft's ${SHINGLE_WORDS}-word sequences found on that page ÷ all of the draft's sequences. Not a web-wide plagiarism check: only the current top 10 are compared.` }, ...(vm.tables || [])];
      }
    }
    const drafts = (await q('SELECT id, title, body, created_at, meta FROM content_docs WHERE workspace_id = ? AND kind = "writing" ORDER BY id DESC LIMIT 30', [workspace.id])).map((d) => ({ id: d.id, title: d.title, words: tokenize(d.body || '').length, created: new Date(d.created_at).toISOString().slice(0, 16).replace('T', ' '), keyword: (parseJson(d.meta) || {}).keyword || '' }));
    const versions = doc ? (await listVersions(workspace.id, doc.id)).map((v) => ({ id: v.id, words: v.words, note: v.note, created: new Date(v.created_at).toISOString().slice(0, 16).replace('T', ' ') })) : [];
    vm.view = vm.view || 'seo-writing-assistant';
    vm.extra = { ...(vm.extra || {}), draft: ctx.req.query.draft ?? vm.extra?.draft, input: ctx.input, wa: { originality, doc: doc ? { id: doc.id, title: doc.title, kind: doc.kind, body: doc.body, meta: doc.meta, project_id: doc.project_id } : null, drafts, versions, versionId: vId || null, claude: claudeReady(), smart, modes: Object.entries(SMART_MODES).map(([k, m]) => ({ key: k, label: m.label })) } };
    if (flash) vm.flash = flash;
    if (smart?.needs && vm.state === 'ok') vm.message = 'Smart Writer needs the Claude key (ANTHROPIC_API_KEY); scoring still works.';
    return vm;
  }, getTool('seo/writing-assistant')?.meta);
}

// ---- r13-seo ----
// Semrush #75 P2: a Publish box under any open document of My Content, the Article Generator and the Brief Generator.
// .docx / HTML downloads for everyone who can read the doc; "Send as WordPress draft" for an owner or admin in a
// browser session, only for a document tied to a project (the route in routes/saas.js re-checks all of this, runs the
// project-aware pre-publish check and creates a draft only, never status publish).
export const PUBLISH_KINDS = ['draft', 'brief', 'writing', 'repurpose', 'post'];
export async function publishBox(req, doc, workspace) {
  if (!doc) return null;
  const auth = req?.auth;
  const project = doc.project_id ? await one('SELECT id, name FROM projects WHERE id = ? AND workspace_id = ?', [doc.project_id, workspace.id]) : null;
  const role = auth?.user?.role;
  const session = auth && auth.kind !== 'api-key' && !auth.viaApiKey;
  let why = null;
  if (!PUBLISH_KINDS.includes(doc.kind)) why = `A ${doc.kind} document is not sent to WordPress; download it instead.`;
  else if (!project) why = 'This document is not tied to a project, so there is no WordPress site to send it to.';
  else if (!session || !['owner', 'admin'].includes(role)) why = 'A workspace owner or admin can send this as a WordPress draft.';
  // Query parameters cannot prove delivery. Rebuild the receipt from the
  // persisted document version and the destination recorded on its claim.
  const version=!why ? draftPayload(doc).sha : null;
  const wp=version ? receiptView(await one(`SELECT state,site,body_sha,external_id,detail FROM content_wp_drafts
    WHERE workspace_id=? AND project_id=? AND doc_id=? AND body_sha=?`,[workspace.id,project.id,doc.id,version])) : null;
  const googleTitle = String(doc.meta?.seo_title || doc.title || 'Document').trim().slice(0, 300);
  const bodySha = crypto.createHash('sha256').update(`${googleTitle}\n${String(doc.body || '')}`).digest('hex');
  const [connection, record] = await Promise.all([
    google.getConnector(workspace.id).catch(() => null),
    PUBLISH_KINDS.includes(doc.kind) ? one('SELECT state, external_id, detail FROM content_google_docs WHERE workspace_id=? AND doc_id=? AND body_sha=?', [workspace.id, doc.id, bodySha]) : null,
  ]);
  const googleId = record?.external_id && /^[A-Za-z0-9_-]{10,128}$/.test(String(record.external_id)) ? String(record.external_id) : null;
  const canManage = session && ['owner', 'admin'].includes(role);
  return {
    canDraft: !why && (!wp || wp.canSend), why, project: project?.name || null, wp, version,
    google: {
      connected: !!connection?.refresh_token,
      canManage,
      allowedKind: PUBLISH_KINDS.includes(doc.kind),
      canCreate: canManage && PUBLISH_KINDS.includes(doc.kind) && (!record || record.state === 'failed'),
      state: record?.state || null,
      detail: record?.detail || null,
      uncertain: record?.state === 'uncertain',
      url: googleId ? `https://docs.google.com/document/d/${encodeURIComponent(googleId)}/edit` : null,
      connectHref: `/connect/google?next=${encodeURIComponent(`/content/my-content?doc=${doc.id}${doc.project_id ? `&project=${doc.project_id}` : ''}`)}`,
    },
  };
}
for (const key of ['content/my-content', 'content/article-generator', 'content/brief-generator', 'seo/writing-assistant']) {
  const base = getTool(key);
  if (!base?.handler) continue;
  registerTool(key, async (ctx) => {
    const vm = await base.handler(ctx);
    const doc = vm?.extra?.doc || vm?.extra?.wa?.doc;
    if (doc) vm.extra.publish = await publishBox(ctx.req, doc, ctx.workspace);
    return vm;
  }, base.meta);
}
// ---- end r13-seo ----
