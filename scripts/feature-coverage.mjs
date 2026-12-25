// Node 22. Read-only in-memory boot. No listen(), request injection, DB, worker
// or provider. Exercise public registry functions instead of counting literals.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
const allFlags = args.includes('--all-flags');
const mode = args.find(arg=>arg!=='--all-flags') || '--print';
if (allFlags && mode==='--write') throw Error('The snapshot uses the reference profile. Run --write without --all-flags.');
if (!['--write','--check','--print','--json'].includes(mode)) throw Error('Use --write, --check, --print or --json.');
const output = 'docs/wire-in/feature-coverage.md';
// Config reads the root .env at import time. Never audit local secrets or let
// deployment flags silently change the checked-in reference profile.
if (fs.existsSync('.env')) throw Error('Use a clean checkout without a root .env for the reference audit.');
process.env = { NODE_ENV:'test', ROS_FULL_SUITE:'1', UI_APP_LIBRARY:'1', MARKET_PRACTICE_OFFLINE:'1', TZ:'UTC' };

// API and discovery switches only. Never supply credentials, enable worker
// scheduling, or contact the services whose schemas we are inspecting.
const auditFlags = [
  'HARNESS_PACKAGING','CALL_TRACKING',
  'CRM_WORKFLOW_API','CRM_CALENDAR_SCHEDULE_API','CRM_ADS_API','CRM_SOCIAL_PLANNER_API',
  'CRM_SOCIAL_LIBRARY_API','CRM_SOCIAL_FAILED_COPY','CRM_CALL_HOURS','CRM_PHONE_COUNTRY_GUARD',
  'CRM_CALL_REPORT_V2','CRM_PHONE_POOL_LOG','CRM_PHONE_MCP_READ','CRM_SMS_ANALYTICS',
  'CRM_SMS_ANALYTICS_V2','CRM_SMS_RESTRICTION_LOG','CRM_SMS_QUALITY','CRM_SMS_RAMP',
  'CRM_MEDIA_LIBRARY','CRM_AFFILIATE_API','CRM_AFFILIATE_W85_ENABLED','CRM_EVENTS','CRM_EVENT_CHECKIN',
  'CALL_TRACKING',
  'CRM_CALL_LOG_TOOL','SEO_PROJECT_CONTEXT','SEO_FIX_ENGINE','SEO_FIX_PACK',
  'RANKHUB_API_COUNTDOWN','RANKHUB_API_EMAIL_READ','RANKHUB_API_INBOUND_RECORD','RANKHUB_WEBHOOK_LOG_SEARCH',
];
if (allFlags) for (const flag of auditFlags) process.env[flag]='1';

const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { allTools, APPS, findToolkit, SETTINGS_PAGES, findTool } = await import('../src/ia.js');
const { registeredKeys } = await import('../src/tools/registry.js');
const { appByRoute, coverageReport } = await import('../src/ui/app-registry.js');
const { libraryModel } = await import('../src/ui/library.js');
const { classicToolVisible, classicToolkits } = await import('../src/ui/classic-nav.js');
const { strategyCards, growSections, ownerDirectory } = await import('../src/ros/strategy-navigation.js');
const { CLASSIC_BY_ROS_ROUTE } = await import('../src/ros/ros-native-shell.js');
const { learnLinks } = await import('../src/ros/learn-links.js');
const { toolList } = await import('../src/api/tools.js');
const { actionList } = await import('../src/api/actions.js');
const { listReports } = await import('../src/api/reports.js');
const { visibleTools, MCP_TOOLS, toRestCall } = await import('../src/api/mcp-tools.js');
const { stdioFlagOn } = await import('../bin/rankhub-mcp.js');
const { apiSpecification } = await import('../src/api/v1.js');

const app = await buildApp({logger:false});
let routes;
const switchAvailability = new Map();
try {
  await app.ready();
  routes = app.routeTable.filter(r => !['HEAD','OPTIONS'].includes(r.method));
  // Some Classic routes mount before the routeTable observer. Query the actual
  // router before closing the app instead of reporting those routes as missing.
  for (const [ros, classicPath] of Object.entries(CLASSIC_BY_ROS_ROUTE)) {
    switchAvailability.set(ros, {
      ros: app.hasRoute({ method:'GET', url:ros }),
      classic: app.hasRoute({ method:'GET', url:classicPath.split('?')[0] }),
    });
  }
} finally {
  await app.close();
}
const unique = arr => [...new Set(arr)].sort();
const difference = (a,b) => unique(a.filter(k => !b.includes(k)));
const counts = (list, key) => Object.fromEntries(Object.entries(Object.groupBy(list,key))
  .sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([k,v]) => [k,v.length]));
const operations = unique(routes.map(r => r.method+' '+r.url));
const tools = toolList(), actions = actionList(routes), reports = listReports().reports;
const mcp = visibleTools(k => !!config.crm?.[k] || !!config.seo?.[k]).map(t => t.name);
const stdio = visibleTools(stdioFlagOn).map(t=>t.name);
const { paths } = apiSpecification(routes);

// Compare operation families in both directions. Ignore parameter names and
// terminal slash aliases. OpenAPI expands one route into many per-tool paths.
const family = entry => entry.replace(/\/$/,'').replace(/\{[^/{}]+\}|:\w+/g,':id')
  .replace(/(\/api\/v1\/tools)\/[^/]+\/[^/]+(?=\/|$)/,'$1/:id/:id')
  .replace(/(\/api\/v1\/(?:catalog|actions))\/.+/,'$1/*');
const api = unique(operations.filter(k => k.includes(' /api/v1')).map(family));
const described = Object.entries(paths).flatMap(([path,item]) => Object.keys(item)
  .filter(m => /^(get|post|put|patch|delete)$/.test(m)).map(m => m.toUpperCase()+' '+path));
const documented = unique(described.map(family));
const gaps = difference(api,documented);
// This route remains mounted and returns 404 while packaging is off. The
// expanded profile enables it and compares every route without exceptions.
const harnessGaps = gaps.filter(k=>!config.harnessPackagingEnabled && k==='GET /api/v1/harness/activity');
const workflowGaps = gaps.filter(k=>/\/ghl\/(?:workflows|contacts\/:id\/workflow)\b/.test(k));
const communicationGaps = gaps.filter(k=>/\/api\/v1\/(?:ads|social|calendars|phone)\b/.test(k));
const specOnly = difference(documented,api);
const ia = allTools();
const keyOf = t => t.toolkit+'/'+t.slug;
const registry = registeredKeys();
const disposition = coverageReport();
const keys = ia.map(keyOf);
const unexpected = difference(difference(registry,keys),Object.keys(disposition.handlerOnly));
const incomplete = ia.filter(t => {
  const key = keyOf(t), tool = tools.find(x => x.key === key);
  if (!tool?.handler || !appByRoute(t.path)) return true;
  const path = tool.endpoint;
  const mapped = toRestCall('run_tool',{tool:key});
  return mapped?.method !== 'POST' || mapped.path !== path ||
    !paths[path]?.get || !paths[path]?.post || !paths[path+'/export.csv']?.get;
}).map(keyOf);

// Feed each mapper representative required fields. A validator can return a
// local error, and one tool can have several branches. Keep those unresolved.
function sample(s = {}) {
  if (s.enum) return s.enum[0];
  if (s.const !== undefined) return s.const;
  if (s.type === 'object') return Object.fromEntries((s.required || []).map(k => [k,sample(s.properties?.[k])]));
  if (s.type === 'array') return [sample(s.items)];
  if (s.type === 'boolean') return true;
  if (s.type === 'string') return 'sample';
  return Math.max(1,s.minimum || 1);
}
const destinations = {}, unresolved = [];
for (const tool of MCP_TOOLS.filter(t => mcp.includes(t.name))) {
  const args = sample(tool.inputSchema);
  if (tool.inputSchema.properties?.confirm) args.confirm = true;
  // These validators expect serialized proposals. Fixtures stop at translation.
  if (tool.name === 'save_website_action') Object.assign(args,{action:'queue',site:'a'.repeat(24),check:'sample'});
  if (tool.name === 'fence_preview') Object.assign(args,{unit:'ft',panelWidth:8,runs:[{length:40}]});
  if (tool.name === 'market_campaign_advise') Object.assign(args,{stamp:'0'.repeat(64),proposal:'{"turns":12}'});
  if (tool.name === 'market_campaign_coach') args.proposal = JSON.stringify({
    area:0, ads:0, prospect:0, seo:0, hire:0, train:0, price:100, focus:'local',
  });
  if (tool.name === 'widget_snapshots') args.ids='next-visit';
  if (tool.name === 'save_market_pilot') Object.assign(args,{action:'finish',decision:'stop'});
  if (tool.name === 'save_market_campaign') args.action = 'replay';
  if (tool.name === 'crm_call_log') args.idempotency_key = 'example';
  try {
    const call = toRestCall(tool.name,args);
    if (!call?.path || !call.method) unresolved.push(tool.name);
    else destinations[tool.name] = call.method+' '+call.path.split('?')[0];
  } catch { unresolved.push(tool.name); }
}
// Some optional MCP commands target /api/seo routes outside the v1 spec.
const apiPatterns = operations.filter(r => r.includes(' /api/')).map(r => r.replace(/\/$/,'').split('/'));
function registered(path) {
  const parts = path.replace(/\/$/,'').split('/');
  return apiPatterns.some(pattern =>
    (pattern.length === parts.length || (pattern.at(-1)==='*' && parts.length >= pattern.length)) &&
    pattern.every((part,i) => part==='*' || (part.startsWith(':') ? !!parts[i] : part === parts[i])));
}
const unmatched = Object.keys(destinations).filter(k=>!registered(destinations[k]));
const reportGaps = reports.filter(({name}) => {
  const schema = toRestCall('get_report_schema',{report:name});
  const execute = toRestCall('execute_report',{report:name});
  const prefix = '/api/v1/catalog/'+name;
  return schema?.method!=='GET' || schema.path!==prefix+'/schema' ||
    execute?.method!=='POST' || execute.path!==prefix+'/execute';
}).map(r=>r.name);
const actionGaps = actions.filter(({path,endpoint})=>{
  const call = toRestCall('run_action',{path});
  return call?.method!=='POST' || call.path!==endpoint;
}).map(a=>a.path);
const required = ['list_tools','run_tool','list_actions','run_action','list_reports','get_report_schema','execute_report'];
const missingMcp = difference(required,mcp);
const apps = new Set(APPS);
const classic = ia.filter(t => {
  const tk = findToolkit(t.toolkit);
  return classicToolkits(tk.app,apps,false).includes(tk) && classicToolVisible(tk,t,false);
}).map(t => t.path);
const library = libraryModel({entitledApps:apps,isInternal:false}).allApps.map(a => a.route);
const browse = ia.map(t => ({
  page:t.path, app:findToolkit(t.toolkit).app, classic:classic.includes(t.path), library:library.includes(t.path),
  internal:!!appByRoute(t.path)?.internalOnly,
}));
const hidden = browse.filter(t => !t.classic && !t.library);
const owner = {
  apps, auth:{kind:'session',user:{id:1,role:'owner'},workspace:{id:1}},
  packScope:{canManageTeam:true,canMoney:true,workspaceId:1,userId:1,projectId:1},
  ros:{role:{},access:{grow:'full',today:'full'}}, canOpenRelated:()=>true,
};
const cards = strategyCards(owner,1);
const groups = growSections({strategyCards:cards,licenseSummary:{total:0},report_href:'/ros/grow/report?project=1'},1,
  {launch:true,canTrack:true});
const training = learnLinks(owner,1);
const grow = unique([...groups.flatMap(g => g.cards.map(c => c.href)),...Object.values(training)].filter(Boolean).map(h => h.split('?')[0]));
const roots = operations.filter(k => /^GET \/ros\/(?:grow\/[\w-]+|concierge\/referrals)$/.test(k)).map(k => k.slice(4));
const ownerShortcuts = ownerDirectory(owner,1).map(t=>t.route).sort();
const shortcutRoots = unique(ownerShortcuts.map(route=>route.split('?')[0]));
const rosReads = operations.filter(k=>k.startsWith('GET /ros/')).map(k=>k.slice(4));
const switches = Object.entries(CLASSIC_BY_ROS_ROUTE).map(([ros,classicPath])=>{
  const path = classicPath.split('?')[0];
  const [,toolkit,slug] = path.split('/');
  const known = switchAvailability.get(ros).classic || !!findTool(toolkit,slug) ||
    SETTINGS_PAGES.some(page => path === '/settings/'+page.slug);
  return {ros,classicPath,registered:switchAvailability.get(ros).ros,known};
});
const missingCards = difference(roots,grow);
const deadCards = difference(grow,roots);
const growActions = actions.filter(a => a.path.startsWith('/ros/grow/')).map(a => a.path).sort();
const templates = fs.readdirSync('views',{recursive:true}).filter(p => p.endsWith('.ejs')).sort();
const includes = token => templates.filter(p => fs.readFileSync('views/'+p,'utf8').includes(token));
const classicLinks = includes('classic-training.ejs');
const rosLinks = includes('ros-practice-links.ejs');
const projects = api.filter(k => k.includes('/projects/:id/'));
const operationsApi = projects.filter(k => /\/(business-operations|launch|strategy-brief|market-report|market-campaign|play-learn|challenges|widgets|production-review|website-health|fence)\b/.test(k));
const named = mcp.filter(n => /^(production_review|fence_preview|website_health|save_website_action|widget_snapshots|business_|save_business_|(save_)?(play_learn|market_campaign|market_pilot))/.test(n)).sort();
const describedSections = paths['/api/v1/projects/{id}/business-operations']?.get
  ?.responses?.[200]?.content?.['application/json']?.schema?.properties?.sections?.properties;
const sections = Object.keys(describedSections || {}).sort();
const projectSamples = named.map(n=>destinations[n]?.replace('/projects/1/','/projects/:id/')).filter(Boolean);
const unclassified = allFlags ? gaps : difference(gaps,[...workflowGaps,...communicationGaps,...harnessGaps]);
const findings = {
  httpOnly:difference(mcp,stdio), stdioOnly:difference(stdio,mcp), unmatched, reportGaps, actionGaps,
  // A disabled ROS route offers no switch. Validate targets of live source routes;
  // retain inactive mappings in the inventory so their flag state stays visible.
  unknownSwitches:switches.filter(s=>s.registered&&!s.known).map(s=>s.classicPath),
  duplicateMcp:unique(mcp.filter((name,i)=>mcp.indexOf(name)!==i)),
  incomplete, unexpected, missingMcp, deadCards, missingShortcuts:difference(shortcutRoots,roots), missingSettings:disposition.missingSettings,
  unexplainedHidden:hidden.filter(t=>!t.internal).map(t=>t.page),
  projectDocs:difference(operationsApi,documented),
  projectMcp:difference(operationsApi,projectSamples), missingProjectRoutes:difference(projectSamples,api),
};
const failures = Object.values(findings).flat().length;
const data = {
  allFlags, unclassified, flags:allFlags ? auditFlags : [], workflowGaps, communicationGaps, harnessGaps,
  operations, sections, ownerShortcuts, switches, rosReads, api, documented, gaps, specOnly, findings, browse, registry:unique(registry), disposition,
  tools:tools.map(t=>t.key).sort(), actions:actions.map(({path,class:kind})=>({path,kind})),
  reports:reports.map(({name,status,catalog})=>({name,status,catalog})),
  mcp:unique(mcp), stdio:unique(stdio), destinations, unresolved:unique(unresolved), grow, missingCards, growActions, training, classicLinks, rosLinks,
};

const code = text => String.fromCharCode(96)+text+String.fromCharCode(96);
const list = items => items.length ? items.map(code).join(', ') : 'none';
const summary = groups => Object.entries(groups).map(([key,n]) => n+' '+key.replaceAll('_',' ')).join(', ');
const details = counts(gaps,k => k.split('/')[3] || 'index');
const digest = createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0,16);
const lines = [
  '# RankHub feature coverage'+(allFlags ? ' with API flags enabled' : ''),
  '',
  'Run '+code('node scripts/feature-coverage.mjs --check')+' from a clean Node 22 checkout. Use '+code('--json')+
    ' for the complete inventory or '+code('--write')+' to update this file after review. Inventory fingerprint '+code(digest)+'.',
  '',
  'The audit builds Fastify in memory with ROS Full Suite and App Library enabled, practice refresh offline and '+(allFlags ? auditFlags.length+' optional API and discovery flags enabled' : 'other flags at their defaults')+'. It opens no listener and sends no requests. Counts describe registration and discovery. They cannot establish permissions, successful execution or live provider access.',
  '',
  '## Where customers can find tools',
  '',
  '| Product | IA tools | Classic | Library | Both | Neither |',
  '| --- | ---: | ---: | ---: | ---: | ---: |',
  ...[...APPS,'Total'].map(app => {
    const b = browse.filter(t => app==='Total' || t.app===app);
    return '| '+[app,b.length,b.filter(t=>t.classic).length,b.filter(t=>t.library).length,
      b.filter(t=>t.classic&&t.library).length,b.filter(t=>!t.classic&&!t.library).length].join(' | ')+' |';
  }),
  '',
  'The [Classic sidebar](../../src/ui/classic-nav.js) and [Library browse model](../../src/ui/library.js) use a noninternal account with all products. Detail links may require a selected record. [Intentional internal entries](../../src/ui/app-registry.js) outside both menus include '+list(hidden.filter(t=>t.internal).map(t=>t.page))+'. Other pages outside both menus total '+hidden.filter(t=>!t.internal).length+'.',
  '',
  '## Business operations and training',
  '',
  'With full owner access, [Grow](../../src/ros/strategy-navigation.js) offers '+cards.length+' operating cards. Its setup, reporting and training links bring direct coverage to '+roots.filter(r=>grow.includes(r)).length+' of '+roots.length+' top-level Grow pages.'+(missingCards.length ? ' Other roots include '+list(missingCards)+'.' : '')+' The [Strategy turns link](../../views/ros/page-strategy-turns.ejs) opens monthly market review. Keep money, assignment and licensed data checks on every destination.',
  '',
  'The [owner directory](../../src/ros/strategy-navigation.js) supplies '+ownerShortcuts.length+' shortcuts to '+shortcutRoots.length+' distinct Grow pages for Classic and Library search. The [ROS shell](../../src/ros/ros-native-shell.js) defines '+switches.length+' explicit Classic mappings across '+rosReads.length+' registered ROS GET paths. JSON '+code('switches')+' lists each pair. A page may provide its own switch target or fall back to Overview.',
  '',
  'The [training link resolver](../../src/ros/learn-links.js) selects a project and destination. Classic training appears in '+list(classicLinks)+'. ROS practice links appear in '+list(rosLinks)+'. These are template references under '+code('views/')+', subject to role and project checks.',
  '',
  'The [project API](../../src/api/learn.js) and [business launch API](../../src/api/business-launch.js) register '+operationsApi.length+' project operations. '+operationsApi.filter(k=>documented.includes(k)).length+' have matching OpenAPI operations. [Named MCP tools](../../src/api/mcp-tools.js) include '+list(named)+'.',
  '',
  'The [owner summary](../../src/api/learn-operations.js) defines '+sections.length+' sections ('+list(sections)+'). Use '+code('business_operations')+' for the overview, '+code('business_strategy_brief')+' for saved signals and '+code('business_launch')+' for a draft. A readiness summary does not authorize a hire, stock order, publication or provider refresh. Keep these decisions in their reviewed workflows. The '+growActions.length+' Grow patterns in the generic action index include session-bound forms. Verify the destination handler before advertising any as an API write.',
  '',
  '## API and MCP discovery',
  '',
  '| Surface | Evidence |',
  '| --- | --- |',
  '| [Fastify](../../src/app.js) | '+operations.length+' distinct method and route pairs, excluding HEAD and OPTIONS. '+api.length+' normalized v1 operations. |',
  '| [Tool registry](../../src/api/tools.js) | '+registry.length+' handler keys, '+tools.length+' API tool entries, '+tools.filter(t=>t.handler).length+' with handlers. '+Object.keys(disposition.handlerOnly).length+' helper dispositions. |',
  '| [MCP](../../src/api/mcp-tools.js) | '+mcp.length+' visible over HTTP and '+stdio.length+' over [stdio](../../bin/rankhub-mcp.js) from '+MCP_TOOLS.length+' declarations. '+code('list_tools')+' and '+code('run_tool')+' cover the shared catalog. |',
  '| [Form actions](../../src/api/actions.js) | '+actions.length+' patterns via '+code('list_actions')+' and '+code('run_action')+' ('+summary(counts(actions,a=>a.class))+'). |',
  '| [Reports](../../src/api/reports.js) | '+reports.length+' catalog entries ('+summary(counts(reports,r=>r.status))+'). Inspect '+code('get_report_schema')+' before '+code('execute_report')+'. |',
  '',
  ...(api.includes('GET /api/v1/mcp-tools') ? ['Find the current MCP catalog at '+code('GET /api/v1/mcp-tools')+' or inspect the API at '+code('/api/v1/docs')+'. Check access against the target account. Browser-only workflows can require an interactive session even when a pattern is indexed.',''] : []),
  '## Review queue',
  '',
  allFlags
    ? 'This optional profile enables the switches listed under '+code('flags')+' in JSON. It leaves '+workflowGaps.length+' workflow and '+communicationGaps.length+' phone, calendar, social and ads operations unmatched.'
    : 'Raw gaps include '+workflowGaps.length+' workflow operations registered while '+code('CRM_WORKFLOW_API')+' is off. [Workflow discovery](../../src/api/ghl.js) omits them by design. Another '+communicationGaps.length+' phone, calendar, ads and social operations require feature flags. The workspace activity endpoint returns 404 while '+code('HARNESS_PACKAGING')+' is off. Use '+code('node scripts/feature-coverage.mjs --all-flags --json')+' to inspect the broader profile before treating a registration as a documentation gap. Use '+code('--all-flags --check')+' for a strict comparison with those API flags enabled.',
  '',
  '1. Compare '+code('gaps')+' with [OpenAPI](../../src/api/openapi.js). The raw count is '+gaps.length+
    (gaps.length ? ' ('+summary(details)+')' : '')+'. '+unclassified.length+' remain outside the known flag groups. '+
    specOnly.length+' documented operations lack a matching route. Review '+code('unclassified')+' and '+code('specOnly')+' before publishing a new API contract.',
  '2. Inspect '+code('destinations')+' and '+code('unresolved')+' in JSON. Synthetic required inputs produced '+Object.keys(destinations).length+' MCP route samples and '+unresolved.length+' unresolved names. A local validation response or a single branch cannot prove a capability is missing. Check parameterized tool, report and action paths before adding another command.',
  '3. Review '+code('findings')+' before refreshing this snapshot. '+failures+' structural issues were found in the catalog, menus and business API checks. These checks are separate from the full OpenAPI review above. Keep intentional constraints documented in the registry.',
  '',
  'The matcher ignores trailing slash aliases and parameter names. It folds expanded tool paths, catalog schema and execution routes, and the action wildcard into their Fastify families. Each IA tool also gets individual read, write, CSV and generic MCP mapping checks. The audit compares HTTP and stdio tool names and checks mapper paths for every catalog entry and form pattern. Counts overlap across surfaces and should never be added as a total feature count.',
];
const markdown = lines.join('\n')+'\n';
if (mode === '--json') console.log(JSON.stringify(data,null,2));
if (mode === '--print') process.stdout.write(markdown);
if (mode === '--write') fs.writeFileSync(output,markdown);
if (mode === '--check') {
  if (!allFlags && (!fs.existsSync(output) || fs.readFileSync(output,'utf8') !== markdown)) {
    console.error('Coverage changed. Review --json and regenerate with --write.');
    process.exitCode = 1;
  }
  if (unclassified.length || specOnly.length) {
    console.error('Review API operations',{unclassified,specOnly});
    process.exitCode = 1;
  }
  if (failures) {
    console.error('Coverage findings',findings);
    process.exitCode = 1;
  }
  if (!process.exitCode) console.log((allFlags ? 'Expanded API checks passed ' : 'Coverage matches ')+digest+'.');
}
