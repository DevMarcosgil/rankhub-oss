// Research desk. Reads stored rank rows, crawl issue history, work items, the page join and
// place timelines. Opening the page does not call DataForSEO. Search Console and GA4 are read
// on the Pages tab when that project is already connected (Google's own APIs).
import { q } from '../db.js';
import { registerTool } from './registry.js';
import { readiness, gscByPage, ga4OrganicByPage, gscWindow } from '../engines/ga4-actuals.js';
import { joinPages, locationTimeline } from '../engines/research-loop.js';
import * as google from '../integrations/google.js';

const TABS = [
  ['serp', 'Result rows'],
  ['issues', 'Issue history'],
  ['work', 'Work'],
  ['timeline', 'Timeline'],
  ['pages', 'Pages'],
  ['places', 'Places'],
];

const asObj = (v) => {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return null; }
};
const day = (v) => (v == null ? '' : String(v instanceof Date ? v.toISOString() : v).slice(0, 10));
const brief = (obj) => {
  if (!obj || typeof obj !== 'object') return '';
  return Object.entries(obj).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k} ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ').slice(0, 240);
};

function tabsFor(project, active) {
  return TABS.map(([key, label]) => ({ key, label, href: `/seo/research-desk?project=${project.id}&tab=${key}`, active: key === active }));
}

async function serpTab(project) {
  const rows = await q(
    `SELECT s.run_date, s.rank_group, s.domain, s.url, s.title, s.is_own, k.keyword
     FROM rank_serp_rows s JOIN keywords k ON k.id = s.keyword_id
     WHERE s.project_id = ? ORDER BY s.run_date DESC, k.keyword, s.rank_group LIMIT 500`,
    [project.id],
  );
  const days = new Set(rows.map((r) => day(r.run_date)));
  return {
    kpis: [
      { label: 'Stored rows', value: rows.length, sub: rows.length === 500 ? 'latest 500' : 'every organic row kept' },
      { label: 'Check days', value: days.size, sub: 'from rank checks' },
      { label: 'Our rows', value: rows.filter((r) => r.is_own).length, sub: 'domain match' },
    ],
    tables: [{
      title: 'Organic rows from rank checks',
      note: 'The position check still stores a top-10 summary for competitor scores. This table is the full fetched list, including rows past 10. Nothing is fetched when you open the page. A blank URL: Google hid that page behind a goto link and only the site is known (D-473); rows from about 2026-10-30 to 2026-11-14 may still hold the goto link itself.',
      columns: [
        { key: 'day', label: 'Day' }, { key: 'keyword', label: 'Keyword' }, { key: 'rank', label: 'Rank', align: 'right' },
        { key: 'domain', label: 'Domain' }, { key: 'url', label: 'URL' }, { key: 'own', label: 'Ours' },
      ],
      rows: rows.map((r) => ({ day: day(r.run_date), keyword: r.keyword, rank: r.rank_group, domain: r.domain, url: r.url, own: r.is_own ? 'yes' : '' })),
    }],
    computed: 'Each rank check writes one row per organic result in the response (depth is the project setting, 30 by default, up to 100). is_own is an exact host match, www ignored, subdomains excluded.',
  };
}

async function issuesTab(project) {
  const rows = await q(
    'SELECT id, rule_id, url, severity, status, first_crawl_id, last_crawl_id, updated_at FROM audit_issue_states WHERE project_id = ? ORDER BY FIELD(status, "regressed", "open", "muted", "fixed"), severity, id DESC LIMIT 400',
    [project.id],
  );
  const count = (s) => rows.filter((r) => r.status === s).length;
  return {
    kpis: [
      { label: 'Open', value: count('open'), sub: 'still on the latest crawl that saw them' },
      { label: 'Regressed', value: count('regressed'), sub: 'gone, then back' },
      { label: 'Fixed', value: count('fixed'), sub: 'absent on a later crawl' },
      { label: 'Muted', value: count('muted'), sub: 'left alone on later crawls' },
    ],
    tables: [{
      title: 'Issue history',
      note: 'A new crawl moves each rule and URL. Muted stays muted. A fixed issue that returns is regressed, and its work item reopens. A fixed issue closes its work item.',
      columns: [
        { key: 'status', label: 'Status' }, { key: 'severity', label: 'Severity' }, { key: 'rule', label: 'Check' },
        { key: 'url', label: 'URL' }, { key: 'first', label: 'First crawl' }, { key: 'last', label: 'Last crawl' },
        { key: 'actions', label: '', kind: 'actions' },
      ],
      rows: rows.map((r) => ({
        status: r.status, severity: r.severity, rule: r.rule_id, url: r.url, first: r.first_crawl_id, last: r.last_crawl_id,
        actions: r.status === 'muted'
          ? [{ label: 'Unmute', href: `/x/research/issue-state?id=${r.id}&project=${project.id}&status=open`, method: 'post' }]
          : [{ label: 'Mute', href: `/x/research/issue-state?id=${r.id}&project=${project.id}&status=muted`, method: 'post' }],
      })),
    }],
    computed: 'State is stored per project, rule and URL. The crawl diff on Site Audit is still the one-crawl added and fixed sample. This history is what later crawls update.',
  };
}

async function workTab(project) {
  const rows = await q(
    'SELECT source, title, status, baseline_json, check_on, outcome_json, created_at, closed_at FROM seo_work_items WHERE project_id = ? ORDER BY id DESC LIMIT 300',
    [project.id],
  );
  return {
    actions: [{ label: 'Make work from stored keyword gaps', href: `/x/research/gap-work?project=${project.id}`, method: 'post' }],
    kpis: [
      { label: 'Open', value: rows.filter((r) => r.status === 'open' || r.status === 'reopened').length, sub: 'including reopened' },
      { label: 'Done', value: rows.filter((r) => r.status === 'done').length, sub: 'with a measured outcome' },
      { label: 'From the crawl', value: rows.filter((r) => r.source === 'audit').length, sub: 'new issues' },
      { label: 'From gaps', value: rows.filter((r) => r.source === 'gap' || r.source === 'striking' || r.source === 'gsc').length, sub: 'striking distance, Search Console, stored gaps' },
    ],
    tables: [{
      title: 'Work',
      note: 'Created when a crawl finds a new issue, a tracked keyword enters positions 4-20, a Search Console query in that band is paired, a keyword plan is started, or you turn stored gap rows into work. Closing happens when the issue is absent or the keyword reaches the top 3. The button reads cached Labs gap responses only.',
      columns: [
        { key: 'status', label: 'Status' }, { key: 'source', label: 'Source' }, { key: 'title', label: 'Work' },
        { key: 'baseline', label: 'Baseline' }, { key: 'check', label: 'Check date' }, { key: 'outcome', label: 'Outcome' },
      ],
      rows: rows.map((r) => ({
        status: r.status, source: r.source, title: r.title, baseline: brief(asObj(r.baseline_json)),
        check: day(r.check_on), outcome: brief(asObj(r.outcome_json)),
      })),
    }],
    computed: 'Baseline is the position, severity or volume at the moment the row was opened. Outcome is written when the row closes or reopens. Check date is 28 days out on open, and the measurement day on close.',
  };
}

async function timelineTab(project) {
  const rows = await q(
    'SELECT happened_on, kind, summary FROM project_timeline WHERE project_id = ? ORDER BY happened_on DESC, id DESC LIMIT 200',
    [project.id],
  );
  return {
    kpis: [{ label: 'Events', value: rows.length, sub: 'newest 200' }],
    tables: [{
      title: 'What changed',
      columns: [{ key: 'day', label: 'Day' }, { key: 'kind', label: 'Kind' }, { key: 'summary', label: 'What happened' }],
      rows: rows.map((r) => ({ day: day(r.happened_on), kind: r.kind, summary: r.summary })),
    }],
    computed: 'One line per change: a new, fixed or regressed issue, a rank entering or leaving positions 4-20, a Search Console pairing, or a keyword plan that was started. Repeating the same crawl does not add a second line.',
  };
}

async function pagesTab(project, workspace) {
  const domain = project.domain;
  const bare = String(domain || '').replace(/^www\./, '');
  const labs = await q(
    `SELECT page, organic_etv AS traffic, organic_keywords AS keywords FROM page_snapshots
     WHERE workspace_id = ? AND domain IN (?, ?) AND snapshot_date = (
       SELECT MAX(snapshot_date) FROM page_snapshots WHERE workspace_id = ? AND domain IN (?, ?)
     )`,
    [workspace.id, bare, `www.${bare}`, workspace.id, bare, `www.${bare}`],
  ).catch(() => []);
  const crawl = await q(
    `SELECT p.url, p.status, p.title, p.word_count
     FROM crawl_pages p
     JOIN crawls c ON c.id = p.crawl_id AND c.project_id = ? AND c.workspace_id = ?
     WHERE c.state = "done" AND c.id = (
       SELECT MAX(id) FROM crawls WHERE project_id = ? AND workspace_id = ? AND state = "done"
     )`,
    [project.id, workspace.id, project.id, workspace.id],
  ).catch(() => []);
  let gsc = [];
  let ga4 = [];
  let note = 'Search Console and GA4 are not connected for this project, so those columns stay empty.';
  const ready = await readiness(workspace, project);
  if (ready.gsc) {
    const got = await gscByPage(workspace, project, 28);
    if (got?.map) gsc = [...got.map.values()];
    if (got?.error) note = `Search Console: ${got.error}`;
    else note = `Search Console pages: ${gsc.length}.`;
  }
  if (ready.ga4) {
    const range = { startDate: '28daysAgo', endDate: 'yesterday' };
    const got = await ga4OrganicByPage(workspace, project, range);
    if (got?.map) ga4 = [...got.map.entries()].map(([page, v]) => ({ page, sessions: v.sessions }));
    note += got?.error ? ` GA4: ${got.error}` : ` GA4 pages: ${ga4.length}.`;
  }
  const joined = joinPages({ labs, crawl, gsc, ga4 });
  return {
    actions: ready.gsc ? [{ label: 'Pair Search Console queries in positions 4-20', href: `/x/research/gsc-pair?project=${project.id}`, method: 'post' }] : [{ label: 'Connect Google', href: `/traffic/get-started?project=${project.id}` }],
    kpis: [
      { label: 'Pages', value: joined.length, sub: 'paths in any source' },
      { label: 'Crawled', value: joined.filter((r) => r.crawled).length, sub: 'latest finished crawl' },
      { label: 'With clicks', value: joined.filter((r) => r.clicks).length, sub: 'Search Console, 28 days' },
      { label: 'With sessions', value: joined.filter((r) => r.sessions).length, sub: 'GA4 organic landing pages' },
    ],
    tables: [{
      title: 'Pages across crawl, Labs, Search Console and GA4',
      note,
      columns: [
        { key: 'path', label: 'Path' }, { key: 'status', label: 'Crawl status', align: 'right' }, { key: 'words', label: 'Words', align: 'right' },
        { key: 'traffic', label: 'Labs traffic', align: 'right' }, { key: 'clicks', label: 'Clicks', align: 'right' },
        { key: 'impressions', label: 'Impressions', align: 'right' }, { key: 'gscPosition', label: 'GSC position', align: 'right' },
        { key: 'sessions', label: 'GA4 sessions', align: 'right' },
      ],
      rows: joined.slice(0, 300),
    }],
    computed: `Paths are matched with the trailing slash and host removed. Labs traffic is organic_etv from the newest page_snapshots row for ${bare} (a Labs estimate, written when Top Pages was run). Crawl status and word count are the latest finished crawl. Search Console clicks and GA4 organic sessions are Google's figures for 28 days when the connector is on. Window helper: ${gscWindow(28).startDate} to ${gscWindow(28).endDate} for a 28-day Search Console query. Pairing queries does not buy a result page; it stores URL and keyword pairs on the Striking distance on-page list.`,
  };
}

async function placesTab(project) {
  const runs = await q(
    `SELECT r.keyword, r.grid, r.run_at, g.label, g.city
     FROM map_rank_runs r
     LEFT JOIN map_rank_grids g ON g.id = r.grid_id AND g.project_id = r.project_id
     WHERE r.project_id = ? ORDER BY r.run_at ASC LIMIT 200`,
    [project.id],
  );
  const series = locationTimeline(runs.map((r) => {
    const grid = asObj(r.grid) || {};
    return { location: r.label || r.city || 'Project centre', keyword: r.keyword, runAt: r.run_at, cells: grid.cells || [] };
  }));
  const flat = [];
  for (const s of series) for (const p of s.points) flat.push({ location: s.location, ...p });
  const charts = series.filter((s) => s.points.some((p) => p.avg != null)).slice(0, 6).map((s, i) => ({
    id: `place-${i}`,
    type: 'line',
    title: s.location,
    labels: s.points.map((p) => p.day),
    datasets: [{ label: 'Average position where the business ranked', data: s.points.map((p) => p.avg) }],
    note: 'Average of the grid cells that had a position. A cell with no listing is left out of the average and counted in Ranked.',
  }));
  return {
    kpis: [
      { label: 'Places', value: series.length, sub: 'grid label or city' },
      { label: 'Stored grids', value: runs.length, sub: 'newest 200' },
    ],
    charts,
    tables: [{
      title: 'Place timeline',
      note: 'Each point is one stored map grid. Places come from the grid\'s label or city. A grid with no saved place is "Project centre".',
      columns: [
        { key: 'location', label: 'Place' }, { key: 'day', label: 'Day' }, { key: 'keyword', label: 'Keyword' },
        { key: 'avg', label: 'Avg position', align: 'right' }, { key: 'ranked', label: 'Ranked cells', align: 'right' }, { key: 'total', label: 'Cells', align: 'right' },
      ],
      rows: flat,
    }],
    computed: 'Average position = mean of cell positions greater than 0. The map grid itself is bought only when someone runs Map Rank. This page reads map_rank_runs.',
  };
}

registerTool('seo/research-desk', async ({ workspace, project, input, req }) => {
  if (!project) return { state: 'empty', message: 'Pick a project. The research desk reads that project\'s stored checks.', actions: [{ label: 'New project', href: '/projects/new' }] };
  const tab = String(input?.tab || req?.query?.tab || 'serp');
  const active = TABS.some(([k]) => k === tab) ? tab : 'serp';
  const flash = [];
  const qy = req?.query || {};
  if (qy.started) flash.push('The keyword plan was started. Tracking rows, briefs and work items are in this project.');
  if (qy.paired) flash.push(`Search Console pairing stored ${qy.paired} quer${qy.paired === '1' ? 'y' : 'ies'} in positions 4-20.`);
  if (qy.gaps) flash.push(`Stored gap responses produced ${qy.gaps} keyword${qy.gaps === '1' ? '' : 's'} to close. New work items: ${qy.opened || 0}.`);
  if (qy.muted) flash.push('Issue status updated.');
  if (qy.notice) flash.push(String(qy.notice).slice(0, 300));
  const body = active === 'issues' ? await issuesTab(project)
    : active === 'work' ? await workTab(project)
      : active === 'timeline' ? await timelineTab(project)
        : active === 'pages' ? await pagesTab(project, workspace)
          : active === 'places' ? await placesTab(project)
            : await serpTab(project);
  const empty = !(body.tables || []).some((t) => t.rows?.length) && active !== 'work';
  return {
    state: empty && active !== 'pages' && active !== 'places' ? 'empty' : 'ok',
    message: empty && active === 'serp' ? 'No rank check has stored organic rows for this project yet. A rank check keeps every organic row it fetches, not only the first 10.' : undefined,
    tabs: tabsFor(project, active),
    flash: flash.join(' ') || undefined,
    source: { name: 'RankHub database' + (active === 'pages' ? ' + Google Search Console and GA4 when connected' : ''), fetchedAt: new Date().toISOString(), cost: 0, cached: true },
    ...body,
  };
});

export async function gscQueryPairs(workspace, project) {
  try {
    const ready = await readiness(workspace, project);
    if (!ready.gsc) return { error: 'Search Console is not connected for this project.' };
    const got = await google.gscQuery(workspace.id, { ...gscWindow(28), dimensions: ['query', 'page'], rowLimit: 250 }, { projectId: project.id });
    return { rows: got.rows || [] };
  } catch (e) {
    return { error: String(e.message || e).slice(0, 300) };
  }
}
