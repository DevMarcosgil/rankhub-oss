// Realty / FlexMLS Classic UI (FLEXMLS_UI): the flag gates a `realty` toolkit in the IA, every
// MCP-listed realty tool has a Classic page (or a named agent-only reason), the handlers run on
// the same service layer as the REST routes (fake FlexMLS client, no network, no DB), the two
// writes keep their confirm gate, and the views render real rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import path from 'node:path';
import fs from 'node:fs';

process.env.DATABASE_URL = 'mysql://invalid:invalid@127.0.0.1:1/none';
process.env.NODE_ENV = 'test';
process.env.FLEXMLS_UI = '1';
process.env.FLEXMLS_MCP_TOKEN = 'test-flexmls-token';

const { config } = await import('../src/config.js');
const { TOOLKITS } = await import('../src/ia.js');
const { REALTY_MCP_TOOLS } = await import('../src/realty/tools.js');
const { setFlexmlsClientFactory } = await import('../src/integrations/flexmls-mcp.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const ui = await import('../src/tools/realty.js');

// ------------------------------------------------------------- fake FlexMLS MCP client
const SUBJECT = { Id: 'K1', StandardFields: { ListingId: '26025260', ListingKey: 'K1', UnparsedAddress: '200 Example Rd Road, Beattyville, KY 41311', ListPrice: 1489000, MlsStatus: 'Active', BedsTotal: 4, BathsTotal: 5, BuildingAreaTotal: 2000, PropertyType: 'A', PropertySubType: 'Single Family Residence', City: 'Beattyville', StateOrProvince: 'KY', PostalCode: '41311', Latitude: 37.6, Longitude: -83.7, PublicRemarks: 'All-brick home with an in-ground pool and hardwood floors.' }, FlexmlsLink: 'https://members.flexmls.com/x?list=26025260' };
const comp = (id, price, sqft) => ({ StandardFields: { ListingId: id, UnparsedAddress: `${id} Road`, ClosePrice: price, CloseDate: '2026-09-01', BedsTotal: 4, BathsTotal: 2, BuildingAreaTotal: sqft, Latitude: 37.61, Longitude: -83.7 }, FlexmlsLink: `link-${id}` });
const toolResult = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj) }] });
setFlexmlsClientFactory(async () => ({
  callTool: async ({ name, arguments: args }) => {
    if (name === 'SemanticSearchListingMetadata') return toolResult({ user_query_decomposed: { property_type: ['A'], mls_status: ['Active', 'Closed'] }, standard_fields: { 'Beattyville': { City: { matched_fields: [{ Value: 'Beattyville', rerank_score: 0.9 }] } } } });
    if (name === 'ListingsListingSearch') {
      if (String(args._filter || '').includes('ListingId Eq')) return toolResult({ total_entries: 1, total_pages: 1, results: [SUBJECT] });
      if (String(args._filter || '').includes('radius')) return toolResult({ total_entries: 2, total_pages: 1, results: [comp('a', 300000, 2000), comp('b', 400000, 2000)] });
      return toolResult({ total_entries: 1, total_pages: 1, results: [SUBJECT] });
    }
    if (name === 'ListingsMyListings') return toolResult({ total_entries: 1, results: [SUBJECT] });
    if (name === 'ListingsListPhotos') return toolResult([{ Id: 'p1', Name: 'Front', Caption: '', Uri800: 'https://photos.example/1.jpg', Primary: true, Tags: {} }]);
    if (name === 'ListingsListOpenHouses') return toolResult([]);
    if (name === 'MarketStatisticsInventory') return toolResult({ Dates: ['11/01/2026', '12/01/2026'], ActiveListings: [10, 12], NewListings: [3, 4], PendedListings: [2, 2], SoldListings: [5, 6] });
    if (name === 'MarketStatisticsPrice') return toolResult({ Dates: ['11/01/2026', '12/01/2026'], SoldMedianSoldPrice: [300000, 310000] });
    if (name === 'MarketStatisticsDaysOnMarket') return toolResult({ Dates: ['12/01/2026'], AverageDom: [40] });
    if (name === 'MarketStatisticsAbsorption') return toolResult({ Dates: ['12/01/2026'], AbsorptionRate: [2.1] });
    if (name === 'MarketStatisticsRatio') return toolResult({ Dates: ['12/01/2026'], SaleToListPriceRatio: [0.98] });
    if (name === 'MarketStatisticsVolume') return toolResult({ Dates: ['12/01/2026'], SoldSaleVolume: [900000] });
    if (name === 'FlexmlsHelp') return toolResult({ query: args.query, results: [{ url: 'https://help.flexmls.com/x', title: 'Sharing listings', context: 'How to share a listing.', relevance_score: 0.9 }] });
    if (name === 'ListingsCreateSharedLink') return toolResult({ url: 'https://www.flexmls.com/share/abc' });
    throw new Error(`unexpected FlexMLS tool ${name}`);
  },
  close: async () => {},
}));

const ctxFor = (query = {}, method = 'GET') => ({
  req: { method, query, auth: { user: { id: 1 }, workspace: { id: 1 } }, server: null },
  user: { id: 1, role: 'owner' }, workspace: { id: 1, plan: 'internal' }, plan: {},
  project: { id: 1, name: 'Acme Property Group' }, projects: [{ id: 1 }], input: {}, log: { error() {} },
});

// ------------------------------------------------------------- flag + IA
test('flag: config.flexmlsUi follows FLEXMLS_UI and deploy.py carries it opt-in', () => {
  assert.equal(config.flexmlsUi, true);
  const deploy = fs.readFileSync('scripts/deploy.py', 'utf8');
  const optIn = deploy.slice(deploy.indexOf('FEATURES_OPT_IN'));
  assert.match(optIn, /'FLEXMLS_UI'/, 'deploy.py FEATURES_OPT_IN carries FLEXMLS_UI');
});

test('ia: a realty toolkit with the six FlexMLS pages exists only behind the flag', () => {
  const tk = TOOLKITS.find((t) => t.key === 'realty');
  assert.ok(tk, 'realty toolkit present with FLEXMLS_UI=1');
  const slugs = tk.sections.flatMap((s) => s.tools.map((t) => t.slug));
  assert.deepEqual([...slugs].sort(), ['cma', 'help', 'hot-sheet', 'listing', 'market', 'search']);
  for (const slug of slugs) assert.ok(getTool(`realty/${slug}`), `handler registered for realty/${slug}`);
});

test('mapping: every MCP-listed realty tool has a Classic page; Spark-only tools are named agent-only', () => {
  const listed = REALTY_MCP_TOOLS.map((t) => t.name);
  assert.ok(listed.length >= 11, `expected the live-listed cluster, got ${listed.length}`);
  for (const name of listed) assert.ok(ui.UI_MAP[name]?.page, `${name} maps to a Classic page`);
  for (const name of ['flexmls_contacts', 'flexmls_saved_searches', 'flexmls_collections', 'flexmls_messages', 'flexmls_reverse_prospecting', 'flexmls_roster']) {
    assert.ok(ui.AGENT_ONLY[name]?.reason, `${name} is agent-only with a reason`);
    assert.ok(!ui.UI_MAP[name], `${name} has no fake UI page`);
  }
});

// ------------------------------------------------------------- handlers on the service layer
test('search handler: plain-English search renders the MLS rows', async () => {
  const vm = await getTool('realty/search').handler(ctxFor({ action: 'search', q: 'active homes in Beattyville', run: '1' }, 'POST'));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.extra.rows.length, 1);
  assert.equal(vm.extra.rows[0].ListingId, '26025260');
  assert.match(vm.extra.rows[0].UnparsedAddress, /Three Mile/);
});

test('my listings handler: the agent\'s own listings render', async () => {
  const vm = await getTool('realty/search').handler(ctxFor({ action: 'mine', run: '1' }, 'POST'));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.extra.rows[0].ListingId, '26025260');
});

test('listing handler: detail fields, photos and the write forms render', async () => {
  const vm = await getTool('realty/listing').handler(ctxFor({ action: 'load', mls_number: '26025260' }, 'POST'));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.extra.listing.ListPrice, 1489000);
  assert.equal(vm.extra.photos.length, 1);
  assert.equal(vm.extra.photos[0].url, 'https://photos.example/1.jpg');
});

test('share link write: refuses without confirm, creates with confirm', async () => {
  const h = getTool('realty/listing').handler;
  const no = await h(ctxFor({ action: 'share', mls_number: '26025260' }, 'POST'));
  assert.match(no.flash || '', /confirm/i, 'no link without the confirm checkbox');
  const yes = await h(ctxFor({ action: 'share', mls_number: '26025260', confirm: '1' }, 'POST'));
  assert.match(JSON.stringify(yes.extra.share || ''), /flexmls\.com\/share/, 'shared link returned');
});

test('hot sheet handler: changed listings render', async () => {
  const vm = await getTool('realty/hot-sheet').handler(ctxFor({ action: 'run', days: '7' }, 'POST'));
  assert.equal(vm.state, 'ok');
  assert.ok(vm.extra.rows.length >= 1);
});

test('market handler: the 12-month report tables and summary render', async () => {
  const vm = await getTool('realty/market').handler(ctxFor({ action: 'report', location: 'Beattyville' }, 'POST'));
  assert.equal(vm.state, 'ok');
  assert.ok(vm.extra.report.tables.length >= 4);
  assert.ok(vm.extra.report.summary.some((l) => /Median sold price/.test(l)));
});

test('cma handler: comps and the implied range render', async () => {
  const vm = await getTool('realty/cma').handler(ctxFor({ action: 'run', mls_number: '26025260' }, 'POST'));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.extra.cma.implied_range.mid, 350000);
  assert.equal(vm.extra.cma.rows.length, 2);
});

test('help handler: FlexMLS help results render with their urls', async () => {
  const vm = await getTool('realty/help').handler(ctxFor({ action: 'search', q: 'share a listing' }, 'POST'));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.extra.results[0].url, 'https://help.flexmls.com/x');
});

test('not connected: no token answers the honest needs state, never a fake row', async () => {
  const saved = process.env.FLEXMLS_MCP_TOKEN;
  delete process.env.FLEXMLS_MCP_TOKEN;
  try {
    const vm = await getTool('realty/search').handler(ctxFor({ action: 'search', q: 'homes' }, 'POST'));
    assert.equal(vm.state, 'needs');
    assert.match(vm.needs.how || '', /Connections/);
  } finally { process.env.FLEXMLS_MCP_TOKEN = saved; }
});

// ------------------------------------------------------------- views
const viewBase = { project: { id: 1 }, query: {}, asset: (s) => s, tool: { title: 'Realty', slug: 'search', inputs: [] }, toolPath: () => '/realty/search', toolkit: { key: 'realty' }, input: {}, icon: () => '', tr: (s) => s, auth: { user: { role: 'owner' } } };
const row = { ListingId: '26025260', ListingKey: 'K1', UnparsedAddress: '200 Example Rd Road, Beattyville, KY 41311', ListPrice: 1489000, MlsStatus: 'Active', BedsTotal: 4, BathsTotal: 5, BuildingAreaTotal: 2000, FlexmlsLink: 'https://members.flexmls.com/x' };

test('search view: form, result row and the listing link render', async () => {
  const html = await ejs.renderFile(path.resolve('views/tools/realty-search.ejs'), { ...viewBase, vm: { state: 'ok', extra: { mode: 'search', q: 'Beattyville', rows: [row], total: 1, page: 1, pages: 1 } } }, { views: [path.resolve('views')] });
  assert.match(html, /Three Mile Road/, 'result row');
  assert.match(html, /name="action" value="search"/, 'search form');
  assert.match(html, /26025260/, 'MLS number');
});

test('listing view: price, photos, share + CRM confirm forms render', async () => {
  const html = await ejs.renderFile(path.resolve('views/tools/realty-listing.ejs'), { ...viewBase, vm: { state: 'ok', extra: { listing: { ...row, City: 'Beattyville', StateOrProvince: 'KY', PostalCode: '41311', PropertySubType: 'Single Family Residence', PublicRemarks: 'All-brick home.' }, photos: [{ url: 'https://photos.example/1.jpg', primary: true, caption: '' }], open_houses: [] } } }, { views: [path.resolve('views')] });
  assert.match(html, /\$1,489,000/, 'formatted list price');
  assert.match(html, /photos\.example/, 'photo');
  assert.match(html, /name="action" value="share"/, 'share form');
  assert.match(html, /name="action" value="to-crm"/, 'CRM form');
  assert.match(html, /name="confirm"/, 'confirm gate on the writes');
});
