import { randomUUID } from 'node:crypto';
import { fail, txRetry } from '../crm/store.js';
import { seal, unseal } from '../vault.js';
import { utcToday, monthOf, listingHash, parseRealty, areaKey } from './realty-import.js';

import { feedRow, feedStatus, refreshRealty, sourceRow, suppressKey } from './realty-feed.js';
import { readStock, saveStock } from './realty-stock.js';
import { disconnectRealty } from './realty-retention.js';
import { annualInsights } from './realty-insights.js';

const ids = s => [s.workspaceId,s.projectId];
const binding = s => 'realty-preview:'+ids(s).join(':')+':'+s.userId;
const scopeSql = 'workspace_id=? AND project_id=?';
const expired = source => !!source?.expiry && source.expiry<utcToday();
const round = n => Math.round(n*100)/100;
function median(values) {
  const known = values.filter(n=>n!=null).sort((a,b)=>a-b);
  const n = known.length;
  return n ? (known[Math.floor((n-1)/2)]+known[Math.floor(n/2)])/2 : null;
}
function leaders(values) {
  const map = new Map();
  for (const name of values.filter(Boolean)) {
    const key = areaKey(name);
    const entry = map.get(key) || { name,count:0 };
    entry.count++;
    map.set(key,entry);
  }
  return [...map.values()].sort((a,b)=>b.count-a.count || a.name.localeCompare(b.name)).slice(0,5);
}
function priorYear(month) {
  const [year,number] = month.split('-').map(Number);
  return new Date(Date.UTC(year,number-12,1)).toISOString().slice(0,7);
}

// Keep snapshot inventory distinct from sale history. An observation on a
// later export can correct a closing date, price, attribution or status.
function reportAreas(rows, month, asOf, names, covered, stocks=new Map()) {
  // A trailing sale alone cannot establish zero transactions after the
  // last export month. Keep later reports empty until evidence arrives.
  if (!rows.length || rows[0].day.slice(0,7)<month) return [];
  const start = priorYear(month);
  const [year,number]=start.split('-').map(Number);
  const times=Array.from({length:12},(_,i)=>new Date(Date.UTC(year,number-1+i,1)).toISOString().slice(0,7));
  const areas = new Map(), seen = new Set();
  for (const row of rows) {
    const snapshot = row.day===asOf;
    const latest = !seen.has(row.listing_hash);
    seen.add(row.listing_hash);
    const closed = latest && row.saleMonth && row.saleMonth>=start && row.saleMonth<=month;
    const listed = latest && row.listMonth===month;
    if (!snapshot && !closed && !listed) continue;
    const key = areaKey(row.area_name);
    const group = areas.get(key) || { name:row.area_name,lat:null,lon:null,stock:null,inventory:0,active:0,pending:0,
      newListings:0,sold:[],year:0,yearRows:[],counts:new Map() };
    if (group.lat==null && row.area_lat!=null) {
      group.lat=Number(row.area_lat);
      group.lon=Number(row.area_lon);
    }
    group.stock ??= row.housing_units;
    if (snapshot) {
      group.inventory++;
      if (row.listing_status==='active') group.active++;
      if (row.listing_status==='pending') group.pending++;
    }
    if (listed) group.newListings++;
    if (closed) {
      group.year++;
      group.yearRows.push(row);
      group.counts.set(row.saleMonth,(group.counts.get(row.saleMonth)||0)+1);
      if (row.saleMonth===month) group.sold.push(row);
    }
    areas.set(key,group);
  }
  const result = [];
  for (const g of areas.values()) {
    const { name,newListings,sold } = g;
    const estimate=stocks.get(name);
    const stock=estimate?.units ?? g.stock;
    const lat=g.lat ?? estimate?.lat ?? null;
    const lon=g.lon ?? estimate?.lon ?? null;
    const active = g.inventory ? g.active : null;
    const trailingClosed = covered && stock>0 ? g.year : null;
    const turnoverPct = covered && stock>0 ? round(100*g.year/stock) : null;
    const supplyMonths = trailingClosed && active!=null ? round(active*12/trailingClosed) : null;
    const prices = sold.map(row=>row.close_price_cents).filter(n=>n!=null);
    const dom = sold.map(row=>row.days_on_market).filter(n=>n!=null);
    const rank = (column,fallback) => names ? leaders(sold.map(row=>row[column] || (fallback && row[fallback]))) : [];
    result.push({ name,lat,lon,stock,stockSource:estimate||null,
      ...annualInsights(g.yearRows,times,covered,names),active,pending:g.inventory?g.pending:null,
      history:times.map(m=>({month:m,closed:g.counts.get(m)??(covered?0:null)})),
      closed:sold.length,newListings,asOf:g.inventory?asOf:null,turnoverPct,trailingClosed,supplyMonths,
      medianDays:median(dom),daysCount:dom.length,
      medianPriceCents:prices.length>=3 ? Math.round(median(prices)) : null,pricedCount:prices.length,
      listLeaders:rank('list_agent','list_office'),buyLeaders:rank('buy_agent','buy_office'),
      listOffices:rank('list_office'),buyOffices:rank('buy_office') });
  }
  return result.sort((a,b)=>b.closed-a.closed || a.name.localeCompare(b.name));
}

// The caller must be the authenticated direct owner with SEO admin access.
// Only project aggregates leave this module. Never cache licensed results.
export function readRealtySales(scope,selected,compareMonth=null) {
  return txRetry(async db=>{
    const source = await sourceRow(db,scope);
    const month = monthOf(selected ?? utcToday().slice(0,7));
    const empty = { month,areas:[],connected:false,asOf:null,coverage:false,expired:expired(source),
      version:source?.version || 'new',expiresOn:source?.expiry || null,namesLicensed:false,authorizedAt:null };
    const feed=feedStatus(await feedRow(db,scope));
    empty.feed=feed && (empty.expired || feed.blocked) ?
      {busy:feed.busy,blocked:true,zipCodes:feed.zipCodes,reason:empty.expired?'Permission expired':feed.reason} : feed;
    empty.hasSource=!!source?.authorized_at;
    // Ignore an abandoned first attempt once the short request lease is over.
    if (!empty.hasSource && !feed?.busy) empty.feed=null;
    if (!source?.authorized_at || empty.expired) return empty;
    if (feed?.blocked) return {...empty,source:source.source_label,namesLicensed:!!source.names_licensed};
    const stocks=await readStock(db,scope,month);
    const rows = await db.all(`SELECT listing_hash,DATE_FORMAT(as_of,'%Y-%m-%d') day,
      DATE_FORMAT(list_date,'%Y-%m') listMonth,DATE_FORMAT(close_date,'%Y-%m') saleMonth,
      area_name,area_lat,area_lon,housing_units,listing_status,days_on_market,close_price_cents,
      list_agent,buy_agent,list_office,buy_office FROM ros_realty_observations
      WHERE ${scopeSql} ORDER BY as_of DESC,listing_hash`,ids(scope));
    const asOf = rows.find(row=>row.day.startsWith(month))?.day || null;
    const coverage = JSON.parse(source.coverage_json || '{}')[month] || null;
    const namesLicensed = !!source.names_licensed;
    return { ...empty,connected:true,asOf,dataThrough:rows[0]?.day || null,source:source.source_label,
      namesLicensed,authorizedAt:source.authorized_at.toISOString(),coverage:!!coverage,coverageAt:coverage?.at || null,
      ...(compareMonth?{previous:reportAreas(rows,compareMonth,rows.find(r=>r.day.startsWith(compareMonth))?.day||null,false,false).filter(a=>a.asOf||a.closed)}:{}),
      areas:reportAreas(rows,month,asOf,namesLicensed,!!coverage,stocks) };
  });
}

function compatible(source,payload) {
  if (source?.source_label && (payload.source!==source.source_label || !!source.names_licensed!==payload.names)) {
    fail(409,'Disconnect the previous source before changing feeds or professional display permissions.');
  }
}
export async function previewRealty(scope,body) {
  const parsed = parseRealty(scope,body);
  const source = await txRetry(async db=>{
    const feed=await feedRow(db,scope);
    if(feed?.busy || feed?.last_success)fail(409,'Disconnect the Spark feed before importing CSV data.');
    return sourceRow(db,scope);
  });
  compatible(source,parsed);
  const { summary,source:label,asOf,expiresOn,names,rows } = parsed;
  // No preview table, browser storage, raw keys or raw CSV round-trip.
  const payload = { ...parsed,version:source?.version || 'new',until:Date.now()+15*60000 };
  const token = JSON.stringify(seal(payload,binding(scope)));
  return { token,summary,source:label,asOf,expiresOn,names,count:rows.length };
}

async function importRows(db,scope,source,body,version) {
  let payload;
  try {
    if (typeof body.token!=='string' || JSON.parse(body.token)?.v!==1) throw new Error();
    payload = unseal(body.token,binding(scope));
  } catch { fail(400,'Preview this export again in the same business.'); }
  if (payload.until<Date.now() || payload.expiresOn<utcToday()) fail(409,'Preview expired. Review your license and start again.');
  if (payload.version!==(source?.version || 'new')) fail(409,'Data changed after preview. Preview the export again.');
  compatible(source,payload);
  const feed=await feedRow(db,scope);
  if(feed?.busy || feed?.last_success)fail(409,'Disconnect the Spark feed before importing CSV data.');
  if(feed)await db.run('DELETE FROM ros_realty_feed WHERE workspace_id=? AND project_id=? AND last_success IS NULL',ids(scope));
  return writeRows(db,scope,payload,version);
}

async function writeRows(db,scope,payload,version){
  const { rows,names,asOf,expiresOn } = payload;
  const params = ids(scope);
  const month = asOf.slice(0,7);
  const previous = await db.get(`SELECT DATE_FORMAT(MAX(as_of),'%Y-%m-%d') snapshot
    FROM ros_realty_observations WHERE ${scopeSql} AND snapshot_month=?`,[...params,month]);
  if (previous?.snapshot>asOf) fail(409,'A newer inventory snapshot already exists for this month.');
  // Preserve a stable listing identity. Multiple batches sharing the same
  // export date are additive. A newer inventory date supersedes older stock.
  const values = rows.map(r=>[...params,r.key,month,asOf,r.area.name,r.area.lat,r.area.lon,r.area.stock,
    r.status,r.listed,r.closed,r.dom,r.list,r.sale,...r.people]);
  for(let offset=0;offset<values.length;offset+=500) await db.run(`INSERT INTO ros_realty_observations
    (workspace_id,project_id,listing_hash,snapshot_month,as_of,area_name,area_lat,area_lon,housing_units,
     listing_status,list_date,close_date,days_on_market,list_price_cents,close_price_cents,
     list_office,buy_office,list_agent,buy_agent) VALUES ?
    ON DUPLICATE KEY UPDATE as_of=VALUES(as_of),area_name=VALUES(area_name),area_lat=VALUES(area_lat),area_lon=VALUES(area_lon),
      housing_units=VALUES(housing_units),listing_status=VALUES(listing_status),list_date=VALUES(list_date),
      close_date=VALUES(close_date),days_on_market=VALUES(days_on_market),list_price_cents=VALUES(list_price_cents),
      close_price_cents=VALUES(close_price_cents),list_office=VALUES(list_office),buy_office=VALUES(buy_office),
      list_agent=VALUES(list_agent),buy_agent=VALUES(buy_agent)`,[values.slice(offset,offset+500)]);
  const totals = await db.get(`SELECT COUNT(*) n,COUNT(DISTINCT area_name) areas
    FROM ros_realty_observations WHERE ${scopeSql}`,params);
  if (Number(totals.n)>50000 || Number(totals.areas)>500) fail(409,'Use at most 50,000 listing months and 500 areas per business.');
  const conflict = await db.get(`SELECT COUNT(*) n FROM ros_realty_observations WHERE ${scopeSql} AND as_of=?
    GROUP BY area_name HAVING COUNT(DISTINCT area_lat)>1 OR COUNT(DISTINCT area_lon)>1 OR COUNT(DISTINCT housing_units)>1 LIMIT 1`,
    [...params,asOf]);
  if (conflict) fail(409,'Area centers or stock conflict with another batch for this date.');
  await db.run(`INSERT INTO ros_realty_sources
    (workspace_id,project_id,version,source_label,authorized_by,authorized_at,expires_on,names_licensed)
    VALUES (?,?,?,?,?,UTC_TIMESTAMP(3),?,?) ON DUPLICATE KEY UPDATE version=VALUES(version),source_label=VALUES(source_label),
      authorized_by=VALUES(authorized_by),authorized_at=VALUES(authorized_at),expires_on=VALUES(expires_on),
      names_licensed=VALUES(names_licensed),coverage_json=NULL`,[...params,version,payload.source,scope.userId,expiresOn,names?1:0]);
  return { version,month,count:rows.length };
}

export function saveRealty(scope,body) {
  if (body.confirm!=='1') fail(400,'Confirm the selected action.');
  if (body.action==='refresh') return refreshRealty(scope,body,writeRows);
  return txRetry(async db=>{
    const params=ids(scope);
    if (!await db.get('SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE',params)) fail(404,'Business not found.');
    const source=await sourceRow(db,scope);
    const version=randomUUID();
    if (body.action==='confirm') return importRows(db,scope,source,body,version);
    if (!source?.authorized_at || body.version!==source.version) fail(409,'The source changed. Reload this page first.');
    const feed=await feedRow(db,scope);
    if (body.action==='disconnect') {
      await disconnectRealty(db,scope,version);
    } else if (body.action==='remove') {
      const key=listingHash(scope,body.key);
      const result = await db.run(`DELETE FROM ros_realty_observations WHERE ${scopeSql} AND listing_hash=?`,[...params,key]);
      if (!result.affectedRows) fail(404,'No matching listing in this business.');
      await suppressKey(db,scope,key,feed);
      await db.run(`UPDATE ros_realty_sources SET version=?,coverage_json=NULL WHERE ${scopeSql}`,[version,...params]);
    } else if (body.action==='stock' || body.action==='clear-stock') {
      if (expired(source) || feedStatus(feed)?.blocked) fail(409,'Restore licensed reporting before changing stock.');
      let count=0;
      if(body.action==='stock')count=await saveStock(db,scope,body);
      else await db.run('DELETE FROM ros_realty_stock WHERE workspace_id=? AND project_id=?',params);
      await db.run('UPDATE ros_realty_sources SET version=?,coverage_json=NULL WHERE workspace_id=? AND project_id=?',[version,...params]);
      return {version,count};
    } else if (body.action==='coverage') {
      if (expired(source)) fail(409,'The license expired. Import with renewed permission first.');
      const month=monthOf(body.month);
      if(feed && (feedStatus(feed).blocked || priorYear(month)<feed.earliest.slice(0,7)))fail(409,'This refresh does not cover that entire reporting year.');
      const [year,n]=month.split('-').map(Number);
      const monthEnd=new Date(Date.UTC(year,n,0)).toISOString().slice(0,10);
      const latest=await db.get(`SELECT DATE_FORMAT(MAX(as_of),'%Y-%m-%d') day FROM ros_realty_observations WHERE ${scopeSql}`,params);
      if (!latest.day || latest.day<monthEnd) fail(409,'Import through the end of the selected month before confirming coverage.');
      const coverage=JSON.parse(source.coverage_json || '{}');
      coverage[month]={ at:new Date().toISOString(),by:scope.userId };
      await db.run(`UPDATE ros_realty_sources SET version=?,coverage_json=? WHERE ${scopeSql}`,[version,JSON.stringify(coverage),...params]);
    } else fail(400,'Unknown source action.');
    return { version };
  });
}
