// GHL parity W5.3 (site and funnel builder tools): the pure parts. No database, no network. The same features against the real app are in
// sites.w53.test.js, and in a real Chrome in sites.w53.browser.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as R from '../src/sites/rules.js';
import { cleanElement, cleanContent, cleanSection, renderPage, renderSection, collectRefs, ELEMENTS } from '../src/sites/blocks.js';
import {
  parseEmbed, embedIframe, bgVideo, fillHtml, fillHref, richBlocks, cleanSchema, cleanBusiness, autoSchema, ldScript, cleanCookie, bannerApplies, gatedCode,
  cookieBanner, cleanCommon, commonStyle, fontKind, cleanFontName, cleanFontList, COMMON_FIELDS,
} from '../src/sites/w53-rules.js';

const inline = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const page = (elements, extra = {}) => ({ sections: [{ columns: [{ span: 12, elements }] }], ...extra });
const draw = (elements, ctx = {}, settings = {}, content = {}) => renderPage({ site: { name: 'Roof Co', settings }, page: { title: 'Home' }, content: cleanContent({ ...page(elements), ...content }), ctx: { nonce: 'n0nce', ...ctx } });

// ---------- D-A4-003 nested paths ----------
test('D-A4-003 nested page paths: up to 3 parts, each cleaned, the first part may not be one of the site routes', () => {
  assert.equal(R.pageSlug('Services/Roofing'), 'services/roofing');
  assert.equal(R.pageSlug('/services//roofing/repair/'), 'services/roofing/repair');
  assert.equal(R.pageSlug('About Us'), 'about-us', 'a single address behaves as before');
  assert.throws(() => R.pageSlug('a/b/c/d'), /up to 3 parts/);
  assert.throws(() => R.pageSlug('blog/post'), /used by the site itself/, 'blog/x would collide with the blog routes');
  assert.throws(() => R.pageSlug('cart/x'), /used by the site itself/);
  assert.equal(R.pageSlug('services/_go'), 'services/go', 'a leading underscore is cleaned away, so no page can look like one of the _go or _q routes');
  assert.throws(() => R.pageSlug('///'), /needs letters or numbers/);
  assert.equal(R.pageSlug('services/blog'), 'services/blog', 'only the first part is a route');
  assert.equal(R.href('page:services/roofing'), 'page:services/roofing', 'a page shortcut can point at a nested page');
  assert.throws(() => R.href('page:a/b/c/d'));
});

// ---------- D-A4-013 click-to-text ----------
test('D-A4-013 sms: links are accepted with a number and an optional encoded message; other schemes stay refused', () => {
  assert.equal(R.href('sms:+18595551234'), 'sms:+18595551234');
  assert.equal(R.href('sms:+18595551234?body=Hi%20there'), 'sms:+18595551234?body=Hi%20there');
  assert.throws(() => R.href('sms:abc'));
  assert.throws(() => R.href('sms:+18595551234?body=<script>'));
  assert.throws(() => R.href('sms:+18595551234?body=a b'));
  assert.throws(() => R.href('javascript:alert(1)'));
  const b = cleanElement({ type: 'button', label: 'Text us', href: 'sms:+18595551234?body=Roof%20quote' });
  assert.equal(b.href, 'sms:+18595551234?body=Roof%20quote');
  assert.match(draw([b]), /href="sms:\+18595551234\?body=Roof%20quote"/);
});

// ---------- D-A4-014 / D-A4-015 button actions ----------
test('D-A4-014 download action: a file name, an https or on-site file, never counted as a tracked click', () => {
  const b = cleanElement({ type: 'button', label: 'Get the guide', action: 'download', href: 'https://example.com/guide.pdf', download_name: 'Roof guide.pdf', track: true });
  assert.equal(b.action, 'download'); assert.equal(b.track, false); assert.equal(b.download_name, 'Roof guide.pdf');
  const html = draw([b], { track: { pageId: 5, siteId: 1, variant: 'A' } });
  assert.match(html, /<a class="btn btn-solid" href="https:\/\/example\.com\/guide\.pdf" download="Roof guide\.pdf">Get the guide<\/a>/);
  assert.throws(() => cleanElement({ type: 'button', label: 'x', action: 'download', href: 'mailto:a@b.co', download_name: 'a.pdf' }), /download needs/);
  assert.throws(() => cleanElement({ type: 'button', label: 'x', action: 'download', href: 'https://example.com/a.pdf', download_name: '../etc/passwd' }), /file name/);
  assert.throws(() => cleanElement({ type: 'button', label: 'x', action: 'download', href: 'https://example.com/a.pdf', download_name: '' }), /file name/);
  const img = cleanElement({ type: 'image', src: 'https://example.com/a.png', alt: 'a', link: 'https://example.com/a.png', download_name: 'a.png' });
  assert.match(draw([img]), /<a href="https:\/\/example\.com\/a\.png" download="a\.png">/);
  assert.equal(cleanElement({ type: 'image', src: 'https://example.com/a.png', alt: 'a', download_name: 'a.png' }).download_name, '', 'no link, no download');
});

test('D-A4-015 hide and show: a button points at elements of its own page; ids that are not there are refused', () => {
  const target = cleanElement({ type: 'heading', text: 'Secret offer', level: 2, start_hidden: true });
  assert.equal(target.start_hidden, true);
  const btn = { type: 'button', label: 'Show offer', action: 'toggle', toggle_targets: target.id, toggle_mode: 'show' };
  const c = cleanContent(page([target, btn]));
  const drawn = c.sections[0].columns[0].elements;
  assert.equal(drawn[1].toggle_targets, target.id); assert.equal(drawn[1].href, '');
  const html = draw(drawn);
  assert.match(html, new RegExp(`<div class="el el-heading[^"]*" data-el="${target.id}"[^>]* hidden>`));
  assert.match(html, new RegExp(`data-toggle="${target.id}" data-mode="show"`));
  assert.throws(() => cleanContent(page([{ ...btn, toggle_targets: 'deadbeef' }])), /not on this page/);
  assert.throws(() => cleanContent(page([{ type: 'button', label: 'x', action: 'toggle', toggle_targets: '' }])), /at least one element|not on this page/);
  assert.throws(() => cleanContent(page([{ type: 'button', label: 'x', action: 'toggle', toggle_targets: '"><script>' }])), /at least one element|not on this page/);
  // a whole section can be the target
  const sec = { id: 'a1b2c3d4', start_hidden: true, columns: [{ span: 12, elements: [{ type: 'heading', text: 'Hidden section' }] }] };
  const ok = cleanContent({ sections: [sec, { columns: [{ span: 12, elements: [{ type: 'button', label: 'Open', action: 'toggle', toggle_targets: 'a1b2c3d4' }] }] }] });
  assert.match(renderSection(ok.sections[0], {}), /<section[^>]* hidden[^>]*data-sec="a1b2c3d4"/);
});

// ---------- D-A4-016 / D-A4-018 video ----------
test('D-A4-016 video: Wistia, Loom and pasted embed codes are cut down to an allow-list and rebuilt from the id', () => {
  assert.deepEqual(parseEmbed('https://fast.wistia.net/embed/iframe/abcdefghij'), { type: 'wistia', id: 'abcdefghij' });
  assert.deepEqual(parseEmbed('https://acme.wistia.com/medias/abcdefghij'), { type: 'wistia', id: 'abcdefghij' });
  assert.deepEqual(parseEmbed('https://www.loom.com/share/0123456789abcdef0123456789abcdef'), { type: 'loom', id: '0123456789abcdef0123456789abcdef' });
  const pasted = '<iframe src="https://www.loom.com/embed/0123456789abcdef0123456789abcdef" onload="alert(1)" style="position:fixed;inset:0" frameborder="0"></iframe><script>alert(2)</script>';
  assert.deepEqual(parseEmbed(pasted), { type: 'loom', id: '0123456789abcdef0123456789abcdef' });
  for (const bad of ['https://evil.example/embed/iframe/abcdefghij', 'https://fast.wistia.net.evil.example/embed/iframe/abcdefghij', 'javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'http://fast.wistia.net/embed/iframe/abcdefghij',
    '<iframe src="https://evil.example/x"></iframe>', '<iframe src="javascript:alert(1)"></iframe>', '<script src="https://fast.wistia.net/embed/iframe/abcdefghij"></script>', 'https://user:pw@fast.wistia.net/embed/iframe/abcdefghij', 'https://fast.wistia.net/embed/iframe/../../x', '', '<div>']) {
    assert.equal(parseEmbed(bad), null, `refused: ${bad.slice(0, 50)}`);
  }
  const e = cleanElement({ type: 'video', url: pasted, title: 'Tour' });
  assert.equal(e.url, 'https://www.loom.com/share/0123456789abcdef0123456789abcdef', 'only the address is stored, never the markup');
  const html = draw([e]);
  assert.match(html, /<iframe src="https:\/\/www\.loom\.com\/embed\/0123456789abcdef0123456789abcdef" title="Tour"/);
  assert.ok(!/onload=|style="position:fixed;inset:0"/.test(html), 'attributes of the pasted code are gone');
  assert.equal((html.match(/<iframe/g) || []).length, 1);
  assert.match(embedIframe({ type: 'wistia', id: 'abcdefghij' }, 'x'), /fast\.wistia\.net\/embed\/iframe\/abcdefghij/);
  assert.throws(() => cleanElement({ type: 'video', url: '<iframe src="https://evil.example/x"></iframe>' }), /Wistia and Loom/);
  assert.throws(() => cleanElement({ type: 'video', url: 'https://evil.example/video' }), /YouTube, Vimeo, Wistia or Loom/);
  assert.equal(cleanElement({ type: 'video', url: 'https://youtu.be/dQw4w9WgXcQ' }).url, 'https://youtu.be/dQw4w9WgXcQ', 'the old kinds still work');
  assert.equal(cleanElement({ type: 'video', url: 'https://example.com/a.mp4' }).url, 'https://example.com/a.mp4');
});

test('D-A4-018 section video background: an https mp4 or webm only, muted and looping, with a color laid over it', () => {
  assert.equal(bgVideo('https://example.com/bg.mp4'), 'https://example.com/bg.mp4');
  assert.equal(bgVideo(''), '');
  for (const bad of ['https://example.com/bg.html', 'javascript:alert(1)', 'http://example.com/bg.mp4', 'https://example.com/bg.mp4"onload="x']) assert.throws(() => bgVideo(bad), bad);
  const s = cleanSection({ bg: '#112233', bg_video: 'https://example.com/bg.webm', bg_video_opacity: 55, columns: [{ span: 12, elements: [] }] });
  const html = renderSection(s, {});
  assert.match(html, /<video autoplay muted loop playsinline/); assert.match(html, /type="video\/webm"/); assert.match(html, /class="sec-veil" style="background:#112233;opacity:0\.55"/);
  assert.match(html, /class="sec [^"]*sec-video/);
});

// ---------- D-A4-025 values from the address ----------
test('D-A4-025 address values: filled in as escaped text only, with a default, never as markup or a link', () => {
  const ctxA = { query: { name: '<script>alert(1)</script>', city: 'Richmond' } };
  const t = cleanElement({ type: 'text', text: 'Hello {{url.name|friend}}, roofing in {{url.city}}. {{url.missing|your town}}.' });
  const html = draw([t], ctxA);
  assert.ok(!html.includes('<script>alert(1)'), 'a tag from the address is escaped');
  assert.match(html, /Hello &lt;script&gt;alert\(1\)&lt;\/script&gt;, roofing in Richmond\. your town\./);
  assert.match(draw([t], { query: {} }), /Hello friend, roofing in \. your town\./, 'defaults, and nothing when there is none');
  // markdown from the address is not interpreted
  const md = draw([cleanElement({ type: 'text', text: 'Hi {{url.n}}' })], { query: { n: '[click](https://evil.example) **x**' } });
  assert.ok(!/<a href="https:\/\/evil\.example/.test(md) && !md.includes('<strong>x'), 'values are not parsed as bold or links');
  assert.match(md, /\[click\]\(https:\/\/evil\.example\)/);
  // the same for headings and button labels
  assert.match(draw([cleanElement({ type: 'heading', text: 'Welcome {{url.n}}' })], { query: { n: '"><img src=x onerror=alert(1)>' } }), /Welcome &quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.ok(!/<img src=x/.test(draw([cleanElement({ type: 'button', label: 'Call {{url.n}}', href: 'https://example.com' })], { query: { n: '<img src=x onerror=alert(1)>' } })));
  // a value inside a link is percent-encoded, and the finished address is checked again
  const b = cleanElement({ type: 'button', label: 'Go', href: 'https://example.com/book?src={{url.src|web}}' });
  assert.match(draw([b], { query: { src: 'a b&c="x"' } }), /href="https:\/\/example\.com\/book\?src=a%20b%26c%3D%22x%22"/);
  assert.match(draw([b], {}), /href="https:\/\/example\.com\/book\?src=web"/);
  assert.equal(fillHref('{{url.u}}', { u: 'javascript:alert(1)' }), '#', 'a whole address cannot be supplied from the address bar');
  assert.equal(fillHref('/go/{{url.u}}', { u: '//evil.example' }), '/go/%2F%2Fevil.example');
  assert.equal(fillHtml('x {{url.a}} y', { a: 'a&b' }), 'x a&amp;b y');
  assert.equal(fillHtml('x {{ url.a | dflt }} y', {}), 'x dflt y');
  assert.equal(fillHtml('{{url.__proto__}}', { __proto__: 'x' }), '{{url.__proto__}}', 'only plain names are tokens; anything else stays as typed');
  assert.equal(fillHtml('{{url.a}}', { a: 'x'.repeat(500) }).length, 120, 'long values are cut');
  assert.equal(fillHtml('{{url.a}}', Object.create({ a: 'inherited' })), '', 'inherited properties are never read');
});

// ---------- D-A4-023 rich text ----------
test('D-A4-023 rich text: quotes, nested lists, code and highlight, all escaped', () => {
  const html = richBlocks('Intro **bold** ==marked==\n\n> A quote\n> second line\n\n- one\n  - nested\n    - deeper\n- two\n\n1. first\n2. second\n\n```\n<b>code</b> & more\n```', inline, '#ffee00');
  assert.match(html, /<p>Intro \*\*bold\*\* <mark style="background:#ffee00">marked<\/mark><\/p>/, 'the test inline() leaves bold alone; the page inline() draws it');
  assert.match(html, /<blockquote><p>A quote<br>second line<\/p><\/blockquote>/);
  assert.match(html, /<ul><li>one<ul><li>nested<ul><li>deeper<\/li><\/ul><\/li><\/ul><\/li><li>two<\/li><\/ul>/);
  assert.match(html, /<ol><li>first<\/li><li>second<\/li><\/ol>/);
  assert.match(html, /<pre><code>&lt;b&gt;code&lt;\/b&gt; &amp; more<\/code><\/pre>/);
  assert.match(html, /<mark style="background:#ffee00">marked<\/mark>/);
  assert.ok(!html.includes('<b>code'));
  const evil = richBlocks('<script>alert(1)</script>\n\n> <img src=x onerror=alert(1)>\n\n- <svg onload=alert(1)>', inline);
  assert.ok(!/<script|<img|<svg/.test(evil));
  const rt = cleanElement({ type: 'richtext', text: '> quote **b** [site](https://example.com)\n\n- a {{url.x|y}}', highlight: '#ffee00' });
  const out = draw([rt], { query: { x: '<b>' } });
  assert.match(out, /<blockquote><p>quote <strong>b<\/strong> <a href="https:\/\/example\.com\/"/);
  assert.match(out, /<li>a &lt;b&gt;<\/li>/);
  assert.throws(() => cleanElement({ type: 'richtext', text: '   ' }));
  assert.throws(() => cleanElement({ type: 'richtext', text: 'x', highlight: 'red' }), /#1f6feb/);
});

// ---------- D-A4-005 schema markup ----------
test('D-A4-005 schema markup: a page\'s own JSON-LD is parsed and rewritten, and the automatic markup uses only what was typed', () => {
  const ok = cleanSchema('  {"@context":"https://schema.org","@type":"FAQPage","mainEntity":[]}  ');
  assert.equal(ok, '{"@context":"https://schema.org","@type":"FAQPage","mainEntity":[]}');
  assert.equal(cleanSchema(''), '');
  assert.match(cleanSchema('[{"@type":"A"},{"@type":"B"}]'), /^\[/);
  for (const bad of ['{not json', '{"name":"x"}', '"just text"', '[]', '[1]', '{"@type":""}', `{"@type":"A","x":"${'y'.repeat(9000)}"}`, '[{"@type":"A"},{"@type":"A"},{"@type":"A"},{"@type":"A"},{"@type":"A"},{"@type":"A"}]']) assert.throws(() => cleanSchema(bad), bad.slice(0, 20));
  // a string that tries to close the script block is escaped on the way out
  const evil = cleanSchema('{"@type":"Thing","name":"</script><script>alert(1)</script>"}');
  const html = draw([{ type: 'heading', text: 'Hi' }], {}, {}, { seo: { schema: evil } });
  assert.equal((html.match(/<script type="application\/ld\+json"/g) || []).length, 1);
  assert.ok(!html.includes('</script><script>alert(1)'), 'cannot break out of the block');
  assert.match(ldScript({ a: '</script>' }, 'n'), /\\u003c\/script\\u003e/);
  assert.throws(() => cleanContent({ sections: [], seo: { schema: '{"@type":"A"' } }), /not valid JSON/);

  const biz = cleanBusiness({ auto: '1', type: 'RoofingContractor', name: 'Roof Co', phone: '+1 859 555 0100', city: 'Richmond', region: 'KY', url: 'https://example.com', same_as: 'https://facebook.com/roofco\nhttps://example.org/p' });
  const a = autoSchema(biz, 'https://example.com/x');
  assert.deepEqual(a, { '@context': 'https://schema.org', '@type': 'RoofingContractor', name: 'Roof Co', url: 'https://example.com/', telephone: '+1 859 555 0100', address: { '@type': 'PostalAddress', addressLocality: 'Richmond', addressRegion: 'KY' }, sameAs: ['https://facebook.com/roofco', 'https://example.org/p'] });
  assert.ok(!('email' in a) && !('logo' in a) && !a.address.streetAddress, 'nothing is made up');
  assert.equal(autoSchema(cleanBusiness({ auto: '', name: 'Roof Co' }), ''), null, 'off by default');
  assert.throws(() => cleanBusiness({ auto: '1' }), /business name/);
  assert.throws(() => cleanBusiness({ name: 'x', type: 'Hacker' }));
  assert.throws(() => cleanBusiness({ name: 'x', url: 'javascript:alert(1)' }));
  assert.throws(() => cleanBusiness({ name: 'x', phone: '<b>' }));
  const live = draw([{ type: 'heading', text: 'Hi' }], { canonicalUrl: 'https://example.com/home' }, { business: biz });
  assert.match(live, /"@type":"RoofingContractor"/); assert.match(live, /"telephone":"\+1 859 555 0100"/);
});

// ---------- D-A4-004 cookie banner ----------
test('D-A4-004 cookie banner: region rule, a cookie list, and owner code held back until the visitor agrees', () => {
  const c = cleanCookie({ enabled: '1', region: 'eu', title: 'Cookies <b>', cookies: [{ name: '_ga', purpose: 'Counts visits', category: 'analytics', expires: '2 years' }], gate_code: '1' });
  assert.equal(c.enabled, true); assert.equal(c.cookies[0].category, 'analytics');
  assert.equal(bannerApplies(c, 'DE'), true); assert.equal(bannerApplies(c, 'US'), false); assert.equal(bannerApplies(c, ''), true, 'an unknown country is treated as Europe');
  assert.equal(bannerApplies(cleanCookie({ enabled: '1' }), 'US'), true); assert.equal(bannerApplies(cleanCookie({}), 'DE'), false, 'off by default');
  const banner = cookieBanner(c, 'n');
  assert.match(banner, /<h2>Cookies &lt;b&gt;<\/h2>/); assert.ok(!banner.includes('<b>')); assert.match(banner, /_ga/); assert.match(banner, /data-rh-ck-act="reject"/); assert.match(banner, /id="rh-ck"[^>]* hidden/);
  assert.equal(gatedCode('<script>x()</script>', c, true), '<template data-rh-consent="analytics"><script>x()</script></template>');
  assert.equal(gatedCode('<script>x()</script>', c, false), '<script>x()</script>', 'visitors who are not asked are not held back');
  assert.equal(gatedCode('<script>x()</script>', { ...c, gate_code: false }, true), '<script>x()</script>');
  assert.throws(() => cleanCookie({ policy_url: 'javascript:alert(1)' }));
  assert.throws(() => cleanCookie({ cookies: [{ name: '' }] }));
  const settings = { cookie: c, head_code: '<script>track()</script>' };
  const eu = draw([{ type: 'heading', text: 'Hi' }], { country: 'DE' }, settings);
  assert.match(eu, /<template data-rh-consent="analytics"><script>track\(\)<\/script><\/template>/); assert.match(eu, /id="rh-ck"/); assert.match(eu, /data-rh-ck-open/);
  const us = draw([{ type: 'heading', text: 'Hi' }], { country: 'US' }, settings);
  assert.ok(!/id="rh-ck"/.test(us)); assert.match(us, /<script>track\(\)<\/script>/); assert.ok(!/<template data-rh-consent/.test(us));
});

// ---------- D-A4-010 / D-A4-011 / D-A4-007 animations, styling, tablets ----------
test('D-A4-010/011 animations and styling: only listed values, colors checked, and nothing a value can break out of', () => {
  const e = cleanElement({ type: 'heading', text: 'Hi', anim: 'slide-up', anim_delay: 300, hover: 'lift', gradient_from: '#112233', gradient_to: '#445566', gradient_angle: 90, shadow: 'medium', border_w: 2, border_color: '#000', radius: 12, blur: 6, pad_px: 10, bg_color: '#ffffff', font: 'serif', hide_tablet: true });
  const html = draw([e]);
  assert.match(html, /data-anim="slide-up" data-delay="300"/); assert.match(html, /hv-lift/); assert.match(html, / ht[ "]/);
  assert.match(html, /background-image:linear-gradient\(90deg,#112233,#445566\);box-shadow:0 6px 18px rgba\(0,0,0,\.22\);border:2px solid #000;border-radius:12px;backdrop-filter:blur\(6px\);padding:10px;font-family:Georgia/);
  assert.equal(cleanElement({ type: 'heading', text: 'Hi' }).anim, undefined, 'only what was changed is stored');
  assert.equal(cleanElement({ type: 'heading', text: 'Hi' }).shadow, undefined);
  for (const bad of [{ anim: 'spin' }, { hover: 'x' }, { shadow: 'huge' }, { bg_color: 'red' }, { bg_color: 'url(javascript:x)' }, { border_color: '#12' }, { gradient_from: '#112233' }, { radius: 500 }, { blur: 99 }, { anim_delay: 99999 }, { font: 'a;b{}' }, { font: '"><x>' }]) {
    assert.throws(() => cleanCommon(bad), JSON.stringify(bad));
  }
  assert.equal(commonStyle({ font: 'Evil Font' }, { custom: new Set() }), '', 'a font name that is not uploaded draws nothing');
  assert.equal(commonStyle({ font: 'My Font' }, { custom: new Set(['My Font']) }), "font-family:'My Font',sans-serif");
  assert.ok(COMMON_FIELDS.every((f) => f.key && f.label && f.type));
  const sec = cleanSection({ bg: '#ffffff', anim: 'fade', shadow: 'soft', radius: 8, columns: [{ span: 12, elements: [] }] });
  assert.match(renderSection(sec, {}), /data-anim="fade"/);
});

test('D-A4-007 tablet view: an element or section can be hidden on tablets only', () => {
  const html = draw([cleanElement({ type: 'heading', text: 'Phones and computers', hide_tablet: true }), cleanElement({ type: 'heading', text: 'All', hide_mobile: false })]);
  assert.match(html, /el-heading[^"]* ht"/); assert.match(html, /@media\(min-width:721px\) and \(max-width:1024px\)\{\.ht\{display:none!important\}\}/);
  assert.equal(cleanSection({ hide_tablet: true, columns: [{ elements: [] }] }).hide_tablet, true);
  assert.throws(() => cleanElement({ type: 'heading', text: 'x', hide_mobile: true, hide_desktop: true }));
});

// ---------- D-A4-020/021/022 new elements ----------
test('D-A4-020/021/022 testimonial, slider, counter, progress and social icons: cleaned, bounded and escaped', () => {
  const t = cleanElement({ type: 'testimonial', items: [{ quote: 'Fast <b>work</b>', name: 'Jo', role: 'Richmond', stars: 5, photo: 'https://example.com/jo.jpg' }] });
  const th = draw([t]); assert.match(th, /<blockquote><p>Fast &lt;b&gt;work&lt;\/b&gt;<\/p><\/blockquote>/); assert.match(th, /aria-label="5 out of 5 stars"/); assert.ok(!th.includes('<b>work'));
  assert.throws(() => cleanElement({ type: 'testimonial', items: [] }), /at least one/);
  assert.throws(() => cleanElement({ type: 'testimonial', items: [{ quote: 'x', name: '' }] }), /Name is required|required/);
  assert.throws(() => cleanElement({ type: 'testimonial', items: [{ quote: 'x', name: 'a', stars: 9 }] }));
  const s = cleanElement({ type: 'slider', mode: 'carousel', per_view: 3, autoplay: true, images: [{ src: 'https://example.com/1.jpg', alt: 'One', caption: 'C <1>', link: 'https://example.com' }, { src: 'https://example.com/2.jpg', alt: 'Two' }] });
  const sh = draw([s]); assert.match(sh, /class="rh-slider sl-carousel" data-per="3" data-auto="1"/); assert.match(sh, /<figcaption>C &lt;1&gt;<\/figcaption>/); assert.match(sh, /sl-prev/);
  assert.ok(!/class="sl-btn sl-prev"/.test(draw([cleanElement({ type: 'slider', mode: 'logos', images: [{ src: 'https://example.com/1.png', alt: 'Logo' }] })])), 'a logo strip has no arrows');
  assert.throws(() => cleanElement({ type: 'slider', images: [] }), /at least one/);
  assert.throws(() => cleanElement({ type: 'slider', images: [{ src: 'javascript:alert(1)' }] }));
  const c = cleanElement({ type: 'counter', value: 1500, prefix: '$', suffix: '+', label: 'Roofs <fixed>', duration: 1000 });
  const ch = draw([c]); assert.match(ch, /<b data-to="1500" data-dur="1000">1,500<\/b>/); assert.match(ch, /Roofs &lt;fixed&gt;/);
  assert.throws(() => cleanElement({ type: 'counter', value: -1 })); assert.throws(() => cleanElement({ type: 'counter', value: 2e9 }));
  const p = cleanElement({ type: 'progress', label: 'Done', percent: 80, show_percent: true, color: '#00aa55' });
  assert.match(draw([p]), /aria-valuenow="80"[\s\S]*width:80%;background:#00aa55/);
  assert.throws(() => cleanElement({ type: 'progress', percent: 101 }));
  const so = cleanElement({ type: 'social', items: [{ network: 'facebook', url: 'https://facebook.com/roofco' }, { network: 'youtube', url: 'https://youtube.com/@roofco' }], size: 36 });
  const soh = draw([so]); assert.match(soh, /aria-label="facebook"/); assert.equal((soh.match(/target="_blank" rel="noopener nofollow"/g) || []).length, 2);
  assert.throws(() => cleanElement({ type: 'social', items: [{ network: 'facebook', url: 'http://facebook.com/x' }] }), /https/);
  assert.throws(() => cleanElement({ type: 'social', items: [{ network: 'myspace', url: 'https://x.com' }] }));
  assert.throws(() => cleanElement({ type: 'social', items: [] }), /at least one/);
});

test('new elements are in the builder\'s element list, the scripts are one block, and collectRefs is unchanged by them', () => {
  for (const k of ['richtext', 'counter', 'progress', 'social', 'slider', 'testimonial']) assert.ok(ELEMENTS[k], k);
  const html = draw([{ type: 'counter', value: 5 }, { type: 'slider', images: [{ src: 'https://example.com/1.jpg', alt: 'a' }] }]);
  assert.equal((html.match(/<script(?![^>]*ld\+json)/g) || []).length, 2, 'the page script and its boot data, as before');
  assert.deepEqual(collectRefs(cleanContent(page([{ type: 'counter', value: 5 }]))), { forms: [], timers: [], products: [], saved: [], webinars: [], widgets: [] });
  assert.match(html, /\[hidden\]\{display:none!important\}/);
});

// ---------- D-A4-012 fonts ----------
test('D-A4-012 fonts: the kind comes from the first bytes, names are plain, the list is cleaned', () => {
  const pad = Buffer.alloc(16);
  assert.equal(fontKind(Buffer.concat([Buffer.from('wOF2'), pad])), 'woff2');
  assert.equal(fontKind(Buffer.concat([Buffer.from('wOFF'), pad])), 'woff');
  assert.equal(fontKind(Buffer.concat([Buffer.from('OTTO'), pad])), 'otf');
  assert.equal(fontKind(Buffer.concat([Buffer.from([0, 1, 0, 0]), pad])), 'ttf');
  assert.equal(fontKind(Buffer.concat([Buffer.from('true'), pad])), 'ttf');
  for (const bad of ['<svg onload=alert(1)>', '<html><script>alert(1)</script>', 'GIF89a', 'MZ\u0090\u0000', '%PDF-1.7 ....']) assert.equal(fontKind(Buffer.concat([Buffer.from(bad), pad])), '', bad);
  assert.equal(fontKind(Buffer.from('wOF2')), '', 'too short to be a font');
  assert.equal(cleanFontName(' Brand Sans-1 '), 'Brand Sans-1');
  for (const bad of ['', 'a;b', 'x"y', '<b>', 'system', 'Serif', '../x', 'a'.repeat(41)]) assert.throws(() => cleanFontName(bad), bad);
  assert.deepEqual(cleanFontList([{ name: 'A', id: '5', ext: 'woff2' }, { name: 'bad;name', id: '6', ext: 'woff2' }, { name: 'B', id: 'x', ext: 'woff2' }, { name: 'C', id: '7', ext: 'exe' }, null]), [{ name: 'A', id: '5', ext: 'woff2' }]);
  const css = draw([{ type: 'heading', text: 'Hi', font: 'Brand Sans' }], { fontUrl: (f) => `https://app.example.com/site/s/_font/${f.id}.${f.ext}` }, { fonts: [{ name: 'Brand Sans', id: '9', ext: 'woff2' }] });
  assert.match(css, /@font-face\{font-family:'Brand Sans';src:url\('https:\/\/app\.example\.com\/site\/s\/_font\/9\.woff2'\) format\('woff2'\)/);
  assert.match(css, /font-family:&#39;Brand Sans&#39;,sans-serif/, 'the name is escaped inside the style attribute');
});
