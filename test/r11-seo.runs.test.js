// r11 Track E: BUG-061 (Position Tracking price before the check + recount after adds), BUG-062 (run actions are POST
// forms, never GET side effects), BUG-066 (typical-cost gate with a cap; link-farm hosts), BUG-067 (broken-links check
// is a resumable background job; portfolio CSV Actions are readable text).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.NODE_ENV = 'test';
process.env.RANKHUB_LINKCHECK_ALLOW_LOOPBACK = '1';
const { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { tick } = await import('../src/jobs.js');
const bl = await import('../src/engines/broken-links.js');
const { classify, classifyDomain } = await import('../src/backlinks/classify.js');
const { gatePrice, estimate } = await import('../src/backlinks/discover.js');
const { buildSummary } = await import('../src/engines/pt-summary.js');
const { checkRankingsAction } = await import('../src/tools/seo-engines.js');
const { flattenActionCell } = await import('../src/tools/reports.js');

let app; let site; let port;
const N = 23; // pages p0..p22, each links to the next two; p22 links to a missing page
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  site = http.createServer((req, res) => {
    const m = /^\/p(\d+)$/.exec(req.url) || (req.url === '/' ? [null, '0'] : null);
    if (!m) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('nope'); }
    const i = Number(m[1]);
    const links = [i + 1, i + 2].filter((j) => j < N).map((j) => `<a href="/p${j}">p${j}</a>`).join(' ');
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><html><body>${links}${i === N - 1 ? ' <a href="/missing-at-the-end">x</a>' : ''}</body></html>`);
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  port = site.address().port;
});
after(async () => { await app?.close(); const { closePool } = await import('../src/db.js'); await closePool(); await new Promise((r) => site.close(r)); });
beforeEach(resetTables);

async function owner() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'r11runs@example.com', password: 'longenough123', name: 'S', workspace: 'Runs Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "pro"');
  await q('UPDATE users SET ui_mode = "advanced"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  const project = await one('SELECT * FROM projects ORDER BY id DESC LIMIT 1');
  return { b: createBrowser(app, { cookie }), project };
}

test('BUG-061: the check button carries its price; the summary accounts for keywords added since the last run', () => {
  const a = checkRankingsAction('/seo/position-tracking?project=1&action=check&run=1', 12, { kind: 'session', user: { ui_mode: 'advanced', role: 'owner' } });
  assert.equal(a.method, 'post');
  // Lane S2: priced from the project's settings: 12 keywords x 3 SERP pages x $0.002 = $0.072, up to $0.096 with the AI Overview load.
  assert.equal(a.label, 'Check rankings now (about $0.072, up to $0.096 with the AI Overview load for 12 keywords not checked today)');
  const simple = checkRankingsAction('/x', 12, { kind: 'session', user: { ui_mode: 'simple', role: 'member' } });
  assert.doesNotMatch(simple.label, /\$/, 'no dollars for a Simple-mode member');
  const rows = Array.from({ length: 51 }, (_, i) => ({ keyword: `k${i}`, position: 5, prevPosition: 5, volume: 10 }));
  const s = buildSummary({ rows, vis: 10, prevVis: 10, prevDate: '2026-10-04', trackedTotal: 53 });
  assert.match(s.text, /51 did not move/);
  assert.match(s.text, /Of 53 tracked keywords: 51 compared with the previous run, 2 added since the last check/);
});

test('BUG-062 + BUG-061: Position Tracking, Site Audit and the dashboard render their runs as POST forms; GET never queues', async () => {
  const { b, project } = await owner();
  for (const k of ['roof repair richmond ky', 'roofer richmond ky']) await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, ?, 1017874, "desktop")', [project.id, k]);
  let res = await b.get(`/seo/position-tracking?project=${project.id}`);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, new RegExp(`<form method="post" action="/seo/position-tracking\\?project=${project.id}&amp;action=check&amp;run=1">[\\s\\S]{0,200}<button class="btn" type="submit">Check rankings now \\(about \\$[0-9.]+, up to \\$[0-9.]+ with the AI Overview load for 2 keywords not checked today\\)</button>`));
  res = await b.get(`/seo/position-tracking?project=${project.id}&action=check&run=1`);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM jobs WHERE type = "rank_check"')).n), 0, 'a GET never queues');
  res = await b.post(`/seo/position-tracking?project=${project.id}&action=check&run=1`, {});
  assert.equal(res.statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM jobs WHERE type = "rank_check"')).n), 1, 'the POST form queues');

  res = await b.get(`/seo/site-audit?project=${project.id}`);
  assert.match(res.body, new RegExp(`<form method="post" action="/seo/site-audit\\?project=${project.id}&amp;action=start&amp;run=1">`), 'Start crawl is a form');
  assert.match(res.body, /<form method="post" action="\/seo\/site-audit\?project=\d+&amp;action=tick&amp;run=1">[\s\S]{0,200}Crawl now/, 'Crawl now is a form');

  res = await b.get(`/seo/dashboard?project=${project.id}`);
  assert.match(res.body, /<form method="post" action="\/seo\/dashboard\?project=\d+&amp;action=setup&amp;run=1">[\s\S]{0,200}Set up/, 'Set up is a form');
  assert.doesNotMatch(res.body, /<a class="btn-ghost" href="\/seo\/dashboard\?project=\d+&amp;action=setup/);
});

test('BUG-066: the gate quotes the typical cost with the worst case as a cap; link farms are spam', () => {
  const p = gatePrice({ queries: 22, engines: 2, depth: 50, budget: 3 });
  assert.equal(p.worst, estimate({ queries: 22, engines: 2, depth: 50 }));
  assert.equal(p.worst, 0.44);
  assert.ok(p.typical < p.worst / 3, `typical ${p.typical} vs worst ${p.worst}`);
  assert.equal(p.typical, 0.132);
  assert.equal(gatePrice({ queries: 22, budget: 0.1 }).cap, 0.1, 'the budget caps it');
  for (const h of ['backlinkmaker.link', 'trafficforseo.link', 'advanced-seo.link', 'imperiousseo.link', 'my-backlinks-hub.xyz']) assert.equal(classifyDomain(h).class, 'spam', h);
  assert.equal(classifyDomain('backlinkmaker.link').rule, 'link-farm');
  assert.equal(classifyDomain('richmondregister.com').class, 'ok');
  assert.equal(classify({ sourceUrl: 'https://kentuckyseoclub.com/members' }).class, 'ok', '.com SEO blog is not a farm by name');
});

test('BUG-067: a large site is checked in full across several background runs, with progress shown in between', async () => {
  const { b, project } = await owner();
  const savedChunk = { ...bl.CHUNK }; const savedBudget = bl.LIMITS.budgetMs;
  bl.CHUNK.pagesPerPass = 5; bl.LIMITS.budgetMs = 1; // one batch per run, so the job has to continue
  try {
    const res = await b.post(`/seo/broken-links?project=${project.id}&action=run&run=1`, { format: 'json' });
    assert.equal(res.json().state, 'collecting');
    const job = await one("SELECT id FROM jobs WHERE type='seo_broken_links'");
    await q('UPDATE jobs SET payload=JSON_SET(payload, "$.url", ?) WHERE id=?', [`http://127.0.0.1:${port}/`, job.id]);
    await tick({ budgetMs: 60000, limit: 1, leaseSeconds: 60 });
    let row = await one('SELECT state FROM jobs WHERE id = ?', [job.id]);
    assert.equal(row.state, 'queued', 'requeued after one batch instead of stopping');
    let vm = (await b.get(`/seo/broken-links?format=json&project=${project.id}`)).json();
    assert.equal(vm.state, 'collecting');
    assert.match(vm.message, /\d+ of \d+ pages checked so far/);
    for (let i = 0; i < 20; i++) {
      await q('UPDATE jobs SET run_after = NOW() WHERE id = ?', [job.id]);
      await tick({ budgetMs: 60000, limit: 1, leaseSeconds: 60 });
      row = await one('SELECT state FROM jobs WHERE id = ?', [job.id]);
      if (row.state !== 'queued') break;
    }
    assert.equal(row.state, 'done');
    vm = (await b.get(`/seo/broken-links?format=json&project=${project.id}`)).json();
    assert.equal(vm.state, 'ok', JSON.stringify(vm).slice(0, 300));
    assert.equal(vm.kpis.find((k) => k.label === 'Pages crawled').value, N, 'every page reached');
    assert.ok(vm.tables[0].rows.some((r) => /missing-at-the-end/.test(r.url)), 'the broken link on the last page was found');
    assert.match(vm.tables[0].note, /^Complete: 23 pages checked in \d+ batches/);
  } finally { Object.assign(bl.CHUNK, savedChunk); bl.LIMITS.budgetMs = savedBudget; }
});

test('BUG-067: portfolio audit CSV writes Actions as text, not JSON', async () => {
  assert.equal(flattenActionCell([{ label: 'Site audit', href: '/seo/site-audit?d=x' }, { label: 'Re-run', href: '/reports/portfolio-audit', method: 'post' }]), 'Site audit (/seo/site-audit?d=x); Re-run (POST /reports/portfolio-audit)');
  assert.equal(flattenActionCell('plain'), 'plain');
  const { b } = await owner();
  await q('UPDATE workspaces SET plan = "internal"'); // the portfolio lists the internal workspace's own sites
  (await import('../src/harvest/assets.js')).resetSeededFlag();
  const res = await b.get('/reports/portfolio-audit?format=csv');
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  assert.doesNotMatch(res.body, /\[\{|"label"/, 'no raw JSON in the CSV');
  assert.match(res.body, /Site audit \(\/seo\/site-audit\?d=/);
});
