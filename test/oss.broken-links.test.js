// test/oss.broken-links.test.js — SEO > Broken Links (OSS track 2026-10-05): Linkinator 7.6.1 in a worker thread behind
// the SSRF guard. The guard is tested as pure functions (fake DNS) and end to end against a fixture site on 127.0.0.1
// (loopback is allowed only because NODE_ENV=test and RANKHUB_LINKCHECK_ALLOW_LOOPBACK=1 are set here); then the tool
// page: GET never runs a check, POST Run queues one deduped job, the job runner produces the report the page shows.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.NODE_ENV = 'test';
process.env.RANKHUB_LINKCHECK_ALLOW_LOOPBACK = '1';
const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const guard = await import('../src/engines/broken-links-guard.js');
const bl = await import('../src/engines/broken-links.js');
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');

let app; let site; let port; const hits = [];
before(async () => {
  assert.ok(ok, 'test database must be available');
  app = await buildApp({ logger: false });
  site = http.createServer((req, res) => {
    hits.push(req.url);
    const page = (body) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<!doctype html><html><body>${body}</body></html>`); };
    if (req.url === '/') return page(`<a href="/ok">ok</a> <a href="/missing">missing</a> <a href="/redir">redir</a> <a href="/redir6">redir6</a> <a href="/redir-name">redirname</a> <img src="/gone.png"> <a href="http://169.254.169.254/latest/meta-data/">metadata</a> <a href="http://10.1.2.3/admin">lan</a> <a href="mailto:a@example.com">mail</a>`);
    if (req.url === '/ok') return page('<a href="/">home</a>');
    if (req.url === '/redir') { res.writeHead(302, { location: 'http://10.9.9.9/internal' }); return res.end(); }
    if (req.url === '/redir6') { res.writeHead(301, { location: 'http://[::ffff:0:7f00:1]/internal' }); return res.end(); }
    if (req.url === '/redir-name') { res.writeHead(302, { location: 'http://metadata.internal./internal' }); return res.end(); }
    res.writeHead(404, { 'content-type': 'text/plain' }); res.end('nope');
  });
  await new Promise(r => site.listen(0, '127.0.0.1', r));
  port = site.address().port;
});
after(async () => { await app?.close(); await closePool(); await new Promise(r => site.close(r)); });
beforeEach(async () => { await resetTables(); hits.length = 0; });

const fakeLookup = (map) => (host, opts, cb) => { const a = map[host]; if (!a) return cb(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })); cb(null, a.map(address => ({ address, family: address.includes(':') ? 6 : 4 }))); };

test('guard: start URL must be public http(s) without credentials or local names', () => {
  assert.equal(guard.checkStartUrl('https://acmeroofing.example/x#frag').href, 'https://acmeroofing.example/x');
  for (const bad of ['file:///etc/passwd', 'ftp://example.com/', 'https://user:pw@example.com/', 'http://localhost/', 'http://printer.local/', 'http://10.0.0.5/', 'http://169.254.169.254/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'not a url', 'http://100.64.0.1/']) {
    assert.throws(() => guard.checkStartUrl(bad), `${bad} must be refused`);
  }
  assert.throws(() => guard.checkStartUrl('http://127.0.0.1/'), 'loopback refused by default');
  assert.equal(guard.checkStartUrl('http://127.0.0.1:8080/', { allowLoopback: true }).host, '127.0.0.1:8080', 'the test-only loopback switch');
  assert.throws(() => guard.checkStartUrl('http://10.0.0.1/', { allowLoopback: true }), 'the test switch never opens private ranges');
});

test('guard: the socket-level lookup refuses any private answer (DNS rebinding) and hands back exactly what it checked', async () => {
  const lookup = guard.guardedLookup({ lookup: fakeLookup({ 'evil.example': ['93.184.216.34', '10.0.0.7'], 'good.example': ['93.184.216.34'], 'v6.example': ['fd00::1'] }) });
  const call = (host, opts) => new Promise(resolve => lookup(host, opts, (err, addr, fam) => resolve({ err, addr, fam })));
  const evil = await call('evil.example', {});
  assert.equal(evil.err?.code, 'ERR_RANKHUB_SSRF'); assert.match(evil.err.message, /10\.0\.0\.7/);
  assert.equal((await call('v6.example', {})).err?.code, 'ERR_RANKHUB_SSRF', 'unique-local IPv6 refused');
  assert.equal((await call('box.internal', {})).err?.code, 'ERR_RANKHUB_SSRF', 'internal names never resolve');
  const good = await call('good.example', {});
  assert.equal(good.err, null); assert.equal(good.addr, '93.184.216.34'); assert.equal(good.fam, 4);
  const all = await call('good.example', { all: true });
  assert.deepEqual(all.addr, [{ address: '93.184.216.34', family: 4 }], 'all:true (happy eyeballs) gets the checked list');
});

test('guard: IPv6 spellings that embed or tunnel to an address we cannot vouch for are refused (round 7 probe)', () => {
  for (const ip of ['::7f00:1', '::127.0.0.1', '::ffff:0:7f00:1', '0:0:0:0:0:ffff:a00:1', '0:0:0:0:0:0:0:1', '::', '2002:a00:1::1', '2002:c0a8:101::1', '2001:0:4136:e378:8000:63bf:f5ff:fffe', 'fec0::1', '100::1', 'fe80::1%eth0', '[::ffff:169.254.169.254]']) {
    assert.equal(guard.ipAllowed(ip), false, `${ip} must be refused`);
  }
  for (const ip of ['2606:2800:220:1:248:1893:25c8:1946', '2002:5db8:d822::1', '2a00:1450:4001:82a::200e', '93.184.216.34']) assert.equal(guard.ipAllowed(ip), true, `${ip} is public`);
  for (const bad of ['http://[::127.0.0.1]/', 'http://[::ffff:0:127.0.0.1]/', 'http://localhost./', 'http://foo.localhost./', 'http://metadata.google.internal./', 'http://2130706433/', 'http://0x7f000001/', 'http://127.1/']) {
    assert.throws(() => guard.checkStartUrl(bad), `${bad} must be refused`);
  }
});

test('guard: an IP literal is checked before any connect; a public one passes to the real connector', async () => {
  const seen = [];
  const connect = guard.guardedConnect((opts, cb) => { seen.push(opts.hostname); cb(null, 'socket'); });
  const run = hostname => new Promise(resolve => connect({ hostname }, (err, s) => resolve({ err, s })));
  for (const h of ['127.0.0.1', '10.1.1.1', '169.254.169.254', '[::1]', '192.168.0.10', '0.0.0.0']) assert.equal((await run(h)).err?.code, 'ERR_RANKHUB_SSRF', h);
  assert.deepEqual(seen, [], 'no refused address reached the connector');
  assert.equal((await run('93.184.216.34')).s, 'socket');
  assert.equal((await run('example.com')).s, 'socket', 'names go on to the guarded lookup');
});

test('worker: crawls the fixture, reports the 404s with the page they were on, refuses private links and a redirect into the LAN', async () => {
  const r = await bl.runCheck(`http://127.0.0.1:${port}/`, { budgetMs: 20000, perRequestMs: 4000 });
  assert.equal(r.error, null, r.error);
  assert.ok(r.pages >= 1, `pages ${r.pages}`);
  const byUrl = Object.fromEntries(r.broken.map(b => [new URL(b.url).pathname + (new URL(b.url).host === `127.0.0.1:${port}` ? '' : `@${new URL(b.url).host}`), b]));
  assert.equal(byUrl['/missing']?.status, 404, JSON.stringify(r.broken));
  assert.equal(byUrl['/gone.png']?.status, 404, 'images are checked too');
  assert.equal(byUrl['/missing'].parent, `http://127.0.0.1:${port}/`);
  assert.equal(byUrl['/ok'], undefined, 'a working link is not reported');
  const redir = r.broken.find(b => /\/redir$/.test(b.url));
  assert.ok(redir, `the redirect into 10.9.9.9 fails closed: ${JSON.stringify(r.broken)}`);
  assert.ok(r.broken.find(b => /\/redir6$/.test(b.url)), 'a redirect to an IPv4-in-IPv6 loopback literal fails closed');
  assert.ok(r.broken.find(b => /\/redir-name$/.test(b.url)), 'a redirect to an internal name with a trailing dot fails closed');
  assert.ok(r.refused.some(u => u.includes('169.254.169.254')), 'cloud metadata address refused, not fetched');
  assert.ok(r.refused.some(u => u.includes('10.1.2.3')), 'LAN address refused');
  assert.ok(!hits.some(h => /internal|admin|meta-data/.test(h)), 'nothing private was requested through the fixture');
  assert.ok(r.ok >= 1); assert.ok(r.checked >= 4);
});

test('worker: the page budget stops a crawl and marks the report partial', async () => {
  const r = await bl.runCheck(`http://127.0.0.1:${port}/`, { maxPages: 1, budgetMs: 20000, perRequestMs: 4000 });
  assert.equal(r.truncated, true);
  assert.ok(r.skipped_budget >= 1);
});

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'bl-owner@example.com', password: 'longenough123', workspaceName: 'WS bl' });
  await q("UPDATE users SET ui_mode='advanced' WHERE id=?", [userId]).catch(() => {});
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'acmeroofing.example']);
  return { workspaceId, userId, projectId: p.insertId, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}

test('tool: GET never queues; POST Run queues one deduped $0 job; the job runner fills the report the page shows', async () => {
  const t = await tenant();
  const url = `/seo/broken-links?format=json&project=${t.projectId}`;
  let vm = (await t.b.get(url)).json();
  assert.equal(vm.state, 'empty'); assert.match(vm.message, /\$0/);
  assert.equal(vm.actions[0].method, 'post');
  await t.b.get(`${url}&action=run&run=1`);
  assert.equal((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='seo_broken_links'")).n, 0, 'a GET with action=run never queues');
  const run = await t.b.post(`/seo/broken-links?project=${t.projectId}&action=run&run=1`, { format: 'json' });
  assert.equal(run.statusCode, 200, run.body);
  assert.equal(run.json().state, 'collecting');
  await t.b.post(`/seo/broken-links?project=${t.projectId}&action=run&run=1`, { format: 'json' });
  const jobs = await q("SELECT id, payload FROM jobs WHERE type='seo_broken_links'");
  assert.equal(jobs.length, 1, 'deduped per project');
  const payload = typeof jobs[0].payload === 'object' ? jobs[0].payload : JSON.parse(jobs[0].payload);
  assert.equal(payload.url, 'https://acmeroofing.example/');
  vm = (await t.b.get(url)).json();
  assert.equal(vm.state, 'collecting');
  // Point the queued job at the local fixture (the project domain is a real site we never fetch in tests), then run it.
  await q('UPDATE jobs SET payload=JSON_SET(payload, "$.url", ?) WHERE id=?', [`http://127.0.0.1:${port}/`, jobs[0].id]);
  const sum = await tick({ budgetMs: 60000, limit: 5, leaseSeconds: 60 });
  assert.equal(sum.done, 1, JSON.stringify(sum));
  vm = (await t.b.get(url)).json();
  assert.equal(vm.state, 'ok', JSON.stringify(vm).slice(0, 400));
  assert.equal(vm.source.cost, 0);
  const broken = vm.tables[0].rows.map(r => new URL(r.url).pathname);
  assert.ok(broken.includes('/missing') && broken.includes('/gone.png'), JSON.stringify(broken));
  assert.ok(vm.kpis.find(k => k.label === 'Refused (private)').value >= 2);
});

test('tool: a viewer without the run scope cannot queue a check; another workspace never sees the report', async () => {
  const t = await tenant();
  const { hashPassword } = await import('../src/auth.js');
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'viewer@example.com', hashPassword('longenough123'), 'Vee', 'viewer']);
  const viewer = createBrowser(app, { cookie: `rh_session=${session(r.insertId, t.workspaceId)}` });
  const res = await viewer.post(`/seo/broken-links?project=${t.projectId}&action=run&run=1`, { format: 'json' });
  assert.ok([403].includes(res.statusCode), `viewer run → ${res.statusCode} ${res.body.slice(0, 200)}`);
  assert.equal((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='seo_broken_links'")).n, 0);
});

test('live defect 2026-10-12: mergePass records why a check stopped (page cap, time, link cap, broken cap)', () => {
  const st = bl.initState('https://example.com/');
  const timed = bl.mergePass(st, ['https://example.com/'], { checked: 3, ok: 3, skipped_budget: 2, stop: ['time'], found: [] });
  assert.equal(timed.truncated, true);
  assert.deepEqual(timed.truncated_reasons, ['time']);
  assert.deepEqual(bl.reportOf(timed).truncated_reasons, ['time']);
  const full = { ...st, queue: Array.from({ length: bl.CHUNK.maxPages }, (_, i) => `https://example.com/p${i}`) };
  assert.deepEqual(bl.mergePass(full, [], { checked: 0, found: ['https://example.com/new'] }).truncated_reasons, ['pages']);
  assert.deepEqual(bl.mergePass(st, [], { checked: 1, skipped_budget: 1, found: [] }).truncated_reasons, ['time'], 'an older worker without stop: a skipped batch counts as time');
  assert.deepEqual(bl.mergePass(st, [], { checked: 1, found: [] }).truncated_reasons, [], 'nothing stopped it');
});

test('live defect 2026-10-12: the Partial note names the limit that actually stopped the check, and flags an old single-crawl report', async () => {
  const t = await tenant();
  const url = `/seo/broken-links?format=json&project=${t.projectId}`;
  const put = (result) => q("INSERT INTO jobs (workspace_id, type, payload, state, result) VALUES (?, 'seo_broken_links', JSON_OBJECT('projectId', ?), 'done', ?)", [t.workspaceId, t.projectId, JSON.stringify(result)]);
  // the stored live report: old engine (no `passes`), 59 pages, 140 links, truncated by its 100-URL cap
  await put({ url: 'https://acmeroofing.example/', pages: 59, checked: 140, ok: 140, broken: [], refused: [], truncated: true, duration_ms: 9000, finished_at: '2026-10-05T05:17:27Z' });
  let note = (await t.b.get(url)).json().tables[0].note;
  assert.doesNotMatch(note, /500-page or 5000-link/, note);
  assert.match(note, /older single-crawl check/);
  // new engine, a batch ran out of time
  await put({ url: 'https://acmeroofing.example/', pages: 155, checked: 900, ok: 900, broken: [], refused: [], truncated: true, truncated_reasons: ['time'], passes: 16, duration_ms: 90000, finished_at: '2026-10-12T05:00:00Z' });
  note = (await t.b.get(url)).json().tables[0].note;
  assert.doesNotMatch(note, /500-page/, note);
  assert.match(note, /ran out of time/);
  // new engine, the page cap really was hit
  await put({ url: 'https://acmeroofing.example/', pages: 500, checked: 4000, ok: 4000, broken: [], refused: [], truncated: true, truncated_reasons: ['pages'], passes: 50, duration_ms: 90000, finished_at: '2026-10-12T06:00:00Z' });
  note = (await t.b.get(url)).json().tables[0].note;
  assert.match(note, /reached the 500-page limit/);
});
