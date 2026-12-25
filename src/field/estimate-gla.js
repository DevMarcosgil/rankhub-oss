// src/field/estimate-gla.js - the square footage (GLA) report for one estimate: the person's living / below-grade choices (migration 494)
// and the report built from the saved floor sketches (src/field/gla-math.js), as JSON or a PDF (src/field/gla-pdf.js).
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { fail, idOf } from '../crm/store.js';
import { glaReport } from './gla-math.js';
import { glaPdf } from './gla-pdf.js';
import { MIN_WALL_IN, MAX_WALL_IN, parseExplicitWallThickness } from './roofr-exterior-gla.js';

const scoped = (s) => [s.workspaceId, s.projectId];
const jsonOf = (v) => { if (v == null) return null; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };
const yes = (v) => v === true || v === 1 || v === '1' || v === 'true' || v === 'on' || v === 'yes';

async function estimateRow(scope, id) {
  const row = await one('SELECT id, job_id, name, locked_at FROM field_estimates WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [idOf(id, 'Estimate'), ...scoped(scope)]);
  if (!row) fail(404, 'Estimate not found');
  return row;
}
async function floorPlans(scope, estimateId) {
  const rows = await q("SELECT id, name, data FROM field_estimate_sketches WHERE estimate_id=? AND kind='floor' AND workspace_id=? AND project_id=? ORDER BY id", [estimateId, ...scoped(scope)]);
  return rows.map((sk, i) => {
    const data = jsonOf(sk.data) || {};
    const rooms = [];
    for (const m of Array.isArray(data.markups) ? data.markups : []) {
      const a = m?.appearance?.attrs || {};
      if (a.kind !== 'room' || !Array.isArray(m.vertices_pt) || m.vertices_pt.length < 3) continue;
      rooms.push({ area_id: String(a.area_id || `shape:${m.id}`), name: a.name || 'Room', vertices: m.vertices_pt.map((p) => [Number(p[0]), Number(p[1])]) });
    }
    return { id: String(sk.id), name: sk.name || (rows.length > 1 ? `Floor plan ${i + 1}` : 'Floor plan'), rooms };
  });
}
export async function getChoices(scope, estimateId) {
  const row = await one('SELECT data FROM field_estimate_gla WHERE estimate_id=? AND workspace_id=? AND project_id=?', [estimateId, ...scoped(scope)]);
  const d = jsonOf(row?.data) || {};
  // Older forms posted their prefilled six even when only the room choices were edited.
  const rawWall = d.exterior_wall_in;
  const oldWall = typeof rawWall === 'number' || typeof rawWall === 'string' ? Number(rawWall) : NaN;
  const confirmed = d.exterior_wall_confirmed === true || oldWall !== 6;
  const wall = confirmed && oldWall >= MIN_WALL_IN && oldWall <= MAX_WALL_IN ? oldWall : null;
  return { rooms: d.rooms || {}, plans: d.plans || {}, exterior_wall_in: wall };
}

export async function readGla(scope, id) {
  const row = await estimateRow(scope, id);
  const plans = await floorPlans(scope, row.id);
  return { estimate_id: row.id, report: glaReport(plans, await getChoices(scope, row.id)) };
}

// Save the choices from the form: living_<area_id> and below_<plan_id> ticks, for every room and plan on the page (listed in rooms / plans).
export async function saveGla(scope, input = {}) {
  const row = await estimateRow(scope, input.id);
  const plans = await floorPlans(scope, row.id);
  const roomIds = new Set(plans.flatMap((p) => p.rooms.map((r) => r.area_id))); const planIds = new Set(plans.map((p) => p.id));
  const pick = (v) => (v && typeof v === 'object' ? v : jsonOf(v));
  const rooms = {}; const planChoice = {};
  const roomsIn = pick(input.rooms); const plansIn = pick(input.plans);
  if (roomsIn && typeof roomsIn === 'object') { for (const [k, v] of Object.entries(roomsIn)) if (roomIds.has(String(k))) rooms[String(k)] = yes(v); }
  else for (const k of roomIds) rooms[k] = yes(input[`living_${k}`]);
  if (plansIn && typeof plansIn === 'object') { for (const [k, v] of Object.entries(plansIn)) if (planIds.has(String(k))) planChoice[String(k)] = yes(v); }
  else for (const k of planIds) planChoice[k] = yes(input[`below_${k}`]);
  const hasWall = input.exterior_wall_in !== undefined;
  let wallIn = null;
  if (hasWall) {
    try { wallIn = parseExplicitWallThickness(input.exterior_wall_in); }
    catch (err) { fail(400, err.message); }
  }
  const data = JSON.stringify({ rooms, plans: planChoice, ...(wallIn === null ? {} : { exterior_wall_in: wallIn, exterior_wall_confirmed: true }) });
  // A room-only save must not overwrite a thickness another editor has just entered.
  const update = hasWall ? 'VALUES(data)' : "JSON_SET(data, '$.rooms', JSON_EXTRACT(VALUES(data), '$.rooms'), '$.plans', JSON_EXTRACT(VALUES(data), '$.plans'))";
  await q(`INSERT INTO field_estimate_gla (workspace_id, project_id, estimate_id, data) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE data=${update}`, [...scoped(scope), row.id, data]);
  return { id: row.id, report: glaReport(plans, await getChoices(scope, row.id)) };
}

export async function estimateGlaFile(scope, id) {
  const row = await estimateRow(scope, id);
  const job = await one('SELECT j.job_code, j.address, c.name AS customer_name FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id WHERE j.id=? AND j.workspace_id=?', [row.job_id, scope.workspaceId]);
  const { report } = await readGla(scope, row.id);
  if (!report.floors.some((f) => f.rooms.length)) fail(409, 'No rooms are drawn on a floor plan of this estimate yet. Draw or scan the rooms on the Sketch tab first.');
  const bytes = await glaPdf({ estimate: { name: row.name }, job: job || {}, at: new Date(), report });
  return { bytes, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), filename: `Square-footage-${row.id}.pdf`, base64: bytes.toString('base64'), gla_sf: report.gla_sf, headline_sqft: report.headline_sqft, headline_basis: report.headline_basis };
}
