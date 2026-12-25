// Only the official Spark RESO replication service. No MCP keys, user URLs, raw filters or redirects.
// See https://sparkplatform.com/docs/reso/reso_replication for count and ListingKey pagination.
import { SPARK_UA } from '../integrations/spark.js';
import { fail } from '../crm/store.js';
import { columns, licenseInputs, listingHash, normalizeListings, utcToday } from './realty-import.js';

export const realtyNetwork = { fetch: (...args) => globalThis.fetch(...args) };
export const sparkEnabled = () => process.env.REALTY_SPARK_REPLICATION === '1';
const endpoint = 'https://replication.sparkapi.com/Reso/OData/Property';
const pageSize = 250;
const maxPages = 20;
const maxBytes = 10 * 1024 * 1024;
const fields = ['ListingKey', 'PropertyType', 'StandardStatus', 'ListingContractDate', 'CloseDate',
  'DaysOnMarket', 'ListPrice', 'ClosePrice', 'PostalCode', 'InternetEntireListingDisplayYN'];
const invalid = () => fail(409, 'Spark returned an incomplete or inconsistent snapshot. Check the replication scope and permissions before retrying.');
const restricted = new Set(['Withdrawn', 'Expired', 'Canceled', 'Cancelled', 'Coming Soon', 'Active Under Contract', 'Hold', 'Delete', 'Deleted']);

export function authorizeSnapshot(body) {
  if (!sparkEnabled()) fail(403, 'Spark replication is disabled.');
  if (body.confirm !== '1') fail(400, 'Approve the scope, charges and removal of missing listings.');
  const grant = licenseInputs({ ...body, asOf: utcToday() });
  if (typeof body.zipCodes !== 'string' || body.zipCodes.length > 100) fail(400, 'Enter up to ten ZIP codes.');
  const zips = body.zipCodes.split(',').map(z => z.trim()).sort();
  if (zips.length > 10 || new Set(zips).size !== zips.length || zips.some(z => !/^\d{5}$/.test(z))) fail(400, 'Use one to ten distinct five-digit ZIP codes separated by commas.');
  const from = grant.asOf.slice(0, 7).split('-').map(Number);
  const earliest = new Date(Date.UTC(from[0] - 2, from[1] - 1, 1)).toISOString().slice(0, 10);
  return { ...grant, zips, earliest };
}

// Only take the provider's continuation key. Rebuild the URL using our own endpoint,
// field list and geography even when the next link omits those parameters.
function cursor(link, query, lastKey) {
  if (typeof link !== 'string' || link.length > 5000) invalid();
  let url;
  try { url = new URL(link); } catch { invalid(); }
  if (url.origin + url.pathname !== endpoint || url.username || url.password || url.hash) invalid();
  for (const [k, v] of url.searchParams) {
    if (url.searchParams.getAll(k).length !== 1 || (k !== '$skiptoken' && query[k] !== v)) invalid();
  }
  const key = url.searchParams.get('$skiptoken');
  if (!key || key !== lastKey) invalid();
  return key;
}

async function readPage(url, token, budget, signal) {
  try {
    const response = await realtyNetwork.fetch(url, {
      method: 'GET', redirect: 'error', signal, headers: {
        Authorization: 'Bearer ' + token, 'X-SparkApi-User-Agent': SPARK_UA, Accept: 'application/json'
      }
    });
    if (!response.ok || response.status !== 200 || response.redirected) {
      await response.body?.cancel();
      if ([401, 403].includes(response.status)) fail(409, 'Spark rejected access. Check replication permission and the project connection.');
      if (response.status === 429) fail(429, 'Spark is rate limiting requests. Wait before trying again.');
      fail(502, 'Spark could not complete this request.');
    }
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      budget.used += value.length;
      if (size > 2 * 1024 * 1024 || budget.used > maxBytes) {
        await reader.cancel();
        fail(409, 'Spark exceeded the download limit. Use a smaller licensed territory.');
      }
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch (e) {
    if (e.crm) throw e;
    fail(502, 'Spark did not return a complete response in time. Check the connection and retry.');
  }
}

function text(value) {
  if (value == null) return '';
  if (!['number', 'string'].includes(typeof value)) invalid();
  return String(value);
}
function price(value) {
  return text(value).replace(/(\.\d{2})0+$/, '$1');
}
function toCells(record, grant) {
  if (record['@removed'] || record.MlgCanView === false || record.InternetEntireListingDisplayYN === false ||
    restricted.has(record.StandardStatus)) return null;
  if (record.InternetEntireListingDisplayYN !== true || ('MlgCanView' in record && record.MlgCanView !== true) ||
    record.PropertyType !== 'Residential' || !grant.zips.includes(record.PostalCode) ||
    !['Active', 'Pending', 'Closed'].includes(record.StandardStatus)) invalid();
  const closed = record.StandardStatus === 'Closed';
  if (closed && text(record.CloseDate) < grant.earliest) invalid();
  return [record.ListingKey, record.StandardStatus, text(record.ListingContractDate), closed ? text(record.CloseDate) : '',
  text(record.DaysOnMarket), price(record.ListPrice), closed ? price(record.ClosePrice) : '', record.PostalCode, '', '', '',
  ...columns.slice(-4).map(k => grant.names ? text(record[k]) : '')];
}

export async function sparkSnapshot(scope, grant, token, holds) {
  const select = grant.names ? [...fields, ...columns.slice(-4)] : fields;
  const area = grant.zips.map(zip => "PostalCode eq '" + zip + "'").join(' or ');
  const query = {
    $filter: "PropertyType eq 'Residential' and (" + area + ") and InternetEntireListingDisplayYN eq true and " +
      "(StandardStatus eq 'Active' or StandardStatus eq 'Pending' or (StandardStatus eq 'Closed' and CloseDate ge " + grant.earliest + "))",
    $select: select.join(','), $count: 'true', $top: String(pageSize)
  };
  const seen = new Set(), records = [], budget = { used: 0 };
  const deadline = AbortSignal.timeout(30000);
  let total = null, step = null, pages = 0;
  do {
    if (++pages > maxPages || !sparkEnabled() || deadline.aborted || grant.expiresOn < utcToday()) invalid();
    const params = new URLSearchParams({ ...query, ...(step ? { $skiptoken: step } : {}) });
    const page = await readPage(endpoint + '?' + params, token, budget, AbortSignal.any([deadline, AbortSignal.timeout(10000)]));
    if (!Array.isArray(page?.value) || page.value.length > pageSize || page.error || '@odata.deltaLink' in page) invalid();
    const count = page['@odata.count'];
    if (pages === 1) {
      if (!Number.isSafeInteger(count) || count < 0) invalid();
      if (count > maxPages * pageSize) fail(409, 'Over 5,000 records. Reduce the licensed ZIP scope before importing.');
      total = count;
    } else if (count != null && count !== total && count !== total - seen.size) invalid();
    for (const row of page.value) {
      if (typeof row?.ListingKey !== 'string') invalid();
      const hash = listingHash(scope, row.ListingKey);
      if (seen.has(hash)) invalid();
      seen.add(hash);
      if (holds.has(hash)) continue;
      const cells = toCells(row, grant);
      if (cells) records.push(cells);
    }
    if (seen.size > total) invalid();
    const link = page['@odata.nextLink'];
    step = link == null ? null : cursor(link, query, page.value.at(-1)?.ListingKey);
    if ((step && seen.size >= total) || (!step && seen.size !== total)) invalid();
  } while (step);
  const parsed = normalizeListings(scope, grant, columns, records);
  return { ...parsed, pages, excluded: seen.size - records.length };
}
