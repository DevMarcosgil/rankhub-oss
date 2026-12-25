// One reader for the owner page, exports and authorized MCP callers.
// A report is a read of existing observations. It never runs a tool, calls
// a provider, schedules a refresh or changes the selected business.
import { launchState } from './launch-studio.js';
import { one, q } from '../db.js';
import { appsFor } from '../entitlements.js';
import { buildQueue } from './optimizer.js';
import { buildCompetition, mapEvidence } from './report-competition.js';

const id = value => ['string','number'].includes(typeof value) && /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));

// The unique (keyword_id, run_date) index gives two bounded lookups. A
// different device, location or renamed keyword is a separate series.
const tracked = `SELECT k.keyword, k.volume, k.device, k.location_code,
    COALESCE(NULLIF(r.loc_name,''),k.loc_name) AS loc_name, r.run_date, r.position, r.top10,
    prev.position AS previous, prev.run_date AS previous_on
  FROM projects p JOIN keywords k ON k.project_id=p.id
  LEFT JOIN rank_runs r ON r.id=(
    SELECT rr.id FROM rank_runs rr WHERE rr.keyword_id=k.id AND rr.project_id=k.project_id AND rr.keyword=k.keyword
      AND rr.device=k.device AND rr.location_code=k.location_code AND (k.loc_name='' OR k.loc_name=rr.loc_name)
    ORDER BY rr.run_date DESC LIMIT 1)
  LEFT JOIN rank_runs prev ON prev.id=(
    SELECT rr.id FROM rank_runs rr WHERE rr.keyword_id=k.id AND rr.project_id=k.project_id AND rr.keyword=k.keyword
      AND rr.device=k.device AND rr.location_code=k.location_code AND COALESCE(rr.loc_name,'')=COALESCE(r.loc_name,'')
      AND rr.run_date<r.run_date ORDER BY rr.run_date DESC LIMIT 1)
  WHERE p.workspace_id=? AND p.id=? ORDER BY k.id`;

const monthly = `SELECT w.domain,s.month,s.organic_etv,s.organic_count,s.fetched_at
  FROM projects p JOIN competitor_watch w ON w.project_id=p.id
  LEFT JOIN competitor_snapshots s ON s.project_id=p.id AND s.domain=w.domain
  WHERE p.workspace_id=? AND p.id=? ORDER BY w.domain,s.month DESC`;

async function lastAudit(params) {
  const row = await one(`SELECT c.id,c.pages_crawled,c.health_score,c.finished_at,c.created_at
    FROM projects p JOIN crawls c ON c.project_id=p.id AND (c.workspace_id=p.workspace_id OR c.workspace_id IS NULL)
    WHERE p.workspace_id=? AND p.id=? AND c.state='done'
    ORDER BY COALESCE(c.finished_at,c.created_at) DESC,c.id DESC LIMIT 1`, params);
  if (!row) return {crawl:null, actions:[]};
  const issues = await q(`SELECT DISTINCT i.rule_id AS ruleId,i.severity,i.url
    FROM crawl_issues i JOIN crawls c ON c.id=i.crawl_id AND c.id=?
    JOIN projects p ON p.id=c.project_id AND (c.workspace_id=p.workspace_id OR c.workspace_id IS NULL)
    WHERE p.workspace_id=? AND p.id=? ORDER BY i.severity,i.rule_id,i.url`, [row.id,...params]);
  const count = severity => issues.filter(i => i.severity === severity).length;
  // Do not carry URL query strings, issue details or provider payloads into
  // a document that an owner may share. Keep the actual page count per rule.
  const stripped = issues.map(({ruleId,severity,url}) => {
    let path = '';
    try { path = new URL(url).pathname; } catch { /* unparseable page */ }
    return {ruleId,severity,url:path ? 'https://example.invalid' + path : '(page withheld)'};
  });
  const actions = buildQueue({issues:stripped}).slice(0,6).map(({title,why,fix}) => ({title, why, step:fix.draft}));
  return {
    crawl:{
      id:row.id, pages_crawled:row.pages_crawled, health_score:row.health_score == null ? null : Number(row.health_score),
      observed_on:(row.finished_at || row.created_at).toISOString().slice(0,10),
      errors:count('error'), warnings:count('warning'), notices:count('notice'),
    },
    actions,
  };
}

function recommendations({keywords, competitors, territories, maps, crawl, tools}) {
  const next = [];
  const add = (title,why,href,label) => next.push({title,why,href,label});
  if (crawl?.errors) add('Clear crawl errors first',
    `The last crawl found ${crawl.errors} ${crawl.errors === 1 ? 'error' : 'errors'}. Fix the affected pages and crawl again to check the result.`,
    tools.audit, 'Review site audit');
  if (!keywords.measured) add(keywords.total ? 'Record the first search positions' : 'Pick a service and a place',
    'Track the phrase a buyer would search for, plus a specific city or ZIP you serve. Keep the same device and location for the next check.',
    tools.tracker, 'Open position tracking');
  if (!crawl) add('Check the website when it is live',
    'Start with the homepage and service pages. A first crawl gives you a baseline for broken links, page titles and indexing problems.',
    tools.audit, 'Open site audit');
  const gap = territories.find(t => t.gaps.length);
  if (gap) {
    const g = gap.gaps[0];
    add(`Test a local offer · ${gap.location}`,
      `On ${g.observed_on} ${g.leader} ranked #${g.leader_rank} for “${g.keyword}” on ${g.device}. ${g.position ? 'Your site ranked #' + g.position + '.' : 'Your site was outside the recorded results.'} Compare the offers. Add a local example, pricing guidance and a clear way to request a quote, then check the same search again.`,
      tools.tracker, 'Compare positions');
  } else if (keywords.opportunities) {
    const row = keywords.items[0];
    add(`Improve a page at #${row.position}`, `Answer the buyer’s main question for “${row.keyword}” near the top of the page. Link to it from a related page, then measure again.`,
      tools.optimizer, 'Open optimizer');
  }
  const mover = competitors.filter(c => c.etv_change > 0).sort((a,b) => b.etv_change - a.etv_change)[0];
  if (mover) add(`Investigate ${mover.domain}`,
    `Estimated organic visits rose by ${mover.etv_change} from ${mover.prior_month} to ${mover.month}. Compare the services and locations they cover with yours before choosing a topic.`,
    tools.competitors, 'Compare competitors');
  else if (!competitors.some(c => c.watched && c.month)) add('Choose a competitive benchmark',
    'Watch businesses that serve the same buyers. Save estimates in two consecutive months to measure change. Search rivals can include directories.',
    tools.competitors, 'Manage watchlist');
  if (maps.length && maps[0].leaders.length && (maps[0].ours?.top3 || 0) < maps[0].leaders[0].top3)
    add('Review local map coverage', `${maps[0].leaders[0].business} reached the first three results at ${maps[0].leaders[0].top3} points for “${maps[0].keyword}”. Check your listing’s service areas, hours and categories, then compare the same grid.`, tools.maps, 'Open map rank');
  if (!next.length || (crawl && !crawl.errors)) add('Review the next page to improve',
    'Compare titles and page content with the terms customers use. Record the date of one change and check the same searches next month.',
    tools.optimizer, 'Open optimizer');
  return next;
}

/** The caller must authorize the owner or delegated read scope first. */
export async function readAgencyReport({workspaceId, projectId}) {
  if (!id(workspaceId) || !id(projectId)) return null;
  const params = [Number(workspaceId),Number(projectId)];
  const project = await one(`SELECT id,name,domain,location_code,location_name,language_code
    FROM projects WHERE workspace_id=? AND id=?`,params);
  if (!project || !(await appsFor(workspaceId)).has('seo')) return null;
  const [rows, history, discoveries, audit, states, grids] = await Promise.all([
    q(tracked,params), q(monthly,params),
    q(`SELECT cp.domain,DATE_FORMAT(cp.first_seen,'%Y-%m') AS month,COUNT(*) AS new_pages
      FROM projects p JOIN competitor_pages cp ON cp.project_id=p.id
      JOIN competitor_watch w ON w.project_id=p.id AND w.domain=cp.domain
      WHERE p.workspace_id=? AND p.id=? AND cp.baseline=0
      GROUP BY cp.domain, DATE_FORMAT(cp.first_seen,'%Y-%m') ORDER BY month DESC`,params),
    lastAudit(params),
    q(`SELECT state,COUNT(*) AS count FROM seo_fix_actions
      WHERE workspace_id=? AND project_id=? GROUP BY state ORDER BY state`,params),
    q(`SELECT r.keyword,r.run_at,r.grid FROM map_rank_runs r JOIN projects p ON r.project_id=p.id
      WHERE p.workspace_id=? AND p.id=? AND r.grid IS NOT NULL ORDER BY r.run_at DESC,r.id DESC LIMIT 20`,params),
  ]);
  const query = '?project=' + project.id;
  const report = {
    project, generated_at:new Date().toISOString(), href:'/ros/grow/report' + query,
    ...buildCompetition({project,rows,history,discoveries}), maps:mapEvidence(grids,project),
    crawl:audit.crawl, optimizer:{states,actions:audit.actions},
    tools:{
      tracker:'/seo/position-tracking' + query, competitors:'/traffic/competitor-monitoring' + query,
      audit:'/seo/site-audit' + query, optimizer:'/seo/optimizer' + query, maps:'/local/map-rank' + query,
    },
    basis:{
      keywords:'Latest saved Google organic check per tracked keyword, device and location. Positive change means a better rank than the prior matching check.',
      competitors:'A first-place result earns 10 points and a tenth-place result earns one. Only the best rank per domain and tracked search counts. Monthly organic visits and keyword counts are DataForSEO Labs estimates. Changes require consecutive months.',
      maps:'Latest saved Map Rank grids. Visibility is the mean reciprocal rank across observed points, as a percentage. Older top-three grids have less depth.',
      optimizer:'Latest completed site audit and stored fix states. Recommendations are drafts. No refresh or publication.',
    },
  };
  const actions=recommendations(report);
  if (!project.domain) {
    const state=await launchState({workspaceId,projectId});
    // Keep notebook notes, source URLs and private contact details out of
    // the printable report and its downloadable data.
    const queries=state.queries.map(({term,intent,evidence})=>({term,intent,
      observed:evidence?.observed || null,volume:evidence?.volume ?? null}));
    report.prelaunch={...state.market,queries,area:state.brief?.area || null};
    actions.unshift({title:state.brief?'Test your offer before launch':'Choose a service and a market',
      why:state.brief ? state.market.action : 'Use a working name and the service a buyer needs. Start researching before you own a domain.',
      href:'/ros/grow/launch'+query+(state.brief?'#study':'#brief'),label:'Open launch studio'});
  }
  return {...report,actions};
}
