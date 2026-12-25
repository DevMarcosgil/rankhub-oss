// A private preview of _aggregate_ residential statistics. The owner must
// confirm access on each request. No cache, lead lookup or storage of results.
import { one } from '../db.js';
import { unseal } from '../vault.js';
import { callFlexmls, normalizeToken } from '../integrations/flexmls-mcp.js';
import { marketStats, resolveMarket, STAT_TOOLS } from '../realty/flexmls.js';
import { canPlay } from './territory-routes.js';
import { buildRosNativeShellLocals } from './ros-native-shell.js';

const PATH = '/ros/grow/benchmark';
const BOARD = '/ros/grow/territories';
const PERIOD = 12;
const allowed = new Set(['location','compare_location','licensed','month','project','_csrf']);
const fields = {
  ActiveListings: ['Active listings','count'],
  NewListings: ['New listings','count'],
  PendedListings: ['Pending sales','count'],
  SoldListings: ['Sales','count'],
  SoldMedianSoldPrice: ['Median sale price','usd'],
  SoldAverageSoldPrice: ['Average sale price','usd'],
  ActiveMedianListPrice: ['Median active list price','usd'],
  NewMedianListPrice: ['Median new list price','usd'],
  AverageDom: ['Average days on market','days'],
  AverageCdom: ['Cumulative days on market','days'],
  AbsorptionRate: ['Absorption rate','raw'],
  SaleToListPriceRatio: ['Sale to list price','percent'],
  SaleToOriginalListPriceRatio: ['Sale to original list price','percent'],
  SoldSaleVolume: ['Total sales volume','usd'],
  ActiveListVolume: ['Active listings volume','usd'],
  NewListVolume: ['New listings volume','usd'],
};
const errors = {
  licensed:[400,'Confirm that you are licensed and authorized to use this project’s FlexMLS connection.'],
  input:[400,'Enter a city, county or five-digit ZIP for each market. Use different locations and a valid ending month.'],
  connection:[409,'Connect FlexMLS in this business’s settings to compare markets.'],
  access:[409,'FlexMLS rejected the project connection. Check the license and reconnect in Settings.'],
  match:[422,'FlexMLS could not match a location. Try a five-digit ZIP or a city and state.'],
  same:[422,'Both locations matched the same FlexMLS market. Choose a different second market.'],
  empty:[422,'FlexMLS returned no residential figures in that period. Choose another month or location.'],
  provider:[502,'FlexMLS could not return this comparison. Try again later.'],
};
const fail = code => { throw Object.assign(new Error('Benchmark unavailable'),{benchmark:code}); };
const monthKey = date => date.toISOString().slice(0,7);
function shift(month,delta) {
  const [year,index]=month.split('-').map(Number);
  return monthKey(new Date(Date.UTC(year,index-1+delta,1)));
}
function place(raw) {
  if(typeof raw!=='string' || raw.length>100 || /[\r\n\t]/.test(raw)) return '';
  const value=raw.trim().replace(/ +/g,' ');
  if(/^\d{5}$/.test(value)) return value;
  return /^[\p{L}][\p{L}\p{M} .’'-]*(?:, [\p{L} .’-]+)?$/u.test(value) ? value : '';
}
function criteria(body,current) {
  if(body?.licensed!=='1') fail('licensed');
  if(Object.keys(body).some(key=>!allowed.has(key))) fail('input');
  const locations=[place(body.location)];
  if(body.compare_location!=null && body.compare_location!=='') locations.push(place(body.compare_location));
  if(locations.some(x=>!x) || locations[0].toLowerCase()===locations[1]?.toLowerCase()) fail('input');
  const month=body.month==null || body.month==='' ? shift(current,-1) : body.month;
  if(typeof month!=='string' || !/^20\d\d-(0[1-9]|1[0-2])$/.test(month) || month>current) fail('input');
  return {locations,month};
}

// Match the same workspace/project/kind binding used by saveProjectConnection.
// connectionFor() can return an operator environment token on internal plans.
// This preview never accepts that fallback, including in development.
async function projectToken({workspaceId,projectId}) {
  const row=await one(`SELECT c.encrypted_config FROM project_connections c
    JOIN projects p ON p.id=c.project_id AND p.workspace_id=c.workspace_id
    WHERE c.workspace_id=? AND c.project_id=? AND c.kind='flexmls'`,[workspaceId,projectId]);
  if(!row) fail('connection');
  try {
    const saved=unseal(row.encrypted_config,workspaceId+':'+projectId+':flexmls');
    const token=typeof saved?.token==='string' && normalizeToken(saved.token);
    if(token && /^[\x21-\x7e]{8,4096}$/.test(token)) return token;
  } catch { /* A corrupt or misbound connection must be repaired in Settings. */ }
  fail('connection');
}

function calendarMonth(value) {
  if(typeof value!=='string') return '';
  const us=/^(0?[1-9]|1[012])\/(?:(?:0?[1-9]|[12]\d|3[01])\/)?(20\d\d)$/.exec(value);
  if(us) return us[2]+'-'+us[1].padStart(2,'0');
  return /^(20\d\d-(?:0[1-9]|1[012]))(?:-\d\d)?$/.exec(value)?.[1] || '';
}
function numeric(raw,key) {
  if(typeof raw!=='number' && !(typeof raw==='string' && /^\d+(?:\.\d+)?$/.test(raw))) return null;
  const n=Number(raw);
  return Number.isFinite(n) && n>=0 && n<=Number.MAX_SAFE_INTEGER && (fields[key][1]!=='count' || Number.isInteger(n)) ? n : null;
}

// Only merge explicitly requested statistical series. Never forward provider
// metadata, unknown fields, arbitrary errors or listing details to the client.
function series(response,options) {
  if(!Array.isArray(response?.Dates) || !response.Dates.length || response.Dates.length>24) return {error:'missing_series'};
  const safe={Dates:response.Dates.map(calendarMonth)};
  let values=false;
  for(const key of options.split(',')) {
    if(!Object.hasOwn(fields,key) || !Array.isArray(response[key])) continue;
    safe[key]=safe.Dates.map((_,i)=>numeric(response[key][i],key));
    if(safe[key].some(n=>n!=null)) values=true;
  }
  return values ? safe : {error:'missing_series'};
}

async function runBenchmark(scope,input,current) {
  const token=await projectToken(scope);
  const [year,index]=input.month.split('-');
  const options=Object.fromEntries(Object.values(STAT_TOOLS));
  const deadline=Date.now()+45000;
  const call=async(tool,args)=>{
    if(Date.now()>deadline) return {error:'deadline'};
    if(tool!=='SemanticSearchListingMetadata' && !Object.hasOwn(options,tool)) fail('provider');
    const value=await callFlexmls(token,tool,args);
    if(value?.error==='flexmls_token_expired') fail('access');
    if(value?.error) return {error:'provider_failed'};
    return value;
  };
  // Resolve both places before reading any statistics. Reuse each metadata
  // response within this request when the shared market_stats tool resolves it.
  const resolved=[];
  for(const location of input.locations) {
    const args={location,property_type:'A',report_date:index+'/'+year};
    let metadata;
    const market=await resolveMarket(async(tool,params)=>{
      metadata=await call(tool,params);
      return metadata;
    },args);
    if(market.error) fail(market.error==='location_not_found'?'match':'provider');
    if(!place(market.LocationValue)) fail('match');
    const key=market.LocationField+'|'+market.LocationValue.toLowerCase();
    if(resolved.some(r=>r.key===key)) fail('same');
    resolved.push({args,key,metadata,market});
  }
  const markets=await Promise.all(resolved.map(async ({args,metadata,market})=>{
    const result=await marketStats(async(tool,params)=>{
      if(tool==='SemanticSearchListingMetadata') return metadata;
      const response=await call(tool,params);
      return response?.error ? response : series(response,options[tool]);
    },args);
    if(result.error) fail(result.error==='missing_series'?'empty':'provider');
    const byMonth=new Map(result.table.rows.map(row=>[row.month,row]));
    const rows=Array.from({length:PERIOD},(_,i)=>{
      const month=shift(input.month,-i);
      const source=byMonth.get(month);
      const row={month};
      for(const key of Object.keys(fields)) row[key]=source?.[key]??null;
      return row;
    });
    if(!rows.some(row=>Object.keys(fields).some(key=>row[key]!=null))) fail('empty');
    return {
      location:args.location,matched:market.LocationValue,type:market.LocationField,rows,
      unavailable:result.errors.map(item=>item.stat),
    };
  }));
  const comparison={};
  for(const field of Object.keys(fields)) {
    const left=markets[0].rows[0][field];
    const right=markets.length>1 ? markets[1].rows[0][field] : markets[0].rows[1][field];
    comparison[field]=left==null || right==null ? null : Number((left-right).toFixed(3));
  }
  return {month:input.month,partialMonth:input.month===current,markets,comparison,source:'FlexMLS',property:'Residential'};
}

function format(value,key,difference=false) {
  if(value==null) return '—';
  const unit=fields[key][1];
  const rendered=Math.abs(value).toLocaleString('en-US',{maximumFractionDigits:unit==='usd'?0:2});
  return (value<0?'−':difference&&value>0?'+':'')+(unit==='usd'?'$':'')+rendered+
    (unit==='percent'?difference?' pp':'%':'');
}

export function mountMarketBenchmark(app) {
  app.post(PATH, async(req,reply)=>{
    reply.header('Cache-Control','private, no-store').header('X-Robots-Tag','noindex, noarchive');
    if(!canPlay(req)) return reply.code(403).send({error:'owner_only'});
    const scope=req.packScope;
    const projectId=scope.projectId;
    if(req.query?.project!==String(projectId)) return reply.code(404).send({error:'project_not_found'});
    const current=monthKey(new Date());
    let report, issue;
    let month=shift(current,-1);
    try {
      const input=criteria(req.body,current);
      month=input.month;
      report=await runBenchmark(scope,input,current);
    } catch(e) {
      const code=Object.hasOwn(errors,e?.benchmark)?e.benchmark:'provider';
      const [status,message]=errors[code];
      reply.code(status);
      issue={error:code,message};
    }
    if(req.query.format==='json') return issue || report;
    const project=await one('SELECT id,name FROM projects WHERE workspace_id=? AND id=?',[scope.workspaceId,projectId]);
    if(!project) return reply.code(404).send({error:'project_not_found'});
    const backHref=BOARD+'?project='+projectId+'&vertical=realty&month='+month;
    return reply.view('ros/page-market-benchmark.ejs',{
      ...buildRosNativeShellLocals(req,{project,projects:[project]},{projectId,backHref,backLabel:'Territories'}),
      projectId,report,fields,format,issue,backHref,
    });
  });
}

// Grow Classic parity (2026-12-20): the Classic /grow/benchmark page runs the same
// criteria + benchmark engine as the ROS mount above — exports only, no logic change.
export { criteria as benchmarkCriteria, runBenchmark, fields as benchmarkFields, format as benchmarkFormat, errors as benchmarkErrors };
