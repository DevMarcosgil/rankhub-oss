// A private starting position, frozen when the owner starts a game. Map samples
// measure visibility. No score below is an estimate of a rival's finances.
// Never load licensed listing data here. Game history survives feed revocation.
import { one, q } from '../db.js';
import { fail } from '../crm/store.js';
import { appsFor } from '../entitlements.js';
import { directOwner } from '../launch/feature-panel.js';
import { marketDomain } from '../seo/market-evidence.js';
import { readCompanySiteSignals } from '../seo/market-history.js';
import { companyBoard, profileMap } from '../ros/company-profiles.js';
import { distanceKm, priorMonth } from '../ros/territory-board.js';
import { normalizeRuns } from '../ros/territory-signals.js';
import { mode } from '../ros/campaign-engine.js';
import { campaignBook } from '../ros/campaign-store.js';
import { readStrategyResources } from '../ros/strategy-resources.js';

const ids = s => [s.workspaceId, s.projectId];
const clamp = (n, max) => Math.min(max, Math.max(0, Math.round(n)));
const count = (n, word) => n+' '+word+(n===1?'':'s');
const coordinate = x => Math.round(x*100)/100 || 0;
const near = (point, area) => distanceKm(point, area)<=area.radius;
const visibility = (hits, total) => 20+Math.round(60*hits/total);
const safeName = (text, fallback) => {
  const name=String(text||'').normalize('NFC').replace(/[^\p{L}\p{N}\p{M} .,()&’'-]+/gu,' ').replace(/\s+/g,' ').trim();
  if(/@|https?:|[<>]|(?:\d\D*){10}/i.test(text)||!name) return fallback;
  return name.slice(0,72).replace(/[\uD800-\uDBFF]$/,'').trim();
};

async function access(s, req) {
  if(s?.canManageTeam!==true || s.role!=='owner' || ![s.userId,...ids(s)].every(id=>Number.isSafeInteger(id)&&id>0) ||
      (req && (!directOwner(req.auth) || req.auth.workspace.id!==s.workspaceId ||
        req.auth.user.id!==s.userId || !req.apps?.has('seo') || (req.ros && req.ros.access?.grow!=='full'))))
    fail(403,'Sign in as the business owner.');
  const owner=await one(`SELECT u.id FROM users u
    JOIN workspace_members m ON m.workspace_id=u.workspace_id AND m.user_id=u.id AND m.role='owner'
    JOIN workspaces w ON w.id=u.workspace_id AND w.delete_requested_at IS NULL
    WHERE u.workspace_id=? AND u.id=? AND u.role='owner' AND u.deactivated_at IS NULL`,[s.workspaceId,s.userId]);
  if(!owner) fail(403,'Sign in as the business owner.');
  const project=await one(`SELECT p.name,p.domain,c.trade FROM projects p
    LEFT JOIN contractor_setups c ON c.workspace_id=p.workspace_id AND c.project_id=p.id
    WHERE p.workspace_id=? AND p.id=?`,ids(s));
  if(!project) fail(404,'Business not found.');
  const apps=await appsFor(s.workspaceId);
  if(!apps.has('seo')) fail(403,'Enable SEO to use this market.');
  const field=apps.has('field') && apps.has('crm') && req?.apps.has('field') && req.apps.has('crm')
    && (!req.ros || req.ros.access?.jobs==='full') && !['own','assigned'].includes(req.ros?.role?.jobScope)
    && req.canOpenRelated?.('/ros/jobs');
  return {project,field,roster:field && req.canOpenRelated?.('/ros/grow/resources')};
}

async function capacity(s, permissions, player, add, month) {
  if(!permissions.field) return;
  const jobs=await one(`SELECT COUNT(*) n FROM field_jobs WHERE workspace_id=? AND project_id=?
    AND deleted_at IS NULL AND merged_into_id IS NULL AND date_completed BETWEEN ? AND UTC_DATE()`,
    [...ids(s),month+'-01']);
  add('Field · '+month,count(Number(jobs.n),'completed job')+' so far. Compare this with practice demand before choosing a target.');
  if(!permissions.roster) return;
  // Keep the working owner once. Exclude workspace-only accounts, unavailable
  // assets, financial inventory and unrelated stock units.
  const roster=await readStrategyResources({...s,canMoney:false});
  const free=r=>Number(r.availableMilli)>=1000;
  const staff=roster.people.filter(r=>r.key!=='member:'+s.userId && free(r) &&
    (r.source!=='Team account'||r.crews.length)).length;
  const vehicles=roster.equipment.filter(r=>r.key.startsWith('vehicle:'));
  const kits=roster.inventory.filter(r=>r.local && /^kits?$/i.test(r.unit.trim()));
  player.staff=Math.min(100,staff+1);
  if(vehicles.length) player.vans=Math.min(100,vehicles.filter(free).length);
  if(kits.length) player.stock=Math.min(5000,kits.reduce((sum,r)=>sum+Math.floor(Number(r.availableMilli)/1000),0));
  add('Resource board','Owner plus available project workers. '+(vehicles.length?'Available vehicles stand in for vans. ':'Practice van. ')+
    (kits.length?'Only whole available local kits count.':'Practice stock. No local kit count.'));
}

async function campaignEvidence(s, vertical, today, add) {
  const {campaigns}=await campaignBook(s,vertical);
  const rounds=campaigns.flatMap(c=>c.rounds).filter(r=>r.day<=today);
  if(!rounds.length) return;
  const month=rounds.map(r=>r.day.slice(0,7)).sort().at(-1);
  const recent=rounds.filter(r=>r.day.startsWith(month+'-'));
  const sum=k=>recent.reduce((n,r)=>n+r[k],0);
  add('Campaigns · '+month,sum('qualified')+' qualified leads and '+count(sum('won'),'win')+
    ' in recorded rounds. Check these against modeled opportunities.');
}

// Restrict the saved grid input to the same native measurement bounds as the
// territory board. A failed scan cannot erase a successful older sample.
async function mapEvidence(s, month) {
  const rows=await q(`SELECT r.id,r.project_id,r.keyword,r.grid,r.run_at FROM map_rank_runs r
    JOIN projects p ON p.id=r.project_id WHERE p.workspace_id=? AND p.id=?
    AND r.run_at>=? AND r.run_at<=UTC_TIMESTAMP() ORDER BY r.run_at DESC,r.id DESC LIMIT 501`,
    [...ids(s),priorMonth(month)+'-01']);
  const diagnostics={};
  const all=normalizeRuns(rows,diagnostics).filter(r=>Math.abs(r.lat)<=85);
  const period=all[0]?.month;
  return {samples:all.filter(r=>r.month===period),period,diagnostics};
}

async function centers(s, realty, samples) {
  const areas=[];
  const insert=(name,lat,lon,radius)=>{
    const label=safeName(name,'Market '+(areas.length+1));
    if(areas.length===8 || areas.some(a=>a.name.toLowerCase()===label.toLowerCase()) ||
      !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat)>85 || Math.abs(lon)>180) return;
    if(Number.isFinite(radius)&&radius>=0&&radius<=250) areas.push({name:label,lat,lon,radius});
  };
  if(!realty) {
    const saved=await q(`SELECT name,lat,lon,radius_km FROM strategy_areas
      WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY name,id LIMIT 8`,ids(s));
    for(const a of saved) insert(a.name,+a.lat,+a.lon,+a.radius_km);
  }
  const grids=await q(`SELECT city,lat,lon,radius_km FROM map_rank_grids WHERE workspace_id=? AND project_id=?
    ORDER BY is_default DESC,id DESC LIMIT 50`,ids(s));
  for(const g of grids) {
    const center={lat:+g.lat,lon:+g.lon};
    if(!areas.some(a=>near(center,a))) insert(g.city,center.lat,center.lon,+g.radius_km);
  }
  // Fall back to broad grid clusters. Never derive geography from job pins,
  // private business addresses, campaign notes or MLS imports.
  for(const p of samples) {
    if(areas.length===8) break;
    if(!areas.some(a=>near(p,a))) insert('Grid '+(areas.length+1),Math.round(p.lat*10)/10,Math.round(p.lon*10)/10,10);
  }
  return areas;
}

const measurements=[
  ['labs_keywords','ranking keywords'],['index_keywords','indexed keywords'],
  ['saved_referrers','referring domains'],['index_referrals','indexed referring domains'],
  ['saved_reviews','listing reviews'],['labs_paid','estimated paid visits'],['sitemap','sitemap URLs'],
];
function seoFacts(company) {
  return measurements.flatMap(([key,label])=>{
    const metric=company.metrics.find(m=>m.metric===key && (m.value!=null||m.previous!=null));
    if(!metric) return [];
    const value=metric.value??metric.previous;
    const day=metric.observedOn||metric.previousOn;
    const change=metric.delta==null?'':' ('+(metric.delta>0?'+':'')+metric.delta+')';
    return [{value,detail:value+' '+label+change+' on '+day}];
  });
}

async function market(s, project, game, add, month) {
  const realty=game.vertical==='realty';
  const {samples,period,diagnostics}=await mapEvidence(s,month);
  const owner=marketDomain(project.domain);
  const peers=new Map();
  function peer(raw) {
    const domain=marketDomain(raw);
    if(!domain || domain.length>72 || domain===owner || domain===game.player.name.toLowerCase()) return null;
    if(!peers.has(domain)) peers.set(domain,{domain,hits:0,seen:false,watched:false,facts:[],offices:[],permits:[]});
    return peers.get(domain);
  }
  for(const p of samples) {
    // Multiple branches from a domain count at most once per query and point.
    const seen=new Set();
    for(const r of p.rivals) {
      const rival=peer(r.domain);
      if(!rival) continue;
      rival.seen=true;
      if(r.position>3 || seen.has(rival.domain)) continue;
      seen.add(rival.domain);
      rival.hits++;
    }
    p.contested=seen.size>0;
  }
  if(samples.length) {
    const top=samples.filter(p=>p.ours!=null&&p.ours<=3).length;
    game.player.seo=visibility(top,samples.length);
    add('Map ranks · '+period,top+' of '+samples.length+' samples in the top three. SEO starts at 20 plus 60 times this fraction.'+
      (diagnostics.truncated?' Sample capped.':''));
  }
  const watched=await q(`SELECT w.domain FROM competitor_watch w JOIN projects p ON p.id=w.project_id
    WHERE p.workspace_id=? AND p.id=? ORDER BY w.domain LIMIT 100`,ids(s));
  for(const row of watched) {
    const rival=peer(row.domain);
    if(rival) rival.watched=true;
  }
  const board=await companyBoard(s,month);
  if(!samples.length) {
    const own=board.companies.find(c=>c.domain===owner);
    const rank=own?.metrics.find(m=>['labs_keywords','index_keywords'].includes(m.metric) && (m.value!=null||m.previous!=null));
    if(rank) {
      const terms=rank.value??rank.previous;
      game.player.seo=25+clamp(10*Math.log10(1+terms),55);
      add('Search reach · '+(rank.observedOn||rank.previousOn),terms+' ranking keywords in saved SEO data. No usable recent grid. Each tenfold increase adds about 10 points above 25, up to 80.');
    } else add('Map ranks','No usable grid or keyword count in this or the prior month. Your starting SEO is fictional.');
  }
  for(const c of board.companies) {
    const facts=seoFacts(c);
    const rival=facts.length && peer(c.domain);
    if(rival) rival.facts=facts;
  }
  const locations=await profileMap(s,month);
  for(const key of realty?['offices']:['offices','permits']) {
    for(const point of locations[key]) {
      if(!Number.isFinite(point.lon) || point.observedOn>game.asOf) continue;
      const rival=peer(point.domain);
      if(rival) rival[key].push(point);
    }
  }
  const areas=await centers(s,realty,samples);
  const candidates=[...peers.values()];
  for(const a of areas) {
    const inside=samples.filter(p=>near(p,a));
    const contested=inside.filter(p=>p.contested).length;
    const nearby=candidates.filter(r=>r.offices.some(p=>near(p,a))||r.permits.some(p=>near(p,a))).length;
    const competition=(inside.length ? 20+55*contested/inside.length : 35)+Math.min(20,5*nearby);
    game.areas.push({name:a.name,lat:coordinate(a.lat),lng:coordinate(a.lon),radiusKm:a.radius,competition:clamp(competition,100),demand:realty?12:30});
  }
  if(areas.length) add('Market centers',count(areas.length,'territory or grid area')+' with rounded centers. Competition starts at 20 plus 55 times the fraction with a top-three rival, or 35 without samples. Each nearby rival adds 5 for office or permit evidence, up to 20 extra.');
  const weight=r=>r.hits*1000+Number(r.watched)*100+Math.min(40,r.offices.length+r.permits.length)+r.facts.length;
  const chosen=candidates.sort((a,b)=>weight(b)-weight(a)||a.domain.localeCompare(b.domain)).slice(0,6);
  // Preserve location, even if the same firms turn up across the city. Raw rank
  // cells, exact locations, and actual contacts never enter the saved timeline.
  for(const [index,a] of areas.entries()) {
    const cells=samples.filter(p=>near(p,a));
    const points=n=>cells.length?Math.round(30*n/cells.length):0;
    const mine=points(cells.filter(p=>p.ours!=null&&p.ours<=3).length);
    const presence=[mine,...chosen.map(r=>{
      const hits=cells.filter(p=>p.rivals.some(x=>x.position<=3&&marketDomain(x.domain)===r.domain)).length;
      const local=r.offices.some(p=>near(p,a)) || r.permits.some(p=>near(p,a));
      return points(hits)+(local?10:0);
    })];
    if(presence.some(Boolean))game.areas[index].presence=presence;
  }
  if(game.areas.some(a=>a.presence))add('Local search head start','Each firm starts with up to 30 search points per area based on top-three frequency. Nearby office or permit observations add 10 to a rival. These effects fade over time. Every firm starts with zero simulated sales.');
  if(chosen.length) add('Rival signals','Saved map, watchlist and company evidence. SEO uses top-three frequency or a practice base, plus small bonuses for search reach and sampled service links.'+
    (board.limited?' Company sample capped.':''));
  for(const r of chosen) {
    const details=[];
    if(r.watched) details.push('Watched');
    if(r.seen) details.push('top three in '+r.hits+'/'+samples.length);
    details.push(...r.facts.slice(0,2).map(f=>f.detail));
    if(r.offices.length) details.push(count(r.offices.length,'office observation'));
    if(r.permits.length) details.push(count(r.permits.length,'permit group')+' in '+month);
    const signals=r.watched?await readCompanySiteSignals(s,r.domain):[];
    const links=signals.filter(f=>f.kind==='content'&&f.label!=='Service link absent from sample').length;
    if(signals.length) details.push('Firecrawl '+signals[0].observedOn+' · '+count(links,'service link'));
    const reach=r.facts[0]?.value??0;
    const base=r.seen?visibility(r.hits,samples.length):35;
    const seo=clamp(base+Math.min(12,3*Math.log10(1+reach))+Math.min(5,links),100);
    game.rivals.push(opponent(r.domain,game.rivals.length,realty,seo));
    add(r.domain,details.join(' · '));
  }
}

function opponent(name, index, realty, seo) {
  const staff=2+index%2;
  return {name,cash:18000+index*2000,staff,vans:realty?0:staff,stock:realty?0:staff*8,
    seo,style:['balanced','brand','price','expansion'][index%4]};
}

function practice(game, add) {
  const realty=game.vertical==='realty';
  const saved=game.areas.length, observed=game.rivals.length;
  for(const [i,name] of ['North Market','Central Market','South Market','East Market','West Market'].entries()) {
    if(game.areas.length>=3) break;
    if(game.areas.some(a=>a.name.toLowerCase()===name.toLowerCase())) continue;
    game.areas.push({name,lat:null,lng:null,demand:(realty?[12,18,8]:[30,48,22])[i%3],competition:[35,62,25][i%3]});
  }
  for(const name of realty?['Birch Realty','Orchard Homes','Juniper Realty']:['River Works','Juniper Services','Birch Repair']) {
    if(game.rivals.length>=2) break;
    if(name.toLowerCase()===game.player.name.toLowerCase()) continue;
    const index=game.rivals.length;
    game.rivals.push(opponent(name,index,realty,35+index*10));
  }
  add('Practice inputs',count(game.areas.length-saved,'fictional area')+' and '+count(game.rivals.length-observed,'fictional rival')+
    ' added. Cash, demand, rival resources and behavior are fictional. Scores model competition, never market share.');
}

export async function marketSources(scope, vertical, req) {
  const permissions=await access(scope,req);
  const {project}=permissions;
  const industry=project.trade==='realty'?'realty':'services';
  const choice=vertical===undefined?industry:mode(vertical);
  const realty=choice==='realty';
  const asOf=new Date().toISOString().slice(0,10);
  const game={vertical:choice,seed:17,turns:12,goal:'profit',difficulty:'even',asOf,
    player:{name:safeName(project.name,'Your company'),cash:12000,staff:1,vans:realty?0:1,stock:realty?0:8,seo:25},
    rivals:[],areas:[],evidence:[]};
  const add=(label,detail)=>game.evidence.push({label,detail});
  if(realty) add('Real estate','Licensed MLS information stays on the realty screen. This game uses no listing records or sales figures from that feed.');
  if(choice===industry) {
    await market(scope,project,game,add,asOf.slice(0,7));
    if(!realty) await capacity(scope,permissions,game.player,add,asOf.slice(0,7));
  } else add('Industry switch','The project uses a different industry. Geography, resources, SEO and rivals start from practice settings.');
  await campaignEvidence(scope,choice,asOf,add);
  practice(game,add);
  return game;
}
