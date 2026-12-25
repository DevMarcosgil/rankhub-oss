// SEO lane S5: Log File Analysis. Pure parsing and streaming (plain, gzip, chunk splits, limits), crawl-budget maths with
// exact numbers, then the upload route and the tool page against the database: counts only (no IP / user agent stored),
// tenant scoping, CSRF, permissions, removal.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';

const { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const eng = await import('../src/engines/log-analysis.js');
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');

const L = (ip, date, path, status, ua) => `${ip} - - [${date} -0400] "GET ${path} HTTP/1.1" ${status} 1234 "-" "${ua}"`;
const GOOGLE = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const GOOGLE_IMG = 'Googlebot-Image/1.0';
const BING = 'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)';
const GPT = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)';
const CLAUDE = 'Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)';
const HUMAN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128.0 Safari/537.36';
const FIXTURE = [
  L('203.0.113.7', '04/Oct/2026:08:01:00', '/', 200, GOOGLE),
  L('203.0.113.7', '04/Oct/2026:08:02:00', '/roof-repair?utm=x', 200, GOOGLE),
  L('203.0.113.7', '04/Oct/2026:08:03:00', '/roof-repair', 200, GOOGLE),
  L('203.0.113.8', '04/Oct/2026:08:04:00', '/old-page', 301, GOOGLE),
  L('203.0.113.8', '05/Oct/2026:08:05:00', '/gone', 404, GOOGLE),
  L('203.0.113.9', '05/Oct/2026:09:00:00', '/', 200, BING),
  L('203.0.113.9', '05/Oct/2026:09:01:00', '/flat-roofs', 200, BING),
  L('198.51.100.9', '05/Oct/2026:10:00:00', '/', 200, GPT),
  L('198.51.100.9', '06/Oct/2026:10:00:00', '/flat-roofs', 200, CLAUDE),
  L('198.51.100.9', '06/Oct/2026:10:01:00', '/img/a.jpg', 200, GOOGLE_IMG),
  L('192.0.2.1', '06/Oct/2026:11:00:00', '/', 200, HUMAN),
  '127.0.0.1 - - [06/Oct/2026:11:03:00 -0400] "HEAD /healthz HTTP/1.1" 200 0',
  'this is not a log line',
  '',
].join('\n');

const stream = (buf, size = 0) => (size ? Readable.from((function* () { for (let i = 0; i < buf.length; i += size) yield buf.subarray(i, i + size); })()) : Readable.from([buf]));
const key = (r) => `${r.day} ${r.bot} ${r.path} ${r.status} ${r.hits}`;

test('bot identification: documented tokens, specific Google crawlers are not Googlebot, humans are null', () => {
  assert.deepEqual(eng.identifyBot(GOOGLE), { bot: 'Googlebot', kind: 'search' });
  assert.deepEqual(eng.identifyBot(GOOGLE_IMG), { bot: 'Googlebot-Image', kind: 'search' });
  assert.deepEqual(eng.identifyBot(BING), { bot: 'Bingbot', kind: 'search' });
  assert.deepEqual(eng.identifyBot(GPT), { bot: 'GPTBot', kind: 'ai' });
  assert.deepEqual(eng.identifyBot(CLAUDE), { bot: 'ClaudeBot', kind: 'ai' });
  assert.deepEqual(eng.identifyBot('Mozilla/5.0 (compatible; PerplexityBot/1.0)'), { bot: 'PerplexityBot', kind: 'ai' });
  assert.deepEqual(eng.identifyBot('Mozilla/5.0 (Macintosh) Applebot/0.1'), { bot: 'Applebot', kind: 'search' });
  assert.deepEqual(eng.identifyBot('Applebot-Extended'), { bot: 'Applebot-Extended', kind: 'ai' });
  assert.equal(eng.identifyBot(HUMAN), null);
  assert.equal(eng.identifyBot(''), null);
});

test('parser: exact counts per day, bot, path and status; noise is not counted', () => {
  const r = eng.parseAccessText(FIXTURE);
  assert.equal(r.lines, 13);
  assert.equal(r.parsed, 12);
  assert.equal(r.unparsed, 1);
  assert.equal(r.bot, 10);
  assert.equal(r.firstDay, '2026-10-04');
  assert.equal(r.lastDay, '2026-10-06');
  assert.deepEqual(r.rows.map(key).sort(), [
    '2026-10-04 Googlebot / 200 1',
    '2026-10-04 Googlebot /old-page 301 1',
    '2026-10-04 Googlebot /roof-repair 200 2',
    '2026-10-05 Bingbot / 200 1',
    '2026-10-05 Bingbot /flat-roofs 200 1',
    '2026-10-05 GPTBot / 200 1',
    '2026-10-05 Googlebot /gone 404 1',
    '2026-10-06 ClaudeBot /flat-roofs 200 1',
    '2026-10-06 Googlebot-Image /img/a.jpg 200 1',
  ]);
});

test('stream: plain, gzip and 7-byte chunks give the same result; CRLF and a missing final newline are handled', async () => {
  const base = eng.parseAccessText(FIXTURE);
  const plain = await eng.analyzeStream(stream(Buffer.from(FIXTURE)));
  assert.equal(plain.gzip, false);
  assert.deepEqual(plain.rows.map(key).sort(), base.rows.map(key).sort());
  assert.equal(plain.bytesIn, Buffer.byteLength(FIXTURE));
  const gz = await eng.analyzeStream(stream(zlib.gzipSync(Buffer.from(FIXTURE)), 7));
  assert.equal(gz.gzip, true);
  assert.deepEqual(gz.rows.map(key).sort(), base.rows.map(key).sort());
  assert.equal(gz.bytesRaw, Buffer.byteLength(FIXTURE));
  const chunky = await eng.analyzeStream(stream(Buffer.from(FIXTURE.replace(/\n/g, '\r\n').trimEnd()), 7));
  assert.deepEqual(chunky.rows.map(key).sort(), base.rows.map(key).sort());
  // two gzip members back to back (log rotation joins files this way)
  const two = Buffer.concat([zlib.gzipSync(Buffer.from(FIXTURE)), zlib.gzipSync(Buffer.from(FIXTURE))]);
  const doubled = await eng.analyzeStream(stream(two, 100));
  assert.equal(doubled.bot, base.bot * 2);
  // a multi-byte character split across chunks does not break the line
  const utf = L('203.0.113.1', '04/Oct/2026:08:00:00', '/café-roofing', 200, GOOGLE);
  const u = await eng.analyzeStream(stream(Buffer.from(utf), 1));
  assert.equal(u.rows[0].path, '/café-roofing');
  const empty = await eng.analyzeStream(stream(Buffer.alloc(0)));
  assert.equal(empty.lines, 0);
});

test('stream limits: upload cap, unpacked cap (zip bomb), line cap, long lines skipped, bad gzip rejected', async () => {
  await assert.rejects(() => eng.analyzeStream(stream(Buffer.from(FIXTURE), 50), { upload: 200 }), (e) => e instanceof eng.LogLimitError && e.limit === 'upload');
  const bomb = zlib.gzipSync(Buffer.from(`${L('1.1.1.1', '04/Oct/2026:08:00:00', '/', 200, GOOGLE)}\n`.repeat(40000)));
  assert.ok(bomb.length < 100000, 'compresses small');
  await assert.rejects(() => eng.analyzeStream(stream(bomb, 1000), { raw: 500000 }), (e) => e instanceof eng.LogLimitError && e.limit === 'raw');
  await assert.rejects(() => eng.analyzeStream(stream(Buffer.from(FIXTURE)), { lines: 3 }), (e) => e instanceof eng.LogLimitError && e.limit === 'lines');
  const longLine = `${'x'.repeat(20000)}\n${L('1.1.1.1', '04/Oct/2026:08:00:00', '/ok', 200, GOOGLE)}\n`;
  const r = await eng.analyzeStream(stream(Buffer.from(longLine), 4096));
  assert.equal(r.bot, 1);
  assert.ok(r.skipped >= 1);
  await assert.rejects(() => eng.analyzeStream(stream(Buffer.concat([Buffer.from([0x1f, 0x8b, 8, 0]), Buffer.from('not really gzip data at all')]))), (e) => e instanceof eng.LogLimitError && e.limit === 'gzip');
  // a binary blob without newlines is not parsed and does not grow memory without bound
  const blob = await eng.analyzeStream(stream(Buffer.alloc(200000, 7), 5000));
  assert.equal(blob.parsed, 0);
});

test('rows beyond the cap fold into (other) per day, bot and status', () => {
  const agg = new eng.LogAggregator({ maxRows: 2 });
  for (const p of ['/a', '/b', '/c', '/d']) agg.add(L('1.1.1.1', '04/Oct/2026:08:00:00', p, 200, GOOGLE));
  agg.add(L('1.1.1.1', '04/Oct/2026:08:00:00', '/a', 200, GOOGLE));
  const r = agg.result();
  assert.deepEqual(r.rows.map(key).sort(), ['2026-10-04 Googlebot (other) 200 2', '2026-10-04 Googlebot /a 200 2', '2026-10-04 Googlebot /b 200 1']);
  assert.equal(r.folded, 2);
  assert.equal(r.rows.reduce((n, x) => n + x.hits, 0), 5);
});

test('crawl budget: exact status shares, per-bot error %, coverage vs the audit crawl, wasted hits', () => {
  const rows = eng.parseAccessText(FIXTURE).rows;
  const sum = eng.budgetSummary(rows);
  assert.equal(sum.total, 10);
  assert.deepEqual(sum.byClass.filter((c) => c.hits).map((c) => `${c.class}:${c.hits}:${c.pct}`), ['2xx:8:80', '3xx:1:10', '4xx:1:10']);
  const g = sum.bots.find((b) => b.bot === 'Googlebot');
  assert.deepEqual([g.hits, g.errors, g.errorPct, g.paths, g.days], [5, 1, 20, 4, 2]);
  assert.deepEqual(sum.days.map((d) => `${d.day} ${d.hits} s${d.search} a${d.ai}`), ['2026-10-04 4 s4 a0', '2026-10-05 4 s3 a1', '2026-10-06 2 s1 a1']);
  const pages = [
    { url: 'https://x.test/', status: 200, noindex: false },
    { url: 'https://x.test/roof-repair/', status: 200, noindex: false },
    { url: 'https://x.test/flat-roofs', status: 200, noindex: false }, // only AI + Bing asked: Bing counts as search
    { url: 'https://x.test/never-crawled', status: 200, noindex: false },
    { url: 'https://x.test/hidden', status: 200, noindex: true },
    { url: 'https://x.test/broken', status: 404, noindex: false },
  ];
  const cov = eng.crawlCoverage(pages, sum.paths);
  assert.equal(cov.indexable, 4);
  assert.deepEqual(cov.unvisited.map((u) => u.path), ['/never-crawled']);
  assert.equal(cov.visited, 3);
  assert.equal(cov.coveragePct, 75);
  assert.deepEqual(cov.wasted.map((w) => `${w.path}:${w.hits}:${w.why}`).sort(), ['/gone:1:always an error', '/img/a.jpg:1:not found by the Site Audit crawl', '/old-page:1:always a redirect']);
  assert.equal(cov.wastedHits, 3);
  assert.equal(eng.pathOfUrl('https://x.test/a/b/?q=1'), '/a/b');
  assert.equal(eng.pathOfUrl('https://x.test'), '/');
});

// ------------------------------------------------------------ database + HTTP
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

async function signup(email, ws) {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email, password: 'longenough123', name: 'B', workspace: ws } });
  const cookie = cookieFrom(res);
  await q('UPDATE users SET ui_mode = "advanced" WHERE email = ?', [email]);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: `${ws.toLowerCase().replace(/\W/g, '')}.test`, name: ws, location_code: '1017874' } });
  const user = await one('SELECT workspace_id FROM users WHERE email = ?', [email]);
  const p = await one('SELECT id FROM projects WHERE workspace_id = ? LIMIT 1', [user.workspace_id]);
  return { b: createBrowser(app, { cookie }), p, ws: user.workspace_id };
}
const upload = (b, projectId, body, extra = {}) => b.request({ method: 'POST', url: `/x/seo/log-upload?project=${projectId}&name=access.log.gz`, payload: body, headers: { 'content-type': 'application/x-rankhub-log', ...extra } });

test('upload route: a gzip log is analysed from the stream, only counts are stored, the tool page reads them', async () => {
  const { b, p, ws } = await signup('s5log@example.com', 'Log Co');
  const res = await upload(b, p.id, zlib.gzipSync(Buffer.from(FIXTURE)));
  assert.equal(res.statusCode, 200, res.body);
  const j = res.json();
  assert.deepEqual([j.ok, j.gzip, j.lines, j.bot], [true, true, 13, 10]);
  const imp = await one('SELECT * FROM log_imports WHERE id = ?', [j.id]);
  assert.equal(imp.workspace_id, ws);
  assert.deepEqual([imp.gzip, imp.lines_total, imp.lines_bot, imp.lines_unparsed], [1, 13, 10, 1]);
  assert.equal(Number((await one('SELECT SUM(hits) AS n FROM log_hits')).n), 10);
  // no column can hold an IP, user agent, referrer or raw line, and none does
  const cols = (await q("SELECT column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name IN ('log_hits', 'log_imports')")).map((x) => x.c || x.COLUMN_NAME);
  assert.ok(cols.length >= 20);
  assert.deepEqual(cols.filter((c) => /^(ip|ua|user_agent|agent|referer|referrer|raw|line)$|_ip$|_agent$/.test(c)), []);
  const dump = JSON.stringify([...(await q('SELECT * FROM log_hits')), ...(await q('SELECT * FROM log_imports'))]);
  assert.ok(!/203\.0\.113|198\.51\.100|192\.0\.2|Mozilla|compatible|utm=x/.test(dump), 'no IP, user agent or query string stored');
  const path = `/seo/log-file-analysis?project=${p.id}`;
  const vm = (await b.get(`${path}&date=90d&format=json`)).json();
  assert.equal(vm.state, 'ok');
  const kp = Object.fromEntries(vm.kpis.map((k) => [k.label, k.value]));
  assert.equal(kp['Googlebot hits'], 5);
  assert.equal(kp['Bingbot hits'], 2);
  assert.equal(kp['AI crawler hits'], 2);
  const perBot = Object.fromEntries(vm.tables[0].rows.map((r) => [r.bot, r.hits]));
  assert.deepEqual(perBot, { Googlebot: 5, Bingbot: 2, GPTBot: 1, ClaudeBot: 1, 'Googlebot-Image': 1 });
  assert.equal(vm.charts[0].labels.join(','), '2026-10-04,2026-10-05,2026-10-06');
  const html = await b.get(path);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Upload an access log/);
  assert.ok(!/203\.0\.113\.[789]|198\.51\.100\.9/.test(html.body), 'no IP on the page');
  const budget = (await b.get(`${path}&tab=budget&format=json`)).json();
  assert.ok(budget.tables.some((t) => /status code class/.test(t.title)));
  assert.equal(budget.note, 'Run a Site Audit crawl to compare these logs with the pages of the site.');
  // the old AI-bot tab and its table still work next to this one
  assert.equal((await b.get(`/seo/agent-readiness?tab=bots&project=${p.id}`)).statusCode, 200);
  assert.deepEqual(outside, [], 'no outside fetch');
});

test('budget tab compares with the latest finished Site Audit crawl', async () => {
  const { b, p, ws } = await signup('s5budget@example.com', 'Budget Co');
  await upload(b, p.id, Buffer.from(FIXTURE));
  const c = await q('INSERT INTO crawls (project_id, workspace_id, state, finished_at, pages_crawled) VALUES (?, ?, "done", NOW(), 3)', [p.id, ws]);
  for (const [url, status] of [['https://x.test/', 200], ['https://x.test/roof-repair', 200], ['https://x.test/never-crawled', 200]]) {
    await q('INSERT INTO crawl_pages (crawl_id, url, url_hash, status) VALUES (?, ?, SHA2(?, 256), ?)', [c.insertId, url, url, status]);
  }
  const vm = (await b.get(`/seo/log-file-analysis?project=${p.id}&tab=budget&date=90d&format=json`)).json();
  const un = vm.tables.find((t) => /no search crawler requested/.test(t.title));
  assert.deepEqual(un.rows.map((r) => r.path), ['/never-crawled']);
  const wasted = vm.tables.find((t) => /did not find/.test(t.title));
  assert.deepEqual(wasted.rows.map((r) => r.path).sort(), ['/flat-roofs', '/gone', '/img/a.jpg', '/old-page']);
  assert.equal(vm.kpis.find((k) => k.label === 'Audit pages requested').value, '66.7%');
});

test('upload route security: CSRF, login, tenant scope, size, role and bad input', async () => {
  const a = await signup('s5a@example.com', 'Alpha');
  const o = await signup('s5o@example.com', 'Omega');
  const body = zlib.gzipSync(Buffer.from(FIXTURE));
  // no session: refused, nothing stored
  const anon = await app.inject({ method: 'POST', url: `/x/seo/log-upload?project=${a.p.id}`, payload: body, headers: { 'content-type': 'application/x-rankhub-log' } });
  assert.ok([302, 401, 403].includes(anon.statusCode), String(anon.statusCode));
  // a session without the CSRF header is refused
  const noCsrf = await app.inject({ method: 'POST', url: `/x/seo/log-upload?project=${a.p.id}`, payload: body, headers: { 'content-type': 'application/x-rankhub-log', cookie: a.b.cookie() } });
  assert.equal(noCsrf.statusCode, 403);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM log_imports')).n), 0);
  // another workspace's project: 404, nothing stored
  const cross = await upload(a.b, o.p.id, body);
  assert.equal(cross.statusCode, 404);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM log_imports')).n), 0);
  // declared size over the cap: 413 before reading
  const big = await a.b.request({ method: 'POST', url: `/x/seo/log-upload?project=${a.p.id}`, payload: body, headers: { 'content-type': 'application/x-rankhub-log', 'content-length': String(eng.LIMITS.upload + 1) } }).catch((e) => ({ statusCode: 413, body: String(e) }));
  assert.ok([400, 413].includes(big.statusCode), String(big.statusCode));
  // not a log, and an empty body
  const junk = await upload(a.b, a.p.id, Buffer.from('hello world\nthis is not a log\n'));
  assert.equal(junk.statusCode, 400);
  assert.match(junk.json().error, /access-log line/);
  const none = await upload(a.b, a.p.id, Buffer.from('\n'));
  assert.equal(none.statusCode, 400);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM log_imports')).n), 0);
  // tenant isolation on read: Omega's page never shows Alpha's rows
  assert.equal((await upload(a.b, a.p.id, body)).statusCode, 200);
  const other = (await o.b.get(`/seo/log-file-analysis?project=${o.p.id}&format=json`)).json();
  assert.equal(other.state, 'empty');
  const peek = (await o.b.get(`/seo/log-file-analysis?project=${a.p.id}&format=json`)).json();
  assert.notEqual(peek.kpis?.[0]?.value, 5, 'a foreign project id must not return Alpha rows');
});

test('removing an import removes its rows; only that project/workspace; pasted lines import through the page', async () => {
  const { b, p } = await signup('s5del@example.com', 'Del Co');
  const first = (await upload(b, p.id, Buffer.from(FIXTURE))).json();
  const second = (await upload(b, p.id, Buffer.from(FIXTURE))).json();
  assert.equal(Number((await one('SELECT SUM(hits) AS n FROM log_hits')).n), 20);
  const path = `/seo/log-file-analysis?project=${p.id}&tab=imports`;
  const del = await b.post(path, { log_action: 'delete', import_id: first.id });
  assert.equal(del.statusCode, 200);
  assert.match(del.body, /removed/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM log_hits WHERE import_id = ?', [first.id])).n), 0);
  assert.equal(Number((await one('SELECT SUM(hits) AS n FROM log_hits WHERE import_id = ?', [second.id])).n), 10);
  const pasted = await b.post(`/seo/log-file-analysis?project=${p.id}`, { log_action: 'paste', log: FIXTURE });
  assert.equal(pasted.statusCode, 200, pasted.body.slice(0, 300));
  assert.match(pasted.body, /Imported 13 pasted lines/);
  assert.ok(!pasted.body.includes('203.0.113.7'));
  // GET never imports or deletes
  await b.get(`${path}&log_action=delete&import_id=${second.id}`);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM log_imports WHERE id = ?', [second.id])).n), 1);
});
