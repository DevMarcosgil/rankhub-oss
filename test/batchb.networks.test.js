// Batch B (2026-10-02 fix plan), $0 code part: Referring IPs / Subnets tabs on Referring Domains (E21, E151)
// from backlinks/referring_networks. Priced and Run-gated like the other Backlinks pages; DataForSEO faked
// through the adapter's http seam with the documented field names.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
const { call } = await import('../src/data/dataforseo.js');
const { PLANS } = await import('../src/plans.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const links = await import('../src/tools/seo-links.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

const NETS = (t) => [{ target: t.target, total_count: 3, items_count: 3, items: [
  { type: 'backlinks_referring_networks', network_address: '203.0.113.0', rank: 40, backlinks: 12, first_seen: '2026-03-01 10:00:00 +00:00', lost_date: null, referring_domains: 1, referring_main_domains: 1, referring_pages: 3 },
  { type: 'backlinks_referring_networks', network_address: '198.51.100.0', rank: 5, backlinks: 30, first_seen: '2026-07-11 08:00:00 +00:00', lost_date: null, referring_domains: 6, referring_main_domains: 5, referring_pages: 20 },
  { type: 'backlinks_referring_networks', network_address: '192.0.2.0', rank: 2, backlinks: 4, first_seen: '2026-08-01 08:00:00 +00:00', lost_date: null, referring_domains: 3, referring_main_domains: 3, referring_pages: 4 },
] }];
let calls = [];
const http = async (endpoint, tasks) => {
  calls.push({ endpoint, task: tasks[0] });
  if (endpoint !== 'backlinks/referring_networks/live') throw new Error(`no fixture for ${endpoint}`);
  return { status_code: 20000, cost: 0.02, tasks: [{ status_code: 20000, cost: 0.02, result: NETS(tasks[0]) }] };
};
const dfs = { call: (endpoint, task, opts = {}) => call(endpoint, task, { workspaceId: 1, plan: PLANS.internal, http, ...opts }) };
const ctx = (input) => ({ req: { query: {}, auth: { user: { ui_mode: 'advanced' } } }, workspace: { id: 1 }, project: null, projects: [], input: { domain: 'example.com', competitors: [], location: 2840, device: 'desktop', range: '6m', tab: '', include: '', run: false, ...input }, dfs });

test('Referring IPs: priced empty state without Run, one call on Run, clusters flagged; Subnets sends subnet', async () => {
  calls = [];
  let vm = await getTool('seo/referring-domains').handler(ctx({ tab: 'ips' }));
  assert.equal(vm.state, 'empty');
  assert.match(vm.message, /about \$0\.02/);
  assert.equal(calls.length, 0, 'no paid call on page load');
  assert.ok(vm.tabs.some((t) => t.key === 'ips') && vm.tabs.some((t) => t.key === 'subnets'));
  vm = await getTool('seo/referring-domains').handler(ctx({ tab: 'ips', run: true }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].task.network_address_type, 'ip');
  assert.equal(calls[0].task.target, 'example.com');
  assert.deepEqual(vm.tables[0].rows.map((r) => [r.network, r.domains, r.flag]), [['198.51.100.0', 6, 'many domains on one network'], ['192.0.2.0', 3, 'many domains on one network'], ['203.0.113.0', 1, '']]);
  assert.equal(vm.kpis[1].value, 2);
  vm = await getTool('seo/referring-domains').handler(ctx({ tab: 'ips' }));
  assert.equal(calls.length, 1, 'second view is served from the cache at $0');
  assert.equal(vm.state, 'ok');
  await getTool('seo/referring-domains').handler(ctx({ tab: 'subnets', run: true }));
  assert.equal(calls[1].task.network_address_type, 'subnet');
  assert.deepEqual(links.networkRows([{ network_address: '1.1.1.1', referring_domains: 2 }])[0].flag, '');
});
