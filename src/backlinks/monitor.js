// BQ-11 (r12 track 6): lost-link monitor. After each finished verify pass of one of OUR domains (backlink_verify job),
// the set of root domains that link to it live (Link Scraper rows) is stored as a snapshot (backlink_snapshots). Any
// domain in the previous snapshot that is missing from the new one becomes a 'lost' row in link_alerts, which the
// /pr/alerts feed (BQ-34) lists. Reads and writes our own tables only: no paid call, nothing fetched.
import { q, one } from '../db.js';
import { normHost } from './extract.js';

const parse = (v) => { if (v == null) return []; if (Array.isArray(v)) return v; try { return JSON.parse(v) || []; } catch { return []; } };

export async function liveDomains(workspaceId, domain) {
  const rows = await q("SELECT source_domain, COUNT(*) AS n FROM backlinks WHERE workspace_id = ? AND target = ? AND status = 'live' GROUP BY source_domain", [workspaceId, normHost(domain)]);
  return new Map(rows.map((r) => [String(r.source_domain).toLowerCase(), Number(r.n)]));
}

// Takes a snapshot for one project domain and raises lost-link alerts against the previous snapshot.
// Returns { snapshotId, previousId, lost: [domain] }.
export async function snapshotAndCompare(workspaceId, projectId, domain) {
  const d = normHost(domain);
  const prev = await one('SELECT id, domains FROM backlink_snapshots WHERE workspace_id = ? AND project_id = ? AND domain = ? ORDER BY id DESC LIMIT 1', [workspaceId, projectId, d]);
  const cur = await liveDomains(workspaceId, d);
  const list = [...cur.keys()].sort();
  const ins = await q('INSERT INTO backlink_snapshots (workspace_id, project_id, domain, domains_count, domains) VALUES (?, ?, ?, ?, ?)', [workspaceId, projectId, d, list.length, JSON.stringify(list)]);
  const lost = prev ? parse(prev.domains).filter((x) => !cur.has(String(x).toLowerCase())) : [];
  for (const ld of lost) {
    const sources = await q("SELECT source_url FROM backlinks WHERE workspace_id = ? AND target = ? AND source_domain = ? AND status = 'lost' ORDER BY last_checked DESC LIMIT 1", [workspaceId, d, ld]).catch(() => []);
    await q('INSERT IGNORE INTO link_alerts (workspace_id, project_id, kind, linking_domain, sources, snapshot_before, snapshot_after) VALUES (?, ?, "lost", ?, ?, ?, ?)', [workspaceId, projectId, ld, sources[0]?.source_url ? String(sources[0].source_url).slice(0, 120) : null, prev.id, ins.insertId]);
  }
  return { snapshotId: ins.insertId, previousId: prev?.id || null, lost };
}

export async function recentAlerts(workspaceId, projectId, { days = 30 } = {}) {
  const n = Math.max(1, Math.min(365, Number(days) || 30));
  return q(`SELECT id, kind, linking_domain, sources, snapshot_before, snapshot_after, detected_at FROM link_alerts WHERE workspace_id = ? AND project_id = ? AND detected_at >= DATE_SUB(NOW(), INTERVAL ${n} DAY) ORDER BY detected_at DESC, id DESC LIMIT 200`, [workspaceId, projectId]);
}

// ---- r13-links ----
// Item 6 (Ahrefs #4): calendar heat map. One cell per day over stored history only ($0): rank checks (rank_runs, by
// run_date), backlink snapshots (backlink_snapshots), lost-link alerts (link_alerts) and first-party link imports
// (backlink_import_batches). Returns { days: [{ date, rankChecks, avgPos, snapshots, domains, lost, imports, total,
// level 0-4 }], weeks: [[day|null x7]], totals, max }. Weeks run Monday to Sunday; the first week is padded with null.
const isoDay = (d) => new Date(d).toISOString().slice(0, 10);
export function levelOf(total, max) {
  if (!total) return 0;
  if (!max) return 1;
  return Math.min(4, Math.max(1, Math.ceil((total / max) * 4)));
}
export function buildCalendar(events, { days = 182, today = new Date() } = {}) {
  const end = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
  const list = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = isoDay(end.getTime() - i * 86400000);
    const e = events.get(d) || {};
    const total = (e.rankChecks || 0) + (e.snapshots || 0) + (e.lost || 0) + (e.imports || 0);
    list.push({ date: d, rankChecks: e.rankChecks || 0, avgPos: e.avgPos ?? null, snapshots: e.snapshots || 0, domains: e.domains ?? null, lost: e.lost || 0, imports: e.imports || 0, total });
  }
  const max = Math.max(0, ...list.map((x) => x.total));
  for (const x of list) x.level = levelOf(x.total, max);
  const weeks = [];
  let week = new Array((new Date(`${list[0].date}T00:00:00Z`).getUTCDay() + 6) % 7).fill(null);
  for (const x of list) { week.push(x); if (week.length === 7) { weeks.push(week); week = []; } }
  if (week.length) weeks.push([...week, ...new Array(7 - week.length).fill(null)]);
  const totals = { rankChecks: 0, rankDays: 0, snapshots: 0, lost: 0, imports: 0 };
  for (const x of list) { totals.rankChecks += x.rankChecks; if (x.rankChecks) totals.rankDays++; totals.snapshots += x.snapshots; totals.lost += x.lost; totals.imports += x.imports; }
  return { days: list, weeks, totals, max };
}
export async function calendarGrid(workspaceId, projectId, domain, { days = 182, today = new Date() } = {}) {
  const n = Math.max(7, Math.min(400, Number(days) || 182));
  const since = isoDay(today.getTime() - (n - 1) * 86400000);
  const events = new Map();
  const at = (d) => { const k = isoDay(d); if (!events.has(k)) events.set(k, {}); return events.get(k); };
  const ranks = await q('SELECT run_date AS d, COUNT(*) AS n, AVG(position) AS pos FROM rank_runs WHERE project_id = ? AND run_date >= ? GROUP BY run_date', [projectId, since]).catch(() => []);
  for (const r of ranks) { const e = at(r.d); e.rankChecks = Number(r.n); e.avgPos = r.pos == null ? null : Math.round(Number(r.pos) * 10) / 10; }
  const snaps = await q('SELECT DATE(taken_at) AS d, COUNT(*) AS n, MAX(domains_count) AS dc FROM backlink_snapshots WHERE workspace_id = ? AND project_id = ? AND taken_at >= ? GROUP BY DATE(taken_at)', [workspaceId, projectId, since]).catch(() => []);
  for (const r of snaps) { const e = at(r.d); e.snapshots = Number(r.n); e.domains = r.dc == null ? null : Number(r.dc); }
  const lost = await q('SELECT DATE(detected_at) AS d, COUNT(*) AS n FROM link_alerts WHERE workspace_id = ? AND project_id = ? AND detected_at >= ? GROUP BY DATE(detected_at)', [workspaceId, projectId, since]).catch(() => []);
  for (const r of lost) at(r.d).lost = Number(r.n);
  const imps = await q('SELECT DATE(imported_at) AS d, COUNT(*) AS n FROM backlink_import_batches WHERE workspace_id = ? AND project_id = ? AND imported_at >= ? GROUP BY DATE(imported_at)', [workspaceId, projectId, since]).catch(() => []);
  for (const r of imps) at(r.d).imports = Number(r.n);
  return { ...buildCalendar(events, { days: n, today }), domain };
}
// ---- end r13-links ----
