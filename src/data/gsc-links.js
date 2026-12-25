// Search Console "Links" report CSV import. The Search Console API has no links endpoint (D-028), so
// the report is exported from the UI (Links -> Top linking sites -> Export) and uploaded here.
// Accepted exports: "Top linking sites" (Site, Linking pages, Target pages), "Top linking text" is ignored,
// and any file with a page URL column ("Linking page", "Source", "URL") which is folded to its site.
import { q } from '../db.js';
import { rootDomain } from './bridge.js';

function splitCsv(text) {
  const rows = []; let row = []; let cur = ''; let inQ = false;
  const t = String(text || '').replace(/^﻿/, '');
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inQ) {
      if (c === '"' && t[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') inQ = false; else cur += c;
    } else if (c === '"') inQ = true;
    else if (c === ',' || c === '\t' || c === ';') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && t[i + 1] === '\n') i++; row.push(cur); if (row.some((x) => x.trim() !== '')) rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  row.push(cur); if (row.some((x) => x.trim() !== '')) rows.push(row);
  return rows;
}

const hostOf = (v) => {
  const s = String(v || '').trim();
  if (!s) return '';
  try { return new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
};

// parseGscLinksCsv(text) -> { rows: [{ domain, backlinks, lastSeen }], read, skipped, columns }
export function parseGscLinksCsv(text) {
  const grid = splitCsv(text);
  if (grid.length < 2) return { rows: [], read: 0, skipped: 0, columns: [], error: 'The file has no data rows.' };
  const head = grid[0].map((h) => h.trim().toLowerCase());
  const idx = (re) => head.findIndex((h) => re.test(h));
  const siteI = idx(/^(site|linking site|domain|source domain)$/);
  const pageI = idx(/^(linking page|source page|source|url|page)$/);
  const countI = idx(/^(linking pages|links|external links|backlinks|number of links)$/);
  const dateI = idx(/^(last crawled|last crawl|date)$/);
  if (siteI < 0 && pageI < 0) return { rows: [], read: grid.length - 1, skipped: grid.length - 1, columns: head, error: 'No "Site" or "Linking page" column found. Export "Top linking sites" from the Search Console Links report.' };
  const by = new Map();
  let skipped = 0;
  for (const r of grid.slice(1)) {
    const host = hostOf(siteI >= 0 ? r[siteI] : r[pageI]);
    if (!host || !host.includes('.')) { skipped++; continue; }
    const root = rootDomain(host);
    const n = countI >= 0 ? Number(String(r[countI] || '').replace(/[^\d]/g, '')) : NaN;
    const cur = by.get(root) || { domain: root, backlinks: 0, lastSeen: null };
    cur.backlinks += Number.isFinite(n) && n > 0 ? n : 1;
    if (dateI >= 0 && /^\d{4}-\d{2}-\d{2}/.test(String(r[dateI] || '').trim())) { const d = r[dateI].trim().slice(0, 10); if (!cur.lastSeen || d > cur.lastSeen) cur.lastSeen = d; }
    by.set(root, cur);
  }
  return { rows: [...by.values()], read: grid.length - 1, skipped, columns: head };
}

// Stores parsed rows as link_rows with source 'gsc' for the target domain and logs the import.
export async function storeGscLinks({ workspaceId, domain, filename, text }) {
  const parsed = parseGscLinksCsv(text);
  if (parsed.error) return { ok: false, error: parsed.error, parsed };
  const target = rootDomain(domain);
  const rows = parsed.rows.filter((r) => r.domain !== target).slice(0, 5000);
  if (rows.length) {
    const vals = rows.map((r) => [workspaceId, domain, r.domain, 'gsc', r.backlinks, r.lastSeen, r.domain.split('.').pop()]);
    await q('INSERT INTO link_rows (workspace_id, domain, root_domain, source, backlinks, last_seen, tld) VALUES ? ON DUPLICATE KEY UPDATE backlinks = VALUES(backlinks), last_seen = VALUES(last_seen), tld = VALUES(tld), fetched_at = NOW()', [vals]);
  }
  await q('INSERT INTO link_imports (workspace_id, domain, source, filename, rows_read, rows_stored, skipped) VALUES (?, ?, "gsc", ?, ?, ?, ?)', [workspaceId, domain, String(filename || '').slice(0, 190) || null, parsed.read, rows.length, parsed.read - rows.length]);
  return { ok: true, stored: rows.length, read: parsed.read, skipped: parsed.read - rows.length };
}

// Rows for the backlink merge (bridge.fetchExtraLists): { domain, backlinks, lastSeen } per linking root domain.
export async function gscRowsFor(workspaceId, domain) {
  if (workspaceId == null) return [];
  const rows = await q('SELECT root_domain, backlinks, last_seen FROM link_rows WHERE workspace_id = ? AND domain = ? AND source = "gsc"', [workspaceId, domain]);
  return rows.map((r) => ({ domain: r.root_domain, backlinks: r.backlinks, lastSeen: r.last_seen ? new Date(r.last_seen).toISOString().slice(0, 10) : null }));
}
