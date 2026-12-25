/**
 * CompanyCam Pro — Hierarchical Smart Tagging & Filter Engine
 */

export const STANDARD_TAG_TAXONOMY = {
  phase: ['Before', 'During', 'After', 'Final Walk'],
  elevation: ['Front Elevation', 'Rear Elevation', 'Left Elevation', 'Right Elevation', 'Roof Top', 'Interior', 'Attic'],
  component: ['Shingles', 'Metal Panel', 'Membrane', 'Ridge', 'Valley', 'Flashing', 'Pipe Boot', 'Gutter', 'Soffit', 'Fascia', 'Decking', 'Drainage'],
  issue: ['Hail Damage', 'Wind Damage', 'Active Leak', 'Ponding', 'Wear & Tear', 'Safety Hazard', 'Needs Bid'],
  trade: ['Roofing', 'Commercial Roofing', 'Property Maintenance', 'Facility', 'Realty'],
};

export function normalizeTag(raw) {
  return String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 48);
}

export function normalizeTags(tags = []) {
  const seen = new Map();
  for (const t of Array.isArray(tags) ? tags : []) {
    const clean = normalizeTag(t);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) seen.set(key, clean);
  }
  return Array.from(seen.values());
}

const AUTO_TAG_PATTERNS = [
  { regex: /\b(before|pre[- ]?work|existing)\b/i, tag: 'Before' },
  { regex: /\b(after|complete|completed|finished|post[- ]?work)\b/i, tag: 'After' },
  { regex: /\b(during|in[- ]?progress|tear[- ]?off|install)\b/i, tag: 'During' },
  { regex: /\b(hail|bruise|spatter|impact)\b/i, tag: 'Hail Damage' },
  { regex: /\b(wind|crease|blown|missing shingle|lifted)\b/i, tag: 'Wind Damage' },
  { regex: /\b(leak|water stain|moisture|drip|wet)\b/i, tag: 'Active Leak' },
  { regex: /\b(pond|ponding|standing water|drain|scupper)\b/i, tag: 'Ponding' },
  { regex: /\b(flashing|chimney|counter[- ]?flash|step flash)\b/i, tag: 'Flashing' },
  { regex: /\b(boot|pipe|vent|stack|collar)\b/i, tag: 'Pipe Boot' },
  { regex: /\b(ridge|hip|cap)\b/i, tag: 'Ridge' },
  { regex: /\b(valley)\b/i, tag: 'Valley' },
  { regex: /\b(gutter|downspout|eave|drip edge)\b/i, tag: 'Gutter' },
  { regex: /\b(attic|decking|sheathing|rafter)\b/i, tag: 'Attic' },
  { regex: /\b(needs[_ -]?bid|extra finding|out of scope)\b/i, tag: 'Needs Bid' },
  { regex: /\b(safety|ppe|harness|cone|hazard|osha)\b/i, tag: 'Safety Hazard' },
];

export function suggestAutoTags(photo = {}) {
  const haystack = [
    photo.filename || '',
    photo.caption || '',
    photo.shot_key || '',
    photo.notes || '',
  ].join(' ').replace(/[_.\/-]+/g, ' ');
  const suggested = new Set(normalizeTags(photo.tags || []));
  for (const rule of AUTO_TAG_PATTERNS) {
    if (rule.regex.test(haystack)) suggested.add(rule.tag);
  }
  return Array.from(suggested);
}

export function applyBulkTags(photos = [], { add = [], remove = [] } = {}) {
  const addClean = normalizeTags(add);
  const removeKeys = new Set(normalizeTags(remove).map((t) => t.toLowerCase()));

  return photos.map((p) => {
    const existing = normalizeTags(p.tags || []).filter((t) => !removeKeys.has(t.toLowerCase()));
    const merged = normalizeTags([...existing, ...addClean]);
    return { ...p, tags: merged };
  });
}

export function filterPhotos(photos = [], filters = {}) {
  const list = Array.isArray(photos) ? photos : [];
  const reqTags = normalizeTags(filters.tags || []).map((t) => t.toLowerCase());
  const matchMode = filters.tagMode === 'any' ? 'any' : 'all';
  const q = String(filters.q || '').trim().toLowerCase();
  const jobId = filters.job_id != null ? Number(filters.job_id) : null;
  const userId = filters.user_id != null ? Number(filters.user_id) : null;
  const hasAnnotations = filters.has_annotations;
  const fromTs = filters.from ? Date.parse(filters.from) : null;
  const toTs = filters.to ? Date.parse(filters.to) : null;

  return list.filter((p) => {
    if (jobId !== null && Number(p.job_id) !== jobId) return false;
    if (userId !== null && Number(p.uploaded_by ?? p.user_id) !== userId) return false;
    if (hasAnnotations === true && !(p.annotation_count > 0 || (p.annotations && p.annotations.length > 0))) return false;
    if (fromTs && Number.isFinite(fromTs)) {
      const ts = Date.parse(p.captured_at || p.created_at || 0);
      if (ts < fromTs) return false;
    }
    if (toTs && Number.isFinite(toTs)) {
      const ts = Date.parse(p.captured_at || p.created_at || 0);
      if (ts > toTs) return false;
    }
    if (reqTags.length > 0) {
      const pTagSet = new Set(normalizeTags(p.tags || []).map((t) => t.toLowerCase()));
      const ok = matchMode === 'any' ? reqTags.some((t) => pTagSet.has(t)) : reqTags.every((t) => pTagSet.has(t));
      if (!ok) return false;
    }
    if (q) {
      const text = [p.caption, p.filename, p.job_name, p.author_name, ...(p.tags || [])]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!text.includes(q)) return false;
    }
    return true;
  });
}
