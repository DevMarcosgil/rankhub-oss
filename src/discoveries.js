// Discoveries log: docs/DISCOVERIES.md is the source of truth for the rows; the `discoveries`
// table mirrors it so the app can list, filter and edit a status. Rules:
//   - syncDiscoveries() upserts by ID at boot. The file's Status column lands in `status`;
//     `app_status` (set from the app) is never touched by a sync.
//   - setStatus() writes app_status (+ commit hash) and, outside production when the file is
//     writable, appends a `<!-- status D-xxx -> done (abc123) -->` note to the file.
//   - addDiscovery() allocates the next D-nnn, inserts the row and (local only) inserts a
//     markdown row after the last table row of the file. On Hostinger only the DB changes.
// The parser is pure; the file path is injectable (deps.file) so tests use a fixture copy.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { q, one } from './db.js';

export const deps = { file: path.join(config.root, 'docs', 'DISCOVERIES.md') };

export const KINDS = ['gap', 'data', 'insight', 'method', 'trap'];
export const STATUSES = ['open', 'building', 'done', 'parked', 'wontfix'];
export const TABS = ['all', 'open', 'building', 'done', 'parked'];
export const ID_RE = /^D-\d{3,}$/;

// Split a markdown table row on unescaped pipes; cells keep their inner text trimmed.
function cells(line) {
  const parts = line.split(/(?<!\\)\|/).map((s) => s.replace(/\\\|/g, '|').trim());
  if (parts.length && parts[0] === '') parts.shift();
  if (parts.length && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

/**
 * parseDiscoveries(markdown) -> [{ id, date, kind, discovery, source, action, status }]
 * Reads every row of the table whose header is `ID | Date | Kind | Discovery | Source | Action | Status`.
 * Rows are recognised by their first cell (D-nnn); header order is taken from the header line so a
 * reordered column still lands in the right field.
 */
export function parseDiscoveries(md) {
  const lines = String(md || '').split(/\r?\n/);
  let cols = null;
  const out = [];
  for (const line of lines) {
    if (!line.trim().startsWith('|')) continue;
    const c = cells(line);
    if (!cols) {
      if (c.map((x) => x.toLowerCase()).includes('id') && c.map((x) => x.toLowerCase()).includes('discovery')) cols = c.map((x) => x.toLowerCase());
      continue;
    }
    if (/^:?-+:?$/.test(c[0] || '')) continue; // separator row
    const row = {};
    cols.forEach((name, i) => { row[name] = c[i] ?? ''; });
    if (!ID_RE.test(row.id || '')) continue;
    out.push({
      id: row.id,
      date: /^\d{4}-\d{2}-\d{2}$/.test(row.date || '') ? row.date : null,
      kind: KINDS.includes(row.kind) ? row.kind : 'data',
      discovery: row.discovery || '',
      source: row.source || '',
      action: row.action || '',
      status: STATUSES.includes(row.status) ? row.status : 'open',
    });
  }
  return out;
}

export function nextId(ids) {
  let max = 0;
  for (const id of ids || []) {
    const m = /^D-(\d+)$/.exec(String(id || ''));
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `D-${String(max + 1).padStart(3, '0')}`;
}

export function fileWritable(file = deps.file) {
  if (process.env.NODE_ENV === 'production') return false;
  try { fs.accessSync(file, fs.constants.W_OK); return true; } catch { return false; }
}

// Upsert every file row by ID. Returns { parsed, upserted, file }.
export async function syncDiscoveries({ file = deps.file } = {}) {
  if (!fs.existsSync(file)) return { parsed: 0, upserted: 0, file, skipped: 'file missing' };
  const rows = parseDiscoveries(fs.readFileSync(file, 'utf8'));
  let upserted = 0;
  for (const r of rows) {
    const res = await q(
      `INSERT INTO discoveries (id, date, kind, discovery, source, action, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE date = VALUES(date), kind = VALUES(kind), discovery = VALUES(discovery), source = VALUES(source), action = VALUES(action), status = VALUES(status)`,
      [r.id, r.date, r.kind, r.discovery, r.source, r.action, r.status],
    );
    if (res.affectedRows) upserted++;
  }
  return { parsed: rows.length, upserted, file };
}

function dateStr(d) {
  if (!d) return null;
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  const s = String(d);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

function shape(r) {
  return { ...r, date: dateStr(r.date), effective: r.app_status || r.status, edited: !!r.app_status && r.app_status !== r.status };
}

// listDiscoveries({ kind, status, tab }) -> rows with `effective` = app_status ?? status.
export async function listDiscoveries({ kind = '', status = '', tab = 'all' } = {}) {
  const rows = (await q('SELECT * FROM discoveries ORDER BY CAST(SUBSTRING(id, 3) AS UNSIGNED)')).map(shape);
  return rows.filter((r) => (!kind || r.kind === kind) && (!status || r.effective === status) && (tab === 'all' || !tab || r.effective === tab));
}

export async function getDiscovery(id) {
  const r = await one('SELECT * FROM discoveries WHERE id = ?', [id]);
  return r ? shape(r) : null;
}

// Owner action: app_status (+ optional commit hash). Returns { ok, wroteFile }.
export async function setStatus(id, appStatus, commitHash = null, { file = deps.file } = {}) {
  if (!ID_RE.test(id) || !STATUSES.includes(appStatus)) return { ok: false, wroteFile: false };
  const hash = String(commitHash || '').trim().replace(/[^0-9a-f]/gi, '').slice(0, 64) || null;
  const r = await q('UPDATE discoveries SET app_status = ?, commit_hash = COALESCE(?, commit_hash) WHERE id = ?', [appStatus, hash, id]);
  if (!r.affectedRows) return { ok: false, wroteFile: false };
  let wroteFile = false;
  if (fileWritable(file)) {
    const note = `<!-- status ${id} -> ${appStatus}${hash ? ` (${hash})` : ''} · ${new Date().toISOString().slice(0, 10)} -->`;
    const cur = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, `${cur.replace(/\s*$/, '')}\n${note}\n`);
    wroteFile = true;
  }
  return { ok: true, wroteFile };
}

// Inserts a markdown row after the last `| D-nnn |` row so the table stays one table.
function insertTableRow(md, rowLine) {
  const lines = md.split(/\r?\n/);
  let last = -1;
  for (let i = 0; i < lines.length; i++) if (/^\|\s*D-\d+\s*\|/.test(lines[i])) last = i;
  if (last < 0) return `${md.replace(/\s*$/, '')}\n${rowLine}\n`;
  lines.splice(last + 1, 0, rowLine);
  return lines.join('\n');
}

const clean = (s, max) => String(s || '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim().slice(0, max);

// Allocates the next id (max of DB ids and file ids), inserts, and (local only) writes the file row.
export async function addDiscovery({ date = null, kind = 'data', discovery = '', source = '', action = '', status = 'open' } = {}, { file = deps.file } = {}) {
  const text = clean(discovery, 2000);
  if (!text) return { ok: false, error: 'discovery text is required' };
  const k = KINDS.includes(kind) ? kind : 'data';
  const st = STATUSES.includes(status) ? status : 'open';
  const d = dateStr(date) || new Date().toISOString().slice(0, 10);
  const ids = (await q('SELECT id FROM discoveries')).map((r) => r.id);
  if (fs.existsSync(file)) for (const r of parseDiscoveries(fs.readFileSync(file, 'utf8'))) ids.push(r.id);
  const id = nextId(ids);
  await q('INSERT INTO discoveries (id, date, kind, discovery, source, action, status) VALUES (?, ?, ?, ?, ?, ?, ?)', [id, d, k, text, clean(source, 255), clean(action, 2000), st]);
  let wroteFile = false;
  if (fileWritable(file)) {
    const row = `| ${id} | ${d} | ${k} | ${text} | ${clean(source, 255)} | ${clean(action, 2000)} | ${st} |`;
    fs.writeFileSync(file, insertTableRow(fs.readFileSync(file, 'utf8'), row));
    wroteFile = true;
  }
  return { ok: true, id, wroteFile };
}
