// GBP edit monitor (handoff gap 6). Every my_business_info fetch (the Fetch button on GBP Optimization and
// the weekly opt-in job) stores a normalized snapshot; consecutive snapshots are diffed field by field into
// gbp_changes. "Who made it" is never guessed: a change is "ours" only when the owner logged a matching edit
// in gbp_own_changes; rating and review count move with customer activity; everything else is flagged as
// "Google or a user suggestion" for review. RankHub never edits a Google profile.
import { q, one } from '../db.js';

export const MONITOR_FIELDS = [
  { id: 'name', label: 'Name', nap: true },
  { id: 'primary_category', label: 'Primary category' },
  { id: 'additional_categories', label: 'Additional categories', list: true },
  { id: 'address_visibility', label: 'Address shown / hidden', nap: true },
  { id: 'address', label: 'Address', nap: true },
  { id: 'phone', label: 'Phone', nap: true },
  { id: 'website', label: 'Website' },
  { id: 'hours', label: 'Hours' },
  { id: 'attributes', label: 'Attributes', list: true },
  { id: 'description', label: 'Description' },
  { id: 'service_area', label: 'Service area' },
  { id: 'rating', label: 'Rating', metric: true },
  { id: 'review_count', label: 'Review count', metric: true },
];
export const FIELD_BY_ID = Object.fromEntries(MONITOR_FIELDS.map((f) => [f.id, f]));

const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const pad = (n) => String(n ?? 0).padStart(2, '0');
const clean = (s) => { const v = String(s ?? '').replace(/\s+/g, ' ').trim(); return v || null; };

function hoursText(p) {
  const t = p?.work_hours?.timetable || p?.work_time?.work_hours?.timetable;
  if (!t || typeof t !== 'object') return null;
  const parts = [];
  for (const d of DAYS) {
    const slots = t[d];
    if (!Array.isArray(slots)) continue;
    if (!slots.length) { parts.push(`${d.slice(0, 3)} closed`); continue; }
    parts.push(`${d.slice(0, 3)} ${slots.map((s) => `${pad(s?.open?.hour)}:${pad(s?.open?.minute)}-${pad(s?.close?.hour)}:${pad(s?.close?.minute)}`).join(',')}`);
  }
  return parts.length ? parts.join('; ') : null;
}

function attributeList(p) {
  const av = p?.attributes?.available_attributes;
  if (!av || typeof av !== 'object') return null;
  const out = [];
  for (const [group, v] of Object.entries(av)) for (const a of Array.isArray(v) ? v : [v]) out.push(`${group}: ${a}`);
  return out.sort();
}

// The service-area field is not in our DataForSEO doc mirror; compare it only when the response carries it.
function serviceArea(p) {
  const v = p?.service_area ?? p?.area_served ?? null;
  if (v == null) return null;
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'object' ? x.name || x.title || JSON.stringify(x) : String(x))).sort().join('; ') || null;
  return typeof v === 'object' ? JSON.stringify(v) : clean(v);
}

/** normalizeProfile(google_business_info item) -> flat { field: string | string[] | number | null } */
export function normalizeProfile(p = {}) {
  const addr = clean(p.address);
  return {
    name: clean(p.title),
    primary_category: clean(p.category),
    additional_categories: Array.isArray(p.additional_categories) ? [...p.additional_categories].map(String).sort() : [],
    address_visibility: addr ? 'shown' : 'hidden',
    address: addr,
    phone: clean(p.phone),
    website: clean(p.url || p.domain),
    hours: hoursText(p),
    attributes: attributeList(p),
    description: clean(p.description),
    service_area: serviceArea(p),
    rating: p.rating?.value != null ? Number(p.rating.value) : null,
    review_count: p.rating?.votes_count != null ? Number(p.rating.votes_count) : null,
  };
}

const show = (v) => (v == null ? null : Array.isArray(v) ? (v.length ? v.join(' | ') : '(none)') : String(v));
const norm = (v) => (v == null ? '' : Array.isArray(v) ? v.join('\n').toLowerCase() : String(v).toLowerCase().replace(/\s+/g, ' ').trim());

/**
 * diffSnapshots(prev, next) -> [{ field, label, old, new, detail, severity }]
 * severity: 'nap' (name, address, phone, address visibility), 'metric' (rating, review count), else 'edit'.
 * A field missing from the older snapshot shape (undefined) is not reported; null vs value is.
 */
export function diffSnapshots(prev, next) {
  if (!prev || !next) return [];
  const out = [];
  for (const f of MONITOR_FIELDS) {
    if (!(f.id in prev) || !(f.id in next)) continue;
    const a = prev[f.id]; const b = next[f.id];
    if (norm(a) === norm(b)) continue;
    let detail = null;
    if (f.list) {
      const A = new Set((a || []).map(String)); const B = new Set((b || []).map(String));
      const added = [...B].filter((x) => !A.has(x)); const removed = [...A].filter((x) => !B.has(x));
      detail = [added.length ? `added: ${added.join(', ')}` : '', removed.length ? `removed: ${removed.join(', ')}` : ''].filter(Boolean).join('; ') || null;
    } else if (f.metric && a != null && b != null) {
      const d = Math.round((Number(b) - Number(a)) * 100) / 100;
      detail = `${d > 0 ? '+' : ''}${d}`;
    }
    out.push({ field: f.id, label: f.label, old: show(a), new: show(b), detail, severity: f.nap ? 'nap' : f.metric ? 'metric' : 'edit' });
  }
  return out;
}

function parse(v) { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } }

/** Stores a normalized snapshot for a fetched profile and the diff against the previous one. */
export async function recordGbpSnapshot({ projectId, profile, source = 'page', gbpSnapshotId = null, cost = 0 }) {
  const data = normalizeProfile(profile);
  const prev = await one('SELECT id, data FROM gbp_monitor_snapshots WHERE project_id = ? ORDER BY id DESC LIMIT 1', [projectId]);
  const ins = await q('INSERT INTO gbp_monitor_snapshots (project_id, gbp_snapshot_id, source, data, cost) VALUES (?, ?, ?, ?, ?)', [projectId, gbpSnapshotId, source, JSON.stringify(data), Number(cost) || 0]);
  const changes = prev ? diffSnapshots(parse(prev.data), data) : [];
  for (const c of changes) {
    await q('INSERT INTO gbp_changes (project_id, snapshot_id, prev_snapshot_id, field, label, old_value, new_value, detail, severity) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [projectId, ins.insertId, prev.id, c.field, c.label, c.old, c.new, c.detail ? String(c.detail).slice(0, 500) : null, c.severity]);
  }
  return { snapshotId: ins.insertId, first: !prev, changes };
}

// Value match for a logged edit: letters and digits only, so "+1 859 555 0199" matches "+1 859-555-0199".
const loose = (v) => norm(v).replace(/[^a-z0-9]/g, '');
const ts = (d) => (d ? new Date(d).getTime() : null);

/**
 * attributeChange(change, ownChanges, prevFetchedAt) -> { who, ownChangeId }
 * Ours = an owner-logged edit of the same field dated between one day before the previous snapshot and the
 * detection time; when the log carries a value its letters and digits must appear in the new value.
 */
export function attributeChange(change, ownChanges = [], prevFetchedAt = null) {
  if (change.severity === 'metric') return { who: 'customer review activity (not a profile edit)', ownChangeId: null, ours: false };
  const from = prevFetchedAt ? ts(prevFetchedAt) - 86400000 : -Infinity;
  const to = ts(change.detected_at) ?? Date.now();
  const fieldMatch = (o) => o.field === change.field || (change.field === 'address_visibility' && o.field === 'address') || (change.field === 'address' && o.field === 'address_visibility');
  const hit = ownChanges.find((o) => fieldMatch(o) && ts(o.changed_at) >= from && ts(o.changed_at) <= to + 86400000
    && (!o.new_value || loose(change.new_value).includes(loose(o.new_value))));
  if (hit) return { who: 'us (logged edit)', ownChangeId: hit.id, ours: true };
  return { who: 'Google or a user suggestion (review)', ownChangeId: null, ours: false };
}

export async function changeLog(projectId, { limit = 200 } = {}) {
  const rows = await q('SELECT c.*, p.fetched_at AS prev_fetched_at FROM gbp_changes c LEFT JOIN gbp_monitor_snapshots p ON p.id = c.prev_snapshot_id WHERE c.project_id = ? ORDER BY c.id DESC LIMIT ?', [projectId, limit]);
  const own = await q('SELECT * FROM gbp_own_changes WHERE project_id = ? ORDER BY changed_at DESC LIMIT 500', [projectId]);
  return rows.map((r) => ({ ...r, ...attributeChange(r, own, r.prev_fetched_at) }));
}
