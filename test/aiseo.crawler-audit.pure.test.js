// AISEO-129 — AI crawler-access audit: pure classification, verdicts, fix drafts, and the probe
// runner against a stub fetch. No DB, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyFetch, botVerdict, fixDraft, runAiCrawlerProbe, looksLikeChallenge } from '../src/engines/ai-crawler-audit.js';

test('classifyFetch separates ok, http block, challenge, rate limit, errors', () => {
  assert.equal(classifyFetch({ status: 200, body: '<html>real page</html>' }), 'ok');
  assert.equal(classifyFetch({ status: 403, body: 'Forbidden' }), 'http-block');
  assert.equal(classifyFetch({ status: 401, body: '' }), 'http-block');
  assert.equal(classifyFetch({ status: 403, body: '<title>Just a moment...</title>' }), 'challenge');
  assert.equal(classifyFetch({ status: 200, body: 'Attention Required! | Cloudflare' }), 'challenge');
  assert.equal(classifyFetch({ status: 429, body: '' }), 'rate-limited');
  assert.equal(classifyFetch({ status: 503, body: '' }), 'server-error');
  assert.equal(classifyFetch({ status: 301, body: '' }), 'redirect');
  assert.equal(classifyFetch({ status: 0, body: '' }), 'unreachable');
  assert.equal(looksLikeChallenge('please verify you are a human'), true);
  assert.equal(looksLikeChallenge('a normal roofing page'), false);
});

test('botVerdict: the accidental block is robots-allowed + server-blocked', () => {
  assert.equal(botVerdict({ agent: 'OAI-SearchBot', robotsStatus: 'allowed', fetchClass: 'http-block', fetchable: true }).verdict, 'server-blocked');
  assert.equal(botVerdict({ agent: 'OAI-SearchBot', robotsStatus: 'allowed', fetchClass: 'challenge', fetchable: true }).verdict, 'challenged');
  assert.equal(botVerdict({ agent: 'GPTBot', robotsStatus: 'blocked', fetchClass: 'ok', fetchable: true }).verdict, 'robots-blocked');
  assert.equal(botVerdict({ agent: 'GPTBot', robotsStatus: 'allowed', fetchClass: 'ok', fetchable: true }).verdict, 'open');
  assert.equal(botVerdict({ agent: 'GPTBot', robotsStatus: 'partial', fetchClass: 'ok', fetchable: true }).verdict, 'open');
  assert.equal(botVerdict({ agent: 'Google-Extended', robotsStatus: 'allowed', fetchClass: null, fetchable: false }).verdict, 'token-only');
  assert.equal(botVerdict({ agent: 'Google-Extended', robotsStatus: 'blocked', fetchClass: null, fetchable: false }).verdict, 'robots-blocked');
  assert.equal(botVerdict({ agent: 'CCBot', robotsStatus: 'allowed', fetchClass: 'unreachable', fetchable: true }).verdict, 'untested');
});

test('fixDraft gives a robots draft for robots blocks and WAF steps for server blocks', () => {
  const r = fixDraft({ agent: 'GPTBot', owner: 'OpenAI', use: 'Training crawler' }, 'robots-blocked');
  assert.match(r, /User-agent: GPTBot/);
  assert.match(r, /Allow: \//);
  const s = fixDraft({ agent: 'OAI-SearchBot', owner: 'OpenAI', use: 'ChatGPT search results' }, 'server-blocked');
  assert.match(s, /robots\.txt already allows OAI-SearchBot/);
  assert.match(s, /OAI-SearchBot/);
  assert.equal(fixDraft({ agent: 'GPTBot', owner: 'OpenAI', use: '' }, 'open'), null);
});

test('probe runner: combines robots.txt with per-UA live fetches (stub fetch)', async () => {
  const robots = 'User-agent: *\nAllow: /\n\nUser-agent: GPTBot\nDisallow: /\n';
  const fetchImpl = async (url, opts = {}) => {
    const ua = opts.headers?.['user-agent'] || '';
    if (url.endsWith('/robots.txt')) return { status: 200, text: async () => robots };
    if (/PerplexityBot/.test(ua)) return { status: 403, text: async () => 'Forbidden by firewall' };
    if (/ClaudeBot/.test(ua)) return { status: 403, text: async () => '<title>Just a moment...</title>' };
    return { status: 200, text: async () => '<html>home</html>' };
  };
  const out = await runAiCrawlerProbe({ baseUrl: 'https://example.com/some/page', fetchImpl });
  assert.equal(out.cost, 0);
  assert.equal(out.origin, 'https://example.com');
  const by = Object.fromEntries(out.bots.map((b) => [b.agent, b]));
  assert.equal(by['GPTBot'].verdict, 'robots-blocked');
  assert.equal(by['PerplexityBot'].verdict, 'server-blocked');
  assert.equal(by['ClaudeBot'].verdict, 'challenged');
  assert.equal(by['OAI-SearchBot'].verdict, 'open');
  assert.equal(by['Google-Extended'].verdict, 'token-only');
  assert.deepEqual(out.summary.accidentalBlocks.sort(), ['ClaudeBot', 'PerplexityBot']);
  assert.match(by['PerplexityBot'].fix, /Draft — server\/WAF fix/);
});
