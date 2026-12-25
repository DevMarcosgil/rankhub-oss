// A Merchant pull covers one keyword. Never promote regular Shopping results
// to ads, or infer a merchant hostname from a display name.
import { q } from '../db.js';
import { marketDomain, evidenceLink } from '../seo/market-evidence.js';

const pageSize=8; // At most 8 x 60 stored items, within the report API's 500-row maximum.
const tabs=[
  {key:'observed-keywords',label:'Paid keywords',title:'Observed Shopping keywords',
    note:'Best absolute paid placement for this merchant or its subdomains in each saved check.'},
  {key:'observed-listings',label:'Listings',title:'Observed Shopping listings',
    note:'Distinct terms per merchant host, location, title and currency on this page. Price is from the newest matching job. A title can cover several products.'},
  {key:'observed-competitors',label:'Competitors',title:'Observed Shopping competitors',
    note:'Common keywords count terms where both domains had paid placements in the same check. Rival terms include all their paid appearances on this page, by location.'},
];
const positive=n=>Number.isSafeInteger(n)&&n>0;
const value=s=>typeof s==='string'&&s.length<=1024 ? s.trim().replace(/\s+/g,' ') : '';
const matches=(host,domain)=>host===domain||host.endsWith('.'+domain);
const parse=data=>{
  try { return typeof data==='string'?JSON.parse(data):data; } catch { return null; }
};

export function shoppingDomain(raw){
  const host=marketDomain(typeof raw==='string'?raw.trim():'');
  if(!host||/\.(?:corp|intranet|arpa|private|localdomain)$/.test(host)||
    /^(?:com|co|net|org|gov|edu|ac)\.[a-z]{2}$/.test(host)||
    /(?:^|\.)google\.[a-z]{2,3}(?:\.[a-z]{2})?$/.test(host)||
    /(?:^|\.)(?:googleadservices\.com|doubleclick\.(?:net|com)|g\.co|googlesyndication\.com|googleusercontent\.com|gstatic\.com|goo\.gl|bit\.ly|t\.co|tinyurl\.com)$/.test(host))return '';
  return host;
}
export function shoppingError(p){
  if(!shoppingDomain(p?.domain))return 'Enter a public merchant hostname without a path or protocol.';
  for(const key of ['location','before_id']){
    const n=p[key];
    if(n===undefined)continue;
    if(!['number','string'].includes(typeof n)||!positive(Number(n))||String(Number(n))!==String(n)||
       (key==='location'&&Number(n)>2147483647))return 'Use a positive integer for '+key+'.';
  }
  return null;
}
function refusal({workspace,project,input}){
  if(!positive(workspace?.id)||!positive(project?.id)||
    (project.workspace_id!=null&&project.workspace_id!==workspace.id))
    return {state:'empty',statusCode:404,message:'Choose a project in this workspace.'};
  const error=shoppingError(input);
  if(error||!tabs.some(t=>t.key===input.tab))
    return {state:'error',statusCode:400,message:error||'Choose a saved Shopping report.'};
}

// Only direct merchant links are useful evidence. Never resolve a redirect,
// expose tracking parameters, or attribute Google Shopping itself as a store.
function directLink(raw,declared){
  if(typeof raw!=='string'||raw.length>2048||!/^https?:\/\/[a-z0-9.-]+(?:[/?#]|$)/i.test(raw)||/[\\\s]/.test(raw))return null;
  try{
    const link=new URL(raw);
    const host=shoppingDomain(link.hostname);
    if(!host||(declared&&!matches(host,declared))||/^(?:redirect|redir|tracker|clicktrack)\./.test(host)||
        /(?:^|\/)(?:goto|go|aclk|pagead|redirect|redir|url|out|track)(?:\/|$)|:\/\//i.test(decodeURIComponent(link.pathname))||
        [...link.searchParams.keys()].some(k=>/^(?:adurl|url|to|target|destination|dest|next|redirect(?:_url|_uri)?)$/i.test(k)))return null;
    const url=evidenceLink(raw,host);
    return url?{domain:host,url}:null;
  }catch{return null;}
}

function placement(item){
  const declared=shoppingDomain(item.domain);
  if(item.domain&&!declared)return null;
  let link;
  for(const raw of [item.source_url,item.seller_url,item.url,item.shopping_url]){
    link=directLink(raw,declared);
    if(link)break;
  }
  const domain=declared||link?.domain;
  if(!domain)return null;
  const amount=item.price;
  const price=(typeof amount==='number'||(typeof amount==='string'&&/^\d+(?:\.\d+)?$/.test(amount)))&&
    Number(amount)>0&&Number.isFinite(Number(amount))?Number(amount):null;
  const currency=value(item.currency).toUpperCase();
  return {domain,url:link?.url||null,position:positive(item.rank_absolute)?item.rank_absolute:null,
    seller:value(item.seller)||null,title:value(item.title)||null,price,currency:/^[A-Z]{3}$/.test(currency)?currency:null};
}

function collect(jobs,domain){
  const keywords=[],listings=new Map(),rivals=new Map(),checks=[],seen=new Set();
  for(const {run,payload,result,updated} of jobs){
    const keyword=value(payload.keyword),term=keyword.toLowerCase();
    const date=updated?new Date(updated):null;
    if(!term||!date||!Number.isFinite(date.getTime())||result?.error||!Array.isArray(result?.items)||
       (result.noResults&&result.items.length)||
       (result.kind!=null&&result.kind!=='merchant'))continue;
    // task_post may reuse a cached provider task for a day.
    const id=value(payload.taskId);
    if(id&&seen.has(id))continue;
    if(id)seen.add(id);
    const location=positive(payload.location)?payload.location:null;
    const trace={location,timestamp:date.toISOString(),run};
    const check={...trace,keyword,paid:0,other:0,unattributed:0,target:0};
    const peers=new Set();
    let best;
    for(const item of result.items.slice(0,60)){
      if(!item||item.error)continue;
      if(item.type==='google_shopping_serp')check.other++;
      if(item.type!=='google_shopping_paid')continue;
      check.paid++;
      const ad=placement(item);
      if(!ad){check.unattributed++;continue;}
      if(!matches(ad.domain,domain)){peers.add(ad.domain);continue;}
      check.target++;
      if(!best||(ad.position??Infinity)<(best.position??Infinity))best=ad;
      if(!ad.title)continue;
      const key=JSON.stringify([location,ad.domain,ad.title.toLowerCase(),ad.currency]);
      if(!listings.has(key))listings.set(key,{...trace,domain:ad.domain,title:ad.title,url:ad.url,
        price:ad.price,currency:ad.currency,terms:new Set()});
      listings.get(key).terms.add(term);
    }
    checks.push(check);
    if(best)keywords.push({...trace,keyword,...best});
    for(const peer of peers){
      const key=JSON.stringify([location,peer]);
      if(!rivals.has(key))rivals.set(key,{domain:peer,location,terms:new Set(),common:new Set(),checks:0});
      const rival=rivals.get(key);
      rival.terms.add(term);
      if(best){rival.common.add(term);rival.checks++;}
    }
  }
  return {
    keywords,checks,
    listings:[...listings.values()].map(({terms,...row})=>({...row,count:terms.size})).sort((a,b)=>b.count-a.count),
    competitors:[...rivals.values()].filter(r=>r.checks).map(r=>({domain:r.domain,common:r.common.size,
      shoppingKeywords:r.terms.size,location:r.location,checks:r.checks})).sort((a,b)=>b.common-a.common||b.checks-a.checks),
  };
}

const labels={keyword:'Keyword',position:'Position',seller:'Shop name',url:'Merchant page',title:'Product title',
  price:'Price',currency:'Currency',domain:'Domain',location:'Location code',timestamp:'Saved (UTC)',run:'Job',
  count:'Keywords',common:'Common keywords',shoppingKeywords:'Rival paid terms',checks:'Shared checks',
  paid:'Paid',other:'Regular listings',unattributed:'Paid without a host',target:'Target paid'};
const columns=keys=>keys.split(' ').map(key=>({key,label:labels[key]}));
const fields={
  keywords:'keyword position seller url title price currency domain location timestamp run',
  listings:'title price currency url count domain location timestamp run',
  competitors:'domain common shoppingKeywords location checks',
};

// The query supplies at most one page plus the look-ahead row. Recheck job
// metadata here so malformed or unscoped legacy rows cannot count as evidence.
export function shoppingPage(context,rows){
  const refused=refusal(context);
  if(refused)return refused;
  const {workspace,project,input}=context;
  const domain=shoppingDomain(input.domain),location=Number(input.location)||null;
  const tab=tabs.find(t=>t.key===input.tab),key=input.tab.slice('observed-'.length);
  const scoped=[];
  for(const row of rows){
    const payload=parse(row.payload);
    if(row.workspace_id!==workspace.id||row.type!=='dfs_task'||row.state!=='done'||
      payload?.kind!=='merchant'||payload.projectId!==project.id||!positive(row.id)||
      (input.before_id&&row.id>=Number(input.before_id))||(location&&payload.location!==location))continue;
    scoped.push({run:row.id,payload,result:parse(row.result),updated:row.updated_at});
    if(scoped.length>pageSize)break;
  }
  const next=scoped.length>pageSize?scoped[pageSize-1].run:null;
  const jobs=scoped.slice(0,pageSize);
  const result=collect(jobs,domain);
  const checks=result.checks,observed=result[key];
  const unknown=checks.filter(c=>!c.location).length;
  const computed='Only paid Shopping placements in up to eight completed jobs for this project per page. '+
    'Regular listings and paid items without a merchant host are shown separately. Counts are page totals. '+
    'Dates show when a job was saved. Links omit tracking queries and fragments. Repeated task IDs count once per page. A missing match says nothing about other keywords or dates. '+
    (location?'Only saved location '+location+' is included. Checks without a location are excluded.':
      'Older checks without a saved location remain unknown. No location is inferred.');
  const url=(tab,before)=>'/ads/pla-research?'+new URLSearchParams({project:project.id,tab,domain,
    ...(location&&{location}),...(before&&{before_id:before})});
  return {
    state:checks.length?'ok':'empty',target:domain,headMethod:'get',computed,
    message:observed.length?undefined:'No matches on this page. Review check coverage and older jobs if available.',
    tabs:tabs.map(t=>({key:t.key,label:t.label,href:url(t.key,input.before_id)})),
    actions:[...(next?[{label:'Older jobs',href:url(input.tab,next)}]:[]),
      ...(input.before_id?[{label:'Newest jobs',href:url(input.tab)}]:[])],
    source:{name:'Saved DataForSEO Merchant checks',cost:0,cached:true,fetchedAt:checks[0]?.timestamp||null},
    extra:{before_id:next,jobCount:jobs.length,unknownLocations:unknown,skipped:jobs.length-checks.length},
    kpis:[
      {label:'Checks',value:checks.length,sub:(jobs.length-checks.length)+' invalid or repeated jobs skipped'},
      {label:'Checks with this merchant',value:result.keywords.length,sub:'paid placements only'},
      {label:'Unknown locations',value:unknown,sub:'on this page'},
      {label:'Unidentified paid listings',value:checks.reduce((n,c)=>n+c.unattributed,0),sub:'excluded from merchant totals'},
    ],
    tables:[
      {title:tab.title,columns:columns(fields[key]),rows:observed,note:tab.note},
      {title:'Shopping check coverage',columns:columns('keyword location paid other unattributed target timestamp run'),
        rows:checks,note:'Paid includes placements without a known merchant. Target paid counts only identified placements for this host or its subdomains.'},
    ],
  };
}

export async function shoppingObservations(context={}){
  const refused=refusal(context);
  if(refused)return refused;
  const {workspace,project,input}=context;
  const filters=[],values=[project.id,workspace.id];
  if(input.location){filters.push("AND JSON_EXTRACT(j.payload,'$.location')=?");values.push(Number(input.location));}
  if(input.before_id){filters.push('AND j.id<?');values.push(Number(input.before_id));}
  const rows=await q(`SELECT j.id,j.workspace_id,j.type,j.state,j.payload,j.result,j.updated_at
    FROM jobs j JOIN projects p ON p.workspace_id=j.workspace_id AND p.id=?
    WHERE j.workspace_id=? AND j.type='dfs_task' AND j.state='done'
      AND JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.kind'))='merchant'
      AND JSON_TYPE(JSON_EXTRACT(j.payload,'$.projectId'))='INTEGER'
      AND JSON_EXTRACT(j.payload,'$.projectId')=p.id
      ${filters.join(' ')} ORDER BY j.id DESC LIMIT ?`,[...values,pageSize+1]);
  return shoppingPage(context,rows);
}
