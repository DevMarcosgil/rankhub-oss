/**
 * CompanyCam Pro — Field Pages & Branded Photo Report Builder
 */

import { resolveBrandPalette } from './before-after.js';
import { renderAnnotationsSvg } from './annotations.js';

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const ALLOWED_PAGE_BLOCK_TYPES = new Set([
  'heading',
  'text',
  'photo_grid',
  'before_after',
  'checklist',
  'punchlist',
  'signature',
]);

export function normalizeFieldPageBlocks(blocks = []) {
  if (!Array.isArray(blocks)) return [];
  return blocks.slice(0, 100).map((b, idx) => {
    const type = ALLOWED_PAGE_BLOCK_TYPES.has(b?.type) ? b.type : 'text';
    return {
      id: String(b?.id || `blk_${idx + 1}`),
      type,
      title: b?.title ? String(b.title).trim().slice(0, 180) : '',
      body: b?.body ? String(b.body).trim().slice(0, 4000) : '',
      photo_ids: Array.isArray(b?.photo_ids) ? b.photo_ids.map(Number).filter(Number.isFinite) : [],
      items: Array.isArray(b?.items)
        ? b.items.slice(0, 100).map((it) => ({
            label: String(it?.label || it?.title || '').trim().slice(0, 200),
            checked: Boolean(it?.checked),
            severity: it?.severity ? String(it.severity) : null,
            notes: it?.notes ? String(it.notes).slice(0, 300) : '',
          }))
        : [],
    };
  });
}

export function renderPhotoReportHtml({
  title = 'Field Photo Report',
  job = {},
  brand_key = 'default',
  customBrand = null,
  summary = '',
  photos = [],
  beforeAfterPairs = [],
  checklist = null,
  walkthroughItems = [],
  generatedAt = new Date().toISOString(),
} = {}) {
  const palette = resolveBrandPalette(brand_key, customBrand);
  const safePhotos = Array.isArray(photos) ? photos : [];

  const photoCards = safePhotos
    .map((p, idx) => {
      const tagsHtml = (p.tags || [])
        .map((t) => `<span class="tag">${escapeHtml(t)}</span>`)
        .join('');
      const annSvg =
        Array.isArray(p.annotations) && p.annotations.length > 0
          ? `<div class="ann-overlay">${renderAnnotationsSvg(p.annotations, 800, 600)}</div>`
          : '';
      const meta = [
        p.captured_at ? new Date(p.captured_at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : null,
        p.author_name ? `By ${p.author_name}` : null,
        p.lat != null && p.lng != null ? `GPS ${Number(p.lat).toFixed(5)}, ${Number(p.lng).toFixed(5)}` : null,
      ]
        .filter(Boolean)
        .join(' · ');

      return `<figure class="photo-card">
        <div class="photo-frame">
          ${p.url ? `<img src="${escapeHtml(p.url)}" alt="${escapeHtml(p.caption || `Photo ${idx + 1}`)}" />` : '<div class="photo-placeholder">Photo #' + escapeHtml(p.id) + '</div>'}
          ${annSvg}
        </div>
        <figcaption>
          <div class="cap-title">${escapeHtml(p.caption || `Photo #${idx + 1}`)}</div>
          ${meta ? `<div class="cap-meta">${escapeHtml(meta)}</div>` : ''}
          ${tagsHtml ? `<div class="tag-row">${tagsHtml}</div>` : ''}
        </figcaption>
      </figure>`;
    })
    .join('\n');

  const checklistHtml =
    checklist && Array.isArray(checklist.shots)
      ? `<section class="section">
          <h2>Capture Checklist — ${escapeHtml(checklist.name || 'Inspection')} (${escapeHtml(checklist.required_pct)}% Required Complete)</h2>
          <table class="data-table">
            <thead><tr><th>Shot</th><th>Required</th><th>Status</th><th>Photos</th></tr></thead>
            <tbody>
              ${checklist.shots
                .map(
                  (s) =>
                    `<tr><td>${escapeHtml(s.label)}</td><td>${s.required ? 'Yes' : 'Optional'}</td><td>${s.completed ? 'Complete' : 'Missing'}</td><td>${escapeHtml(s.photo_count)}</td></tr>`
                )
                .join('')}
            </tbody>
          </table>
        </section>`
      : '';

  const punchlistHtml =
    Array.isArray(walkthroughItems) && walkthroughItems.length > 0
      ? `<section class="section">
          <h2>Walkthrough Findings (Draft)</h2>
          <table class="data-table">
            <thead><tr><th>Finding</th><th>Location</th><th>Severity</th><th>Flag</th></tr></thead>
            <tbody>
              ${walkthroughItems
                .map(
                  (it) =>
                    `<tr><td>${escapeHtml(it.title)}</td><td>${escapeHtml(it.location || '—')}</td><td>${escapeHtml(it.severity || 'low')}</td><td>${it.needs_bid ? 'Needs Bid' : 'Draft'}</td></tr>`
                )
                .join('')}
            </tbody>
          </table>
        </section>`
      : '';

  const baHtml =
    Array.isArray(beforeAfterPairs) && beforeAfterPairs.length > 0
      ? `<section class="section">
          <h2>Before &amp; After Comparisons</h2>
          <div class="ba-list">
            ${beforeAfterPairs
              .map(
                (pair) =>
                  `<div class="ba-item"><strong>${escapeHtml(pair.title)}</strong><span>${escapeHtml(pair.before_label || 'BEFORE')} → ${escapeHtml(pair.after_label || 'AFTER')} (${escapeHtml(pair.layout_mode)})</span></div>`
              )
              .join('')}
          </div>
        </section>`
      : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  :root { --primary: ${palette.primary}; --accent: ${palette.accent}; --text: #111827; --muted: #4B5563; --border: #E5E7EB; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; color: var(--text); background: #FFFFFF; line-height: 1.45; }
  .report-header { background: var(--primary); color: #FFFFFF; padding: 28px 32px; border-bottom: 5px solid var(--accent); }
  .report-header h1 { margin: 0 0 6px; font-size: 24px; }
  .brand-line { font-size: 13px; opacity: 0.9; }
  .meta-bar { display: flex; flex-wrap: wrap; gap: 16px; padding: 14px 32px; background: #F9FAFB; border-bottom: 1px solid var(--border); font-size: 13px; color: var(--muted); }
  .container { max-width: 1040px; margin: 0 auto; padding: 24px 32px 48px; }
  .summary { background: #F8FAFC; border-left: 4px solid var(--accent); padding: 14px 18px; border-radius: 6px; margin-bottom: 24px; }
  .section { margin-top: 28px; page-break-inside: avoid; }
  .section h2 { font-size: 17px; color: var(--primary); border-bottom: 2px solid var(--border); padding-bottom: 6px; margin: 0 0 14px; }
  .photo-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 18px; }
  .photo-card { margin: 0; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; background: #FFFFFF; page-break-inside: avoid; }
  .photo-frame { position: relative; aspect-ratio: 4/3; background: #111827; overflow: hidden; }
  .photo-frame img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .photo-placeholder { width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; color: #9CA3AF; font-size: 14px; }
  .ann-overlay { position: absolute; inset: 0; pointer-events: none; }
  .ann-overlay svg { width: 100%; height: 100%; }
  figcaption { padding: 10px 12px; }
  .cap-title { font-weight: 600; font-size: 14px; }
  .cap-meta { font-size: 12px; color: var(--muted); margin-top: 3px; }
  .tag-row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .tag { background: #EFF6FF; color: #1D4ED8; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }
  .data-table { width: 100%; border-collapse: collapse; font-size: 13px; }
  .data-table th, .data-table td { border: 1px solid var(--border); padding: 8px 10px; text-align: left; }
  .data-table th { background: #F3F4F6; }
  .ba-list { display: grid; gap: 10px; }
  .ba-item { display: flex; justify-content: space-between; padding: 10px 14px; border: 1px solid var(--border); border-radius: 6px; font-size: 13px; }
  @media print { body { background: #FFF; } .report-header { -webkit-print-color-adjust: exact; print-color-adjust: exact; } }
</style>
</head>
<body>
  <header class="report-header">
    <h1>${escapeHtml(title)}</h1>
    <div class="brand-line">${escapeHtml(palette.name)} · ${escapeHtml(palette.badge)}</div>
  </header>
  <div class="meta-bar">
    <span><strong>Job:</strong> ${escapeHtml(job.name || `Job #${job.id || '—'}`)}</span>
    ${job.address ? `<span><strong>Address:</strong> ${escapeHtml(job.address)}</span>` : ''}
    <span><strong>Photos:</strong> ${safePhotos.length}</span>
    <span><strong>Generated:</strong> ${escapeHtml(new Date(generatedAt).toLocaleDateString('en-US'))}</span>
  </div>
  <main class="container">
    ${summary ? `<div class="summary">${escapeHtml(summary)}</div>` : ''}
    <section class="section">
      <h2>Photo Documentation (${safePhotos.length})</h2>
      <div class="photo-grid">${photoCards || '<p>No photos selected for this report.</p>'}</div>
    </section>
    ${baHtml}
    ${checklistHtml}
    ${punchlistHtml}
  </main>
</body>
</html>`;
}
