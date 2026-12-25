import { directOwner } from '../launch/feature-panel.js';
import { config } from '../config.js';

// The library does not run the native ROS scope hook. Direct workspace owners
// have the admin grants, but seat restrictions and app access still apply.
export function strategyCards(req, projectId) {
  if (!projectId || !directOwner(req.auth) || (req.ros && req.ros.access?.grow !== 'full')) return [];
  const cards = [];
  const add = (key, title, description, label) => {
    if (['production','fence'].includes(key) && req.ros &&
        (req.ros.access?.jobs !== 'full' || req.ros.access?.money !== 'full')) return;
    const route = '/ros/grow/' + key;
    if (req.canOpenRelated && !req.canOpenRelated(route)) return;
    cards.push({ key, title, description, label, href: route + '?project=' + projectId });
  };
  // Gap #8: named tiles for tools whose substance lives on another Grow page.
  // The key is the tool's real name; the href is that page's real route.
  const addAlias = (key, route, title, description, label, anchor = '') => {
    if (req.canOpenRelated && !req.canOpenRelated(route)) return;
    cards.push({ key, title, description, label, href: route + '?project=' + projectId + anchor });
  };
  if (req.apps?.has('seo')) {
    add('website-health', 'Website health', 'Check every site for search, speed and trust issues and track fixes by due date.', 'Review sites');
    add('companies', 'Company profiles', 'Review dated competitor signals, public roles, office markets and permit activity.', 'Research companies');
    addAlias('industry-intelligence', '/ros/grow/companies', 'Industry Intelligence', 'Evidence-backed company profiles: dated signals, public roles, office markets and permit activity.', 'Research the industry');
    addAlias('insights', '/ros/grow/companies', 'Insights', 'Compare sourced company metrics and trends month over month and see who is gaining ground.', 'View insights', '#cp-trends');
    add('realty', 'Real estate sales', 'Bring licensed MLS data to the map and compare listing and buyer activity.', 'Manage market data');
    add('territories', 'Territory board', 'Compare local rankings, overlapping rivals and completed work. Test the next neighborhood.', 'Open map');
    addAlias('expansion', '/ros/grow/territories', 'Expansion', 'Test a neighboring service area against rankings, rivals and completed work before committing crew time.', 'Plan expansion');
    add('strategy', 'Strategy turns', 'Choose a role and target. Reserve time and money. Review results and unlock new decisions.', 'Plan next move');
    add('campaigns', 'Growth campaigns', 'Choose a market, cap hours and costs and measure the return from each round.', 'Plan a campaign');
    if (config.liveCampaigns) add('campaigns-live', 'Live Campaigns', 'See each campaign\'s real leads, booked and completed jobs by territory and month, with watched competitors and the board report.', 'View live results');
    if (config.rivalMovement) add('rival-movement', 'Rival movement', 'See which watched competitor took the #1 spot, surged in organic value or rank, appeared, or disappeared between the two latest monthly snapshots.', 'Track rival movement');
    if (config.strategyCoach) add('strategy-coach', 'Strategy coach', 'Read the prioritized decisions computed from your real search, competitor and campaign evidence — the in-app strategy brief, read-only.', 'Open strategy coach');
    if (config.experimentTracker) add('experiments', 'Experiment tracker', 'Declare a hypothesis and a success threshold, then let a real campaign\'s rounds decide it — baseline vs test CAC and contribution.', 'Track experiments');
    if (config.gtmHarness) add('gtm-harness', 'Launch — App Factory', 'The Launch stage of the Idea to Launch pipeline (merged with the GTM Harness, Dec 24, 2026): run the launch as Dobson\'s five layers with hard gates — checklists, the 90-day coverage calculator, ICP builder and the signal matrix.', 'Open the Launch stage');
    if (config.strategyTasks) add('strategy-tasks', 'Strategy tasks', 'Turn a strategy move into a real task in the Tasks app and watch its live status from here.', 'Open task bridge');
    add('market-review', 'Monthly market review', 'Review the latest territory results and compare competitor movement.', 'Review results');
    add('market', 'Competitor changes', 'Compare local search coverage and save monthly reports.', 'View market');
  }
  if (req.apps?.has('concierge')) {
    addAlias('concierge', '/ros/concierge/referrals', 'Concierge', 'Track partner referrals and client moves from introduction to completion.', 'View referrals');
  }
  if (!req.apps?.has('field') || ['assigned', 'own'].includes(req.ros?.role?.jobScope)) return cards;
  add('resources', 'Resource board', 'Check crew, equipment and supply availability by service area.', 'Plan resources');
  add('fleet', 'Fleet readiness', 'Track downtime, maintenance and vehicle renewals.', 'Check fleet');
  if (req.ros?.role?.costData !== false && req.packScope?.canMoney !== false) {
    add('fence', 'Fence estimator', 'Plan runs, corners and gates. Price materials and download a takeoff.', 'Estimate materials');
    add('stock', 'Stock room', 'Forecast stock needs, compare suppliers and record partial deliveries.', 'Review orders');
  }
  if (req.apps.has('crm') && req.ros?.role?.costData !== false && req.packScope?.canMoney !== false) {
    add('scorecard', 'Weekly scorecard', 'Assign goals, check the last thirteen weeks and resolve missed targets.', 'Set goals');
    add('production', 'Production efficiency', 'Compare crew output and cycle times. Find late tasks, blockers and stalled jobs.', 'Review production');
    add('hiring', 'Hiring forecast', 'Compare waiting, subcontracting and hiring against twelve months of cash flow.', 'Compare staffing');
    addAlias('forecast', '/ros/grow/hiring', 'Forecast', 'Twelve months of cash flow and staffing outcomes — forecast the hire, sub or wait decision before you make it.', 'Run the forecast');
    add('board', 'Business health', 'Review earnings, filing dates, owner decisions and buyer diligence.', 'Open owner board');
    if (config.ceoDashboard === true) {
      add('ceo', 'CEO Dashboard', 'Cash, pipeline, jobs in flight, scorecard misses, approvals and board items on one owner screen.', 'Open CEO dashboard');
    }
    if (config.exitReadiness === true) {
      add('exit-readiness', 'Exit readiness', 'Earnings inputs, board register, journey stage and transition obligations on one owner screen — inputs and gaps only.', 'Open exit readiness');
    }
  }
  return cards;
}

export async function ownerGrowShell(req, projectId, classicPath = '/overview') {
  const { q } = await import('../db.js');
  const { buildRosNativeShellLocals } = await import('./ros-native-shell.js');
  const projects = await q('SELECT id,name,brand_key FROM projects WHERE workspace_id=? ORDER BY id', [req.auth.workspace.id]);
  const project = projects.find(p => p.id === projectId);
  if (!project) throw Object.assign(new Error('Business not found.'), { statusCode: 404 });
  const grow = req.apps?.has('seo');
  const shell = buildRosNativeShellLocals(req, { project, projects }, {
    projectId, classicHref: classicPath + '?project=' + projectId,
    backHref: (grow ? '/ros/grow' : '/library/app/grow') + '?project=' + projectId, backLabel: 'Grow',
  });
  return { ...shell, project };
}

export function growSections(view, projectId, { launch, canTrack }) {
  const local = key => '/ros/grow/' + key + '?project=' + projectId;
  const setup = [], visibility = [], planning = [];
  if (launch) setup.push({
    key: 'launch', href: local('launch'), title: 'Be your own SEO agency', label: 'Launch studio',
    description: 'Research your market, shape your brand and build a website with your own AI.',
  });
  if (canTrack) setup.push({
    key: 'journey', href: local('journey'), title: 'Business journey', label: 'View plan',
    description: 'Plan your next hire, grow your team and prepare for a sale.',
  });
  const licenses = view.licenseSummary;
  if (licenses) setup.push({
    key: 'licenses', href: local('licenses'), title: 'Licenses and permits', label: 'Open licenses',
    description: licenses.total ? licenses.attention + ' due or overdue · ' + licenses.soon + ' due soon · ' +
      licenses.undated + ' without dates' : 'Find your state office, check local permits and set renewal reminders.',
  });
  if (view.report_href) visibility.push({
    key: 'report', href: view.report_href, title: 'Search performance report', label: 'View report',
    description: 'See who ranks in your area, where competitors gained ground and what to fix first.',
  });
  for (const card of view.strategyCards || []) {
    (['website-health','market','market-review','territories','companies','realty','rival-movement','industry-intelligence','insights','expansion','concierge'].includes(card.key) ? visibility : planning).push(card);
  }
  for (const door of view.primary_doors || []) visibility.push({
    key: door.id, href: door.href + '?project=' + projectId, title: door.title,
    description: door.subtitle, label: door.cta_label,
  });
  return [
    { key: 'setup', title: 'Business setup', cards: setup },
    { key: 'visibility', title: 'Search and leads', cards: visibility },
    { key: 'planning', title: 'Team and finances', cards: planning },
  ].filter(group => group.cards.length);
}


// Keep the owner's Classic shortcuts and library search in sync with Grow.
// No project names or caller-supplied text goes into the command palette.
export function ownerDirectory(req,projectId){
  const cards=strategyCards(req,projectId);
  if(!cards.length)return [];
  const route=key=>'/ros/grow/'+key+'?project='+projectId;
  const extra=[];
  if(cards.some(c=>c.key==='strategy')){
    extra.push({key:'launch',title:'Launch studio',description:'Build your website and run your own SEO agency.',href:route('launch')});
    extra.push({key:'report',title:'Search performance report',description:'Review rankings, traffic and the next SEO actions.',href:route('report')});
    extra.push({key:'licenses',title:'Licenses and permits',description:'Check deadlines and renewal reminders.',href:route('licenses')});
  }
  if(cards.some(c=>c.key==='hiring')){
    extra.push({key:'journey',title:'Business journey',description:'Track progress from solo work through a sale.',href:route('journey')});
    extra.push({key:'training',title:'Skills and certifications',description:'Check training, coverage and renewals.',href:route('hiring')+'#training'});
  }
  return [...extra,...cards].map(c=>({
    id:'business-'+c.key,name:c.title,route:c.href,description:c.description,icon:'board',color:'#17675d',
    keywords:[c.key,c.description,c.label].filter(Boolean).join(' '),
  }));
}
