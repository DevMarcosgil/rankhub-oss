// IndexNow on scan events (2026-11-30): when a site-audit crawl finishes, submit the pages that are
// NEW since the previous finished crawl to Bing/Yandex/Yep via the IndexNow engine. Rationale: a
// crawl is the moment RankHub knows exactly what changed; engines that take IndexNow (Bing above
// all) can then re-crawl those URLs in minutes instead of waiting for their own schedule.
//
// Discipline, mirroring the engine's own rules:
//   - Behind config.seo.indexnow (SEO_INDEXNOW=1); flag off = this module is never called.
//   - No key row for the project = skip silently. Keys are created on the IndexNow page by a human
//     pressing the button, never as a side effect of a background job.
//   - The engine's submit() re-verifies the hosted key file before sending and logs every batch;
//     a host whose key file is missing is refused there, never sent to.
//   - First crawl of a project submits nothing (there is no "previous" to diff against, and
//     blasting a whole site on day one is not what IndexNow is for).
//   - Never throws: a submission failure must not fail the crawl (same rule as audit alerts).
import { q } from '../db.js';
import { config } from '../config.js';
import { getKey, submit, MAX_URLS } from './indexnow.js';

// URLs in `current` that are not in `previous`, order-stable, capped. Pure.
export function newUrls(current, previous, cap = MAX_URLS) {
  const prev = new Set(previous || []);
  const seen = new Set();
  const out = [];
  for (const u of current || []) {
    if (out.length >= cap) break;
    if (!u || prev.has(u) || seen.has(u)) continue;
    seen.add(u);
    out.push(u);
  }
  return out;
}

export async function submitCrawlDiff({ workspaceId, projectId, domain, crawlId, previousCrawlId }) {
  if (!config.seo?.indexnow) return { skipped: 'flag-off' };
  if (!previousCrawlId) return { skipped: 'first-crawl' };
  const scope = { workspaceId, projectId };
  const key = await getKey(scope).catch(() => null);
  if (!key?.key_value) return { skipped: 'no-key' };
  const cur = (await q('SELECT url FROM crawl_pages WHERE crawl_id = ? AND status >= 200 AND status < 300', [crawlId])).map((r) => r.url);
  const prev = (await q('SELECT url FROM crawl_pages WHERE crawl_id = ?', [previousCrawlId])).map((r) => r.url);
  const urls = newUrls(cur, prev);
  if (!urls.length) return { skipped: 'no-new-urls' };
  const res = await submit(scope, { domain, urls });
  return { submitted: urls.length, ok: !!res.ok, hosts: res.hosts || [], message: res.message || null };
}
