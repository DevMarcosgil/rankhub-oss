// Realty / FlexMLS toolkit, DB-free: CMA math, market-report merge, Spark key-missing paths and request shape, the
// confirm gate on realty_listing_to_crm, plain-English search filters, the MCP client error mapping, and tool
// registration. FlexMLS is a fake `call(tool, args)`; Spark is a mocked fetch. No network, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as flex from '../src/realty/flexmls.js';
import * as spark from '../src/integrations/spark.js';
import { listingToCrm } from '../src/realty/crm.js';
import { callFlexmls, setFlexmlsClientFactory, parseToolResult } from '../src/integrations/flexmls-mcp.js';
import { REALTY_ENDPOINTS, REALTY_TOOLS } from '../src/realty/tools.js';
import { MCP_TOOLS, toRestCall } from '../src/api/mcp-tools.js';

const ALL = { user_query_decomposed: { property_type: ['A', 'B'], mls_status: ['Active', 'Closed'] } };
const SUBJECT = { Id: 'K1', StandardFields: { ListingId: '26025260', ListingKey: 'K1', UnparsedAddress: '200 Example Rd Road, Beattyville, KY 41311', ListPrice: 1489000, MlsStatus: 'Active', BedsTotal: 4, BathsTotal: 5, BuildingAreaTotal: 2000, PropertyType: 'A', Latitude: 37.6, Longitude: -83.7, City: 'Beattyville', StateOrProvince: 'KY', PublicRemarks: 'All-brick home on 15+/- acres with an in-ground pool, a three-car garage and hardwood floors.' }, FlexmlsLink: 'https://members.flexmls.com/x?list=26025260' };
const comp = (id, price, sqft, extra = {}) => ({ StandardFields: { ListingId: id, UnparsedAddress: `${id} Road`, ClosePrice: price, CloseDate: '2026-09-01', BedsTotal: 4, BathsTotal: 2, BuildingAreaTotal: sqft, Latitude: 37.61, Longitude: -83.7, ...extra }, FlexmlsLink: `link-${id}` });

function fakeCall(map) {
  const calls = [];
  const fn = async (tool, args) => { calls.push({ tool, args }); const h = map[tool]; return typeof h === 'function' ? h(args, calls) : h; };
  fn.calls = calls;
  return fn;
}

// ------------------------------------------------------------- CMA math
test('summarize: median, Q1, Q3, IQR (type 7) on known values', () => {
  const s = flex.summarize([100, 200, 300, 400]);
  assert.deepEqual([s.n, s.median, s.q1, s.q3, s.iqr], [4, 250, 175, 325, 150]);
  const odd = flex.summarize([5, 1, 3]);
  assert.deepEqual([odd.median, odd.q1, odd.q3], [3, 2, 4]);
  assert.equal(flex.summarize([]).median, null);
});

test('cmaMath: $/sqft per comp, implied range = subject sqft x Q1/median/Q3, missing fields named not filled', () => {
  const comps = [comp('a', 200000, 2000), comp('b', 300000, 2000), comp('c', 400000, 2000), comp('d', 500000, 2000), comp('e', null, 1800), comp('f', 250000, null)];
  const r = flex.cmaMath(SUBJECT.StandardFields, comps);
  assert.deepEqual(r.rows.slice(0, 4).map((x) => x.price_per_sqft), [100, 150, 200, 250]);
  assert.equal(r.price_per_sqft.n, 4);
  assert.equal(r.price_per_sqft.median, 175);
  assert.equal(r.price_per_sqft.q1, 137.5);
  assert.equal(r.price_per_sqft.q3, 212.5);
  assert.deepEqual(r.implied_range && [r.implied_range.low, r.implied_range.mid, r.implied_range.high], [275000, 350000, 425000]);
  assert.deepEqual(r.rows[4].missing, ['close_price']);
  assert.deepEqual(r.rows[5].missing, ['sqft']);
  assert.ok(r.notes.some((n) => /2 comp\(s\) lack/.test(n)));
  assert.ok(r.rows[0].distance_miles > 0 && r.rows[0].distance_miles < 1);
  const noSqft = flex.cmaMath({ ...SUBJECT.StandardFields, BuildingAreaTotal: null }, comps);
  assert.equal(noSqft.implied_range, null);
  assert.ok(noSqft.notes[0].includes('no BuildingAreaTotal'));
});

test('cma: radius filter around the subject key, verified close fields, beds +/-1, sqft +/-25%', async () => {
  const call = fakeCall({
    SemanticSearchListingMetadata: ALL,
    ListingsListingSearch: (args) => (args._filter.startsWith('ListingId Eq') ? { results: [SUBJECT] } : { total_entries: 2, results: [comp('a', 300000, 2000), comp('b', 400000, 2000)] }),
  });
  const r = await flex.cma(call, { mls_number: '26025260' });
  const compsCall = call.calls.filter((c) => c.tool === 'ListingsListingSearch')[1].args;
  assert.equal(compsCall._filter, "Location Eq radius('K1',1) And CloseDate Ge months(-6) And BedsTotal Ge 3 And BedsTotal Le 5 And BuildingAreaTotal Ge 1500 And BuildingAreaTotal Le 2500 And ListingId Ne '26025260'");
  assert.deepEqual(compsCall.status_values, ['Closed']);
  assert.deepEqual(compsCall.property_type_codes, ['A']);
  assert.match(compsCall._select, /ClosePrice,CloseDate/);
  assert.equal(r.price_per_sqft.median, 175);
  assert.equal(r.implied_range.mid, 350000);
  assert.equal(r.close_fields.price, 'ClosePrice');
});

test('cma: zero comps says so instead of inventing a range', async () => {
  const call = fakeCall({ SemanticSearchListingMetadata: ALL, ListingsListingSearch: (a) => (a._filter.startsWith('ListingId Eq') ? { results: [SUBJECT] } : { total_entries: 0, results: [] }) });
  const r = await flex.cma(call, { mls_number: '26025260', radius_miles: 1 });
  assert.equal(r.implied_range, null);
  assert.match(r.notes[0], /No closed A sale within 1 mi/);
});

// ------------------------------------------------------------- market report
test('mergeStats: per-stat responses merge into one month table, newest first, numbers parsed', () => {
  const t = flex.mergeStats([
    { Dates: ['08/01/2026', '09/01/2026'], SoldMedianSoldPrice: ['322500.00', '319900.00'] },
    { Dates: ['09/01/2026', '08/01/2026'], ActiveListings: ['120', '118'], SoldListings: ['40', null] },
    { error: 'flexmls_failed' },
  ]);
  assert.deepEqual(t.columns, ['month', 'SoldMedianSoldPrice', 'ActiveListings', 'SoldListings']);
  assert.deepEqual(t.rows[0], { month: '09/01/2026', SoldMedianSoldPrice: 319900, ActiveListings: 120, SoldListings: 40 });
  assert.deepEqual(t.rows[1], { month: '08/01/2026', SoldMedianSoldPrice: 322500, ActiveListings: 118, SoldListings: null });
});

test('marketReport: resolves the location, calls 5 stat tools, summary uses only table numbers', async () => {
  const meta = { user_query_decomposed: { property_type: ['A'], mls_status: ['Active'] }, standard_fields: { 'Richmond KY': { City: { matched_fields: [{ Value: 'Richmond', rerank_score: 0.35 }, { Value: 'Louisville', rerank_score: 0 }] } } } };
  const D = ['09/01/2026', '10/01/2025'];
  const call = fakeCall({
    SemanticSearchListingMetadata: meta,
    MarketStatisticsInventory: { Dates: D, ActiveListings: ['200', '180'], NewListings: ['50', '40'], PendedListings: ['30', '28'], SoldListings: ['35', '33'] },
    MarketStatisticsPrice: { Dates: D, SoldMedianSoldPrice: ['330000', '300000'] },
    MarketStatisticsDaysOnMarket: { Dates: D, AverageDom: ['41', '39'] },
    MarketStatisticsAbsorption: { Dates: D, AbsorptionRate: ['5.7', '5.4'] },
    MarketStatisticsRatio: { Dates: D, SaleToListPriceRatio: ['97.5', '98.0'] },
  });
  const r = await flex.marketReport(call, { location: 'Richmond KY' });
  assert.deepEqual(r.market, { LocationField: 'City', LocationValue: 'Richmond', PropertyTypeCode: 'A' });
  assert.equal(call.calls.filter((c) => c.tool.startsWith('MarketStatistics')).length, 5);
  assert.equal(r.tables.length, 5);
  assert.equal(r.summary.length, 3);
  assert.equal(r.summary[0], 'Median sold price 09/01/2026: $330,000; 10/01/2025: $300,000 (+10.0%).');
  assert.match(r.summary[1], /active listings 200, new 50, pended 30, sold 35; absorption rate 5.7/);
  assert.match(r.summary[2], /average days on market 41; sale-to-list price ratio 97.5/);
  assert.deepEqual(flex.reportSummary({ rows: [{ month: '09/01/2026' }] })[2], '09/01/2026: average days on market not reported; sale-to-list price ratio not reported.');
});

// ------------------------------------------------------------- search
test('search: plain English -> semantic metadata -> location + price filter, codes passed verbatim', async () => {
  const meta = { user_query_decomposed: { property_type: ['A'], mls_status: ['Active'] }, standard_fields: { 'Richmond KY': { City: { matched_fields: [{ Value: 'Richmond', rerank_score: 0.3 }, { Value: 'Georgetown', rerank_score: 0 }] }, StateOrProvince: { matched_fields: [{ Value: 'KY' }] } } } };
  const call = fakeCall({ SemanticSearchListingMetadata: meta, ListingsListingSearch: { total_entries: 1, results: [SUBJECT] } });
  const r = await flex.search(call, { query: 'active single family homes in Richmond KY under 300000 3 bedroom' });
  const args = call.calls[1].args;
  assert.equal(args._filter, "City Eq 'Richmond' And ListPrice Lt 300000 And BedsTotal Eq 3");
  assert.deepEqual(args.property_type_codes, ['A']);
  assert.deepEqual(args.status_values, ['Active']);
  assert.equal(r.rows[0].FlexmlsLink, SUBJECT.FlexmlsLink);
  assert.deepEqual(Object.keys(r.rows[0]), ['ListingId', 'ListingKey', 'UnparsedAddress', 'ListPrice', 'MlsStatus', 'BedsTotal', 'BathsTotal', 'BuildingAreaTotal', 'FlexmlsLink']);
  const raw = fakeCall({ ListingsListingSearch: { results: [] } });
  await flex.search(raw, { filter: "City Eq 'Berea'", property_type_codes: ['A'], status_values: ['Closed'] });
  assert.equal(raw.calls.length, 1, 'raw filter skips the semantic step');
  assert.deepEqual(flex.numericClauses('between 200k and 350k, at least 2 baths'), ['ListPrice Bt 200000,350000', 'BathsTotal Ge 2']);
});

test('hot sheet fallback uses ModificationTimestamp Ge days(-N) on the official MCP search', async () => {
  const call = fakeCall({ SemanticSearchListingMetadata: ALL, ListingsListingSearch: { total_entries: 0, results: [] } });
  const r = await flex.hotSheetViaMcp(call, { days: 3 });
  assert.equal(r.filter_used, 'ModificationTimestamp Ge days(-3)');
  assert.equal(r.via, 'flexmls_mcp');
});

test('post draft: facts from MLS, highlights matched in remarks, 5 photos max, never published', async () => {
  const photos = Array.from({ length: 7 }, (_, i) => ({ Id: `p${i}`, Uri800: `https://cdn/p${i}.jpg`, Primary: i === 3 }));
  const call = fakeCall({ SemanticSearchListingMetadata: ALL, ListingsListingSearch: { results: [SUBJECT] }, ListingsListPhotos: photos, ListingsListOpenHouses: [] });
  const r = await flex.postDraft(call, { mls_number: '26025260' });
  assert.equal(r.published, false);
  assert.equal(r.photos.length, 5);
  assert.equal(r.photos[0], 'https://cdn/p3.jpg', 'primary photo first');
  assert.match(r.caption, /^For sale in Beattyville, KY - \$1,489,000\n4 bed \| 5 bath \| 2,000 sq ft/);
  assert.deepEqual(r.features_from_remarks, ['In-ground pool', '3-car garage', 'Hardwood floors', '15+/- acres']);
  assert.equal(r.brand_check, 'clean');
});

// ------------------------------------------------------------- Spark
test('every Spark call returns spark_key_missing without a token and never fetches', async () => {
  let fetched = 0;
  spark.setSparkFetch(async () => { fetched++; throw new Error('no network'); });
  const fns = [spark.contacts, spark.savedSearches, spark.listingCarts, spark.messages, spark.notifications, spark.accounts, spark.portal, spark.quickSearches, spark.listingHistory, spark.listings, spark.hotSheet, spark.reverseProspect];
  for (const fn of fns) {
    const r = await fn(fn === spark.reverseProspect ? '' : null, fn === spark.reverseProspect ? { listingId: '1' } : {});
    assert.equal(r.error, 'spark_key_missing', fn.name);
    assert.equal(r.how_to, 'FlexMLS menu > My Spark Apps; then Settings > Connections > Spark');
  }
  assert.equal(fetched, 0);
  spark.setSparkFetch(null);
});

test('Spark request: Bearer + X-SparkApi-User-Agent, D envelope parsed, 401 mapped, token never echoed', async () => {
  const seen = [];
  spark.setSparkFetch(async (url, init) => { seen.push({ url, init }); return { ok: true, status: 200, json: async () => ({ D: { Success: true, Results: [{ Id: 'c1', DisplayName: 'Pat' }], Pagination: { TotalPages: 1 } } }) }; });
  const r = await spark.contacts('tok-secret-123', { limit: 5 });
  assert.deepEqual(r.results, [{ Id: 'c1', DisplayName: 'Pat' }]);
  assert.equal(seen[0].url, 'https://sparkapi.com/v1/contacts?_limit=5&_page=1&_pagination=1');
  assert.equal(seen[0].init.headers.Authorization, 'Bearer tok-secret-123');
  assert.equal(seen[0].init.headers['X-SparkApi-User-Agent'], spark.SPARK_UA);
  await spark.accounts('t', {});
  assert.match(seen[1].url, /\/v1\/accounts\/roster\?/);
  await spark.listingHistory('t', 'K1');
  assert.equal(seen[2].url, 'https://sparkapi.com/v1/listings/K1/history');
  spark.setSparkFetch(async () => ({ ok: false, status: 401, json: async () => ({ D: { Success: false, Code: 1020, Message: 'Session token has expired' } }) }));
  const bad = await spark.savedSearches('tok-secret-123');
  assert.equal(bad.error, 'spark_unauthorized');
  assert.ok(!JSON.stringify(bad).includes('tok-secret-123'));
  spark.setSparkFetch(null);
});

test('Spark reverse prospecting: runs each saved search and reports the ones containing the listing', async () => {
  spark.setSparkFetch(async (url) => {
    const u = new URL(url);
    if (u.pathname === '/v1/contacts/savedsearches') return { ok: true, status: 200, json: async () => ({ D: { Success: true, Results: [{ Id: 's1', Name: 'Berea 3br', ContactIds: ['c1'] }, { Id: 's2', Name: 'Lex condos' }] } }) };
    const hit = u.searchParams.get('_filter') === "SavedSearch Eq 's1'";
    return { ok: true, status: 200, json: async () => ({ D: { Success: true, Results: [{ StandardFields: { ListingId: hit ? '26025260' : '1' } }], Pagination: { TotalPages: 1 } } }) };
  });
  const r = await spark.reverseProspect('t', { listingId: '26025260' });
  assert.deepEqual(r.matches, [{ saved_search_id: 's1', name: 'Berea 3br', contact_ids: ['c1'] }]);
  assert.equal(r.searches_checked, 2);
  spark.setSparkFetch(null);
});

// ------------------------------------------------------------- CRM write gate
test('realty_listing_to_crm: no confirm -> 400 and nothing read or written', async () => {
  let restCalls = 0;
  const call = fakeCall({});
  const r = await listingToCrm({ call, rest: async () => { restCalls++; return { status: 200, body: {} }; }, args: { mls_number: '26025260', contact: { name: 'Pat Doe' }, role: 'seller' } });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'confirm_required');
  assert.equal(restCalls, 0);
  assert.equal(call.calls.length, 0);
  const notTrue = await listingToCrm({ call, rest: async () => { restCalls++; }, args: { mls_number: '1', contact: { name: 'x' }, role: 'buyer', confirm: 'true' } });
  assert.equal(notTrue.status, 400, 'confirm must be boolean true');
});

test('realty_listing_to_crm: confirm=true goes through the GHL upsert, add-tags and note routes', async () => {
  const call = fakeCall({ SemanticSearchListingMetadata: ALL, ListingsListingSearch: { results: [SUBJECT] } });
  const rest = [];
  const r = await listingToCrm({
    call,
    rest: async (req) => { rest.push(req); if (req.path.endsWith('/upsert')) return { status: 200, body: { new: true, contact: { id: '42' } } }; if (req.path.endsWith('/tags')) return { status: 200, body: { tags: ['mls-26025260'] } }; return { status: 201, body: { note: {} } }; },
    args: { mls_number: '26025260', contact: { name: 'Pat Doe', email: 'pat@example.com', phone: '555-0100' }, role: 'seller', confirm: true, project: 3 },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(rest.map((x) => `${x.method} ${x.path}`), ['POST /api/v1/ghl/contacts/upsert', 'POST /api/v1/ghl/contacts/42/tags', 'POST /api/v1/ghl/contacts/42/notes']);
  assert.equal(rest[0].body.locationId, '3');
  assert.deepEqual(rest[1].body, { tags: ['mls-26025260'] });
  assert.match(rest[2].body.body, /200 Example Rd Road, Beattyville, KY 41311/);
  assert.match(rest[2].body.body, /\$1,489,000/);
  assert.match(rest[2].body.body, /Status: Active/);
  assert.match(rest[2].body.body, /members\.flexmls\.com/);
});

// ------------------------------------------------------------- MCP client
test('FlexMLS client: missing token, 401, JSON text parsing', async () => {
  assert.equal((await callFlexmls('', 'ListingsMyListings', {})).error, 'flexmls_not_connected');
  assert.equal((await callFlexmls(null, 'X')).how_to, 'Settings > Connections > FlexMLS');
  setFlexmlsClientFactory(async () => ({ callTool: async () => { throw Object.assign(new Error('Error POSTing to endpoint (HTTP 401): Unauthorized'), { code: 401 }); }, close: async () => {} }));
  const e = await callFlexmls('Bearer abc', 'ListingsMyListings', {});
  assert.equal(e.error, 'flexmls_token_expired');
  assert.ok(!JSON.stringify(e).includes('abc'));
  setFlexmlsClientFactory(async () => ({ callTool: async ({ name }) => ({ content: [{ type: 'text', text: JSON.stringify(name === 'ListingsListPhotos' ? [{ Id: 'p' }] : { total_entries: 1 }) }] }), close: async () => {} }));
  assert.deepEqual(await callFlexmls('abc', 'ListingsListPhotos', {}), [{ Id: 'p' }]);
  assert.deepEqual(await callFlexmls('abc', 'ListingsMyListings', {}), { total_entries: 1 });
  setFlexmlsClientFactory(null);
  assert.equal(parseToolResult({ isError: true, content: [{ type: 'text', text: 'bad filter' }] }).error, 'flexmls_tool_error');
});

// ------------------------------------------------------------- registration
test('tool registration: unique names, every realty tool maps to a realty REST route with a permission', () => {
  const names = MCP_TOOLS.map((t) => t.name);
  assert.equal(new Set(names).size, names.length, 'duplicate MCP tool name');
  const realty = Object.keys(REALTY_TOOLS);
  assert.equal(realty.length, 17);
  const listed = ['flexmls_search', 'flexmls_my_listings', 'flexmls_listing', 'flexmls_market_stats', 'flexmls_help', 'flexmls_share_link', 'flexmls_hot_sheet', 'realty_cma', 'realty_market_report', 'realty_listing_to_crm', 'realty_listing_post_draft'];
  for (const n of listed) assert.ok(names.includes(n), n);
  // Spark-only tools are off the MCP list (no Spark key, 2026-10-11) and unknown to toRestCall.
  const sparkOnly = realty.filter((n) => REALTY_TOOLS[n].needs === 'spark');
  assert.deepEqual(sparkOnly.sort(), ['flexmls_collections', 'flexmls_contacts', 'flexmls_messages', 'flexmls_reverse_prospecting', 'flexmls_roster', 'flexmls_saved_searches']);
  for (const n of sparkOnly) { assert.ok(!names.includes(n), n); assert.equal(toRestCall(n, {}), null, n); }
  const paths = new Set(Object.values(REALTY_ENDPOINTS).map(([m, p]) => `${m} ${p}`));
  for (const n of listed) {
    const rc = toRestCall(n, { project: 1 });
    assert.ok(paths.has(`${rc.method} ${rc.path}`), n);
    assert.equal(rc.body.project, 1);
    assert.ok(MCP_TOOLS.find((t) => t.name === n).inputSchema.properties.project, `${n} takes project`);
  }
  for (const [key, [, , permission]] of Object.entries(REALTY_ENDPOINTS)) assert.ok(['read', 'write'].includes(permission), key);
  assert.equal(REALTY_ENDPOINTS.listing_to_crm[2], 'write');
  assert.equal(MCP_TOOLS.find((t) => t.name === 'realty_listing_to_crm').annotations.readOnlyHint, false);
  assert.equal(MCP_TOOLS.find((t) => t.name === 'flexmls_share_link').annotations.readOnlyHint, false);
  assert.equal(toRestCall('whoami').path, '/api/v1/me', 'existing tools still route');
  assert.equal(toRestCall('no_such_tool'), null);
});
