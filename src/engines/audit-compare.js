// Page-content diff between two finished crawls (Compare crawls tab). The issue-level diff already existed; this adds
// what Ahrefs calls HTML/text diffs at the level we store: status, final URL, title, meta description, H1, canonical,
// indexability, word count and a hash of the main text. Pure; the caller loads both crawls.
const strip = (u) => String(u || '').replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase().replace(/^https?:\/\/(www\.)?/, '');
const short = (v, n = 70) => { const s = v == null || v === '' ? '(none)' : String(v); return s.length > n ? `${s.slice(0, n - 1)}...` : s; };

const FIELDS = [
  ['status', 'Status', (p) => (p.error ? 'error' : p.status)],
  ['finalUrl', 'Redirects to', (p) => (p.finalUrl && strip(p.finalUrl) !== strip(p.url) ? p.finalUrl : null)],
  ['title', 'Title', (p) => p.title],
  ['metaDescription', 'Meta description', (p) => p.metaDescription],
  ['h1', 'H1', (p) => p.h1],
  ['canonical', 'Canonical', (p) => p.canonical],
  ['noindex', 'Indexing', (p) => (p.noindex ? 'noindex' : 'index')],
];

export function diffPages(prevPages = [], curPages = [], { limit = 300 } = {}) {
  const prev = new Map(prevPages.map((p) => [strip(p.url), p]));
  const cur = new Map(curPages.map((p) => [strip(p.url), p]));
  const changed = [];
  const counts = { changed: 0, textChanged: 0, added: 0, removed: 0 };
  for (const [key, c] of cur) {
    const p = prev.get(key);
    if (!p) continue;
    const parts = []; const labels = [];
    for (const [, label, get] of FIELDS) {
      const a = get(p); const b = get(c);
      if (String(a ?? '') !== String(b ?? '')) { labels.push(label); parts.push(`${label}: ${short(a)} -> ${short(b)}`); }
    }
    const wa = Number(p.wordCount || 0); const wb = Number(c.wordCount || 0);
    const textHashMoved = p.extra?.textHash && c.extra?.textHash && p.extra.textHash !== c.extra.textHash;
    if (Math.abs(wb - wa) >= Math.max(30, Math.round(wa * 0.15))) { labels.push('Word count'); parts.push(`Words: ${wa} -> ${wb}`); }
    if (textHashMoved) { counts.textChanged++; if (!labels.includes('Word count')) labels.push('Main text'); }
    if (!labels.length) continue;
    counts.changed++;
    if (changed.length < limit) changed.push({ url: c.url, what: labels.join(', '), detail: parts.join(' | ') || 'main text rewritten' });
  }
  const added = []; const removed = [];
  for (const [key, c] of cur) if (!prev.has(key)) { counts.added++; if (added.length < limit) added.push(c.url); }
  for (const [key, p] of prev) if (!cur.has(key)) { counts.removed++; if (removed.length < limit) removed.push(p.url); }
  return { changed, added, removed, counts };
}
