// XML sitemap for a native site (GHL parity W5.4, D-A1-160). Pure: no database, no network. Only published, public pages and live posts
// reach this file (the caller filters); everything printed is XML-escaped; at most 50,000 addresses (the sitemap protocol limit).
export const SITEMAP_MAX = 50000;
export const xmlEsc = (s) => String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const day = (d) => { const t = d ? new Date(d) : null; return t && !Number.isNaN(t.getTime()) ? t.toISOString().slice(0, 10) : ''; };
// entries: a path string, or { path, lastmod }.
export function sitemapXml(origin, base, entries) {
  const nl = String.fromCharCode(10);
  const urls = entries.slice(0, SITEMAP_MAX).map((e) => {
    const path = typeof e === 'string' ? e : e.path; const last = typeof e === 'string' ? '' : day(e.lastmod);
    return `<url><loc>${xmlEsc(origin + base + path)}</loc>${last ? `<lastmod>${last}</lastmod>` : ''}</url>`;
  }).join(nl);
  return `<?xml version="1.0" encoding="UTF-8"?>${nl}<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${nl}${urls}${nl}</urlset>${nl}`;
}
// A page is listed only when it is published and its own settings do not ask search engines to skip it.
function listedContent(row) {
  if (!row?.published_content) return null;
  try {
    const content = JSON.parse(row.published_content);
    return content && typeof content === 'object' && !content.seo?.noindex ? content : null;
  } catch { return null; }
}

export const pageListed = (row) => listedContent(row) !== null;

// Keep the first published page at the root even if it opts out of public discovery.
// Draft saves update updated_at, so it cannot tell us when the public snapshot changed.
export function publishedPageEntries(pages) {
  return pages.flatMap((page, index) => {
    const content = listedContent(page);
    return content ? [{ path: index === 0 ? '/' : `/${page.slug}`, page, content }] : [];
  });
}
