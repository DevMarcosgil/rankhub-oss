// Realty workflows over the official FlexMLS MCP server. Pure: every function takes `call(tool, args)` (a FlexMLS
// MCP call bound to one token, see src/integrations/flexmls-mcp.js) so tests run on fakes with no network or DB.
// Numbers come from the MLS response only; a missing field is reported as missing, never filled in.
//
// Field names verified live against the Kentucky FlexMLS (2026-10-10):
//   close price  ClosePrice   (SemanticSearchListingMetadata "close price" -> standard field ClosePrice, Decimal)
//   close date   CloseDate    (search_type "date_fields" -> CloseDate, Date, Searchable)
//   statuses     Active, Coming Soon, Pending, Contingent, Closed, Expired, Withdrawn, Cancelled
//   types        A..H (A = Residential; PropertySubType "Single Family Residence")
// When a search using them is rejected, resolveCloseFields() asks SemanticSearchListingMetadata again.

export const VERIFIED_CLOSE_FIELDS = Object.freeze({ price: 'ClosePrice', date: 'CloseDate' });
export const ROW_SELECT = 'ListingId,ListingKey,UnparsedAddress,ListPrice,MlsStatus,BedsTotal,BathsTotal,BuildingAreaTotal';
export const DETAIL_SELECT = `${ROW_SELECT},City,StateOrProvince,PostalCode,PropertyType,PropertySubType,Latitude,Longitude,PublicRemarks,ClosePrice,CloseDate`;
const LOCATION_FIELDS = ['PostalCode', 'CountyOrParish', 'City'];

const isErr = (r) => !!(r && typeof r === 'object' && !Array.isArray(r) && r.error);
const num = (v) => { if (v === null || v === undefined || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const q1 = (s) => String(s).replace(/'/g, "\\'");
const clampLimit = (v, d = 10) => Math.min(25, Math.max(1, Number(v) || d));

// ------------------------------------------------------------------ statistics (pure)
export function quantile(sorted, p) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}
/** median, Q1, Q3 and IQR (linear interpolation between order statistics, R type 7). */
export function summarize(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return { n: 0, median: null, q1: null, q3: null, iqr: null, min: null, max: null };
  const r = (x) => Math.round(x * 100) / 100;
  const qa = quantile(v, 0.25), qb = quantile(v, 0.75);
  return { n: v.length, median: r(quantile(v, 0.5)), q1: r(qa), q3: r(qb), iqr: r(qb - qa), min: r(v[0]), max: r(v[v.length - 1]) };
}
export function haversineMiles(a, b) {
  if (![a?.lat, a?.lon, b?.lat, b?.lon].every((x) => Number.isFinite(x))) return null;
  const R = 3958.7613, rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)) * 100) / 100;
}

// ------------------------------------------------------------------ helpers over FlexMLS
export function rowOf(r) {
  const f = r?.StandardFields || {};
  return { ListingId: f.ListingId ?? null, ListingKey: f.ListingKey ?? r?.Id ?? null, UnparsedAddress: f.UnparsedAddress ?? null, ListPrice: num(f.ListPrice), MlsStatus: f.MlsStatus ?? null, BedsTotal: num(f.BedsTotal), BathsTotal: num(f.BathsTotal), BuildingAreaTotal: num(f.BuildingAreaTotal), FlexmlsLink: r?.FlexmlsLink ?? null };
}
const results = (r) => (Array.isArray(r?.results) ? r.results : []);

export async function semantic(call, user_query, search_type) {
  return call('SemanticSearchListingMetadata', search_type ? { user_query, search_type } : { user_query });
}

/** Every property type and status of this MLS (the address/MLS-number decomposition returns them all). */
export async function allTypesAndStatuses(call) {
  const m = await semantic(call, 'any listing by MLS number', 'address_or_listing_id');
  if (isErr(m)) return m;
  const d = m?.user_query_decomposed || {};
  return { property_type_codes: d.property_type?.length ? d.property_type : ['A'], status_values: d.mls_status?.length ? d.mls_status : ['Active', 'Pending', 'Closed'] };
}

/** Pick the location clause the semantic search matched and the user actually typed (zip > county > city). */
export function pickLocation(meta, text) {
  const t = String(text || '').toLowerCase();
  const found = [];
  for (const fields of Object.values(meta?.standard_fields || {})) {
    for (const field of LOCATION_FIELDS) {
      for (const m of fields?.[field]?.matched_fields || []) {
        const val = String(m.Value ?? m.Name ?? '');
        if (!val) continue;
        const re = new RegExp(`(^|[^a-z0-9])${val.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`);
        if (re.test(t)) found.push({ field, value: val, score: Number(m.rerank_score) || 0 });
      }
    }
  }
  if (!found.length) return null;
  const wantsCounty = /\bcounty\b/.test(t);
  const rank = (f) => (f.field === 'PostalCode' ? 3 : f.field === 'CountyOrParish' ? (wantsCounty ? 2.5 : 1) : 2);
  found.sort((a, b) => rank(b) - rank(a) || b.score - a.score);
  return { field: found[0].field, value: found[0].value };
}

const money = (s, unit) => { let n = Number(String(s).replace(/[$,]/g, '')); if (/^k$/i.test(unit || '')) n *= 1e3; if (/^m$/i.test(unit || '')) n *= 1e6; return Math.round(n); };
/** Price / beds / baths clauses parsed from plain English (operators per the FlexMLS tool description). */
export function numericClauses(text) {
  const t = String(text || '').toLowerCase();
  const out = [];
  const P = '\\$?([\\d][\\d,.]*)\\s*(k|m)?\\b';
  let m;
  if ((m = t.match(new RegExp(`between\\s+${P}\\s+and\\s+${P}`)))) out.push(`ListPrice Bt ${money(m[1], m[2])},${money(m[3], m[4])}`);
  else {
    if ((m = t.match(new RegExp(`(?:under|below|less than|cheaper than)\\s+${P}`)))) out.push(`ListPrice Lt ${money(m[1], m[2])}`);
    if ((m = t.match(new RegExp(`(?:at most|no more than|up to)\\s+${P}`)))) out.push(`ListPrice Le ${money(m[1], m[2])}`);
    if ((m = t.match(new RegExp(`(?:over|above|more than)\\s+${P}`)))) out.push(`ListPrice Gt ${money(m[1], m[2])}`);
    if ((m = t.match(new RegExp(`(?:at least)\\s+${P}(?!\\s*(?:bed|br|bath))`)))) out.push(`ListPrice Ge ${money(m[1], m[2])}`);
  }
  for (const [word, field] of [['(?:bed|bedroom|br)s?', 'BedsTotal'], ['(?:bath|bathroom|ba)s?', 'BathsTotal']]) {
    if ((m = t.match(new RegExp(`(at least\\s+)?(\\d+)\\s*(\\+|or more)?\\s*-?\\s*${word}\\b`)))) out.push(`${field} ${m[1] || m[3] ? 'Ge' : 'Eq'} ${Number(m[2])}`);
  }
  return out;
}

// ------------------------------------------------------------------ pass-through tools
export async function search(call, { query, limit, page, select, filter, property_type_codes, status_values } = {}) {
  const sel = Array.isArray(select) && select.length ? [...new Set(['ListingId', ...select])].join(',') : ROW_SELECT;
  let codes = property_type_codes, statuses = status_values, f = filter, decomposition = null;
  if (!(codes?.length && statuses?.length)) {
    if (!query) return { error: 'bad_request', message: 'Send query (plain English), or filter + property_type_codes + status_values.' };
    const meta = await semantic(call, query);
    if (isErr(meta)) return meta;
    decomposition = meta?.user_query_decomposed || null;
    codes = codes?.length ? codes : decomposition?.property_type || [];
    statuses = statuses?.length ? statuses : decomposition?.mls_status || [];
    if (f === undefined) {
      const loc = pickLocation(meta, query);
      f = [loc ? `${loc.field} Eq '${q1(loc.value)}'` : null, ...numericClauses(query)].filter(Boolean).join(' And ');
    }
  }
  const args = { property_type_codes: codes, status_values: statuses, _select: sel, _limit: clampLimit(limit), _page: Math.max(1, Number(page) || 1) };
  if (f) args._filter = f;
  const r = await call('ListingsListingSearch', args);
  if (isErr(r)) return { ...r, filter_used: args };
  const rows = results(r).map(rowOf);
  return { total: r.total_entries ?? rows.length, page: args._page, pages: r.total_pages ?? null, rows, filter_used: { _filter: args._filter || null, property_type_codes: codes, status_values: statuses }, decomposition, source: 'FlexMLS MCP ListingsListingSearch' };
}

export async function myListings(call, { limit, page } = {}) {
  const r = await call('ListingsMyListings', { _page: Math.max(1, Number(page) || 1), _limit: clampLimit(limit, 25), _select: ROW_SELECT });
  if (isErr(r)) return r;
  const rows = results(r).map(rowOf);
  return { total: r.total_entries ?? rows.length, rows, source: 'FlexMLS MCP ListingsMyListings' };
}

/** One listing by MLS number (ListingId) or street address, with the detail fields. */
export async function findListing(call, { mls_number, address, select = DETAIL_SELECT } = {}) {
  const all = await allTypesAndStatuses(call);
  if (isErr(all)) return all;
  let f;
  if (mls_number) { if (!/^[A-Za-z0-9-]{3,20}$/.test(String(mls_number))) return { error: 'bad_request', message: 'mls_number looks wrong.' }; f = `ListingId Eq '${q1(mls_number)}'`; }
  else if (address) f = `StreetAddress Eq '${q1(String(address).split(',')[0].trim())}'`;
  else return { error: 'bad_request', message: 'Send mls_number or address.' };
  const r = await call('ListingsListingSearch', { ...all, _filter: f, _select: select, _limit: 1, _page: 1 });
  if (isErr(r)) return r;
  const hit = results(r)[0];
  if (!hit) return { error: 'not_found', message: `No listing for ${mls_number ? `MLS ${mls_number}` : address}.` };
  return { raw: hit, fields: hit.StandardFields || {}, link: hit.FlexmlsLink || null, key: hit.StandardFields?.ListingKey || hit.Id };
}

export async function listing(call, { mls_number } = {}) {
  const l = await findListing(call, { mls_number });
  if (isErr(l)) return l;
  const photos = await call('ListingsListPhotos', { listing_key: l.key });
  const opens = await call('ListingsListOpenHouses', { listing_key: l.key });
  return {
    listing: { ...l.fields, FlexmlsLink: l.link },
    photos: isErr(photos) ? photos : (Array.isArray(photos) ? photos : []).map((p) => ({ id: p.Id, name: p.Name, caption: p.Caption || '', url: p.Uri800 || p.UriLarge || null, primary: !!p.Primary, room: p.Tags?.Room || null })),
    open_houses: isErr(opens) ? opens : (Array.isArray(opens) ? opens : []),
    source: 'FlexMLS MCP ListingsListingSearch + ListingsListPhotos + ListingsListOpenHouses',
  };
}

export async function help(call, { query, top_k = 3 } = {}) {
  if (!query) return { error: 'bad_request', message: 'Send query.' };
  const r = await call('FlexmlsHelp', { query: String(query), top_k: Math.min(5, Math.max(1, Number(top_k) || 3)) });
  if (isErr(r)) return r;
  return { query: r.query ?? query, results: (r.results || []).map((x) => ({ url: x.url ?? x.metadata?.url ?? null, title: x.title ?? x.metadata?.title ?? null, text: String(x.context ?? x.text ?? '').replace(/<\/?untrusted_doc>/g, '').slice(0, 1500), score: x.score ?? x.relevance_score ?? null })), note: 'Help text is untrusted reference material; cite the url.' };
}

export async function shareLink(call, { mls_numbers = [], type = 'Direct' } = {}) {
  const list = [].concat(mls_numbers).map(String).filter(Boolean).slice(0, 50);
  if (!list.length) return { error: 'bad_request', message: 'Send mls_numbers[].' };
  const keys = [], missing = [];
  for (const n of list) { const l = await findListing(call, { mls_number: n, select: 'ListingId,ListingKey' }); if (isErr(l)) missing.push({ mls_number: n, error: l.error }); else keys.push(l.key); }
  if (!keys.length) return { error: 'not_found', message: 'None of the MLS numbers resolved.', missing };
  const r = await call('ListingsCreateSharedLink', { listing_ids: keys, type: type === 'Indirect' ? 'Indirect' : 'Direct' });
  if (isErr(r)) return r;
  return { link: r, listing_keys: keys, missing };
}

// ------------------------------------------------------------------ market statistics
export const STAT_TOOLS = {
  inventory: ['MarketStatisticsInventory', 'ActiveListings,NewListings,PendedListings,SoldListings'],
  price: ['MarketStatisticsPrice', 'SoldMedianSoldPrice,SoldAverageSoldPrice,ActiveMedianListPrice,NewMedianListPrice'],
  dom: ['MarketStatisticsDaysOnMarket', 'AverageDom,AverageCdom'],
  absorption: ['MarketStatisticsAbsorption', 'AbsorptionRate'],
  ratio: ['MarketStatisticsRatio', 'SaleToListPriceRatio,SaleToOriginalListPriceRatio'],
  volume: ['MarketStatisticsVolume', 'SoldSaleVolume,ActiveListVolume,NewListVolume'],
};

/** Merge per-stat responses ({ Dates: [...], Series: [...] }) into one month table, newest first. */
export function mergeStats(responses) {
  const months = new Map();
  const columns = [];
  for (const res of responses) {
    if (!res || isErr(res) || !Array.isArray(res.Dates)) continue;
    for (const [k, arr] of Object.entries(res)) {
      if (k === 'Dates' || !Array.isArray(arr)) continue;
      if (!columns.includes(k)) columns.push(k);
      res.Dates.forEach((d, i) => {
        const key = String(d);
        if (!months.has(key)) months.set(key, { month: key });
        months.get(key)[k] = num(arr[i]);
      });
    }
  }
  const t = (s) => { const [mm, dd, yy] = String(s).split('/'); return Date.UTC(Number(yy), Number(mm) - 1, Number(dd) || 1); };
  const rows = [...months.values()].sort((a, b) => t(b.month) - t(a.month)).map((r) => { const o = { month: r.month }; for (const c of columns) o[c] = r[c] ?? null; return o; });
  return { columns: ['month', ...columns], rows };
}

export async function resolveMarket(call, { location, property_type }) {
  if (!location) return { error: 'bad_request', message: 'Send location (city, zip or county).' };
  const text = `${property_type && !/^[A-Z]$/.test(property_type) ? property_type : 'homes'} in ${location}`;
  const meta = await semantic(call, text);
  if (isErr(meta)) return meta;
  const loc = pickLocation(meta, String(location));
  if (!loc) return { error: 'location_not_found', message: `FlexMLS metadata has no city, zip or county matching "${location}".` };
  const code = /^[A-Z]$/.test(String(property_type || '')) ? property_type : meta?.user_query_decomposed?.property_type?.[0] || 'A';
  return { LocationField: loc.field, LocationValue: loc.value, PropertyTypeCode: code };
}

export async function marketStats(call, { location, property_type, stats, report_date } = {}) {
  const want = (Array.isArray(stats) && stats.length ? stats : Object.keys(STAT_TOOLS)).filter((s) => STAT_TOOLS[s]);
  if (!want.length) return { error: 'bad_request', message: `stats must be a subset of ${Object.keys(STAT_TOOLS).join(', ')}.` };
  if (report_date && !/^\d{1,2}\/\d{4}$/.test(String(report_date))) return { error: 'bad_request', message: 'report_date is MM/YYYY.' };
  const m = await resolveMarket(call, { location, property_type });
  if (isErr(m)) return m;
  const responses = [], errors = [];
  for (const s of want) {
    const [tool, Options] = STAT_TOOLS[s];
    const r = await call(tool, { ...m, Options, ...(report_date ? { ReportDate: String(report_date) } : {}) });
    if (isErr(r)) errors.push({ stat: s, ...r }); else responses.push(r);
  }
  if (!responses.length && errors.length) return { error: errors[0].error, message: errors[0].message, errors };
  return { market: m, stats: want, table: mergeStats(responses), errors, source: 'FlexMLS MCP MarketStatistics*' };
}

const usd = (n) => (n == null ? null : `$${Math.round(n).toLocaleString('en-US')}`);
/** Three plain lines from the newest month of the table; a value FlexMLS did not report says so. */
export function reportSummary(table) {
  const rows = table?.rows || [];
  if (!rows.length) return ['FlexMLS returned no monthly statistics for this market.'];
  const latest = rows[0], oldest = rows[rows.length - 1];
  const v = (k, f = (x) => x) => (latest[k] == null ? 'not reported' : f(latest[k]));
  const lines = [];
  if (latest.SoldMedianSoldPrice != null && oldest.SoldMedianSoldPrice != null && rows.length > 1) {
    const ch = ((latest.SoldMedianSoldPrice - oldest.SoldMedianSoldPrice) / oldest.SoldMedianSoldPrice) * 100;
    lines.push(`Median sold price ${latest.month}: ${usd(latest.SoldMedianSoldPrice)}; ${oldest.month}: ${usd(oldest.SoldMedianSoldPrice)} (${ch >= 0 ? '+' : ''}${ch.toFixed(1)}%).`);
  } else lines.push(`Median sold price ${latest.month}: ${v('SoldMedianSoldPrice', usd)}.`);
  lines.push(`${latest.month}: active listings ${v('ActiveListings')}, new ${v('NewListings')}, pended ${v('PendedListings')}, sold ${v('SoldListings')}; absorption rate ${v('AbsorptionRate')}.`);
  lines.push(`${latest.month}: average days on market ${v('AverageDom')}; sale-to-list price ratio ${v('SaleToListPriceRatio')}.`);
  return lines;
}

export async function marketReport(call, { location, property_type, report_date } = {}) {
  const r = await marketStats(call, { location, property_type, report_date, stats: ['inventory', 'price', 'dom', 'absorption', 'ratio'] });
  if (isErr(r)) return r;
  const pick = (cols) => ({ columns: ['month', ...cols], rows: r.table.rows.map((row) => Object.fromEntries([['month', row.month], ...cols.map((c) => [c, row[c] ?? null])])) });
  return {
    market: r.market,
    tables: [
      { key: 'inventory', title: 'Inventory', ...pick(['ActiveListings', 'NewListings', 'PendedListings', 'SoldListings']) },
      { key: 'price', title: 'Prices', ...pick(['SoldMedianSoldPrice', 'SoldAverageSoldPrice', 'ActiveMedianListPrice', 'NewMedianListPrice']) },
      { key: 'dom', title: 'Days on market', ...pick(['AverageDom', 'AverageCdom']) },
      { key: 'absorption', title: 'Absorption', ...pick(['AbsorptionRate']) },
      { key: 'ratio', title: 'Sale-to-list ratio', ...pick(['SaleToListPriceRatio', 'SaleToOriginalListPriceRatio']) },
    ],
    summary: reportSummary(r.table),
    errors: r.errors,
    source: r.source,
  };
}

// ------------------------------------------------------------------ CMA
/** Close price/date field names: the verified pair, or what SemanticSearchListingMetadata says now. */
export async function resolveCloseFields(call) {
  const out = { ...VERIFIED_CLOSE_FIELDS, verified: true };
  const p = await semantic(call, 'close price sold price');
  const d = await semantic(call, 'close date', 'date_fields');
  const priceKeys = Object.values(p?.standard_fields || {}).flatMap((o) => Object.entries(o || {})).filter(([k, v]) => /close/i.test(k) && /price/i.test(k) && v?.Searchable !== false).map(([k]) => k);
  const dateKeys = Object.entries(d || {}).filter(([k, v]) => /close/i.test(k) && v?.Type === 'Date' && v?.Searchable !== false).map(([k]) => k);
  if (priceKeys[0]) out.price = priceKeys[0];
  if (dateKeys[0]) out.date = dateKeys[0];
  out.verified = false;
  return out;
}

/** Comps table + $/sqft summary + implied range from a list of closed listings (pure). */
export function cmaMath(subject, comps, fields = VERIFIED_CLOSE_FIELDS) {
  const sLoc = { lat: num(subject.Latitude), lon: num(subject.Longitude) };
  const rows = comps.map((c) => {
    const f = c.StandardFields || c;
    const price = num(f[fields.price]), sqft = num(f.BuildingAreaTotal);
    const ppsf = price != null && sqft ? Math.round((price / sqft) * 100) / 100 : null;
    return {
      ListingId: f.ListingId ?? null, address: f.UnparsedAddress ?? null, close_price: price, close_date: f[fields.date] ?? null,
      beds: num(f.BedsTotal), baths: num(f.BathsTotal), sqft, price_per_sqft: ppsf,
      distance_miles: haversineMiles(sLoc, { lat: num(f.Latitude), lon: num(f.Longitude) }), FlexmlsLink: c.FlexmlsLink ?? null,
      missing: [price == null && 'close_price', !sqft && 'sqft'].filter(Boolean),
    };
  });
  const s = summarize(rows.map((r) => r.price_per_sqft).filter((x) => x != null));
  const sqft = num(subject.BuildingAreaTotal);
  const implied = sqft && s.n ? { low: Math.round(sqft * s.q1), mid: Math.round(sqft * s.median), high: Math.round(sqft * s.q3), basis: 'subject sqft x Q1 / median / Q3 of comp $/sqft' } : null;
  const notes = [];
  if (!sqft) notes.push('Subject has no BuildingAreaTotal in the MLS, so no implied range.');
  if (!s.n) notes.push('No comp has both a close price and square footage, so no $/sqft statistics.');
  if (rows.some((r) => r.missing.length)) notes.push(`${rows.filter((r) => r.missing.length).length} comp(s) lack close price or sqft and are left out of $/sqft.`);
  if (s.n && s.n < 3) notes.push(`Only ${s.n} comp(s) with $/sqft: too few for a reliable range.`);
  return { rows, price_per_sqft: s, implied_range: implied, notes, adjustments: 'none (no adjustments are made; raw MLS figures only)' };
}

export function compFilter({ key, radius, months, beds, sqft, fields = VERIFIED_CLOSE_FIELDS, excludeId }) {
  const parts = [`Location Eq radius('${q1(key)}',${radius})`, `${fields.date} Ge months(-${months})`];
  if (beds != null) parts.push(`BedsTotal Ge ${Math.max(0, beds - 1)}`, `BedsTotal Le ${beds + 1}`);
  if (sqft) parts.push(`BuildingAreaTotal Ge ${Math.round(sqft * 0.75)}`, `BuildingAreaTotal Le ${Math.round(sqft * 1.25)}`);
  if (excludeId) parts.push(`ListingId Ne '${q1(excludeId)}'`);
  return parts.join(' And ');
}

export async function cma(call, { mls_number, address, radius_miles = 1, months = 6, max_comps = 10 } = {}) {
  const radius = Math.min(25, Math.max(0.1, Number(radius_miles) || 1));
  const m = Math.min(36, Math.max(1, Math.round(Number(months) || 6)));
  const limit = clampLimit(max_comps, 10);
  const subj = await findListing(call, { mls_number, address, select: `${DETAIL_SELECT}` });
  if (isErr(subj)) return subj;
  const s = subj.fields;
  const beds = num(s.BedsTotal), sqft = num(s.BuildingAreaTotal);
  let fields = { ...VERIFIED_CLOSE_FIELDS, verified: true };
  const run = (flds) => call('ListingsListingSearch', {
    property_type_codes: [s.PropertyType || 'A'], status_values: ['Closed'],
    _filter: compFilter({ key: subj.key, radius, months: m, beds, sqft, fields: flds, excludeId: s.ListingId }),
    _select: `ListingId,UnparsedAddress,${flds.price},${flds.date},BedsTotal,BathsTotal,BuildingAreaTotal,Latitude,Longitude`,
    _orderby: `-${flds.date}`, _limit: limit, _page: 1,
  });
  let r = await run(fields);
  if (isErr(r) && /close|field/i.test(String(r.message))) { fields = await resolveCloseFields(call); r = await run(fields); }
  if (isErr(r)) return r;
  const comps = results(r);
  const math = cmaMath(s, comps, fields);
  const criteria = { radius_miles: radius, months: m, property_type: s.PropertyType || null, status: 'Closed', beds: beds == null ? 'any (subject beds missing)' : `${Math.max(0, beds - 1)}-${beds + 1}`, sqft: sqft ? `${Math.round(sqft * 0.75)}-${Math.round(sqft * 1.25)}` : 'any (subject sqft missing)' };
  const total = r.total_entries ?? comps.length;
  if (total > comps.length) math.notes.push(`${total} closed sales matched; statistics use the ${comps.length} most recent (max_comps, up to 25).`);
  if (!comps.length) math.notes.unshift(`No closed ${s.PropertyType || ''} sale within ${radius} mi in the last ${m} months matched beds and sqft. Widen radius_miles or months.`.replace('  ', ' '));
  return {
    subject: { ListingId: s.ListingId, address: s.UnparsedAddress, status: s.MlsStatus, list_price: num(s.ListPrice), beds, baths: num(s.BathsTotal), sqft, property_type: s.PropertyType, sub_type: s.PropertySubType ?? null, FlexmlsLink: subj.link },
    criteria, close_fields: fields, comps_total: r.total_entries ?? comps.length, ...math,
    source: 'FlexMLS MCP ListingsListingSearch (radius around the subject ListingKey)',
  };
}

// ------------------------------------------------------------------ hot sheet (official MCP fallback)
export async function hotSheetViaMcp(call, { days = 1, location, limit, page } = {}) {
  const n = Math.min(30, Math.max(1, Number(days) || 1));
  const all = await allTypesAndStatuses(call);
  if (isErr(all)) return all;
  let locClause = null, market = null;
  if (location) {
    const mk = await resolveMarket(call, { location });
    if (isErr(mk)) return mk;
    market = mk;
    locClause = `${mk.LocationField} Eq '${q1(mk.LocationValue)}'`;
  }
  const _filter = [`ModificationTimestamp Ge days(-${n})`, locClause].filter(Boolean).join(' And ');
  const r = await call('ListingsListingSearch', { ...all, _filter, _select: `${ROW_SELECT},ModificationTimestamp`, _orderby: '-ModificationTimestamp', _limit: clampLimit(limit, 25), _page: Math.max(1, Number(page) || 1) });
  if (isErr(r)) return r;
  const rows = results(r).map((x) => ({ ...rowOf(x), ModificationTimestamp: x.StandardFields?.ModificationTimestamp ?? null }));
  return { via: 'flexmls_mcp', days: n, market, total: r.total_entries ?? rows.length, rows, filter_used: _filter, note: 'Listings modified in the window (any change). Per-event types (new, price change, back on market) need Spark listing history.' };
}

// ------------------------------------------------------------------ social draft
const FEATURES = [
  [/in-?ground pool/i, () => 'In-ground pool'], [/\bpool\b/i, () => 'Pool'],
  [/(\w+)[- ]car garage/i, (m) => `${m[1].replace(/^three$/i, '3').replace(/^two$/i, '2').replace(/^four$/i, '4').replace(/^one$/i, '1')}-car garage`],
  [/finished basement/i, () => 'Finished basement'], [/\bbasement\b/i, () => 'Basement'],
  [/hardwood/i, () => 'Hardwood floors'], [/([\d.]+)\s*\+\/-\s*acres?|([\d.]+)\s*acres?/i, (m) => `${m[1] || m[2]}${m[1] ? '+/-' : ''} acres`],
  [/gated (?:driveway|entry|entrance)/i, (m) => `Gated ${m[0].split(' ')[1].toLowerCase()}`], [/fireplace/i, () => 'Fireplace'],
  [/(?:covered |screened )?(?:porch|deck|patio)/i, (m) => m[0][0].toUpperCase() + m[0].slice(1).toLowerCase()], [/updated kitchen|oversized kitchen|large kitchen/i, (m) => m[0][0].toUpperCase() + m[0].slice(1).toLowerCase()],
  [/all-brick|all brick/i, () => 'All-brick construction'],
];
const BLOCKED = /\b(damn|hell|god|church|bless(?:ed)?|pray|heaven|christian|democrat|republican|trump|biden|sexy|hot deal)\b/i;
/** Highlights found verbatim (by pattern) in the listing remarks; nothing is added that the remarks do not say. */
export function featuresFrom(remarks, max = 4) {
  const out = [];
  for (const [re, label] of FEATURES) {
    const m = String(remarks || '').match(re);
    if (!m) continue;
    const l = label(m);
    if (l === 'Pool' && out.includes('In-ground pool')) continue;
    if (l === 'Basement' && out.includes('Finished basement')) continue;
    if (!out.includes(l)) out.push(l);
    if (out.length >= max) break;
  }
  return out;
}
const STATUS_LEAD = { Active: 'For sale', 'Coming Soon': 'Coming soon', Pending: 'Under contract', Contingent: 'Under contract', Closed: 'Sold' };

export function captionFrom(f, link) {
  const area = String(f.UnparsedAddress || '').split(',').slice(1).map((s) => s.trim()).filter(Boolean);
  const city = f.City || area[0] || null;
  const st = f.StateOrProvince || (area[1] || '').split(' ')[0] || null;
  const beds = num(f.BedsTotal), baths = num(f.BathsTotal), sqft = num(f.BuildingAreaTotal), price = num(f.ListPrice);
  const missing = [beds == null && 'beds', baths == null && 'baths', !sqft && 'sqft', price == null && 'price', !city && 'city'].filter(Boolean);
  const feats = featuresFrom(f.PublicRemarks);
  const spec = [beds != null && `${beds} bed`, baths != null && `${baths} bath`, sqft && `${Math.round(sqft).toLocaleString('en-US')} sq ft`].filter(Boolean).join(' | ');
  const lines = [
    `${STATUS_LEAD[f.MlsStatus] || 'Listing'}${city ? ` in ${city}${st ? `, ${st}` : ''}` : ''}${price != null ? ` - ${usd(price)}` : ''}`,
    spec || null,
    feats.length ? `Highlights: ${feats.join(', ')}.` : null,
    'Message Acme Property Group for details or a showing.',
  ].filter(Boolean);
  const caption = lines.join('\n');
  return { caption, features: feats, missing, brand_check: BLOCKED.test(caption) ? 'blocked_word_found' : 'clean' };
}

export async function postDraft(call, { mls_number } = {}) {
  const l = await listing(call, { mls_number });
  if (isErr(l)) return l;
  const c = captionFrom(l.listing, l.listing.FlexmlsLink);
  const photos = Array.isArray(l.photos) ? [...l.photos].sort((a, b) => Number(b.primary) - Number(a.primary)).slice(0, 5).map((p) => p.url).filter(Boolean) : [];
  return {
    draft: true, published: false, mls_number: String(mls_number), caption: c.caption, photos, features_from_remarks: c.features, missing_fields: c.missing, brand_check: c.brand_check,
    review: 'Draft only. Facts are MLS fields; highlights are matched in the listing remarks. Add the brokerage name your MLS/state advertising rules require, then post through Social (publish gate).',
  };
}
