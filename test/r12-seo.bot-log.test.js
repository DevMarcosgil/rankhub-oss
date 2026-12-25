// r12 track 6, BQ-40: AI bot analytics from an imported access log on /seo/agent-readiness (tab "AI bot hits").
// Exact counts from a fixture (6 AI-bot lines + noise), a file over the cap is refused, and no IP or user agent is stored.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { parseAccessLog, LOG_MAX_BYTES } = await import('../src/tools/quick-audit.js');

const realFetch = globalThis.fetch;
const outside = [];
let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  globalThis.fetch = async (u, opts) => {
    const url = String(u?.url || u);
    if (/^https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(url)) { outside.push(url); throw new Error(`network call: ${url}`); }
    return realFetch(u, opts);
  };
});
after(async () => { globalThis.fetch = realFetch; await app?.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

const L = (ip, date, path, ua) => `${ip} - - [${date} -0400] "GET ${path} HTTP/1.1" 200 1234 "-" "${ua}"`;
const FIXTURE = [
  L('203.0.113.7', '04/Oct/2026:08:01:00', '/roof-repair?utm=x', 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)'),
  L('203.0.113.7', '04/Oct/2026:08:02:00', '/roof-repair', 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)'),
  L('198.51.100.9', '04/Oct/2026:09:00:00', '/', 'Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)'),
  L('198.51.100.10', '05/Oct/2026:10:00:00', '/flat-roofs', 'Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)'),
  L('198.51.100.11', '05/Oct/2026:10:05:00', '/flat-roofs', 'Mozilla/5.0 (compatible; Bytespider; spider-feedback@bytedance.com)'),
  L('198.51.100.12', '05/Oct/2026:11:00:00', '/', 'CCBot/2.0 (https://commoncrawl.org/faq/)'),
  // noise: people, Googlebot, a health check and garbage
  L('192.0.2.1', '05/Oct/2026:11:01:00', '/', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128.0 Safari/537.36'),
  L('192.0.2.2', '05/Oct/2026:11:02:00', '/contact', 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'),
  '127.0.0.1 - - [05/Oct/2026:11:03:00 -0400] "HEAD /healthz HTTP/1.1" 200 0',
  'this is not a log line',
  '',
].join('\n');

async function setup() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'r12bot@example.com', password: 'longenough123', name: 'B', workspace: 'Bot Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE users SET ui_mode = "advanced"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  return { b: createBrowser(app, { cookie }), p: await one('SELECT id FROM projects LIMIT 1') };
}

test('parser: exact counts per day, bot and path; noise is not counted', () => {
  const r = parseAccessLog(FIXTURE);
  assert.equal(r.lines, 10);
  assert.equal(r.bot, 6);
  assert.equal(r.unparsed, 1);
  assert.deepEqual(r.rows.map((x) => `${x.day} ${x.bot} ${x.path} ${x.hits}`).sort(), [
    '2026-10-04 ClaudeBot / 1',
    '2026-10-04 GPTBot /roof-repair 2',
    '2026-10-05 Bytespider /flat-roofs 1',
    '2026-10-05 CCBot / 1',
    '2026-10-05 PerplexityBot /flat-roofs 1',
  ]);
});

test('import through the page: stored aggregated only, no IP or user agent kept; over-cap file refused; GET imports nothing', async () => {
  const { b, p } = await setup();
  const path = `/seo/agent-readiness?tab=bots&project=${p.id}`;
  // GET carrying the fields never imports
  await b.get(`${path}&bot_action=import&log=${encodeURIComponent(FIXTURE.split('\n')[0])}`);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM bot_log_imports')).n), 0);
  const r = await b.post(path, { bot_action: 'import', log_name: 'access.log', log: FIXTURE });
  assert.equal(r.statusCode, 200, String(r.body).slice(0, 300));
  assert.match(r.body, /Imported 10 lines: 6 AI-bot hits/);
  assert.ok(!r.body.includes('203.0.113.7'), 'the log text is not echoed back');
  const imp = await one('SELECT * FROM bot_log_imports');
  assert.equal(imp.lines_bot, 6);
  assert.equal(imp.filename, 'access.log');
  assert.equal(Number((await one('SELECT SUM(hits) AS n FROM bot_hits')).n), 6);
  // schema: no column can hold an IP, user agent, referrer or raw line
  const cols = (await q("SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name IN ('bot_hits', 'bot_log_imports')")).map((x) => `${x.t || x.TABLE_NAME}.${x.c || x.COLUMN_NAME}`.toLowerCase());
  assert.ok(cols.length >= 15, cols.join(','));
  assert.deepEqual(cols.filter((c) => /ip|agent|ua$|referer|referrer|line$|raw/.test(c.split('.')[1]) && !/lines_/.test(c.split('.')[1])), []);
  const dump = JSON.stringify([...(await q('SELECT * FROM bot_hits')), ...(await q('SELECT * FROM bot_log_imports'))]);
  assert.ok(!/203\.0\.113|198\.51\.100|192\.0\.2|Mozilla|compatible/.test(dump), 'no IP or user agent stored');
  // the page reads the aggregates
  const vm = (await b.get(`${path}&format=json`)).json();
  const perBot = Object.fromEntries(vm.tables[0].rows.map((x) => [x.bot, x.hits]));
  assert.deepEqual(perBot, { GPTBot: 2, ClaudeBot: 1, PerplexityBot: 1, Bytespider: 1, CCBot: 1 });
  assert.equal(vm.kpis[0].value, 6);
  // over the cap: refused, nothing stored
  const big = `${FIXTURE}\n${'x'.repeat(LOG_MAX_BYTES)}`;
  const refused = await b.post(path, { bot_action: 'import', log: big });
  assert.ok(refused.statusCode === 413 || /the limit is/.test(refused.body), `${refused.statusCode} ${String(refused.body).slice(0, 200)}`);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM bot_log_imports')).n), 1);
  // the page check tab still exists alongside
  assert.ok(vm.tabs.some((t) => t.key === 'page') && vm.tabs.some((t) => t.key === 'bots'));
  const html = await b.get(path);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Import an access log/);
  assert.deepEqual(outside, [], 'no outside fetch');
});

// A file import in the browser runs the page's own script: it reads the file, fills the form and calls form.submit().
// The server already put one _csrf field into the form, so the script must not add a second one (two fields arrive as an
// array and the CSRF check refuses the import). Run that exact inline script against the served form and post what it builds.
test('file import from the page script posts exactly one _csrf and the import succeeds', async () => {
  const { b, p } = await setup();
  const path = `/seo/agent-readiness?tab=bots&project=${p.id}`;
  const page = await b.get(path);
  assert.equal(page.statusCode, 200);
  const cheerio = await import('cheerio');
  const vmMod = await import('node:vm');
  const $ = cheerio.load(page.body);
  const meta = $('meta[name="csrf-token"]').attr('content');
  assert.ok(meta, 'page carries the csrf meta');
  const $form = $('form[data-bot-log]');
  assert.equal($form.length, 1);
  const script = $('script').toArray().map((s) => $(s).html()).find((s) => s.includes('[data-bot-log]'));
  assert.ok(script, 'inline import script present');
  // Minimal DOM over the served form: every named field keeps its order; appended inputs go to the end.
  const fields = $form.find('input[name], textarea[name]').toArray().map((el) => ({ name: $(el).attr('name'), value: el.tagName === 'textarea' ? $(el).text() : ($(el).attr('value') || ''), type: $(el).attr('type') || '' }));
  const find = (sel) => {
    const m = /^(input|textarea)\[name=([\w-]+)\]$/.exec(sel);
    if (m) return fields.find((f) => f.name === m[2] && (m[1] === 'textarea' ? f.type === '' : f.type !== '')) || null;
    if (sel === '[data-bot-log-file]') return fileInput;
    if (sel === '[data-bot-log-msg]') return { textContent: '' };
    return null;
  };
  let submitted = false; let handler;
  const fileInput = { files: [{ name: 'access.log', size: Buffer.byteLength(FIXTURE) }] };
  const form = { querySelector: find, addEventListener: (ev, fn) => { if (ev === 'submit') handler = fn; }, appendChild: (el) => fields.push(el), submit: () => { submitted = true; } };
  const document = {
    querySelector: (sel) => (sel === '[data-bot-log]' ? form : sel === 'meta[name="csrf-token"]' ? { content: meta } : null),
    createElement: () => ({ type: '', name: '', value: '' }),
  };
  class FileReader { readAsText() { this.result = FIXTURE; this.onload(); } }
  vmMod.runInNewContext(script, { document, FileReader, String, Number, Math });
  assert.ok(handler, 'submit handler bound');
  handler({ preventDefault() {} });
  assert.ok(submitted, 'form.submit() called');
  const csrfFields = fields.filter((f) => f.name === '_csrf');
  assert.equal(csrfFields.length, 1, `exactly one _csrf field, got ${csrfFields.length}`);
  const body = new URLSearchParams(fields.filter((f) => f.name).map((f) => [f.name, String(f.value)])).toString();
  // Post as the browser would: cookie + form body, no X-CSRF-Token header.
  const r = await app.inject({ method: 'POST', url: path, headers: { cookie: b.cookie(), 'content-type': 'application/x-www-form-urlencoded' }, payload: body });
  assert.equal(r.statusCode, 200, String(r.body).slice(0, 300));
  assert.match(r.body, /Imported 10 lines: 6 AI-bot hits/);
  const imp = await one('SELECT * FROM bot_log_imports');
  assert.equal(imp.filename, 'access.log');
  assert.equal(imp.lines_bot, 6);
});
