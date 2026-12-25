// Semrush backlink export import (source 'semrush-export'). Semrush data reaches RankHub without a
// SEMRUSH_API_KEY: either a UI export (Backlink Analytics -> Referring Domains / Backlinks -> Export CSV)
// or the semicolon text the Semrush API / MCP connector returns, saved to docs/backlinks/.
// Every file is folded to one row per linking ROOT domain, stored in link_rows with
// source 'semrush-export', and merged into the backlink pages by bridge.fetchExtraLists.
//
// Accepted columns (case-insensitive, UI or API names):
//   domain:     "Domain" | "domain" | "Referring domain" | "Source url" | "source_url" (folded to its root)
//   authority:  "Domain ascore" | "domain_ascore" | "Authority Score" | "Page ascore" | "page_ascore"
//   backlinks:  "Backlinks" | "backlinks_num" (absent on a per-link export: each row counts 1)
//   first/last: "First seen" | "first_seen" | "Last seen" | "last_seen" (ISO date or unix seconds)
//   anchor:     "Anchor" | "anchor";  country: "Country" | "country"
//   verdict:    optional "Class" | "Verdict" column from our classified CSV: spam -> spam 100, real -> 0
import { q } from '../db.js';
import { rootDomain } from './bridge.js';

export const SOURCE = 'semrush-export';

function splitCsv(text) {
  const t = String(text || '').replace(/^﻿/, '');
  const firstLine = t.split(/\r?\n/, 1)[0] || '';
  // Semrush API text is semicolon-separated; UI exports are comma-separated. Pick by the header line.
  const sep = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ';' : (firstLine.includes('\t') && !firstLine.includes(',') ? '\t' : ',');
  const rows = []; let row = []; let cur = ''; let inQ = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inQ) {
      if (c === '"' && t[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') inQ = false; else cur += c;
    } else if (c === '"') inQ = true;
    else if (c === sep) { row.push(cur); cur = ''; }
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

export function toDay(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (/^\d{9,11}$/.test(s)) return new Date(Number(s) * 1000).toISOString().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

const num = (v) => { const n = Number(String(v ?? '').replace(/[^\d.]/g, '')); return String(v ?? '').trim() !== '' && Number.isFinite(n) ? n : null; };

// parseSemrushExport(text) -> { rows: [{ domain, authority, spam, backlinks, firstSeen, lastSeen, anchor, country, tld }], read, skipped, columns, kind }
export function parseSemrushExport(text) {
  const grid = splitCsv(text);
  if (grid.length && /^ERROR/i.test(String(grid[0][0] || ''))) return { rows: [], read: 0, skipped: 0, columns: [], error: `Semrush returned: ${grid[0].join(' ')}` };
  if (grid.length < 2) return { rows: [], read: 0, skipped: 0, columns: [], error: 'The file has no data rows.' };
  const head = grid[0].map((h) => h.trim().toLowerCase());
  const idx = (re) => head.findIndex((h) => re.test(h));
  const domI = idx(/^(domain|referring domain|source domain)$/);
  const urlI = idx(/^(source url|source_url|referring page|linking page)$/);
  const ascI = idx(/^(domain ascore|domain_ascore|authority score|ascore)$/);
  const pascI = idx(/^(page ascore|page_ascore)$/);
  const blI = idx(/^(backlinks|backlinks_num|backlinks num)$/);
  const fsI = idx(/^(first seen|first_seen)$/);
  const lsI = idx(/^(last seen|last_seen)$/);
  const anI = idx(/^anchor$/);
  const coI = idx(/^country$/);
  const vI = idx(/^(class|verdict|classification)$/);
  if (domI < 0 && urlI < 0) return { rows: [], read: grid.length - 1, skipped: grid.length - 1, columns: head, error: 'No "Domain" or "Source url" column found. Export Referring Domains or Backlinks from Semrush Backlink Analytics.' };
  const kind = domI >= 0 ? 'refdomains' : 'backlinks';
  const by = new Map();
  let skipped = 0;
  for (const r of grid.slice(1)) {
    const host = hostOf(domI >= 0 ? r[domI] : r[urlI]);
    if (!host || !host.includes('.')) { skipped++; continue; }
    const root = rootDomain(host);
    const cur = by.get(root) || { domain: root, authority: null, spam: null, backlinks: kind === 'refdomains' ? null : 0, firstSeen: null, lastSeen: null, anchor: null, country: null, tld: root.split('.').pop() };
    const a = num(ascI >= 0 ? r[ascI] : pascI >= 0 ? r[pascI] : null);
    if (a != null) cur.authority = Math.max(cur.authority ?? 0, Math.round(a));
    if (kind === 'refdomains') { const b = num(blI >= 0 ? r[blI] : null); cur.backlinks = (cur.backlinks ?? 0) + (b ?? 1); } else cur.backlinks += 1;
    const f = toDay(fsI >= 0 ? r[fsI] : null); if (f && (!cur.firstSeen || f < cur.firstSeen)) cur.firstSeen = f;
    const l = toDay(lsI >= 0 ? r[lsI] : null); if (l && (!cur.lastSeen || l > cur.lastSeen)) cur.lastSeen = l;
    if (!cur.anchor && anI >= 0 && String(r[anI] || '').trim()) cur.anchor = String(r[anI]).trim().slice(0, 250);
    if (!cur.country && coI >= 0 && String(r[coI] || '').trim()) cur.country = String(r[coI]).trim().slice(0, 8);
    if (vI >= 0) { const v = String(r[vI] || '').trim().toLowerCase(); if (v === 'spam') cur.spam = 100; else if (v === 'real' && cur.spam == null) cur.spam = 0; }
    by.set(root, cur);
  }
  return { rows: [...by.values()], read: grid.length - 1, skipped, columns: head, kind };
}

// Stores parsed rows in link_rows (source 'semrush-export') for the target domain and logs the import.
// replace: true clears this target's previous semrush-export rows first (a fresh export is the full set).
export async function storeSemrushExport({ workspaceId, domain, filename, text, replace = true }) {
  const parsed = parseSemrushExport(text);
  if (parsed.error) return { ok: false, error: parsed.error, parsed };
  const target = rootDomain(domain);
  const rows = parsed.rows.filter((r) => r.domain !== target).slice(0, 20000);
  if (replace) await q('DELETE FROM link_rows WHERE workspace_id = ? AND domain = ? AND source = ?', [workspaceId, domain, SOURCE]);
  for (let i = 0; i < rows.length; i += 500) {
    const vals = rows.slice(i, i + 500).map((r) => [workspaceId, domain, r.domain, SOURCE, r.authority, r.spam, r.backlinks, r.firstSeen, r.lastSeen, r.anchor, r.country, r.tld]);
    await q('INSERT INTO link_rows (workspace_id, domain, root_domain, source, authority, spam_score, backlinks, first_seen, last_seen, anchor_sample, country, tld) VALUES ? ON DUPLICATE KEY UPDATE authority = VALUES(authority), spam_score = VALUES(spam_score), backlinks = VALUES(backlinks), first_seen = VALUES(first_seen), last_seen = VALUES(last_seen), anchor_sample = VALUES(anchor_sample), country = VALUES(country), tld = VALUES(tld), fetched_at = NOW()', [vals]);
  }
  await q('INSERT INTO link_imports (workspace_id, domain, source, filename, rows_read, rows_stored, skipped) VALUES (?, ?, ?, ?, ?, ?, ?)', [workspaceId, domain, SOURCE, String(filename || '').slice(0, 190) || null, parsed.read, rows.length, parsed.read - rows.length]);
  return { ok: true, stored: rows.length, read: parsed.read, skipped: parsed.read - rows.length, kind: parsed.kind };
}

// Rows for the backlink merge (bridge.fetchExtraLists).
export async function semrushExportRowsFor(workspaceId, domain) {
  if (workspaceId == null) return [];
  const iso = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
  const rows = await q('SELECT root_domain, authority, spam_score, backlinks, first_seen, last_seen, anchor_sample, country, tld FROM link_rows WHERE workspace_id = ? AND domain = ? AND source = ?', [workspaceId, domain, SOURCE]);
  return rows.map((r) => ({ domain: r.root_domain, authority: r.authority, spam: r.spam_score, backlinks: r.backlinks, firstSeen: iso(r.first_seen), lastSeen: iso(r.last_seen), anchor: r.anchor_sample, country: r.country, tld: r.tld }));
}
