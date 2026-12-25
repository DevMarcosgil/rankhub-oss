// Verifier crawler: visits each candidate page and records whether it links to the target.
//
// Limits (loosened by Marcos, 2026-10-02): 4 hosts in parallel, 2 requests/second per host, 2 retries,
// 20 s timeout, 5 redirects, JS-light fallback (AMP / print variants + a no-cache refetch) when the HTML is thin.
// Still enforced: robots.txt Disallow for RankHubBot (or *), an honest User-Agent, and no login / paywall /
// CAPTCHA bypass (those pages are recorded as `blocked` with the reason). No cookies, no headless browser.
import { USER_AGENT, parseRobots, normalizeUrl } from '../engines/crawler.js';
import { parsePage, targetLinks, relSummary, findMention, blockedReason, isThin, lightVariants, hostOf } from './extract.js';
import { classify } from './classify.js';
import { firecrawlConfigured, firecrawlScrape } from './firecrawl.js';

// Rendered-fetch fallback (Firecrawl), used only when the plain fetch produced no usable page: a network
// error or a thin JS shell. An active refusal (401/403/429, login/paywall/CAPTCHA) never reaches it — those
// stay blocked. Tests inject their own via verifyCandidates' `firecrawl` option; null disables it.
export const defaultFirecrawl = (url) => (firecrawlConfigured() ? firecrawlScrape(url) : Promise.resolve(null));

export const LIMITS = Object.freeze({ hosts: 4, perHostRps: 2, retries: 2, timeoutMs: 20000, maxRedirects: 5, maxBytes: 3 * 1024 * 1024 });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One GET, manual redirects (max 5), hard timeout, body cap. Never sends cookies.
export async function fetchOnce(url, { fetchImpl = fetch, timeoutMs = LIMITS.timeoutMs, maxRedirects = LIMITS.maxRedirects, noCache = false } = {}) {
  const out = { url, finalUrl: url, status: null, html: null, contentType: null, redirects: 0, error: null };
  let current = url;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const headers = { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', 'Accept-Language': 'en-US,en;q=0.8' };
      if (noCache) { headers['Cache-Control'] = 'no-cache'; headers.Pragma = 'no-cache'; }
      const res = await fetchImpl(current, { method: 'GET', redirect: 'manual', signal: ctrl.signal, headers });
      out.status = res.status;
      out.finalUrl = current;
      const loc = res.headers?.get?.('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        const next = normalizeUrl(loc, current);
        if (!next) { out.error = 'redirect without a usable Location'; return out; }
        if (hop === maxRedirects) { out.error = `more than ${maxRedirects} redirects`; return out; }
        out.redirects++;
        current = next;
        continue;
      }
      out.contentType = String(res.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase() || null;
      const text = await res.text();
      out.html = text.length > LIMITS.maxBytes ? text.slice(0, LIMITS.maxBytes) : text;
      return out;
    } catch (e) {
      out.error = e.name === 'AbortError' ? `timeout after ${timeoutMs} ms` : String(e.cause?.code || e.message || e).slice(0, 160);
      return out;
    } finally {
      clearTimeout(timer);
    }
  }
  return out;
}

const retryable = (r) => !!r.error || r.status === 429 || (r.status >= 500 && r.status <= 599);

// Per-host politeness: requests to one host are serialized and spaced 1000/perHostRps ms apart.
export class HostGate {
  constructor({ perHostRps = LIMITS.perHostRps, now = () => Date.now(), wait = sleep } = {}) {
    this.spacing = Math.ceil(1000 / perHostRps);
    this.next = new Map();
    this.now = now;
    this.wait = wait;
    this.log = [];
  }
  async take(host) {
    const t = this.now();
    const at = Math.max(t, this.next.get(host) || 0);
    this.next.set(host, at + this.spacing);
    if (at > t) await this.wait(at - t);
    this.log.push({ host, at });
  }
}

// Fetch with retries (2), each attempt through the host gate. Backoff 1 s then 2 s on top of the spacing.
export async function fetchPolite(url, { gate, fetchImpl, wait = sleep, retries = LIMITS.retries, noCache = false, timeoutMs } = {}) {
  const host = hostOf(url) || 'unknown';
  let r;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt) await wait(1000 * attempt);
    await gate.take(host);
    r = await fetchOnce(url, { fetchImpl, noCache, timeoutMs });
    r.attempts = attempt + 1;
    if (!retryable(r)) return r;
  }
  return r;
}

// robots.txt per host, cached for the run. 4xx = no rules (allowed); 5xx = treat as disallow (Google's rule).
export class RobotsCache {
  constructor({ gate, fetchImpl, wait } = {}) { this.gate = gate; this.fetchImpl = fetchImpl; this.wait = wait; this.map = new Map(); }
  async allowed(url) {
    let u;
    try { u = new URL(url); } catch { return { ok: false, reason: 'bad URL' }; }
    const key = u.origin;
    if (!this.map.has(key)) {
      this.map.set(key, (async () => {
        const r = await fetchPolite(`${key}/robots.txt`, { gate: this.gate, fetchImpl: this.fetchImpl, wait: this.wait, retries: 1 });
        if (r.status && r.status >= 500) return { unavailable: true };
        if (r.status === 200 && r.html) return { rules: parseRobots(r.html) };
        return { rules: null };
      })());
    }
    const rb = await this.map.get(key);
    if (rb.unavailable) return { ok: false, reason: 'robots.txt unavailable (5xx)' };
    if (!rb.rules) return { ok: true };
    return rb.rules.isAllowed(u.pathname + u.search) ? { ok: true } : { ok: false, reason: 'robots.txt disallows RankHubBot' };
  }
}

function analyze(fetched, target, profile) {
  const page = parsePage(fetched.html || '', fetched.finalUrl);
  const found = targetLinks(page.links, target);
  return { page, found, mention: found.length ? null : findMention(`${page.title} ${page.text}`, profile) };
}

// verifyOne(candidate, ctx) -> result row (see docs/BACKLINK-ENGINE.md, statuses).
// candidate: { sourceUrl, prevStatus? }  ctx: { target, profile, gate, robots, fetchImpl, wait, firecrawl? }
export async function verifyOne(candidate, { target, profile = {}, gate, robots, fetchImpl, wait = sleep, firecrawl = defaultFirecrawl }) {
  const url = candidate.sourceUrl;
  const base = { sourceUrl: url, sourceDomain: hostOf(url), checkedAt: new Date(), href: null, anchor: null, rel: null, httpStatus: null, finalUrl: null, via: null, note: null, title: null, externalLinks: null };
  const prevLive = candidate.prevStatus === 'live' || candidate.prevStatus === 'lost';
  const rb = await robots.allowed(url);
  if (!rb.ok) return { ...base, status: 'blocked', note: rb.reason, cls: classify({ sourceUrl: url }) };

  // Shared tail: classify + verdict from one page analysis.
  const finish = (a, { via = null, httpStatus = null, finalUrl = null } = {}) => {
    const cls = classify({ sourceUrl: finalUrl || url, title: a.page.title, text: a.page.text, externalLinks: a.page.externalLinks });
    const common = { ...base, httpStatus, finalUrl, title: a.page.title || null, externalLinks: a.page.externalLinks, via, cls };
    if (a.found.length) {
      const best = a.found.find((l) => !l.rel.some((x) => ['nofollow', 'ugc', 'sponsored'].includes(x))) || a.found[0];
      return { ...common, status: 'live', href: best.href, anchor: best.anchor || null, rel: relSummary(a.found), note: a.found.length > 1 ? `${a.found.length} links to the target on the page` : null };
    }
    if (prevLive) return { ...common, status: 'lost', note: 'page fetched, link no longer present' };
    if (a.mention) return { ...common, status: 'mention-only', note: `mentions the ${a.mention.kind}: ${a.mention.value}` };
    return { ...common, status: 'absent' };
  };
  // One Firecrawl attempt; the rendered HTML faces the same blockedReason gate as a plain fetch.
  const viaFirecrawl = async () => {
    if (!firecrawl) return null;
    const fc = await firecrawl(url).catch(() => null);
    if (!fc?.ok || !fc.html || blockedReason(fc.status, fc.html, '')) return null;
    return finish(analyze({ html: fc.html, finalUrl: fc.finalUrl || url }, target, profile), { via: 'firecrawl', httpStatus: fc.status ?? null, finalUrl: fc.finalUrl || url });
  };

  const r = await fetchPolite(url, { gate, fetchImpl, wait });
  const out = { ...base, httpStatus: r.status, finalUrl: r.finalUrl };
  if (r.error && !r.status) {
    const fcResult = await viaFirecrawl();
    if (fcResult) return fcResult;
    return { ...out, status: 'error', note: `${r.error} after ${r.attempts} attempt(s)`, cls: classify({ sourceUrl: url }) };
  }
  const blocked = blockedReason(r.status, r.html, '');
  if (blocked) return { ...out, status: 'blocked', note: blocked, cls: classify({ sourceUrl: url }) };
  if (r.status >= 400) return { ...out, status: prevLive ? 'lost' : 'error', note: `HTTP ${r.status}`, cls: classify({ sourceUrl: url }) };
  if (r.error) return { ...out, status: 'error', note: r.error, cls: classify({ sourceUrl: url }) };

  let a = analyze(r, target, profile);
  let via = null;
  if (!a.found.length && isThin(a.page, r.html)) {
    // JS-light fallback: AMP / print variants on the same host, then one no-cache refetch.
    const tries = [...lightVariants(r.finalUrl).map((v) => ({ v, noCache: false })), { v: r.finalUrl, noCache: true }];
    for (const t of tries) {
      const ok = await robots.allowed(t.v);
      if (!ok.ok) continue;
      const rv = await fetchPolite(t.v, { gate, fetchImpl, wait, retries: 0, noCache: t.noCache });
      if (rv.status !== 200 || !rv.html || blockedReason(rv.status, rv.html)) continue;
      const av = analyze(rv, target, profile);
      if (av.found.length || (av.page.text.length > a.page.text.length * 2 && av.page.text.length > 400)) {
        a = av; via = t.noCache ? 'no-cache refetch' : t.v;
        if (av.found.length) break;
      }
    }
  }
  if (!a.found.length && isThin(a.page, r.html)) {
    // Still a JS shell after the light variants: one rendered fetch before calling it absent.
    const fcResult = await viaFirecrawl();
    if (fcResult) return fcResult;
  }
  return finish(a, { via, httpStatus: out.httpStatus, finalUrl: r.finalUrl });
}

// verifyCandidates(list, opts) -> results in input order. Up to `hosts` hosts in flight; one host's pages
// run one after another through the gate, so per-host rate stays at perHostRps.
export async function verifyCandidates(candidates, { target, profile, fetchImpl = fetch, wait = sleep, hosts = LIMITS.hosts, deadline = Infinity, onResult, firecrawl = defaultFirecrawl } = {}) {
  const gate = new HostGate({ wait });
  const robots = new RobotsCache({ gate, fetchImpl, wait });
  const byHost = new Map();
  candidates.forEach((c, i) => { const h = hostOf(c.sourceUrl) || 'unknown'; if (!byHost.has(h)) byHost.set(h, []); byHost.get(h).push(i); });
  const queues = [...byHost.values()];
  const results = new Array(candidates.length).fill(null);
  let qi = 0;
  let maxActive = 0; let active = 0;
  const worker = async () => {
    while (qi < queues.length) {
      const queue = queues[qi++];
      active++; maxActive = Math.max(maxActive, active);
      for (const i of queue) {
        if (Date.now() > deadline) break;
        const c = candidates[i];
        try {
          results[i] = await verifyOne(c, { target: c.target || target, profile: c.profile || profile, gate, robots, fetchImpl, wait, firecrawl });
        } catch (e) {
          results[i] = { sourceUrl: c.sourceUrl, sourceDomain: hostOf(c.sourceUrl), status: 'error', note: String(e.message || e).slice(0, 200), checkedAt: new Date(), cls: classify({ sourceUrl: c.sourceUrl }) };
        }
        if (onResult) await onResult(results[i], c);
      }
      active--;
    }
  };
  await Promise.all(Array.from({ length: Math.min(hosts, queues.length) }, worker));
  return Object.assign(results, { maxActiveHosts: maxActive, gateLog: gate.log });
}
