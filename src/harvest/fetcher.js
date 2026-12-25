// Small, dependency-free page fetcher used by Assets (status), Portfolio audit and the GBP audit's
// website checks. Always GET, never HEAD (a HEAD probe once declared 26 live sources dead in this
// portfolio: 403/405 to HEAD, 200 to GET). Injectable `fetch` so tests never touch the network.
import { safeFetch } from '../util/safe-fetch.js';
export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 RankHub/1.0';
const MAX_BYTES = 1_500_000;

export async function getPage(url, { fetch: f = safeFetch, timeoutMs = 9000, maxBytes = MAX_BYTES } = {}) {
  const t0 = Date.now();
  const out = { url, status: null, finalUrl: url, ms: null, html: '', headers: {}, error: null, bytes: 0, redirected: false };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await f(url, { method: 'GET', redirect: 'follow', headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }, signal: ctrl.signal });
    out.status = res.status;
    out.finalUrl = res.url || url;
    out.redirected = !!res.redirected || (res.url && res.url !== url);
    for (const k of ['content-type', 'x-robots-tag', 'server', 'location']) { const v = res.headers?.get?.(k); if (v) out.headers[k] = v; }
    const text = await res.text();
    out.bytes = text.length;
    out.html = text.length > maxBytes ? text.slice(0, maxBytes) : text;
    out.ms = Date.now() - t0;
  } catch (e) {
    out.ms = Date.now() - t0;
    out.error = e.name === 'AbortError' ? `timeout after ${timeoutMs} ms` : String(e.cause?.code || e.message || e).slice(0, 160);
  } finally {
    clearTimeout(timer);
  }
  return out;
}

export function titleOf(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html || '');
  return m ? m[1].replace(/\s+/g, ' ').replace(/&amp;/g, '&').replace(/&#0?39;|&apos;/g, "'").replace(/&quot;/g, '"').trim().slice(0, 200) : null;
}

/** Runs fn over items with at most `n` in flight. Preserves order. */
export async function pool(items, n, fn) {
  const results = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; results[k] = await fn(items[k], k); }
  });
  await Promise.all(workers);
  return results;
}

export function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; }
}
