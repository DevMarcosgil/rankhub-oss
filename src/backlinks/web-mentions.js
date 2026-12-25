// Web brand mentions (spec row 13): storage and link checks for Content Analysis citations.
// Rows live in the existing `mentions` table (the one Media Monitoring reads) with source = 'content_analysis'; migration 251
// adds source / sentiment / domain_rank / page_type / link_status / link_checked_at. The Google News job keeps writing its own
// rows (source 'news'). A URL is stored once per project (unique project_id + url_hash), whichever source saw it first.
//
// Link check: fetch the page with the Link Scraper's polite verifier (robots.txt, 2 requests/s per host, honest user agent,
// no logins or CAPTCHA bypass) and record whether it links to the project's domain. Free of vendor cost; runs only on a POST.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { verifyCandidates } from './verify.js';

export const SOURCE = 'content_analysis';
export const CHECK_BATCH = 10;
const clip = (v, n) => (v == null ? null : String(v).slice(0, n));
const sha = (u) => crypto.createHash('sha256').update(String(u)).digest('hex');

// Every query joins projects so the workspace is part of the filter, as the other tenant-scoped reads do.
const OWN = 'm.project_id = ? AND p.workspace_id = ?';

export async function saveMentions(workspaceId, projectId, term, rows) {
  const project = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [projectId, workspaceId]);
  if (!project) return { stored: 0, seen: 0 };
  let stored = 0;
  let seen = 0;
  for (const r of rows) {
    if (!r.url) continue;
    seen++;
    const res = await q(
      `INSERT IGNORE INTO mentions (project_id, term, title, url, url_hash, domain, snippet, published_at, source, sentiment, domain_rank, page_type)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [project.id, clip(term, 191), clip(r.title, 500), clip(r.url, 1000), sha(r.url), clip(r.domain, 191), r.snippet || null, r.published || null, SOURCE, clip(r.sentiment, 12), r.authority ?? null, clip(r.pageTypes?.[0], 24)],
    );
    stored += Number(res.affectedRows) || 0;
  }
  return { stored, seen };
}

export async function listMentions(workspaceId, projectId, { limit = 300 } = {}) {
  return q(
    `SELECT m.id, m.term, m.title, m.url, m.domain, m.snippet, m.published_at, m.found_at, m.sentiment, m.domain_rank, m.page_type, m.link_status, m.link_checked_at
       FROM mentions m JOIN projects p ON p.id = m.project_id
      WHERE ${OWN} AND m.source = ? ORDER BY COALESCE(m.published_at, m.found_at) DESC, m.id DESC LIMIT ?`,
    [projectId, workspaceId, SOURCE, Math.max(1, Math.min(1000, limit))],
  );
}

export async function mentionCounts(workspaceId, projectId) {
  const r = await one(
    `SELECT COUNT(*) AS total,
            SUM(m.link_status = 'live') AS linked,
            SUM(m.link_status IN ('mention-only', 'absent')) AS unlinked,
            SUM(m.link_status IS NULL) AS unchecked
       FROM mentions m JOIN projects p ON p.id = m.project_id WHERE ${OWN} AND m.source = ?`,
    [projectId, workspaceId, SOURCE],
  );
  return { total: Number(r?.total) || 0, linked: Number(r?.linked) || 0, unlinked: Number(r?.unlinked) || 0, unchecked: Number(r?.unchecked) || 0 };
}

// Checks up to CHECK_BATCH not-yet-checked mentions. `verify` is injectable for tests. Returns { checked, linked, unlinked, failed }.
export async function checkLinks(workspaceId, project, { verify = verifyCandidates, limit = CHECK_BATCH } = {}) {
  const rows = await q(
    `SELECT m.id, m.url FROM mentions m JOIN projects p ON p.id = m.project_id
      WHERE ${OWN} AND m.source = ? AND m.link_status IS NULL ORDER BY m.id DESC LIMIT ?`,
    [project.id, workspaceId, SOURCE, Math.max(1, Math.min(CHECK_BATCH, limit))],
  );
  if (!rows.length) return { checked: 0, linked: 0, unlinked: 0, failed: 0 };
  const brand = String(project.name || '').replace(/\s*\(.*?\)\s*$/, '').trim();
  const results = await verify(rows.map((r) => ({ sourceUrl: r.url })), { target: project.domain, profile: { domain: project.domain, brands: brand ? [brand] : [] } });
  let linked = 0; let unlinked = 0; let failed = 0;
  for (let i = 0; i < rows.length; i++) {
    const st = results[i]?.status || 'error';
    if (st === 'live') linked++; else if (st === 'mention-only' || st === 'absent') unlinked++; else failed++;
    await q('UPDATE mentions m JOIN projects p ON p.id = m.project_id SET m.link_status = ?, m.link_checked_at = NOW() WHERE m.id = ? AND m.project_id = ? AND p.workspace_id = ?', [clip(st, 16), rows[i].id, project.id, workspaceId]);
  }
  return { checked: rows.length, linked, unlinked, failed };
}
