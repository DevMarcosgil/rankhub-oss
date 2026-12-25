import { createHash } from 'node:crypto';
import { parseCsv } from '../util/csv.js';
import { fail } from '../crm/store.js';

export const columns = [
  'ListingKey','StandardStatus','ListDate','CloseDate','DaysOnMarket','ListPrice','ClosePrice','Area',
  'AreaLatitude','AreaLongitude','HousingUnits','ListOfficeName','BuyerOfficeName','ListAgentFullName','BuyerAgentFullName',
];
const required = ['ListingKey','StandardStatus','ListDate','Area'];
export const utcToday = () => new Date().toISOString().slice(0,10);
export const monthOf = value => {
  if (typeof value!=='string' || !/^(19|20)\d{2}-(0[1-9]|1[012])$/.test(value)) fail(400,'Choose a valid reporting month.');
  return value;
};
export const areaKey = name => name.toLocaleLowerCase('en-US');
export function dateOf(value,label) {
  if (typeof value!=='string' || !/^(19|20)\d\d-\d\d-\d\d$/.test(value) || !Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString().slice(0,10)!==value) fail(400,label+' needs a valid YYYY-MM-DD date.');
  return value;
}

function display(value,max,label) {
  if (typeof value!=='string' || /[\x00-\x1f\x7f]/.test(value)) fail(400,label+' needs a display name.');
  const name = value.normalize('NFKC').trim().replace(/\s+/g,' ');
  if (name.length<2 || name.length>max || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .,'’&()\-]*$/u.test(name) ||
      /(?:\d[ .()-]*){7,}|www\.|\.[a-z]{2,}(?:\s|$)|^\d+[a-z]?\s+.*\b(?:st|street|rd|road|avenue|ave|way|lane|ln|drive|dr|blvd|boulevard|ct|court|circle|cir|place|pl|hwy|highway|trail|trl|loop|plaza|square|pkwy|parkway|unit|apt)\b/i.test(name)) {
    fail(400,label+' must contain only a public display label. Remove addresses, links and contact details.');
  }
  return name;
}

export function listingHash(scope,key,label='ListingKey') {
  if (typeof key!=='string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/.test(key)) fail(400,label+' must be a stable, non-address identifier.');
  return createHash('sha256').update(scope.workspaceId+':'+scope.projectId+':'+key).digest('hex');
}
function dollars(value,label) {
  if (!value) return null;
  if (!/^\d{1,12}(?:\.\d{1,2})?$/.test(value) || Number(value)<=0) fail(400,label+' needs a positive USD amount with up to two decimals.');
  const [whole,fraction=''] = value.split('.');
  return Number(whole)*100 + Number(fraction.padEnd(2,'0'));
}
function whole(value,min,max,label) {
  if (!value) return null;
  if (!/^\d{1,10}$/.test(value) || Number(value)<min || Number(value)>max) fail(400,label+' must be a whole number from '+min+' to '+max+'.');
  return Number(value);
}
export function centroid(value,max,label) {
  if (!value) return null;
  if (!/^-?\d{1,3}(?:\.\d{1,12})?$/.test(value) || Math.abs(Number(value))>max) fail(400,label+' is outside the geographic range.');
  return Number(Number(value).toFixed(2));
}

export function licenseInputs(body) {
  if (body.licensed!=='1') fail(400,'Confirm licensed use before previewing this export.');
  const source = display(body.source,120,'Source');
  const names = body.publicNames==='1';
  const expiresOn = dateOf(body.expiresOn,'License expiry');
  const asOf = dateOf(body.asOf,'Export date');
  const today = utcToday();
  if (expiresOn<today) fail(400,'This license has expired.');
  if (asOf>today) fail(400,'The export date cannot be in the future.');
  return { source,names,expiresOn,asOf };
}

export function parseRealty(scope,body) {
  const grant=licenseInputs(body);
  if (typeof body.csv!=='string' || Buffer.byteLength(body.csv,'utf8')>400000) fail(400,'Use a CSV file up to 400,000 bytes.');
  let parsed;
  try { parsed = parseCsv(body.csv.replace(/^\ufeff/,''), { maxBytes:400000,strictQuotes:true }); }
  catch { fail(400,'Check CSV quoting and use the provided header.'); }
  const [header,...records] = parsed;
  if (!header || new Set(header).size!==header.length || header.some(k=>!columns.includes(k)) || required.some(k=>!header.includes(k))) {
    fail(400,'Only the template fields are accepted. Include ListingKey, StandardStatus, ListDate and Area once each.');
  }
  if (!records.length || records.length>1000) fail(400,'Use 1–1,000 listings per preview.');
  return normalizeListings(scope,grant,header,records);
}

export function normalizeListings(scope,{source,names,expiresOn,asOf},header,records) {
  const keys = new Set(), areas = new Map();
  const summary = { active:0,pending:0,closed:0,unpriced:0,withoutDom:0 };
  const rows = records.map((cells,index)=>{
    const label = 'Row '+(index+2)+' · ';
    if (cells.length!==header.length) fail(400,label+'field count differs from the header.');
    const row = Object.fromEntries(header.map((k,i)=>[k,cells[i].trim()]));
    const key = listingHash(scope,row.ListingKey,label+'ListingKey');
    if (keys.has(key)) fail(400,label+'duplicate ListingKey. Keep one observation per listing.');
    keys.add(key);
    const status = row.StandardStatus.toLowerCase();
    if (!['active','pending','closed'].includes(status)) fail(400,label+'choose Active, Pending or Closed.');
    const listed = dateOf(row.ListDate,label+'ListDate');
    const closed = status==='closed' ? dateOf(row.CloseDate,label+'CloseDate') : null;
    if (listed>asOf || (closed && (closed<listed || closed>asOf))) fail(400,label+'check listing, closing and export dates.');
    if (!closed && (row.CloseDate || row.ClosePrice)) fail(400,label+'only closed listings can have a closing date or price.');
    const dom = whole(row.DaysOnMarket,0,36500,label+'DaysOnMarket');
    const list = dollars(row.ListPrice,label+'ListPrice');
    const sale = dollars(row.ClosePrice,label+'ClosePrice');
    const name = display(row.Area,100,label+'Area');
    if (/^\d/.test(name) && !/^\d{5}(?:-\d{4})?$/.test(name)) {
      fail(400,label+'start Area with a place name or supply a five-digit ZIP code.');
    }
    const normalized = areaKey(name);
    const area = areas.get(normalized) || { name,lat:null,lon:null,stock:null };
    const lat = centroid(row.AreaLatitude,90,label+'AreaLatitude');
    const lon = centroid(row.AreaLongitude,180,label+'AreaLongitude');
    const stock = whole(row.HousingUnits,1,100000000,label+'HousingUnits');
    if ((lat==null)!==(lon==null)) fail(400,label+'enter both area coordinates or neither.');
    for (const [field,n] of Object.entries({lat,lon,stock})) {
      if (n==null) continue;
      if (area[field]!=null && area[field]!==n) fail(400,label+'the same area needs consistent center coordinates and housing stock.');
      area[field]=n;
    }
    areas.set(normalized,area);
    const people = columns.slice(-4).map(field=>{
      if (!row[field]) return null;
      if (!names) fail(400,label+'clear all office and agent names or confirm separate licensed display rights.');
      return display(row[field],120,label+field);
    });
    summary[status]++;
    if (closed && sale==null) summary.unpriced++;
    if (closed && dom==null) summary.withoutDom++;
    return { key,area,status,listed,closed,dom,list,sale,people };
  });
  return { source,names,expiresOn,asOf,summary:{ ...summary,areas:areas.size },rows };
}
