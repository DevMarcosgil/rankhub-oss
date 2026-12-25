// r11 Track E: BUG-032 (Compare Domains reads Domain Overview's backlink cache), BUG-033 (one verdict + authority per
// domain on Referring Domains and Backlink Audit; Authority Score scoped to the project), BUG-065 (actual run cost,
// AI card recognises a workspace project's own domain). Fake DataForSEO through the adapter's http option.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
const { call } = await import('../src/data/dataforseo.js');
const { PLANS } = await import('../src/plans.js');
const { q } = await import('../src/db.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

const metrics = { organic: { pos_1: 1, pos_2_3: 1, pos_4_10: 2, pos_11_20: 3, etv: 120, count: 40, estimated_paid_traffic_cost: 300 }, paid: { count: 0, etv: 0 } };
const SUMMARY = { 'rival.com': { rank: 180, referring_domains: 466, backlinks: 900 }, 'other.com': { rank: 140, referring_domains: 498, backlinks: 700 } };
const COST = 0.0456;
let calls = [];
const FIX = {
  'dataforseo_labs/google/domain_rank_overview/live': () => [{ items: [{ metrics }] }],
  'backlinks/summary/live': (t) => [{ target: t.target, ...(SUMMARY[t.target] || { rank: 100, referring_domains: 10, backlinks: 20 }) }],
  'backlinks/bulk_ranks/live': () => [{ items: [] }],
  'backlinks/bulk_referring_domains/live': () => [{ items: [] }],
  'backlinks/backlinks/live': () => [{ items: [
    { domain_from: 'farm.example', url_from: 'https://farm.example/p', domain_from_rank: 100, backlink_spam_score: 10, anchor: 'casino bonus', page_from_external_links: 400, tld_from: 'example', url_to: 'https://crr.com/', dofollow: true },
    { domain_from: 'blog.good.org', url_from: 'https://blog.good.org/x', domain_from_rank: 310, backlink_spam_score: 0, anchor: 'roof repair', page_from_external_links: 12, tld_from: 'org', url_to: 'https://crr.com/', dofollow: true },
    { domain_from: 'junk.top', url_from: 'https://junk.top/y', domain_from_rank: 12, backlink_spam_score: 70, anchor: 'click', tld_from: 'top', url_to: 'https://crr.com/', dofollow: false },
  ] }],
  'backlinks/referring_domains/live': () => [{ total_count: 3, items: [
    { domain: 'farm.example', rank: 100, backlinks: 1, backlinks_spam_score: 10, referring_pages: 1, referring_pages_nofollow: 0 },
    { domain: 'good.org', rank: 310, backlinks: 1, backlinks_spam_score: 0, referring_pages: 1, referring_pages_nofollow: 0 },
    { domain: 'junk.top', rank: 12, backlinks: 1, backlinks_spam_score: 70, referring_pages: 1, referring_pages_nofollow: 1 },
  ] }],
  'backlinks/timeseries_new_lost_summary/live': () => [{ items: [] }],
};
const http = async (endpoint, tasks) => {
  calls.push(endpoint);
  const f = FIX[endpoint] || (() => [{ items: [] }]);
  return { status_code: 20000, status_message: 'Ok.', cost: COST, tasks: [{ status_code: 20000, status_message: 'Ok.', cost: COST, data: tasks[0], result: f(tasks[0]) }] };
};
const dfs = { call: (endpoint, task, opts = {}) => call(endpoint, task, { workspaceId: 1, plan: PLANS.internal, http, ...opts }) };
const owner = { kind: 'session', user: { ui_mode: 'advanced', role: 'owner' } };
const ctx = (input = {}, extra = {}) => ({ req: { auth: owner, query: {} }, user: { id: 1 }, workspace: { id: 1, plan: 'internal' }, plan: PLANS.internal, project: null, projects: [], dfs, log: console, input: { domain: '', keyword: '', url: '', competitors: [], location: 2840, device: 'desktop', date: '30d', range: '6m', prompt: '', run: false, ...input }, ...extra });
const run = (key, input, extra) => getTool(key).handler(ctx(input, extra));

test('BUG-032: Compare Domains shows Authority and Ref. domains from the Domain Overview cache', async () => {
  for (const d of ['rival.com', 'other.com']) await run('seo/domain-overview', { domain: d, run: true });
  calls = [];
  const vm = await run('seo/compare-domains', { domain: 'rival.com', competitors: ['other.com'], run: false });
  assert.deepEqual(calls, [], 'no paid call without Run');
  assert.equal(vm.state, 'ok');
  const by = Object.fromEntries(vm.tables[0].rows.map((r) => [r.domain, r]));
  assert.equal(by['rival.com'].authority, 18);
  assert.equal(by['other.com'].authority, 14);
  assert.equal(by['rival.com'].refDomains, 466);
  assert.equal(by['other.com'].refDomains, 498);
  assert.equal(vm.kpis.find((k) => k.label === 'Authority leader').value, 'rival.com');
});

test('BUG-033: Referring Domains and Backlink Audit give one verdict and one authority per domain', async () => {
  const project = { id: 9, domain: 'crr.com', name: 'CRR' };
  const audit = await getTool('seo/backlink-audit').handler(ctx({ domain: 'crr.com' }, { project, projects: [project] }));
  const rd = await run('seo/referring-domains', { domain: 'crr.com' }, { project, projects: [project] });
  const rdBy = Object.fromEntries(rd.tables[0].rows.map((r) => [r.domain.replace(/^blog\./, ''), r]));
  const auBy = {};
  for (const r of audit.tables[0].rows) auBy[r.domain.replace(/^blog\./, '')] = r;
  for (const d of ['farm.example', 'junk.top']) {
    assert.ok(auBy[d], `${d} flagged in the audit`);
    assert.equal(rdBy[d].level, auBy[d].level, `${d}: same level on both pages`);
    assert.equal(rdBy[d].toxicity, auBy[d].score, `${d}: same score on both pages`);
    assert.equal(rdBy[d].authority, auBy[d].authority, `${d}: same authority on both pages`);
  }
  assert.equal(rdBy['good.org'].level, 'clean');
  assert.ok(!auBy['good.org'], 'clean domain not flagged in the audit');
});

test("BUG-033: Authority Score counts only the open project's SERPs", async () => {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("T", "t", "internal")');
  const mk = async (name, domain) => (await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, ?, ?, 1017874, "Richmond KY")', [ws.insertId, name, domain])).insertId;
  const p1 = await mk('MGR', 'acmeproperty.example');
  const p2 = await mk('CRR', 'acmeroofing.example');
  const kw = async (pid, k) => (await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, ?, 1017874, "desktop")', [pid, k])).insertId;
  const top = (ds) => JSON.stringify(ds.map((d, i) => ({ rank: i + 1, domain: d, url: `https://${d}/` })));
  const k1 = await kw(p1, 'homes for sale richmond ky');
  const k2 = await kw(p2, 'roof repair richmond ky');
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position, top10) VALUES (?, CURDATE(), ?, "homes for sale richmond ky", 1017874, "desktop", 5, ?)', [p1, k1, top(['realtor.com', 'zillow.com'])]);
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position, top10) VALUES (?, CURDATE(), ?, "roof repair richmond ky", 1017874, "desktop", 3, ?)', [p2, k2, top(['roofer.example', 'acmeroofing.example'])]);
  const projects = [{ id: p1, domain: 'acmeproperty.example' }, { id: p2, domain: 'acmeroofing.example' }];
  const vm = await getTool('seo/authority-score').handler({ ...ctx({ tab: 'presence' }), workspace: { id: ws.insertId }, project: projects[1], projects });
  const domains = vm.tables[0].rows.map((r) => r.domain);
  assert.ok(domains.includes('roofer.example'));
  assert.ok(!domains.includes('realtor.com') && !domains.includes('zillow.com'), `project 1 SERPs leaked: ${domains}`);
});

test("BUG-065: Domain Overview shows the actual run cost, and the AI card knows a workspace project's domain", async () => {
  const projects = [{ id: 1, domain: 'test5.example' }, { id: 2, domain: 'acmeroofing.example' }];
  const vm = await run('seo/domain-overview', { domain: 'acmeroofing.example', run: true }, { project: projects[0], projects });
  assert.ok(vm.extra.runCost, 'run cost present after a Run');
  assert.equal(vm.extra.runCost.paid, 5, "overview + four secondary calls, all fresh");
  assert.equal(vm.extra.runCost.usd, Number((COST * 5).toFixed(4)));
  assert.match(vm.extra.runCost.line, /\$0\.2280 across 5 paid calls/);
  assert.notEqual(vm.extra.ai.state, 'na', vm.extra.ai.message);
  const again = await run('seo/domain-overview', { domain: 'acmeroofing.example', run: false }, { project: projects[1], projects });
  assert.equal(again.extra.runCost, null, 'a plain open reports no run');
});

test('live defect 2026-10-12: past the 7-day TTL, Referring Domains and Backlink Audit still agree on authority and level', async () => {
  const project = { id: 9, domain: 'crr.com', name: 'CRR' };
  // fetch both lists once, then age every cached row past BL_TTL (7 days)
  await getTool('seo/backlink-audit').handler(ctx({ domain: 'crr.com', run: true }, { project, projects: [project] }));
  await run('seo/referring-domains', { domain: 'crr.com', run: true }, { project, projects: [project] });
  await q('UPDATE api_cache SET fetched_at = NOW() - INTERVAL 12 DAY');
  calls = [];
  // a page opened without Run reads the cache only (stale rows served), exactly as on the live site
  const cacheOnlyDfs = { call: (endpoint, task, opts = {}) => call(endpoint, task, { workspaceId: 1, plan: PLANS.internal, http, ...opts, cacheOnly: true }) };
  const audit = await getTool('seo/backlink-audit').handler(ctx({ domain: 'crr.com' }, { project, projects: [project], dfs: cacheOnlyDfs }));
  const rd = await run('seo/referring-domains', { domain: 'crr.com' }, { project, projects: [project], dfs: cacheOnlyDfs });
  assert.deepEqual(calls, [], 'nothing bought');
  const rdBy = Object.fromEntries(rd.tables[0].rows.map((r) => [r.domain.replace(/^blog\./, ''), r]));
  const auBy = {};
  for (const r of audit.tables[0].rows) auBy[r.domain.replace(/^blog\./, '')] = r;
  for (const d of ['farm.example', 'junk.top']) {
    assert.ok(auBy[d], `${d} flagged in the audit`);
    assert.equal(rdBy[d].level, auBy[d].level, `${d}: same level on both pages`);
    assert.equal(rdBy[d].toxicity, auBy[d].score, `${d}: same score on both pages`);
    assert.equal(rdBy[d].authority, auBy[d].authority, `${d}: same authority on both pages`);
  }
});
