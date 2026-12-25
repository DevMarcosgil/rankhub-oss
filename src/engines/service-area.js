// Service-area factor (D-413, Batch Q b). A keyword that names a city outside the project's service area
// ("homes for sale in louisville ky" for a Richmond/Lexington brokerage) is down-weighted in the opportunity
// score instead of ranking near the top. The area is the project's own cities: settings.service_areas.cities,
// else the built-in market list (engines/keywords.js localModifiers), plus the project's saved local markets
// (project_markets) and its location name. A keyword naming no known city is treated as in-area (factor 1).
// $0: string matching only, no API.
import { localModifiers } from './keywords.js';
import { locationByCode } from '../data/locations.js';

export const OUT_OF_AREA_FACTOR = 0.1;

// Kentucky places plus the large regional metros a KY keyword list tends to pick up. Ambiguous ordinary words
// (hazard, union, liberty, independence) are left out on purpose so "roof hazard" is never read as a city.
export const KNOWN_CITIES = [
  'louisville', 'lexington', 'bowling green', 'owensboro', 'covington', 'richmond', 'georgetown', 'florence',
  'elizabethtown', 'nicholasville', 'hopkinsville', 'frankfort', 'henderson', 'jeffersontown', 'paducah',
  'radcliff', 'ashland', 'madisonville', 'murray', 'erlanger', 'winchester', 'st matthews', 'danville',
  'fort thomas', 'newport', 'shively', 'shelbyville', 'berea', 'glasgow', 'bardstown', 'shepherdsville',
  'somerset', 'lyndon', 'lawrenceburg', 'middlesborough', 'middlesboro', 'mayfield', 'mount washington',
  'campbellsville', 'versailles', 'paris', 'harrodsburg', 'corbin', 'london', 'pikeville', 'morehead',
  'mount sterling', 'mt sterling', 'cynthiana', 'maysville', 'lancaster', 'stanford', 'irvine', 'beattyville',
  'mount vernon', 'mt vernon', 'mckee', 'booneville', 'jackson', 'stanton', 'clay city', 'williamsburg',
  'barbourville', 'manchester', 'prestonsburg', 'paintsville', 'whitesburg', 'harlan', 'columbia',
  'russellville', 'franklin', 'princeton', 'leitchfield', 'brandenburg', 'carrollton', 'la grange',
  'lagrange', 'crestwood', 'independence ky', 'burlington', 'hebron', 'union ky',
  'wilmore', 'midway', 'sadieville', 'stamping ground', 'perryville', 'junction city', 'liberty ky',
  'cincinnati', 'nashville', 'knoxville', 'indianapolis', 'evansville', 'huntington', 'charleston',
  'columbus', 'chicago', 'atlanta',
];

const bare = (c) => String(c || '').toLowerCase().replace(/,.*$/, '').replace(/\b(ky|kentucky|united states)\b/g, ' ').replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim();
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// In-area city names (lowercase, no state) for a project. markets = location codes from project_markets.
export function serviceAreaOf(project, { markets = [] } = {}) {
  const set = new Set();
  for (const c of localModifiers(project).cities) { const b = bare(c); if (b) set.add(b); }
  for (const code of markets) {
    const l = locationByCode(code);
    if (l && l.type === 'City') set.add(bare(l.name));
  }
  if (project?.location_name) { const b = bare(project.location_name); if (b && KNOWN_CITIES.includes(b)) set.add(b); }
  return set;
}

// The first known city a keyword names that is NOT in the area, or null. Longest names are tried first so
// "mount sterling" wins over "sterling"; a city that is in the area anywhere in the keyword keeps it in-area.
const SORTED = [...KNOWN_CITIES].sort((a, b) => b.length - a.length);
export function outOfAreaCity(keyword, area) {
  const k = ` ${String(keyword || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()} `;
  if (!area || !area.size) return null;
  let hit = null;
  let inArea = false;
  let rest = k;
  for (const c of SORTED) {
    const name = c.replace(/ (ky)$/, '');
    const re = new RegExp(` ${esc(c)} `);
    if (!re.test(rest)) continue;
    rest = rest.replace(re, ' ');
    if (area.has(name)) inArea = true;
    else if (!hit) hit = name;
  }
  return inArea ? null : hit;
}

export function areaFactor(keyword, area) {
  return outOfAreaCity(keyword, area) ? OUT_OF_AREA_FACTOR : 1;
}
