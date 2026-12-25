import { load } from 'cheerio';
import { extractCompanyFacts, publicPageLink, safePageText } from './company-site-signals.js';
import { firecrawlScrape } from '../backlinks/firecrawl.js';
import { blockedReason } from '../backlinks/extract.js';
import { safeFetch } from '../util/safe-fetch.js';
import { USER_AGENT, parseRobots } from '../engines/crawler.js';
import { evidenceLink, marketDomain } from './market-evidence.js';

const rootFor = (input, domain) => {
  try {
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname !== '/' ||
      url.search || url.hash || ![domain, 'www.' + domain].includes(url.hostname)) return null;
    return url.href;
  } catch { return null; }
};

// Fail closed. The rendered version can run only after the public home page itself
// allowed an ordinary GET. Never follow an off-domain redirect, a path or a login.
async function accessible(domain, request) {
  const get = url => request(url, { headers: { 'User-Agent': USER_AGENT }, redirect: 'manual', timeoutMs: 7000, maxBytes: 1024 * 1024 });
  let root = 'https://' + domain + '/';
  for (let hop = 0; hop < 2; hop++) {
    const robots = await get(root + 'robots.txt');
    if (robots.status === 200) {
      const body = await robots.text();
      if (!parseRobots(body).isAllowed('/') || !parseRobots(body, 'firecrawl').isAllowed('/') ||
        blockedReason(robots.status, body, '')) return null;
    } else if (![404, 410].includes(robots.status)) {
      const redirect = robots.headers.get('location');
      if (robots.status >= 300 && robots.status < 400 && redirect &&
        new URL(redirect, root).href === 'https://www.' + domain + '/robots.txt' && hop === 0) {
        root = 'https://www.' + domain + '/';
        continue;
      }
      return null;
    }
    const page = await get(root);
    if (page.status === 200) {
      const html = await page.text();
      return html.trim() && !blockedReason(200, html, '') ? root : null;
    }
    const redirect = page.headers.get('location');
    if (!redirect || page.status < 300 || page.status >= 400) return null;
    root = rootFor(new URL(redirect, root).href, domain);
    if (!root) return null;
  }
  return null;
}

const provider = (url, options) => safeFetch(url, { ...options, maxBytes: 3 * 1024 * 1024, timeoutMs: 32000, redirect: 'error' });

export async function captureHomepage(domain, { env, request = safeFetch, http = provider, authorized }) {
  const absent = { status: 'unavailable' };
  try {
    if (!domain || marketDomain(domain) !== domain) return { status: 'restricted' };
    const root = await accessible(domain, request);
    if (!root) return { status: 'restricted' };
    if (!await authorized()) return { status: 'disabled' };
    const result = await firecrawlScrape(root, { env, http, timeoutMs: 35000 });
    const final = rootFor(result.finalUrl || root, domain);
    if (!result.ok || result.status !== 200 || !final ||
      blockedReason(result.status, result.html, '')) return absent;
    const $ = load(result.html);
    const business = extractCompanyFacts($, final, domain);
    $('script,style,noscript,template').remove();
    const title = safePageText($('title').first().text()), heading = safePageText($('h1').first().text());
    if (!title && !heading && !business.companies.some(c => c.name || c.legalName)) return absent;
    const links = new Map();
    $('a[href]').each((_, node) => {
      if (links.size >= 24) return;
      const label = safePageText($(node).text());
      if (!label) return;
      try {
        const url = evidenceLink(new URL($(node).attr('href'), final).href, domain);
        if (url !== final && publicPageLink(url)) links.set(url, label);
      } catch { /* Invalid anchors are not evidence. */ }
    });
    return {
      status: 'observed', url: final, business, observedAt: new Date().toISOString(), title, heading,
      links: [...links].map(([url, label]) => ({ url, label }))
    };
  } catch { return absent; }
}

export function pageChanges(current, prior) {
  if (current?.status !== 'observed' || prior?.status !== 'observed') return null;
  const added = current.links.filter(link => !prior.links.some(old => old.url === link.url));
  const missing = prior.links.filter(link => !current.links.some(now => now.url === link.url));
  return {
    previousDate: prior.observedAt,
    previousTitle: current.title !== prior.title ? prior.title : null,
    previousHeading: current.heading !== prior.heading ? prior.heading : null,
    added, missing,
  };
}
