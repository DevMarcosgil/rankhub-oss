#!/usr/bin/env node
// Offline RESO Property -> Grow Realty. No app configuration, credentials or network clients.
// Never spread source objects into output or diagnostics. Only the explicit projection below leaves memory.
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { csvCell } from '../src/util/csv.js';

const columns = [
  'ListingKey','StandardStatus','ListDate','CloseDate','DaysOnMarket','ListPrice','ClosePrice',
  'Area','AreaLatitude','AreaLongitude','HousingUnits','ListOfficeName','BuyerOfficeName','ListAgentFullName','BuyerAgentFullName',
];
const header = columns.join(',') + '\r\n';
const maxRows = 1000;
const maxBytes = 400000;
const states = new Set(('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY '+
  'NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY AS GU MP PR VI').split(' '));
const supported = new Map([['active','Active'], ['pending','Pending'], ['closed','Closed']]);
const excluded = new Set(['active under contract','activeundercontract','canceled','coming soon','comingsoon',
  'expired','hold','incomplete','withdrawn']);
const record = value => value != null && typeof value === 'object' && !Array.isArray(value);
const blank = value => value == null || value === '';
class MappingError extends Error {}
function fail(message, row) {
  throw new MappingError((row ? 'Record '+row+' · ' : '') + message);
}

function decode(text) {
  // JSON source tokens preserve exact USD decimals and detect keys beyond Number's integer range.
  return JSON.parse(text, (key, value, context) => {
    if (typeof value === 'number' && ['ListPrice','ClosePrice','ListingKey'].includes(key)) {
      if (key === 'ListingKey' && !Number.isSafeInteger(value)) fail('Supply ListingKey as text.');
      return context.source;
    }
    return value;
  });
}

export function readProperty(input) {
  const text = input.replace(/^\uFEFF/, '').trim();
  let data;
  try {
    data = decode(text);
  } catch (err) {
    if (err instanceof MappingError) throw err;
    try {
      data = text.split(/\r?\n/).filter(line=>line.trim()).map(line=>decode(line));
    } catch {
      fail('Invalid JSON. Use one Property object per NDJSON line or one complete JSON document.');
    }
  }
  if (record(data)) {
    if (data['@odata.nextLink'] || data['@odata.deltaLink']) fail('A page or delta link is present. Supply a complete local snapshot.');
    data = Object.hasOwn(data,'value') ? data.value : [data];
  }
  if (!Array.isArray(data) || !data.length || !data.every(record)) fail('Expected a nonempty array of Property records.');
  return data;
}

function date(value, name, row) {
  if (typeof value !== 'string' || !/^(19|20)\d\d-\d\d-\d\d$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10) !== value) {
    fail(name+' must be a valid YYYY-MM-DD date.',row);
  }
  return value;
}

function whole(value, min, max, name, row) {
  if (blank(value)) return '';
  if (!['number','string'].includes(typeof value) || !/^\d{1,10}$/.test(value) || Number(value)<min || Number(value)>max) {
    fail('Invalid '+name+'.',row);
  }
  return String(Number(value));
}

function price(value, name, row) {
  if (blank(value)) return '';
  // The Web API may pad a currency decimal with extra zeros. Never round cents.
  if (typeof value==='string') value=value.replace(/(\.\d{2})0+$/, '$1');
  if (!['number','string'].includes(typeof value) || !/^\d{1,12}(?:\.\d{1,2})?$/.test(value) || Number(value)<=0) {
    fail(name+' must be a positive USD amount with up to two decimals.',row);
  }
  return String(value);
}

function locality(value, row) {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) fail('Missing or invalid locality.',row);
  const name = value.normalize('NFKC').trim().replace(/\s+/g,' ');
  // Only the broad administrative locality field is considered. Reject numbers,
  // links and contact-like content, even if mistakenly supplied as a city.
  if (!/^[\p{L}][\p{L}\p{M} .,'’&()\-]+$/u.test(name) || name.length>96 ||
      /www\.|\.[a-z]{2,}(?:\s|$)|\bP\.?\s*O\.?\s*Box\b/i.test(name)) {
    fail('Use a broad city or county name without addresses or contact data.',row);
  }
  return name;
}

function zone(source, area, row) {
  if (!blank(source.Country) && !['US','USA','United States','United States of America'].includes(source.Country)) {
    fail('Only US geography is supported.',row);
  }
  if (area==='zip') {
    if (typeof source.PostalCode!=='string' || !/^\d{5}(?:-\d{4})?$/.test(source.PostalCode) ||
        source.PostalCode.startsWith('00000')) fail('PostalCode requires a five-digit ZIP stored as text.',row);
    return source.PostalCode.slice(0,5);
  }
  const state = source.StateOrProvince;
  if (!states.has(state)) fail('Supply a two-letter US StateOrProvince.',row);
  return locality(area==='city' ? source.City : source.CountyOrParish,row)+', '+state;
}

function coordinate(value, max) {
  if (blank(value)) return '';
  if (!['number','string'].includes(typeof value) || !/^-?\d{1,3}(?:\.\d{1,12})?$/.test(value) || Math.abs(Number(value))>max) {
    fail('Invalid area centroid.');
  }
  return Number(value).toFixed(2);
}

function areaIndex(areas) {
  if (!record(areas)) fail('Expected a JSON object of area statistics.');
  const map = new Map();
  for (const [name, stats] of Object.entries(areas)) {
    const key = name.normalize('NFKC').trim().toLowerCase();
    if (!record(stats) || map.has(key) || Object.keys(stats).some(k=>!['AreaLatitude','AreaLongitude','HousingUnits'].includes(k))) {
      fail('Area records need distinct labels and only area centroid and housing stock fields.');
    }
    const lat = coordinate(stats.AreaLatitude,90);
    const lon = coordinate(stats.AreaLongitude,180);
    if (Boolean(lat)!==Boolean(lon)) fail('Supply both area centroid coordinates or neither.');
    const units = whole(stats.HousingUnits,1,100000000,'HousingUnits');
    if (!units && !lat) fail('Empty area statistics.');
    map.set(key,[lat,lon,units]);
  }
  return map;
}

function projectRow(source, row, options, stats, seen, systems) {
  if (!record(source) || source['@removed'] || source['@odata.nextLink'] ||
      (Object.hasOwn(source,'MlgCanView') && source.MlgCanView!==true)) {
    fail('Restricted, deleted or paginated record. Reconcile removals with your data provider first.',row);
  }
  for (const field of ['OriginatingSystemName','OriginatingSystemKey']) {
    if (blank(source[field])) continue;
    if (typeof source[field]!=='string' || !source[field].trim()) fail('Invalid originating system.',row);
    const value = field.endsWith('Name') ? source[field].trim().toLowerCase() : source[field].trim();
    if (systems.has(field) && systems.get(field)!==value) fail('Separate originating MLS systems before conversion.',row);
    systems.set(field,value);
  }
  const id = source.ListingKey;
  if (!(typeof id==='string' || Number.isSafeInteger(id)) || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/.test(id)) {
    fail('Supply a stable, non-address ListingKey.',row);
  }
  if (seen.has(String(id))) fail('Duplicate ListingKey. Supply one observation per listing.',row);
  seen.add(String(id));
  const code = typeof source.StandardStatus==='string' ? source.StandardStatus.trim().toLowerCase() : '';
  if (code==='delete') fail('Remove deleted listings from prior imports before converting a new snapshot.',row);
  if (excluded.has(code)) return null;
  const status = supported.get(code);
  if (!status) fail('Unknown StandardStatus. Review the local mapping.',row);
  if (/lease|rent/i.test(String(source.PropertyType ?? ''))) {
    fail('Use a sales-only export. Lease records require separate analysis.',row);
  }
  const listed = date(source.ListingContractDate,'ListingContractDate',row);
  const closed = status==='Closed' ? date(source.CloseDate,'CloseDate',row) : '';
  if (!closed && (!blank(source.CloseDate) || !blank(source.ClosePrice))) fail('Only Closed records may have closing fields.',row);
  if (listed>options.asOf || (closed && (closed<listed || closed>options.asOf))) fail('Check listing, closing and export dates.',row);
  const area = zone(source,options.area,row);
  const overlay = stats.get(area.toLowerCase()) || ['','',''];
  return [String(id),status,listed,closed,whole(source.DaysOnMarket,0,36500,'DaysOnMarket',row),
    price(source.ListPrice,'ListPrice',row),price(source.ClosePrice,'ClosePrice',row),area,...overlay,'','','',''];
}

export function prepare(records,{asOf,area='zip',areas={}}={}) {
  if (date(asOf,'Export date')>new Date().toISOString().slice(0,10)) fail('The export date cannot be in the future.');
  if (!['zip','city','county'].includes(area)) fail('Choose zip, city or county.');
  const stats = areaIndex(areas);
  const seen = new Set(), systems = new Map(), zones = new Set();
  const summary = {asOf,area,included:0,excluded:0,active:0,pending:0,closed:0,unpricedClosed:0,missingDom:0};
  const batches = [];
  let csv = header, bytes = Buffer.byteLength(header), count = 0;
  for (const [index,record] of records.entries()) {
    const cells = projectRow(record,index+1,{asOf,area},stats,seen,systems);
    if (!cells) { summary.excluded++; continue; }
    const line = cells.map(csvCell).join(',')+'\r\n';
    const size = Buffer.byteLength(line);
    if (count===maxRows || bytes+size>maxBytes) {
      batches.push(csv);
      csv = header;
      bytes = Buffer.byteLength(header);
      count = 0;
    }
    csv += line;
    count++;
    bytes += size;
    summary.included++;
    summary[cells[1].toLowerCase()]++;
    if (cells[1]==='Closed' && !cells[6]) summary.unpricedClosed++;
    if (cells[4]==='') summary.missingDom++;
    zones.add(cells[7].toLowerCase());
    if (zones.size>500 || summary.included>50000) fail('A project holds at most 500 areas and 50,000 listing months.');
  }
  if (!count) fail('No supported sales listings in this snapshot.');
  batches.push(csv);
  summary.areas = zones.size;
  summary.areasMatched = [...zones].filter(z=>stats.has(z)).length;
  summary.batches = batches.length;
  return {batches,summary};
}

function remotePath(file) {
  return /^(?:[a-z][a-z0-9+.-]*:\/\/|[\\/]{2})/i.test(file);
}

function readLocal(file, limit) {
  if (!file || remotePath(file)) fail('Use a local file path.');
  const info = statSync(file);
  if (!info.isFile() || info.size>limit) fail('Input must be a regular file within the documented size limit.');
  return new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(file));
}

const usage = 'node scripts/reso-property.mjs --input FILE --as-of YYYY-MM-DD [--area zip|city|county] [--areas FILE] (--check | --out NEW_DIRECTORY)';
function main() {
  let args;
  try {
    const option = {type:'string'};
    args = parseArgs({ options:{input:option,'as-of':option,area:option,areas:option,out:option,
      check:{type:'boolean'},help:{type:'boolean'}}, strict:true }).values;
  } catch { fail(usage); }
  if (args.help) { console.log(usage); return; }
  if (!args.input || !args['as-of'] || Boolean(args.check)===Boolean(args.out)) fail(usage);
  const records = readProperty(readLocal(args.input,32*1024*1024));
  let areas;
  if (args.areas) {
    const json = readLocal(args.areas,4*1024*1024);
    try { areas=JSON.parse(json); } catch { fail('Invalid area statistics JSON.'); }
  }
  const {batches,summary} = prepare(records,{asOf:args['as-of'],area:args.area,areas});
  if (args.out) {
    if (remotePath(args.out)) fail('Use a local output directory.');
    mkdirSync(args.out,{mode:0o700});
    for (const [index,csv] of batches.entries()) {
      const name = 'realty-'+summary.asOf+'-'+String(index+1).padStart(3,'0')+'.csv';
      writeFileSync(join(args.out,name),csv,{flag:'wx',mode:0o600});
    }
  }
  console.log(JSON.stringify({...summary,written:args.out ? batches.length : 0}));
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try { main(); }
  catch(err) {
    console.error(err instanceof MappingError ? err.message : 'Local file error. Check UTF-8 encoding, permissions and that the output directory is new. Discard incomplete batches.');
    process.exitCode=1;
  }
}
