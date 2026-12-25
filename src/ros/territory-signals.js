// Pure projection of map_rank_runs. The caller scopes input to one business.
// The native grid reader samples up to 7x7 points, six decimal places and
// twenty results per point. Older snapshots only retain the top three.
const MAX_RUNS = 500;
const MAX_CELLS = 49;
const MAX_RESULTS = 20;
const MAP_ID = Symbol('map listing identity');
const clean = value => typeof value === 'string' ? value.trim().replace(/\s+/gu, ' ') : '';
const fold = value => clean(value).normalize('NFC').toLowerCase();
const compare = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const validPosition = n => Number.isInteger(n) && n >= 1 && n <= MAX_RESULTS;

function parse(raw) {
  if (typeof raw === 'object' && raw !== null) return raw;
  if (typeof raw !== 'string' || raw.length > 2_000_000) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

// mysql2 normally returns a UTC Date. Also accept its SQL string form
// and ISO timestamps, without relying on the server's local time zone.
function timestamp(value) {
  if (value instanceof Date) return value.getTime();
  const text = clean(value);
  const match = /^(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d:\d\d(?:\.\d{1,6})?)(Z|[+-]\d\d:\d\d)?)?$/.exec(text);
  if (!match) return NaN;
  const [,day,time = '00:00:00',zone = 'Z'] = match;
  const date = new Date(day + 'T00:00:00Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0,10) !== day || time.startsWith('24:')) return NaN;
  return Date.parse(day + 'T' + time + zone);
}

function coordinate(value, limit) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(value))) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || Math.abs(n) > limit) return null;
  return Number(n.toFixed(6)) || 0;
}

// Do not carry a result URL, credentials or provider response fields into a
// map. A missing or unparseable domain does not invalidate a named listing.
function hostname(value) {
  const text = clean(value);
  if (!text || /[@\s\\]/.test(text)) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : 'https://' + text);
    const name = url.hostname.replace(/^www\./, '').replace(/\.$/, '');
    return /^(?:[a-z0-9-]+\.)+[a-z0-9-]{2,63}$/.test(name) ? name : null;
  } catch { return null; }
}

function identity(row) {
  return row[MAP_ID] ?? JSON.stringify([fold(row.name), row.domain || '']);
}

function listing(raw) {
  const position = raw?.rank;
  if (!validPosition(position)) return null;
  const domain = hostname(raw.domain);
  const name = clean(raw.title).slice(0,191) || domain;
  if (!name) return null;
  const rival = {name,position,domain};
  // Branches can share both a domain and a trading name. Keep CID only
  // for in-memory grouping. No identifier is exported in the public JSON.
  const cid = Number.isSafeInteger(raw.cid) ? String(raw.cid) : clean(raw.cid);
  if (cid && cid.length <= 128) Object.defineProperty(rival, MAP_ID, { value:'cid:' + cid });
  return rival;
}

function measure(cell, diagnostics) {
  if (!cell || typeof cell !== 'object') { diagnostics.invalid++; return null; }
  const note = clean(cell.note);
  if (/^no results(?:\s+\(40102\))?$/i.test(note) && !cell.error) { diagnostics.empty++; return null; }
  if (cell.error || note || cell.failed || cell.status === 'failed') { diagnostics.failed++; return null; }
  const lat = coordinate(cell.lat,90);
  const lon = coordinate(cell.lon,180);
  const ours = cell.position ?? null;
  if (lat === null || lon === null || (ours !== null && !validPosition(ours))) {
    diagnostics.invalid++;
    return null;
  }
  const full = Array.isArray(cell.results) && cell.results.length > 0;
  const entries = full ? cell.results : Array.isArray(cell.top) ? cell.top : [];
  const depth = full ? MAX_RESULTS : 3;
  if (entries.length > depth) diagnostics.truncated += entries.length - depth;
  const candidates = entries.slice(0,depth).map(listing).filter(r => r && r.position <= depth)
    .sort((a,b) => a.position - b.position);
  // The stored position was matched by CID, domain or business name by
  // runGrid. Exclude that listing even if the same CID occurs again.
  const owner = candidates.find(r => r.position === ours);
  const byBusiness = new Map();
  for (const rival of candidates) {
    const key = identity(rival);
    if (rival.position === ours || (owner && key === identity(owner)) || byBusiness.has(key)) continue;
    byBusiness.set(key,rival);
  }
  if (ours === null && !byBusiness.size) {
    if (entries.length || (!Array.isArray(cell.top) && !Array.isArray(cell.results))) diagnostics.invalid++;
    else diagnostics.empty++;
    return null;
  }
  return {lat,lon,ours,rivals:[...byBusiness.values()]};
}

/**
 * Newest usable measurement per UTC month, case-insensitive keyword and
 * sampled location. A failed retry does not replace good evidence. Null
 * ours means other listings were observed but the owner was absent.
 * Pass a fresh optional diagnostics object to inspect omissions. Counts
 * of truncated records include excess runs, cells and result entries.
 */
export function normalizeRuns(runs, diagnostics = {}) {
  Object.assign(diagnostics,{failed:0,empty:0,invalid:0,superseded:0,truncated:0});
  if (!Array.isArray(runs)) return [];
  const projects = new Set();
  const candidates = [];
  for (const row of runs) {
    if (row?.project_id != null) projects.add(String(row.project_id));
    if (projects.size > 1) throw new RangeError('Map rank runs must belong to one project');
    const at = timestamp(row?.run_at ?? parse(row?.grid)?.runAt);
    if (!Number.isFinite(at)) { diagnostics.invalid++; continue; }
    candidates.push({row,at,id:Number(row.id) || 0});
  }
  candidates.sort((a,b) => b.at - a.at || b.id - a.id);
  diagnostics.truncated += Math.max(0,candidates.length - MAX_RUNS);
  const seen = new Set();
  const observations = [];
  for (const {row,at} of candidates.slice(0,MAX_RUNS)) {
    const grid = parse(row.grid);
    const keyword = clean(row.keyword) || clean(grid?.keyword);
    if (!keyword || keyword.length > 255 || !Array.isArray(grid?.cells) || !grid.cells.length) {
      diagnostics.invalid++;
      continue;
    }
    const day = new Date(at).toISOString().slice(0,10);
    const month = day.slice(0,7);
    diagnostics.truncated += Math.max(0,grid.cells.length - MAX_CELLS);
    for (const cell of grid.cells.slice(0,MAX_CELLS)) {
      const point = measure(cell,diagnostics);
      if (!point) continue;
      const key = JSON.stringify([point.lat,point.lon,month,fold(keyword)]);
      if (seen.has(key)) { diagnostics.superseded++; continue; }
      seen.add(key);
      observations.push({...point,keyword,day,month});
    }
  }
  return observations;
}

/**
 * Counts over the supplied measurements. Filter by month before calling
 * for a single-month comparison. Overlap counts appearances at the same
 * sampled search and point. Ahead includes a measured owner absence.
 * Summarize normalized objects before JSON serialization to retain distinct
 * listing IDs. Older grids can undercount rivals outside the top three.
 */
export function summarizeSignals(observations) {
  const points = new Set();
  const keywords = new Set();
  const counts = new Map();
  let first = 0, top3 = 0, measurements = 0, latest = null;
  for (const row of observations || []) {
    if (!row || !Array.isArray(row.rivals)) continue;
    measurements++;
    points.add(row.lat + ',' + row.lon);
    keywords.add(fold(row.keyword));
    if (row.ours === 1) first++;
    if (validPosition(row.ours) && row.ours <= 3) top3++;
    if (!latest || row.day > latest) latest = row.day;
    const seen = new Set();
    for (const rival of row.rivals) {
      if (!validPosition(rival?.position) || rival.position === row.ours) continue;
      const key = identity(rival);
      if (seen.has(key)) continue;
      seen.add(key);
      const saved = counts.get(key) || {name:rival.name,domain:rival.domain,first:0,top3:0,overlap:0,ahead:0};
      if (rival.position === 1) saved.first++;
      if (rival.position <= 3) saved.top3++;
      if (row.ours === null || rival.position < row.ours) saved.ahead++;
      saved.overlap++;
      counts.set(key,saved);
    }
  }
  const rivals = [...counts.values()].sort((a,b) =>
    b.first - a.first || b.top3 - a.top3 || b.ahead - a.ahead || b.overlap - a.overlap ||
    compare(a.name,b.name) || compare(a.domain || '',b.domain || ''));
  return {
    points:points.size, measurements, first, top3, bestRival:rivals[0]?.name ?? null,
    rivals, keywords:keywords.size, latest,
  };
}
