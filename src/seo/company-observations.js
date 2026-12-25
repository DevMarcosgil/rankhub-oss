// Saved owner observations only. A URL is evidence for a reader, never a fetch
// instruction. Keep the metric, unit and source contract stable between months.
import { fail, str } from '../crm/store.js';
import { marketDomain } from './market-evidence.js';
import { parseCsv } from '../util/csv.js';

export const utcDay = () => new Date().toISOString().slice(0,10);
const required = (value,label,max=120) => str(value,{label,min:1,max});
const personal = /@|(?:\d[-. ()]*){10,}|\b\d+[a-z]?\s+[\p{L}\d .'-]{1,60}\s(?:street|st|road|rd|avenue|ave|blvd|boulevard|way|highway|hwy|lane|ln|drive|dr|court|ct|plaza|place|apt|suite|unit|parkway|pkwy)\b/iu;
function publicText(raw,label,max) {
  const value=required(raw,label,max).normalize('NFKC').replace(/\s+/g,' ');
  if(value.length>max || personal.test(value) || /[<>]|https?:|www\./i.test(value)) {
    fail(400,'Use public business information only. Omit addresses, private contact details and embedded links.');
  }
  return value;
}
export function profileMonth(raw) {
  if (typeof raw!=='string'||!/^20\d\d-(0[1-9]|1[0-2])$/.test(raw)||raw>utcDay().slice(0,7)) {
    fail(400,'Choose a reporting month from January 2000 through this month.');
  }
  return raw;
}
function checkedDate(raw, future=false) {
  const value=required(raw,'Date',10);
  if(!/^20\d\d-\d\d-\d\d$/.test(value)||!Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString().slice(0,10)!==value || (!future&&value>utcDay())) {
    fail(400,future?'Check the expiration date.':'Use a valid observation date through today.');
  }
  return value;
}

export function safeSource(raw) {
  try {
    const u=new URL(raw);
    const handle=['youtube.com','tiktok.com'].includes(marketDomain(u.hostname)) && /^\/@[\w.-]{1,80}\/?$/.test(u.pathname);
    if (u.protocol!=='https:' || u.username || u.password || u.port || !marketDomain(u.hostname)
        || u.hash || u.href.length>500 || /@|[\u0000-\u001f]/.test(decodeURIComponent((handle?'':u.pathname)+u.search))
        || /\/(?:in|inbox|messages|people|profile|login|auth|account|private)(?:\/|$)/i.test(decodeURIComponent(u.pathname))) return null;
    for(const [name,value] of u.searchParams) {
      if(/token|password|key|code|email|session|signature|secret|auth|^sig$|^x-amz/i.test(name) || /@|:|[\r\n]/.test(value)) return null;
    }
    return u;
  }catch{return null;}
}
export const departments=['Leadership','Operations','Sales','Marketing','Finance','Field service','Customer service','Safety','Administration'];
export const channels={
  reviews:['Google','Yelp','Facebook','Trustpilot','Angi','HomeAdvisor','Houzz','Other licensed listing'],
  ads:['Google','Meta','LinkedIn','TikTok','Microsoft','YouTube','Other advertising'],
  backlinks:['DataForSEO','Semrush','Ahrefs','Moz','Other link index'],
  social:['Facebook','Instagram','YouTube','LinkedIn','TikTok','X','Pinterest','Nextdoor'],
  registry:['State registry','City registry','Trade board','Business register'],
  bbb:['BBB'],
  site:['Company website','Company report','Business directory'],
};
const count=(kind,label,unit,platform=kind)=>({kind,label,unit,platform,max:999999999});
const status=(kind,label,platform,options)=>({kind,label,platform,options});
export const metrics={
  reviews:count('reviews','Review count','reviews'),
  rating:{...count('reviews','Average rating','out of 5'),max:5,decimal:true},
  responses:{...count('reviews','Reviews answered','% of latest 50'),max:100,decimal:true},
  ads:count('ads','Observed active ads','ads'),
  creatives:count('ads','Distinct creatives seen','creatives'),
  paid_keywords:count('ads','Observed paid keywords','keywords'),
  followers:count('social','Company followers','followers'),
  posts:count('social','Posts in prior 30 days','posts'),
  videos:count('social','Videos in prior 30 days','videos'),
  domains:count('backlinks','Referring domains','domains'),
  backlinks:count('backlinks','Indexed backlinks','links'),
  offices:count('offices','Published business locations','locations','site'),
  openings:count('team','Advertised vacancies','positions','site'),
  workforce:count('team','Reported workforce','employees','site'),
  registration:status('identity','Registry status','registry',['Active','Inactive','Dissolved','Suspended','Revoked','Pending','Other']),
  license:status('permits','Trade license status','registry',['Active','Expired','Suspended','Revoked','Pending','Other']),
  bbb_grade:status('reviews','BBB rating','bbb',['A+','A','A-','B+','B','B-','C+','C','C-','D+','D','D-','F','NR']),
  bbb_accredited:status('identity','BBB accreditation','bbb',['Accredited','Not accredited']),
  bbb_complaints:count('reviews','BBB complaints closed in 12 months','complaints','bbb'),
};
const bbbMarker=/\bBBB\b|better business bureau/i;
function provenance(input,extra='') {
  const source=publicText(input.source,'Source organization',120);
  const url=safeSource(required(input.url,'Source URL',500));
  if(!url) fail(400,'Provide a public HTTPS business source without personal profiles, credentials or fragments.');
  const row={source,url:url.href,observedOn:checkedDate(input.observedOn)};
  if (bbbMarker.test([url.hostname,source,extra].join(' '))) {
    if(input.permission!=='yes') fail(400,'BBB data requires written permission for commercial use, including storage and display.');
    row.rights=publicText(input.rights,'License reference',100);
  }
  return row;
}
export function measured(input) {
  if(input.confirm!=='yes') fail(400,'Verify the company match and commercial rights to store and display these figures.');
  const metric=required(input.metric,'Metric',32);
  if(!Object.hasOwn(metrics,metric)) fail(400,'Choose a listed company metric.');
  const definition=metrics[metric];
  const channel=required(input.channel,'Channel',48);
  if(!channels[definition.platform].includes(channel)) fail(400,'Choose a matching platform for this metric.');
  const market=publicText(input.market,'Market',64);
  const raw=required(input.value,'Value',40);
  const row={metric,kind:definition.kind,channel,market,label:definition.label,
    ...provenance(input,channel),value:raw};
  if (definition.options) {
    if(!definition.options.includes(raw)) fail(400,'Select a listed status or grade for this metric.');
    if(definition.platform==='registry'&&input.recordRef) {
      const code=required(input.recordRef,'Business record number',40).toUpperCase();
      if(!/^[A-Z0-9][A-Z0-9./-]{1,39}$/.test(code)||!/[0-9]/.test(code)) {
        fail(400,'Enter only a public company registration or trade license number.');
      }
      row.recordRef=code;
    }
    if(metric==='license'&&input.expiresOn) row.expiresOn=checkedDate(input.expiresOn,true);
  } else {
    const acceptable=definition.decimal?/^(?:0|[1-9]\d*)(?:\.\d\d?)?$/:/^(?:0|[1-9]\d*)$/;
    if(!acceptable.test(raw)||Number(raw)>definition.max) fail(400,'Check the value for '+definition.label+'. Use a plain number from 0 to '+definition.max+'.');
    row.amount=Number(raw);
    row.unit=definition.unit;
    row.value=String(row.amount)+' '+row.unit;
  }
  return row;
}
export function observed(input,domain,categories) {
  const kind=required(input.kind,'Category',24);
  if(!Object.hasOwn(categories,kind)) fail(400,'Choose an evidence category.');
  const label=publicText(input.label,'Metric or role',80);
  const value=publicText(input.value,'Observation',240);
  const row={kind,label,value,...provenance(input,label+' '+value)};
  if(kind==='team') {
    const valid=/^[\p{L}][\p{L}\p{M} .,'’&()-]{0,79}$/u;
    const u=new URL(row.url);
    if(input.publicRole!=='yes'||marketDomain(u.hostname)!==domain||u.search||!valid.test(label)||!valid.test(value)){
      fail(400,'Verify the business representative and position on the company’s public website.');
    }
    row.department=input.department||'Leadership';
    if(!departments.includes(row.department)) fail(400,'Choose a business department.');
    row.publicRole=true;
  }
  if(kind==='offices'&&(input.lat||input.lon)) {
    const coord=(v,bound)=>{
      const t=required(v,'Public area center',16);
      if(!/^-?\d+(?:\.\d+)?$/.test(t)||Math.abs(Number(t))>bound) fail(400,'Check the public area coordinates.');
      return Number(Number(t).toFixed(2));
    };
    if(input.publicOffice!=='yes') fail(400,'Use only the center of a public office market.');
    row.lat=coord(input.lat,85); row.lon=coord(input.lon,180);
  }
  return row;
}

// Whole-city centers, deliberately coarse. They are visualization anchors.
// The aggregate format has no fields for a permit number, person or site.
export const cityCenters={
  louisville:['Louisville, KY',38.25,-85.76],lexington:['Lexington, KY',38.04,-84.50],
  frankfort:['Frankfort, KY',38.20,-84.87],georgetown:['Georgetown, KY',38.21,-84.56],
  richmond:['Richmond, KY',37.75,-84.29],elizabethtown:['Elizabethtown, KY',37.69,-85.86],
  bowlinggreen:['Bowling Green, KY',36.99,-86.44],owensboro:['Owensboro, KY',37.77,-87.11],
  covington:['Covington, KY',39.08,-84.51],shelbyville:['Shelbyville, KY',38.21,-85.22],
  newalbany:['New Albany, IN',38.29,-85.82],jeffersonville:['Jeffersonville, IN',38.28,-85.74],
  indianapolis:['Indianapolis, IN',39.77,-86.16],evansville:['Evansville, IN',37.97,-87.57],
  cincinnati:['Cincinnati, OH',39.10,-84.51],columbus:['Columbus, OH',39.96,-83.00],
  nashville:['Nashville, TN',36.16,-86.78],knoxville:['Knoxville, TN',35.96,-83.92],
  atlanta:['Atlanta, GA',33.75,-84.39],charlotte:['Charlotte, NC',35.23,-80.84],
};
export const trades=['building','roofing','electrical','plumbing','hvac','mechanical','demolition','remodeling','solar','signage','other'];
export const permitHeader='city,month,trade,count';
export const metricHeader='observed_on,metric,channel,market,value,source,url';
function csvRows(input,header,max) {
  let table;
  try { table=parseCsv(required(input.csv,'CSV data',60000).replace(/^\uFEFF/,''),{maxBytes:64000,strictQuotes:true}); }
  catch { fail(400,'Use a valid comma-separated file smaller than 60 KB.'); }
  const cols=header.split(',');
  const names=table.shift()||[];
  if(names.length!==cols.length||cols.some((v,i)=>v!==names[i]?.trim().toLowerCase())||!table.length||table.length>max){
    fail(400,'Expected '+header+' and 1–'+max+' data rows.');
  }
  return table.map((row,i)=>{
    if(row.length!==cols.length) fail(400,'Unexpected column count in data row '+(i+1)+'.');
    return Object.fromEntries(cols.map((col,n)=>[col,row[n].trim()]));
  });
}
export function metricFile(input) {
  const seen=new Set();
  return csvRows(input,metricHeader,120).map((r,i)=>{
    try{
      const row=measured({...r,observedOn:r.observed_on,confirm:input.confirm,permission:input.permission,rights:input.rights});
      const key=JSON.stringify([row.metric,row.channel,row.market.toLowerCase(),row.observedOn,row.source.toLowerCase(),row.url]);
      if(seen.has(key)) fail(400,'Duplicate metric, source, market and day.');
      seen.add(key);
      return row;
    }catch(e){
      if(!e.crm) throw e;
      fail(400,'Data row '+(i+1)+'. '+e.message);
    }
  });
}
export function permitFile(input) {
  if(input.confirm!=='yes') fail(400,'Confirm the exact company, non-overlapping totals and commercial reuse rights first.');
  const company=publicText(input.company,'Registered business name',120);
  if(!/^[\p{L}\d][\p{L}\p{M}\d .,'’&()-]+[ ,](?:L\.?L\.?C|P\.?L\.?L\.?C|L\.?L\.?P|L\.?P|INC|INCORPORATED|CORP|CORPORATION|LTD|LIMITED|COMPANY|CO)\.?$/iu.test(company)){
    fail(400,'Enter the exact registered organization name with legal suffix.');
  }
  const basis=required(input.basis,'Counting method',12);
  if(!['issued','active'].includes(basis)) fail(400,'Choose permits issued in the month or active at month end.');
  const version=publicText(input.version,'Source version',60);
  const origin=provenance(input);
  const batches=new Map();
  const groups=csvRows(input,permitHeader,500);
  for(const [i,row] of groups.entries()) {
    const {month,city,trade}=row;
    const line='Data row '+(i+1)+'. ';
    if(!Object.hasOwn(cityCenters,city)||!trades.includes(trade)) fail(400,line+'Select a supported city and trade code.');
    if(!/^20\d\d-(?:0[1-9]|1[0-2])$/.test(month)||month>origin.observedOn.slice(0,7)) fail(400,line+'Check the month against the source date.');
    if(!/^(?:0|[1-9]\d{0,6})$/.test(row.count)) fail(400,line+'Provide a whole permit count, including zero where confirmed.');
    const count=Number(row.count);
    const key=city+'/'+month;
    const batch=batches.get(key)||{city,month,company,rows:[]};
    if(batch.rows.some(x=>x.trade===trade)) fail(400,line+'Duplicate city, month and trade.');
    const [zone,lat,lon]=cityCenters[city];
    const partial=origin.observedOn.slice(0,7)===month && new Date(origin.observedOn+'T00:00:00Z').getUTCDate() <
      new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5)),0)).getUTCDate();
    if(basis==='active'&&partial) fail(400,line+'Month-end inventory needs a source dated on or after the last day.');
    batch.rows.push({...origin,version,basis,trade,partial,zone,lat,lon,count,kind:'permits',
      label:month+' · '+trade+' · '+(basis==='issued'?'issued':'active at month end'),
      value:count+(count===1?' permit':' permits')});
    batches.set(key,batch);
  }
  if(batches.size>100) fail(400,'Import no more than 100 city months at a time.');
  return [...batches.values()];
}
