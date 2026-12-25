// Blog rules and drawing (GHL parity wave 2, lane 11). Pure: no database, no network.
// A post body is plain text with a small markup, so there is no HTML to sanitize and nothing a writer types can become script:
//   a blank line starts a paragraph     ## and ### make headings     - at the start of a line makes a list item     > makes a quote
//   ![alt](https://image)  a picture    **bold**    [text](https://link)  a link (https, http, mailto, tel or a path only)
import * as cheerio from 'cheerio';
import * as R from './rules.js';
import { bad, esc } from './rules.js';

export const POST_STATUSES = ['draft', 'scheduled', 'published'];

export function cleanPost(input) {
  const title = R.text(input.title, { max: 200, min: 1, label: 'Title' });
  const status = R.pick(input.status, POST_STATUSES, 'draft', 'Status');
  let publishAt = null;
  if (input.publish_at) {
    const t = Date.parse(String(input.publish_at));
    if (Number.isNaN(t)) bad('Publish date is not a date. Use a form like 2026-11-05T09:00');
    publishAt = new Date(t);
  }
  if (status === 'scheduled' && !publishAt) bad('Pick a date and time to schedule this post');
  const body = R.text(input.body, { max: 60000, label: 'Post', multiline: true });
  const author = R.text(input.author_name, { max: 80, label: 'Author' });
  return {
    slug: R.slugOf(input.slug || title, { max: 80, label: 'Post address' }), title, status, publish_at: publishAt,
    excerpt: R.text(input.excerpt, { max: 400, label: 'Summary' }) || summarize(body),
    body, image_url: R.mediaUrl(input.image_url, { label: 'Cover image' }), author_name: author, author_slug: author ? R.slugOf(author, { max: 60, allowEmpty: true }) : '',
    canonical_url: R.href(input.canonical_url, { label: 'Canonical address', shortcuts: false, httpsOnly: true }),
    meta_title: R.text(input.meta_title, { max: 120, label: 'Search title' }), meta_description: R.text(input.meta_description, { max: 320, label: 'Search description' }),
    noindex: R.flag(input.noindex) ? 1 : 0,
  };
}
export function summarize(body, max = 200) {
  const plain = String(body).replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*#>-]/g, '').replace(/\s+/g, ' ').trim();
  return plain.length <= max ? plain : `${plain.slice(0, max - 1).replace(/\s+\S*$/, '')}...`;
}
export const isLive = (post, nowMs = Date.now()) => post.status === 'published' || (post.status === 'scheduled' && post.publish_at && new Date(post.publish_at).getTime() <= nowMs);

function inline(s) {
  return String(s).split(/(\*\*[^*\n]{1,200}\*\*|\[[^\]\n]{1,100}\]\([^)\s]{1,500}\))/).map((p) => {
    let m;
    if ((m = /^\*\*([^*\n]+)\*\*$/.exec(p))) return `<strong>${esc(m[1])}</strong>`;
    if ((m = /^\[([^\]\n]+)\]\(([^)\s]+)\)$/.exec(p))) {
      let h = ''; try { h = R.href(m[2], { shortcuts: false }); } catch { h = ''; }
      return h ? `<a href="${esc(h)}" rel="noopener nofollow ugc"${/^https?:/i.test(h) ? ' target="_blank"' : ''}>${esc(m[1])}</a>` : esc(m[1]);
    }
    return esc(p);
  }).join('');
}
export function renderPostBody(body) {
  const blocks = String(body).replace(/\r\n?/g, '\n').split(/\n{2,}/);
  return blocks.map((raw) => {
    const b = raw.trim();
    if (!b) return '';
    let m;
    if ((m = /^(#{2,3})\s+(.{1,200})$/.exec(b))) return `<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`;
    if ((m = /^!\[([^\]\n]{0,200})\]\((https:\/\/[^)\s"'<>]{1,500})\)$/.exec(b))) return `<figure><img src="${esc(m[2])}" alt="${esc(m[1])}" loading="lazy"></figure>`;
    const lines = b.split('\n');
    if (lines.every((l) => /^[-*]\s+/.test(l))) return `<ul>${lines.map((l) => `<li>${inline(l.replace(/^[-*]\s+/, ''))}</li>`).join('')}</ul>`;
    if (lines.every((l) => /^>\s?/.test(l))) return `<blockquote>${lines.map((l) => inline(l.replace(/^>\s?/, ''))).join('<br>')}</blockquote>`;
    return `<p>${lines.map(inline).join('<br>')}</p>`;
  }).join('\n');
}

const rfc822 = (d) => new Date(d).toUTCString();
const xml = (s) => String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// RSS 2.0 for a blog. Everything is XML-escaped; links are absolute.
export function rssXml({ title, description, siteUrl, feedUrl, posts }) {
  const items = posts.map((p) => {
    const link = `${siteUrl}/blog/${p.slug}`;
    return `<item><title>${xml(p.title)}</title><link>${xml(link)}</link><guid isPermaLink="true">${xml(link)}</guid><pubDate>${rfc822(p.publish_at || p.created_at)}</pubDate>${p.author_name ? `<dc:creator>${xml(p.author_name)}</dc:creator>` : ''}${p.category_name ? `<category>${xml(p.category_name)}</category>` : ''}<description>${xml(p.excerpt || summarize(p.body || ''))}</description></item>`;
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>${xml(title)}</title><link>${xml(siteUrl)}</link><description>${xml(description || title)}</description><language>en</language><atom:link href="${xml(feedUrl)}" rel="self" type="application/rss+xml"/>${items}</channel></rss>\n`;
}

// Turn an article page (HTML) into the post markup above. The writer always imports their own page; scripts, forms, nav and ads are dropped.
export function articleFromHtml(html, baseUrl) {
  const $ = cheerio.load(String(html).slice(0, 3 * 1024 * 1024));
  const abs = (u) => { try { const x = new URL(u, baseUrl); return x.protocol === 'https:' ? x.toString() : ''; } catch { return ''; } };
  const title = (($('meta[property="og:title"]').attr('content') || $('h1').first().text() || $('title').first().text() || 'Imported post')).replace(/\s+/g, ' ').trim().slice(0, 200);
  const image = abs($('meta[property="og:image"]').attr('content'));
  const author = ($('meta[name="author"]').attr('content') || $('[rel="author"]').first().text() || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const when = $('meta[property="article:published_time"]').attr('content') || $('time[datetime]').first().attr('datetime') || '';
  const canonical = abs($('link[rel="canonical"]').attr('href'));
  const root = $('article').first().length ? $('article').first() : ($('main').first().length ? $('main').first() : $('body'));
  root.find('script,style,noscript,nav,footer,aside,form,iframe,svg,[aria-hidden="true"]').remove();
  const out = [];
  const inl = (el) => $(el).contents().map((_, n) => {
    if (n.type === 'text') return $(n).text().replace(/\s+/g, ' ');
    const tag = n.tagName?.toLowerCase();
    if (tag === 'strong' || tag === 'b') return `**${$(n).text().replace(/\s+/g, ' ').trim()}**`;
    if (tag === 'a') { const h = abs($(n).attr('href')); const t = $(n).text().replace(/\s+/g, ' ').trim(); return h && t ? `[${t.replace(/[[\]]/g, '')}](${h})` : t; }
    if (tag === 'br') return '\n';
    return $(n).text().replace(/\s+/g, ' ');
  }).get().join('').trim();
  const walk = (node) => {
    $(node).children().each((_, el) => {
      const tag = el.tagName?.toLowerCase();
      if (/^h[1-6]$/.test(tag)) { const t = $(el).text().replace(/\s+/g, ' ').trim(); if (t && tag !== 'h1') out.push(`${tag === 'h2' ? '##' : '###'} ${t}`); }
      else if (tag === 'p') { const t = inl(el); if (t) out.push(t); }
      else if (tag === 'blockquote') { const t = $(el).text().replace(/\s+/g, ' ').trim(); if (t) out.push(`> ${t}`); }
      else if (tag === 'ul' || tag === 'ol') { const items = $(el).children('li').map((_i, li) => `- ${$(li).text().replace(/\s+/g, ' ').trim()}`).get().filter((x) => x.length > 2); if (items.length) out.push(items.join('\n')); }
      else if (tag === 'img') { const s = abs($(el).attr('src') || $(el).attr('data-src')); if (s) out.push(`![${($(el).attr('alt') || '').replace(/[[\]]/g, '').slice(0, 200)}](${s})`); }
      else if (tag === 'figure') { const img = $(el).find('img').first(); const s = abs(img.attr('src') || img.attr('data-src')); if (s) out.push(`![${(img.attr('alt') || '').replace(/[[\]]/g, '').slice(0, 200)}](${s})`); }
      else walk(el);
    });
  };
  walk(root[0]);
  const body = out.join('\n\n').slice(0, 60000);
  return { title, image, author, published: Number.isNaN(Date.parse(when)) ? null : new Date(when), canonical, body, excerpt: summarize(body) };
}
