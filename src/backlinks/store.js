// MySQL reads/writes for the backlink engine (migration 050). Page loads only read from here (D-402).
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { classify, classifyDomain } from './classify.js';
import { normHost, hostOf } from './extract.js';

export const STATUSES = ['live', 'lost', 'mention-only', 'absent', 'blocked', 'error', 'unverified'];

export function canonicalUrl(u) {
  try {
    const x = new URL(String(u).trim());
    x.hash = '';
    x.hostname = x.hostname.toLowerCase();
    return x.toString();
  } catch { return String(u || '').trim(); }
}
export const urlHash = (u) => crypto.createHash('sha256').update(canonicalUrl(u)).digest('hex');
export const domainSeedUrl = (d) => `domain:${normHost(d)}`;
export const isDomainSeed = (u) => String(u || '').startsWith('domain:');

const json = (v) => (v == null ? null : JSON.stringify(v));
const parse = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };

// ---------- targets ----------
export async function addTarget({ workspaceId, projectId = 0, domain, kind = 'competitor', label = null, vertical = null, brands = null, phones = null, seededFrom = null }) {
  const d = normHost(String(domain || '').replace(/^https?:\/\//i, '').split('/')[0]);
  if (!d || !d.includes('.')) throw Object.assign(new Error(`Not a domain: ${domain}`), { code: 'bad_domain' });
  await q(`INSERT INTO backlink_targets (workspace_id, project_id, domain, kind, label, vertical, brands, phones, seeded_from) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE label = COALESCE(VALUES(label), label), vertical = COALESCE(VALUES(vertical), vertical), brands = COALESCE(VALUES(brands), brands), phones = COALESCE(VALUES(phones), phones), kind = IF(kind = 'own', kind, VALUES(kind))`,
  [workspaceId, projectId || 0, d, kind, label, vertical, json(brands), json(phones), seededFrom]);
  return one('SELECT * FROM backlink_targets WHERE workspace_id = ? AND project_id = ? AND domain = ?', [workspaceId, projectId || 0, d]);
}

export async function listTargets(workspaceId, { projectId = null, kind = null } = {}) {
  const where = ['workspace_id = ?']; const args = [workspaceId];
  if (projectId != null) { where.push('project_id = ?'); args.push(projectId); }
  if (kind) { where.push('kind = ?'); args.push(kind); }
  const rows = await q(`SELECT * FROM backlink_targets WHERE ${where.join(' AND ')} ORDER BY kind DESC, domain`, args);
  return rows.map((r) => ({ ...r, brands: parse(r.brands) || [], phones: parse(r.phones) || [] }));
}

export async function removeTarget(workspaceId, id) {
  await q('DELETE FROM backlink_targets WHERE workspace_id = ? AND id = ? AND kind = "competitor"', [workspaceId, id]);
}

// ---------- candidates ----------
// addCandidates(ws, target, [{ sourceUrl, origin, query?, engine?, rank? }]) -> number of new backlinks rows
export async function addCandidates(workspaceId, target, rows) {
  const t = normHost(target);
  let created = 0;
  for (const r of rows) {
    const url = isDomainSeed(r.sourceUrl) ? r.sourceUrl : canonicalUrl(r.sourceUrl);
    const domain = isDomainSeed(url) ? url.slice(7) : hostOf(url);
    if (!domain || domain === t || domain.endsWith(`.${t}`)) continue;
    const h = urlHash(url);
    await q(`INSERT INTO backlink_sources (workspace_id, target, source_url, url_hash, source_domain, origin, query, engine, rank_pos) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE last_found_at = NOW(), query = COALESCE(VALUES(query), query), rank_pos = COALESCE(VALUES(rank_pos), rank_pos)`,
    [workspaceId, t, url, h, domain, r.origin, r.query ? String(r.query).slice(0, 255) : null, r.engine || null, r.rank ?? null]);
    const cls = isDomainSeed(url) ? classifyDomain(domain) : classify({ sourceUrl: url });
    // "New" is decided by existence, not affectedRows: MariaDB reports 1 for an ON DUPLICATE KEY
    // UPDATE that changes nothing, so the old affectedRows === 1 check recounted every existing row
    // as new on a re-seed / re-discovery (found by the repository DB suite, 2026-11-29).
    const existed = await one('SELECT id FROM backlinks WHERE workspace_id = ? AND target = ? AND url_hash = ?', [workspaceId, t, h]);
    await q(`INSERT INTO backlinks (workspace_id, target, source_url, url_hash, source_domain, status, origin, class, class_reason, href, anchor, rel, note) VALUES (?, ?, ?, ?, ?, 'unverified', ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE origin = IF(FIND_IN_SET(VALUES(origin), origin), origin, LEFT(CONCAT(origin, ',', VALUES(origin)), 255)),
        href = COALESCE(href, VALUES(href)), anchor = COALESCE(anchor, VALUES(anchor)), rel = COALESCE(rel, VALUES(rel))`,
    [workspaceId, t, url, h, domain, r.origin, cls.class, cls.reason, r.href || null, r.anchor ? String(r.anchor).slice(0, 255) : null, r.rel || null, isDomainSeed(url) ? 'domain-level seed: no page URL yet' : (r.note || null)]);
    if (!existed) created++;
  }
  return created;
}

// Rows the verifier should visit: never checked, or checked more than `staleDays` ago. Page URLs only.
export async function pendingForVerify(workspaceId, target, { limit = 200, staleDays = 6 } = {}) {
  return q(`SELECT id, source_url, status FROM backlinks WHERE workspace_id = ? AND target = ? AND source_url NOT LIKE 'domain:%'
    AND (last_checked IS NULL OR last_checked < NOW() - INTERVAL ? DAY) ORDER BY last_checked IS NOT NULL, last_checked, id LIMIT ?`, [workspaceId, normHost(target), staleDays, limit]);
}

export async function saveResult(workspaceId, target, r) {
  const live = r.status === 'live';
  const cls = r.cls || classify({ sourceUrl: r.sourceUrl });
  await q(`UPDATE backlinks SET status = ?, href = ?, anchor = ?, rel = ?, http_status = ?, last_checked = NOW(),
      first_seen = IF(? AND first_seen IS NULL, NOW(), first_seen), last_seen = IF(?, NOW(), last_seen),
      class = ?, class_reason = ?, title = COALESCE(?, title), note = ?
    WHERE workspace_id = ? AND target = ? AND url_hash = ?`,
  [r.status, live ? r.href : null, live ? (r.anchor ? String(r.anchor).slice(0, 255) : null) : null, live ? r.rel : null, r.httpStatus ?? null,
    live, live, cls.class, cls.reason ? String(cls.reason).slice(0, 255) : null, r.title ? String(r.title).slice(0, 255) : null,
    [r.note, r.via ? `via ${r.via}` : null].filter(Boolean).join('; ').slice(0, 255) || null,
    workspaceId, normHost(target), urlHash(r.sourceUrl)]);
}

// ---------- reads ----------
export async function listBacklinks(workspaceId, target, { status = null, origin = null, cls = null, search = null, limit = 1000 } = {}) {
  const where = ['workspace_id = ?', 'target = ?']; const args = [workspaceId, normHost(target)];
  if (status) { const s = Array.isArray(status) ? status : [status]; where.push(`status IN (${s.map(() => '?').join(',')})`); args.push(...s); }
  if (origin) { where.push('FIND_IN_SET(?, origin)'); args.push(origin); }
  if (cls) { where.push('class = ?'); args.push(cls); }
  if (search) { where.push('(source_domain LIKE ? OR anchor LIKE ?)'); args.push(`%${search}%`, `%${search}%`); }
  return q(`SELECT * FROM backlinks WHERE ${where.join(' AND ')} ORDER BY FIELD(status, 'live', 'mention-only', 'lost', 'unverified', 'absent', 'blocked', 'error'), FIELD(class, 'ok', 'review', 'spam'), source_domain LIMIT ?`, [...args, limit]);
}

export async function counts(workspaceId, target) {
  const rows = await q('SELECT status, class, (class_reason LIKE "own network%") AS own, COUNT(*) AS n FROM backlinks WHERE workspace_id = ? AND target = ? GROUP BY status, class, own', [workspaceId, normHost(target)]);
  const out = { total: 0, byStatus: {}, byClass: {}, liveByClass: {}, liveOwnNetwork: 0 };
  for (const r of rows) {
    const n = Number(r.n);
    out.total += n;
    out.byStatus[r.status] = (out.byStatus[r.status] || 0) + n;
    out.byClass[r.class] = (out.byClass[r.class] || 0) + n;
    if (r.status === 'live') out.liveByClass[r.class] = (out.liveByClass[r.class] || 0) + n;
    if (r.status === 'live' && Number(r.own)) out.liveOwnNetwork += n;
  }
  return out;
}

export async function origins(workspaceId, target) {
  const rows = await q('SELECT origin, COUNT(*) AS n FROM backlink_sources WHERE workspace_id = ? AND target = ? GROUP BY origin ORDER BY n DESC', [workspaceId, normHost(target)]);
  return rows.map((r) => ({ origin: r.origin, n: Number(r.n) }));
}

// Root domains that link (live) or are seeded for a target: used by the intersect ("not us").
export async function linkingDomains(workspaceId, target, { includeSeeds = true } = {}) {
  const rows = await q(`SELECT DISTINCT source_domain FROM backlinks WHERE workspace_id = ? AND target = ? AND (status = 'live' ${includeSeeds ? "OR status = 'unverified'" : ''})`, [workspaceId, normHost(target)]);
  return new Set(rows.map((r) => r.source_domain));
}

// ---------- runs ----------
export async function startRun(workspaceId, target, kind) {
  const r = await q('INSERT INTO backlink_runs (workspace_id, target, kind) VALUES (?, ?, ?)', [workspaceId, normHost(target), kind]);
  return r.insertId;
}
export async function finishRun(id, { state = 'done', queries = 0, candidates = 0, verified = 0, cost = 0, summary = null } = {}) {
  await q('UPDATE backlink_runs SET state = ?, queries = ?, candidates = ?, verified = ?, cost_usd = ?, summary = ?, finished_at = NOW() WHERE id = ?', [state, queries, candidates, verified, cost, json(summary), id]);
}
export async function recentRuns(workspaceId, target = null, limit = 20) {
  return target
    ? q('SELECT * FROM backlink_runs WHERE workspace_id = ? AND target = ? ORDER BY id DESC LIMIT ?', [workspaceId, normHost(target), limit])
    : q('SELECT * FROM backlink_runs WHERE workspace_id = ? ORDER BY id DESC LIMIT ?', [workspaceId, limit]);
}

// Re-runs the classifier over stored rows (after a rule change). Uses the stored title; no fetch.
export async function reclassify(workspaceId, target = null) {
  const rows = await q(`SELECT id, source_url, source_domain, title FROM backlinks WHERE workspace_id = ?${target ? ' AND target = ?' : ''}`, target ? [workspaceId, normHost(target)] : [workspaceId]);
  let changed = 0;
  for (const r of rows) {
    const cls = isDomainSeed(r.source_url) ? classifyDomain(r.source_domain) : classify({ sourceUrl: r.source_url, title: r.title || '' });
    const u = await q('UPDATE backlinks SET class = ?, class_reason = ? WHERE id = ? AND (class <> ? OR NOT (class_reason <=> ?))', [cls.class, cls.reason, r.id, cls.class, cls.reason]);
    changed += u.affectedRows;
  }
  return { rows: rows.length, changed };
}
