// src/field/proposal-builder.js — Proposal Builder v2 (2026-12-14, Marcos's order: the Classic proposal page was a
// scattered stack of panels with clunky fields; rebuild it as one builder with steps).
// Pure: no database, no imports. Shared by the Classic proposal page (views/tools/field-proposal.ejs) and the ROS
// job proposal page (views/ros/page-job-proposal.ejs) so both shells walk the same steps in the same order:
// Cover -> Estimate -> Measurements -> Photos -> Terms -> Send.
// One rule throughout: a total is always calculated by the server, never typed into a text field, so the words on
// the document can never disagree with the number (the Fortner drift: intro said $9,125, the proposal computed $10,125).

export const BUILDER_STEPS = [
  { key: 'cover', label: 'Cover', hint: 'Cover layout, title and cover photo' },
  { key: 'estimate', label: 'Estimate', hint: 'Options, lines and the price' },
  { key: 'measurements', label: 'Measurements', hint: 'The measure, its totals and waste' },
  { key: 'photos', label: 'Photos', hint: 'Job photos the customer sees' },
  { key: 'terms', label: 'Terms', hint: 'Intro, terms and warranty text' },
  { key: 'send', label: 'Send', hint: 'Make it ready, share it, get it signed' },
];

// The order measurement totals read on the builder chips and the customer document: area first, then the lengths.
export const MEASURE_ORDER = ['squares', 'total_area', 'roof_area', 'pitch', 'ridge', 'hip', 'valley', 'eave', 'rake', 'step_flashing', 'drip_edge', 'facets', 'stories'];

const fmtVal = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
};

// measureChips(totals, labels) -> [{ key, label, value }] for every known key present in totals, in MEASURE_ORDER,
// then any other numeric keys in the order they appear. Non-numeric and null values are skipped: a chip is a fact.
export function measureChips(totals, labels = {}) {
  if (!totals || typeof totals !== 'object') return [];
  const keys = Object.keys(totals);
  const ordered = [...MEASURE_ORDER.filter(k => keys.includes(k)), ...keys.filter(k => !MEASURE_ORDER.includes(k))];
  const out = [];
  for (const k of ordered) {
    const v = totals[k];
    if (v == null || v === '' || typeof v === 'object') continue;
    if (typeof v === 'number' && !Number.isFinite(v)) continue;
    out.push({ key: k, label: labels[k] || k.replace(/_/g, ' '), value: fmtVal(v) });
  }
  return out;
}

const txt = (v) => String(v ?? '').trim().length > 0;

// builderProgress(p) — p is the plain proposal view (Classic) or an ROS-shaped equivalent:
// { status, cover_photo_id, cover_layout, options: [{ ready, below_min_margin }], measure_id, measure_totals,
//   photo_ids: [], intro, terms, warranty }
// Returns { steps: [{ key, label, hint, state, detail }], done, total, pct, ready_to_send }.
// state: 'done' | 'todo' | 'blocked'. Only the Estimate can block sending (unpriced or below its minimum);
// a missing measure or photo is a 'todo', never a block — an each-only proposal is legitimate.
export function builderProgress(p = {}) {
  const options = Array.isArray(p.options) ? p.options : [];
  const unpriced = options.filter(o => !o.ready);
  const belowMin = options.filter(o => o.below_min_margin);
  const estimateBlocked = options.length === 0 || unpriced.length > 0 || belowMin.length > 0;
  const missingTerms = ['intro', 'terms', 'warranty'].filter(k => !txt(p[k]));
  const hasMeasure = p.measure_id != null && p.measure_id !== '' || (p.measure_totals && typeof p.measure_totals === 'object' && Object.keys(p.measure_totals).length > 0);
  const sent = p.status && p.status !== 'draft';

  const steps = BUILDER_STEPS.map(s => {
    let state = 'todo'; let detail = '';
    if (s.key === 'cover') {
      state = (p.cover_photo_id || p.cover_layout === 'minimal') ? 'done' : 'todo';
      detail = state === 'done' ? (p.cover_photo_id ? 'Cover photo picked' : 'Minimal cover, no photo') : 'Pick a cover photo, or choose the Minimal cover';
    } else if (s.key === 'estimate') {
      if (!options.length) { state = 'blocked'; detail = 'No options yet'; }
      else if (unpriced.length) { state = 'blocked'; detail = `${unpriced.length} option${unpriced.length === 1 ? '' : 's'} not priced yet`; }
      else if (belowMin.length) { state = 'blocked'; detail = 'An option is below its minimum margin'; }
      else { state = 'done'; detail = `${options.length} option${options.length === 1 ? '' : 's'} priced`; }
    } else if (s.key === 'measurements') {
      state = hasMeasure ? 'done' : 'todo';
      detail = hasMeasure ? 'Measure attached' : 'No measure attached — typed or each-only quantities still work';
    } else if (s.key === 'photos') {
      const n = Array.isArray(p.photo_ids) ? p.photo_ids.length : 0;
      state = n > 0 ? 'done' : 'todo';
      detail = n > 0 ? `${n} photo${n === 1 ? '' : 's'} in the document` : 'No photos picked yet';
    } else if (s.key === 'terms') {
      state = missingTerms.length === 0 ? 'done' : 'todo';
      detail = missingTerms.length === 0 ? 'Intro, terms and warranty are set' : `Still blank: ${missingTerms.join(', ')}`;
    } else if (s.key === 'send') {
      if (sent) { state = 'done'; detail = `Status: ${String(p.status).replace('_', ' ')}`; }
      else if (estimateBlocked) { state = 'blocked'; detail = 'Price every option before this can go out'; }
      else { state = 'todo'; detail = 'Draft — make it ready or send it'; }
    }
    return { ...s, state, detail };
  });

  const done = steps.filter(s => s.state === 'done').length;
  return { steps, done, total: steps.length, pct: Math.round((done / steps.length) * 100), ready_to_send: !estimateBlocked && !sent };
}

// coverPreview(layout, title) — what the builder's cover card shows while the owner picks a layout.
// The PDF cover itself is rendered by the proposal PDF engine; this is the builder-side mirror of the same choice.
export const COVER_PREVIEWS = {
  classic: { label: 'Classic', note: 'Company block, customer, then the cover photo under the introduction.' },
  minimal: { label: 'Minimal', note: 'Text only: no cover photo.' },
  photo_top: { label: 'Photo on top', note: 'The cover photo opens the document, the title follows.' },
};
export function coverPreview(layout, title) {
  const key = COVER_PREVIEWS[layout] ? layout : 'classic';
  return { layout: key, label: COVER_PREVIEWS[key].label, note: COVER_PREVIEWS[key].note, title: String(title ?? '').trim() || 'Proposal' };
}
