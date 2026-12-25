// src/simple/score.js — the Local Rank Score. Spec 2026-10-04-simple-mode §3.1 and §3.2 screen 1.
import { q, one } from '../db.js';
import { CITY_CENTERS } from '../data/locations.js';
import { unresolvedGoto } from '../engines/ranktrack.js';
import { exactPageUrl } from '../data/goto-links.js';

const norm = (d) => String(d || '').toLowerCase().replace(/^www\./, '');
const parse = (v, dflt) => { if (v == null) return dflt; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return dflt; } };

export function bestPosition({ organic = null, map = null } = {}) {
  const xs = [organic, map].filter((x) => x != null && Number.isFinite(Number(x))).map(Number);
  return xs.length ? Math.min(...xs) : null;
}

// A keyword counts as checked when it has a position OR a stored check that found nothing (an organic run row with a null
// position, or a map grid for its phrase and town): "not in the top 20" is a result, so it stays in the denominator.
export const wasChecked = (row) => bestPosition(row) != null || !!row.run_date || !!row.map_checked;

export function localRankScore(rows = []) {
  const total = rows.length;
  const best = rows.map(bestPosition);
  const checked = rows.filter(wasChecked).length;
  const top3 = best.filter((b) => b != null && b <= 3).length;
  const top10 = best.filter((b) => b != null && b <= 10).length;
  return { score: checked ? Math.round((100 * top3) / checked) : null, top3, top10, checked, total };
}

export function rivalScore(rows = [], rivalDomain) {
  const r = norm(rivalDomain);
  const checked = rows.filter((x) => Array.isArray(x.top10) && x.top10.length);
  if (!checked.length) return null;
  const top3 = checked.filter((x) => x.top10.some((t) => norm(t.domain) === r && Number(t.rank) <= 3)).length;
  return Math.round((100 * top3) / checked.length);
}

export function whoIsFirst(row, ourDomain) {
  const us = norm(ourDomain);
  // D-473: an old top-10 entry that reads google.com with a goto link is not Google ranking first; a site-root stand-in
  // names the site but not its page.
  const first = (row.top10 || []).filter((t) => t && t.domain && norm(t.domain) !== us && !unresolvedGoto(t)).sort((a, b) => Number(a.rank) - Number(b.rank))[0];
  return first ? { domain: first.domain, url: first.url && !exactPageUrl(first) ? null : first.url } : null;
}

// Same town: a grid whose centre lies within TOWN_KM of the keyword's town centre (Richmond and Lexington are ~40 km apart;
// Map Rank page grids are centred on the business, a few km from the city centre).
export const TOWN_KM = 20;
const km = (a, b) => {
  const R = 6371, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
};
const centreOf = (grid) => {
  const lat = Number(grid?.center?.lat), lon = Number(grid?.center?.lon);
  return Number.isFinite(lat) && Number.isFinite(lon) && (lat || lon) ? { lat, lon } : null;
};
// The newest grid (grids: newest first) for a phrase in a town. Town unknown -> the newest grid for the phrase (one town
// per project). Town known -> the newest grid centred in that town; a grid without a stored centre only counts when no
// grid of that phrase has a centre at all (older runs), never when another town's grid is the only one.
export function gridForTown(grids, town) {
  if (!grids?.length) return null;
  if (!town) return grids[0];
  const located = grids.filter((g) => centreOf(g));
  if (!located.length) return grids[0];
  return located.find((g) => km(centreOf(g), town) <= TOWN_KM) || null;
}

// Latest organic position per core keyword on or before `asOf`, joined with the latest map grid for the same phrase AND
// town (centre cell = the business location). weeksBack shifts asOf by 7-day steps for the trend.
export async function loadRankRows(projectId, { asOf = new Date(), weeksBack = 0 } = {}) {
  const cutoff = new Date(asOf.getTime() - weeksBack * 7 * 86400000);
  const cutoffDate = cutoff.toISOString().slice(0, 10);
  const kws = await q('SELECT id, keyword, location_code FROM keywords WHERE project_id = ? AND tags = "core" ORDER BY id', [projectId]);
  if (!kws.length) return [];
  const runs = await q(`SELECT r.keyword_id, r.position, r.top10, r.run_date FROM rank_runs r
    JOIN (SELECT keyword_id, MAX(run_date) d FROM rank_runs WHERE project_id = ? AND run_date <= ? GROUP BY keyword_id) m ON m.keyword_id = r.keyword_id AND m.d = r.run_date
    WHERE r.project_id = ?`, [projectId, cutoffDate, projectId]);
  const byKw = new Map(runs.map((r) => [r.keyword_id, r]));
  // Only the core phrases' grids, newest first (the home calls this up to 14 times): ids and centres first, capped,
  // then the grid JSON of the chosen runs only.
  const phrases = [...new Set(kws.map((k) => k.keyword.toLowerCase()))];
  const metas = await q(`SELECT id, LOWER(keyword) k, JSON_EXTRACT(grid, '$.center.lat') lat, JSON_EXTRACT(grid, '$.center.lon') lon
    FROM map_rank_runs WHERE project_id = ? AND run_at <= ? AND LOWER(keyword) IN (?) ORDER BY id DESC LIMIT 500`, [projectId, cutoff, phrases]);
  const byPhrase = new Map();
  for (const m of metas) {
    if (!byPhrase.has(m.k)) byPhrase.set(m.k, []);
    byPhrase.get(m.k).push({ id: m.id, center: { lat: m.lat, lon: m.lon } });
  }
  const project = await one('SELECT location_code FROM projects WHERE id = ?', [projectId]).catch(() => null);
  const townOf = (code) => CITY_CENTERS[code] || CITY_CENTERS[project?.location_code] || null;
  const chosen = new Map(kws.map((k) => [k.id, gridForTown(byPhrase.get(k.keyword.toLowerCase()), townOf(k.location_code))]));
  const ids = [...new Set([...chosen.values()].filter(Boolean).map((g) => g.id))];
  const gridById = new Map();
  if (ids.length) for (const g of await q('SELECT id, grid FROM map_rank_runs WHERE id IN (?)', [ids])) gridById.set(g.id, parse(g.grid, null));
  return kws.map((k) => {
    const r = byKw.get(k.id);
    const pick = chosen.get(k.id);
    const grid = pick ? gridById.get(pick.id) : null;
    const cells = grid?.cells || [];
    const mid = cells.length ? cells[Math.floor(cells.length / 2)] : null;
    // map_checked: a grid exists for the phrase in this town, so a null map position means "not in the top 20".
    return { keyword_id: k.id, keyword: k.keyword, location_code: k.location_code, organic: r?.position ?? null, map: mid?.position ?? null, top10: parse(r?.top10, []), run_date: r?.run_date || null, map_checked: !!grid };
  });
}
