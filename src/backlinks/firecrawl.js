// Firecrawl rendered-fetch fallback for the backlink verifier (Marcos, 2026-11-29: "we have Firecrawl").
//
// The verifier's own crawler (verify.js) is a plain fetch: it cannot render JavaScript, so a page that
// arrives as an empty JS shell, or a fetch that dies on the network, ends as thin/error even when the page
// really does link to the target. Firecrawl renders the page in a real browser and returns the HTML, which
// the verifier then analyses with the exact same rules (extract.js) as a plain fetch.
//
// Ethics limits, same as the crawler's: this fallback fires ONLY when the plain fetch produced no usable
// page (network error, timeout, or a thin JS shell). A server that actively refused us (401/403/429, a
// login/paywall/CAPTCHA wall) stays `blocked` — Firecrawl is never used to get past a refusal, and the
// returned HTML still goes through blockedReason() before anyone trusts it.
//
// Env: FIRECRAWL_API_KEY (secrets.env). No key -> not configured -> the verifier behaves exactly as before.
const API = 'https://api.firecrawl.dev/v1/scrape';

export function firecrawlConfigured(env = process.env) { return !!env.FIRECRAWL_API_KEY; }

// Pure: Firecrawl v1 scrape response -> { status, html, finalUrl } or null when the body carries no page.
export function parseScrapeResponse(json) {
  const d = json?.data || json || {};
  const html = typeof d.html === 'string' && d.html ? d.html : (typeof d.rawHtml === 'string' && d.rawHtml ? d.rawHtml : null);
  if (!html) return null;
  const status = Number(d.metadata?.statusCode ?? d.statusCode ?? 200) || 200;
  const finalUrl = d.metadata?.sourceURL || d.metadata?.url || null;
  return { status, html, finalUrl };
}

// One rendered fetch. Never throws: failures come back as { ok: false, error } so the verifier can fall
// back to its plain-fetch verdict. http is injectable for tests.
export async function firecrawlScrape(url, { http = fetch, env = process.env, timeoutMs = 45000 } = {}) {
  if (!firecrawlConfigured(env)) return { ok: false, error: 'FIRECRAWL_API_KEY is not set' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await http(API, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { Authorization: `Bearer ${env.FIRECRAWL_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, formats: ['html'], timeout: 30000 }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json?.success === false) return { ok: false, status: res.status || null, error: `Firecrawl ${res.status || ''}: ${String(json?.error || 'error').slice(0, 160)}` };
    const page = parseScrapeResponse(json);
    if (!page) return { ok: false, status: res.status || null, error: 'Firecrawl returned no HTML' };
    return { ok: true, ...page };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? `Firecrawl timeout after ${timeoutMs} ms` : String(e.message || e).slice(0, 160) };
  } finally {
    clearTimeout(timer);
  }
}
