// Realty / FlexMLS tool table, shared by the REST routes (src/api/realty.js) and the MCP tool list
// (src/api/mcp-tools.js, block "realty-flexmls"). Pure: no DB or app imports, so the stdio proxy and tests can load it.
// Each MCP tool = one REST call under /api/v1/realty. flexmls_* pass through FlexMLS; realty_* are workflows.
// needs: flexmls = FlexMLS MCP token (Settings > Connections > FlexMLS); spark = Spark API key (Connections > Spark).

const S = { type: 'string' };
const I = { type: 'integer' };
const PROJECT = { project: { type: 'integer', description: 'RankHub project id whose FlexMLS/Spark connection to use. Default: the first project.' } };
const PAGE = { limit: { type: 'integer', description: 'Rows per page (max 25).' }, page: I };
const READ = { readOnlyHint: true, openWorldHint: true };
const WRITE_EXT = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

// key -> [method, path, permission, needs, mcpName, description, props, required, annotations]
export const REALTY_ENDPOINTS = {
  search: ['POST', '/api/v1/realty/flexmls/search', 'read', 'flexmls', 'flexmls_search', 'Search MLS listings in plain English ("active single family homes in Richmond KY under 300000"). The server runs FlexMLS SemanticSearchListingMetadata first and builds the filter; or pass filter + property_type_codes + status_values directly. Rows: ListingId, UnparsedAddress, ListPrice, MlsStatus, BedsTotal, BathsTotal, BuildingAreaTotal, FlexmlsLink, plus filter_used.', { query: S, ...PAGE, select: { type: 'array', items: S, description: 'Extra standard fields; custom fields as "Group"."Field".' }, filter: { type: 'string', description: 'Raw FlexMLS _filter (never PropertyType or MlsStatus).' }, property_type_codes: { type: 'array', items: S }, status_values: { type: 'array', items: S } }, [], READ],
  my_listings: ['POST', '/api/v1/realty/flexmls/my-listings', 'read', 'flexmls', 'flexmls_my_listings', 'The connected agent\'s own MLS listings.', { ...PAGE }, [], READ],
  listing: ['POST', '/api/v1/realty/flexmls/listing', 'read', 'flexmls', 'flexmls_listing', 'One listing by MLS number: detail fields, photo list (800px URLs) and upcoming open houses.', { mls_number: S }, ['mls_number'], READ],
  market_stats: ['POST', '/api/v1/realty/flexmls/market-stats', 'read', 'flexmls', 'flexmls_market_stats', 'FlexMLS market statistics for a city, zip or county as one merged 12-month table. stats: any of inventory, price, dom, absorption, ratio, volume (default all). Location is resolved through SemanticSearchListingMetadata.', { location: S, property_type: { type: 'string', description: 'A property type code (A = residential) or words (condo, land).' }, stats: { type: 'array', items: { type: 'string', enum: ['inventory', 'price', 'dom', 'absorption', 'ratio', 'volume'] } }, report_date: { type: 'string', description: 'MM/YYYY newest month of the 12.' } }, ['location'], READ],
  help: ['POST', '/api/v1/realty/flexmls/help', 'read', 'flexmls', 'flexmls_help', 'Search the FlexMLS help documentation; each result carries its help article url.', { query: S, top_k: {type:'integer',minimum:1,maximum:5} }, ['query'], READ],
  share_link: ['POST', '/api/v1/realty/flexmls/share-link', 'write', 'flexmls', 'flexmls_share_link', 'Create a public FlexMLS shared link (permalink) for listings to send a client. Requires explicit approval with confirm=true.', { confirm:{type:'boolean',const:true}, mls_numbers: { type: 'array', items: S, minItems:1, maxItems:50 }, type: { type: 'string', enum: ['Direct', 'Indirect'] } }, ['mls_numbers','confirm'], WRITE_EXT],
  hot_sheet: ['POST', '/api/v1/realty/flexmls/hot-sheet', 'read', 'flexmls|spark', 'flexmls_hot_sheet', 'Listings changed in the last N days (hot sheet). Uses Spark when a key is saved; otherwise the official FlexMLS MCP search on ModificationTimestamp Ge days(-N), optionally limited to a city/zip/county.', { days: I, location: S, ...PAGE }, [], READ],
  contacts: ['POST', '/api/v1/realty/flexmls/contacts', 'read', 'spark', 'flexmls_contacts', 'FlexMLS contacts (Spark /contacts). Needs a Spark key.', { id: S, filter: S, ...PAGE }, [], READ],
  saved_searches: ['POST', '/api/v1/realty/flexmls/saved-searches', 'read', 'spark', 'flexmls_saved_searches', 'Saved searches, yours or one contact\'s (Spark /savedsearches). Needs a Spark key.', { contact_id: S, ...PAGE }, [], READ],
  collections: ['POST', '/api/v1/realty/flexmls/collections', 'read', 'spark', 'flexmls_collections', 'Listing collections = listing carts (Spark /listingcarts). Needs a Spark key.', { id: S, ...PAGE }, [], READ],
  messages: ['POST', '/api/v1/realty/flexmls/messages', 'read', 'spark', 'flexmls_messages', 'FlexMLS messages or notifications (Spark legacy /messages, /notifications; not in today\'s Spark service list, Spark\'s answer is returned as is). Needs a Spark key.', { kind: { type: 'string', enum: ['messages', 'notifications'] }, ...PAGE }, [], READ],
  reverse_prospecting: ['POST', '/api/v1/realty/flexmls/reverse-prospecting', 'read', 'spark', 'flexmls_reverse_prospecting', 'Which contacts\' saved searches match a listing (Spark only; capped at 25 searches).', { mls_number: S }, ['mls_number'], READ],
  roster: ['POST', '/api/v1/realty/flexmls/roster', 'read', 'spark', 'flexmls_roster', 'MLS member roster (Spark /accounts/roster), one office (office_id) or me=true. Needs a Spark key.', { office_id: S, me: { type: 'boolean' }, ...PAGE }, [], READ],
  cma: ['POST', '/api/v1/realty/cma', 'read', 'flexmls', 'realty_cma', 'CMA from MLS data: the subject (mls_number or street address) and Closed sales within radius_miles (default 1) in the last months (default 6), same property type, beds +/-1, sqft +/-25%. Returns the comps table, median and IQR of $/sqft, and the implied range = subject sqft x Q1/median/Q3. No adjustments; missing fields are named.', { mls_number: S, address: S, radius_miles: { type: 'number' }, months: I, max_comps: I }, [], READ],
  market_report: ['POST', '/api/v1/realty/market-report', 'read', 'flexmls', 'realty_market_report', '12-month market report for a city/zip/county: inventory, median price, days on market, absorption and sale-to-list ratio tables plus a 3-line summary computed from them.', { location: S, property_type: S, report_date: S }, ['location'], READ],
  listing_to_crm: ['POST', '/api/v1/realty/listing-to-crm', 'write', 'flexmls', 'realty_listing_to_crm', 'Upsert a seller or buyer contact in the RankHub CRM for an MLS listing: tag mls-<number> and a note with address, price, status and FlexmlsLink. Write: needs confirm=true.', { mls_number: S, contact: { type: 'object', properties: { name: S, email: S, phone: S }, additionalProperties: false }, role: { type: 'string', enum: ['seller', 'buyer'] }, confirm: { type: 'boolean',const:true } }, ['mls_number', 'contact', 'role','confirm'], { readOnlyHint: false, destructiveHint: false, openWorldHint: false }],
  post_draft: ['POST', '/api/v1/realty/post-draft', 'read', 'flexmls', 'realty_listing_post_draft', 'Draft a social caption and pick the first 5 photo URLs for a listing, from MLS facts only (area, beds, baths, sqft, price, highlights matched in the remarks). Never publishes.', { mls_number: S }, ['mls_number'], READ],
};

export const REALTY_TOOLS = Object.fromEntries(Object.entries(REALTY_ENDPOINTS).map(([key, [method, path, , needs, name, description, props, required, annotations]]) => [name, {
  key, needs, description: `${description} [needs: ${needs.replace('|', ' or ')}]`,
  inputSchema: { type: 'object', properties: { ...props, ...PROJECT }, required, additionalProperties: false },
  annotations,
  rest: (args = {}) => ({ method, path, body: { ...args } }),
}]));

// Spark-only tools stay off the MCP list: no Spark key exists or can be had (Marcos, 2026-10-11). Their REST routes and
// src/integrations/spark.js stay, dormant; set REALTY_SPARK_TOOLS=1 to list them again once a key exists.
const listed = ([, t]) => t.needs !== 'spark' || process.env.REALTY_SPARK_TOOLS === '1';
/** MCP tool entries in the shape MCP_TOOLS uses. */
export const REALTY_MCP_TOOLS = Object.entries(REALTY_TOOLS).filter(listed).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations }));
/** MCP tool name -> REST call, or null when not a listed realty tool. */
export function realtyRestCall(name, args) { return Object.hasOwn(REALTY_TOOLS,name) && listed([name, REALTY_TOOLS[name]]) ? REALTY_TOOLS[name].rest(args) : null; }
