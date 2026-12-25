// GTM Executors Phase 3 — signal taxonomy + scoring (pure, no I/O).
// A watcher event (a recorded batch row: a job post, a leadership
// change, a funding note…) becomes a scored gtm_signals row. The score
// is base-by-type, aged by recency, bumped when the event maps to a CRM
// contact; the key is a deterministic hash so the same event re-fed by
// a later batch is the same signal, never a duplicate. Design:
// docs/gtm-executors-phase3-design.md ("Signals").
import { createHash } from 'node:crypto';

export const TAXONOMY = {
  funding: { base: 90, firstMove: 'Congratulate them on the raise and ask what the new funding is earmarked to fix first.' },
  'leadership-change': { base: 80, firstMove: 'Welcome the new leader and ask what they plan to change in their first 90 days.' },
  'job-post': { base: 70, firstMove: 'Reference the open role and ask what breaks if it stays unfilled another quarter.' },
  'tech-install': { base: 60, firstMove: 'Ask how the new system is landing and what still runs the old way.' },
  other: { base: 40, firstMove: 'Open with the observed change and ask what prompted it.' },
};

const DAY = 86400000;
const dateOnly = (v) => {
  if (v == null) return null;
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
};
const dayNum = (yyyyMmDd) => Date.parse(`${yyyyMmDd}T00:00:00Z`) / DAY;

// Normalize a raw batch event into the shape the watcher scores and
// stores. Accepts snake_case or camelCase keys. Title, source and
// observed_at are required — a signal without them cannot be scored,
// aged or deduped, so a missing one throws with the reason (the watcher
// counts it in the run's failed list, never writes it). An unknown type
// coerces to 'other'; the original rides in detail.originalType.
export function normalizeEvent(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('Signal event is not an object.');
  const title = String(raw.title ?? raw.name ?? '').trim();
  if (!title) throw new Error('Signal event is missing a title.');
  const source = String(raw.source ?? '').trim();
  if (!source) throw new Error(`Signal event "${title}" is missing a source.`);
  const observedRaw = raw.observed_at ?? raw.observedAt ?? null;
  const observedDate = dateOnly(observedRaw);
  if (!observedDate) throw new Error(`Signal event "${title}" is missing a valid observed_at.`);
  const observedAt = new Date(`${observedDate}T00:00:00.000Z`);

  const rawType = String(raw.type ?? '').trim().toLowerCase();
  const known = Object.prototype.hasOwnProperty.call(TAXONOMY, rawType);
  const detail = { ...(raw.detail && typeof raw.detail === 'object' ? raw.detail : {}) };
  if (!known && rawType) detail.originalType = rawType;

  const contactIdRaw = raw.contact_id ?? raw.contactId ?? null;
  return {
    type: known ? rawType : 'other',
    title,
    source,
    observedAt,
    observedDate,
    externalId: raw.external_id ?? raw.externalId ?? null,
    contactId: contactIdRaw === '' ? null : contactIdRaw,
    email: raw.email ? String(raw.email).trim().toLowerCase() : null,
    phone: raw.phone ? String(raw.phone).trim() : null,
    detail,
  };
}

// The identity a key is built over: an explicitly mapped contact wins,
// then the raw contact hints, so the same event maps to the same key on
// every re-run (the watcher resolves the contact BEFORE keying, so a
// mapped event keys on its contact id).
function contactRefFor(event) {
  if (event.contactRef != null && event.contactRef !== '') return String(event.contactRef);
  const cid = event.contactId ?? event.contact_id ?? null;
  if (cid != null && cid !== '') return `contact:${cid}`;
  if (event.email) return `email:${String(event.email).trim().toLowerCase()}`;
  if (event.phone) return `phone:${String(event.phone).trim()}`;
  return '';
}

export function signalKeyFor(event) {
  const e = event || {};
  const parts = [
    String(e.type || 'other'),
    String(e.source || ''),
    e.externalId ?? e.external_id ?? '',
    String(e.title || ''),
    dateOnly(e.observedDate ?? e.observed_at ?? e.observedAt) || '',
    contactRefFor(e),
  ];
  return `sig:${createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 40)}`;
}

// base + recency (≤30d +0; 31–90d −10; >90d −25) + mapped (+10),
// clamped 0..100. `now` is injectable so the table is testable.
export function scoreSignal(event, now = new Date()) {
  const e = event || {};
  const type = Object.prototype.hasOwnProperty.call(TAXONOMY, e.type) ? e.type : 'other';
  let score = TAXONOMY[type].base;
  const observed = dateOnly(e.observedDate ?? e.observed_at ?? e.observedAt);
  const todayStr = dateOnly(now);
  if (observed && todayStr) {
    const age = dayNum(todayStr) - dayNum(observed);
    if (age > 90) score -= 25;
    else if (age > 30) score -= 10;
  }
  const mapped = (e.contactId ?? e.contact_id ?? null) != null || e.mapped === true;
  if (mapped) score += 10;
  return Math.max(0, Math.min(100, score));
}

export function heatFor(score) {
  const n = Number(score) || 0;
  if (n >= 75) return 'hot';
  if (n >= 45) return 'warm';
  return 'cool';
}
