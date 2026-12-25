// City of Chicago Open Data. The service receives an exact company name and
// calendar month. Only group counts return. No keys, geocoding or detail calls.
export const PERMIT_CITIES = Object.freeze({ chicago: 'Chicago, IL' });
export const PERMIT_CAVEAT = 'Chicago permit counts depend on exact contractor names. Spelling changes, shared names or missing contractor roles can change the count. The city omits voided or revoked permits and may record a permit as ready before payment. The current month is incomplete. A permit does not prove completed work or sole responsibility. Map points represent whole community areas.';
const DATA = 'https://data.cityofchicago.org/resource/ydr8-5enu.json';
const SOURCE = 'https://data.cityofchicago.org/Buildings/Building-Permits/ydr8-5enu';
const LIMIT = 1001;
const MAX_BYTES = 128 * 1024;

// Community area number → public name, latitude, longitude. Computed from
// the city's igwz-8jzy MultiPolygons, rounded to 0.01°. No permit coordinates.
const AREAS = [
  ['Community area unavailable'],
  ['Rogers Park', 42.01, -87.67],
  ['West Ridge', 42.00, -87.70],
  ['Uptown', 41.97, -87.66],
  ['Lincoln Square', 41.98, -87.69],
  ['North Center', 41.95, -87.68],
  ['Lake View', 41.94, -87.66],
  ['Lincoln Park', 41.92, -87.65],
  ['Near North Side', 41.90, -87.63],
  ['Edison Park', 42.01, -87.81],
  ['Norwood Park', 41.99, -87.80],
  ['Jefferson Park', 41.98, -87.77],
  ['Forest Glen', 41.99, -87.76],
  ['North Park', 41.98, -87.72],
  ['Albany Park', 41.97, -87.72],
  ['Portage Park', 41.95, -87.76],
  ['Irving Park', 41.95, -87.72],
  ['Dunning', 41.95, -87.81],
  ['Montclare', 41.93, -87.80],
  ['Belmont Cragin', 41.93, -87.77],
  ['Hermosa', 41.92, -87.73],
  ['Avondale', 41.94, -87.71],
  ['Logan Square', 41.92, -87.70],
  ['Humboldt Park', 41.90, -87.72],
  ['West Town', 41.90, -87.68],
  ['Austin', 41.89, -87.76],
  ['West Garfield Park', 41.88, -87.73],
  ['East Garfield Park', 41.88, -87.71],
  ['Near West Side', 41.87, -87.66],
  ['North Lawndale', 41.86, -87.72],
  ['South Lawndale', 41.84, -87.71],
  ['Lower West Side', 41.85, -87.67],
  ['Loop', 41.88, -87.63],
  ['Near South Side', 41.86, -87.62],
  ['Armour Square', 41.84, -87.63],
  ['Douglas', 41.84, -87.62],
  ['Oakland', 41.82, -87.60],
  ['Fuller Park', 41.81, -87.63],
  ['Grand Boulevard', 41.81, -87.62],
  ['Kenwood', 41.81, -87.60],
  ['Washington Park', 41.79, -87.62],
  ['Hyde Park', 41.79, -87.59],
  ['Woodlawn', 41.78, -87.59],
  ['South Shore', 41.76, -87.57],
  ['Chatham', 41.74, -87.62],
  ['Avalon Park', 41.74, -87.59],
  ['South Chicago', 41.74, -87.55],
  ['Burnside', 41.73, -87.60],
  ['Calumet Heights', 41.73, -87.57],
  ['Roseland', 41.71, -87.62],
  ['Pullman', 41.71, -87.60],
  ['South Deering', 41.69, -87.57],
  ['East Side', 41.71, -87.53],
  ['West Pullman', 41.67, -87.64],
  ['Riverdale', 41.66, -87.60],
  ['Hegewisch', 41.66, -87.55],
  ['Garfield Ridge', 41.80, -87.76],
  ['Archer Heights', 41.81, -87.73],
  ['Brighton Park', 41.82, -87.70],
  ['McKinley Park', 41.83, -87.67],
  ['Bridgeport', 41.84, -87.65],
  ['New City', 41.81, -87.66],
  ['West Elsdon', 41.79, -87.72],
  ['Gage Park', 41.80, -87.70],
  ['Clearing', 41.78, -87.77],
  ['West Lawn', 41.77, -87.73],
  ['Chicago Lawn', 41.77, -87.70],
  ['West Englewood', 41.78, -87.67],
  ['Englewood', 41.78, -87.64],
  ['Greater Grand Crossing', 41.76, -87.62],
  ['Ashburn', 41.75, -87.71],
  ['Auburn Gresham', 41.74, -87.66],
  ['Beverly', 41.71, -87.68],
  ['Washington Heights', 41.72, -87.65],
  ['Mount Greenwood', 41.69, -87.71],
  ['Morgan Park', 41.69, -87.67],
  ['O’Hare', 41.98, -87.89],
  ['Edgewater', 41.99, -87.66],
];

// Fixed labels keep unexpected text out of public-facing copy and exports.
// A new permit type requires a deliberate mapping before publishing totals.
const TYPES = new Map([
  ['EXPRESS PERMIT PROGRAM', 'Express permit program'],
  ['EASY PERMIT PROCESS', 'Easy permit process'],
  ['RENOVATION/ALTERATION', 'Renovation or alteration'],
  ['SIGNS', 'Signs'],
  ['NEW CONSTRUCTION', 'New construction'],
  ['ELEVATOR EQUIPMENT', 'Elevator equipment'],
  ['WRECKING/DEMOLITION', 'Wrecking or demolition'],
  ['SCAFFOLDING', 'Scaffolding'],
  ['REINSTATE REVOKED PMT', 'Permit reinstatement'],
  ['PORCH CONSTRUCTION', 'Porch construction'],
  ['FOR EXTENSION OF PMT', 'Permit extension'],
]);

function reject(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode, crm: true });
}
const invalidResponse = () => reject(502, 'Chicago returned incomplete or unexpected permit data. No counts were imported.');
const unavailable = () => reject(503, 'Chicago permit data is temporarily unavailable. Try again later.');

function query(input, today) {
  const { city, company, month } = input || {};
  if (city !== 'chicago') reject(400, 'Choose Chicago, IL for public permit counts.');
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month < '2006-01' || month > today.slice(0,7)) {
    reject(400, 'Choose a month from January 2006 through the current month.');
  }
  // Company-only search. Wildcards and controls are rejected, and an
  // apostrophe is escaped as a SoQL string literal before URL encoding.
  if (typeof company === 'string' && company.length > 120) reject(400, 'Use a business name of 120 characters or fewer.');
  const name = typeof company === 'string' ? company.trim().toUpperCase() : '';
  if (!/^[\p{L}\d][\p{L}\p{M}\d .,'’&()-]+$/u.test(name) || /[\u0000-\u001f\u007f]/.test(company) ||
      !/[ ,](?:L\.?L\.?C|P\.?L\.?L\.?C|L\.?L\.?P|L\.?P|INC|INCORPORATED|CORP|CORPORATION|LTD|LIMITED|COMPANY|CO)\.?$/.test(name)) {
    reject(400, 'Enter the exact registered business name including its legal suffix, such as LLC or Inc.');
  }
  const literal = name.replaceAll("'", "''");
  const next = new Date(month + '-01T00:00:00Z');
  next.setUTCMonth(next.getUTCMonth() + 1);
  const end = next.toISOString().slice(0,10);
  // Each role check is paired with its own name. OR counts a permit once
  // even when one company appears under several trades. The local city dates
  // lack a timezone, so use a half-open range with no UTC offset.
  const roles = Array.from({ length: 15 }, (_, index) => {
    const slot = 'contact_' + (index + 1);
    return `((${slot}_type like 'CONTRACTOR-%' OR ${slot}_type like '% CONTRACTOR') AND ${slot}_type not like '%OWNER%' AND upper(${slot}_name) = '${literal}')`;
  });
  const url = new URL(DATA);
  url.search = new URLSearchParams({
    $select: 'permit_type,community_area,count(*) AS n',
    $where: `issue_date >= '${month}-01T00:00:00' AND issue_date < '${end}T00:00:00' AND (${roles.join(' OR ')})`,
    $group: 'permit_type,community_area',
    $order: 'community_area,permit_type',
    $limit: String(LIMIT),
  });
  if (name.length > 120 || url.href.length > 7600) reject(400, 'This company name exceeds the city query limit.');
  return { url, month };
}

async function request(url) {
  let response;
  try {
    response = await fetch(url, {
      headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10000),
      redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
    });
  } catch { unavailable(); }
  if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 429 || response.status >= 500) unavailable();
    invalidResponse();
  }
  let bytes = 0;
  const chunks = [];
  try {
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > MAX_BYTES) invalidResponse();
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch { invalidResponse(); }
}

export async function fetchPermitEvidence(input) {
  const observedOn = new Date().toISOString().slice(0,10);
  const { url, month } = query(input, observedOn);
  const rows = await request(url);
  if (!Array.isArray(rows) || rows.length >= LIMIT) invalidResponse();
  const grouped = new Map();
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Object.keys(row).some(k => !['community_area','permit_type','n'].includes(k))) invalidResponse();
    const raw = row.community_area;
    if (raw != null && (!['string','number'].includes(typeof raw) || !/^(?:0|[1-9]\d?)$/.test(String(raw)))) invalidResponse();
    const area = Number(raw ?? 0);
    const type = typeof row.permit_type === 'string' && TYPES.get(row.permit_type.replace(/^PERMIT [-–] /, ''));
    if (!AREAS[area] || !type || !['string','number'].includes(typeof row.n) || !/^[1-9]\d{0,8}$/.test(String(row.n))) invalidResponse();
    const identity = (raw ?? 'absent') + '/' + type;
    if (seen.has(identity)) invalidResponse();
    seen.add(identity);
    // Some historical records use 0 and some omit the community area.
    const key = area + '/' + type;
    const prior = grouped.get(key);
    grouped.set(key, { area, type, count: Number(row.n) + (prior?.count || 0) });
  }
  return [...grouped.values()].map(({ area, type, count }) => {
    const [zone, lat, lon] = AREAS[area];
    return {
      kind: 'permits', label: month + ' · ' + type, value: count + (count === 1 ? ' permit' : ' permits'),
      source: 'City of Chicago · Building Permits', url: SOURCE, observedOn, zone, count,
      ...(area ? { lat, lon } : {}),
    };
  });
}
