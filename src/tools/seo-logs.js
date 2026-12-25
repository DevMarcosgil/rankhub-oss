// SEO > Site performance > Log File Analysis (lane S5). Reads only what the user uploaded: access logs (plain or .gz)
// streamed by src/routes/seo-logs.js, counted per day / bot / path / status (src/engines/log-analysis.js) and stored
// per project (src/engines/log-store.js). Free: no outside request and no paid call, on GET or POST.
//   tab overview  crawler hits over time (Googlebot, Bingbot, AI crawlers), hits per bot
//   tab budget    status codes, most-crawled URLs, crawl budget spent on errors and redirects, and the Site Audit pages
//                 no search crawler requested in the window
//   tab imports   every uploaded file, with a remove button; the upload form is at the top of every tab
import { registerTool } from './registry.js';
import { can } from '../security.js';
import { one } from '../db.js';
import { Readable } from 'node:stream';
import { BOT_KIND, BOT_OWNER, LIMITS, analyzeStream, budgetSummary, crawlCoverage } from '../engines/log-analysis.js';
import { hitRows, listImports, deleteImport, latestCrawlPages, saveImport } from '../engines/log-store.js';
import { buildCrawlFunnel, CRAWL_FUNNEL_ENGINES, CRAWL_FUNNEL_LIMIT } from '../seo/aiseo-crawl-funnel.js';

const DAYS = { '7d': 7, '30d': 30, '90d': 90, '12m': 365 };
const SEARCH_LINES = ['Googlebot', 'Bingbot'];
const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : 0);
const d10 = (v) => (v ? new Date(v).toISOString().slice(0, 10) : null);

export const COMPUTED = `A line counts when it parses as a combined or nginx access-log line and its user agent contains a documented crawler token: Googlebot (and Google's Image, Video, News, InspectionTool, Other, Ads and Store crawlers), Bingbot, DuckDuckBot, YandexBot, Baiduspider, Applebot, Yahoo Slurp, and the AI crawlers GPTBot, OAI-SearchBot, ChatGPT-User, ClaudeBot, Claude-User, Claude-SearchBot, PerplexityBot and others. Crawlers are identified by user agent only: anyone can send a Googlebot user agent, and verifying a hit by reverse DNS needs the visitor's IP address, which this tool does not keep. Treat the counts as "claimed to be", not "proven to be". The day is the log timestamp as written (server-local date); paths drop the query string. Stored: counts per day, bot, path and status, and per file its name, size and line counts. Not stored: IP addresses, user agent strings, referrers, query strings or raw lines. Limits per file: ${Math.round(LIMITS.upload / 1048576)} MB uploaded, ${Math.round(LIMITS.raw / 1048576)} MB unpacked, ${LIMITS.lines.toLocaleString('en-US')} lines; a log is read as a stream and never held in memory or written to disk. "Not requested" compares the latest finished Site Audit crawl with the paths search crawlers asked for in the window; a page missing from the logs may simply fall outside the log's dates.`;

const source = (fetchedAt) => ({ name: 'Access logs you uploaded (log_imports, log_hits)', fetchedAt: fetchedAt || new Date(), cost: 0, cached: true });

registerTool('seo/log-file-analysis', async ({ req, workspace, project, input, user }) => {
  if (!project) return { state: 'empty', message: 'Pick a project: crawler hits are stored per project.' };
  const scope = { workspaceId: workspace.id, projectId: project.id };
  const base = `/seo/log-file-analysis?project=${project.id}`;
  let flash;
  if (req?.method === 'POST' && String(req.query?.log_action || '') === 'delete') {
    if (!can(req.auth, 'run')) flash = 'Your role cannot remove log imports (run).';
    else flash = (await deleteImport(scope, req.query.import_id)) ? `Import #${Number(req.query.import_id)} removed.` : 'Import not found.';
  } else if (req?.method === 'POST' && String(req.query?.log_action || '') === 'paste') {
    // A few pasted lines go through the same analysis as an upload (the paste box is capped by the 2 MB body limit).
    if (!can(req.auth, 'run')) flash = 'Your role cannot import logs (run).';
    else {
      const text = String(req.query.log || '');
      delete req.query.log; // never echo the log text back into links on the page
      const a = text.trim() ? await analyzeStream(Readable.from([Buffer.from(text)])) : null;
      if (!a) flash = 'Paste at least one log line.';
      else if (!a.parsed) flash = 'No line looked like a combined or nginx access-log line.';
      else { const id = await saveImport(scope, { filename: null, userId: user?.id ?? null, analysis: a, note: 'pasted' }); flash = `Imported ${a.lines} pasted lines as #${id}: ${a.bot} from crawlers. No IP address or user agent was stored.`; }
    }
  } else if (req?.query?.done) {
    const imp = await one('SELECT id, filename, lines_total, lines_parsed, lines_bot, lines_unparsed, first_day, last_day, gzip FROM log_imports WHERE id = ? AND workspace_id = ? AND project_id = ?', [Number(req.query.done) || 0, workspace.id, project.id]);
    if (imp) flash = `Imported ${imp.filename || `import #${imp.id}`}${imp.gzip ? ' (gzip)' : ''}: ${Number(imp.lines_total).toLocaleString('en-US')} lines, ${Number(imp.lines_bot).toLocaleString('en-US')} from crawlers${imp.first_day ? `, ${d10(imp.first_day)} to ${d10(imp.last_day)}` : ''}${Number(imp.lines_unparsed) ? `, ${Number(imp.lines_unparsed)} lines not in access-log format` : ''}. No IP address or user agent was stored.`;
  }
  const days = DAYS[input?.date] || 30;
  const tab = ['overview', 'budget', 'funnel', 'imports'].includes(input?.tab) ? input.tab : 'overview';
  const tabs = [{ key: 'overview', label: 'Crawler trends' }, { key: 'budget', label: 'Crawl budget' }, { key: 'funnel', label: 'Crawl to citation' }, { key: 'imports', label: 'Files' }];

  const imports = await listImports(scope, 50);
  const { rows, from, to } = await hitRows(scope, { days });
  const common = {
    flash, tabs, view: 'seo-log-analysis',
    extra: { self: base, uploadUrl: `/x/seo/log-upload?project=${project.id}`, name: project.name, maxMb: Math.round(LIMITS.upload / 1048576), canRun: can(req?.auth, 'run'), tab },
    source: source(imports[0]?.created_at), computed: COMPUTED,
  };
  if (tab === 'funnel') return crawlFunnelView(common, { req, project, rows, from, to, date: input?.date });

  if (!imports.length) {
    return { ...common, state: 'empty', message: 'No access log uploaded yet. Upload one below (plain text or .gz, combined or nginx format). Ask your host for the raw access log; most control panels offer a download.' };
  }
  if (!rows.length) {
    return { ...common, state: 'empty', message: `${imports.length} file(s) uploaded but none of their lines came from a known crawler, so there is nothing to chart. Check that the file is the raw access log and that it includes the user agent column.`, tables: [importsTable(imports, base, common.extra.canRun)] };
  }
  const sum = budgetSummary(rows);
  const bots = sum.bots;
  const hitsOf = (name) => bots.find((b) => b.bot === name)?.hits || 0;
  const ai = bots.filter((b) => b.kind === 'ai').reduce((n, b) => n + b.hits, 0);
  const search = bots.filter((b) => b.kind === 'search').reduce((n, b) => n + b.hits, 0);
  const err = sum.byClass.filter((c) => c.class === '4xx' || c.class === '5xx').reduce((n, c) => n + c.hits, 0);
  const redir = sum.byClass.find((c) => c.class === '3xx')?.hits || 0;
  const kpis = [
    { label: 'Googlebot hits', value: hitsOf('Googlebot'), sub: `${from} to ${to}` },
    { label: 'Bingbot hits', value: hitsOf('Bingbot') },
    { label: 'AI crawler hits', value: ai, sub: `${bots.filter((b) => b.kind === 'ai').length} crawlers seen` },
    { label: 'Hits on errors', value: `${pct(err, sum.total)}%`, sub: `${err.toLocaleString('en-US')} of ${sum.total.toLocaleString('en-US')} (4xx and 5xx)` },
    { label: 'Hits on redirects', value: `${pct(redir, sum.total)}%`, sub: '3xx' },
  ];
  const head = { ...common, state: 'ok', kpis, tabs };

  if (tab === 'imports') {
    return { ...head, tables: [importsTable(imports, base, common.extra.canRun)] };
  }

  if (tab === 'budget') {
    const crawl = await latestCrawlPages(scope);
    const cov = crawl ? crawlCoverage(crawl.pages, sum.paths) : null;
    const tables = [
      { title: 'Hits by status code class', columns: [{ key: 'class', label: 'Status' }, { key: 'hits', label: 'Hits', align: 'right', kind: 'int' }, { key: 'pct', label: 'Share %', align: 'right' }], rows: sum.byClass.filter((c) => c.hits), rowActions: false, note: '2xx is a page served; 3xx a redirect the crawler had to follow; 4xx and 5xx are requests that ended in an error. Every error or redirect is crawl budget that did not reach a page.' },
      { title: 'Hits by exact status', columns: [{ key: 'status', label: 'Status' }, { key: 'hits', label: 'Hits', align: 'right', kind: 'int' }, { key: 'pct', label: 'Share %', align: 'right' }], rows: sum.byStatus.slice(0, 20), rowActions: false },
      { title: 'Most-crawled URLs', columns: [{ key: 'path', label: 'Path' }, { key: 'hits', label: 'Hits', align: 'right', kind: 'int' }, { key: 'search', label: 'Search crawlers', align: 'right', kind: 'int' }, { key: 'ai', label: 'AI crawlers', align: 'right', kind: 'int' }, { key: 'errors', label: 'On errors', align: 'right', kind: 'int' }, { key: 'status', label: 'Statuses' }], rows: sum.paths.slice(0, 100).map((p) => ({ ...p, status: Object.entries(p.statuses).map(([s, n]) => `${s} x${n}`).join(', ') })), rowActions: false },
    ];
    let note;
    if (!crawl) note = 'Run a Site Audit crawl to compare these logs with the pages of the site.';
    else if (cov) {
      kpis.push({ label: 'Audit pages requested', value: cov.coveragePct == null ? '-' : `${cov.coveragePct}%`, sub: `${cov.visited} of ${cov.indexable} indexable pages (crawl #${crawl.crawlId})` });
      tables.push({ title: `Pages in the Site Audit crawl that no search crawler requested (${cov.unvisited.length})`, columns: [{ key: 'url', label: 'Page' }], rows: cov.unvisited.slice(0, 200), rowActions: false, total: cov.unvisited.length, note: `Compared with Site Audit crawl #${crawl.crawlId}; only indexable pages (2xx, not noindex). AI-only visits do not count as requested here.` });
      tables.push({ title: `Paths search crawlers requested that the Site Audit crawl did not find (${cov.wasted.length})`, columns: [{ key: 'path', label: 'Path' }, { key: 'hits', label: 'Hits', align: 'right', kind: 'int' }, { key: 'why', label: 'Why it matters' }, { key: 'bots', label: 'Crawlers' }], rows: cov.wasted.slice(0, 200), rowActions: false, total: cov.wasted.length, note: `${cov.wastedHits.toLocaleString('en-US')} search-crawler hits went to paths the audit did not reach. Old URLs that now redirect or fail are the usual cause.` });
    }
    return { ...head, kpis, charts: [{ id: 'log-status', type: 'bar', title: 'Crawler hits by status class', labels: sum.byClass.map((c) => c.class), datasets: [{ label: 'Hits', data: sum.byClass.map((c) => c.hits) }] }], tables, note, computed: COMPUTED };
  }

  // overview
  const labels = sum.days.map((d) => d.day);
  const lineFor = (name) => ({ label: name, data: sum.days.map((d) => d.bots[name] || 0) });
  const datasets = [...SEARCH_LINES.map(lineFor), { label: 'AI crawlers (all)', data: sum.days.map((d) => d.ai) }, { label: 'Other search crawlers', data: sum.days.map((d) => d.search - SEARCH_LINES.reduce((n, b) => n + (d.bots[b] || 0), 0)) }].filter((s) => s.data.some((v) => v));
  const aiNames = bots.filter((b) => b.kind === 'ai').slice(0, 4).map((b) => b.bot);
  return {
    ...head,
    charts: [
      { id: 'log-trend', type: 'line', title: `Crawler hits per day, ${from} to ${to}`, labels, datasets },
      ...(aiNames.length ? [{ id: 'log-ai', type: 'line', title: 'AI crawler hits per day', labels, datasets: aiNames.map(lineFor) }] : []),
    ],
    tables: [
      { title: `Hits per crawler (${bots.length})`, columns: [{ key: 'bot', label: 'Crawler' }, { key: 'kind', label: 'Type' }, { key: 'owner', label: 'Owner' }, { key: 'hits', label: 'Hits', align: 'right', kind: 'int' }, { key: 'paths', label: 'Paths', align: 'right', kind: 'int' }, { key: 'days', label: 'Days', align: 'right', kind: 'int' }, { key: 'errorPct', label: 'On errors %', align: 'right' }], rows: bots.map((b) => ({ ...b, kind: BOT_KIND[b.bot] === 'ai' ? 'AI' : 'Search', owner: BOT_OWNER[b.bot] || '' })), rowActions: false, note: 'User agent only: a hit is counted when the log line names the crawler, and is not verified by reverse DNS.' },
      { title: 'Hits per day', columns: [{ key: 'day', label: 'Day' }, { key: 'hits', label: 'All crawlers', align: 'right', kind: 'int' }, { key: 'search', label: 'Search', align: 'right', kind: 'int' }, { key: 'ai', label: 'AI', align: 'right', kind: 'int' }], rows: [...sum.days].reverse().slice(0, 120), rowActions: false },
    ],
  };
}, { cost: 'local' });

function crawlFunnelView(common, { req, project, rows, from, to, date }) {
  const vm = { ...common, state: 'ok' };
  const form = { from, to, date: Object.hasOwn(DAYS, date) ? date : '30d', engines: Object.entries(CRAWL_FUNNEL_ENGINES), limit: CRAWL_FUNNEL_LIMIT };
  vm.extra.funnel = form;
  // The generic tool router merges form fields into query. Keep the evidence out of page links and exports.
  const fields = req?.method === 'POST' && req.body?.funnel_action === 'compare' ? req.body : null;
  for (const key of Object.keys(req?.query || {})) if (key.startsWith('funnel_')) delete req.query[key];
  if (!fields) return vm;
  let report;
  try { report = buildCrawlFunnel({ domain: project.domain, hits: rows, window: { from, to }, fields }); }
  catch (error) { form.error = error.message; return vm; }
  form.report = report;
  form.selected = fields.funnel_engine;
  const shown = (value) => value ?? 'Unknown';
  vm.kpis = [
    { label: 'Pages reviewed', value: report.counts.cohort, sub: report.engine.label },
    { label: 'Fetched successfully', value: shown(report.counts.crawled), sub: `${report.engine.bot} in uploaded logs` },
    { label: 'Observed indexed', value: shown(report.counts.indexed), sub: report.index.source || 'Index evidence absent' },
    { label: 'Observed cited', value: shown(report.counts.cited), sub: report.citation.source || 'Citation evidence absent' },
  ];
  vm.tables = [{ title: 'Evidence by page', rowActions: false, columns: [
    { key: 'path', label: 'Page' }, { key: 'crawl', label: 'Fetched (2xx)' }, { key: 'index', label: 'Indexed' }, { key: 'citation', label: 'Cited' },
  ], rows: report.rows, note: 'Crawl status uses only the selected crawler token in the imported logs. The three observations are independent.' }];
  return vm;
}

function importsTable(imports, base, canRun) {
  return {
    title: `Uploaded files (${imports.length})`,
    columns: [{ key: 'id', label: '#', align: 'right' }, { key: 'filename', label: 'File' }, { key: 'size', label: 'Size' }, { key: 'lines_total', label: 'Lines', align: 'right', kind: 'int' }, { key: 'lines_bot', label: 'Crawler lines', align: 'right', kind: 'int' }, { key: 'lines_unparsed', label: 'Not parsed', align: 'right', kind: 'int' }, { key: 'range', label: 'Days' }, { key: 'created_at', label: 'Uploaded', kind: 'datetime' }, ...(canRun ? [{ key: 'actions', label: '', kind: 'actions' }] : [])],
    rows: imports.map((r) => ({ ...r, filename: r.filename || '(pasted)', size: `${r.gzip ? 'gzip ' : ''}${(Number(r.bytes_in) / 1048576).toFixed(1)} MB${r.gzip ? `, ${(Number(r.bytes_raw) / 1048576).toFixed(1)} MB unpacked` : ''}`, range: r.first_day ? `${d10(r.first_day)} to ${d10(r.last_day)}` : '-', actions: [{ label: 'remove', href: base, method: 'post', body: { log_action: 'delete', import_id: r.id } }] })),
    rowActions: false,
  };
}
