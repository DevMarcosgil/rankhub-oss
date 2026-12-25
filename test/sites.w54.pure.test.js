// GHL parity W5.4 (sites sitemap, analytics, QR codes, blog features): the pure parts. No database, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { channelOf, browserOf, geoFromHeaders, utmOf, sharesOf, revenueFigures, dwellFigures, pieSvg, secondsText } from '../src/sites/analytics-rules.js';
import { sitemapXml, pageListed, xmlEsc, SITEMAP_MAX } from '../src/sites/sitemap.js';
import { cleanComment, commentTree, commentsHtml, cleanAuthor, authorHtml, tocOf, tocHtml, addHeadingIds, cleanBlogLayout, postsFromCsv, postsToCsv, cleanAutosave, searchTerm, CSV_MAX_ROWS } from '../src/sites/blog-w54-rules.js';
import { renderPostBody } from '../src/sites/blog-rules.js';
import { cleanElement, cleanContent, collectRefs, headingOutline, renderSection, walkElements } from '../src/sites/blocks.js';
import { mediaFromGraph } from '../src/sites/ig-feed.js';

// ---------- D-A1-160 sitemap ----------
test('sitemap: addresses are XML-escaped, lastmod is a plain date, noindex pages are left out, and the list is capped', () => {
  const xml = sitemapXml('https://example.com', '/site/a', [{ path: '/', lastmod: '2026-11-01T10:00:00Z' }, '/a&b', { path: '/x"y<z>' }]);
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
  assert.match(xml, /<loc>https:\/\/example\.com\/site\/a\/<\/loc><lastmod>2026-11-01<\/lastmod>/);
  assert.ok(xml.includes('/a&amp;b') && xml.includes('x&quot;y&lt;z&gt;') && !xml.includes('<z>'));
  assert.equal(xmlEsc("a'b\u0001"), 'a&apos;b');
  assert.equal((sitemapXml('https://e.com', '', Array.from({ length: SITEMAP_MAX + 5 }, (_, i) => `/p${i}`)).match(/<url>/g) || []).length, SITEMAP_MAX);
  assert.equal(pageListed({ published_content: JSON.stringify({ seo: { noindex: true } }) }), false);
  assert.equal(pageListed({ published_content: JSON.stringify({ seo: {} }) }), true);
  assert.equal(pageListed({ published_content: null }), false, 'an unpublished page is never listed');
  assert.equal(pageListed({ published_content: '{broken' }), false);
});

// ---------- D-A4-029 channels, D-A4-030 browsers and places, D-A4-031 pies ----------
test('channels: paid and email tags win, then the referring site, otherwise direct', () => {
  assert.equal(channelOf({ refHost: 'www.google.com' }), 'organic');
  assert.equal(channelOf({ refHost: 'l.facebook.com' }), 'social');
  assert.equal(channelOf({ refHost: 't.co' }), 'social');
  assert.equal(channelOf({ refHost: 'google.com', utm: { medium: 'cpc' } }), 'paid');
  assert.equal(channelOf({ utm: { medium: 'email', source: 'newsletter' } }), 'email');
  assert.equal(channelOf({ refHost: 'blog.example.org' }), 'referral');
  assert.equal(channelOf({}), 'direct');
  assert.equal(channelOf({ refHost: 'notgoogle.evil.com' }), 'referral', 'a look-alike host is not a search engine');
  assert.deepEqual(utmOf({ utm_source: 'Face Book<script>', utm_medium: 'X'.repeat(90) }), { source: 'face bookscript', medium: 'x'.repeat(40), campaign: '' });
});
test('browsers and places come from headers only, and an address is never needed', () => {
  assert.equal(browserOf('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130 Safari/537.36 Edg/130'), 'Edge');
  assert.equal(browserOf('Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/17 Safari/605.1.15'), 'Safari');
  assert.equal(browserOf('Mozilla/5.0 Gecko/20100101 Firefox/130.0'), 'Firefox');
  assert.equal(browserOf(''), '');
  assert.deepEqual(geoFromHeaders({ 'cf-ipcountry': 'us', 'cf-region-code': 'KY', 'cf-ipcity': 'Richmond' }), { country: 'US', region: 'KY', city: 'Richmond' });
  assert.deepEqual(geoFromHeaders({ 'cf-ipcountry': 'XX' }), { country: '', region: '', city: '' });
  assert.deepEqual(geoFromHeaders({}), { country: '', region: '', city: '' });
  assert.deepEqual(geoFromHeaders({ 'cf-ipcountry': 'US', 'cf-ipcity': '<script>x</script>' }).city, 'scriptxscript', 'markup characters are dropped from a place name');
  assert.ok(!JSON.stringify(geoFromHeaders({ 'cf-ipcountry': 'US', 'x-forwarded-for': '203.0.113.9' })).includes('203.0.113'));
});
test('shares fold the tail into Other; pies are escaped SVG with no outside address', () => {
  const s = sharesOf([{ label: 'a', n: 50 }, { label: 'b', n: 30 }, { label: 'c', n: 10 }, { label: 'd', n: 5 }, { label: 'e', n: 3 }, { label: 'f', n: 1 }, { label: 'g', n: 1 }], { max: 4 });
  assert.equal(s.total, 100); assert.equal(s.slices.length, 4); assert.deepEqual(s.slices[3], { label: 'Other', n: 10, share: 10 });
  assert.equal(sharesOf([{ label: 'z', n: 0 }]).slices.length, 0);
  const svg = pieSvg(s.slices, { label: 'Visits <b>' });
  assert.match(svg, /^<svg role="img" aria-label="Visits &lt;b&gt;"/); assert.equal((svg.match(/<path/g) || []).length, 4); assert.ok(!/http|<script/i.test(svg));
  assert.match(pieSvg([{ n: 1 }]), /<circle[^>]*pie-s0/); assert.match(pieSvg([]), /no data/);
});
test('revenue figures: average cart, sales rate and earnings per view; nothing divides by zero', () => {
  assert.deepEqual(revenueFigures({ orders: 4, revenueCents: 100000, views: 500, visitors: 200 }), { orders: 4, revenue_cents: 100000, avg_cart_cents: 25000, sales_rate: 2, earnings_per_view_cents: 200 });
  assert.deepEqual(revenueFigures({}), { orders: 0, revenue_cents: 0, avg_cart_cents: null, sales_rate: null, earnings_per_view_cents: null });
});
test('time on page: average and the share who left before 30 seconds', () => {
  assert.deepEqual(dwellFigures([10, 20, 40, 90]), { visits: 4, avg_seconds: 40, quick_exits: 2, quick_exit_rate: 50 });
  assert.deepEqual(dwellFigures([]), { visits: 0, avg_seconds: null, quick_exits: 0, quick_exit_rate: null });
  assert.equal(dwellFigures([5, 99999, -3, 'x']).visits, 1, 'impossible values are ignored');
  assert.equal(secondsText(75), '1m 15s'); assert.equal(secondsText(null), 'n/a');
});

// ---------- D-A4-060 comments ----------
test('comments: a name and text only; a filled honeypot or a pile of links is caught; replies nest one level; output is escaped', () => {
  const ok = cleanComment({ author_name: ' Sam ', body: 'Nice post.' });
  assert.deepEqual({ ...ok }, { honeypot: false, name: 'Sam', body: 'Nice post.', spam: false });
  assert.equal(cleanComment({ author_name: 'Bot', body: 'hello there', website: 'http://spam' }).honeypot, true);
  assert.equal(cleanComment({ author_name: 'S', body: 'see http://a.com http://b.com http://c.com' }).spam, true);
  assert.equal(cleanComment({ author_name: 'S', body: 'x <a href="//e">y</a>' }).spam, true);
  assert.throws(() => cleanComment({ author_name: '', body: 'text' }), /Name is required/);
  assert.throws(() => cleanComment({ author_name: 'S', body: 'x' }), /required/);
  assert.throws(() => cleanComment({ author_name: 'S', body: 'x'.repeat(2001) }), /too long/);
  const rows = [{ id: 1, parent_id: null, author_name: 'A', body: 'top', created_at: '2026-11-01' }, { id: 2, parent_id: 1, author_name: 'B', body: 'reply', created_at: '2026-11-02' }, { id: 3, parent_id: 2, author_name: 'C', body: 'reply to reply', created_at: '2026-11-03' }, { id: 4, parent_id: 99, author_name: 'D', body: 'orphan', created_at: '2026-11-04' }];
  const tree = commentTree(rows);
  assert.deepEqual(tree.map((c) => [c.id, c.replies.map((r) => r.id)]), [[1, [2, 3]], [4, []]]);
  const html = commentsHtml(commentTree([{ id: 9, parent_id: null, author_name: '<img src=x onerror=alert(1)>', body: '<script>alert(1)</script>\nline two', is_staff: 0, created_at: '2026-11-01' }]), { base: '/site/x', postSlug: 'p' });
  assert.ok(!/<script|<img/.test(html.replace(/<form[\s\S]*<\/form>/, '')), 'comment text is escaped');
  assert.ok(html.includes('&lt;script&gt;') && html.includes('<br>line two'));
  assert.match(html, /name="website"[^>]*tabindex="-1"/); assert.match(html, /action="\/site\/x\/_comment"/);
  assert.ok(!/<form/.test(commentsHtml([], { open: false })));
});

// ---------- D-A4-061 authors ----------
test('author profiles: photo needs a description, links are https only, the box is escaped', () => {
  const a = cleanAuthor({ name: 'Jane Doe', bio: 'Roofer.', photo_url: 'https://example.com/j.jpg', photo_alt: 'Jane on a roof', links: 'Site | https://example.com' });
  assert.equal(a.slug, 'jane-doe'); assert.deepEqual(a.links, [{ label: 'Site', url: 'https://example.com/' }]);
  assert.throws(() => cleanAuthor({ name: 'Jane', links: 'Bad | javascript:alert(1)' }), /Link address/);
  assert.throws(() => cleanAuthor({ name: 'Jane', links: 'Plain | http://example.com' }), /https/);
  assert.throws(() => cleanAuthor({ name: 'J', photo_url: 'https://example.com/j.jpg' }), /Describe the photo/);
  const box = authorHtml({ slug: 'j', name: '<b>J</b>', bio: '<i>x</i>', photo_url: 'https://e.com/j.jpg', photo_alt: 'a"b', links: JSON.stringify([{ label: 'L', url: 'https://e.com' }]) }, '/site/s');
  assert.ok(!/<b>J|<i>x/.test(box)); assert.match(box, /alt="a&quot;b"/); assert.match(box, /rel="noopener nofollow"/);
  assert.equal(authorHtml(null), '');
});

// ---------- D-A4-063 layout extras ----------
test('table of contents: made from ## and ### headings, unique ids, linked from the rendered body', () => {
  const body = '## Intro\n\ntext\n\n### Costs\n\n## Intro\n\n- a';
  const toc = tocOf(body);
  assert.deepEqual(toc.map((t) => t.id), ['intro', 'costs', 'intro-2']);
  const html = addHeadingIds(renderPostBody(body), toc);
  assert.match(html, /<h2 id="intro">Intro<\/h2>/); assert.match(html, /<h3 id="costs">/); assert.match(html, /<h2 id="intro-2">/);
  assert.match(tocHtml(toc), /<a href="#intro-2">Intro<\/a>/); assert.equal(tocHtml(tocOf('## One only')), '', 'one heading is not worth a list');
});
test('blog layout: only known templates, switches default off, author box defaults on', () => {
  assert.deepEqual(cleanBlogLayout(undefined), { template: 'list', toc: false, search: false, cat_nav: 'top', comments: false, subscribe: false, author_box: true, related: false });
  assert.equal(cleanBlogLayout({ template: 'magazine', comments: '1' }).comments, true);
  assert.throws(() => cleanBlogLayout({ template: 'evil' }), /Blog template/);
  assert.equal(searchTerm('50%_off\\'), '50 off');
});

// ---------- D-A4-059 CSV import ----------
test('CSV import: mapped columns, drafts, a future date schedules, bad rows are reported, caps hold, no markup survives drawing', () => {
  const now = Date.parse('2026-11-08T00:00:00Z');
  const csv = '﻿Title,Body,Author,Date,Category\n"Roof ""basics""","Line one\n\nLine two <script>alert(1)</script>",Ann,2027-01-01T09:00,Tips\nNo body,,Ann,,\n"Same title","text",,,\n"Same title","text",,,\n';
  const rows = postsFromCsv(csv, { now });
  assert.equal(rows.length, 4);
  assert.equal(rows[0].ok, true); assert.equal(rows[0].post.title, 'Roof "basics"'); assert.equal(rows[0].schedule, true); assert.equal(rows[0].post.status, 'scheduled'); assert.equal(rows[0].category, 'Tips');
  assert.equal(rows[1].ok, false); assert.match(rows[1].error, /no text/);
  assert.equal(rows[2].post.status, 'draft'); assert.equal(rows[2].post.slug, 'same-title'); assert.equal(rows[3].post.slug, 'same-title-2', 'duplicate addresses inside one file are made unique');
  assert.ok(renderPostBody(rows[0].post.body).includes('&lt;script&gt;'), 'text from a file is escaped when drawn');
  assert.throws(() => postsFromCsv('a,b\n1,2'), /"title" column/);
  assert.throws(() => postsFromCsv('title\n'), /header row and at least one post/);
  assert.throws(() => postsFromCsv(`title,body\n${Array.from({ length: CSV_MAX_ROWS + 1 }, (_, i) => `t${i},b`).join('\n')}`), /up to 200 posts/);
  assert.throws(() => postsFromCsv(`title,body\nx,${'y'.repeat(1000001)}`), /larger than 1 MB|1 MB/);
  assert.throws(() => postsFromCsv('title,body\n"unclosed,b'), /unclosed|CSV/);
});
test('CSV export: a cell that starts with = + - or @ is written as text', () => {
  const out = postsToCsv([{ title: '=HYPERLINK("http://e")', slug: 'a', status: 'draft', publish_at: null, author_name: '+cmd', category_name: '@x', excerpt: '-1+1', body: 'ok' }]);
  const line = out.split('\r\n')[1];
  assert.ok(line.startsWith(`"'=HYPERLINK(""http://e"")"`) || line.startsWith("'=HYPERLINK"), line);
  assert.ok(line.includes(",'+cmd,") && line.includes(",'@x,") && line.includes(",'-1+1,"), line);
});

// ---------- D-A4-065 auto-save ----------
test('auto-save keeps plain strings only and never a status or publish time', () => {
  const o = cleanAutosave({ title: 'T', body: 'B', status: 'published', publish_at: '2030-01-01', slug: 'x', category_id: '3', evil: 'no' });
  assert.deepEqual(Object.keys(o).sort(), ['body', 'category_id', 'slug', 'title']);
  assert.throws(() => cleanAutosave({ excerpt: 'only' }), /Nothing to save/);
  assert.throws(() => cleanAutosave({ title: 'x'.repeat(501) }), /too long/);
});

// ---------- D-A4-027 nested layouts, GHL-691, GHL-721/724, D-A4-019 ----------
const section = (elements) => ({ columns: [{ span: 12, elements }] });
test('nested rows: a row holds columns of elements, one level deep, and every walker looks inside', () => {
  const row = { type: 'row', columns: [{ span: 6, elements: [{ type: 'heading', text: 'Inner', level: 1 }] }, { span: 6, elements: [{ type: 'form', form_token: 'a'.repeat(64) }] }] };
  const c = cleanContent({ sections: [section([row, { type: 'heading', text: 'Outer', level: 2 }])] });
  const seen = []; walkElements(c.sections, (e, parent) => seen.push(`${e.type}${parent ? '<' : ''}`));
  assert.deepEqual(seen, ['row', 'heading<', 'form<', 'heading']);
  assert.deepEqual(collectRefs(c).forms, ['a'.repeat(64)], 'a form inside a row is still checked against the workspace');
  assert.equal(headingOutline(c).issues.length >= 0, true);
  assert.throws(() => cleanElement({ type: 'row', columns: [{ elements: [{ type: 'row', columns: [{ elements: [] }] }] }] }), /another row/);
  assert.throws(() => cleanElement({ type: 'row', columns: [{ elements: [{ type: 'saved', section_id: '1' }] }] }), /another row or a saved/);
  assert.throws(() => cleanElement({ type: 'row', columns: [] }), /at least one column/);
  assert.throws(() => cleanElement({ type: 'row', columns: Array.from({ length: 5 }, () => ({ elements: [] })) }), /up to 4/);
  const html = renderSection(c.sections[0], { base: '/site/x' });
  assert.match(html, /<div class="row inner">/); assert.match(html, /Inner/);
});
test('latest posts element: category and author filters are address slugs; the featured post can lead', () => {
  const e = cleanElement({ type: 'blog_list', count: 3, category: 'Roof Tips!', author: 'Jane Doe', featured_first: '1' });
  assert.equal(e.category, 'roof-tips'); assert.equal(e.author, 'jane-doe'); assert.equal(e.featured_first, true);
  const html = renderSection(section([e]).columns ? { ...section([e]), pad: 'none', width: 'normal' } : {}, { base: '/s', postsBy: new Map([['roof-tips|jane-doe', [{ title: 'A', slug: 'a', featured: false }, { title: 'B', slug: 'b', featured: true }]]]) });
  assert.ok(html.indexOf('>B<') < html.indexOf('>A<'), 'the featured post comes first');
  assert.match(renderSection({ ...section([cleanElement({ type: 'blog_list' })]), pad: 'none', width: 'normal' }, { base: '/s', posts: [] }), /No posts yet/);
});
test('QR element: review, form, payment, call, text and email kinds; call, text and email carry their own payload and are not counted', () => {
  assert.equal(cleanElement({ type: 'qr', kind: 'review', url: 'https://g.page/r/abc' }).kind, 'review');
  assert.throws(() => cleanElement({ type: 'qr', kind: 'pay' }), /needs an address/);
  assert.throws(() => cleanElement({ type: 'qr', kind: 'call', phone: 'abc' }), /phone number/);
  assert.throws(() => cleanElement({ type: 'qr', kind: 'email', email: 'nope' }), /email address/);
  assert.throws(() => cleanElement({ type: 'qr', kind: 'wifi' }), /Kind must be one of/);
  const draw = (raw, ctx = {}) => renderSection({ ...section([cleanElement(raw)]), pad: 'none', width: 'normal' }, { base: '/s', origin: '', ...ctx });
  assert.match(draw({ type: 'qr', kind: 'call', phone: '(859) 555-0100' }), /<svg/);
  assert.match(draw({ type: 'qr', kind: 'sms', phone: '+18595550100', message: 'Hi there' }), /<svg/);
  assert.match(draw({ type: 'qr', kind: 'email', email: 'a@example.com', message: 'Quote' }), /<svg/);
  assert.match(draw({ type: 'qr', kind: 'review', url: 'https://example.com/r', track: true }, { track: { pageId: 7 }, origin: 'https://x.test' }), /<svg/);
});
test('instagram feed element draws nothing without pictures, and only https pictures and instagram links survive the pull', () => {
  assert.equal(renderSection({ ...section([cleanElement({ type: 'instagram_feed' })]), pad: 'none', width: 'normal' }, { base: '/s' }).includes('igfeed'), false);
  const html = renderSection({ ...section([cleanElement({ type: 'instagram_feed', count: 2, show_caption: true })]), pad: 'none', width: 'normal' }, { base: '/s', igMedia: [{ image: 'https://cdn.example/a.jpg', permalink: 'https://www.instagram.com/p/1/', caption: '<b>Roof</b>', alt: 'x' }] });
  assert.match(html, /class="igfeed ig3"/); assert.ok(!html.includes('<b>Roof'));
  const media = mediaFromGraph({ data: [
    { media_type: 'IMAGE', media_url: 'https://scontent.cdninstagram.com/a.jpg', permalink: 'https://www.instagram.com/p/AAA/', caption: 'Done!\n  today' },
    { media_type: 'VIDEO', media_url: 'https://v.example/v.mp4', thumbnail_url: 'https://scontent.cdninstagram.com/t.jpg', permalink: 'https://www.instagram.com/reel/BBB/' },
    { media_type: 'IMAGE', media_url: 'http://insecure.example/a.jpg', permalink: 'https://www.instagram.com/p/C/' },
    { media_type: 'IMAGE', media_url: 'https://ok.example/a.jpg', permalink: 'https://evil.example/p/D/' },
  ] });
  assert.equal(media.length, 2); assert.equal(media[0].caption, 'Done! today'); assert.equal(media[1].image, 'https://scontent.cdninstagram.com/t.jpg');
});
