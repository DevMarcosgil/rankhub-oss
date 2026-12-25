import { priceHint, priceText, showPrices } from '../simple/prices.js';
// Backlink engine pages (docs/BACKLINK-ENGINE.md):
//   seo/backlink-engine        Link Scraper: counts, all scraped rows, run log, Run (spend gate) / Verify (free) / CSV imports
//   seo/competitor-backlinks   Add competitor, per-competitor backlinks with filters + CSV, "links to them but not us", intersect
//   seo/backlinks, seo/referring-domains  wrapped: extra tabs Live / Lost / Mentions / Unlinked mentions / Competitor intersect
// Page loads read MySQL only (D-402). Spending happens only after Run + Confirm, as a queued job.
import { registerTool, getTool } from './registry.js';
import * as store from '../backlinks/store.js';
import * as engine from '../backlinks/engine.js';
import * as repo from '../backlinks/repository.js';
import { categoriesProfile } from '../backlinks/categories.js';
import { queryVariants, estimate, gatePrice, PRICE } from '../backlinks/discover.js';
import { parseGscPagesCsv, parseSemrushCsv } from '../backlinks/sources.js';
import { normHost } from '../backlinks/extract.js';
import { loadCompetitorData, verticalsFor } from '../backlinks/intersect.js';
import { queueDiscover, queueVerify } from '../jobs/backlink_engine.js';
import { rootDomain } from '../data/bridge.js';

const ORIGINS = { search_google: 'Google search', search_bing: 'Bing search', bing_wmt: 'Bing Webmaster', gsc_csv: 'Search Console CSV', semrush_csv: 'Semrush CSV', semrush_top10: 'Semrush top 10', commoncrawl: 'Common Crawl', dfs_backlinks: 'DataForSEO seed' };
const DEFAULT_BUDGET = 1.0;
const DEPTH = 100;

export const ENGINE_TABS = [
  { key: 'scraped-live', label: 'Live (scraper)' },
  { key: 'scraped-lost', label: 'Lost (scraper)' },
  { key: 'scraped-mentions', label: 'Mentions' },
  { key: 'unlinked', label: 'Unlinked mentions' },
  { key: 'intersect', label: 'Competitor intersect' },
  { key: 'repo-history', label: 'History (repository)' },
  { key: 'repo-categories', label: 'Categories (repository)' },
];
const TAB_STATUS = { 'scraped-live': ['live'], 'scraped-lost': ['lost'], 'scraped-mentions': null, unlinked: ['mention-only'] };

const fmtDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const qs = (req, set = {}, drop = []) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries(req?.query || {})) if (v != null && !['format', 'run', 'confirm', ...drop].includes(k)) p.set(k, String(v)); for (const [k, v] of Object.entries(set)) { if (v == null || v === '') p.delete(k); else p.set(k, String(v)); } return p.toString(); };

export const LINK_COLUMNS = [
  { key: 'source_url', label: 'Source page', link: 'source_url' },
  { key: 'source_domain', label: 'Domain' },
  { key: 'anchor', label: 'Anchor' },
  { key: 'rel', label: 'Rel' },
  { key: 'http_status', label: 'HTTP', align: 'right' },
  { key: 'status', label: 'Status', kind: 'chip' },
  { key: 'first_seen', label: 'First seen' },
  { key: 'last_seen', label: 'Last seen' },
  { key: 'origin', label: 'Origin' },
  { key: 'class', label: 'Class', kind: 'chip' },
  { key: 'why', label: 'Why / note' },
  { key: 'href', label: 'Link target', hidden: true },
];
export const linkRow = (r) => ({
  source_url: String(r.source_url).startsWith('domain:') ? `https://${r.source_domain}/` : r.source_url,
  source_domain: r.source_domain, anchor: r.anchor, rel: r.rel, http_status: r.http_status, status: r.status,
  first_seen: fmtDate(r.first_seen), last_seen: fmtDate(r.last_seen),
  origin: String(r.origin || '').split(',').map((o) => ORIGINS[o] || o).join(', '),
  class: r.class, why: [r.class_reason, r.note].filter(Boolean).join(' · ') || null, href: r.href,
});

// Filter chips: origin (source) and class.
async function filterBar(req, ws, target) {
  const origins = await store.origins(ws, target);
  const src = String(req?.query?.src || '');
  const cls = String(req?.query?.cls || '');
  return [
    { label: 'Source', options: [{ key: '', label: 'All' }, ...origins.map((o) => ({ key: o.origin, label: `${ORIGINS[o.origin] || o.origin} (${o.n})` }))].map((o) => ({ ...o, active: o.key === src, href: `?${qs(req, { src: o.key })}` })) },
    { label: 'Class', options: [['', 'All'], ['ok', 'OK'], ['review', 'Review'], ['spam', 'Spam']].map(([k, l]) => ({ key: k, label: l, active: k === cls, href: `?${qs(req, { cls: k })}` })) },
  ];
}
const filtersFrom = (req) => ({ origin: req?.query?.src ? String(req.query.src) : null, cls: ['ok', 'review', 'spam'].includes(String(req?.query?.cls)) ? String(req.query.cls) : null, search: req?.query?.include ? String(req.query.include).slice(0, 100) : null });

const countsKpis = (c) => [
  { label: 'Live links', value: c.byStatus.live || 0, sub: `${(c.liveByClass.ok || 0) - (c.liveOwnNetwork || 0)} independent ok · ${c.liveOwnNetwork || 0} own network · ${c.liveByClass.review || 0} review · ${c.liveByClass.spam || 0} spam` },
  { label: 'Unlinked mentions', value: c.byStatus['mention-only'] || 0, sub: 'outreach targets' },
  { label: 'Lost', value: c.byStatus.lost || 0, sub: 'was live, link gone' },
  { label: 'Candidates', value: c.total, sub: `${c.byStatus.unverified || 0} not checked · ${c.byStatus.blocked || 0} blocked · ${c.byStatus.error || 0} error` },
];

const SOURCE = (rows) => ({ name: 'RankHub backlink engine (own crawler; candidates from search, Bing, GSC, Semrush CSV, Common Crawl)', fetchedAt: rows?.length ? new Date(Math.max(...rows.map((r) => new Date(r.last_checked || r.created_at || 0).getTime()))) : new Date(), cost: 0, cached: true });
const COMPUTED = `Candidates come from search-operator queries (Google + Bing through DataForSEO SERP, explicit Run only), Bing Webmaster inbound links (our verified sites), Search Console / Semrush CSV imports, Common Crawl and, for competitors, a DataForSEO backlinks seed. The RankHub crawler then visits each page (4 hosts at once, 2 requests/second per host, 20 s timeout, 2 retries, 5 redirects, AMP/print fallback when the page is thin), honors robots.txt and never passes logins, paywalls or CAPTCHAs. Live = the page has an <a href> to the target (rel recorded); Mention-only = it names the domain, brand or phone without a link; Lost = it was live before. Class: spam only for clear cases (casino/pharma/adult, .shop/.xyz link farms, free-list pages, link sellers, SEO-stats scrapers); borderline is Review. Page loads read stored rows only and cost $0.`;

async function ensureTarget(ctx, domain) {
  const ws = ctx.workspace.id;
  const own = (ctx.projects || []).find((p) => normHost(p.domain) === domain);
  const existing = (await store.listTargets(ws)).find((t) => t.domain === domain);
  if (existing) return existing;
  return store.addTarget({ workspaceId: ws, projectId: own?.id || ctx.project?.id || 0, domain, kind: own || engine.OWN[domain] ? 'own' : 'competitor', seededFrom: 'page' });
}

// Spend gate: Run shows the estimate, Run + Confirm queues the paid job.
async function runGate(ctx, target, kind) {
  const { req } = ctx;
  const profile = { domain: target, brands: (engine.OWN[target]?.brands) || [], phones: [], cities: ['Richmond KY', 'Lexington KY'], trade: engine.OWN[target]?.trade, owner: engine.OWN[target]?.owner, ownerWords: engine.OWN[target]?.ownerWords || [] };
  const variants = queryVariants({ ...profile, competitors: kind === 'own' ? engine.intersectCompetitors(target) : [], phones: ['0000000000'] });
  const budget = Math.min(Number(req?.query?.budget) || DEFAULT_BUDGET, 3);
  // BUG-066: the gate quotes the typical cost (measured per-query charge), with the worst case only as the cap.
  const gp = gatePrice({ queries: variants.length, engines: 2, depth: DEPTH, backlinksRows: kind === 'competitor' ? 500 : 0, budget });
  const est = gp.typical;
  if (String(req?.query?.confirm) !== '1') {
    return { gate: true, message: `Ready: about ${variants.length} search variants on Google and Bing${kind === 'competitor' ? ' plus one DataForSEO backlinks seed (one link per domain, up to 500)' : ''}${priceText(req.auth, `, typically about $${gp.typical.toFixed(3)} (never more than $${gp.cap.toFixed(3)})`)}. Confirm to spend it; the crawl that follows is free.`, actions: [{ label: `Confirm and run${showPrices(req.auth) ? ` (about $${gp.typical.toFixed(3)}, cap $${gp.cap.toFixed(3)})` : ''}`, href: `?${qs(req, { run: '1', confirm: '1', domain: target })}`, method: 'post' }], est, price: gp };
  }
  const id = await queueDiscover(ctx.workspace.id, target, { kind, budgetUsd: budget, depth: DEPTH });
  return { gate: false, flash: `Queued discovery for ${target} (job ${id}${priceText(req.auth, `, cap $${budget.toFixed(2)}`)}). The free verify crawl starts when it finishes; refresh to see rows.` };
}

async function handleImports(ctx, target) {
  const { req } = ctx;
  const kind = String(req?.query?.import || '');
  if (!['gsc', 'semrush'].includes(kind)) return null;
  const text = String(req?.query?.draft || req?.body?.csv || '');
  const parsed = kind === 'gsc' ? parseGscPagesCsv(text) : parseSemrushCsv(text);
  if (parsed.error) return `Import failed: ${parsed.error}`;
  const created = await store.addCandidates(ctx.workspace.id, target, parsed.rows);
  return `Imported ${parsed.rows.length} row(s) from ${kind === 'gsc' ? 'Search Console' : 'Semrush'} CSV (${created} new). Press Verify to crawl them (free).`;
}

// ---------- shared list view for one target ----------
async function listView(ctx, target, { statuses = null, title = null } = {}) {
  const ws = ctx.workspace.id;
  const f = filtersFrom(ctx.req);
  const rows = await store.listBacklinks(ws, target, { status: statuses, ...f, limit: 2000 });
  const c = await store.counts(ws, target);
  return {
    kpis: countsKpis(c),
    tables: [{ title: title || `Scraped backlinks for ${target} (${rows.length})`, columns: LINK_COLUMNS, rows: rows.map(linkRow), note: rows.length ? undefined : 'No rows match. Run discovery on Link Scraper, or import a CSV.' }],
    extra: { filters: await filterBar(ctx.req, ws, target) },
    source: SOURCE(rows),
    computed: COMPUTED,
    counts: c,
  };
}

async function intersectView(ctx, ourDomain) {
  const { rows, competitors } = await engine.intersectFor(ctx.workspace.id, ourDomain);
  const verts = verticalsFor(ourDomain);
  return {
    state: rows.length ? 'ok' : 'empty',
    message: rows.length ? undefined : verts.length ? `No referring domain links to 2+ of the ${competitors} competitors without linking to ${ourDomain}.` : `${ourDomain} has no competitor set yet. Add competitors on Competitor Backlinks.`,
    kpis: [{ label: 'Opportunities', value: rows.length, sub: 'link to 2+ competitors, not to us' }, { label: 'Competitors compared', value: competitors, sub: verts.join(', ') || 'added competitors only' }, { label: 'Need review', value: rows.filter((r) => r.class === 'review').length, sub: 'borderline, check by hand' }],
    tables: [{ title: `Competitor intersect for ${ourDomain}`, columns: [{ key: 'domain', label: 'Referring domain', link: 'href' }, { key: 'count', label: 'Competitors linked', align: 'right', kind: 'int' }, { key: 'competitors', label: 'Which competitors' }, { key: 'class', label: 'Class', kind: 'chip' }, { key: 'reason', label: 'Why' }], rows: rows.map((r) => ({ ...r, competitors: r.competitors.join(', '), href: `https://${r.domain}/` })) }],
    source: { name: 'Competitor referring domains (Semrush + DataForSEO top 10, 2026-10-02) + RankHub scraper', fetchedAt: new Date(loadCompetitorData().generated || Date.now()), cost: 0, cached: true },
    computed: 'For each competitor in this site\'s vertical: its top referring domains from the 10/02 competitor research (Semrush top 10 by authority; DataForSEO top 10 for realty) plus the live links the scraper verified for competitors you added. A domain listed for 2 or more competitors that is not among our live or imported linking domains is an opportunity. Spam-class domains are dropped; review-class domains stay, flagged.',
  };
}

// ---------- link repository views (2026-11-29): the accumulated own index, not a vendor's ----------
// Coverage is exactly the seeds we have scanned; the computed notes say so on the page.
const REPO_SOURCE = (lastScan) => ({ name: 'RankHub link repository (own crawler scans, accumulated; never wiped)', fetchedAt: lastScan || new Date(), cost: 0, cached: true });

async function repoHistoryView(ctx, domain) {
  const ws = ctx.workspace.id;
  const o = await repo.repoOverview(ws, domain);
  const series = await repo.repoHistory(ws, domain);
  const newTotal = series.reduce((n, r) => n + r.newLinks, 0);
  const lostTotal = series.reduce((n, r) => n + r.lostLinks, 0);
  return {
    state: series.length ? 'ok' : 'empty',
    message: series.length ? undefined : `No scans stored for ${domain} yet. Open Link Scraper and press Run; history starts accumulating from the first scan.`,
    kpis: [
      { label: 'Referring domains (repository)', value: o.referringDomains, sub: `${o.liveReferringDomains} with a live link now` },
      { label: 'New links found', value: newTotal, sub: 'by first-seen month, all scans' },
      { label: 'Links lost', value: lostTotal, sub: 'confirmed gone on a later crawl' },
      { label: 'Months tracked', value: series.length, sub: o.firstScan ? `since ${fmtDate(o.firstScan)}` : 'no scans yet' },
    ],
    tables: [{ title: `Repository history for ${domain}`, columns: [{ key: 'month', label: 'Month' }, { key: 'newLinks', label: 'New links', align: 'right', kind: 'int' }, { key: 'newRefdomains', label: 'New referring domains', align: 'right', kind: 'int' }, { key: 'lostLinks', label: 'Lost links', align: 'right', kind: 'int' }], rows: series }],
    source: REPO_SOURCE(o.lastScan),
    computed: 'Built only from RankHub\'s own scans of this domain: a link counts as new in the month our crawler first saw it live, and as lost in the month a later crawl confirmed it gone (the loss month is when we confirmed it, never backdated). Months before the first scan do not exist here — this history grows forward from the first Run, unlike a vendor index that reaches back years.',
  };
}

async function repoCategoriesView(ctx, domain) {
  const ws = ctx.workspace.id;
  const o = await repo.repoOverview(ws, domain);
  const prof = await categoriesProfile(ws, domain);
  return {
    state: prof.rows.length ? 'ok' : 'empty',
    message: prof.rows.length ? undefined : `No classified referring domains for ${domain} yet. Of ${prof.referringDomains} live referring domains, ${prof.uncached} have no saved lookup and ${prof.withoutMatch} returned no category.`,
    kpis: [
      { label: 'Live referring domains', value: prof.referringDomains, sub: 'in the repository for this target' },
      { label: 'Classified', value: prof.referringDomains - prof.unclassified, sub: 'with a cached category' },
      { label: 'Unclassified', value: prof.unclassified, sub: `${prof.uncached} without a lookup · ${prof.withoutMatch} without a category` },
    ],
    tables: [{ title: `Referring-domain categories for ${domain}`, columns: [{ key: 'path', label: 'Category (Google codes)' }, { key: 'domains', label: 'Referring domains', align: 'right', kind: 'int' }, { key: 'links', label: 'Live source pages', align: 'right', kind: 'int' }], rows: prof.rows, note: 'The first 100 Google category paths are shown. Each saved source URL with a live link counts once, even if the page links several times. Categories belong to the original source host before redirects.' }],
    source: REPO_SOURCE(o.lastScan),
    computed: 'Opening this report costs $0. Discovery runs can check uncached domains within their budget and lookup limit. A lookup can return no category. That answer is also saved, so another run may leave the domain unclassified.',
  };
}

async function engineTab(ctx, tab, baseTabs) {
  const domain = normHost(ctx.input.domain || ctx.project?.domain || '');
  if (!domain) return { state: 'empty', message: 'Enter a domain.', tabs: baseTabs };
  const base = { tabs: baseTabs, view: 'backlink-engine' };
  if (tab === 'intersect') return { ...base, ...(await intersectView(ctx, domain)) };
  if (tab === 'repo-history') return { ...base, ...(await repoHistoryView(ctx, domain)) };
  if (tab === 'repo-categories') return { ...base, ...(await repoCategoriesView(ctx, domain)) };
  const v = await listView(ctx, domain, { statuses: TAB_STATUS[tab], title: `${ENGINE_TABS.find((t) => t.key === tab).label}: ${domain}` });
  let rows = v.tables[0].rows;
  if (tab === 'scraped-mentions') rows = rows.filter((r) => r.status === 'mention-only' || r.status === 'live');
  v.tables[0].rows = rows;
  return { ...base, state: rows.length ? 'ok' : 'empty', message: rows.length ? undefined : `No ${tab === 'unlinked' ? 'unlinked mentions' : 'rows'} stored for ${domain} yet. Open Link Scraper and press Run.`, ...v, actions: [{ label: 'Open Link Scraper', href: `/seo/backlink-engine?domain=${encodeURIComponent(domain)}` }] };
}

// ---------- wrap seo/backlinks + seo/referring-domains ----------
function wrap(key, ownTabs) {
  const orig = getTool(key);
  if (!orig) return;
  registerTool(key, async (ctx) => {
    if (ENGINE_TABS.some((t) => t.key === ctx.input.tab)) return engineTab(ctx, ctx.input.tab, [...ownTabs, ...ENGINE_TABS]);
    const vm = await orig.handler(ctx);
    if (vm && Array.isArray(vm.tabs)) vm.tabs = [...vm.tabs, ...ENGINE_TABS];
    else if (vm) vm.tabs = [...ownTabs, ...ENGINE_TABS];
    return vm;
  }, orig.meta);
}
wrap('seo/backlinks', [{ key: 'overview', label: 'Overview' }, { key: 'backlinks', label: 'Backlinks' }, { key: 'anchors', label: 'Anchors' }, { key: 'pages', label: 'Indexed pages' }, { key: 'outbound', label: 'Outbound domains' }, { key: 'bulk', label: 'Bulk analysis' }]);
wrap('seo/referring-domains', [{ key: 'active', label: 'Active' }, { key: 'all', label: 'All (live + lost)' }, { key: 'new', label: 'New (30 days)' }, { key: 'lost', label: 'Lost' }, { key: 'ips', label: 'Referring IPs' }, { key: 'subnets', label: 'Subnets' }]);

// ---------- Link Scraper ----------
registerTool('seo/backlink-engine', async (ctx) => {
  const { req, input, workspace } = ctx;
  const domain = normHost(input.domain || ctx.project?.domain || '');
  if (!domain) return { state: 'empty', message: 'Enter one of our domains (or any domain) to scrape its backlinks.' };
  const target = await ensureTarget(ctx, domain);
  let flash = await handleImports(ctx, domain);
  // BUG-062: queuing work is a POST, never a GET side effect.
  if (String(req?.query?.verify) === '1' && req?.method !== 'GET') { const id = await queueVerify(workspace.id, domain); flash = `Verify crawl queued (job ${id}). It is free and runs in chunks; refresh to see results.`; }
  // Repository seed (PR #621 shipped seedRepository() with no caller; wired here 2026-11-30): registers
  // our domains + the tracked competitors and their referring-domain seeds from the local research
  // file. $0 by design — seed data is local, no paid call is possible on this path. Idempotent and
  // append-only, so re-pressing only reports what is new (normally 0). POST-only, like Verify.
  if (String(req?.query?.seed) === '1' && req?.method !== 'GET') {
    const r = await repo.seedRepository(workspace.id, { projectId: ctx.project?.id || 0 });
    const runId = await store.startRun(workspace.id, domain, 'seed');
    await store.finishRun(runId, { candidates: r.refdomainSeeds, cost: 0, summary: { own: r.own, competitors: r.competitors, refdomainSeeds: r.refdomainSeeds } });
    flash = `Seeded the link repository ($0 — the seed data is a local file, no paid calls): ${r.own} own domains, ${r.competitors} competitor targets, ${r.refdomainSeeds} new referring-domain seeds. Press Verify (free) or Run discovery to grow it.`;
  }
  let gateActions = null;
  if (input.run) {
    // The header form always sends run=1, so Run shows the price next to the stored rows; only Confirm spends.
    const g = await runGate(ctx, domain, target.kind);
    if (g.gate) { flash = `${g.message} ${priceText(req.auth, `(Typical: Google $0.002 and Bing $0.004 per query as measured; worst case $${PRICE.serpPage} per 10 results to depth ${DEPTH}.)`)}`; gateActions = g.actions; } else flash = g.flash;
  }
  const v = await listView(ctx, domain);
  const runs = await store.recentRuns(workspace.id, domain, 15);
  return {
    view: 'backlink-engine', state: 'ok', flash,
    kpis: v.kpis,
    actions: gateActions || [{ label: 'Run discovery (shows the price first)', href: `?${qs(req, { run: '1', domain })}`, method: 'post' }, { label: 'Verify now (free)', href: `?${qs(req, { verify: '1', domain })}`, method: 'post' }, { label: 'Seed the link repository (free)', href: `?${qs(req, { seed: '1', domain })}`, method: 'post' }],
    tables: [v.tables[0], { title: 'Run log', columns: [{ key: 'started_at', label: 'Started (UTC)', kind: 'datetime' }, { key: 'kind', label: 'Kind' }, { key: 'state', label: 'State' }, { key: 'queries', label: 'Calls', align: 'right' }, { key: 'candidates', label: 'New candidates', align: 'right' }, { key: 'verified', label: 'Verified', align: 'right' }, { key: 'cost_usd', label: 'Cost', align: 'right', kind: 'usd' }], rows: runs.map((r) => ({ ...r, cost_usd: Number(r.cost_usd) })) }],
    extra: { ...v.extra, imports: true, target: domain, kind: target.kind },
    source: { ...v.source, cost: runs.reduce((n, r) => n + Number(r.cost_usd || 0), 0) },
    computed: COMPUTED,
  };
});

// ---------- Competitor Backlinks ----------
function seedCompetitors(projectDomain) {
  const data = loadCompetitorData();
  const out = [];
  for (const v of verticalsFor(projectDomain, data)) for (const [d, info] of Object.entries(data.verticals[v].competitors || {})) out.push({ domain: d, label: info.name || null, vertical: v, refdomains: info.refdomains || [] });
  return out;
}

registerTool('seo/competitor-backlinks', async (ctx) => {
  const { req, workspace, project } = ctx;
  const ws = workspace.id;
  const projectId = project?.id || 0;
  const ours = normHost(project?.domain || '');
  let flash = null;
  const add = normHost(String(req?.query?.add || '').replace(/^https?:\/\//i, '').split('/')[0]);
  if (add) {
    try {
      const vert = ours ? verticalsFor(ours)[0] || null : null;
      await store.addTarget({ workspaceId: ws, projectId, domain: add, kind: 'competitor', label: req?.query?.label ? String(req.query.label).slice(0, 120) : null, vertical: vert, seededFrom: 'add' });
      flash = `Added ${add}. Press Run on it to discover its backlinks (price shown first).`;
    } catch (e) { flash = e.message; }
  }
  if (String(req?.query?.seed) === '1' && ours) {
    let n = 0;
    for (const c of seedCompetitors(ours)) {
      await store.addTarget({ workspaceId: ws, projectId, domain: c.domain, kind: 'competitor', label: c.label, vertical: c.vertical, seededFrom: 'competitor research 2026-10-02' });
      n += await store.addCandidates(ws, c.domain, c.refdomains.map((d) => ({ sourceUrl: store.domainSeedUrl(d), origin: 'semrush_top10' })));
    }
    flash = `Seeded the competitor list from the 10/02 research (${n} referring-domain seeds).`;
  }
  if (req?.query?.remove) { await store.removeTarget(ws, Number(req.query.remove)); flash = 'Removed.'; }

  const comps = await store.listTargets(ws, { projectId, kind: 'competitor' });
  const selected = normHost(String(req?.query?.c || ''));
  const compRows = [];
  for (const t of comps) {
    const c = await store.counts(ws, t.domain);
    compRows.push({ domain: t.domain, label: t.label, vertical: t.vertical, live: c.byStatus.live || 0, mentions: c.byStatus['mention-only'] || 0, seeds: c.byStatus.unverified || 0, total: c.total, href: `?${qs(req, { c: t.domain, view: null }, ['add', 'seed', 'remove'])}`, actions: [{ label: 'Open', href: `?${qs(req, { c: t.domain }, ['add', 'seed', 'remove'])}` }, { label: 'Run', href: `?${qs(req, { c: t.domain, run: '1' }, ['add', 'seed', 'remove'])}` }, { label: 'Remove', href: `?${qs(req, { remove: t.id }, ['add', 'seed', 'c'])}`, method: 'post' }] });
  }
  const listTable = { title: `Competitors (${comps.length})`, columns: [{ key: 'domain', label: 'Competitor', link: 'href' }, { key: 'label', label: 'Name' }, { key: 'vertical', label: 'Vertical' }, { key: 'live', label: 'Live links', align: 'right', kind: 'int' }, { key: 'mentions', label: 'Mentions', align: 'right', kind: 'int' }, { key: 'seeds', label: 'Unverified seeds', align: 'right', kind: 'int' }, { key: 'total', label: 'Rows', align: 'right', kind: 'int' }, { key: 'actions', label: '', kind: 'actions' }], rows: compRows };
  const base = { view: 'backlink-engine', extra: { addCompetitor: true, seedAvailable: !!(ours && verticalsFor(ours).length), ours } };

  if (!selected) {
    return { ...base, state: comps.length ? 'ok' : 'empty', flash, message: comps.length ? undefined : 'No competitors yet. Add one above, or seed the list from the 10/02 competitor research.', tables: [listTable], kpis: [{ label: 'Competitors', value: comps.length, sub: ours ? `project ${ours}` : 'no project' }], source: SOURCE([]), computed: COMPUTED };
  }
  const t = comps.find((x) => x.domain === selected) || await ensureTarget(ctx, selected);
  if (ctx.input.run) {
    const g = await runGate({ ...ctx, req: { ...req, query: { ...req.query, domain: selected } } }, selected, 'competitor');
    if (g.gate) return { ...base, state: 'empty', message: g.message, actions: [{ label: g.actions[0].label, href: `?${qs(req, { c: selected, run: '1', confirm: '1' })}`, method: 'post' }], kpis: showPrices(req.auth) ? [{ label: 'Estimated cost', value: `$${g.est.toFixed(3)}`, sub: `typical · never more than $${g.price.cap.toFixed(3)}` }] : [], source: { name: 'not fetched (confirm to run)', fetchedAt: null, cost: 0 } };
    flash = g.flash;
  }
  const view = String(req?.query?.view || 'all');
  const tabs = [{ key: 'all', label: 'All links' }, { key: 'live', label: 'Live' }, { key: 'lost', label: 'Lost' }, { key: 'mentions', label: 'Unlinked mentions' }, { key: 'notus', label: 'Links to them, not us' }].map((x) => ({ ...x, active: x.key === view, href: `?${qs(req, { view: x.key })}` }));
  if (view === 'notus') {
    const theirs = await store.listBacklinks(ws, selected, { status: ['live', 'unverified'], ...filtersFrom(req), limit: 3000 });
    const usSet = ours ? new Set([...(await store.linkingDomains(ws, ours))].map((d) => rootDomain(d))) : new Set();
    const rows = theirs.filter((r) => r.class !== 'spam' && !usSet.has(rootDomain(r.source_domain))).map(linkRow);
    return { ...base, flash, state: rows.length ? 'ok' : 'empty', message: rows.length ? undefined : `Nothing links to ${selected} that does not also link to ${ours || 'us'}.`, extra: { ...base.extra, views: tabs, selected, filters: await filterBar(req, ws, selected) }, kpis: [{ label: 'Links to them, not us', value: rows.length, sub: `${new Set(rows.map((r) => rootDomain(r.source_domain))).size} domains, spam excluded` }], tables: [{ title: `Links to ${selected} but not to ${ours || 'us'}`, columns: LINK_COLUMNS, rows }, listTable], source: SOURCE(theirs), computed: `${COMPUTED} "Links to them, not us" = live or seeded rows for the competitor (spam excluded) whose root domain is not among our live or seeded linking domains for ${ours || 'the project'}.` };
  }
  const statuses = { live: ['live'], lost: ['lost'], mentions: ['mention-only'] }[view] || null;
  const v = await listView(ctx, selected, { statuses, title: `${t.label || selected}: ${tabs.find((x) => x.active)?.label || 'All links'}` });
  return { ...base, flash, state: v.tables[0].rows.length ? 'ok' : 'empty', message: v.tables[0].rows.length ? undefined : `No rows for ${selected} yet. Press Run to discover (price shown first).`, actions: [{ label: `Run discovery for ${selected}`, href: `?${qs(req, { c: selected, run: '1' })}` }, { label: 'Verify now (free)', href: `/seo/backlink-engine?verify=1&domain=${encodeURIComponent(selected)}` }], extra: { ...base.extra, ...v.extra, views: tabs, selected }, kpis: v.kpis, tables: [v.tables[0], listTable], source: v.source, computed: COMPUTED };
});

// ---- r12-seo ----
// BQ-11: link-building outreach pipeline on Competitor Backlinks (view=outreach). Prospects come from "Links to them,
// not us" (Add to outreach) or by hand; stages new -> contacted -> replied -> won | lost; email DRAFTS only (stored for a
// person to copy, never sent: sending stays off). Every change is a POST (CSRF via the form layer, write permission via
// the route guard); a GET only reads. Nothing here calls DataForSEO.
import * as outreach from '../backlinks/outreach.js';

const OUTREACH_PATH = (pid, extra = {}) => `/seo/competitor-backlinks?${new URLSearchParams({ view: 'outreach', ...(pid ? { project: String(pid) } : {}), ...extra })}`;

async function outreachAction(ctx) {
  const { req, workspace, project, user } = ctx;
  if (req?.method !== 'POST' || !project) return null;
  const qy = req.query || {};
  const act = String(qy.o_action || '');
  if (!act) return null;
  const ws = workspace.id;
  if (act === 'add') {
    const r = await outreach.addProspect(ws, project.id, { domain: qy.o_domain, note: qy.o_note, source: qy.o_source || 'by hand', userId: user?.id || null });
    return r.ok ? (r.existed ? `${r.domain} is already in the pipeline.` : `Added ${r.domain} to outreach (stage New).`) : r.error;
  }
  if (act === 'stage') {
    const r = await outreach.setStage(ws, project.id, qy.o_id, String(qy.o_stage || ''), { note: qy.o_note || null, userId: user?.id || null });
    return r.ok ? `Moved to ${outreach.STAGE_LABEL[qy.o_stage]}.` : r.error;
  }
  if (act === 'draft') {
    const r = await outreach.addDraft(ws, project, qy.o_id, { subject: qy.o_subject || null, body: qy.o_body || null, userId: user?.id || null });
    return r.ok ? `Draft #${r.id} saved. Copy it into your own email; RankHub does not send outreach.` : r.error;
  }
  if (act === 'remove') {
    const r = await outreach.removeProspect(ws, project.id, qy.o_id);
    return r.ok ? 'Removed from outreach.' : r.error;
  }
  return 'Unknown outreach action.';
}

async function outreachView(ctx, flash) {
  const { req, workspace, project } = ctx;
  if (!project) return { view: 'backlink-engine', state: 'empty', message: 'Pick a project: the outreach pipeline is kept per project.' };
  const want = String(req?.query?.stage || '');
  const stage = outreach.STAGES.includes(want) ? want : null;
  const counts = await outreach.stageCounts(workspace.id, project.id);
  const rows = await outreach.listProspects(workspace.id, project.id, { stage });
  const drafts = await outreach.listDrafts(workspace.id, project.id, { limit: 20 });
  const here = OUTREACH_PATH(project.id, stage ? { stage } : {});
  const views = [{ key: '', label: `All (${Object.values(counts).reduce((a, b) => a + b, 0)})` }, ...outreach.STAGES.map((s) => ({ key: s, label: `${outreach.STAGE_LABEL[s]} (${counts[s]})` }))]
    .map((v) => ({ ...v, active: (stage || '') === v.key, href: `?${new URLSearchParams({ view: 'outreach', project: String(project.id), ...(v.key ? { stage: v.key } : {}) })}` }));
  const next = { new: ['contacted', 'lost'], contacted: ['replied', 'lost'], replied: ['won', 'lost'], won: [], lost: ['new'] };
  const tableRows = rows.map((p) => ({
    domain: p.domain, stage: outreach.STAGE_LABEL[p.stage] || p.stage, since: p.stage_at, note: p.note || '', drafts: Number(p.drafts) || 0, source: p.source || '',
    actions: [
      ...(next[p.stage] || []).map((s) => ({ label: `mark ${outreach.STAGE_LABEL[s].toLowerCase()}`, href: here, method: 'post', body: { o_action: 'stage', o_id: p.id, o_stage: s } })),
      { label: 'draft email', href: here, method: 'post', body: { o_action: 'draft', o_id: p.id } },
      { label: 'remove', href: here, method: 'post', body: { o_action: 'remove', o_id: p.id } },
    ],
  }));
  return {
    view: 'backlink-engine', state: 'ok', flash,
    message: undefined,
    extra: { views },
    kpis: outreach.STAGES.map((s) => ({ label: outreach.STAGE_LABEL[s], value: counts[s] })),
    tables: [
      { title: `Outreach pipeline${stage ? `: ${outreach.STAGE_LABEL[stage]}` : ''} (${tableRows.length})`, columns: [{ key: 'domain', label: 'Prospect' }, { key: 'stage', label: 'Stage', kind: 'chip' }, { key: 'since', label: 'Since', kind: 'datetime' }, { key: 'drafts', label: 'Drafts', align: 'right', kind: 'int' }, { key: 'note', label: 'Note' }, { key: 'source', label: 'From' }, { key: 'actions', label: '', kind: 'actions' }], rows: tableRows, note: tableRows.length ? undefined : 'No prospects yet. Open a competitor, pick "Links to them, not us" and press "add to outreach" on a row (API: POST o_action=add&o_domain=<domain> to this page).' },
      { title: `Email drafts (${drafts.length})`, columns: [{ key: 'domain', label: 'Prospect' }, { key: 'subject', label: 'Subject' }, { key: 'body', label: 'Body (copy it)' }, { key: 'created_at', label: 'Saved', kind: 'datetime' }], rows: drafts, note: 'Drafts only. RankHub never sends outreach email; copy the text into your own mail client.' },
    ],
    actions: [{ label: 'Back to competitors', href: `/seo/competitor-backlinks?project=${project.id}` }],
    source: { name: 'RankHub database: outreach_prospects, outreach_drafts', fetchedAt: rows[0]?.stage_at || new Date(), cost: 0, cached: true },
    computed: 'Stages move by POST only: new -> contacted or lost; contacted -> replied or lost; replied -> won or lost; lost -> new (retry). A draft is a plain template from the project name and domain (no AI call) saved for copying. Nothing is sent and nothing is fetched on this view.',
  };
}

{
  const orig = getTool('seo/competitor-backlinks');
  registerTool('seo/competitor-backlinks', async (ctx) => {
    const flash = await outreachAction(ctx);
    if (String(ctx.req?.query?.view || '') === 'outreach') {
      return outreachView(ctx, flash);
    }
    const vm = await orig.handler(ctx);
    if (!vm || !ctx.project) return vm;
    if (flash) vm.flash = flash;
    vm.actions = [...(vm.actions || []), { label: 'Outreach pipeline', href: OUTREACH_PATH(ctx.project.id) }];
    const first = vm.tables?.[0];
    if (String(ctx.req?.query?.view || '') === 'notus' && first && Array.isArray(first.rows)) {
      const inPipe = new Set((await outreach.listProspects(ctx.workspace.id, ctx.project.id)).map((p) => p.domain));
      const sel = String(ctx.req?.query?.c || '');
      const here = `/seo/competitor-backlinks?${new URLSearchParams({ project: String(ctx.project.id), c: sel, view: 'notus' })}`;
      first.columns = [...first.columns, { key: 'outreach', label: 'Outreach', kind: 'actions' }];
      first.rows = first.rows.map((r) => {
        const d = normHost(r.source_domain || '');
        return { ...r, actions: inPipe.has(d) ? [{ label: 'in pipeline', href: OUTREACH_PATH(ctx.project.id) }] : [{ label: 'add to outreach', href: here, method: 'post', body: { o_action: 'add', o_domain: d, o_source: `not-us: ${sel}`.slice(0, 40) } }] };
      });
    }
    return vm;
  }, orig.meta);
}
