// Round 13 track 2, item 1: Search Console Links export import for OUR project domains (Semrush #16/#18/#19, the "6 links
// vs 295" gap). The Search Console API has no links endpoint (D-028), so the Links report is exported from the UI and
// uploaded here, either as one CSV or as the export ZIP. Parsed server-side, size-capped, nothing fetched.
//
// Files we read (header names as Search Console writes them; matched case-insensitively):
//   "Latest links" / "More sample links"   Linking page, Last crawled            -> one row per linking page
//   "Top linking sites"                     Site, Linking pages, Target pages     -> one row per linking site
//   "Top linked pages - externally"         Target page, Incoming links, ...      -> read for counts only (no source)
//   anything with a "Linking page"/"Source URL" column and optional Target page / Anchor columns
// Files we skip inside a ZIP: "Top linking text" (anchor counts with no page), internal-link reports, non-CSV entries.
//
// Rows are stored in backlink_imports (migration 135) with source 'gsc', workspace + project scoped. A linking page that
// is already stored for the same project updates its row (imported_at moves) instead of doubling.
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { q, one } from '../db.js';
import { rootDomain } from '../data/bridge.js';
import { crc32 } from '../util/zip.js';

export const MAX_UPLOAD_BYTES = 1_000_000; // the file as uploaded (CSV text or ZIP)
export const MAX_UNZIPPED_BYTES = 5_000_000; // every CSV in a ZIP together, after inflating
export const MAX_ZIP_ENTRIES = 25;
export const MAX_ROWS = 20_000;

const reject = (reason) => ({ ok: false, error: reason });

// ---------- CSV ----------
export function splitCsv(text) {
  const rows = []; let row = []; let cur = ''; let inQ = false;
  const t = String(text || '').replace(/^﻿/, '');
  const first = t.split(/\r?\n/)[0] || '';
  const delim = (first.match(/\t/g) || []).length > (first.match(/,/g) || []).length ? '\t' : (first.match(/;/g) || []).length > (first.match(/,/g) || []).length ? ';' : ',';
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inQ) { if (c === '"' && t[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') inQ = false; else cur += c; }
    else if (c === '"' && cur === '') inQ = true;
    else if (c === delim) { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && t[i + 1] === '\n') i++; row.push(cur); if (row.some((x) => x.trim())) rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  row.push(cur); if (row.some((x) => x.trim())) rows.push(row);
  return { rows, unclosed: inQ };
}

const asUrl = (s) => {
  const v = String(s || '').trim();
  if (!v || /\s/.test(v)) return null;
  try { const u = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`); if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.')) return null; u.hash = ''; return u.toString(); } catch { return null; }
};
const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
export function dateOf(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const t = Date.parse(s);
  if (Number.isNaN(t)) return null;
  return new Date(t - new Date(t).getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
export const urlHash = (u) => crypto.createHash('sha256').update(String(u)).digest('hex');
// One linking page however it is spelled: host without www, no fragment, no trailing slash (the dedupe key).
export function linkKey(u) {
  try { const x = new URL(u); const host = x.hostname.toLowerCase().replace(/^www\./, ''); const path = (x.pathname || '/').replace(/\/+$/, '') || '/'; return `${host}${path}${x.search}`; } catch { return String(u || '').toLowerCase(); }
}

// One CSV file -> { kind: 'links'|'sites'|'targets'|'skip', rows, read, skipped, error? }.
// rows: { kind: 'link'|'site', linkingUrl, linkingDomain, rootDomain, targetUrl, anchor, links, lastCrawled }
export function parseGscCsv(text, { own = '' } = {}) {
  const { rows: grid, unclosed } = splitCsv(text);
  if (unclosed) return { kind: 'error', rows: [], read: 0, skipped: 0, error: 'The CSV has an unclosed quoted field.' };
  if (grid.length < 2) return { kind: 'error', rows: [], read: 0, skipped: 0, error: 'The file has no data rows.' };
  const head = grid[0].map((h) => h.trim().toLowerCase());
  const idx = (re) => head.findIndex((h) => re.test(h));
  const pageI = idx(/^(linking page|linking pages? url|source page|source url|source_url|url_from|referring page)$/);
  const siteI = idx(/^(site|linking site|linking sites? url|domain|source domain|referring domain)$/);
  const targetI = idx(/^(target page|target url|target_url|url_to|linked page)$/);
  const anchorI = idx(/^(anchor|anchor text|link text)$/);
  const crawledI = idx(/^(last crawled|last crawl|last seen|date)$/);
  const countI = idx(/^(linking pages|incoming links|links|external links|backlinks|number of links)$/);
  const ownRoot = rootDomain(own);
  const out = []; let skipped = 0;
  const read = grid.length - 1;
  if (read > MAX_ROWS) return { kind: 'error', rows: [], read, skipped: read, error: `The file has ${read} rows; the import takes at most ${MAX_ROWS}.` };
  if (pageI >= 0) {
    for (const r of grid.slice(1)) {
      const u = asUrl(r[pageI]);
      const host = u ? hostOf(u) : '';
      if (!u || !host || (ownRoot && rootDomain(host) === ownRoot)) { skipped++; continue; }
      out.push({ kind: 'link', linkingUrl: u, linkingDomain: host, rootDomain: rootDomain(host), targetUrl: targetI >= 0 ? asUrl(r[targetI]) : null, anchor: anchorI >= 0 ? String(r[anchorI] || '').trim().slice(0, 255) || null : null, links: null, lastCrawled: crawledI >= 0 ? dateOf(r[crawledI]) : null });
    }
    return { kind: 'links', rows: out, read, skipped };
  }
  if (siteI >= 0) {
    for (const r of grid.slice(1)) {
      const raw = String(r[siteI] || '').trim();
      const host = hostOf(asUrl(raw) || '');
      if (!host || !host.includes('.') || (ownRoot && rootDomain(host) === ownRoot)) { skipped++; continue; }
      const n = countI >= 0 ? Number(String(r[countI] || '').replace(/[^\d]/g, '')) : NaN;
      out.push({ kind: 'site', linkingUrl: null, linkingDomain: host, rootDomain: rootDomain(host), targetUrl: null, anchor: null, links: Number.isFinite(n) && n > 0 ? n : null, lastCrawled: crawledI >= 0 ? dateOf(r[crawledI]) : null });
    }
    return { kind: 'sites', rows: out, read, skipped };
  }
  if (targetI >= 0) return { kind: 'targets', rows: [], read, skipped: read };
  return { kind: 'error', rows: [], read, skipped: read, error: 'No "Linking page" or "Site" column found. Export "Latest links" or "Top linking sites" from the Search Console Links report.' };
}

// ---------- ZIP (no dependency; bounds-checked, size-capped, CRC-checked) ----------
export function readZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('The ZIP is empty or cut short.');
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Not a ZIP file (no end-of-central-directory record).');
  const count = buf.readUInt16LE(eocd + 10);
  if (count > MAX_ZIP_ENTRIES) throw new Error(`The ZIP holds ${count} files; at most ${MAX_ZIP_ENTRIES} are read.`);
  let p = buf.readUInt32LE(eocd + 16);
  const out = []; let total = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('The ZIP directory is damaged.');
    const flags = buf.readUInt16LE(p + 8); const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16); const csize = buf.readUInt32LE(p + 20); const usize = buf.readUInt32LE(p + 24);
    const n = buf.readUInt16LE(p + 28); const extra = buf.readUInt16LE(p + 30); const comment = buf.readUInt16LE(p + 32);
    const localAt = buf.readUInt32LE(p + 42);
    if (p + 46 + n > buf.length) throw new Error('The ZIP directory is damaged.');
    const name = buf.toString('utf8', p + 46, p + 46 + n);
    p += 46 + n + extra + comment;
    if (name.endsWith('/')) continue;
    if (!/\.csv$/i.test(name)) { out.push({ name, skipped: 'not a CSV' }); continue; }
    if (flags & 1) throw new Error(`${name} is encrypted.`);
    if (method !== 0 && method !== 8) throw new Error(`${name} uses an unsupported compression method.`);
    total += usize;
    if (usize > MAX_UNZIPPED_BYTES || total > MAX_UNZIPPED_BYTES) throw new Error(`The ZIP unpacks to more than ${MAX_UNZIPPED_BYTES / 1e6} MB.`);
    if (localAt + 30 > buf.length || buf.readUInt32LE(localAt) !== 0x04034b50) throw new Error('The ZIP is damaged (local header missing).');
    const dataAt = localAt + 30 + buf.readUInt16LE(localAt + 26) + buf.readUInt16LE(localAt + 28);
    if (dataAt + csize > buf.length) throw new Error('The ZIP is cut short.');
    const body = buf.subarray(dataAt, dataAt + csize);
    let data;
    try { data = method === 8 ? zlib.inflateRawSync(body, { maxOutputLength: MAX_UNZIPPED_BYTES }) : Buffer.from(body); } catch { throw new Error(`${name} could not be unpacked.`); }
    if (data.length !== usize || crc32(data) !== crc) throw new Error(`${name} failed its checksum.`);
    out.push({ name: name.split('/').pop(), text: data.toString('utf8') });
  }
  return out;
}

// Turns one upload into parsed rows. upload: { filename, text } (CSV) or { filename, buffer } (ZIP or CSV bytes).
export function parseUpload({ filename = '', text = null, buffer = null } = {}, { own = '' } = {}) {
  const size = buffer ? buffer.length : Buffer.byteLength(String(text || ''), 'utf8');
  if (!size) return reject('Nothing was uploaded. Pick the Search Console Links CSV or the export ZIP.');
  if (size > MAX_UPLOAD_BYTES) return reject(`The upload is ${(size / 1e6).toFixed(2)} MB; the limit is ${MAX_UPLOAD_BYTES / 1e6} MB. Export "Latest links" alone, or split the file.`);
  const isZip = buffer && buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50;
  let files;
  if (isZip) {
    try { files = readZip(buffer); } catch (e) { return reject(e.message); }
  } else {
    const t = text != null ? String(text) : buffer.toString('utf8');
    if (/\u0000/.test(t)) return reject('That file is not a CSV or a ZIP.');
    files = [{ name: filename || 'upload.csv', text: t }];
  }
  const parsedFiles = []; const rows = []; let read = 0; let skipped = 0;
  for (const f of files) {
    if (f.skipped) { parsedFiles.push({ name: f.name, kind: 'skip', why: f.skipped }); continue; }
    if (/linking text|internal/i.test(f.name)) { parsedFiles.push({ name: f.name, kind: 'skip', why: /internal/i.test(f.name) ? 'internal links' : 'anchor text counts, no linking page' }); continue; }
    const p = parseGscCsv(f.text, { own });
    parsedFiles.push({ name: f.name, kind: p.kind, rows: p.rows.length, error: p.error });
    if (p.kind === 'error' && files.length === 1) return reject(p.error);
    read += p.read; skipped += p.skipped;
    rows.push(...p.rows);
  }
  if (!rows.length) return reject(parsedFiles.some((f) => f.kind === 'error') ? parsedFiles.find((f) => f.error).error : 'No linking pages or sites were found in the upload.');
  if (rows.length > MAX_ROWS) return reject(`The upload holds ${rows.length} links; the import takes at most ${MAX_ROWS}.`);
  return { ok: true, rows, read, skipped, files: parsedFiles };
}

// ---------- store ----------
// rows from parseUpload (or the Bing adapter, source 'bing'). Returns { stored, updated, batchId }.
export async function storeImport({ workspaceId, projectId, domain, source = 'gsc', filename = null, files = [], rows, read = 0, skipped = 0, userId = null }) {
  if (!workspaceId || !projectId) throw new Error('A project is needed to store imported links.');
  const batch = await q('INSERT INTO backlink_import_batches (workspace_id, project_id, source, filename, files, rows_read, rows_stored, skipped, imported_by) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)',
    [workspaceId, projectId, source, filename ? String(filename).slice(0, 190) : null, files.map((f) => f.name).join(', ').slice(0, 500) || null, read, skipped, userId]);
  const batchId = batch.insertId;
  // one row per linking page (or per site when only sites are known); later rows for the same key win
  const by = new Map();
  for (const r of rows) {
    const key = r.kind === 'link' ? `page:${linkKey(r.linkingUrl)}` : `domain:${r.rootDomain}`;
    const prev = by.get(key);
    by.set(key, prev ? { ...prev, ...Object.fromEntries(Object.entries(r).filter(([, v]) => v != null)) } : r);
  }
  const list = [...by.entries()];
  let affected = 0;
  for (let i = 0; i < list.length; i += 500) {
    const vals = list.slice(i, i + 500).map(([key, r]) => [workspaceId, projectId, domain, source, r.kind, r.linkingUrl ? r.linkingUrl.slice(0, 1024) : null, urlHash(key), r.linkingDomain.slice(0, 191), r.rootDomain.slice(0, 191), r.targetUrl ? r.targetUrl.slice(0, 1024) : null, r.anchor || null, r.links ?? null, r.lastCrawled || null, batchId]);
    const res = await q(`INSERT INTO backlink_imports (workspace_id, project_id, domain, source, kind, linking_url, url_hash, linking_domain, root_domain, target_url, anchor, links, last_crawled, batch_id) VALUES ?
      ON DUPLICATE KEY UPDATE target_url = COALESCE(VALUES(target_url), target_url), anchor = COALESCE(VALUES(anchor), anchor), links = COALESCE(VALUES(links), links),
        last_crawled = COALESCE(VALUES(last_crawled), last_crawled), batch_id = VALUES(batch_id), imported_at = NOW()`, [vals]);
    affected += res.affectedRows;
  }
  const stored = list.length;
  await q('UPDATE backlink_import_batches SET rows_stored = ? WHERE id = ?', [stored, batchId]);
  return { stored, batchId, affected };
}

// Every imported row for one project (the caller has already checked the project belongs to the workspace).
export async function importedRows(workspaceId, projectId, { source = null } = {}) {
  if (!workspaceId || !projectId) return [];
  const args = [workspaceId, projectId];
  let where = 'workspace_id = ? AND project_id = ?';
  if (source) { where += ' AND source = ?'; args.push(source); }
  const rows = await q(`SELECT source, kind, linking_url, linking_domain, root_domain, target_url, anchor, links, last_crawled, imported_at FROM backlink_imports WHERE ${where} ORDER BY root_domain, linking_url LIMIT 25000`, args);
  return rows.map((r) => ({ source: r.source, kind: r.kind, linkingUrl: r.linking_url, linkingDomain: r.linking_domain, rootDomain: r.root_domain, targetUrl: r.target_url, anchor: r.anchor, links: r.links == null ? null : Number(r.links), lastCrawled: r.last_crawled ? new Date(r.last_crawled).toISOString().slice(0, 10) : null, importedAt: r.imported_at }));
}

export async function importSummary(workspaceId, projectId) {
  if (!workspaceId || !projectId) return [];
  const rows = await q('SELECT source, COUNT(*) AS n, SUM(kind = "link") AS links, COUNT(DISTINCT root_domain) AS domains, MAX(imported_at) AS at FROM backlink_imports WHERE workspace_id = ? AND project_id = ? GROUP BY source', [workspaceId, projectId]);
  return rows.map((r) => ({ source: r.source, rows: Number(r.n), links: Number(r.links || 0), domains: Number(r.domains), importedAt: r.at }));
}

export async function lastBatch(workspaceId, projectId, source) {
  return one('SELECT * FROM backlink_import_batches WHERE workspace_id = ? AND project_id = ? AND source = ? ORDER BY id DESC LIMIT 1', [workspaceId, projectId, source]);
}

export async function clearImports(workspaceId, projectId, source) {
  const r = await q('DELETE FROM backlink_imports WHERE workspace_id = ? AND project_id = ? AND source = ?', [workspaceId, projectId, source]);
  return r.affectedRows;
}
