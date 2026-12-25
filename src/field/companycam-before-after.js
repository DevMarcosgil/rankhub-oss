// src/field/companycam-before-after.js
// CompanyCam Upgrade Wave 1: Smart Before/After auto-pairing (GPS proximity + stage + tag + time),
// comparison card layout builder (split-slider, side-by-side, stacked), and strict input validation.
// Node 22 ESM, zero external deps.

export const COMPARISON_LAYOUTS = Object.freeze(['split', 'side-by-side', 'stacked']);

function haversineMeters(lat1, lng1, lat2, lng2) {
  if (![lat1, lng1, lat2, lng2].every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  return [...new Set(tags.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean))];
}

function parseMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  const ms = Date.parse(String(val || ''));
  return Number.isFinite(ms) ? ms : null;
}

export function suggestBeforeAfterPairs(photos = [], { maxDistanceMeters = 35, maxSuggestions = 20 } = {}) {
  const list = Array.isArray(photos) ? photos : [];
  const befores = list.filter((p) => String(p?.stage || '').toLowerCase() === 'before');
  const afters = list.filter((p) => String(p?.stage || '').toLowerCase() === 'after');
  const candidates = [];

  for (const b of befores) {
    const bTags = new Set(normalizeTags(b.tags));
    const bTime = parseMs(b.taken_at);
    for (const a of afters) {
      if (b.job_id && a.job_id && Number(b.job_id) !== Number(a.job_id)) continue;
      if (b.workspace_id && a.workspace_id && Number(b.workspace_id) !== Number(a.workspace_id)) continue;
      const aTime = parseMs(a.taken_at);
      if (bTime !== null && aTime !== null && aTime < bTime) continue;

      let score = 0;
      const reasons = [];

      const dist = haversineMeters(Number(b.lat), Number(b.lng), Number(a.lat), Number(a.lng));
      if (dist !== null) {
        if (dist <= maxDistanceMeters) {
          score += Math.round(50 * (1 - dist / (maxDistanceMeters + 1)));
          reasons.push(`GPS within ${Math.round(dist)}m`);
        } else {
          continue;
        }
      }

      if (b.room_id && a.room_id && String(b.room_id) === String(a.room_id)) {
        score += 35;
        reasons.push('Same room/zone');
      }

      const aTags = normalizeTags(a.tags);
      const sharedTags = aTags.filter((t) => bTags.has(t));
      if (sharedTags.length > 0) {
        score += Math.min(30, sharedTags.length * 15);
        reasons.push(`Shared tags: ${sharedTags.join(', ')}`);
      }

      if (score > 0 || (dist === null && b.job_id && a.job_id && Number(b.job_id) === Number(a.job_id))) {
        candidates.push({
          before_photo_id: b.id,
          after_photo_id: a.id,
          score: Math.max(10, score),
          distance_m: dist === null ? null : Math.round(dist * 10) / 10,
          shared_tags: sharedTags,
          reasons: reasons.length ? reasons : ['Same job chronology'],
        });
      }
    }
  }

  candidates.sort((x, y) => y.score - x.score);
  const usedBefore = new Set();
  const usedAfter = new Set();
  const pairs = [];
  for (const c of candidates) {
    if (usedBefore.has(c.before_photo_id) || usedAfter.has(c.after_photo_id)) continue;
    usedBefore.add(c.before_photo_id);
    usedAfter.add(c.after_photo_id);
    pairs.push(c);
    if (pairs.length >= maxSuggestions) break;
  }
  return pairs;
}

export function buildComparisonCardModel({
  beforePhoto,
  afterPhoto,
  layout = 'split',
  title = '',
  showDates = true,
  brandLabel = '',
} = {}) {
  if (!beforePhoto || !afterPhoto) {
    return { ok: false, error: 'Both beforePhoto and afterPhoto are required' };
  }
  if (beforePhoto.workspace_id && afterPhoto.workspace_id && Number(beforePhoto.workspace_id) !== Number(afterPhoto.workspace_id)) {
    return { ok: false, error: 'Cross-workspace photo pairing is not allowed' };
  }
  const cleanLayout = COMPARISON_LAYOUTS.includes(layout) ? layout : 'split';
  return {
    ok: true,
    card: {
      layout: cleanLayout,
      title: String(title || '').trim().slice(0, 140),
      brandLabel: String(brandLabel || '').trim().slice(0, 80),
      showDates: Boolean(showDates),
      before: {
        id: beforePhoto.id,
        url: String(beforePhoto.url || ''),
        caption: String(beforePhoto.caption || '').slice(0, 240),
        takenAt: beforePhoto.taken_at || null,
        label: 'Before',
      },
      after: {
        id: afterPhoto.id,
        url: String(afterPhoto.url || ''),
        caption: String(afterPhoto.caption || '').slice(0, 240),
        takenAt: afterPhoto.taken_at || null,
        label: 'After',
      },
    },
  };
}
