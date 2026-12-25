// Bounded read of stored evidence. Never send a request, enqueue a refresh,
// expose provider documents or infer staff and office counts from names.
import { one, q } from '../db.js';
import { appsFor } from '../entitlements.js';
import { marketDomain } from './market-evidence.js';

const id = n => ['string','number'].includes(typeof n) && /^[1-9]\d*$/.test(n) && Number.isSafeInteger(Number(n));
const host = value => marketDomain(typeof value === 'string' ? value.trim() : '');
const month = value => typeof value === 'string' && /^\d{4}-(?:0[1-9]|1[0-2])$/.test(value);
const list = value => Array.isArray(value) ? value : [];
const number = value => (typeof value === 'number' || typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)) &&
  Number.isFinite(Number(value)) && Number(value)>=0 ? Number(value) : null;
const rank = (n, bound) => Number.isInteger(n) && n>0 && n<=bound;
const lines = entries => entries.filter(([n])=>number(n)!=null).map(([n,label])=>number(n)+' '+label).join(' · ');
function decode(raw) {
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}
function day(raw) {
  if (!raw || !(raw instanceof Date || typeof raw === 'string')) return '';
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) return '';
  const iso = date.toISOString().slice(0,10);
  return /^\d{4}-\d\d-\d\d$/.test(iso) ? iso : '';
}
function urlOn(value, domain) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return null;
  try {
    const url=new URL(value);
    return !url.username && !url.password && !url.port && host(url.hostname)===domain ? url : null;
  } catch { return null; }
}

function addRankEvidence(rows,domain,source,add,checker=false) {
  // The newest usable sample for a search wins. Do not resurface an old
  // hit when the latest valid observation no longer contains that host.
  const seen=new Set();
  let best=Infinity, hits=0, latest='';
  for(const row of rows) {
    const key=JSON.stringify([row.keyword_id,row.keyword,row.device,row.location_code,row.loc_name]);
    if(seen.has(key)) continue;
    const depth=checker ? 100 : 10;
    const results=list(decode(row.results)).filter(item=>item && (!checker || item.type==='organic') &&
      host(item.domain) && rank(checker?item.position:item.rank,depth));
    if(!results.length) continue;
    seen.add(key);
    const matches=results.filter(item=>host(item.domain)===domain);
    if(!matches.length) continue;
    hits++;
    for(const item of matches) best=Math.min(best,checker?item.position:item.rank);
    if(!latest) latest=row.observed;
  }
  if(hits) add('organic',checker?'Saved search results':'Tracked top ten visibility',
    `${hits} of ${seen.size} latest sampled searches · best rank #${best}`,source,latest);
}

function reviewSummary(rating, count) {
  const n=number(rating);
  return lines([[n!=null && n<=5 ? n : null,'out of 5'],[count,'reviews']]);
}

function mapEvidence(grids,profiles,reviews,domain,add) {
  const ids=new Set(), ambiguous=new Set(), linked=new Set();
  let recordedGrid=false, recordedRating=false;
  for(const row of grids) {
    let measured=0, listed=0, first=0, top3=0;
    for(const cell of list(decode(row.grid)?.cells).slice(0,49)) {
      if (!cell || cell.note || cell.error || cell.failed) continue;
      const full=list(cell.results).length>0;
      const results=list(full?cell.results:cell.top).slice(0,full?20:3).filter(it=>rank(it?.rank,full?20:3));
      if (!results.length) continue;
      measured++;
      let best=Infinity;
      for(const it of results) {
        const exact=host(it.domain)===domain;
        const cid=typeof it.cid==='string' && /^\d{1,40}$/.test(it.cid) ? it.cid : null;
        if(cid && host(it.domain)) (exact ? ids : ambiguous).add(cid);
        if(!exact) continue;
        best=Math.min(best,it.rank);
        if(!recordedRating) {
          const value=reviewSummary(it.rating,it.votes);
          if(value) { add('reviews','Map listing rating',value,'Map Rank',row.run_at); recordedRating=true; }
        }
      }
      if(best<Infinity) listed++;
      if(best===1) first++;
      if(best<=3) top3++;
    }
    if(!recordedGrid && listed) {
      add('maps','Latest grid with a matching listing',
        `${listed} of ${measured} observed points · ${first} first · ${top3} top three`,'Map Rank',row.run_at);
      recordedGrid=true;
    }
  }
  let profileShown=false;
  for(const row of profiles) {
    const profile=decode(row.data)?.profile;
    if(!profile) continue;
    const exact=profile.domain ? host(profile.domain)===domain : !!urlOn(profile.url,domain);
    if(typeof profile.cid==='string' && /^\d{1,40}$/.test(profile.cid)) {
      if(exact) ids.add(profile.cid);
      else if(host(profile.domain)) ambiguous.add(profile.cid);
    }
    if(!exact || profileShown) continue;
    profileShown=true;
    add('identity','Business listing','Website matches the selected domain','Google Business Profile',row.fetched_at);
    add('reviews','Listing rating',reviewSummary(profile.rating?.value,profile.rating?.votes_count),'Google Business Profile',row.fetched_at);
    add('content','Business profile photos',lines([[profile.total_photos,'photos']]),'Google Business Profile',row.fetched_at);
  }
  // Do not attach a review by display name. A Maps CID must first be
  // bound to the exact host and cannot also identify a different host.
  for(const row of reviews) {
    const key=row.rival_key;
    const matchesDomain=key.startsWith('d:') && host(key.slice(2))===domain;
    const cid=key.startsWith('cid:') ? key.slice(4) : null;
    if(!matchesDomain && !(cid && ids.has(cid) && !ambiguous.has(cid))) continue;
    if(linked.has(key)) continue;
    linked.add(key);
    add('reviews','Rival listing review snapshot',reviewSummary(row.rating,row.reviews_count),'Local review comparison',row.fetched_at);
    add('reviews','Recent reviews in the fetched sample',lines([[row.last30,'in the prior 30 days']]),'Local review comparison',row.fetched_at);
    if(linked.size>=3) break;
  }
}

function historicalEvidence(reports,domain,add) {
  let observed=0, archived=0;
  for(const report of reports) {
    if(!month(report.report_month)) continue;
    const row=list(decode(report.report_json)?.rows).find(item=>host(item?.domain)===domain);
    if(!row) continue;
    const period=report.report_month;
    // Older monthly rollups also included subdomains. Count only those
    // saved observations whose actual result URL confirms this host.
    const matches=list(row.observations).filter(r=>urlOn(r?.url,domain) && rank(r?.position,10));
    if(matches.length && archived<3) {
      add('organic','Archived top ten results · '+period,lines([[matches.length,'saved exact-host matches']]),
        'Monthly market report',report.created_at);
      archived++;
    }
    if(row.page?.status!=='observed' || observed>=3) continue;
    const page=urlOn(row.page.url,domain);
    if(!page || page.pathname!=='/') continue;
    const paths=new Set(list(row.page.links).map(l=>urlOn(l?.url,domain)?.pathname).filter(Boolean));
    add('content','Homepage captured · '+period,'Observed · '+paths.size+' matching linked paths',
      'Firecrawl monthly market report',row.page.observedAt,page.origin+'/');
    observed++;
  }
}

function contentEvidence(pages,domain,add) {
  const counts=new Map();
  for(const page of pages) {
    const url=urlOn(page.url,domain);
    if(!url) continue;
    const path=url.pathname.toLowerCase();
    const kinds=['content'];
    if(/\/(?:team|our-team|staff|careers|jobs)(?:\/|$)/.test(path)) kinds.push('team');
    if(/\/(?:locations?|offices?|service-areas?)(?:\/|$)/.test(path)) kinds.push('offices');
    for(const kind of kinds) {
      const summary=counts.get(kind) || {date:page.first_seen,paths:new Set(),newPaths:new Set()};
      summary.paths.add(url.pathname);
      if(page.baseline===0) summary.newPaths.add(url.pathname);
      counts.set(kind,summary);
    }
  }
  for(const [kind,{date,paths,newPaths}] of counts) {
    const label={content:'Sitemap sample',team:'Team or hiring pages',offices:'Location or service area pages'}[kind];
    add(kind,label,`${paths.size} distinct paths · ${newPaths.size} first seen after the baseline`,'Competitor sitemap',date);
  }
}

async function projectEvidence(params, domain, add) {
  const byHost=[...params,domain,'www.'+domain];
  const [ads, audits, links, news, mentions, ai, brief]=await Promise.all([
    q(`SELECT JSON_EXTRACT(meta,'$.ads[*].domain') domains,created_at FROM ads_history
      WHERE workspace_id=? AND project_id=? AND meta IS NOT NULL ORDER BY created_at DESC,id DESC LIMIT 60`,params),
    q(`SELECT JSON_UNQUOTE(JSON_EXTRACT(g.raw,'$.info.url')) website,
      JSON_UNQUOTE(JSON_EXTRACT(g.result,'$.score')) score,g.finished_at
      FROM projects p JOIN gbp_audits g ON g.workspace_id=p.workspace_id
      AND JSON_UNQUOTE(JSON_EXTRACT(g.raw,'$.monitorProjectId'))=CAST(p.id AS CHAR)
      WHERE p.workspace_id=? AND p.id=? AND g.state='done' ORDER BY g.finished_at DESC LIMIT 30`,params),
    q(`SELECT target_url,last_seen_at FROM va_link_edges WHERE workspace_id=? AND project_id=? AND status='active'
      ORDER BY last_seen_at DESC LIMIT 1000`,params),
    one(`SELECT COUNT(*) n,MAX(m.found_at) observed FROM projects p JOIN mentions m ON m.project_id=p.id
      WHERE p.workspace_id=? AND p.id=? AND BINARY LOWER(TRIM(TRAILING '.' FROM m.domain)) IN (?,?)`,byHost),
    one(`SELECT COUNT(*) n,MAX(last_checked_at) observed FROM pack_c_mention_graph
      WHERE workspace_id=? AND project_id=? AND BINARY LOWER(TRIM(TRAILING '.' FROM source_domain)) IN (?,?)`,byHost),
    q(`SELECT leaderboard,fetched_at FROM seo_ai_sov_snapshots WHERE workspace_id=? AND project_id=?
      ORDER BY fetched_at DESC LIMIT 20`,params),
    one(`SELECT JSON_EXTRACT(brief,'$.competitors') competitors,created_at FROM seo_launch_versions
      WHERE workspace_id=? AND project_id=? ORDER BY revision DESC LIMIT 1`,params),
  ]);
  // An ad run is about a target but its SERPs can contain many competing
  // advertisers. Match the individual advertiser on each stored result.
  for(const row of ads) {
    const n=list(decode(row.domains)).filter(name=>host(name)===domain).length;
    if(n) {
      add('ads','Latest matched advertiser sample',n+' matching ad'+(n===1?'':'s'),'Advertising history',row.created_at);
      break;
    }
  }
  const audit=audits.find(r=>urlOn(r.website,domain) && number(r.score)!=null && number(r.score)<=100);
  if(audit) add('maps','Profile audit score',number(audit.score)+' out of 100','GBP audit',audit.finished_at);
  const edges=links.filter(r=>urlOn(r.target_url,domain));
  if(edges.length) add('backlinks','Stored active references',edges.length+' matches in the latest '+links.length+' link records',
    'Link repository',edges[0].last_seen_at);
  if(news.n) add('other','Monitored articles on this host',news.n+' stored results','News monitor',news.observed);
  if(mentions.n) add('other','Mentions sourced from this host',mentions.n+' source records','Mention graph',mentions.observed);
  for(const sample of ai) {
    const entry=list(decode(sample.leaderboard)).find(r=>host(r?.domain)===domain);
    if(!entry) continue;
    const pct=number(entry.share_pct);
    add('other','Answer visibility',lines([[entry.mentions,'mentions'],[pct!=null && pct<=100?pct:null,'percent share']]),
      'AI share of voice',sample.fetched_at);
    break;
  }
  if(list(decode(brief?.competitors)).some(r=>host(r?.domain)===domain && urlOn(r.source,domain))) {
    add('identity','Saved research reference','The current project brief includes a matching website source','Launch brief',brief.created_at);
  }
}

/**
 * The caller authorizes owner access. Return only curated facts for one
 * selected business. No HTML, titles, names, query terms, addresses, IDs,
 * original URL paths, recommendations or provider payloads leave this module.
 */
export async function readCompanyEvidence(scope, rawDomain) {
  const domain=host(rawDomain);
  if(!domain || !id(scope?.workspaceId) || !id(scope?.projectId)) return [];
  const params=[Number(scope.workspaceId),Number(scope.projectId)];
  const project=await one('SELECT domain,location_code FROM projects WHERE workspace_id=? AND id=?',params);
  if(!project || !(await appsFor(scope.workspaceId)).has('seo')) return [];
  const records=[];
  const add=(kind,label,value,source,observed,url='')=>{
    const observedOn=day(observed);
    if(value && observedOn) records.push({kind,label,value,source,url,observedOn});
  };
  const names=[domain,'www.'+domain];
  const byHost=[...params,...names];
  const [watch, target, estimates, ads, snapshots, sitemap, pages, reports]=await Promise.all([
    one(`SELECT w.added_at FROM projects p JOIN competitor_watch w ON w.project_id=p.id
      WHERE p.workspace_id=? AND p.id=? AND BINARY LOWER(TRIM(TRAILING '.' FROM w.domain)) IN (?,?)`,byHost),
    one(`SELECT created_at FROM backlink_targets WHERE workspace_id=? AND project_id=?
      AND BINARY LOWER(TRIM(TRAILING '.' FROM domain)) IN (?,?)`,byHost),
    q(`SELECT s.month,s.organic_etv,s.organic_count,s.paid_etv,s.fetched_at
      FROM projects p JOIN competitor_snapshots s ON s.project_id=p.id
      WHERE p.workspace_id=? AND p.id=? AND BINARY LOWER(TRIM(TRAILING '.' FROM s.domain)) IN (?,?)
      ORDER BY s.month DESC LIMIT 3`,byHost),
    q(`SELECT kind,ads_captured,paid_keywords,created_at FROM ads_history
      WHERE workspace_id=? AND project_id=? AND BINARY LOWER(TRIM(TRAILING '.' FROM domain)) IN (?,?)
      ORDER BY created_at DESC,id DESC LIMIT 12`,byHost),
    one(`SELECT domains_count,taken_at FROM backlink_snapshots WHERE workspace_id=? AND project_id=?
      AND BINARY LOWER(TRIM(TRAILING '.' FROM domain)) IN (?,?) ORDER BY taken_at DESC LIMIT 1`,byHost),
    one(`SELECT s.ran_at,s.urls,s.new_urls FROM projects p JOIN competitor_sitemap_runs s ON s.project_id=p.id
      WHERE p.workspace_id=? AND p.id=? AND BINARY LOWER(TRIM(TRAILING '.' FROM s.domain)) IN (?,?)
      AND s.error IS NULL ORDER BY s.ran_at DESC LIMIT 1`,byHost),
    q(`SELECT s.url,s.baseline,s.first_seen FROM projects p JOIN competitor_pages s ON s.project_id=p.id
      WHERE p.workspace_id=? AND p.id=? AND BINARY LOWER(TRIM(TRAILING '.' FROM s.domain)) IN (?,?)
      ORDER BY s.first_seen DESC,s.id DESC LIMIT 2000`,byHost),
    q(`SELECT report_month,report_json,created_at FROM market_reports WHERE workspace_id=? AND project_id=?
      ORDER BY report_month DESC LIMIT 12`,params),
  ]);
  if(watch) add('identity','Selected domain','Added to the project watchlist','Competitor monitoring',watch.added_at);
  if(target) add('identity','Tracked link target','Added to this project','Backlink monitoring',target.created_at);
  for(const r of estimates) {
    if(!month(r.month)) continue;
    add('organic','Monthly estimate · '+r.month,lines([[r.organic_etv,'estimated visits'],[r.organic_count,'ranking keywords']]),'DataForSEO Labs',r.fetched_at);
    add('ads','Paid traffic estimate · '+r.month,lines([[r.paid_etv,'estimated visits']]),'DataForSEO Labs',r.fetched_at);
  }
  for(const kind of ['search','copies']) {
    const row=ads.find(a=>a.kind===kind);
    if(row) add('ads',kind==='search'?'Paid search sample':'Ad copy sample',lines([[row.ads_captured,'ads across all advertisers'],[row.paid_keywords,kind==='search'?'paid keywords':'searches sampled']]),
      'Advertising history',row.created_at);
  }
  if(snapshots) add('backlinks','Referring domains',lines([[snapshots.domains_count,'domains']]),'Link monitor snapshot',snapshots.taken_at);
  if(sitemap) add('content','Last successful sitemap scan',lines([[sitemap.urls,'URLs'],[sitemap.new_urls,'new URLs']]),'Competitor sitemap',sitemap.ran_at);
  contentEvidence(pages,domain,add);
  historicalEvidence(reports,domain,add);

  // Workspace-level indexes have no project_id. Only use their aggregates
  // for an explicit project target, in the project's own search market.
  if(watch || target || host(project.domain)===domain) {
    const [labs,topPages,links]=await Promise.all([
      q(`SELECT s.snapshot_date,s.organic_keywords,s.organic_etv,s.paid_keywords,s.paid_etv,s.referring_domains,s.backlinks
        FROM projects p JOIN domain_snapshots s ON s.workspace_id=p.workspace_id AND s.location_code=p.location_code
        WHERE p.workspace_id=? AND p.id=? AND BINARY LOWER(TRIM(TRAILING '.' FROM s.domain)) IN (?,?)
        ORDER BY s.snapshot_date DESC LIMIT 60`,byHost),
      one(`SELECT s.snapshot_date,COUNT(DISTINCT s.page_hash) pages FROM projects p JOIN page_snapshots s
        ON s.workspace_id=p.workspace_id AND s.location_code=p.location_code
        WHERE p.workspace_id=? AND p.id=? AND BINARY LOWER(TRIM(TRAILING '.' FROM s.domain)) IN (?,?)
        GROUP BY s.snapshot_date ORDER BY s.snapshot_date DESC LIMIT 1`,byHost),
      one(`SELECT COUNT(*) total,COUNT(DISTINCT b.source_domain) domains,
        SUM(b.source_domain IN ('facebook.com','instagram.com','linkedin.com','youtube.com','tiktok.com','x.com')) social,
        MAX(COALESCE(b.last_checked,b.last_seen,b.created_at)) observed
        FROM projects p JOIN backlinks b ON b.workspace_id=p.workspace_id
        WHERE p.workspace_id=? AND p.id=? AND BINARY LOWER(TRIM(TRAILING '.' FROM b.target)) IN (?,?) AND b.status='live'`,byHost),
    ]);
    for(const [kind,label,fields] of [
      ['organic','Market search estimate',[['organic_keywords','ranking keywords'],['organic_etv','estimated visits']]],
      ['ads','Market paid search',[['paid_keywords','keywords'],['paid_etv','estimated visits']]],
      ['backlinks','Provider link index',[['referring_domains','referring domains'],['backlinks','links']]],
    ]) {
      const sample=labs.find(row=>fields.some(([key])=>row[key]!=null));
      if(sample) add(kind,label,lines(fields.map(([key,name])=>[sample[key],name])),'DataForSEO domain history',sample.snapshot_date);
    }
    if(topPages) add('content','Indexed page sample',lines([[topPages.pages,'pages']]),'DataForSEO Labs',topPages.snapshot_date);
    if(links?.total) add('backlinks','Verified links',lines([[links.total,'live links'],[links.domains,'referring domains']]),'Workspace link verifier',links.observed);
    if(Number(links?.social)>0) add('social','Links from social networks',lines([[links.social,'live links']]),'Workspace link verifier',links.observed);
  }

  const [google,bing,deep,checker,grids,profiles,reviews,ai]=await Promise.all([
    q(`SELECT r.keyword_id,r.keyword,r.location_code,r.loc_name,r.device,r.run_date observed,r.top10 results
      FROM projects p JOIN rank_runs r ON r.project_id=p.id WHERE p.workspace_id=? AND p.id=?
      AND r.top10 IS NOT NULL ORDER BY r.run_date DESC,r.id DESC LIMIT 1500`,params),
    q(`SELECT keyword_id,keyword,location_code,loc_name,device,run_date observed,top10 results FROM rank_engine_runs
      WHERE workspace_id=? AND project_id=? AND engine='bing' AND top10 IS NOT NULL ORDER BY run_date DESC,id DESC LIMIT 1500`,params),
    one(`SELECT run_date,MIN(rank_group) best,COUNT(DISTINCT keyword_id) matches_n FROM rank_serp_rows
      WHERE workspace_id=? AND project_id=? AND BINARY LOWER(TRIM(TRAILING '.' FROM domain)) IN (?,?) AND rank_group BETWEEN 1 AND 100
      GROUP BY run_date ORDER BY run_date DESC LIMIT 1`,byHost),
    q(`SELECT keyword,location_code,device,checked_at observed,results FROM serp_snapshots
      WHERE workspace_id=? AND project_id=? ORDER BY checked_at DESC LIMIT 200`,params),
    q(`SELECT r.grid,r.run_at FROM projects p JOIN map_rank_runs r ON r.project_id=p.id
      WHERE p.workspace_id=? AND p.id=? AND r.grid IS NOT NULL ORDER BY r.run_at DESC,r.id DESC LIMIT 60`,params),
    q(`SELECT s.data,s.fetched_at FROM projects p JOIN gbp_snapshots s ON s.project_id=p.id
      WHERE p.workspace_id=? AND p.id=? ORDER BY s.fetched_at DESC LIMIT 30`,params),
    q(`SELECT r.rival_key,r.rating,r.reviews_count,r.last30,r.fetched_at FROM projects p JOIN local_rival_reviews r ON r.project_id=p.id
      WHERE p.workspace_id=? AND p.id=? AND r.status='done' ORDER BY r.fetched_at DESC LIMIT 300`,params),
    q(`SELECT a.cited_domains,a.run_at FROM projects p JOIN ai_runs a ON a.project_id=p.id
      WHERE p.workspace_id=? AND p.id=? AND a.error IS NULL AND a.cited_domains IS NOT NULL ORDER BY a.run_at DESC LIMIT 500`,params),
  ]);
  addRankEvidence(google,domain,'Google organic tracking',add);
  addRankEvidence(bing,domain,'Bing tracking',add);
  addRankEvidence(checker,domain,'SERP Checker',add,true);
  if(deep) add('organic','Most recent top 100 appearance',`${deep.matches_n} tracked searches · best rank #${deep.best}`,'Rank history',deep.run_date);
  mapEvidence(grids,profiles,reviews,domain,add);
  const cited=ai.filter(row=>list(decode(row.cited_domains)).some(item=>host(item)===domain));
  if(cited.length) add('other','AI citations',`${cited.length} of ${ai.length} sampled answers cited the domain`,'AI answer history',cited[0].run_at);
  await projectEvidence(params,domain,add);
  return records.sort((a,b)=>b.observedOn.localeCompare(a.observedOn));
}
