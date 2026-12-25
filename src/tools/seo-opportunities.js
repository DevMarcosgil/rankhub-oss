// SEO > Search Opportunities (open-seo gap audit 2026-11-12, item 2). Loaded only when SEO_OPPORTUNITIES=1.
// Read-only and free: Search Console and GA4 through the project's existing Google connection. No DataForSEO call.
import { registerTool } from './registry.js';
import * as google from '../integrations/google.js';
import * as actuals from '../engines/ga4-actuals.js';
import { scoreOpportunities, opportunityWindow, FORMULA, MIN_JOINED_PAGES } from '../engines/search-opportunity.js';
import { googleFailureText, logGoogleFailure } from '../engines/google-safe-error.js';
import { viewKey, cacheGet, cacheSet, CACHE_TTL_MS } from '../engines/seo-view-cache.js';
import { consumeRateLimit } from '../security.js';

const ORGANIC_FILTER = { filter: { fieldName: 'sessionDefaultChannelGroup', stringFilter: { matchType: 'EXACT', value: 'Organic Search' } } };
const GSC_ROW_LIMIT = 1000;
const GA4_ROW_LIMIT = 1000;

const r2 = (v) => (v == null ? null : Math.round(v * 1000) / 1000);
const pctOf = (v) => (v == null ? null : Math.round(v * 1000) / 10);
const TOOL = 'seo/search-opportunities';

async function build({ workspace, project, input }) {
  const limit = input.limit == null ? 50 : Number(input.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return { state: 'error', message: 'limit must be a whole number from 1 to 100.' };

  const ready = await actuals.readiness(workspace, project);
  const connectHref = `/traffic/get-started?project=${project.id}`;
  if (!ready.st?.connected) {
    return {
      state: 'needs',
      message: 'Search Opportunities needs the Google connector for this workspace (Search Console and GA4). One read-only Connect Google click.',
      needs: { what: 'Google Search Console + GA4 (OAuth)', envVar: 'GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET', how: 'Connect Google under Settings → Connectors. No score is shown until both sources are read.' },
      actions: [{ label: 'Connect Google', href: connectHref }],
      computed: `Score = ${FORMULA}. Demand (impressions), business value (GA4 key-event rate) and reachability (position 4 to 20) are percentile ranks among the pages that match GA4.`,
    };
  }
  if (!ready.gsc || !ready.ga4) {
    const missing = [!ready.gsc ? 'a Search Console site' : null, !ready.ga4 ? 'a GA4 property' : null].filter(Boolean).join(' and ');
    return {
      state: 'needs',
      message: `Google is connected, but ${missing} is not picked for ${project.domain}. Both are needed for the score.`,
      needs: { what: missing, envVar: '', how: 'Traffic → Get Started → pick both for this project.' },
      actions: [{ label: 'Get Started', href: connectHref }],
    };
  }

  const win = opportunityWindow();
  const scope = { projectId: project.id ?? null };
  const [gsc, ga4] = await Promise.all([
    google.gscQuery(workspace.id, { startDate: win.startDate, endDate: win.endDate, dimensions: ['page'], rowLimit: GSC_ROW_LIMIT }, scope).catch((e) => ({ error: e })),
    google.ga4RunReportRaw(workspace.id, {
      dateRanges: [{ startDate: win.startDate, endDate: win.endDate }],
      dimensions: [{ name: 'hostName' }, { name: 'landingPage' }],
      metrics: [{ name: 'sessions' }, { name: 'engagedSessions' }, { name: 'keyEvents' }, { name: 'engagementRate' }, { name: 'sessionKeyEventRate' }],
      dimensionFilter: ORGANIC_FILTER,
      orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
      limit: GA4_ROW_LIMIT,
    }, scope).catch((e) => ({ error: e })),
  ]);
  const source = { name: 'Google Search Console + GA4', fetchedAt: new Date().toISOString(), cost: 0, cached: false };
  const notes = [];
  if (gsc.error) { logGoogleFailure('seo-opportunities:gsc', gsc.error); notes.push(`Search Console: ${googleFailureText(gsc.error)}.`); }
  if (ga4.error) { logGoogleFailure('seo-opportunities:ga4', ga4.error); notes.push(`GA4: ${googleFailureText(ga4.error)}.`); }
  if (gsc.error || ga4.error) return { state: 'error', message: `${notes.join(' ')} No score is shown from one source alone.`, source };

  const res = scoreOpportunities({ gscRows: gsc.rows, ga4Rows: ga4.rows, limit });
  if (gsc.rows.length >= GSC_ROW_LIMIT) notes.push(`Search Console returned ${GSC_ROW_LIMIT} pages (the most it sends); pages beyond that are not scored.`);
  if (ga4.rowCount > ga4.rows.length) notes.push(`GA4 returned ${ga4.rows.length} of ${ga4.rowCount} landing-page rows; unmatched pages may be partial.`);
  if (ga4.limited?.sampled || ga4.limited?.dataLoss) notes.push('Google marked the GA4 data as sampled or limited; treat the scores as indicative.');
  if (res.coverage.ga4RowsConsidered === 0 && res.totalCandidateRows > 0) notes.push('GA4 recorded no organic landing pages in this window, so every page is partial. This is usually a property that started collecting recently.');
  if (res.coverage.duplicateGa4Keys > 0) notes.push(`${res.coverage.duplicateGa4Keys} GA4 landing pages map to the same page (query strings); the last row is used, as in open-seo.`);

  const statusText = (c) => {
    if (c.status === 'scored') return 'scored';
    const names = c.missing.map((m) => ({
      ga4_page_match: 'no GA4 match',
      too_few_pages: `too few pages to rank (need ${MIN_JOINED_PAGES} matched)`,
      impressions: 'impressions missing',
      position: 'position missing',
      sessionKeyEventRate: 'key-event rate missing',
      engagementRate: 'engagement rate missing',
    }[m] || m));
    return `partial: ${names.join(', ')}`;
  };
  const rows = res.rows.map((c) => ({
    page: c.normalizedPage || c.page,
    url: c.page || null,
    status: statusText(c),
    score: c.score,
    demand: r2(c.components.demand),
    businessValue: r2(c.components.businessValue),
    reachability: r2(c.components.reachability),
    impressions: c.impressions,
    clicks: c.clicks,
    position: c.position == null ? null : Math.round(c.position * 10) / 10,
    sessions: c.ga4 ? c.ga4.sessions : null,
    keyEvents: c.ga4 ? c.ga4.keyEvents : null,
    keyEventRate: c.ga4 ? pctOf(c.ga4.sessionKeyEventRate) : null,
  }));
  const bvLabel = res.scoring.businessValueMetric === 'engagementRate' ? 'Business value (engagement rate: no key events on the joined pages)' : 'Business value (session key-event rate)';
  const cov = res.coverage;
  const scoredTop = res.rows.filter((c) => c.score != null).map((c) => c.score);
  return {
    state: rows.length ? 'ok' : 'empty',
    message: rows.length ? (notes.join(' ') || undefined) : `No page ranks 4 to 20 in Search Console for ${project.domain} in ${win.startDate} to ${win.endDate}. ${notes.join(' ')}`.trim(),
    kpis: [
      { label: 'Scored pages', value: res.scoredRows, sub: res.scoring.scoringEnabled ? `score 0 to 100, ${win.startDate} to ${win.endDate}` : `no score: fewer than ${MIN_JOINED_PAGES} pages matched GA4` },
      { label: 'Partial rows', value: res.partialRows, sub: 'missing an input: no score given' },
      { label: 'Candidates (position 4 to 20)', value: res.totalCandidateRows, sub: `${cov.matchedRows} matched to GA4` },
      { label: 'Top score', value: scoredTop.length ? Math.max(...scoredTop) : '—', sub: 'of scored pages' },
    ],
    tables: [
      {
        title: `Search opportunities (${rows.length} of ${res.totalCandidateRows})`,
        columns: [
          { key: 'page', label: 'Page', link: 'url' },
          { key: 'score', label: 'Score', align: 'right', kind: 'int' },
          { key: 'status', label: 'Status' },
          { key: 'demand', label: 'Demand', align: 'right' },
          { key: 'businessValue', label: bvLabel, align: 'right' },
          { key: 'reachability', label: 'Reachability', align: 'right' },
          { key: 'impressions', label: 'Impressions', align: 'right', kind: 'int' },
          { key: 'clicks', label: 'Clicks', align: 'right', kind: 'int' },
          { key: 'position', label: 'Avg pos.', align: 'right' },
          { key: 'sessions', label: 'Organic sessions', align: 'right', kind: 'int' },
          { key: 'keyEvents', label: 'Key events', align: 'right', kind: 'int' },
          { key: 'keyEventRate', label: 'Key-event rate %', align: 'right' },
        ],
        rows,
        note: 'Score = round(100 × (0.5 × demand + 0.3 × business value + 0.2 × reachability)). Demand, business value and reachability are percentile ranks (0 to 1) among the pages that matched GA4 in this window, so the score is relative to this site. A partial row shows the real inputs it has and no score.',
      },
    ],
    source,
    computed: `Search Console searchAnalytics.query, dimension page, ${win.startDate} to ${win.endDate}, pages with average position 4 to 20 (inclusive). GA4 runReport, dimensions hostName and landingPage, metrics sessions, engagedSessions, keyEvents, engagementRate, sessionKeyEventRate, filtered to sessionDefaultChannelGroup = Organic Search, same dates. Pages are joined on host + path (query string and trailing slash removed). Dates are UTC here; open-seo uses the GA4 property time zone. Results are kept 15 minutes per project; refresh is allowed once a minute. Ported from open-seo (MIT, Ben Senescu): see THIRD_PARTY_NOTICES.md.`,
  };
}

registerTool(TOOL, async ({ workspace, project, input = {} }) => {
  if (!project) return { state: 'empty', message: 'Create a project to pick its Search Console site and GA4 property.', actions: [{ label: 'New project', href: '/projects/new' }] };
  const key = viewKey(TOOL, workspace.id, project.id, true);
  // Refresh bypasses the cache at most once a minute per project. A refused refresh serves the cached view.
  const wantRefresh = input.refresh === '1' || input.refresh === 1;
  const bypass = wantRefresh && (await consumeRateLimit(`ga4-refresh:${TOOL}:${workspace.id}:${project.id}`, { limit: 1, seconds: 60 }));
  const refreshAction = { label: 'Refresh (once a minute)', href: `/seo/search-opportunities?project=${project.id}&refresh=1` };
  const hit = bypass ? null : cacheGet(key);
  if (hit) {
    return { ...hit.vm, source: { ...hit.vm.source, cached: true }, message: [hit.vm.message, `Showing the result cached at ${new Date(hit.at).toISOString()} (kept ${CACHE_TTL_MS / 60000} minutes).`].filter(Boolean).join(' '), actions: [...(hit.vm.actions || []), refreshAction] };
  }
  const vm = await build({ workspace, project, input });
  if (vm.state === 'ok' || vm.state === 'empty') cacheSet(key, vm);
  return { ...vm, actions: [...(vm.actions || []), refreshAction] };
});
