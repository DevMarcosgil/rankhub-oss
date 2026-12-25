// Worker thread for the Broken Links checker (src/engines/broken-links.js starts it). Linkinator 7.6.1 (MIT, unmodified)
// calls the global fetch, so the guard is installed on THIS thread's globals only: a guarded undici Agent as the global
// dispatcher and a fetch bound to it. The web process's own fetch is never touched. Proxy variables are removed from
// this thread's copy of the environment so Linkinator cannot route around the guard through a proxy agent.
import { parentPort, workerData } from 'node:worker_threads';
import { Agent, buildConnector, fetch as undiciFetch, setGlobalDispatcher } from 'undici';
import { LinkChecker } from 'linkinator';
import { guardedLookup, guardedConnect, hostChecker, checkStartUrl, REFUSED } from './broken-links-guard.js';

for (const k of ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'NODE_TLS_REJECT_UNAUTHORIZED']) delete process.env[k];

const { url, maxPages = 100, maxLinks = 2000, budgetMs = 90000, perRequestMs = 10000, concurrency = 8, allowLoopback = false, userAgent, paths = null, skip = [] } = workerData;
// BUG-067 batch mode: `paths` = the pages to check this pass (not recursive); `skip` = links an earlier pass already
// checked. The report adds `found` (same-site pages linked from these, for the next passes) and `checkedUrls`.
const batch = Array.isArray(paths) && paths.length > 0;
const skipSet = new Set(batch ? skip : []);
const pathSet = new Set(batch ? paths.map((p) => String(p).split('#')[0]) : []);
const ASSET = /\.(png|jpe?g|gif|webp|avif|svg|ico|css|js|mjs|pdf|zip|gz|mp4|webm|mov|mp3|wav|woff2?|ttf|otf|eot|xml|txt|json|rss|atom|csv|docx?|xlsx?)(\?|$)/i;
const started = Date.now();
const connector = buildConnector({ timeout: perRequestMs, lookup: guardedLookup({ allowLoopback }) });
const agent = new Agent({ connect: guardedConnect(connector, { allowLoopback }), connections: concurrency, headersTimeout: perRequestMs, bodyTimeout: perRequestMs });
setGlobalDispatcher(agent);
globalThis.fetch = (input, init = {}) => undiciFetch(input, { ...init, dispatcher: agent });

const report = { url: null, pages: 0, checked: 0, ok: 0, broken: [], refused: [], skipped_budget: 0, truncated: false, error: null, found: [], checkedUrls: [], stop: [] };
// stop = why links were skipped ('time', 'pages', 'links', 'broken_cap'), so the page names the real limit.
const stopFor = (why) => { if (!report.stop.includes(why)) report.stop.push(why); };
const foundSet = new Set();
try {
  const start = checkStartUrl(url, { allowLoopback });
  report.url = start.href;
  const origin = start.origin;
  const pre = hostChecker({ allowLoopback });
  const seenPages = new Set(); let seenLinks = 0; let overBudget = false;
  const checker = new LinkChecker();
  checker.on('pagestart', () => { report.pages++; });
  checker.on('link', (r) => {
    if (r.state === 'SKIPPED') return;
    report.checked++;
    if (batch && report.checkedUrls.length < 5000) report.checkedUrls.push(String(r.url).slice(0, 2000));
    if (r.state === 'OK') {
      report.ok++;
      if (batch) {
        try {
          const u = new URL(r.url); u.hash = '';
          if (u.origin === origin && !ASSET.test(u.pathname) && !pathSet.has(u.href) && !foundSet.has(u.href) && foundSet.size < 2000) { foundSet.add(u.href); report.found.push(u.href); }
        } catch { /* not a URL */ }
      }
      return;
    }
    if (report.broken.length >= 500) { report.truncated = true; stopFor('broken_cap'); return; }
    const why = (r.failureDetails || []).map(f => (f && (f.code || f.cause?.code || f.message)) || (f && f.status ? `HTTP ${f.status}` : '')).filter(Boolean)[0] || '';
    report.broken.push({ url: String(r.url).slice(0, 2000), status: Number(r.status) || 0, parent: r.parent ? String(r.parent).slice(0, 2000) : '', error: /ERR_RANKHUB_SSRF|refused: private/.test(why) ? REFUSED : String(why).slice(0, 200) });
  });
  await checker.check({
    path: batch ? paths : start.href, recurse: !batch, concurrency, timeout: perRequestMs, retry: false, retryErrors: false,
    userAgent, headers: { 'User-Agent': userAgent }, redirects: 'allow', requireHttps: 'off', allowInsecureCerts: false, checkCss: false, checkFragments: false,
    linksToSkip: async (link) => {
      if (Date.now() - started > budgetMs) { overBudget = true; report.skipped_budget++; stopFor('time'); return true; }
      if (batch && skipSet.has(link) && !pathSet.has(String(link).split('#')[0])) return true; // checked on an earlier pass
      const reason = await pre(link);
      if (reason) { if (report.refused.length < 100) report.refused.push(String(link).slice(0, 500)); return true; }
      let sameSite = false;
      try { sameSite = new URL(link).origin === origin; } catch { return true; }
      if (sameSite && !batch) {
        const page = link.split('#')[0];
        if (!seenPages.has(page)) { if (seenPages.size >= maxPages) { report.skipped_budget++; stopFor('pages'); return true; } seenPages.add(page); }
      } else if (++seenLinks > maxLinks) { report.skipped_budget++; stopFor('links'); return true; }
      return false;
    },
  });
  if (overBudget || report.skipped_budget) report.truncated = true;
} catch (e) {
  report.error = String(e && e.message || e).slice(0, 300);
} finally {
  report.duration_ms = Date.now() - started;
  await agent.destroy().catch(() => {});
  parentPort.postMessage(report);
}
