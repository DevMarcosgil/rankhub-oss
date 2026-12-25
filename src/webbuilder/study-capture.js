// Website Builder — Study-First capture (STUDY_FIRST).
// One Firecrawl scrape per studied site: markdown (for the signal
// extraction) + branding (colors/fonts), the same capture the Dec 23, 2026
// trial used. Cost is measured, never hidden: Firecrawl bills one credit
// per basic scrape; at the fleet's plan rate that is ≈ $0.0063 a page
// (Hobby $19 / 3,000 credits — an estimate, labeled as one wherever the
// number is shown). A re-study runs ONLY on the explicit study_restudy
// action — never on page generation — so generation costs $0 of capture.
//
// Env: FIRECRAWL_API_KEY (secrets.env). No key -> not configured -> the
// re-study answers honestly and stores nothing.
const API = 'https://api.firecrawl.dev/v1/scrape';
export const SCRAPE_COST_USD = 0.0063; // estimate: 1 credit ≈ $19/3000 (Firecrawl Hobby)

export function firecrawlConfigured(env = process.env) { return !!env.FIRECRAWL_API_KEY; }

// One study scrape. Never throws: failures come back { ok:false, error }.
// http is injectable for tests.
export async function scrapeSite(url, { http = fetch, env = process.env, timeoutMs = 60000 } = {}) {
  if (!firecrawlConfigured(env)) return { ok: false, error: 'FIRECRAWL_API_KEY is not set' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await http(API, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { Authorization: `Bearer ${env.FIRECRAWL_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, formats: ['markdown', 'branding'], timeout: 45000 }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json?.success === false) return { ok: false, status: res.status || null, error: `Firecrawl ${res.status || ''}: ${String(json?.error || 'error').slice(0, 160)}` };
    const d = json?.data || {};
    if (!d.markdown) return { ok: false, status: res.status || null, error: 'Firecrawl returned no markdown' };
    return { ok: true, markdown: d.markdown, branding: d.branding || null, metadata: d.metadata || null };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? `Firecrawl timeout after ${timeoutMs} ms` : String(e.message || e).slice(0, 160) };
  } finally {
    clearTimeout(timer);
  }
}
