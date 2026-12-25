// src/field/files-rules.js — lane F (2026-10-30): pure rules for the file manager list. No database.
// Sort by name, size or date either way, filter by kind (PDF, image), read the ids of a bulk selection, and build the
// list the preview dialog pages through.
export const SORTS = ['date', 'name', 'size'];
export const KINDS = ['pdf', 'image', 'other'];

export const kindOf = mime => {
  const m = String(mime || '').toLowerCase();
  return m === 'application/pdf' ? 'pdf' : m.startsWith('image/') ? 'image' : 'other';
};

export function sortDocs(rows, sort = 'date', dir = 'desc') {
  const key = SORTS.includes(sort) ? sort : 'date';
  const sign = dir === 'asc' ? 1 : -1;
  const val = d => (key === 'name' ? String(d.name || '').toLowerCase() : key === 'size' ? Number(d.size_bytes || 0) : new Date(d.created_at || 0).getTime());
  return [...rows].sort((a, b) => {
    const x = val(a); const y = val(b);
    const c = typeof x === 'string' ? x.localeCompare(y, 'en') : x - y;
    return c * sign || Number(b.id || 0) - Number(a.id || 0);
  });
}

export function filterKind(rows, kind) {
  return KINDS.includes(kind) ? rows.filter(d => kindOf(d.mime) === kind) : rows;
}

// Ids from a form (repeated field, comma list or one value): positive integers, no repeats, at most 200.
export function parseIds(v) {
  const list = Array.isArray(v) ? v : String(v ?? '').split(',');
  const out = [];
  for (const x of list) {
    const n = Number(String(x).trim());
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
    if (out.length >= 200) break;
  }
  return out;
}

// The rows the preview dialog can show (images and PDFs), with the thumbnail and full URLs.
export function previewItems(rows) {
  return rows.filter(d => kindOf(d.mime) !== 'other').map(d => ({
    id: d.id, name: d.name, kind: kindOf(d.mime), thumb: kindOf(d.mime) === 'image' ? `${d.download_url}?inline=1` : (d.status_view === 'failed' ? null : `${d.download_url}?thumb=1`),
    src: `${d.download_url}?inline=1`, download: d.download_url, size_label: d.size_label,
  }));
}

// What a bulk action did, in words for the flash line.
export function bulkSummary(verb, done, failed) {
  const n = done.length;
  const base = `${verb} ${n} file${n === 1 ? '' : 's'}.`;
  return failed.length ? `${base} ${failed.length} not changed: ${failed.map(f => f.reason).filter((r, i, a) => a.indexOf(r) === i).join('; ')}` : base;
}

// RX-w2-37: the upload status shown beside a file. 'ready' = usable (every file at upload; a PDF once its page-count check is done),
// 'processing' = a PDF waiting for that check, 'failed' = the check could not read it (the file is still stored and can be downloaded).
// A file still 'processing' after 15 minutes is shown as failed: the job that checks it did not run, and the list must not wait forever.
export const STATUSES = ['ready', 'processing', 'failed'];
export const PROCESSING_STALE_MS = 15 * 60 * 1000;
export const STALE_NOTE = 'Checking this file did not finish. It can still be downloaded.';
export function statusView(row, now = Date.now()) {
  const s = String(row?.status || 'ready');
  if (s === 'processing') {
    const made = new Date(row.created_at || 0).getTime();
    return made && now - made > PROCESSING_STALE_MS ? { status: 'failed', note: STALE_NOTE } : { status: 'processing', note: '' };
  }
  if (s === 'failed') return { status: 'failed', note: String(row.status_error || '').trim() || 'This file could not be checked. It can still be downloaded.' };
  return { status: 'ready', note: '' };
}
