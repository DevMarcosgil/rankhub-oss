// src/field/estimate-packet.js - the photo packet (plan 2026-11-14, step 2): job photos pinned to estimate areas (rooms) and the packet PDF
// that prints each room's plan, size, doors and windows and its photos. Links live in field_estimate_area_photos (migration 489).
// The PDF itself is src/field/photo-packet-pdf.js (pure). Photos must belong to the estimate's job and not be in the trash.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { tx, fail, idOf } from '../crm/store.js';
import { readEstimate } from './estimating.js';
import { readThumb } from './photos.js';
import { photoPacketPdf } from './photo-packet-pdf.js';

const MAX_PER_AREA = 60;
const scoped = (s) => [s.workspaceId, s.projectId];
const jsonOf = (v) => { if (v == null) return null; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };

async function estimateRow(scope, id) {
  const row = await one('SELECT id, job_id, locked_at FROM field_estimates WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [idOf(id, 'Estimate'), ...scoped(scope)]);
  if (!row) fail(404, 'Estimate not found');
  return row;
}
function idList(v) {
  if (v == null || v === '') return [];
  const raw = Array.isArray(v) ? v : typeof v === 'string' && v.trim().startsWith('[') ? (jsonOf(v) || []) : String(v).split(',');
  const out = [];
  for (const x of raw) { const s = String(x).trim(); if (!s) continue; const n = idOf(s, 'Photo'); if (!out.includes(n)) out.push(n); }
  if (out.length > MAX_PER_AREA) fail(400, `A room holds at most ${MAX_PER_AREA} photos in the packet.`);
  return out;
}

// The job's photos a room can use: newest first, not in the trash, photos only (no video).
export async function jobPhotos(scope, estimateId) {
  const row = await estimateRow(scope, estimateId);
  return q("SELECT id, stage, taken_at, caption, created_at FROM field_photos WHERE job_id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND kind='photo' ORDER BY COALESCE(taken_at, created_at) DESC, id DESC LIMIT 500", [row.job_id, ...scoped(scope)]);
}

// { area_id: [photo_id, ...] } in packet order.
export async function areaPhotoMap(scope, estimateId) {
  const row = await estimateRow(scope, estimateId);
  const rows = await q('SELECT ap.area_id, ap.photo_id FROM field_estimate_area_photos ap JOIN field_photos p ON p.id=ap.photo_id AND p.workspace_id=ap.workspace_id AND p.deleted_at IS NULL WHERE ap.estimate_id=? AND ap.workspace_id=? AND ap.project_id=? ORDER BY ap.area_id, ap.sort_order, ap.id', [row.id, ...scoped(scope)]);
  const out = {};
  for (const r of rows) (out[r.area_id] ||= []).push(Number(r.photo_id));
  return out;
}

// Replace one area's photos with photo_ids (the order given is the packet order). An empty list clears the room.
export async function setAreaPhotos(scope, { id, area_id, photo_ids } = {}) {
  const row = await estimateRow(scope, id);
  if (row.locked_at) fail(409, 'This estimate is locked. Unlock it to change its photos.');
  const areaId = idOf(area_id, 'Area');
  const area = await one('SELECT id, name FROM field_estimate_areas WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [areaId, row.id, ...scoped(scope)]);
  if (!area) fail(404, 'Area not found on this estimate');
  const ids = idList(photo_ids);
  if (ids.length) {
    const ok = await q(`SELECT id FROM field_photos WHERE id IN (${ids.map(() => '?').join(',')}) AND job_id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL`, [...ids, row.job_id, ...scoped(scope)]);
    const have = new Set(ok.map((r) => Number(r.id)));
    const bad = ids.filter((x) => !have.has(x));
    if (bad.length) fail(400, `Photo ${bad.join(', ')} is not a photo of this job.`);
  }
  await tx(async (db) => {
    await db.run('DELETE FROM field_estimate_area_photos WHERE area_id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [area.id, row.id, ...scoped(scope)]);
    for (let i = 0; i < ids.length; i++) await db.run('INSERT INTO field_estimate_area_photos (workspace_id, project_id, estimate_id, area_id, photo_id, sort_order) VALUES (?,?,?,?,?,?)', [...scoped(scope), row.id, area.id, ids[i], i]);
  });
  return { id: row.id, area_id: area.id, area: area.name, photo_ids: ids, count: ids.length };
}

// The packet model: floor plans from the saved floor sketches (a room's outline is its shape there), rooms numbered in plan order.
export async function packetModel(scope, id, { at = new Date() } = {}) {
  const r = await readEstimate(scope, id);
  const links = await areaPhotoMap(scope, r.estimate.id);
  const sketches = await q("SELECT id, name, data FROM field_estimate_sketches WHERE estimate_id=? AND kind='floor' AND workspace_id=? AND project_id=? ORDER BY id", [r.estimate.id, ...scoped(scope)]);
  const planOf = new Map(); // area_id -> { plan_index, vertices }
  sketches.forEach((sk, i) => {
    const data = jsonOf(sk.data) || {};
    for (const m of Array.isArray(data.markups) ? data.markups : []) {
      const a = m?.appearance?.attrs || {};
      if (a.kind !== 'room' || !a.area_id || !Array.isArray(m.vertices_pt) || m.vertices_pt.length < 3) continue;
      planOf.set(Number(a.area_id), { plan_index: i, vertices: m.vertices_pt.map((p) => [Number(p[0]), Number(p[1])]) });
    }
  });
  const areas = r.areas.filter((a) => a.kind === 'room' || (links[a.id] || []).length);
  const ordered = [...areas].sort((a, b) => {
    const pa = planOf.get(a.id)?.plan_index ?? 1e9; const pb = planOf.get(b.id)?.plan_index ?? 1e9;
    return pa - pb || (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.id - b.id;
  });
  const rooms = [];
  for (const [i, a] of ordered.entries()) {
    const g = a.geometry || {};
    const openings = Array.isArray(g.openings) ? g.openings : [];
    const count = (k) => openings.filter((o) => o.kind === k).reduce((n, o) => n + (Number(o.qty ?? o.count ?? 1) || 1), 0);
    const photos = [];
    for (const pid of links[a.id] || []) {
      const p = await one('SELECT id, stage, taken_at, caption FROM field_photos WHERE id=? AND workspace_id=? AND project_id=?', [pid, ...scoped(scope)]);
      if (!p) continue;
      const t = await readThumb(scope, pid, { annotated: true }).catch(() => null);
      if (!t) continue;
      photos.push({ jpeg: t.buffer, stage: p.stage, taken_at: p.taken_at, caption: p.caption || '' });
    }
    const plan = planOf.get(a.id) || null;
    rooms.push({
      number: i + 1, area_id: a.id, name: a.name, plan_index: plan ? plan.plan_index : null, vertices: plan ? plan.vertices : null,
      floor_sf: g.floor_sf ?? (g.length_ft && g.width_ft ? g.length_ft * g.width_ft : null), perimeter_ft: g.perimeter_ft ?? null, height_ft: g.height_ft ?? g.ceiling_ft ?? null,
      doors: count('door'), windows: count('window'), openings: count('opening'), photos,
    });
  }
  const plans = sketches.map((sk, i) => ({ name: sk.name || (sketches.length > 1 ? `Floor plan ${i + 1}` : 'Floor plan'), rooms: rooms.filter((x) => x.plan_index === i).map((x) => ({ number: x.number, vertices: x.vertices })) }));
  return { title: 'Photo packet', estimate: r.estimate, job: r.job || {}, insurance: r.insurance, at, plans, rooms };
}

export async function estimatePacketFile(scope, id) {
  const model = await packetModel(scope, id);
  const bytes = await photoPacketPdf(model);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  return { bytes, sha256, filename: `Photo-packet-${model.estimate.id}.pdf`, base64: bytes.toString('base64'), rooms: model.rooms.length, photos: model.rooms.reduce((n, r) => n + r.photos.length, 0) };
}
