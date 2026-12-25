// Log File Analysis (SEO lane S5, spec row "Log file analysis"). Pure parsing, streaming and crawl-budget maths; the
// database half is src/engines/log-store.js.
//
// A log arrives as a plain or gzip-compressed combined / nginx access log. It is read as a STREAM: bytes are counted as
// they arrive (an upload cap), gzip is detected by its two magic bytes (not the file name), decompressed output is
// counted too (a zip-bomb cap), and each line is parsed and folded into counters the moment it is complete. The file is
// never held in memory and never written to disk.
//
// What is kept: counts per day, bot, kind, path and HTTP status. What is NOT kept, because it is not needed: IP
// addresses, user agent strings, referrers, query strings and raw lines. A crawler is recognised by the documented
// user agent token only. A user agent can be faked by anyone, so every figure is labelled "user agent only"; verifying
// a hit by reverse DNS needs the IP address (which we drop on purpose) and one DNS lookup per address, so it is not done.
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import zlib from 'node:zlib';

export const LIMITS = {
  upload: 25 * 1024 * 1024,      // bytes accepted from the browser (compressed or plain)
  raw: 300 * 1024 * 1024,        // bytes after decompression
  lines: 3_000_000,              // log lines read
  lineBytes: 8192,               // a longer line is skipped, not parsed
  rows: 20000,                   // distinct (day, bot, path, status) rows kept per import; the rest fold into '(other)'
};

// AI crawlers (moved here from src/tools/quick-audit.js, which re-exports it). Google-Extended is a robots.txt token,
// not a user agent: Google crawls with Googlebot, so it can never be counted from a log; it is listed so the table says so.
export const AI_BOTS = [
  { bot: 'GPTBot', re: /gptbot/i, owner: 'OpenAI' },
  { bot: 'OAI-SearchBot', re: /oai-searchbot/i, owner: 'OpenAI' },
  { bot: 'ChatGPT-User', re: /chatgpt-user/i, owner: 'OpenAI' },
  { bot: 'ClaudeBot', re: /claudebot/i, owner: 'Anthropic' },
  { bot: 'Claude-User', re: /claude-user/i, owner: 'Anthropic' },
  { bot: 'Claude-SearchBot', re: /claude-searchbot/i, owner: 'Anthropic' },
  { bot: 'anthropic-ai', re: /anthropic-ai/i, owner: 'Anthropic' },
  { bot: 'PerplexityBot', re: /perplexitybot/i, owner: 'Perplexity' },
  { bot: 'Perplexity-User', re: /perplexity-user/i, owner: 'Perplexity' },
  { bot: 'Google-Extended', re: /google-extended/i, owner: 'Google' },
  { bot: 'Bytespider', re: /bytespider/i, owner: 'ByteDance' },
  { bot: 'CCBot', re: /ccbot/i, owner: 'Common Crawl' },
  { bot: 'Amazonbot', re: /amazonbot/i, owner: 'Amazon' },
  { bot: 'Applebot-Extended', re: /applebot-extended/i, owner: 'Apple' },
  { bot: 'Meta-ExternalAgent', re: /meta-externalagent/i, owner: 'Meta' },
  { bot: 'cohere-ai', re: /cohere-ai/i, owner: 'Cohere' },
  { bot: 'DuckAssistBot', re: /duckassistbot/i, owner: 'DuckDuckGo' },
  { bot: 'MistralAI-User', re: /mistralai-user/i, owner: 'Mistral' },
];

// Search engine crawlers by the user agent tokens their owners document. The specific Google crawlers come before the
// general Googlebot so "Googlebot-Image" is not counted as Googlebot.
export const SEARCH_BOTS = [
  { bot: 'Googlebot-Image', re: /googlebot-image/i, owner: 'Google' },
  { bot: 'Googlebot-Video', re: /googlebot-video/i, owner: 'Google' },
  { bot: 'Googlebot-News', re: /googlebot-news/i, owner: 'Google' },
  { bot: 'Google-InspectionTool', re: /google-inspectiontool/i, owner: 'Google' },
  { bot: 'GoogleOther', re: /googleother/i, owner: 'Google' },
  { bot: 'AdsBot-Google', re: /adsbot-google/i, owner: 'Google' },
  { bot: 'Storebot-Google', re: /storebot-google/i, owner: 'Google' },
  { bot: 'Googlebot', re: /googlebot/i, owner: 'Google' },
  { bot: 'Bingbot', re: /bingbot/i, owner: 'Microsoft' },
  { bot: 'BingPreview', re: /bingpreview/i, owner: 'Microsoft' },
  { bot: 'DuckDuckBot', re: /duckduckbot/i, owner: 'DuckDuckGo' },
  { bot: 'YandexBot', re: /yandex(bot|images|mobilebot)?\//i, owner: 'Yandex' },
  { bot: 'Baiduspider', re: /baiduspider/i, owner: 'Baidu' },
  { bot: 'Applebot', re: /applebot(?!-extended)/i, owner: 'Apple' },
  { bot: 'Yahoo Slurp', re: /yahoo!? slurp/i, owner: 'Yahoo' },
];

export const ALL_BOTS = [
  ...AI_BOTS.map((b) => ({ ...b, kind: 'ai' })),
  ...SEARCH_BOTS.map((b) => ({ ...b, kind: 'search' })),
];
// AI tokens that are a superset of a search token must win ("Applebot-Extended" before "Applebot"); every other pair is
// disjoint, so one lookup order is enough: AI list first, then search list.
export const BOT_KIND = Object.fromEntries(ALL_BOTS.map((b) => [b.bot, b.kind]));
export const BOT_OWNER = Object.fromEntries(ALL_BOTS.map((b) => [b.bot, b.owner]));

// { bot, kind } for a user agent, or null.
export function identifyBot(ua) {
  const s = String(ua || '');
  if (!s) return null;
  for (const b of ALL_BOTS) if (b.re.test(s)) return { bot: b.bot, kind: b.kind };
  return null;
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
// combined: ip ident user [10/Oct/2026:13:55:36 -0700] "GET /path HTTP/1.1" 200 2326 "referer" "user agent"
const LINE_RE = /^\S+\s+\S+\s+\S+\s+\[(\d{1,2})\/([A-Za-z]{3})\/(\d{4}):[^\]]*\]\s+"(?:[A-Z]+)\s+(\S+)[^"]*"\s+(\d{3})\s+\S+(?:\s+"[^"]*"\s+"([^"]*)")?/;

// One line -> { day, path, status, ua } or null when it is not an access-log line.
export function parseLine(raw) {
  const m = LINE_RE.exec(raw);
  if (!m) return null;
  const mon = MONTHS[m[2].toLowerCase()];
  if (!mon) return null;
  const day = `${m[3]}-${String(mon).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
  let path = String(m[4] || '/').replace(/^https?:\/\/[^/]+/i, '').split('?')[0].split('#')[0] || '/';
  if (!path.startsWith('/')) path = `/${path}`;
  return { day, path: path.slice(0, 255), status: Number(m[5]), ua: m[6] || '' };
}

export class LogAggregator {
  constructor({ maxRows = LIMITS.rows } = {}) {
    this.maxRows = maxRows;
    this.lines = 0; this.parsed = 0; this.unparsed = 0; this.bot = 0; this.skipped = 0; this.folded = 0;
    this.firstDay = null; this.lastDay = null;
    this.map = new Map();
  }
  add(raw) {
    if (!raw || !raw.trim()) return;
    this.lines++;
    const p = parseLine(raw);
    if (!p) { this.unparsed++; return; }
    this.parsed++;
    const id = identifyBot(p.ua);
    if (!id) return;
    this.bot++;
    if (!this.firstDay || p.day < this.firstDay) this.firstDay = p.day;
    if (!this.lastDay || p.day > this.lastDay) this.lastDay = p.day;
    let key = `${p.day}|${id.bot}|${p.status}|${p.path}`;
    if (!this.map.has(key) && this.map.size >= this.maxRows) { key = `${p.day}|${id.bot}|${p.status}|(other)`; this.folded++; }
    this.map.set(key, (this.map.get(key) || 0) + 1);
  }
  result() {
    const rows = [...this.map].map(([k, hits]) => {
      const [day, bot, status, ...p] = k.split('|');
      return { day, bot, kind: BOT_KIND[bot] || 'ai', path: p.join('|'), status: Number(status), hits };
    });
    return { lines: this.lines, parsed: this.parsed, unparsed: this.unparsed, bot: this.bot, folded: this.folded, firstDay: this.firstDay, lastDay: this.lastDay, rows };
  }
}

// Pure convenience for tests and the paste box: a whole string at once.
export function parseAccessText(text, opts) {
  const agg = new LogAggregator(opts);
  for (const raw of String(text || '').split(/\r?\n/)) agg.add(raw);
  return agg.result();
}

export class LogLimitError extends Error {
  constructor(message, limit) { super(message); this.name = 'LogLimitError'; this.limit = limit; this.status = 413; }
}

const mb = (n) => `${Math.round(n / 1024 / 1024)} MB`;

// Streams a Readable (the request body) into counters. Never rejects with a partial result: a limit or a bad gzip file
// rejects, and the caller stores nothing.
export async function analyzeStream(input, limits = {}) {
  const lim = { ...LIMITS, ...limits };
  const agg = new LogAggregator({ maxRows: lim.rows });
  const seen = { in: 0, raw: 0, gzip: false };

  async function* counted() {
    let head = Buffer.alloc(0); let decided = false;
    // destroyOnReturn:false: an early exit (a limit) must not destroy the HTTP request, or the 413 reply could not be sent.
    const it = typeof input.iterator === 'function' ? input.iterator({ destroyOnReturn: false }) : input;
    for await (const chunk of it) {
      const c = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      seen.in += c.length;
      if (seen.in > lim.upload) throw new LogLimitError(`The file is larger than ${mb(lim.upload)}. Split the log (one day or one week per file) and upload each part.`, 'upload');
      if (!decided) {
        head = Buffer.concat([head, c]);
        if (head.length < 2) continue;
        seen.gzip = head[0] === 0x1f && head[1] === 0x8b;
        decided = true;
        yield head; head = null;
      } else yield c;
    }
    if (!decided && head.length) yield head; // a 1-byte file: not gzip, plain text
  }

  const decoder = new StringDecoder('utf8');
  let carry = ''; let skipping = false;
  const feed = (text) => {
    carry += text;
    let nl;
    while ((nl = carry.indexOf('\n')) !== -1) {
      const line = carry.slice(0, nl);
      carry = carry.slice(nl + 1);
      if (skipping) { skipping = false; continue; }
      take(line);
    }
    if (carry.length > lim.lineBytes) { carry = ''; skipping = true; agg.skipped++; } // no newline in sight: not a text log line
  };
  const take = (line) => {
    if (line.length > lim.lineBytes) { agg.skipped++; return; }
    if (agg.lines >= lim.lines) throw new LogLimitError(`The log has more than ${lim.lines.toLocaleString('en-US')} lines. Split it and upload each part.`, 'lines');
    agg.add(line.endsWith('\r') ? line.slice(0, -1) : line);
  };
  const sink = new Writable({
    write(chunk, _enc, cb) {
      try {
        seen.raw += chunk.length;
        if (seen.raw > lim.raw) throw new LogLimitError(`The log is larger than ${mb(lim.raw)} once unpacked. Split it and upload each part.`, 'raw');
        feed(decoder.write(chunk));
        cb();
      } catch (e) { cb(e); }
    },
    final(cb) { try { feed(decoder.end()); if (carry && !skipping) take(carry); carry = ''; cb(); } catch (e) { cb(e); } },
  });

  // The generator is created first so the gzip decision exists before the pipeline wires the (optional) gunzip stage.
  const source = counted();
  const first = await source.next();
  if (first.done) return { ...agg.result(), bytesIn: 0, bytesRaw: 0, gzip: false };
  async function* replay() { yield first.value; yield* source; }
  const stages = seen.gzip ? [replay(), zlib.createGunzip(), sink] : [replay(), sink];
  try { await pipeline(...stages); }
  catch (e) {
    if (e instanceof LogLimitError) throw e;
    if (seen.gzip && /gzip|header|incorrect|unexpected end|invalid/i.test(String(e.message))) throw new LogLimitError('That file looks like gzip but could not be unpacked (it may be cut off). Upload it again or unpack it first.', 'gzip');
    throw e;
  }
  return { ...agg.result(), skipped: agg.skipped, bytesIn: seen.in, bytesRaw: seen.gzip ? seen.raw : seen.in, gzip: seen.gzip };
}

// ---------------- crawl-budget maths over stored rows ----------------
export const statusClass = (s) => { const n = Number(s); return n >= 200 && n < 300 ? '2xx' : n >= 300 && n < 400 ? '3xx' : n >= 400 && n < 500 ? '4xx' : n >= 500 && n < 600 ? '5xx' : 'other'; };
export const STATUS_CLASSES = ['2xx', '3xx', '4xx', '5xx', 'other'];

// rows: [{ day, bot, kind, path, status, hits }] (already filtered to one project and window).
export function budgetSummary(rows) {
  const byClass = Object.fromEntries(STATUS_CLASSES.map((c) => [c, 0]));
  const byBot = new Map(); const byDay = new Map(); const byPath = new Map(); const byStatus = new Map();
  let total = 0;
  for (const r of rows) {
    const hits = Number(r.hits) || 0; if (!hits) continue;
    total += hits;
    const cls = statusClass(r.status);
    byClass[cls] += hits;
    byStatus.set(Number(r.status), (byStatus.get(Number(r.status)) || 0) + hits);
    const b = byBot.get(r.bot) || { bot: r.bot, kind: r.kind, hits: 0, errors: 0, paths: new Set(), days: new Set() };
    b.hits += hits; if (cls === '4xx' || cls === '5xx') b.errors += hits; b.paths.add(r.path); b.days.add(r.day);
    byBot.set(r.bot, b);
    const d = byDay.get(r.day) || { day: r.day, hits: 0, search: 0, ai: 0, bots: {} };
    d.hits += hits; d[r.kind === 'search' ? 'search' : 'ai'] += hits; d.bots[r.bot] = (d.bots[r.bot] || 0) + hits;
    byDay.set(r.day, d);
    const p = byPath.get(r.path) || { path: r.path, hits: 0, search: 0, ai: 0, errors: 0, statuses: {}, bots: new Set() };
    p.hits += hits; p[r.kind === 'search' ? 'search' : 'ai'] += hits; if (cls === '4xx' || cls === '5xx') p.errors += hits;
    p.statuses[r.status] = (p.statuses[r.status] || 0) + hits; p.bots.add(r.bot);
    byPath.set(r.path, p);
  }
  const pct = (n) => (total ? Math.round((n / total) * 1000) / 10 : 0);
  return {
    total,
    byClass: STATUS_CLASSES.map((c) => ({ class: c, hits: byClass[c], pct: pct(byClass[c]) })),
    byStatus: [...byStatus].map(([status, hits]) => ({ status, hits, pct: pct(hits) })).sort((a, b) => b.hits - a.hits),
    bots: [...byBot.values()].map((b) => ({ bot: b.bot, kind: b.kind, hits: b.hits, errors: b.errors, errorPct: b.hits ? Math.round((b.errors / b.hits) * 1000) / 10 : 0, paths: b.paths.size, days: b.days.size })).sort((a, b) => b.hits - a.hits),
    days: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
    paths: [...byPath.values()].map((p) => ({ ...p, bots: [...p.bots].sort().join(', ') })).sort((a, b) => b.hits - a.hits),
  };
}

// Same path for '/a' and '/a/'; '/' stays '/'.
export const normPath = (p) => { const s = String(p || '/').split('?')[0].split('#')[0]; return s.length > 1 ? s.replace(/\/+$/, '') || '/' : '/'; };
export function pathOfUrl(url) {
  try { return normPath(decodeURI(new URL(url).pathname)); } catch { return normPath(String(url).replace(/^https?:\/\/[^/]+/i, '')); }
}

// Pages the Site Audit crawl found that no search crawler requested in the logs, and paths crawlers asked for that the
// crawl never reached (and that answered with an error or a redirect, i.e. crawl budget spent for nothing).
// pages: [{ url, status, noindex }] from crawl_pages. paths: budgetSummary().paths.
export function crawlCoverage(pages, paths) {
  const hit = new Map(paths.map((p) => [normPath(p.path), p]));
  const searchHit = new Set(paths.filter((p) => p.search > 0).map((p) => normPath(p.path)));
  const indexable = pages.filter((p) => p.status >= 200 && p.status < 300 && !p.noindex);
  const crawledSet = new Set(pages.map((p) => pathOfUrl(p.url)));
  const unvisited = indexable.filter((p) => !searchHit.has(pathOfUrl(p.url)));
  const wasted = paths.filter((p) => !crawledSet.has(normPath(p.path)) && p.path !== '(other)' && p.search > 0)
    .map((p) => ({ ...p, why: p.errors === p.hits ? 'always an error' : Object.keys(p.statuses).every((s) => Number(s) >= 300 && Number(s) < 400) ? 'always a redirect' : 'not found by the Site Audit crawl' }))
    .sort((a, b) => b.hits - a.hits);
  return {
    pagesInCrawl: pages.length, indexable: indexable.length,
    visited: indexable.length - unvisited.length,
    unvisited: unvisited.map((p) => ({ url: p.url, path: pathOfUrl(p.url) })),
    wasted,
    wastedHits: wasted.reduce((n, p) => n + p.hits, 0),
    coveragePct: indexable.length ? Math.round(((indexable.length - unvisited.length) / indexable.length) * 1000) / 10 : null,
    hitCount: hit.size,
  };
}
