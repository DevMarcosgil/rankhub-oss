// Site Audit outside-link and image probes (migration 249, crawl_external_checks).
// After the page crawl, the distinct outside links and a sample of image files are checked with one HEAD request each
// (GET with a 1-byte range when a server refuses HEAD). Results feed three rules: broken_external_link, broken_image and
// img_large_file. Chunked like the page crawl: each job tick checks a batch inside the deadline and the state lives in the table.
// $0: our own requests, same safe fetch and user agent as the crawler. Capped so one crawl cannot hammer other sites.
import { q, one } from '../db.js';
import { safeFetch, publicTarget } from '../util/safe-fetch.js';
import { hashUrl, USER_AGENT } from './crawler.js';

export const MAX_EXTERNAL_LINKS = 150;
export const MAX_IMAGES = 120;
export const EXTERNAL_TIMEOUT_MS = 8000;
const BATCH = 8;
// Sites that answer bots with 403/999 whatever the link: never probed, so they never produce a false "broken link".
const SKIP_HOSTS = /(^|\.)(facebook|instagram|linkedin|twitter|x|tiktok|pinterest|youtube|youtu|google|goo|bing|yelp|maps\.app\.goo)\.(com|be|gl|gle)$/i;

export function pickProbeTargets(links, pages, { maxLinks = MAX_EXTERNAL_LINKS, maxImages = MAX_IMAGES } = {}) {
  const out = [];
  const seen = new Set();
  for (const l of links) {
    if (l.internal || out.filter((x) => x.kind === 'link').length >= maxLinks) continue;
    let u; try { u = new URL(l.to_url); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || SKIP_HOSTS.test(u.hostname)) continue;
    const k = `link\n${l.to_url}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ kind: 'link', url: l.to_url });
  }
  for (const p of pages) {
    for (const src of p.extra?.imgSrcs || []) {
      if (out.filter((x) => x.kind === 'image').length >= maxImages) break;
      const k = `image\n${src}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ kind: 'image', url: src });
    }
  }
  return out;
}

export async function seedExternal(crawlId, links, pages, opts) {
  const targets = pickProbeTargets(links, pages, opts);
  for (let i = 0; i < targets.length; i += 200) {
    const slice = targets.slice(i, i + 200);
    await q('INSERT IGNORE INTO crawl_external_checks (crawl_id, kind, url, url_hash, state) VALUES ?', [slice.map((t) => [crawlId, t.kind, t.url.slice(0, 1024), hashUrl(`${t.kind}\n${t.url}`), 'queued'])]);
  }
  return targets.length;
}

export const MAX_PROBE_HOPS = 5;

// One probe. Redirects are walked by hand (never fetch's own 'follow'), and every hop, not just the first URL, goes through the
// repo's public-address guard (publicTarget in util/safe-fetch.js, the one the crawler's fetchPage relies on), so a crawled outside
// link cannot bounce us to loopback, a private range or the 169.254.169.254 metadata address.
export async function probeOne(url, fetchImpl = safeFetch, { guard = publicTarget } = {}) {
  const headers = { 'User-Agent': USER_AGENT, Accept: '*/*' };
  const attempt = async (method, startUrl, extra = {}) => {
    let current = startUrl;
    for (let hop = 0; hop <= MAX_PROBE_HOPS; hop++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), EXTERNAL_TIMEOUT_MS);
      try {
        try { await guard(current); } catch (e) {
          const msg = String(e.message || e);
          // A host that does not exist is a dead link (dns); anything else the guard refuses (private range, loopback, bad scheme, DNS timeout) is simply not requested.
          return { status: null, bytes: null, error: /ENOTFOUND/.test(msg) ? `dns: ${msg.slice(0, 100)}` : `blocked: ${msg.slice(0, 100)}` };
        } // loopback / private / link-local / non-http(s): refused, not requested
        const res = await fetchImpl(current, { method, redirect: 'manual', signal: ctrl.signal, headers: { ...headers, ...extra } });
        const loc = res.headers.get('location');
        if (res.status >= 300 && res.status < 400 && loc) {
          try { await res.body?.cancel(); } catch { /* ignore */ }
          let next; try { next = new URL(loc, current).href; } catch { return { status: res.status, bytes: null, error: 'bad redirect location' }; }
          if (hop === MAX_PROBE_HOPS) return { status: res.status, bytes: null, error: 'too many redirects' };
          current = next;
          continue;
        }
        try { await res.body?.cancel(); } catch { /* ignore */ }
        const len = res.headers.get('content-length');
        const range = /\/(\d+)$/.exec(res.headers.get('content-range') || '');
        return { status: res.status, bytes: range ? Number(range[1]) : len != null && len !== '' ? Number(len) : null, error: null };
      } catch (e) {
        return { status: null, bytes: null, error: e.name === 'AbortError' ? 'timeout' : String(e.cause?.code || e.message || e).slice(0, 120) };
      } finally { clearTimeout(timer); }
    }
    return { status: null, bytes: null, error: 'too many redirects' };
  };
  let r = await attempt('HEAD', url);
  if (r.error === null && [403, 405, 501].includes(r.status)) r = await attempt('GET', url, { Range: 'bytes=0-0' });
  return r;
}

// One chunk. Returns { checked, remaining, done }.
export async function externalStep(crawlId, { deadline = Date.now() + 20000, fetchImpl = safeFetch } = {}) {
  let checked = 0;
  for (;;) {
    if (Date.now() > deadline - 2000) break;
    const batch = await q('SELECT id, url, kind FROM crawl_external_checks WHERE crawl_id = ? AND state = "queued" ORDER BY id LIMIT ?', [crawlId, BATCH]);
    if (!batch.length) break;
    const results = await Promise.all(batch.map(async (row) => ({ row, r: await probeOne(row.url, fetchImpl) })));
    for (const { row, r } of results) {
      await q('UPDATE crawl_external_checks SET state = "done", status = ?, bytes = ?, error = ?, checked_at = NOW() WHERE id = ? AND crawl_id = ?', [r.status, r.bytes, r.error, row.id, crawlId]);
      checked++;
    }
  }
  const rem = await one('SELECT COUNT(*) AS n FROM crawl_external_checks WHERE crawl_id = ? AND state = "queued"', [crawlId]);
  const remaining = Number(rem?.n || 0);
  return { checked, remaining, done: remaining === 0 };
}

export async function loadExternal(crawlId) {
  const rows = await q('SELECT kind, url, status, bytes, error FROM crawl_external_checks WHERE crawl_id = ? AND state = "done"', [crawlId]);
  return rows.map((r) => ({ kind: r.kind, url: r.url, status: r.status == null ? null : Number(r.status), bytes: r.bytes == null ? null : Number(r.bytes), error: r.error }));
}
