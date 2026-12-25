// Gap #9 — territory geography backfill (TERRITORY_GEO_BACKFILL, dark by default).
// strategy_areas.lat/lon are NOT NULL (migration 754), so an area whose centre was never
// really set carries the 0,0 sentinel — the same "no pin" convention field_jobs use — and
// the territory map / market game geography reads it as a point in the Gulf of Guinea.
// This backfill fills each missing centre, per project, by preference:
//   1. jobs-centroid — the mean of this project's own precise field_jobs pins in the city
//      the area is named for (real evidence; coarse city/state/zip pins excluded, exactly
//      as the territory board's own job-heat query excludes them);
//   2. grid-center — the centre of the map_rank_grids grid for that city;
//   3. geocoded-name — the area name (plus the project's market) through the codebase's
//      shared geocoder (src/field/jobs-org.js geocodeAddress — Google when keyed, else
//      Nominatim). Only attempted while that geocoder is enabled; a broad state/county
//      answer is refused, never written.
// Every written centre is stamped (migration 911): coord_source + coord_quality —
// 'inferred' for sources 1–2, 'coarse' for 3. An inferred centre is never labelled
// precise; owner-claimed centres are stamped 'owner'/'precise' at claim time.
// A centre that is already set is never overwritten, a centre that cannot be sourced is
// never invented, and re-running changes nothing for an area that already has one.
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';
import { cityOf } from '../field/address.js';
import { geocodeAddress, geocodeEnabled } from '../field/jobs-org.js';
import { businessFor } from '../tools/local.js';

const fold = t => String(t || '').trim().normalize('NFC').toLowerCase();
const round6 = n => Math.round(n * 1e6) / 1e6;
const usable = (lat, lon) => Number.isFinite(lat) && Number.isFinite(lon) &&
  Math.abs(lat) <= 85 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0);
export const centreMissing = a => !usable(Number(a.lat), Number(a.lon));

const QUALITY = { 'jobs-centroid': 'inferred', 'grid-center': 'inferred', 'geocoded-name': 'coarse' };

export async function backfillTerritoryGeography(s, opts = {}) {
  const geocoder = opts.geocoder || geocodeAddress;
  const geocodeOn = opts.geocodeEnabled || geocodeEnabled;
  const project = await one('SELECT id,name,location_code,location_name,settings FROM projects WHERE workspace_id=? AND id=?',
    [s.workspaceId, s.projectId]);
  if (!project) fail(404, 'Business not found.');
  const areas = await q(`SELECT id,name,lat,lon FROM strategy_areas
    WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY name,id`, [s.workspaceId, s.projectId]);
  const report = { scanned: areas.length, filled: { total: 0, bySource: {} }, skipped: 0, unresolved: [] };
  const missing = [];
  for (const a of areas) { if (centreMissing(a)) missing.push(a); else report.skipped++; }
  if (!missing.length) return report;

  // (1) Precise job pins grouped by the city parsed from their address — the board's
  // own coarse-pin exclusion (territory-store measure) applied unchanged.
  const jobs = await q(`SELECT lat,lng,address FROM field_jobs WHERE workspace_id=? AND project_id=?
    AND deleted_at IS NULL AND merged_into_id IS NULL
    AND lat BETWEEN -85 AND 85 AND lng BETWEEN -180 AND 180 AND (lat<>0 OR lng<>0)
    AND (geocode_precision IS NULL OR geocode_precision NOT IN ('city','state','zip'))`,
    [s.workspaceId, s.projectId]);
  const pinsByCity = new Map();
  for (const j of jobs) {
    const city = fold(cityOf(j.address));
    if (!city) continue;
    if (!pinsByCity.has(city)) pinsByCity.set(city, []);
    pinsByCity.get(city).push(j);
  }
  // (2) Grid centres keyed by the same name the board's suggestions use (city, else label).
  const grids = await q(`SELECT label,city,lat,lon FROM map_rank_grids WHERE workspace_id=? AND project_id=?
    ORDER BY is_default DESC,id DESC`, [s.workspaceId, s.projectId]);
  const gridByName = new Map();
  for (const g of grids) {
    const key = fold(g.city || g.label);
    if (key && !gridByName.has(key) && usable(Number(g.lat), Number(g.lon)))
      gridByName.set(key, { lat: Number(g.lat), lon: Number(g.lon) });
  }
  // (3) Geocode context: the project's own market, so "Winchester" resolves locally.
  const biz = businessFor(project);
  const market = biz.city || project.location_name || '';

  for (const a of missing) {
    const key = fold(a.name);
    let hit = null, source = null;
    const pins = pinsByCity.get(key);
    if (pins?.length) {
      hit = { lat: round6(pins.reduce((n, j) => n + Number(j.lat), 0) / pins.length),
              lon: round6(pins.reduce((n, j) => n + Number(j.lng), 0) / pins.length) };
      source = 'jobs-centroid';
    } else if (gridByName.has(key)) {
      hit = gridByName.get(key);
      source = 'grid-center';
    } else if (!geocodeOn()) {
      report.unresolved.push({ id: a.id, name: a.name, reason: 'geocoder_off' });
      continue;
    } else {
      let found = null, error = null;
      try { found = await geocoder(market && !key.includes(fold(market)) ? `${a.name}, ${market}` : a.name); }
      catch (e) { error = e; }
      if (error) { report.unresolved.push({ id: a.id, name: a.name, reason: 'geocoder_error' }); continue; }
      if (!found || !usable(Number(found.lat), Number(found.lng ?? found.lon))) {
        report.unresolved.push({ id: a.id, name: a.name, reason: 'geocode_no_match' });
        continue;
      }
      if (found.broad) { report.unresolved.push({ id: a.id, name: a.name, reason: 'geocode_too_broad' }); continue; }
      hit = { lat: round6(Number(found.lat)), lon: round6(Number(found.lng ?? found.lon)) };
      source = 'geocoded-name';
    }
    // The sentinel guard in the WHERE is the never-overwrite rule, enforced in SQL:
    // a centre set by anyone since the scan is left exactly as it is.
    const done = await q(`UPDATE strategy_areas SET lat=?, lon=?, coord_source=?, coord_quality=?
      WHERE workspace_id=? AND project_id=? AND id=? AND (lat=0 AND lon=0)`,
      [hit.lat, hit.lon, source, QUALITY[source], s.workspaceId, s.projectId, a.id]);
    if (!done?.affectedRows) { report.skipped++; continue; }
    report.filled.total++;
    report.filled.bySource[source] = (report.filled.bySource[source] || 0) + 1;
  }
  return report;
}
