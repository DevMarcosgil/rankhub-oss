// A saved run is evidence only of the keywords actually checked. Keywords
// returned by Labs without a SERP check are excluded, even if they have titles.
import { q } from '../db.js';
import { locationName } from '../data/locations.js';
import { adHistoryError } from './ad-history-filters.js';

const PAGE_SIZE = 30;
const keywordOf = row => typeof row?.keyword === 'string' ? row.keyword.trim() : '';
const text = value => typeof value === 'string' ? value : null;
const array = value => Array.isArray(value) ? value : [];
const place = code => code == null ? 'Unknown' : locationName(code);
function safeLanding(raw) {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function checksForRun(run, phrase) {
  let meta = run.meta;
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta); } catch { return []; }
  }
  const byKeyword = new Map();
  function group(row) {
    const keyword = keywordOf(row), key = keyword.toLowerCase();
    if (!key || (phrase && key !== phrase)) return null;
    if (!byKeyword.has(key)) byKeyword.set(key,{keyword,items:[],checks:[]});
    return byKeyword.get(key);
  }
  for (const item of array(meta?.checked)) group(item)?.checks.push(item);
  for (const ad of array(meta?.ads)) group(ad)?.items.push(ad);
  return [...byKeyword.values()];
}

export function adObservations(runs, phrase) {
  const checks = [], copies = [];
  for (const run of runs) {
    const stamp = new Date(run.created_at).toISOString();
    for (const {keyword,items,checks:attempts} of checksForRun(run,phrase)) {
      // A provider error can contain request details. Expose only the outcome.
      const failed = attempts.some(c => c.error || !Number.isInteger(c.ads) || c.ads < 0);
      const reported = attempts.reduce((n,c) => n + (Number.isInteger(c.ads) && c.ads >= 0 ? c.ads : 0),0);
      const status = failed ? (items.length ? 'Partial check' : 'Check failed') :
        attempts.length && reported !== items.length ? (items.length ? 'Partial copy' : 'Copy unavailable') :
        items.length ? 'Ads seen' : 'No ads seen';
      const check = !failed && attempts.length === 1 ? attempts[0] : null;
      const observed = typeof check?.fetchedAt === 'string' ? Date.parse(check.fetchedAt) : NaN;
      const common = {
        observedAt:Number.isFinite(observed) ? new Date(observed).toISOString().slice(0,19).replace('T',' ') : null,
        cachedCheck:typeof check?.cached === 'boolean' ? (check.cached ? 'Yes' : 'No') : null,
        run:run.id, keyword, date:stamp.slice(0,10), time:stamp.slice(11,19), location:place(run.location_code),
        locationCode:run.location_code, cached:run.cached ? 'Yes' : 'No',
        source:run.kind === 'copies' ? 'Tracked keywords' : 'Domain research',
      };
      checks.push({...common,status,ads:failed ? null : attempts.length ? reported : items.length});
      for (const ad of items) {
        copies.push({...common,domain:text(ad.domain),title:text(ad.title),
          description:text(ad.description),position:Number.isInteger(ad.rank) ? ad.rank : null,url:safeLanding(ad.url)});
      }
    }
  }
  return {checks,copies};
}

async function readPage(workspace,project,filters,keyword) {
  const where = [];
  const values = [workspace.id,project.id];
  for (const [sql,value] of [
    ['location_code = ?', filters.location], ['id < ?', filters.before_id],
    ['created_at >= ?', filters.from && filters.from+' 00:00:00'],
    ['created_at <= ?', filters.to && filters.to+' 23:59:59'],
  ]) {
    if (value) { where.push(sql); values.push(value); }
  }
  if (keyword) {
    // Apply the phrase filter before the page limit, escaping literal wildcards.
    where.push("JSON_SEARCH(LOWER(CAST(meta AS CHAR CHARACTER SET utf8mb4)), 'one', ?, '!', '$.checked[*].keyword', '$.ads[*].keyword') IS NOT NULL");
    values.push(keyword.replace(/[!%_]/g,'!$&'));
  }
  const rows = await q(`SELECT id, created_at, location_code, kind, cached, meta FROM ads_history
    WHERE workspace_id = ? AND project_id = ? AND kind IN ('copies','search')
    ${where.length ? 'AND '+where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`,[...values,PAGE_SIZE+1]);
  return {runs:rows.slice(0,PAGE_SIZE),next:rows.length > PAGE_SIZE ? rows[PAGE_SIZE-1].id : null};
}

export async function keywordAdHistory({workspace,project,query,tabs}) {
  const computed = 'Only saved search checks for this project are included. Dates show when each run was saved in UTC. Fetched shows the original observation time where recorded. A cached result can reuse an earlier observation. A missing date says nothing about whether an ad ran.';
  const base = {view:'ads-keyword-history',tabs,headMethod:'get',computed,source:{name:'Saved search checks',cost:0,cached:true,fetchedAt:null}};
  if (!project || (query.project != null && String(query.project) !== String(project.id))) {
    return {...base,state:'empty',statusCode:404,message:'Select a project to see its saved checks.'};
  }
  const error = adHistoryError(query);
  const url = '/ads/advertising-research?project='+project.id+'&tab=keyword-history';
  const clear = {label:'Clear filters',href:url};
  if (error) return {...base,state:'error',statusCode:400,message:error,actions:[clear]};
  const keyword = (query.keyword || '').trim().toLowerCase();
  const places = await q(`SELECT DISTINCT location_code FROM ads_history
    WHERE workspace_id = ? AND project_id = ? AND kind IN ('copies','search') AND location_code IS NOT NULL
    ORDER BY location_code`,[workspace.id,project.id]);
  const codes = new Set(places.map(p => p.location_code));
  if (query.location) codes.add(Number(query.location));
  const headFields = [
    {type:'select',name:'location',label:'Saved location',value:query.location || '',options:[
      {label:'All locations',value:''},...[...codes].map(code=>({value:code,label:place(code)}))]},
    {type:'date',name:'from',label:'From (UTC)',value:query.from || ''},
    {type:'date',name:'to',label:'Through (UTC)',value:query.to || ''},
  ];
  const {runs,next} = await readPage(workspace,project,query,keyword);
  const {copies,checks} = adObservations(runs,keyword);
  const fields = new URLSearchParams();
  for (const key of ['keyword','location','from','to']) if (query[key]) fields.set(key,query[key]);
  const actions = [];
  if (next) actions.push({label:'Older checks',href:url+'&before_id='+next+'&'+fields});
  if (query.before_id) actions.push({label:'Newest checks',href:url+'&'+fields});
  if (fields.size) actions.push(clear);
  actions.push({label:'Review tracked keywords',href:'/ads/advertising-research?project='+project.id+'&tab=money'});
  const columns = [
    {key:'date',label:'Date'},{key:'time',label:'Saved at (UTC)'},{key:'keyword',label:'Keyword'},{key:'location',label:'Location'},
  ];
  const trace = [{key:'source',label:'Check type'},{key:'observedAt',label:'Fetched (UTC)'},{key:'cachedCheck',label:'Cached check'},{key:'cached',label:'Cached run'},{key:'run',label:'Run'}];
  return {
    ...base,headFields,actions,target:project.name || project.domain,
    state:checks.length ? 'ok' : 'empty', message:checks.length ? undefined : 'No saved checks match these filters. Try another keyword or date range. A missing check is different from a check that found no ads.',
    source:{...base.source,fetchedAt:runs[0]?.created_at || null},
    extra:{before_id:next,runCount:runs.length},
    kpis:[
      {label:'Keyword checks',value:checks.length,sub:'on this page'},
      {label:'Captured ads',value:copies.length,sub:'including saved repeats'},
      {label:'Advertisers',value:new Set(copies.map(a=>a.domain).filter(Boolean)).size,sub:'distinct domains'},
      {label:'Checks with gaps',value:checks.filter(c=>!['No ads seen','Ads seen'].includes(c.status)).length,sub:'failed or incomplete'},
    ],
    tables:[
      {title:'Saved keyword ads',columns:[...columns,{key:'domain',label:'Advertiser'},{key:'title',label:'Title'},
        {key:'description',label:'Description'},{key:'position',label:'Ad position',align:'right',kind:'int'},
        {key:'url',label:'Landing page'},...trace],rows:copies,note:computed},
      {title:'Check coverage',columns:[...columns,{key:'status',label:'Result'},{key:'ads',label:'Reported ads',align:'right',kind:'int'},...trace],
        rows:checks,note:'A failed check has no reliable count. Copy unavailable means an ad was counted but its text was missing.'},
    ],
  };
}
