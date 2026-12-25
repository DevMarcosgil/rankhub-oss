// src/field/measure-pages.js — the pure rules of the Measurements list and the report preview page (Roofr parity lane G, rows
// RX-w7-22..27, 29, 33, 34). No database: the callers pass rows they already read. Totals are read through MEASURE_KEYS from
// geometry.js, so a measure stored on the older eleven-key contract and one stored on the 14-field contract (PR #290) both sum.
import { MEASURE_KEYS } from './geometry.js';

export const MEASURE_TYPES = { aerial: 'Drawn on aerial', auto: 'Measured from the pin', own: 'Own image', typed: 'Typed totals', imported: 'Imported report', plan: 'Plan takeoff from PDF' };
export const TYPE_KEYS = Object.keys(MEASURE_TYPES);

// The kind of a measure from the two columns the list already reads. An uploaded image wins over its source because a
// traced image keeps source 'draw'.
export function typeOfMeasure(row) {
  const src = String(row?.source || '');
  if (src === 'plan') return 'plan';
  if (Number(row?.image_scaled) || row?.image_scaled === true) return 'own';
  if (src.startsWith('import_')) return 'imported';
  if (src === 'manual') return 'typed';
  if (src === 'auto') return 'auto';
  return 'aerial';
}
// SQL for the list's Type filter (column names of listAllMeasures: m.source, m.image_scale). '' = no filter. Constant strings only.
export function typeClause(type) {
  switch (type) {
    case 'plan': return " AND m.source='plan'";
    case 'own': return " AND m.image_scale IS NOT NULL";
    case 'imported': return " AND m.source LIKE 'import\\_%'";
    case 'typed': return " AND m.source='manual' AND m.image_scale IS NULL";
    case 'auto': return " AND m.source='auto' AND m.image_scale IS NULL";
    case 'aerial': return " AND m.source IN ('draw','draw+lidar') AND m.image_scale IS NULL";
    default: return '';
  }
}

// The one-line summary of a plan takeoff row from totals.plan ({ length_ft, area_sqft, count }) and the measure's sheet count
// (field_plan_pages rows; totals.plan.pages only counts sheets with markups, so a fresh plan would read "0 pages"). Without a
// sheet count the head is just "plan takeoff from PDF". Empty parts are left out.
export function planSummary(p, sheets) {
  const n = v => Math.round(Number(v || 0) * 100) / 100;
  const k = sheets == null || sheets === '' ? NaN : Number(sheets);
  const parts = [Number.isInteger(k) && k > 0 ? `plan takeoff from PDF, ${k} sheet${k === 1 ? '' : 's'}` : 'plan takeoff from PDF'];
  if (n(p?.length_ft)) parts.push(`${n(p.length_ft).toLocaleString('en-US')} ft`);
  if (n(p?.area_sqft)) parts.push(`${n(p.area_sqft).toLocaleString('en-US')} sqft`);
  if (n(p?.count)) parts.push(`${n(p.count).toLocaleString('en-US')} count`);
  return parts.join(' · ');
}

// ---------- the list, grouped by job ----------
// rows: listAllMeasures() output, newest first. One group per job, in the order the newest measure of each job appears.
export function groupByJob(rows) {
  const order = []; const by = new Map();
  for (const r of rows || []) {
    let g = by.get(r.job_id);
    if (!g) { g = { job_id: r.job_id, job_code: r.job_code, address: r.address || '', customer_name: r.customer_name || '', assignees: r.assignees || '', measures: [] }; by.set(r.job_id, g); order.push(g); }
    g.measures.push({ ...r, type: typeOfMeasure(r) });
  }
  return order.map((g) => ({ ...g, count: g.measures.length, final: g.measures.filter((m) => m.status === 'final').length, newest: g.measures[0] }));
}

const csvCell = (v) => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula guard, as measureCsv does
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
// The list as CSV, one line per measure.
export function listCsv(rows) {
  const head = ['measure', 'job', 'address', 'customer', 'assignee', 'type', 'status', 'accuracy', 'squares', 'pitch', 'waste_pct', 'created', 'updated'];
  const lines = [head.join(',')];
  for (const r of rows || []) {
    lines.push([r.id, r.job_code, r.address, r.customer_name, r.assignees, MEASURE_TYPES[typeOfMeasure(r)], r.status, r.accuracy, r.squares, r.predominant_pitch, r.waste_pct_recommended,
      r.created_at ? new Date(r.created_at).toISOString().slice(0, 10) : '', r.updated_at ? new Date(r.updated_at).toISOString().slice(0, 10) : ''].map(csvCell).join(','));
  }
  return `${lines.join('\n')}\n`;
}
// Imagery is free for us (state aerial tiles) and Roofr's credit counters have no equivalent here.
export const NO_CREDITS_NOTE = 'No report credits here: roof measures from state aerial imagery cost nothing per report, so there is no balance to run out of.';

// ---------- the preview ----------
const STATUS_COPY = { draft: 'Draft: still being drawn. Mark it done in the editor.', final: 'Done and locked. Make a new version to change it.' };
// One tile per measure on the job, plus a Summary tile once two or more are final. selected = { measure, summary }.
export function previewTiles(measures, selected = {}) {
  const list = [...(measures || [])].sort((a, b) => a.id - b.id);
  const done = list.filter((m) => m.status === 'final');
  const tiles = [];
  if (done.length >= 2) tiles.push({ kind: 'summary', title: 'Summary', note: `${done.length} finished reports combined`, selected: !!selected.summary });
  list.forEach((m, i) => tiles.push({ kind: 'measure', id: m.id, title: `Report ${i + 1} of ${list.length}`, type: MEASURE_TYPES[typeOfMeasure(m)], note: STATUS_COPY[m.status] || m.status, squares: m.squares, selected: !selected.summary && Number(selected.measure) === m.id }));
  return tiles;
}
// The Summary: every total summed over the finished measures of one job. A key no measure carries stays out, so an older row
// without the 14-field keys never shows a made-up zero for them.
export function summaryTotals(measures) {
  const done = (measures || []).filter((m) => m.status === 'final' && m.totals);
  const sums = {}; const seen = {};
  for (const m of done) for (const k of MEASURE_KEYS) {
    const v = Number(m.totals[k]);
    if (m.totals[k] != null && Number.isFinite(v)) { sums[k] = (sums[k] || 0) + v; seen[k] = true; }
  }
  const out = {}; for (const k of MEASURE_KEYS) if (seen[k]) out[k] = Math.round(sums[k] * 100) / 100;
  return { count: done.length, ids: done.map((m) => m.id), totals: out };
}

// ---------- versions ----------
// Every measure connected to `id` through parent_measure_id on the same job, oldest first. Labels: Original, Vendor report,
// or Edited copy of #n.
export function versionChain(measures, id) {
  const all = new Map((measures || []).map((m) => [Number(m.id), m]));
  if (!all.has(Number(id))) return [];
  const root = (m) => { const seen = new Set(); let cur = m; while (cur.parent_measure_id != null && all.has(Number(cur.parent_measure_id)) && !seen.has(cur.id)) { seen.add(cur.id); cur = all.get(Number(cur.parent_measure_id)); } return cur; };
  const top = root(all.get(Number(id))).id;
  const members = [...all.values()].filter((m) => root(m).id === top).sort((a, b) => a.id - b.id);
  return members.map((m) => ({
    id: m.id, status: m.status, revision: m.revision, current: Number(m.id) === Number(id), squares: m.squares, created_at: m.created_at,
    label: m.parent_measure_id != null && all.has(Number(m.parent_measure_id)) ? `Edited copy of #${m.parent_measure_id}` : typeOfMeasure(m) === 'imported' ? 'Vendor report' : 'Original',
  }));
}

// ---------- links on a report ----------
export function mapsUrl({ lat, lng, address }) {
  const la = Number(lat); const ln = Number(lng);
  if (lat != null && lng != null && Number.isFinite(la) && Number.isFinite(ln) && Math.abs(la) <= 90 && Math.abs(ln) <= 180) return `https://www.google.com/maps/search/?api=1&query=${la.toFixed(6)},${ln.toFixed(6)}`;
  const a = String(address || '').trim();
  return a ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(a.slice(0, 200))}` : '';
}
// Pitch by facet for the "View pitch" panel: [{ n, pitch, source, area_sqft }] from the stored facets.
export function pitchRows(facets) {
  return (facets || []).map((f, i) => ({ n: i + 1, pitch: f.pitch == null ? null : Number(f.pitch), source: f.pitch_source || 'drawn', area_sqft: Math.round(Number(f.area_sqft || 0)) }));
}

// ---------- tips on the editor ----------
export const EDITOR_TIPS = [
  { id: 'draw', title: 'How to draw a report', body: 'Pick Draw facet and click each corner of one roof plane. Double-click, or click the first corner, to close it. Corners within 2 feet join the facet next to them, so a shared side counts once.' },
  { id: 'lines', title: 'Draw lines instead', body: 'Draw lines lets you trace ridges, eaves and valleys one segment at a time. Press Close shape when a chain of lines forms a plane.' },
  { id: 'finish', title: 'Before you mark it done', body: 'Every facet needs a pitch. Use Get pitch from LiDAR, or pick one for each facet, then Mark done. A done report is locked; make a new version to change it.' },
];
