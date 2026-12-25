// DataForSEO locations list, cached in dfs_locations (lane S2, spec row #9). The vendor's list is free ("Your account will
// not be charged for using this API", docs.dataforseo.com/v3/serp/google/locations, read 2026-10-17), but it is ~60,000 US rows,
// so it is loaded on an explicit Refresh (or from the published CSV with scripts/import-dfs-locations.mjs), kept in the
// database, and searched here at $0. Codes are never guessed: a code reaches Position Tracking only from this table, from
// src/data/locations.js (read from the same vendor lists), or from the project itself.
import { q, one } from '../db.js';
import { getFree } from './dataforseo.js';
import { LOCATIONS, TOWN_LOCATIONS } from './locations.js';
import { locLabel } from '../engines/ranktrack.js';

export const LIST_PATHS = { google: 'serp/google/locations', bing: 'serp/bing/locations' };
export const PICKER_TYPES = ['City', 'County', 'Postal Code', 'Neighborhood', 'State', 'University', 'National Park', 'Congressional District', 'Country'];
const TYPE_ORDER = ['City', 'County', 'Neighborhood', 'Postal Code', 'State', 'University', 'National Park', 'Congressional District', 'Country'];

// API result rows -> normalized rows. The API and the CSV use the same field names.
export function normalizeRows(rows) {
  const out = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r) continue;
    const code = Number(r.location_code);
    const name = String(r.location_name || '').trim();
    if (!Number.isInteger(code) || code <= 0 || !name) continue;
    const parent = Number(r.location_code_parent);
    out.push({ code, name: name.slice(0, 255), parent: Number.isInteger(parent) && parent > 0 ? parent : null, iso: String(r.country_iso_code || '').slice(0, 4) || null, type: String(r.location_type || '').slice(0, 32) || null });
  }
  return out;
}

// CSV (cdn.dataforseo.com/v3/locations/locations_serp_google_YYYY_MM_DD.csv): location_code,location_name,
// location_code_parent,country_iso_code,location_type. Names with commas are double-quoted.
export function parseLocationsCsv(text) {
  const lines = String(text || '').split(/\r?\n/).filter(Boolean);
  const head = lines.shift()?.split(',').map((h) => h.trim()) || [];
  const idx = (n) => head.indexOf(n);
  const need = ['location_code', 'location_name', 'location_code_parent', 'country_iso_code', 'location_type'];
  if (need.some((n) => idx(n) < 0)) throw new Error(`Not a DataForSEO locations CSV (header: ${head.join(',')})`);
  const rows = [];
  for (const line of lines) {
    const cells = [];
    let cur = ''; let inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQ) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') inQ = false; else cur += ch; }
      else if (ch === '"') inQ = true;
      else if (ch === ',') { cells.push(cur); cur = ''; }
      else cur += ch;
    }
    cells.push(cur);
    rows.push(Object.fromEntries(need.map((n) => [n, cells[idx(n)]])));
  }
  return normalizeRows(rows);
}

export async function saveRows(engine, rows, { chunk = 500 } = {}) {
  let n = 0;
  for (let i = 0; i < rows.length; i += chunk) {
    const part = rows.slice(i, i + chunk);
    await q(
      `INSERT INTO dfs_locations (engine, location_code, location_name, location_code_parent, country_iso_code, location_type, fetched_at) VALUES ${part.map(() => '(?, ?, ?, ?, ?, ?, NOW())').join(',')}
       ON DUPLICATE KEY UPDATE location_name = VALUES(location_name), location_code_parent = VALUES(location_code_parent), country_iso_code = VALUES(country_iso_code), location_type = VALUES(location_type), fetched_at = VALUES(fetched_at)`,
      part.flatMap((r) => [engine, r.code, r.name, r.parent, r.iso, r.type]),
    );
    n += part.length;
  }
  return n;
}

// Free GET of one country's list (default US) into the cache. `http` is the test seam of getFree.
export async function refreshLocations({ engine = 'google', country = 'us', http } = {}) {
  const base = LIST_PATHS[engine];
  if (!base) throw new Error(`unknown engine ${engine}`);
  const iso = String(country || 'us').toLowerCase();
  if (!/^[a-z]{2}$/.test(iso)) throw new Error('country must be a two-letter ISO code');
  const res = await getFree(`${base}/${iso}`, { http });
  const rows = normalizeRows(res.result);
  if (!rows.length) throw new Error('The vendor returned no locations.');
  const saved = await saveRows(engine, rows);
  return { engine, country: iso.toUpperCase(), saved, fetchedAt: res.fetchedAt };
}

export async function listStatus(engine = 'google', country = 'US') {
  const r = await one('SELECT COUNT(*) AS n, MAX(fetched_at) AS at FROM dfs_locations WHERE engine = ? AND country_iso_code = ?', [engine, country]).catch(() => null);
  return { count: Number(r?.n || 0), fetchedAt: r?.at || null };
}

const typeRank = (t) => { const i = TYPE_ORDER.indexOf(t); return i < 0 ? 99 : i; };
const builtIn = () => [...LOCATIONS, ...TOWN_LOCATIONS].map((l) => ({ code: l.code, name: l.name, short: l.short, type: l.type, parent: null, iso: 'US', builtIn: true }));

// Search for the picker. Uses the cached vendor list when it has been loaded; otherwise the built-in verified list
// (the 7 project locations and the named Kentucky towns/counties), so the picker is never empty.
export async function searchLocations(term, { engine = 'google', country = 'US', types = null, limit = 25 } = {}) {
  const t = String(term || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  if (t.length < 2) return { rows: [], source: 'none', note: 'Type at least two letters.' };
  const lim = Math.max(1, Math.min(100, Number(limit) || 25));
  const typeList = (types || []).filter((x) => PICKER_TYPES.includes(x));
  const status = await listStatus(engine, country);
  if (!status.count) {
    const needle = t.toLowerCase();
    const rows = builtIn().filter((l) => l.name.toLowerCase().includes(needle) && (!typeList.length || typeList.includes(l.type))).sort((a, b) => typeRank(a.type) - typeRank(b.type) || a.name.localeCompare(b.name)).slice(0, lim);
    return { rows, source: 'built-in', note: 'Showing the built-in verified list. Load the full DataForSEO list (free) for ZIP codes, neighborhoods and other states.' };
  }
  const like = `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const prefix = `${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const rows = await q(
    `SELECT location_code AS code, location_name AS name, location_type AS type, location_code_parent AS parent, country_iso_code AS iso FROM dfs_locations
      WHERE engine = ? AND country_iso_code = ? AND location_name LIKE ?${typeList.length ? ` AND location_type IN (${typeList.map(() => '?').join(',')})` : ''}
      ORDER BY (location_name LIKE ?) DESC, FIELD(location_type, 'City', 'County', 'Neighborhood', 'Postal Code', 'State', 'University', 'National Park', 'Congressional District', 'Country'), location_name LIMIT ${lim}`,
    [engine, country, like, ...typeList, prefix],
  );
  return { rows: rows.map((r) => ({ ...r, code: Number(r.code) })), source: 'DataForSEO list', fetchedAt: status.fetchedAt, note: null };
}

// Verified name of a code: built-in list first, then the cache. Unknown codes are null (never invented).
export async function resolveLocation(code, { engine = 'google' } = {}) {
  const n = Number(code);
  const b = builtIn().find((l) => l.code === n);
  if (b) return { code: n, name: b.name, type: b.type };
  const r = await one('SELECT location_code AS code, location_name AS name, location_type AS type FROM dfs_locations WHERE engine = ? AND location_code = ?', [engine, n]).catch(() => null);
  return r ? { code: Number(r.code), name: r.name, type: r.type } : null;
}

// "Berea,Kentucky,United States" -> "Berea KY"; "40475,Kentucky,United States" -> "ZIP 40475"; a country or a state keeps its name.
export function shortName(name) {
  const parts = String(name || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return '';
  if (parts.length >= 3) return locLabel(name) || parts[0];
  return parts[0];
}

export async function labelsFor(codes) {
  const out = new Map();
  const need = [];
  for (const c of [...new Set((codes || []).map(Number).filter(Boolean))]) {
    const b = builtIn().find((l) => l.code === c);
    if (b) out.set(c, b.short || shortName(b.name)); else need.push(c);
  }
  if (need.length) {
    const rows = await q(`SELECT location_code AS code, location_name AS name FROM dfs_locations WHERE engine = 'google' AND location_code IN (${need.map(() => '?').join(',')})`, need).catch(() => []);
    for (const r of rows) out.set(Number(r.code), shortName(r.name));
  }
  return out;
}
