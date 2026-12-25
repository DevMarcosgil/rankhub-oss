// The board receives numbers and source links only. In particular, role
// evidence and registry documents must not leak through the board endpoint.
import { q } from '../db.js';
import { decode, marketDomain, monthKey } from './market-evidence.js';
import { cityCenters, metrics, profileMonth, safeSource, utcDay } from './company-observations.js';

const shift=(month,offset)=>monthKey(new Date(month+'-01T00:00:00Z'),offset);
const folded=s=>String(s??'').trim().toLowerCase();
const date=s=>String(s??'').slice(0,10);
const gap=(current,old)=>current==null||old==null?null:Number((current-old).toFixed(2));
const recordLimit=4000;
const cityPage='https://data.cityofchicago.org/Buildings/Building-Permits/ydr8-5enu';
function domainFilter(domains) {
  const names=domains.flatMap(d=>[d,'www.'+d]);
  const where=field=>names.length?' AND BINARY LOWER(TRIM(TRAILING \'.\' FROM '+field+')) IN ('+names.map(()=>'?').join(',')+')':'';
  return {names,where};
}

// Apply the period and the selected domains in SQL. Several provider tables
// belong to a project only, so anchor those reads to its workspace too.
async function samples(scope,first,month,domains) {
  const {names,where}=domainFilter(domains);
  const ids=[scope.workspaceId,scope.projectId];
  const range=[...ids,first+'-01',shift(month,1)+'-01',...names];
  const period=[...ids,first,month,...names];
  const cutoff=recordLimit+1;
  // Domain history is shared within a workspace. An owner-entered URL alone
  // does not associate another project's research with this project.
  const qualified=await q(`SELECT p.domain FROM projects p WHERE p.workspace_id=? AND p.id=?
    UNION ALL SELECT w.domain FROM projects p JOIN competitor_watch w ON p.id=w.project_id WHERE p.workspace_id=? AND p.id=?
    UNION ALL SELECT domain FROM backlink_targets WHERE workspace_id=? AND project_id=? LIMIT 4001`,[...ids,...ids,...ids]);
  const tracked=[...new Set(qualified.map(row=>marketDomain(row.domain)).filter(name=>name&&(!domains.length||domains.includes(name))))];
  const allowed=domainFilter(tracked);
  const data=await Promise.all([
    q(`SELECT domain,id,facts_json FROM company_observations WHERE workspace_id=? AND project_id=?
      AND observed_on>=? AND observed_on<? ${where('domain')} ORDER BY observed_on DESC,id DESC LIMIT ?`,[...range,cutoff]),
    q(`SELECT domain,company,city,report_month,DATE_FORMAT(imported_at,'%Y-%m-%d') imported,rows_json
      FROM company_permit_imports WHERE workspace_id=? AND project_id=? AND report_month BETWEEN ? AND ?
      ${where('domain')} ORDER BY report_month DESC,id DESC LIMIT ?`,[...period,cutoff]),
    q(`SELECT c.domain,c.month,c.organic_count,c.organic_etv,c.paid_etv,DATE_FORMAT(c.fetched_at,'%Y-%m-%d') observed
      FROM competitor_snapshots c JOIN projects p ON p.id=c.project_id
      WHERE p.workspace_id=? AND p.id=? AND c.month BETWEEN ? AND ? ${where('c.domain')}
      ORDER BY c.month DESC,c.fetched_at DESC,c.id DESC LIMIT ?`,[...period,cutoff]),
    q(`SELECT domain,domains_count,DATE_FORMAT(taken_at,'%Y-%m-%d') observed FROM backlink_snapshots
      WHERE workspace_id=? AND project_id=? AND taken_at>=? AND taken_at<? ${where('domain')}
      ORDER BY taken_at DESC,id DESC LIMIT ?`,[...range,cutoff]),
    q(`SELECT r.domain,r.urls,r.new_urls,DATE_FORMAT(r.ran_at,'%Y-%m-%d') observed
      FROM competitor_sitemap_runs r JOIN projects p ON p.id=r.project_id
      WHERE p.workspace_id=? AND p.id=? AND r.ran_at>=? AND r.ran_at<? AND r.error IS NULL ${where('r.domain')}
      ORDER BY r.ran_at DESC,r.id DESC LIMIT ?`,[...range,cutoff]),
    q(`SELECT SUBSTRING(r.rival_key,3) domain,r.rating,r.reviews_count,DATE_FORMAT(r.fetched_at,'%Y-%m-%d') observed
      FROM local_rival_reviews r JOIN projects p ON p.id=r.project_id WHERE p.workspace_id=? AND p.id=?
      AND r.fetched_at>=? AND r.fetched_at<? AND r.rival_key LIKE 'd:%' AND r.status='done'
      ${where('SUBSTRING(r.rival_key,3)')} ORDER BY r.fetched_at DESC,r.id DESC LIMIT ?`,[...range,cutoff]),
    q(`SELECT domain,kind,location_code,DATE_FORMAT(created_at,'%Y-%m-%d') observed,
        JSON_EXTRACT(meta,'$.checked') queries,JSON_EXTRACT(meta,'$.ads[*].domain') hosts,
        JSON_EXTRACT(meta,'$.ads[*].keyword') terms
      FROM ads_history WHERE workspace_id=? AND project_id=? AND created_at>=? AND created_at<?
        AND cached=0 AND meta IS NOT NULL AND OCTET_LENGTH(meta)<=250000
        AND kind IN ('search','copies') ORDER BY created_at DESC,id DESC LIMIT 121`,range.slice(0,4)),
    tracked.length?q(`SELECT s.domain,s.organic_keywords,s.paid_keywords,s.referring_domains,s.backlinks,
      DATE_FORMAT(s.snapshot_date,'%Y-%m-%d') observed FROM projects p JOIN domain_snapshots s
      ON s.workspace_id=p.workspace_id AND s.location_code=p.location_code
      WHERE p.workspace_id=? AND p.id=? AND s.snapshot_date>=? AND s.snapshot_date<? ${allowed.where('s.domain')}
      ORDER BY s.snapshot_date DESC,s.id DESC LIMIT ?`,[...ids,first+'-01',shift(month,1)+'-01',...allowed.names,cutoff]):[],
  ]);
  const limits=data.map((_,index)=>index===6?120:recordLimit);
  return {tables:data.map((table,i)=>table.slice(0,limits[i])),limited:qualified.length>recordLimit||data.some((table,i)=>table.length>limits[i])};
}

function bucket(domain) {
  return {domain,lastObservedOn:null,series:new Map(),groups:new Map(),roles:new Set(),status:new Map()};
}
function peerKey(row) {
  return JSON.stringify([row.metric,row.channel,folded(row.market),folded(row.source),row.unit]);
}
function addSeries(company,period,row,value,sample=null) {
  if (value==null || !Number.isFinite(Number(value)) || Number(value)<0) return;
  const key=JSON.stringify([peerKey(row),row.url,sample]);
  const series=company.series.get(key)||new Map();
  // Reads are newest first, with monotone id breaking same-day ties.
  if(!series.has(period)) series.set(period,{...row,value:Number(value)});
  company.series.set(key,series);
}

// Keep only a month's last complete sample per target and market. Pair
// observations across months only for identical sets of successful searches.
// Never expose the search strings, ad copy, destination paths or record IDs.
function addAdSamples(rows,select) {
  const used=new Set(),sets=new Map();
  for(const row of rows) {
    const target=marketDomain(row.domain);
    if(!target||!Number.isInteger(row.location_code)||row.location_code<=0) continue;
    const month=row.observed.slice(0,7);
    const key=JSON.stringify([target,row.kind,row.location_code,month]);
    if(used.has(key)) continue;
    const checks=decode(row.queries),hosts=decode(row.hosts)||[],terms=decode(row.terms)||[];
    if(!Array.isArray(checks)||!checks.length||checks.length>50||!Array.isArray(hosts)||!Array.isArray(terms)
        ||hosts.length!==terms.length||hosts.length>300) continue;
    if(checks.some(c=>!c||typeof c.keyword!=='string'||!c.keyword.trim()||c.keyword.length>256||
        c.error||!Number.isInteger(c.ads)||c.ads<0)) continue;
    const expected=new Map(checks.map(c=>[c.keyword,c.ads]));
    if(expected.size!==checks.length) continue;
    const found=new Map();
    let valid=true;
    for(const [i,host] of hosts.entries()) {
      const d=marketDomain(host),term=terms[i];
      if(!d||!expected.has(term)){ valid=false; break; }
      expected.set(term,expected.get(term)-1);
      if(!found.has(d)) found.set(d,new Set());
      found.get(d).add(term);
    }
    if(!valid||[...expected.values()].some(n=>n!==0)) continue;
    used.add(key);
    const sample=JSON.stringify([target,row.kind,row.location_code,[...expected.keys()].sort()]);
    const group=sets.get(sample)||{domains:new Set(),runs:[]};
    for(const d of found.keys()) group.domains.add(d);
    group.runs.push({month,found,day:row.observed,quantity:expected.size,target,kind:row.kind,location:row.location_code});
    sets.set(sample,group);
  }
  for(const [sample,group] of sets) {
    for(const run of group.runs) {
      for(const d of group.domains) {
        const company=select(d,run.day);
        if(!company) continue;
        addSeries(company,run.month,{
          metric:'ad_appearances',kind:'ads',label:'Searches showing an ad',channel:run.kind==='copies'?'Tracked searches':'Paid keyword sample',
          source:'Advertising history',market:run.target+' · location '+run.location,
          unit:'of '+run.quantity+' sampled',url:'',observedOn:run.day,
        },run.found.get(d)?.size||0,sample);
      }
    }
  }
}

function addPermit(company,row) {
  const rows=decode(row.rows_json);
  if(!Array.isArray(rows)) return;
  const first=rows[0];
  const city=cityCenters[row.city]?.[0]||(row.city==='chicago'?'Chicago, IL':null);
  if(!city) return;
  const basis=first?.basis||'issued';
  const url=safeSource(first?.url)?.href||(row.city==='chicago'?cityPage:'');
  const source=first?.source||'City of Chicago · Building Permits';
  const observedOn=first?.observedOn||row.imported;
  const partial=!!first?.partial || (row.city==='chicago' && observedOn.slice(0,7)===row.report_month);
  const trades=rows.map(x=>x.trade).filter(Boolean).sort();
  const key=JSON.stringify([row.city,folded(row.company),basis,folded(source),url,trades]);
  const series=company.groups.get(key)||new Map();
  series.set(row.report_month,{
    city,company:row.company,basis,source,url,observedOn,version:first?.version||row.imported,
    count:rows.reduce((sum,r)=>sum+r.count,0),partial,trades,
  });
  company.groups.set(key,series);
}

function summarize(c,months,includeHistory) {
  const [month,previousMonth]=months;
  const metrics=[], permits=[];
  for(const series of c.series.values()) {
    const now=series.get(month),before=series.get(previousMonth);
    if(!now&&!before) continue;
    const value=now?.value??null;
    const previous=before?.value??null;
    const row={...(now||before),value,previous,delta:gap(value,previous),
      observedOn:now?.observedOn||null,previousOn:before?.observedOn||null};
    if(includeHistory) {
      row.history=months.map(m=>({month:m,value:series.get(m)?.value??null,observedOn:series.get(m)?.observedOn||null})).reverse();
    }
    metrics.push(row);
  }
  for(const series of c.groups.values()) {
    const now=series.get(month), before=series.get(previousMonth);
    if(!now) continue;
    const previous=before?.count??null;
    permits.push({...now,previous,previousOn:before?.observedOn||null,previousVersion:before?.version||null,
      delta:now.partial||before?.partial?null:gap(now.count,previous)});
  }
  const newestFirst=(a,b)=>String(b.observedOn||'').localeCompare(String(a.observedOn||''))||String(a.label).localeCompare(String(b.label));
  const result={domain:c.domain,metrics:metrics.sort(newestFirst),permits,roles:c.roles.size,lastObservedOn:c.lastObservedOn};
  if(includeHistory) {
    result.checks=[...c.status.values()].map(series=>{
      const now=series.get(month), before=series.get(previousMonth);
      if(!now) return null;
      return {...now,previous:before?.value||null,previousOn:before?.observedOn||null,
        changed:!!before && now.value!==before.value};
    }).filter(Boolean);
  }
  return result;
}

export async function monthlyCompanies(scope,rawMonth,domains=[]) {
  const month=profileMonth(rawMonth??utcDay().slice(0,7));
  const detailed=domains.length>0;
  const months=Array.from({length:detailed?12:2},(_,i)=>shift(month,-i));
  const previousMonth=months[1];
  const {tables,limited}=await samples(scope,months.at(-1),month,domains);
  const [facts,batches,estimates,links,pages,ratings,ads,domainsHistory]=tables;
  const companies=new Map(domains.map(name=>[name,bucket(name)]));
  function select(name,observed) {
    const d=marketDomain(name);
    if(!d || (detailed && !domains.includes(d))) return null;
    if(!companies.has(d)) companies.set(d,bucket(d));
    const company=companies.get(d);
    if(observed && observed>String(company.lastObservedOn||'')) company.lastObservedOn=observed;
    return company;
  }
  for(const datum of facts) {
    const f=decode(datum.facts_json);
    const c=select(datum.domain,f.observedOn);
    if(!c) continue;
    if(f.kind==='team'&&!f.metric&&f.observedOn.slice(0,7)===month) {
      c.roles.add(JSON.stringify([f.department||'Leadership',folded(f.label)]));
    }
    if(!Object.hasOwn(metrics,f.metric)) continue;
    const spec=metrics[f.metric];
    const period=f.observedOn.slice(0,7);
    const row={metric:f.metric,kind:spec.kind,label:spec.label,unit:spec.unit,channel:f.channel,
      market:f.market,source:f.source,url:safeSource(f.url)?.href||'',observedOn:f.observedOn};
    if(spec.options) {
      const key=JSON.stringify([peerKey(row),row.url,f.recordRef||null]);
      const series=c.status.get(key)||new Map();
      if(!series.has(period)) series.set(period,{...row,value:f.value,recordRef:f.recordRef||null,expiresOn:f.expiresOn||null});
      c.status.set(key,series);
    } else addSeries(c,period,row,f.amount);
  }
  for(const b of batches) {
    const c=select(b.domain,b.imported);
    if(c) addPermit(c,b);
  }
  function provider(row,metric,kind,label,value,unit,source) {
    const observedOn=date(row.observed);
    const c=select(row.domain,observedOn);
    if(c) addSeries(c,row.month||observedOn.slice(0,7),{
      metric,kind,label,unit,observedOn,source,channel:source,market:'Project',url:'',
    },value);
  }
  for(const r of estimates) {
    provider(r,'labs_keywords','organic','Ranking keywords',r.organic_count,'keywords','DataForSEO Labs');
    provider(r,'labs_organic','organic','Estimated organic traffic',r.organic_etv,'visits','DataForSEO Labs');
    provider(r,'labs_paid','ads','Estimated paid traffic',r.paid_etv,'visits','DataForSEO Labs');
  }
  for(const r of links) provider(r,'saved_referrers','backlinks','Referring domains',r.domains_count,'domains','Link monitor');
  for(const r of pages) {
    provider(r,'sitemap','content','Sitemap URLs',r.urls,'URLs','Sitemap scan');
    provider(r,'sitemap_new','content','New URLs in latest scan',r.new_urls,'URLs','Sitemap scan');
  }
  for(const r of ratings) {
    if(Number(r.rating)<=5) provider(r,'saved_rating','reviews','Listing rating',r.rating,'out of 5','Local review comparison');
    provider(r,'saved_reviews','reviews','Listing reviews',r.reviews_count,'reviews','Local review comparison');
  }
  addAdSamples(ads,select);
  for(const r of domainsHistory) {
    const source='DataForSEO domain history';
    provider(r,'index_keywords','organic','Organic keywords in index',r.organic_keywords,'keywords',source);
    provider(r,'index_paid','ads','Paid keywords in index',r.paid_keywords,'keywords',source);
    provider(r,'index_referrals','backlinks','Indexed referring domains',r.referring_domains,'domains',source);
    provider(r,'index_links','backlinks','Indexed backlinks',r.backlinks,'links',source);
  }
  const results=[...companies.values()].map(c=>summarize(c,months,detailed));
  if(domains.length===2) {
    const peer=results[1], other=new Map();
    for(const row of peer.metrics) {
      if(row.value==null) continue;
      const key=peerKey(row);
      // Multiple listings under the same provider make a direct peer comparison ambiguous.
      other.set(key,other.has(key)?null:row);
    }
    for(const row of results[0].metrics) {
      const match=other.get(peerKey(row));
      row.peer=match?.value??null;
      row.peerOn=match?.observedOn||null;
      row.peerUrl=match?.url||'';
      row.gap=gap(row.value,row.peer);
    }
  }
  return {month,previousMonth,limited,companies:results};
}
