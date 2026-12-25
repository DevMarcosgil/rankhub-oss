// Round 13 track 2, items 3/4/5/7: the Ahrefs-style explorers on Site Audit, over the latest stored crawl ($0, nothing
// fetched). Wired into seo-audit.js buildDeepTab.
//   explorer   Page explorer: every crawled URL, filter builder (field / operator / value, AND), saved filters, CSV
//   linkx      Link explorer: every stored link, same builder
//   structure  Folder tree with pages, 2xx pages, issues and internal links in per folder
//   crawllog   Per-URL crawl log (fetch time, status, bytes, redirect chain, robots decision) + URLs robots.txt blocked
//   external   External pages the crawl saw (who links out to what)
//   css        Stylesheets each page loads
//   patches    Draft 301s (nginx + WordPress Redirection CSV) and title/meta fixes CSV; nothing is applied to a site
// Saved filters are per workspace + project; save and delete are POST actions (a GET never writes).
import { q, one } from '../db.js';
import * as il from '../engines/internal-links.js';
import { importedRows } from './gsc-import.js';
import { cachedBacklinkItems, patchRedirectRows } from './reclaim.js';

export const R13_AUDIT_TABS = [
  { key: 'explorer', label: 'Page explorer' },
  { key: 'linkx', label: 'Link explorer' },
  { key: 'structure', label: 'Structure' },
  { key: 'crawllog', label: 'Crawl log' },
  { key: 'external', label: 'External pages' },
  { key: 'css', label: 'CSS' },
  { key: 'patches', label: 'Patches' },
];

const kindOf = (key) => (key === 'linkx' ? 'links' : 'pages');
const parseJson = (v, d) => { if (v == null) return d; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return d; } };

export async function savedFilters(workspaceId, projectId, kind) {
  const rows = await q('SELECT id, name, filters, created_at FROM crawl_saved_filters WHERE workspace_id = ? AND project_id = ? AND kind = ? ORDER BY name', [workspaceId, projectId, kind]).catch(() => []);
  return rows.map((r) => ({ id: r.id, name: r.name, filters: parseJson(r.filters, []) }));
}

// POST save_filter / delete_filter. Returns { message, error } or null.
async function filterAction({ req, workspace, project, user }, kind, current) {
  const action = String(req?.query?.action || '');
  if (req?.method !== 'POST' || !['save_filter', 'delete_filter'].includes(action)) return null;
  if (action === 'delete_filter') {
    const id = Number(req.query.sf_id || 0);
    const r = await q('DELETE FROM crawl_saved_filters WHERE id = ? AND workspace_id = ? AND project_id = ? AND kind = ?', [id, workspace.id, project.id, kind]);
    return { message: r.affectedRows ? 'Saved filter deleted.' : 'That saved filter was not found.' };
  }
  const name = String(req.query.filter_name || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!name) return { error: true, message: 'Give the filter a name to save it.' };
  if (current.errors.length) return { error: true, message: `Not saved: ${current.errors.join(' ')}` };
  if (!current.filters.length) return { error: true, message: 'Add at least one condition before saving.' };
  await q('INSERT INTO crawl_saved_filters (workspace_id, project_id, kind, name, filters, created_by) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE filters = VALUES(filters)', [workspace.id, project.id, kind, name, JSON.stringify(current.filters), user?.id || null]);
  return { message: `Filter "${name}" saved.` };
}

function builderModel(kind, filters, saved, activeId) {
  const fields = il.fieldsFor(kind);
  return {
    kind,
    max: il.MAX_FILTERS,
    fields: Object.entries(fields).map(([key, f]) => ({ key, label: f.label, type: f.type })),
    ops: il.OPS_BY_TYPE,
    opLabels: il.OP_LABEL,
    current: filters.map((f) => ({ field: f.field, op: f.op, value: typeof f.value === 'boolean' ? (f.value ? 'yes' : 'no') : String(f.value) })),
    saved: saved.map((s) => ({ id: s.id, name: s.name, summary: il.describeFilters(il.validFilterList(s.filters, kind).filters, kind), active: s.id === activeId })),
  };
}

async function explorerTab({ key, crawl, pages, links, ctx, src }) {
  const kind = kindOf(key);
  const { req, workspace, project } = ctx;
  const query = req?.query || {};
  let current = il.parseFilters(query, kind);
  let activeId = null;
  const act = await filterAction(ctx, kind, current);
  let saved = await savedFilters(workspace.id, project.id, kind);
  if (!act && !current.filters.length && !current.errors.length && query.sf) {
    const sf = saved.find((x) => x.id === Number(query.sf));
    if (sf) { current = il.validFilterList(sf.filters, kind); activeId = sf.id; }
  }
  const all = kind === 'pages' ? il.explorerPages(pages, links) : il.explorerLinks(pages, links);
  const refused = current.errors.length > 0;
  const rows = refused ? [] : il.applyFilters(all, current.filters, kind);
  const cols = kind === 'pages'
    ? [{ key: 'url', label: 'URL' }, { key: 'title', label: 'Title' }, { key: 'status', label: 'Status', align: 'right' }, { key: 'depth', label: 'Depth', align: 'right' }, { key: 'indexableText', label: 'Indexable' }, { key: 'words', label: 'Words', align: 'right', kind: 'int' }, { key: 'inlinks', label: 'Links in', align: 'right', kind: 'int' }, { key: 'outlinks', label: 'Links out', align: 'right', kind: 'int' }, { key: 'external', label: 'External out', align: 'right', kind: 'int' }, { key: 'bytes', label: 'Bytes', align: 'right', kind: 'int' }, { key: 'ttfb', label: 'TTFB ms', align: 'right', kind: 'int' }]
    : [{ key: 'from', label: 'From page' }, { key: 'to', label: 'To URL' }, { key: 'anchor', label: 'Anchor' }, { key: 'internalText', label: 'Type' }, { key: 'nofollowText', label: 'Follow' }, { key: 'targetStatus', label: 'Target status', align: 'right' }];
  const view = rows.map((r) => (kind === 'pages' ? { ...r, indexableText: r.indexable ? 'yes' : 'no' } : { ...r, internalText: r.internal ? 'internal' : 'external', nofollowText: r.nofollow ? 'nofollow' : 'follow' }));
  const desc = il.describeFilters(current.filters, kind);
  return {
    flash: act?.message || (refused ? `Filter refused: ${current.errors.join(' ')}` : undefined),
    kpis: [
      { label: kind === 'pages' ? 'Pages matching' : 'Links matching', value: rows.length, sub: `of ${all.length} in crawl #${crawl.id}` },
      { label: 'Conditions', value: current.filters.length, sub: desc || 'no filter (everything)' },
      { label: 'Saved filters', value: saved.length, sub: 'for this project' },
    ],
    tables: [{ title: `${kind === 'pages' ? 'Pages' : 'Links'}${desc ? `: ${desc}` : ''} (${rows.length})`, columns: cols, rows: view, note: refused ? 'Nothing is listed until every condition uses a known field and operator.' : 'CSV exports exactly these rows (formula-safe). Every condition must hold (AND).' }],
    extra: { filterBuilder: builderModel(kind, current.filters, saved, activeId) },
    source: src,
    computed: kind === 'pages'
      ? `Crawl #${crawl.id}, every fetched URL. Indexable = HTTP 2xx, no noindex, and no canonical or a canonical to itself. Links in / out = distinct internal pages (self-links ignored, www and http/https as one). Filters run in memory over these rows against a fixed list of fields and operators; nothing typed is used as a query.`
      : `Crawl #${crawl.id}, every stored link (one row per page and target). Nofollow is recorded from the round 13 crawler on; older crawls show "follow". Target status = the crawled status of an internal target (empty when it was not crawled or the link is external).`,
  };
}

export async function r13AuditTab({ key, crawl, summary, pages, links, issues, ctx, src }) {
  if (key === 'explorer' || key === 'linkx') return explorerTab({ key, crawl, pages, links, ctx, src });

  if (key === 'structure') {
    const tree = il.folderTree(pages, links, issues);
    return {
      kpis: [
        { label: 'Folders', value: tree.length, sub: 'up to 3 levels deep' },
        { label: 'Largest folder', value: tree.filter((r) => r.level > 0).sort((a, b) => b.pages - a.pages)[0]?.folder || '—', sub: 'by pages' },
        { label: 'Most issues', value: tree.filter((r) => r.level > 0).sort((a, b) => b.issues - a.issues)[0]?.folder || '—', sub: 'by issue count' },
      ],
      tables: [{ title: `Folders (${tree.length})`, columns: [{ key: 'tree', label: 'Folder' }, { key: 'pages', label: 'Pages', align: 'right', kind: 'int' }, { key: 'ok', label: '2xx pages', align: 'right', kind: 'int' }, { key: 'issues', label: 'Issues', align: 'right', kind: 'int' }, { key: 'linksIn', label: 'Internal links in', align: 'right', kind: 'int' }], rows: tree, note: 'Each folder counts every crawled URL under it, so "/" totals the whole crawl. Dots show depth.' }],
      source: src,
      computed: `Crawl #${crawl.id}. A page belongs to the folder of its URL path (the last segment is the page unless the URL ends in "/"), and to every parent folder. Issues = crawl_issues rows for those URLs. Internal links in = the sum, over the folder's pages, of distinct internal pages linking to each. $0.`,
    };
  }

  if (key === 'crawllog') {
    const blocked = await q('SELECT url, rule, found_on, via, noted_at FROM crawl_blocked WHERE crawl_id = ? ORDER BY id LIMIT 5000', [crawl.id]).catch(() => []);
    const rows = il.crawlLogRows(pages, blocked);
    const redirects = pages.filter((p) => (p.redirectChain || []).length).length;
    return {
      kpis: [
        { label: 'URLs fetched', value: pages.length, sub: `crawl #${crawl.id}` },
        { label: 'Blocked by robots.txt', value: blocked.length, sub: 'found, not fetched' },
        { label: 'Redirected', value: redirects, sub: 'fetched through a redirect chain' },
        { label: 'Bytes', value: pages.reduce((n, p) => n + (p.bytes || 0), 0), sub: 'HTML downloaded' },
      ],
      tables: [{ title: `Crawl log (${rows.length})`, columns: [{ key: 'at', label: 'Fetched at (UTC)' }, { key: 'url', label: 'URL' }, { key: 'decision', label: 'Decision' }, { key: 'status', label: 'Status', align: 'right' }, { key: 'ms', label: 'Load ms', align: 'right', kind: 'int' }, { key: 'ttfb', label: 'TTFB ms', align: 'right', kind: 'int' }, { key: 'bytes', label: 'Bytes', align: 'right', kind: 'int' }, { key: 'redirects', label: 'Redirect chain' }, { key: 'robots', label: 'robots.txt rule' }, { key: 'foundOn', label: 'Found on' }], rows }],
      source: src,
      computed: 'Recorded by the crawler while it ran (no extra request): fetch time, status, load and first-byte time, body bytes, each redirect hop and the robots.txt rule that allowed the fetch. A URL the crawler found but robots.txt disallows is logged as not fetched with the rule that blocked it. Longest matching rule wins; Allow beats Disallow on a tie.',
    };
  }

  if (key === 'external') {
    const rows = il.externalPages(links);
    const domains = new Set(rows.map((r) => r.domain)).size;
    return {
      kpis: [
        { label: 'External URLs', value: rows.length, sub: `on ${domains} domain(s)` },
        { label: 'Nofollow links', value: rows.reduce((n, r) => n + r.nofollow, 0), sub: 'recorded from round 13 crawls on' },
      ],
      tables: [{ title: `External pages (${rows.length})`, columns: [{ key: 'url', label: 'External URL' }, { key: 'domain', label: 'Domain' }, { key: 'pages', label: 'Linked from (pages)', align: 'right', kind: 'int' }, { key: 'nofollow', label: 'Nofollow', align: 'right', kind: 'int' }, { key: 'anchors', label: 'Anchors' }, { key: 'example', label: 'Example page' }], rows, note: 'The crawler does not fetch external URLs, so no status is shown for them.' }],
      source: src,
      computed: `Crawl #${crawl.id}: crawl_links rows marked external, grouped by target URL. $0.`,
    };
  }

  if (key === 'css') {
    const res = await q('SELECT page_url, resource_url, internal FROM crawl_resources WHERE crawl_id = ? AND kind = "css" LIMIT 50000', [crawl.id]).catch(() => []);
    const rows = il.cssResources(res);
    return {
      kpis: [
        { label: 'Stylesheets', value: rows.length, sub: `${rows.filter((r) => r.where === 'third party').length} third-party` },
        { label: 'Mixed content', value: rows.filter((r) => r.flag).length, sub: 'http stylesheet on an https page' },
      ],
      tables: [{ title: `CSS resources (${rows.length})`, columns: [{ key: 'url', label: 'Stylesheet' }, { key: 'pages', label: 'Pages loading it', align: 'right', kind: 'int' }, { key: 'where', label: 'Host' }, { key: 'flag', label: 'Flag' }, { key: 'example', label: 'Example page' }], rows, note: rows.length ? undefined : 'No stylesheets recorded. Crawls before round 13 did not store them; run a new crawl.' }],
      source: src,
      computed: `Read from the <link rel="stylesheet"> tags of each fetched page during crawl #${crawl.id}; the stylesheets themselves are not downloaded. $0.`,
    };
  }

  if (key === 'patches') {
    const { workspace, project } = ctx;
    const pathOf = (u) => { try { return (new URL(u).pathname || '/').replace(/\/+$/, '') || '/'; } catch { return null; } };
    const dead = new Map(); const live = [];
    for (const p of pages) { const path = pathOf(p.url); if (!path) continue; const st = Number(p.status) || 0; if (st >= 400) dead.set(path, st); else if (st >= 200 && st < 300 && !p.noindex) live.push(path); }
    const [backlinkItems, imported] = await Promise.all([cachedBacklinkItems(project.domain), importedRows(workspace.id, project.id).catch(() => [])]);
    const redirects = patchRedirectRows(project.domain, { crawl: { dead, live }, backlinkItems, imported });
    const nginx = il.nginxLines(redirects);
    const wp = il.redirectionCsvRows(redirects);
    const meta = il.metaFixRows(pages);
    return {
      kpis: [
        { label: 'Suggested 301s', value: redirects.length, sub: `${redirects.filter((r) => r.domains).length} keep linking domains` },
        { label: 'Title / meta fixes', value: meta.length, sub: 'indexable pages' },
        { label: 'Applied to the site', value: 'none', sub: 'drafts only: review, then apply yourself' },
      ],
      tables: [
        { title: `Suggested redirects (${redirects.length})`, columns: [{ key: 'from', label: 'Dead path' }, { key: 'status', label: 'Status', align: 'right' }, { key: 'to', label: 'Redirect to' }, { key: 'why', label: 'Why this target' }, { key: 'domains', label: 'Linking domains', align: 'right', kind: 'int' }, { key: 'links', label: 'Links', align: 'right', kind: 'int' }, { key: 'source', label: 'Found by' }], rows: redirects, note: 'Review every row: the target is a word-overlap guess (home page when nothing matches).' },
        { title: `nginx snippet (${nginx.length})`, columns: [{ key: 'line', label: 'nginx line' }], rows: nginx, note: 'Paste inside the server { } block, test with nginx -t, then reload. Export as CSV and keep the one column.' },
        { title: `WordPress Redirection import (${wp.length})`, columns: [{ key: 'source', label: 'source' }, { key: 'target', label: 'target' }, { key: 'regex', label: 'regex' }, { key: 'code', label: 'code' }], rows: wp, note: 'Redirection plugin: Tools > Import > CSV. Columns source, target, regex (0), code (301).' },
        { title: `Title and meta description fixes (${meta.length})`, columns: [{ key: 'url', label: 'Page' }, { key: 'field', label: 'Field' }, { key: 'issue', label: 'Issue' }, { key: 'current', label: 'Current text' }, { key: 'length', label: 'Length', align: 'right', kind: 'int' }, { key: 'fix', label: 'What to write' }], rows: meta, note: 'A checklist, not rewritten copy: write the new text yourself.' },
      ],
      source: { ...src, name: `${src.name} + cached backlink lists + first-party imports` },
      computed: `Dead paths = crawl #${crawl.id} URLs answering 4xx/5xx, plus backlink targets on this domain that DataForSEO marks broken (cached lists only, read at $0) or that a first-party import points at and the crawl saw fail. Target = the live crawled page whose path shares the most words with the dead path (Jaccard), else "/". Title ${il.TITLE_MIN}-${il.TITLE_MAX} and meta description ${il.META_MIN}-${il.META_MAX} characters are length guides; duplicates are exact matches ignoring case. Every CSV goes through the formula guard. Nothing is sent to or changed on any site.`,
    };
  }
  return null;
}
