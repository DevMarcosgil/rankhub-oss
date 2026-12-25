// simple_profiles + turning the answers into tracked keywords. Spec 2026-10-04-simple-mode §3.3.
import { q, one } from '../db.js';
import { enqueue } from '../jobs.js';
import { planFor, withinCap } from '../plans.js';
import { CITY_CENTERS } from '../data/locations.js';
import { gridPrice } from '../tools/local.js';
import { queueScheduleRun } from '../jobs/map_rank_schedule.js';

// Simple setup schedules a 5x5 / 2 km grid per core phrase and town, for the first MAP_LIMIT core keywords.
export const MAP_GRID_N = 5;
export const MAP_RADIUS_KM = 2;
export const MAP_LIMIT = 10;

const arr = (v) => { if (Array.isArray(v)) return v; if (typeof v === 'string') { try { const j = JSON.parse(v); return Array.isArray(j) ? j : []; } catch { return []; } } return []; };

export async function getProfile(projectId) {
  const r = await one('SELECT * FROM simple_profiles WHERE project_id = ?', [projectId]);
  return r ? { project_id: r.project_id, services: arr(r.services), towns: arr(r.towns), rivals: arr(r.rivals), updated_at: r.updated_at } : null;
}

export async function saveProfile(projectId, { services = [], towns = [], rivals = [] }) {
  const clean = (xs, n) => [...new Set(xs.map((x) => String(x).trim()).filter(Boolean))].slice(0, n);
  await q('INSERT INTO simple_profiles (project_id, services, towns, rivals) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE services = VALUES(services), towns = VALUES(towns), rivals = VALUES(rivals)',
    [projectId, JSON.stringify(clean(services, 12)), JSON.stringify(clean(towns, 8)), JSON.stringify(clean(rivals, 3))]);
}

// BUG-068: removes the Simple answers for a project. Keywords, rank runs and map schedules are left alone.
export async function removeProfile(projectId) {
  const r = await q('DELETE FROM simple_profiles WHERE project_id = ?', [projectId]);
  return r.affectedRows || 0;
}

// Inserts the core keywords (INSERT IGNORE on the (project, keyword, location, device) unique key) and queues the
// first rank check (inside the plan). Weekly map grids cost vendor money per run, so they are NOT created here:
// the route calls scheduleMapChecks only for the workspace owner after an explicit cost confirmation.
// Returns { inserted, capped }.
export async function applyKeywords({ project, workspace, rows }) {
  const plan = planFor(workspace);
  const have = Number((await one('SELECT COUNT(*) n FROM keywords WHERE project_id = ?', [project.id]))?.n || 0);
  let inserted = 0; let capped = 0; let count = have;
  for (const r of rows) {
    const exists = await one('SELECT id FROM keywords WHERE project_id = ? AND keyword = ? AND location_code = ? AND device = ?', [project.id, r.keyword, r.location_code, r.device]);
    if (exists) continue;
    if (!withinCap(plan, 'keywords', count).ok) { capped++; continue; }
    const ins = await q('INSERT IGNORE INTO keywords (project_id, keyword, location_code, device, tags) VALUES (?, ?, ?, ?, ?)', [project.id, r.keyword, r.location_code, r.device, r.tags]);
    if (ins.affectedRows) { inserted++; count++; }
  }
  if (inserted) {
    const date = new Date().toISOString().slice(0, 10);
    await enqueue('rank_check', { key: `rank:${project.id}:${date}:simple`, projectId: project.id, runDate: date }, { workspaceId: workspace.id, dedupe: true });
  }
  return { inserted, capped };
}

// One grid per phrase and town: "roof repair near me" in Richmond and in Lexington are two grids, each centred on
// its own town (the keyword's location code), falling back to the project's town. Grids already scheduled are
// skipped. `keywords` overrides the stored core keywords (used for the pre-save estimate in step 3).
export async function plannedMapChecks(project, keywords = null) {
  const core = keywords || await q('SELECT keyword, location_code FROM keywords WHERE project_id = ? AND tags = "core" ORDER BY id LIMIT ?', [project.id, MAP_LIMIT]);
  const out = []; const seen = new Set();
  for (const k of core.slice(0, MAP_LIMIT)) {
    const centre = CITY_CENTERS[k.location_code] || CITY_CENTERS[project.location_code] || null;
    const lat = centre?.lat ?? null; const lon = centre?.lon ?? null;
    const key = `${k.keyword}|${lat}|${lon}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const dup = await one('SELECT id FROM map_rank_schedules WHERE project_id = ? AND keyword = ? AND lat <=> ? AND lon <=> ?', [project.id, k.keyword, lat, lon]);
    if (!dup) out.push({ keyword: k.keyword, lat, lon });
  }
  return out;
}

// Weekly cost of a list of planned grids (the same per-grid price the Map Rank schedule tab stores).
export const weeklyMapCost = (planned) => Math.round(planned.length * gridPrice(MAP_GRID_N) * 10000) / 10000;

// Owner-confirmed only (the caller checks role + confirm). Creates the schedules the way the Map Rank page does
// (src/routes/gaps2.js): est_cost from gridPrice, created_by, then queueScheduleRun, which sets next_run_at and
// queues the map_rank_schedule job, so they really run and list on the Map Rank schedules tab.
// The first run is queued now. Returns the new schedule ids.
export async function scheduleMapChecks({ project, workspace, userId = null }) {
  const ids = [];
  for (const g of await plannedMapChecks(project)) {
    const r = await q('INSERT INTO map_rank_schedules (workspace_id, project_id, keyword, tags, grid_n, radius_km, lat, lon, est_cost, created_by) VALUES (?, ?, ?, "core", ?, ?, ?, ?, ?, ?)',
      [workspace.id, project.id, g.keyword, MAP_GRID_N, MAP_RADIUS_KM, g.lat, g.lon, gridPrice(MAP_GRID_N), userId]);
    const sched = await one('SELECT * FROM map_rank_schedules WHERE id = ?', [r.insertId]);
    await queueScheduleRun(sched, new Date());
    ids.push(sched.id);
  }
  return ids;
}
