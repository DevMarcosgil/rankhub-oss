// AISEO-021 — AI referral tracking.
//
// GA4's channel pages lump every AI assistant into one "AI Traffic" bucket (traffic/channel-ai).
// That hides the only questions that matter: WHICH engine sends the visits, and do those visits
// convert? AI-referred visitors arrive pre-sold by an answer; on most sites they convert at a
// different rate than search traffic, and without the per-engine split the best-converting
// channel on the site is invisible inside "referral".
//
// Pure functions over GA4 rows { sessionSource, landingPage, sessions, totalUsers, conversions }.
// Classification is by referrer host/source string, mirroring the channel-ai regex in traffic.js
// (chatgpt|openai|perplexity|gemini|claude|anthropic|copilot|bing.com/chat|you.com) and splitting
// it per engine. Per-engine numbers only — engines are never blended into one "AI score".

export const AI_REFERRER_ENGINES = [
  { key: 'chatgpt', label: 'ChatGPT', test: /chatgpt|openai/i },
  { key: 'perplexity', label: 'Perplexity', test: /perplexity/i },
  { key: 'gemini', label: 'Gemini', test: /gemini|bard\.google/i },
  { key: 'claude', label: 'Claude', test: /claude|anthropic/i },
  { key: 'copilot', label: 'Copilot / Bing Chat', test: /copilot|bing\.com\/chat/i },
  { key: 'other-ai', label: 'Other AI assistants', test: /you\.com|phind|komo|andi|meta\.ai|deepseek|mistral|poe\.com/i },
];

// The GA4 filter value, kept in one place so the page and the channel page cannot drift apart.
export const AI_SOURCE_REGEX = 'chatgpt|openai|perplexity|gemini|claude|anthropic|copilot|bing\\.com/chat|you\\.com|phind|meta\\.ai|deepseek';

export function classifyAiSource(source) {
  const s = String(source || '');
  for (const e of AI_REFERRER_ENGINES) if (e.test.test(s)) return e.key;
  return null;
}

const n = (v) => Number(v) || 0;
const rate = (conv, sess) => (sess > 0 ? Math.round((conv / sess) * 1000) / 10 : null); // percent, 1dp

export function summarizeAiReferrals(rows = []) {
  const byEngine = new Map(AI_REFERRER_ENGINES.map((e) => [e.key, { key: e.key, label: e.label, sessions: 0, users: 0, conversions: 0, sources: new Set() }]));
  const byPage = new Map();
  let unclassified = 0;
  for (const r of rows) {
    const key = classifyAiSource(r.sessionSource);
    if (!key) { unclassified += n(r.sessions); continue; }
    const e = byEngine.get(key);
    e.sessions += n(r.sessions); e.users += n(r.totalUsers); e.conversions += n(r.conversions);
    e.sources.add(String(r.sessionSource || ''));
    const page = String(r.landingPage || '(not set)');
    const p = byPage.get(page) || { page, sessions: 0, conversions: 0, engines: new Set() };
    p.sessions += n(r.sessions); p.conversions += n(r.conversions); p.engines.add(byEngine.get(key).label);
    byPage.set(page, p);
  }
  const engines = [...byEngine.values()].map((e) => ({ ...e, sources: [...e.sources].sort(), conversionRate: rate(e.conversions, e.sessions) }));
  const totalSessions = engines.reduce((s, e) => s + e.sessions, 0);
  const totalConversions = engines.reduce((s, e) => s + e.conversions, 0);
  for (const e of engines) e.share = totalSessions ? Math.round((e.sessions / totalSessions) * 1000) / 10 : null;
  engines.sort((a, b) => b.sessions - a.sessions);
  const topPages = [...byPage.values()]
    .map((p) => ({ page: p.page, sessions: p.sessions, conversions: p.conversions, conversionRate: rate(p.conversions, p.sessions), engines: [...p.engines].join(', ') }))
    .sort((a, b) => b.sessions - a.sessions)
    .slice(0, 25);
  return {
    engines: engines.filter((e) => e.sessions > 0),
    total: { sessions: totalSessions, users: engines.reduce((s, e) => s + e.users, 0), conversions: totalConversions, conversionRate: rate(totalConversions, totalSessions) },
    topPages,
    unclassifiedSessions: unclassified,
  };
}

// AI vs the whole site, from the same GA4 property and range. Both sides are measured GA4
// numbers; the lift is a ratio of two measured rates, labelled as such on the page.
export function aiVsSite(summary, siteTotals) {
  if (!summary?.total?.sessions || !siteTotals?.sessions) return null;
  const siteRate = rate(n(siteTotals.conversions), n(siteTotals.sessions));
  const aiRate = summary.total.conversionRate;
  return {
    aiShareOfSessions: Math.round((summary.total.sessions / n(siteTotals.sessions)) * 1000) / 10,
    aiConversionRate: aiRate,
    siteConversionRate: siteRate,
    lift: aiRate != null && siteRate ? Math.round((aiRate / siteRate) * 100) / 100 : null,
  };
}
