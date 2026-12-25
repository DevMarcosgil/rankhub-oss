/** AISEO-188: review explicitly logged observations; never fetch, notify, or infer a rollout. */
const METHODS = new Set(['primary_source', 'repeat_observation']);
const CATEGORIES = new Set(['citation_mix', 'new_surface', 'presentation', 'access', 'other']);
const MAX_ENTRIES = 2000;

function day(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === value ? value : null;
}

function plain(value, length) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/\s+/g, ' ');
  return cleaned.length > 0 && cleaned.length <= length ? cleaned : null;
}

function evidence(value, observedBy) {
  const raw = typeof value === 'object' && value !== null ? plain(value.url, 2048) : null;
  if (!raw || /\s/.test(raw)) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) return null;
  const accessedOn = value.accessedOn == null ? null : day(value.accessedOn);
  if (value.accessedOn != null && (!accessedOn || accessedOn > observedBy)) return null;
  return { url: url.href, title: plain(value.title, 180), accessedOn };
}

function verified(value, date, original, cutoff) {
  if (value == null || typeof value !== 'object') return null;
  const reviewedOn = day(value.reviewedOn);
  if (!reviewedOn || reviewedOn < date || reviewedOn > cutoff || !METHODS.has(value.method)) return null;
  const summary = plain(value.summary, 1200);
  const source = evidence(value.source, reviewedOn);
  if (!summary || !source) return null;
  if (value.method === 'repeat_observation'
    && (!source.accessedOn || source.accessedOn <= (original.accessedOn ?? date))) return null;
  return { reviewedOn, method: value.method, summary, source };
}

export function reviewEngineChanges(entries, { month } = {}) {
  if (typeof month !== 'string' || !day(`${month}-01`)) throw new TypeError('month must be YYYY-MM');
  if (!Array.isArray(entries) || entries.length > MAX_ENTRIES) throw new TypeError('entries must be an array of at most 2000 observations');

  // Lexical upper bound, not a stored date. All actual input dates are verified separately.
  const cutoff = `${month}-31`;
  const ids = new Map();
  for (const item of entries) {
    const date = day(item?.date);
    if (date && date > cutoff) continue;
    const id = plain(item?.id, 100);
    if (id) ids.set(id, (ids.get(id) ?? 0) + 1);
  }

  const current = [], unresolvedPrior = [], issues = [];
  let excluded = 0;
  for (let index = 0; index < entries.length; index++) {
    const item = entries[index];
    const id = plain(item?.id, 100);
    const date = day(item?.date);
    if (date && date > cutoff) continue;
    const engine = plain(item?.engine, 100);
    const observed = plain(item?.observed, 1200);
    const category = item?.category ?? 'other';
    const source = date && evidence(item?.source, date);
    const errors = [];
    if (!id) errors.push('missing_id');
    else if (ids.get(id) !== 1) errors.push('duplicate_id');
    if (!date) errors.push('invalid_date');
    if (!engine) errors.push('missing_engine');
    if (!observed) errors.push('missing_observation');
    if (!CATEGORIES.has(category)) errors.push('invalid_category');
    if (!source) errors.push('missing_or_invalid_source');
    if (errors.length) { excluded++; issues.push({ index, id, errors }); continue; }

    const verification = verified(item.verification, date, source, cutoff);
    const verificationOn = day(item.verification?.reviewedOn);
    if (!verification && item.verification != null && (!verificationOn || verificationOn <= cutoff)) {
      issues.push({ index, id, errors: ['incomplete_or_invalid_verification'] });
    }
    const row = { id, engine, date, category, observed, source, status: verification ? 'verified' : 'pending', verification };
    if (date.startsWith(`${month}-`)) current.push(row);
    else if (!verification) unresolvedPrior.push(row);
  }

  const latestFirst = (a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id);
  current.sort(latestFirst);
  unresolvedPrior.sort(latestFirst);
  const verifiedCount = current.filter(row => row.status === 'verified').length;
  const pending = current.length - verifiedCount;
  const actions = [];
  if (pending || unresolvedPrior.length) actions.push({
    id: 'verify_pending', step: 'Open the evidence for pending entries. Record an official source or recheck the same prompt, location, device and sign-in state on a later day; capture the outcome and evidence link.',
  });
  if (verifiedCount) actions.push({
    id: 'review_verified', step: 'Open the reviewed evidence. Compare the affected prompt or surface with the existing baseline and choose a follow-up test; do not treat one observation as engine-wide change.',
  });
  if (issues.length) actions.push({
    id: 'repair_evidence', step: 'Correct the flagged dates, evidence links or duplicate IDs before counting those records as verified.',
  });
  if (!current.length && !unresolvedPrior.length) actions.push({
    id: 'check_baseline', step: 'Revisit your saved prompt and surface baseline this month; no logged observations is not evidence that the engines did not change.',
  });

  return {
    month,
    status: current.length ? 'observations_logged' : 'no_observations_logged',
    counts: { verified: verifiedCount, pending, excluded },
    entries: current, unresolvedPrior, issues, actions,
    method: 'Operator-curated evidence as of the requested month end. Verified means an operator documented a source or later recheck, not proof of an engine-wide rollout. No automatic checks or notifications.',
  };
}
