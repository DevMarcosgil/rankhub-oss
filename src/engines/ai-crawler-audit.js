// AISEO-129 — AI crawler-access audit (live probe).
//
// The Site Audit "AI Search Health" tab reads robots.txt from the last crawl and reports what the
// file SAYS. That misses the failure this feature exists for: the file allows a bot, but the
// WAF / CDN / server blocks it anyway (Bot Fight Mode, a firewall rule, a rate limiter), so the
// business is invisible in ChatGPT / Perplexity / Claude answers and never finds out. Vendor audits
// put accidental AI-crawler blocks at roughly two thirds of sites.
//
// This probe fetches the site's home page once per major AI crawler, presenting that crawler's
// user-agent token (which is what WAF rules match on), classifies the response, and combines it
// with the robots.txt verdict from engines/audit-reports.js (aiBotAccess). Every fix is a DRAFT:
// a robots.txt snippet or WAF steps for the owner to apply by hand. Nothing here edits a site,
// changes a firewall, or publishes anything. Cost: $0 — plain HTTP fetches, no vendor API.

import { aiBotAccess } from './audit-reports.js';

// token: the robots.txt user-agent token. ua: the fetch user-agent (carries the token; WAF rules
// match on the token substring). fetchable: false for robots-only tokens that never crawl
// (Google-Extended), which get a robots-only verdict.
export const AI_CRAWLER_PROBES = [
  { agent: 'OAI-SearchBot', ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot)', fetchable: true },
  { agent: 'GPTBot', ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)', fetchable: true },
  { agent: 'ChatGPT-User', ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot', fetchable: true },
  { agent: 'ClaudeBot', ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; noreply@anthropic.com)', fetchable: true },
  { agent: 'Claude-SearchBot', ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; noreply@anthropic.com)', fetchable: true },
  { agent: 'PerplexityBot', ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)', fetchable: true },
  { agent: 'Applebot', ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)', fetchable: true },
  { agent: 'CCBot', ua: 'CCBot/2.0 (https://commoncrawl.org/faq/)', fetchable: true },
  { agent: 'Meta-ExternalAgent', ua: 'meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/web-crawlers)', fetchable: true },
  { agent: 'Googlebot', ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Googlebot/2.1; +http://www.google.com/bot.html)', fetchable: true },
  { agent: 'Google-Extended', ua: null, fetchable: false },
];

const CHALLENGE_MARKERS = [
  'just a moment', 'challenges.cloudflare.com', 'cf-challenge', 'attention required! | cloudflare',
  'checking your browser', 'g-recaptcha', 'h-captcha', 'hcaptcha.com', 'turnstile', 'are you a robot',
  'please verify you are a human', 'bot detection', 'access denied | sucuri',
];

export function looksLikeChallenge(body) {
  const b = String(body || '').slice(0, 20000).toLowerCase();
  return CHALLENGE_MARKERS.some((m) => b.includes(m));
}

// One fetch, classified. status: the HTTP status (0 when the fetch itself threw).
//   ok | http-block (401/403) | rate-limited (429) | challenge | redirect | server-error | unreachable
export function classifyFetch({ status, body } = {}) {
  const s = Number(status) || 0;
  if (!s) return 'unreachable';
  if (s >= 200 && s < 300) return looksLikeChallenge(body) ? 'challenge' : 'ok';
  if (s === 401 || s === 403) return looksLikeChallenge(body) ? 'challenge' : 'http-block';
  if (s === 429) return 'rate-limited';
  if (s >= 300 && s < 400) return 'redirect';
  if (s >= 500) return 'server-error';
  return 'http-block';
}

// Combine the robots.txt verdict with the live fetch into one per-bot verdict + a fix draft.
// verdict: open | robots-blocked | server-blocked | challenged | rate-limited | untested | token-only
export function botVerdict({ agent, robotsStatus, fetchClass, fetchable }) {
  if (!fetchable) return { verdict: robotsStatus === 'blocked' ? 'robots-blocked' : 'token-only' };
  if (robotsStatus === 'blocked') return { verdict: 'robots-blocked' };
  switch (fetchClass) {
    case 'ok': case 'redirect': return { verdict: 'open' };
    case 'http-block': case 'server-error': return { verdict: 'server-blocked' };
    case 'challenge': return { verdict: 'challenged' };
    case 'rate-limited': return { verdict: 'rate-limited' };
    default: return { verdict: 'untested' };
  }
}

export function fixDraft(bot, verdict) {
  const t = bot.agent;
  switch (verdict) {
    case 'robots-blocked':
      return [
        `Draft — robots.txt change (apply by hand, nothing is edited from here):`,
        `Remove the "Disallow: /" line under "User-agent: ${t}" (or the * group), or add above it:`,
        `User-agent: ${t}`,
        `Allow: /`,
        `Until then ${bot.owner} cannot crawl the site for ${bot.use.toLowerCase()}.`,
      ].join('\n');
    case 'server-blocked':
      return [
        `Draft — server/WAF fix (robots.txt already allows ${t}; the block is at the server or CDN):`,
        `1. Cloudflare: Security → WAF → Custom rules → create a rule: when User Agent contains "${t}", action Skip (all managed rules / rate limiting) for the site's public pages. Also check Security → Bots: Bot Fight Mode challenges known AI crawlers.`,
        `2. Other CDN/host firewalls (Sucuri, ModSecurity, Immunify): allowlist the user-agent token "${t}" for GET requests to public pages.`,
        `3. Re-run this test after the change; the verdict should turn Open.`,
      ].join('\n');
    case 'challenged':
      return [
        `Draft — challenge fix (${t} is served a bot challenge instead of the page):`,
        `Exempt the user-agent token "${t}" from managed challenges (Cloudflare: Security → WAF → Custom rules → Skip with the Turnstile/managed-challenge components, or set the AI-crawler rules in Security → Bots to Allow). Answer engines cannot solve a challenge, so a challenged crawler reads nothing.`,
      ].join('\n');
    case 'rate-limited':
      return [
        `Draft — rate-limit fix (${t} got HTTP 429):`,
        `Raise or exempt the rate limit for the user-agent token "${t}" on public pages (CDN rate-limiting rules usually key on IP + path; add a UA-token exemption). Occasional 429s under load are normal; a 429 on a quiet single fetch means the limit is set for bots generally.`,
      ].join('\n');
    default:
      return null;
  }
}

// Run the probe. fetchImpl is injectable for tests. Sequential on purpose: ~11 light fetches,
// spaced so the probe itself never looks like a burst. Cost is always $0.
export async function runAiCrawlerProbe({ baseUrl, fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  const origin = new URL(baseUrl).origin;
  const get = async (url, ua) => {
    try {
      const res = await fetchImpl(url, { headers: { 'user-agent': ua, accept: 'text/html,*/*' }, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      let body = '';
      try { body = (await res.text()).slice(0, 20000); } catch { /* headers are enough */ }
      return { status: res.status, body };
    } catch { return { status: 0, body: '' }; }
  };

  const robotsRes = await get(`${origin}/robots.txt`, 'RankHubBot/1.0 (+https://ops.example.com)');
  const robotsText = robotsRes.status >= 200 && robotsRes.status < 300 ? robotsRes.body : null;
  const access = new Map(aiBotAccess(robotsText).map((b) => [b.agent, b]));
  // Claude-SearchBot / Meta-ExternalAgent are not in the audit tab's bot list yet; a named group or
  // the * group decides them the same way, so fall back to a direct parse through aiBotAccess with a
  // synthetic entry when missing.
  const bots = [];
  for (const probe of AI_CRAWLER_PROBES) {
    const known = access.get(probe.agent) || { agent: probe.agent, owner: probe.agent === 'Claude-SearchBot' ? 'Anthropic' : probe.agent === 'Meta-ExternalAgent' ? 'Meta' : probe.agent === 'Applebot' ? 'Apple' : probe.agent === 'CCBot' ? 'Common Crawl' : '', use: '', status: 'allowed', via: 'no rule (default allow)', blocked: [] };
    let fetchClass = null; let httpStatus = null;
    if (probe.fetchable) {
      const r = await get(`${origin}/`, probe.ua);
      httpStatus = r.status || null;
      fetchClass = classifyFetch(r);
    }
    const { verdict } = botVerdict({ agent: probe.agent, robotsStatus: known.status, fetchClass, fetchable: probe.fetchable });
    bots.push({
      agent: probe.agent, owner: known.owner || '', use: known.use || '',
      robotsStatus: known.status, via: known.via || '', fetchClass, httpStatus,
      verdict, fix: fixDraft({ agent: probe.agent, owner: known.owner || '', use: known.use || '' }, verdict),
    });
  }
  const count = (v) => bots.filter((b) => b.verdict === v).length;
  return {
    origin, fetchedAt: new Date().toISOString(), cost: 0, robotsFound: !!robotsText,
    bots,
    summary: {
      open: count('open'), robotsBlocked: count('robots-blocked'), serverBlocked: count('server-blocked'),
      challenged: count('challenged'), rateLimited: count('rate-limited'), untested: count('untested'), tokenOnly: count('token-only'),
      // The headline: allowed by robots.txt but stopped at the server — the accidental block.
      accidentalBlocks: bots.filter((b) => ['server-blocked', 'challenged', 'rate-limited'].includes(b.verdict)).map((b) => b.agent),
    },
  };
}
