// Repair of rank_runs rows stored while Google wrapped results in goto links (about 2026-10-30 to 2026-11-14, D-471,
// D-473): rank_runs.url held our hit's goto link and top10 held goto links with domain google.com. Each goto link is
// resolved once (one GET to www.google.com/goto, Location = the page; see goto-links.js). Newest rows go first, since
// older links may have expired. Dry run by default; apply writes. At most `limit` goto requests per run.
// A link that does not resolve is left as it is: the readers already skip stored goto links.
//
// Rows from before #491 read our own hit as google.com, so their position and url are NULL. When a repaired top-10
// entry turns out to be the project's own domain and the row has no position, the row gets that rank as its position
// and that page as its url (url_exact true), so the row no longer says "not ranked" while its top 10 lists us.
// Only the top 10 is stored, so a hit we had at 11 to 30 in such a row cannot be recovered.
//
// Scope: rank_runs only. rank_serp_rows (Research Desk), listing_checks (NAP) and backlink candidates stored in that
// window keep their goto links; their readers treat a goto link as "page not known".
import { q } from '../db.js';
import { gotoEnabled, isGotoUrl, resolveGotoLink } from './goto-links.js';

const parse = (v, fallback) => { if (v == null) return fallback; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return fallback; } };
const hostOf = (u) => new URL(u).hostname.toLowerCase().replace(/^www\./, '');
const norm = (d) => String(d || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '');

export const GOTO_OFF_MESSAGE = 'GOTO_RESOLVE is not on: no goto request may be sent, so nothing can be repaired. Set GOTO_RESOLVE=on to run the repair.';

export function repairArgs(argv) {
  const opts = { apply: false, limit: 200, projectId: null, countOnly: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') opts.apply = true;
    else if (a === '--dry-run') opts.apply = false;
    else if (a === '--count-only') opts.countOnly = true;
    else if (a === '--limit') opts.limit = Number(argv[++i]);
    else if (a === '--project') opts.projectId = Number(argv[++i]);
    else throw new Error(`unknown argument ${a}. Use: [--count-only | --apply] [--limit N] [--project ID]`);
  }
  if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 5000) throw new Error('--limit must be a whole number from 1 to 5000');
  if (opts.projectId != null && !(opts.projectId > 0)) throw new Error('--project must be a project id');
  if (opts.countOnly && opts.apply) throw new Error('--count-only sends nothing and writes nothing; do not combine it with --apply');
  return opts;
}

// One row: returns { changed, url, top10, features, position, resolved, failed, requests, positionSet } without
// writing. resolve(link, { cacheOnly }) -> { url, fetched }. A request is counted (and taken from the budget) only
// when one was sent; an answer from this process's cache costs nothing and is still used once the budget is spent.
export async function repairRow(row, { resolve, budget, projectDomain = row.project_domain }) {
  const out = { changed: false, url: row.url, top10: parse(row.top10, []), features: parse(row.serp_features, {}) || {}, position: row.position ?? null, resolved: 0, failed: 0, requests: 0, positionSet: false };
  const tryResolve = async (link) => {
    if (budget.left <= 0) return (await resolve(link, { cacheOnly: true })).url || undefined; // over the cap: cache only
    const r = await resolve(link);
    if (r.fetched) { budget.left--; out.requests++; }
    if (r.url) out.resolved++; else out.failed++;
    return r.url;
  };
  if (isGotoUrl(row.url)) {
    const url = await tryResolve(row.url);
    if (url) { out.url = url; out.features = { ...out.features, url_exact: true }; out.changed = true; }
  }
  const ours = norm(projectDomain);
  let ownEntry = null;
  if (Array.isArray(out.top10)) {
    const next = [];
    for (const t of out.top10) {
      if (t && isGotoUrl(t.url)) {
        const url = await tryResolve(t.url);
        if (url) {
          const fixed = { ...t, url, domain: hostOf(url) };
          delete fixed.exact;
          next.push(fixed);
          out.changed = true;
          if (ours && fixed.domain === ours && fixed.rank != null && (!ownEntry || fixed.rank < ownEntry.rank)) ownEntry = fixed;
          continue;
        }
      }
      next.push(t);
    }
    out.top10 = next;
  }
  if (ownEntry && out.position == null) {
    out.position = Number(ownEntry.rank);
    out.url = ownEntry.url;
    out.features = { ...out.features, url_exact: true };
    out.positionSet = true;
  }
  return out;
}

// countOnly: no request and no write, just how many rows and goto links there are.
export async function repairGotoRankRuns({ apply = false, limit = 200, projectId = null, countOnly = false, fetchImpl, timeoutMs } = {}) {
  const where = ['(r.url LIKE ? OR CAST(r.top10 AS CHAR) LIKE ?)'];
  const params = ['%google.com/goto%', '%google.com/goto%'];
  if (projectId) { where.push('r.project_id = ?'); params.push(projectId); }
  const rows = await q(`SELECT r.id, r.project_id, r.run_date, r.keyword, r.position, r.url, r.top10, r.serp_features, p.domain AS project_domain
    FROM rank_runs r JOIN projects p ON p.id = r.project_id WHERE ${where.join(' AND ')} ORDER BY r.run_date DESC, r.id DESC`, params);
  const links = rows.reduce((n, row) => n + (isGotoUrl(row.url) ? 1 : 0) + (parse(row.top10, []) || []).filter((t) => t && isGotoUrl(t.url)).length, 0);
  const report = { apply, limit, rowsWithGoto: rows.length, gotoLinks: links, rowsChanged: 0, rowsWritten: 0, positionsSet: 0, requests: 0, resolved: 0, failed: 0, rowsNotTried: 0 };
  if (countOnly) return { ...report, countOnly: true };
  if (!gotoEnabled()) return { ...report, stopped: GOTO_OFF_MESSAGE };
  const budget = { left: limit };
  const resolve = (link, o = {}) => resolveGotoLink(link, { fetchImpl, timeoutMs, ...o });
  for (const row of rows) {
    if (budget.left <= 0) { report.rowsNotTried++; continue; }
    const r = await repairRow(row, { resolve, budget });
    report.requests += r.requests; report.resolved += r.resolved; report.failed += r.failed;
    if (!r.changed) continue;
    report.rowsChanged++;
    if (r.positionSet) report.positionsSet++;
    if (apply) {
      const written = await q('UPDATE rank_runs SET url = ?, top10 = ?, serp_features = ?, position = ? WHERE id = ? AND project_id = ?', [r.url ? String(r.url).slice(0, 1024) : null, JSON.stringify(r.top10), JSON.stringify(r.features), r.position, row.id, row.project_id]);
      report.rowsWritten += Number(written.affectedRows || 0);
    }
  }
  return report;
}
