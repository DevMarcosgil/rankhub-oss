import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom, browserRequest } from './helpers.js';
import { hashToken } from '../src/util/token-hash.js';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q } = await import('../src/db.js');
const { priceHint, showPrices, stripPriceText, scrubPrices } = await import('../src/simple/prices.js');
const { config } = await import('../src/config.js');
const { createKey } = await import('../src/api/keys.js');
// A stub DataForSEO key makes the priced "Press Run (about $x)" states render. Page GETs read the cache only,
// so no vendor call is made; the topic search POST only queues a job (nothing runs in the test).
const realDfs = { ...config.dataforseo };
const dfsOn = () => { config.dataforseo.login = 'test'; config.dataforseo.password = 'test'; };
const dfsOff = () => { config.dataforseo.login = realDfs.login; config.dataforseo.password = realDfs.password; };
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { dfsOff(); await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });

// The test DB is shared with other sessions; if a table reset logs us out mid-run, sign up again and retry.
let cookie = '';
let email = '';
async function signup(role, mode) {
  email = `p${Date.now()}${Math.floor(Math.random() * 1e6)}@example.com`;
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email, password: 'longenough123', name: 'P', workspace: 'Price Co' } });
  cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'example.com', name: '', location_code: '1017874' } });
  await q('UPDATE users SET role = ?, ui_mode = ? WHERE email = ?', [role, mode, email]);
}
async function get(url, role, mode) {
  for (let i = 0; i < 4; i++) {
    if (cookie) {
      // Another session may have reset the shared tables under us: the user and project must still exist.
      const rows = await q('SELECT u.id FROM users u JOIN projects p ON p.workspace_id = u.workspace_id WHERE u.email = ? AND u.role = ? AND u.ui_mode = ? LIMIT 1', [email, role, mode]);
      if (!rows.length) cookie = '';
    }
    if (!cookie) await signup(role, mode);
    const res = await app.inject({ method: 'GET', url, headers: { cookie } });
    if (res.statusCode !== 302) return res;
    cookie = '';
  }
  throw new Error(`still redirected: ${url}`);
}
// Visible text only: scripts are not read by the user.
// A CPC column or sub-line is market data, not our per-click price, so it is not a leak.
const text = (res) => res.body.replace(/<script[\s\S]*?<\/script>/g, '').replace(/CPC \$[\d.,]+/g, 'CPC');
const RUN = /<button[^>]*type="submit"[^>]*>\s*Run/;

// url, run: the page carries a Run button, adv: Advanced mode shows a price on it.
// /ai/visibility: the test DB has no DataForSEO key, so the price card is replaced by "Needs a key" (no price to show).
// /seo/compare-domains and /seo/keyword-gap need competitors, /traffic/market-overview a watch list, and the Money tab a keyword list, before they quote a price.
// /seo/local-volume (no keywords) and /local/review-link have no priced control until a keyword or place is entered.
const PAGES = [
  { url: '/ai/prompt-tracking', run: true, adv: true },
  { url: '/ai/visibility', run: true, adv: false },
  { url: '/content/topic-finder?keyword=roof', run: true, adv: true },
  { url: '/local/gbp-audit', run: true, adv: true },
  { url: '/local/gbp-optimization', run: false, adv: true },
  { url: '/local/gbp-optimization?tab=edit-monitor', run: false, adv: true },
  { url: '/local/map-rank', run: true, adv: true },
  { url: '/local/map-rank?tab=grids', run: true, adv: true },
  { url: '/local/map-rank?tab=schedule-share', run: true, adv: true },
  { url: '/seo/keyword-magic-tool', run: true, adv: true },
  { url: '/seo/keyword-magic-tool?keyword=roof+repair', run: true, adv: true },
  { url: '/seo/keyword-overview', run: true, adv: true },
  { url: '/seo/keyword-overview?keyword=roof+repair', run: true, adv: true },
  { url: '/seo/keyword-overview?tab=bulk', run: true, adv: true },
  { url: '/seo/local-volume', run: false, adv: false },
  { url: '/seo/local-volume?keywords=roof+repair&vol=national', run: true, adv: true },
  { url: '/seo/serp-checker', run: true, adv: true },
  { url: '/seo/rank-checker', run: true, adv: true },
  { url: '/local/review-link', run: false, adv: false },
  { url: '/seo/domain-overview', run: true, adv: true },
  { url: '/seo/organic-rankings', run: true, adv: true },
  { url: '/seo/top-pages', run: true, adv: true },
  { url: '/seo/compare-domains', run: true, adv: false },
  { url: '/seo/keyword-gap', run: true, adv: false },
  { url: '/traffic/market-overview', run: true, adv: false },
  { url: '/ads/advertising-research', run: true, adv: true },
  { url: '/ads/advertising-research?tab=money', run: true, adv: false },
];

// Deterministic non-empty states that quote a price without any vendor call. Each one seeds a little
// state first, so they run after PAGES (the seeded keyword and grid would change the empty states above).
async function ids() {
  return (await q('SELECT p.id AS pid, p.workspace_id AS wid FROM users u JOIN projects p ON p.workspace_id = u.workspace_id WHERE u.email = ? ORDER BY p.id LIMIT 1', [email]))[0];
}
async function seedGrid() {
  const { pid, wid } = await ids();
  const has = await q('SELECT id FROM map_rank_grids WHERE project_id = ?', [pid]);
  if (!has.length) await q('INSERT INTO map_rank_grids (workspace_id, project_id, label, city, lat, lon, grid_n, radius_km, keyword) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [wid, pid, 'Richmond 3x3', 'Richmond', 37.7479, -84.2947, 3, 2, 'roof repair']);
}
async function seedKeyword() {
  const { pid } = await ids();
  const has = await q('SELECT id FROM keywords WHERE project_id = ?', [pid]);
  // No CPC on purpose: a CPC cell is market data, and the Money tab then quotes only its own run price.
  if (!has.length) await q('INSERT INTO keywords (project_id, keyword, location_code) VALUES (?, ?, ?)', [pid, 'roof repair', 1017874]);
}
const STATEFUL = [
  { url: '/content/topic-finder', run: true, adv: true },
  { url: '/local/gbp-audit?cid=1234567890123456789', run: true, adv: true },
  { url: '/local/map-rank?tab=grids', run: true, adv: true, prep: seedGrid },
  { url: '/seo/keyword-overview?keyword=roof+repair&vol=1017874', run: true, adv: true },
  { url: '/ads/advertising-research?tab=money', run: true, adv: true, prep: seedKeyword },
];
async function getStateful(p, role, mode) {
  let res = await get(p.url, role, mode); // signs up when needed
  if (p.prep) { await p.prep(); res = await get(p.url, role, mode); }
  return res;
}

test('the price helper decides in one place', () => {
  const adv = { kind: 'session', user: { ui_mode: 'advanced', role: 'member' } };
  const own = { kind: 'session', user: { ui_mode: 'simple', role: 'owner' } };
  const mem = { kind: 'session', user: { ui_mode: 'simple', role: 'member' } };
  const api = { kind: 'api', user: { ui_mode: 'simple', role: 'member' } };
  assert.equal(showPrices(adv), true);
  assert.equal(showPrices(own), true);
  assert.equal(showPrices(mem), false);
  assert.equal(showPrices(null), false);
  assert.equal(priceHint(0.06, mem), '');
  assert.equal(priceHint(null, adv), '');
  assert.equal(priceHint(0.06, adv), ' (about $0.06)');
  assert.equal(priceHint(0.06, adv, { perMonth: 0.24 }), ' (about $0.06 per run, about $0.24 a month)');
  assert.equal(priceHint(0.003, adv), ' (about $0.003)');
  assert.equal(priceHint(1, adv), ' (about $1.00)');
  assert.equal(priceHint(0.02, adv, { prefix: '+' }), ' (+ about $0.02)');
  assert.equal(priceHint(0.006, adv, { bare: true, sep: ' costs' }), ' costs about $0.006');
  assert.equal(priceHint(0.006, adv, { bare: true, sep: ', ' }), ', about $0.006');
  assert.equal(priceHint(0.006, mem, { bare: true, sep: ' at' }), '');
});

test('Simple mode, non-owner: no dollar figure on any priced page, Run button still there', async () => {
  await resetTables();
  cookie = '';
  for (const p of PAGES) {
    const res = await get(p.url, 'member', 'simple');
    assert.equal(res.statusCode, 200, p.url);
    const body = text(res);
    assert.doesNotMatch(body, /\$\d/, `${p.url} leaks a price`);
    if (p.run) assert.match(body, RUN, `${p.url} lost its Run button`);
  }
  for (const p of STATEFUL) {
    const res = await getStateful(p, 'member', 'simple');
    assert.equal(res.statusCode, 200, p.url);
    const body = text(res);
    assert.doesNotMatch(body, /Could not load/, `${p.url} renders an error`);
    assert.doesNotMatch(body, /\$\d/, `${p.url} leaks a price`);
    if (p.run) assert.match(body, RUN, `${p.url} lost its Run button`);
  }
  const res = await get('/seo/keyword-magic-tool', 'member', 'simple');
  assert.match(res.body, /class="source-info"/);
});

test('Advanced mode, same user: prices come back, the live total and monthly figure exist', async () => {
  await resetTables();
  cookie = '';
  for (const p of PAGES) {
    const res = await get(p.url, 'member', 'advanced');
    assert.equal(res.statusCode, 200, p.url);
    if (p.adv) assert.match(text(res), /\$\d/, `${p.url} shows no price in Advanced mode`);
    assert.doesNotMatch(res.body, /class="source-info"/, p.url);
  }
  for (const p of STATEFUL) {
    const res = await getStateful(p, 'member', 'advanced');
    assert.equal(res.statusCode, 200, p.url);
    assert.doesNotMatch(text(res), /Could not load/, `${p.url} renders an error`);
    if (p.adv) assert.match(text(res), /\$\d/, `${p.url} shows no price in Advanced mode`);
  }
  const mag = await get('/seo/keyword-magic-tool', 'member', 'advanced');
  assert.match(mag.body, /data-run-total/);
  const ov = await get('/seo/keyword-overview?keyword=roof+repair', 'member', 'advanced');
  assert.match(ov.body, /data-run-total/);
});

test('an owner in Simple mode still sees prices', async () => {
  await resetTables();
  cookie = '';
  const res = await get('/seo/keyword-magic-tool', 'owner', 'simple');
  assert.match(res.body, /about \$\d/);
  assert.match(res.body, /data-run-total/);
});

test('Simple mode keeps the page script alive without a live total', async () => {
  await resetTables();
  cookie = '';
  const res = await get('/seo/keyword-magic-tool', 'member', 'simple');
  assert.doesNotMatch(res.body, /data-run-total>/);
  assert.match(res.body, /if \(!total\) return;/);
});

test('Advanced mode, workspace owner: weekly-schedule monthly figures are shown', async () => {
  await resetTables();
  cookie = '';
  // The weekly schedule form is for the owner only, so the monthly figures live there.
  const opt = await get('/local/gbp-optimization?tab=edit-monitor', 'owner', 'advanced');
  assert.match(opt.body, /a month/);
  const mr = await get('/local/map-rank?tab=schedule-share', 'owner', 'advanced');
  assert.match(mr.body, /a month/);
});

test('a shared report page (no session) quotes no price and renders every widget', async () => {
  await resetTables();
  cookie = '';
  await get('/seo/keyword-magic-tool', 'member', 'simple'); // creates the workspace and project
  await seedGrid();
  await seedKeyword();
  const { pid, wid } = await ids();
  const token = `t${Date.now()}`.padEnd(48, '0').slice(0, 48);
  await q('INSERT INTO reports (workspace_id, project_id, name, widgets, share_token_hash, share_token_hint) VALUES (?, ?, ?, ?, ?, ?)', [wid, pid, 'Price check', JSON.stringify(['content/topic-finder', 'ads/advertising-research', 'local/map-rank', 'seo/keyword-overview']), hashToken(token), token.slice(-6)]);
  const res = await app.inject({ method: 'GET', url: `/reports/share/${token}` });
  assert.equal(res.statusCode, 200);
  const body = text(res);
  assert.doesNotMatch(body, /Could not load/);
  assert.doesNotMatch(body, /\$\d/, 'the shared report leaks a price');
});

// ---- Reviewer blockers (2026-10-04): the SEO home, the priced Run states of compare-domains, keyword-gap,
// market-overview and AI visibility, the PR topic search quote, and the price net behind every tool page.
const PRICED = [
  { url: '/seo/dashboard' },
  { url: '/seo/compare-domains?domain=example.com&competitors=rival-one.com' },
  { url: '/seo/keyword-gap?domain=example.com&competitors=rival-one.com' },
  { url: '/traffic/market-overview?domain=example.com' },
  { url: '/ai/visibility', prep: seedAiRun }, // needs one stored AI answer before the page renders its blocks
];
async function seedAiRun() {
  const { pid } = await ids();
  const has = await q('SELECT id FROM ai_runs WHERE project_id = ?', [pid]);
  if (!has.length) await q('INSERT INTO ai_runs (project_id, engine, prompt, mentions_brand, mentions_domain, cost) VALUES (?, ?, ?, 1, 0, 0.012)', [pid, 'chatgpt', 'best roofer near me']);
}
async function topicSearch(role, mode) {
  await get('/pr/ai-cited-media?tab=topic', role, mode); // signs up when needed
  const { pid } = await ids();
  const res = await browserRequest(app, { method: 'POST', url: '/x/gaps3/pr/topic-search', headers: { cookie }, payload: { project: String(pid), topic: 'roof repair', confirm: '1' } });
  assert.equal(res.statusCode, 302);
  return decodeURIComponent(String(res.headers.location || '')).replace(/\+/g, ' ');
}

test('priced states with a DataForSEO key: Simple non-owner sees no dollar figure, Advanced and the owner do', async () => {
  dfsOn();
  try {
    for (const [role, mode, priced] of [['member', 'simple', false], ['member', 'advanced', true], ['owner', 'simple', true]]) {
      await resetTables();
      cookie = '';
      for (const p of PRICED) {
        const res = await getStateful(p, role, mode);
        assert.equal(res.statusCode, 200, `${p.url} (${role}/${mode})`);
        const body = text(res);
        if (priced) assert.match(body, /\$\d/, `${p.url} shows no price for ${role}/${mode}`);
        else assert.doesNotMatch(body, /\$\d/, `${p.url} leaks a price for ${role}/${mode}`);
      }
      const dash = text(await get('/seo/dashboard', role, mode));
      if (priced) assert.match(dash, /Data spend \(month\)/);
      else { assert.doesNotMatch(dash, /Data spend \(month\)/); assert.match(dash, /Site audit is free/, 'the Set up note keeps its words'); }
      const msg = await topicSearch(role, mode);
      assert.match(msg, /Search #\d+ queued \(\d+ runs/, msg);
      if (priced) assert.match(msg, /quoted \$\d/, msg);
      else assert.doesNotMatch(msg, /\$\d/, `topic search flash leaks a price: ${msg}`);
    }
  } finally { dfsOff(); }
});

test('Plan & usage (admins only): no dollar figure for a Simple admin who is not the owner, prices in Advanced', async () => {
  await resetTables();
  cookie = '';
  let res = await get('/settings/plan', 'admin', 'simple');
  assert.equal(res.statusCode, 200);
  assert.match(text(res), /Usage ledger/);
  assert.doesNotMatch(text(res), /\$\d/);
  await resetTables();
  cookie = '';
  res = await get('/settings/plan', 'admin', 'advanced');
  assert.equal(res.statusCode, 200);
  assert.match(text(res), /\$\d/);
});

test('an API key (machine caller) still gets the data spend on the SEO home', async () => {
  await resetTables();
  cookie = '';
  await get('/seo/dashboard', 'member', 'simple');
  const u = (await q('SELECT id, workspace_id FROM users WHERE email = ?', [email]))[0];
  const { raw } = await createKey({ workspaceId: u.workspace_id, userId: u.id, scopes: ['read'] });
  const res = await app.inject({ method: 'GET', url: '/seo/dashboard?format=json', headers: { authorization: `Bearer ${raw}` } });
  assert.equal(res.statusCode, 200);
  const vm = JSON.parse(res.body);
  assert.ok(vm.kpis.some((k) => k.label === 'Data spend (month)' && /^\$\d/.test(String(k.value))), 'API keeps the spend KPI');
});

test('the price net strips spend KPIs, cost columns and price clauses for a viewer who may not see prices', () => {
  const mem = { kind: 'session', user: { ui_mode: 'simple', role: 'member' } };
  const adv = { kind: 'session', user: { ui_mode: 'advanced', role: 'member' } };
  const vm = () => ({
    message: 'Press Run to compare 3 domains (3 Labs calls + 2 Backlinks calls, about $0.10).',
    flash: 'Search #4 queued (6 runs, quoted $0.123). Answers arrive on the next job ticks.',
    kpis: [{ label: 'Data spend (month)', value: '$0.0200' }, { label: 'CPC', value: '$4.10' }, { label: 'Keywords', value: 3 }],
    tables: [{ title: 'Runs', note: 'Press Run (about $0.06).', columns: [{ key: 'kw', label: 'Keyword' }, { key: 'cpc', label: 'CPC', kind: 'usd' }, { key: 'cost', label: 'Cost', kind: 'usd' }], rows: [{ kw: 'roof', cpc: 4.1, cost: 0.02 }] }],
    actions: [{ label: 'Run discovery (about $0.05)', href: '?run=1' }],
    source: { name: 'x', cost: 0.02 },
  });
  const out = scrubPrices(vm(), mem);
  assert.equal(out.message, 'Press Run to compare 3 domains (3 Labs calls + 2 Backlinks calls).');
  assert.equal(out.flash, 'Search #4 queued (6 runs). Answers arrive on the next job ticks.');
  assert.deepEqual(out.kpis.map((k) => k.label), ['CPC', 'Keywords'], 'market CPC stays, our spend goes');
  assert.deepEqual(out.tables[0].columns.map((c) => c.key), ['kw', 'cpc']);
  assert.equal(out.tables[0].rows[0].cost, undefined);
  assert.equal(out.tables[0].note, 'Press Run.');
  assert.equal(out.actions[0].label, 'Run discovery');
  assert.equal(out.source.cost, null);
  assert.deepEqual(scrubPrices(vm(), adv), vm(), 'Advanced is untouched');
  assert.deepEqual(scrubPrices(vm(), { kind: 'api', user: { ui_mode: 'simple', role: 'member' } }), vm(), 'API is untouched');
  assert.equal(stripPriceText('No price here.'), 'No price here.');
});
