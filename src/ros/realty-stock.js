// Accept only ACS five-year B25001 counts. No Census API credential, network or row-level data.
import { parseCsv } from '../util/csv.js';
import { fail } from '../crm/store.js';
import { centroid, utcToday } from './realty-import.js';

const supported = new Set(['GEO_ID', 'NAME', 'ZCTA', 'zip code tabulation area', 'B25001_001E', 'B25001_001M',
  'B25001_001EA', 'B25001_001MA', 'AreaLatitude', 'AreaLongitude']);
export const stockHeader = 'ZCTA,B25001_001E,B25001_001M,AreaLatitude,AreaLongitude';
function parseStock(body) {
  if (body.boundary !== '1') fail(400, 'Check the area boundaries before using a Census estimate.');
  const vintage = String(body.vintage || '');
  if (!/^20\d{2}$/.test(vintage) || Number(vintage) < 2011 || vintage >= utcToday().slice(0, 4)) fail(400, 'Choose a published five-year ACS end year from 2011 onward.');
  if (typeof body.csv !== 'string' || Buffer.byteLength(body.csv) > 150000) fail(400, 'Use up to 150,000 bytes of ACS data.');
  const raw = body.csv.replace(/^\ufeff/, '').trim();
  let parsed;
  try { parsed = raw.startsWith('[') ? JSON.parse(raw) : parseCsv(raw, { maxBytes: 150000, strictQuotes: true }); }
  catch { fail(400, 'Check the Census CSV or API result format.'); }
  if (!Array.isArray(parsed) || !parsed.every(r => Array.isArray(r) && r.every(cell => typeof cell === 'string' || cell === null))) fail(400, 'Use a table with headings and text values.');
  const [header, ...records] = parsed;
  if (!header || !header.includes('B25001_001E') || header.some(k => !supported.has(k)) ||
    new Set(header).size !== header.length || !['GEO_ID', 'ZCTA', 'zip code tabulation area'].some(k => header.includes(k))) fail(400, 'Include a ZCTA identifier and B25001_001E. Use the Census table or sample header.');
  if (header.includes('GEO_ID') && records[0]?.[header.indexOf('GEO_ID')] === 'Geography') records.shift();
  if (!records.length || records.length > 500) fail(400, 'Include 1–500 Census areas in one import.');
  const seen = new Set();
  const rows = records.map((cells, i) => {
    const label = 'Census row ' + (i + 2) + ' · ';
    if (cells.length !== header.length) fail(400, label + 'check the column count.');
    const r = Object.fromEntries(header.map((key, j) => [key, (cells[j] || '').trim()]));
    const codes = [];
    if ('GEO_ID' in r) codes.push(/^860(?:Z200|0000)US(\d{5})$/.exec(r.GEO_ID)?.[1]);
    if ('NAME' in r) codes.push(/^ZCTA5\s+(\d{5})$/i.exec(r.NAME)?.[1]);
    if ('ZCTA' in r) codes.push(r.ZCTA);
    if ('zip code tabulation area' in r) codes.push(r['zip code tabulation area']);
    const code = codes[0];
    if (!/^\d{5}$/.test(code) || codes.some(k => k !== code) || seen.has(code)) fail(400, label + 'use one consistent five-digit ZCTA per row. Keep leading zeros.');
    seen.add(code);
    if (!/^[1-9]\d{0,7}$/.test(r.B25001_001E)) fail(400, label + 'enter a positive housing unit estimate.');
    if (r.B25001_001M && !/^\d{1,8}$/.test(r.B25001_001M)) fail(400, label + 'use a non-negative margin of error or leave it blank if unavailable.');
    const lat = centroid(r.AreaLatitude, 90, label + 'AreaLatitude');
    const lon = centroid(r.AreaLongitude, 180, label + 'AreaLongitude');
    if ((lat == null) !== (lon == null)) fail(400, label + 'use both area coordinates or neither.');
    return [code, Number(vintage), Number(r.B25001_001E), r.B25001_001M ? Number(r.B25001_001M) : null, lat, lon];
  });
  return rows;
}

export async function saveStock(db, scope, body) {
  const ids = [scope.workspaceId, scope.projectId];
  const rows = parseStock(body);
  const names = await db.all('SELECT DISTINCT area_name FROM ros_realty_observations WHERE workspace_id=? AND project_id=?', ids);
  const areas = new Set(names.map(r => r.area_name));
  if (rows.some(([code]) => !areas.has(code))) fail(400, 'Remove Census areas that do not match a five-digit ZIP in this business.');
  await db.run(`INSERT INTO ros_realty_stock
    (workspace_id,project_id,zcta,vintage,housing_units,moe,area_lat,area_lon,confirmed_by,confirmed_at) VALUES ?
    ON DUPLICATE KEY UPDATE housing_units=VALUES(housing_units),moe=VALUES(moe),area_lat=VALUES(area_lat),
    area_lon=VALUES(area_lon),confirmed_by=VALUES(confirmed_by),confirmed_at=VALUES(confirmed_at)`,
    [rows.map(row => [...ids, ...row, scope.userId, new Date()])]);
  return rows.length;
}

export async function readStock(db, scope, month) {
  const rows = await db.all(`SELECT zcta,vintage,housing_units,moe,area_lat,area_lon,confirmed_at
    FROM ros_realty_stock WHERE workspace_id=? AND project_id=? AND vintage<=? ORDER BY vintage`,
    [scope.workspaceId, scope.projectId, Number(month.slice(0, 4))]);
  return new Map(rows.map(r => [r.zcta, {
    vintage: r.vintage, units: r.housing_units, moe: r.moe,
    lat: r.area_lat == null ? null : Number(r.area_lat), lon: r.area_lon == null ? null : Number(r.area_lon),
    confirmedAt: r.confirmed_at.toISOString(), url: 'https://api.census.gov/data/' + r.vintage + '/acs/acs5/groups/B25001.html'
  }]));
}
