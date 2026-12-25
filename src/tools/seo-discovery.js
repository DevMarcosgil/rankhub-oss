// Lane S3 tools (2026-10-17):
//   seo/page-gap          Page-level content gap: keywords a competitor PAGE ranks for and your page does not
//                         (DataForSEO Labs page_intersection). One paid call per Run; cached 7 days.
//   seo/content-discovery Content Explorer equivalent + web brand mentions (DataForSEO Content Analysis). Discover finds
//                         pages that mention a keyword; Brand mentions stores new citations of the project's brand terms in
//                         `mentions`, checks whether each page links to us, and turns an unlinked mention into an outreach
//                         prospect (drafts only; RankHub never sends outreach).
// Cost policy (same as the other SEO pages): opening a page only reads the 7-day cache. A paid call needs Run (a POST),
// the quote is on the page first, and every number carries source, fetched-at and cost.
import { registerTool } from './registry.js';
import { guard, pull, peek, first, items, sourceOf, kwRow, labsLocation } from './seo.js';
import { LANGUAGE, locationName } from '../data/locations.js';
import { priceHint } from '../simple/prices.js';
import { pageOf, pagedTask, buildPager, quoteUsd, pageHref } from '../engines/paging.js';
import * as gap from '../engines/page-gap.js';
import * as ca from '../engines/content-analysis.js';
import * as mentions from '../backlinks/web-mentions.js';
import * as outreach from '../backlinks/outreach.js';
import { brandTerms } from '../jobs/news_watch.js';

const TTL = 7;
const enc = encodeURIComponent;
const fmtN = (n) => (n == null ? '?' : Number(n).toLocaleString('en-US'));
const usd4 = (v) => (v == null ? '' : `$${Number(v).toFixed(4)}`);

async function pagerFor({ req, basePath, endpoint, baseTask, page, size, res }) {
  const total = first(res)?.total_count ?? null;
  const shown = items(res).length;
  const more = total != null ? page * size < total : shown >= size;
  const nextCached = more ? !!(await peek(endpoint, pagedTask(baseTask, page + 1, size)).catch(() => null)) : false;
  return buildPager({ basePath, query: req?.query, page, size, shown, total, endpoint, nextCached, auth: req?.auth });
}

// =====================================================================================
// Page Gap
// =====================================================================================
const PG_TABS = [{ key: 'missing', label: 'Missing from your page' }, { key: 'shared', label: 'Shared with your page' }];

registerTool('seo/page-gap', guard(async ({ req, input, dfs }) => {
  const tab = PG_TABS.some((t) => t.key === input.tab) ? input.tab : 'missing';
  const ours = gap.parsePageList(input.url, 1)[0] || null;
  const comps = gap.parsePageList(req?.query?.competitors ?? (input.competitors || []).join(','), gap.MAX_COMPETITOR_PAGES) // the raw query keeps URL case; input.competitors is lower-cased;
  const shell = { tabs: PG_TABS };
  if (!ours || !comps.length) {
    return { ...shell, state: 'empty', message: 'Enter your page as a full URL (https://...) and one to four competitor pages. A trailing * covers a whole section, for example https://competitor.com/roof-repair/*.' };
  }
  const loc = labsLocation(input.location);
  const args = { ours, competitors: comps, loc, lang: LANGUAGE };
  const baseTask = tab === 'missing' ? gap.missingTask(args) : gap.sharedTask(args);
  const page = pageOf(req?.query);
  const res = await pull(dfs, gap.PAGE_INTERSECTION, pagedTask(baseTask, page, gap.GAP_LIMIT), { ttlDays: TTL, run: input.run });
  const pager = await pagerFor({ req, basePath: '/seo/page-gap', endpoint: gap.PAGE_INTERSECTION, baseTask, page, size: gap.GAP_LIMIT, res });
  const quote = quoteUsd(gap.PAGE_INTERSECTION, gap.GAP_LIMIT);
  if (!res) {
    return {
      ...shell, state: 'empty',
      message: `Press Run to compare your page with ${comps.length} competitor page${comps.length === 1 ? '' : 's'}: one Labs page_intersection call${priceHint(quote, req?.auth, { bare: true, sep: ', ' })}. Opening this page never spends; a result fetched in the last ${TTL} days shows here at no cost.`,
      ...(page > 1 ? { tables: [{ title: `Page ${page}`, columns: [{ key: 'keyword', label: 'Keyword' }], rows: [], pager }] } : {}),
    };
  }
  const list = items(res);
  const total = first(res)?.total_count ?? null;
  const rows = tab === 'missing' ? gap.missingRows(list, comps, kwRow) : gap.sharedRows(list, ours, comps, kwRow);
  const volume = rows.reduce((n, r) => n + (r.volume || 0), 0);
  const kwCols = [{ key: 'intent', label: 'Intent', kind: 'chip' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'kd', label: 'KD', align: 'right' }, { key: 'cpc', label: 'CPC', align: 'right', kind: 'usd' }];
  const table = tab === 'missing'
    ? { title: `Keywords their pages rank for and yours does not (${rows.length}${total != null ? ` of ${fmtN(total)}` : ''})`, columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'theirPositions', label: 'Their pages (position)' }, { key: 'bestPos', label: 'Best of them', align: 'right' }, ...kwCols], rows, pager, selectable: 'keyword', totals: [{ label: 'Keywords', value: rows.length, kind: 'int' }, { label: 'Volume', value: volume, kind: 'int' }] }
    : { title: `Keywords your page and every competitor page rank for (${rows.length}${total != null ? ` of ${fmtN(total)}` : ''})`, columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'myPos', label: 'You', align: 'right' }, { key: 'theirPositions', label: 'Their pages (position)' }, { key: 'behind', label: 'Places behind the best', align: 'right' }, ...kwCols], rows, pager, selectable: 'keyword', totals: [{ label: 'Keywords', value: rows.length, kind: 'int' }, { label: 'Volume', value: volume, kind: 'int' }] };
  const behind = rows.filter((r) => r.behind != null && r.behind > 0).length;
  return {
    ...shell,
    state: rows.length ? 'ok' : 'empty',
    message: rows.length ? undefined : (tab === 'missing' ? 'No keyword found where a competitor page ranks and yours does not.' : 'No keyword found where your page and every competitor page rank.'),
    kpis: [
      { label: tab === 'missing' ? 'Missing keywords (index total)' : 'Shared keywords (index total)', value: total, sub: `${locationName(loc)} · showing ${rows.length}` },
      { label: 'Volume (shown)', value: volume, sub: 'monthly searches, Labs' },
      ...(tab === 'shared' ? [{ label: 'Where you trail', value: behind, sub: 'shared keywords with a competitor page ahead of you' }] : []),
    ],
    tables: [table],
    source: sourceOf(`DataForSEO Labs page_intersection (${locationName(loc)})`, [res]),
    computed: `${tab === 'missing' ? `pages = the ${comps.length} competitor URL${comps.length === 1 ? '' : 's'}, exclude_pages = your page, intersection_mode union: keywords any competitor page ranks for (organic) while your page does not` : 'pages = your page then the competitor URLs, intersection_mode intersect: keywords every listed page ranks for (organic)'}. Sorted by monthly volume, ${gap.GAP_LIMIT} rows a page; ?page=N reads the next ${gap.GAP_LIMIT} (same call with offset, its own cache entry, bought only by Run). Subdomains are not included. Position = rank_group in the organic results. One call, list price $0.012 per task + $0.00012 per item (dataforseo.com/pricing/dataforseo-labs/dataforseo-google-api), cached ${TTL} days. A trailing * on a URL covers that whole section.`,
  };
}));

// =====================================================================================
// Content Discovery (Content Explorer equivalent) and web brand mentions
// =====================================================================================
const CD_TABS = [{ key: 'discover', label: 'Discover' }, { key: 'mentions', label: 'Brand mentions' }];
const SENT_LABEL = { positive: 'positive', negative: 'negative', neutral: 'neutral' };

// Page-type filter links (plain GET links; they spend nothing).
function typeLinks(req, basePath, active) {
  return [['', 'All page types'], ...ca.PAGE_TYPES.map((t) => [t, t])].map(([key, label]) => ({ label: key === (active || '') ? `${label} (selected)` : label, href: pageHref(basePath, { ...(req?.query || {}), types: key, tab: 'discover' }, 1) }));
}

// POST actions on this page: add a domain to the outreach pipeline (drafts only), and the free link check.
async function actionFlash({ req, workspace, project, user }) {
  if (req?.method !== 'POST' || !project) return null;
  const qy = req.query || {};
  const action = String(qy.action || '');
  if (action === 'prospect') {
    const note = `Content Discovery${qy.keyword ? `: ${String(qy.keyword).slice(0, 80)}` : ''}${qy.mention_url ? ` · ${String(qy.mention_url).slice(0, 200)}` : ''}`;
    const r = await outreach.addProspect(workspace.id, project.id, { domain: qy.domain, note, source: 'content-discovery', userId: user?.id || null });
    return r.ok ? (r.existed ? `${r.domain} is already in the outreach pipeline.` : `Added ${r.domain} to outreach (stage New). Drafts only: RankHub never sends outreach email.`) : r.error;
  }
  if (action === 'check_links') {
    const r = await mentions.checkLinks(workspace.id, project);
    return r.checked ? `Checked ${r.checked} page(s): ${r.linked} link to ${project.domain}, ${r.unlinked} do not, ${r.failed} could not be read.` : 'Every stored mention has been checked already.';
  }
  return null;
}

registerTool('seo/content-discovery', guard(async (ctx) => {
  const { req, input, dfs, workspace, project } = ctx;
  const tab = CD_TABS.some((t) => t.key === input.tab) ? input.tab : 'discover';
  const base = { tabs: CD_TABS };
  const flash = await actionFlash(ctx);
  if (flash) base.flash = flash;
  return { ...base, ...(tab === 'mentions' ? await mentionsTab({ req, input, dfs, workspace, project }) : await discoverTab({ req, input, dfs, project })) };
}));

async function discoverTab({ req, input, dfs, project }) {
  const keyword = input.keyword;
  const basePath = '/seo/content-discovery';
  if (!keyword) return { state: 'empty', message: 'Enter a keyword, a topic or a competitor name in quotes to find the news, blog and organization pages that mention it.' };
  const types = String(req?.query?.types || '').split(',').map((t) => t.trim()).filter((t) => ca.PAGE_TYPES.includes(t));
  const mode = String(req?.query?.mode) === 'all' ? 'as_is' : 'one_per_domain';
  const baseTask = ca.searchTask({ keyword, pageTypes: types, mode, excludeDomain: project?.domain || null });
  const page = pageOf(req?.query);
  const res = await pull(dfs, ca.SEARCH_ENDPOINT, pagedTask(baseTask, page, ca.PAGE_SIZE), { ttlDays: TTL, run: input.run });
  const quote = quoteUsd(ca.SEARCH_ENDPOINT, ca.PAGE_SIZE);
  const pager = await pagerFor({ req, basePath, endpoint: ca.SEARCH_ENDPOINT, baseTask, page, size: ca.PAGE_SIZE, res });
  const actions = typeLinks(req, basePath, types.length === 1 ? types[0] : '');
  if (!res) {
    return { state: 'empty', actions, message: `Press Run to search the web index for "${keyword}": one Content Analysis call${priceHint(quote, req?.auth, { bare: true, sep: ', ' })} for ${ca.PAGE_SIZE} rows. Opening this page never spends; a search fetched in the last ${TTL} days shows here at no cost.`, ...(page > 1 ? { tables: [{ title: `Page ${page}`, columns: [{ key: 'title', label: 'Page' }], rows: [], pager }] } : {}) };
  }
  const total = first(res)?.total_count ?? null;
  const rows = items(res).map(ca.citationRow).map((r) => ({
    ...r,
    flag: ca.prospectFlag(r),
    actions: project && r.domain && !ca.prospectFlag(r) ? [{ label: 'Add as link prospect', href: `${basePath}?project=${project.id}&action=prospect&domain=${enc(r.domain)}&keyword=${enc(keyword)}&mention_url=${enc(r.url || '')}`, method: 'post' }] : [],
  }));
  const sc = ca.sentimentCounts(rows);
  return {
    state: rows.length ? 'ok' : 'empty',
    message: rows.length ? undefined : `The index has no pages for "${keyword}"${types.length ? ` of type ${types.join(', ')}` : ''}.`,
    actions,
    kpis: [
      { label: 'Pages in the index', value: total, sub: mode === 'as_is' ? 'every citation' : 'search mode: one citation per domain' },
      { label: 'Shown', value: rows.length, sub: `page ${page}, strongest domains first` },
      { label: 'Positive / negative', value: `${sc.positive} / ${sc.negative}`, sub: `${sc.neutral} neutral, ${sc.unknown} without a sentiment` },
    ],
    tables: [{
      title: `Pages that mention "${keyword}" (${rows.length}${total != null ? ` of ${fmtN(total)}` : ''})`,
      columns: [{ key: 'title', label: 'Page', link: 'url' }, { key: 'domain', label: 'Domain' }, { key: 'authority', label: 'Authority', align: 'right' }, { key: 'pageTypeLabel', label: 'Type' }, { key: 'sentiment', label: 'Sentiment', kind: 'chip' }, { key: 'published', label: 'Published', kind: 'date' }, { key: 'snippet', label: 'Snippet' }, { key: 'spam', label: 'Spam', align: 'right' }, { key: 'flag', label: 'Prospect note' }, ...(project ? [{ key: 'actions', label: '', kind: 'actions' }] : [])],
      rows: rows.map((r) => ({ ...r, pageTypeLabel: r.pageTypes.join(', ') })),
      pager,
      note: 'Add as link prospect puts the domain in Competitor Backlinks > Outreach (stage New). Drafts only: nothing is ever sent from RankHub.',
    }],
    source: sourceOf('DataForSEO Content Analysis search', [res]),
    computed: `content_analysis/search/live for the keyword, ${mode === 'as_is' ? 'every citation' : 'one citation per domain'}${types.length ? `, page types ${types.join(' + ')}` : ''}${project ? `, your own domain (${project.domain}) excluded` : ''}, sorted by domain rank. ${ca.PAGE_SIZE} rows a page; ?page=N reads the next ${ca.PAGE_SIZE} (same call with offset, its own cache entry, bought only by Run). Authority = DataForSEO domain_rank / 10. Sentiment = the largest of the provider's positive / neutral / negative probabilities for that citation, blank when none was returned. Prospect note: spam score ${ca.PROSPECT_SPAM_MAX}+ or a page type other than news, blog or organization is not offered as a prospect. Price: $0.024 per task + $0.000036 per row, one rate for every /content_analysis/* endpoint (dataforseo.com/pricing/content-analysis, read 2026-10-17), cached ${TTL} days. The index size is DataForSEO's; no coverage claim is made.`,
  };
}

async function mentionsTab({ req, input, dfs, workspace, project }) {
  const basePath = '/seo/content-discovery';
  const shell = {};
  if (!project) return { ...shell, state: 'empty', message: 'Open a project to watch the web for its brand name and domain.' };
  const tasks = ca.mentionTasks(brandTerms(project), project.domain);
  if (!tasks.length) return { ...shell, state: 'empty', message: 'This project has no brand name or domain to search for.' };
  const quote = Math.round(tasks.reduce((n) => n + quoteUsd(ca.SEARCH_ENDPOINT, ca.PAGE_SIZE), 0) * 10000) / 10000;
  // A Run (POST) fetches one page of citations per brand term and stores the new URLs; a plain open reads the cache only.
  const calls = [];
  let stored = 0; let seen = 0;
  for (const { term, task } of tasks) {
    const res = await pull(dfs, ca.SEARCH_ENDPOINT, task, { ttlDays: TTL, run: input.run });
    if (!res) continue;
    calls.push(res);
    if (input.run) { const s = await mentions.saveMentions(workspace.id, project.id, term, items(res).map(ca.citationRow)); stored += s.stored; seen += s.seen; }
  }
  const rows = await mentions.listMentions(workspace.id, project.id);
  const counts = await mentions.mentionCounts(workspace.id, project.id);
  const flash = input.run && calls.length ? `Found ${seen} citation(s); ${stored} new. ${calls.filter((c) => !c.cached).length} paid call(s), ${usd4(calls.reduce((n, c) => n + (Number(c.cost) || 0), 0))} charged by DataForSEO.` : null;
  const view = rows.map((r) => ({
    title: r.title || r.url, url: r.url, domain: r.domain, term: r.term, authority: r.domain_rank, sentiment: r.sentiment, type: r.page_type,
    published: r.published_at ? new Date(r.published_at).toISOString().slice(0, 10) : null,
    found: r.found_at ? new Date(r.found_at).toISOString().slice(0, 10) : null,
    links: r.link_status === 'live' ? 'links to you' : r.link_status === 'mention-only' || r.link_status === 'absent' ? 'no link' : r.link_status || 'not checked',
    actions: r.link_status !== 'live' && r.domain ? [{ label: 'Ask for a link', href: `${basePath}?project=${project.id}&tab=mentions&action=prospect&domain=${enc(r.domain)}&keyword=${enc(r.term)}&mention_url=${enc(r.url)}`, method: 'post' }] : [],
  }));
  const actions = counts.unchecked ? [{ label: `Check ${Math.min(mentions.CHECK_BATCH, counts.unchecked)} page(s) for a link to ${project.domain} (free)`, href: `${basePath}?project=${project.id}&tab=mentions&action=check_links`, method: 'post' }] : [];
  const message = rows.length ? undefined : `No web mentions stored yet. Press Run to search the web index for ${tasks.map((t) => t.term).join(' and ')}: ${tasks.length} Content Analysis call${tasks.length === 1 ? '' : 's'}${priceHint(quote, req?.auth, { bare: true, sep: ', ' })}. Opening this page never spends.`;
  return {
    state: rows.length ? 'ok' : 'empty',
    message,
    ...(flash ? { flash } : {}),
    actions,
    kpis: [
      { label: 'Web mentions stored', value: counts.total, sub: tasks.map((t) => t.term).join(' · ') },
      { label: 'Link to you', value: counts.linked, sub: 'page checked, link found' },
      { label: 'Unlinked mentions', value: counts.unlinked, sub: 'page checked, no link: a link ask' },
      { label: 'Not checked yet', value: counts.unchecked, sub: `the free check does ${mentions.CHECK_BATCH} pages a click` },
    ],
    tables: [{
      title: `Web mentions of ${project.name || project.domain} (${view.length})`,
      columns: [{ key: 'title', label: 'Page', link: 'url' }, { key: 'domain', label: 'Domain' }, { key: 'term', label: 'Found by' }, { key: 'authority', label: 'Authority', align: 'right' }, { key: 'sentiment', label: 'Sentiment', kind: 'chip' }, { key: 'type', label: 'Type' }, { key: 'published', label: 'Published', kind: 'date' }, { key: 'found', label: 'Found', kind: 'date' }, { key: 'links', label: 'Links to you?' }, { key: 'actions', label: '', kind: 'actions' }],
      rows: view,
      note: 'Google News mentions for the same terms are on Media Monitoring (PR). A page already stored by either source is not stored twice.',
    }],
    source: calls.length ? sourceOf('DataForSEO Content Analysis search', calls) : { name: 'RankHub mentions table (stored from earlier Runs)', fetchedAt: new Date(), cost: 0, cached: true },
    computed: `One content_analysis/search/live call per brand term (${tasks.map((t) => t.term).join(', ')}), your own domain excluded, one citation per domain, the strongest ${ca.PAGE_SIZE} by domain rank. New URLs are stored once per project in the mentions table (Run only; opening the page never writes). The link check fetches each stored page with the Link Scraper's polite crawler (robots.txt, 2 requests a second per host, honest user agent, no logins or CAPTCHA bypass) and looks for a link to ${project.domain}; it costs nothing at the vendor and runs only on its own button. "No link" = the page was read and links nowhere to your domain. Price per Run: ${tasks.length} x ($0.024 per task + $0.000036 per row), one rate for every /content_analysis/* endpoint (dataforseo.com/pricing/content-analysis, read 2026-10-17). Alerts and emails stay off: nothing here sends a message.`,
  };
}
