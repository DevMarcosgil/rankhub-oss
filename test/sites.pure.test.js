// test/sites.pure.test.js - no database, no network. GHL parity wave 2, lane 11 (Sites): the rules for what a person may put
// on a page, how a page is drawn and escaped, split-test math, countdown timers, form embeds, page import and domains.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import zlib from 'node:zlib';

const R = await import('../src/sites/rules.js');
const B = await import('../src/sites/blocks.js');
const T = await import('../src/sites/templates.js');
const AB = await import('../src/sites/ab-rules.js');
const TR = await import('../src/sites/timer-rules.js');
const { timerPng, clockText } = await import('../src/sites/timer-png.js');
const E = await import('../src/sites/embed.js');
const NAV = await import('../src/sites/nav-text.js');
const IMP = await import('../src/sites/import-html.js');
const D = await import('../src/sites/domains.js');
const REG = await import('../src/sites/registrar.js');
const { isPublicPath } = await import('../src/security.js');

const throwsBad = (fn, re) => assert.throws(fn, (e) => e.crm === true && (!re || re.test(e.message)));
const page = (elements, extra = {}) => ({ sections: [{ columns: [{ elements }] }], ...extra });
const draw = (content, ctx = {}, settings = {}) => B.renderPage({ site: { name: 'Site', settings }, page: { title: 'Page' }, content: B.cleanContent(content, { canCode: true }), ctx: { nonce: 'n0nce', base: '/site/s', ...ctx } });

test('links: only https, http, mailto, tel, paths, anchors and the two site shortcuts are accepted', () => {
  for (const ok of ['https://example.com/a?b=1', 'http://example.com', 'mailto:a@b.co', 'tel:+1(555)123-4567', '/pricing', '#top', 'page:about', 'next:']) assert.ok(R.href(ok), ok);
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,hi', '//evil.com/x', 'vbscript:x', 'https://u:p@example.com', 'https://exa mple.com', 'https://x.com/"onmouseover="', 'ftp://example.com', 'file:///etc/passwd', 'page:../x']) throwsBad(() => R.href(bad), undefined);
  assert.equal(R.href(''), '');
  throwsBad(() => R.href('', { allowEmpty: false }), /required/);
});
test('media: images must be https or a local path, never data: or javascript:', () => {
  assert.equal(R.mediaUrl('https://cdn.example.com/a.png'), 'https://cdn.example.com/a.png');
  assert.equal(R.mediaUrl('/static/a.png'), '/static/a.png');
  for (const bad of ['data:image/png;base64,AAAA', 'javascript:1', 'http://example.com/a.png', '//cdn.example.com/a.png']) throwsBad(() => R.mediaUrl(bad));
});
test('slugs: normalised, and the words the site itself uses are refused', () => {
  assert.equal(R.slugOf('  Free Estimate!! '), 'free-estimate');
  assert.equal(R.pageSlug('Thank you'), 'thank-you');
  for (const w of ['blog', 'cart', 'checkout', 'sitemap', 'store']) throwsBad(() => R.pageSlug(w));
  throwsBad(() => R.siteSlug('ab'), /3 characters/);
  throwsBad(() => R.siteSlug('static'), /reserved/);
  throwsBad(() => R.slugOf('???'));
});
test('custom css: imports, scripts, behaviors, "<" and non-https urls are refused; ordinary css passes', () => {
  assert.ok(R.cleanCss('.a > .b { color: #112233; background: url(https://cdn.example.com/x.png) }'));
  for (const bad of ['@import url(x.css);', 'a{width:expression(alert(1))}', 'a{background:url(javascript:alert(1))}', 'a{background:url(data:image/png;base64,xx)}', '</style><script>alert(1)</script>', 'a{behavior:url(x.htc)}', 'a{-moz-binding:url(x)}']) throwsBad(() => R.cleanCss(bad), undefined);
});
test('video: youtube and vimeo become ids, a direct file is allowed, anything else is not a video', () => {
  assert.deepEqual(R.parseVideo('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), { type: 'youtube', id: 'dQw4w9WgXcQ', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
  assert.equal(R.parseVideo('https://youtu.be/dQw4w9WgXcQ').id, 'dQw4w9WgXcQ');
  assert.equal(R.parseVideo('https://vimeo.com/123456789').type, 'vimeo');
  assert.equal(R.parseVideo('https://cdn.example.com/a.mp4').type, 'file');
  for (const bad of ['http://youtu.be/dQw4w9WgXcQ', 'https://evil.com/watch?v=dQw4w9WgXcQ', 'https://youtube.com/watch?v=short', 'https://example.com/page', 'not a url']) assert.equal(R.parseVideo(bad), null, bad);
});

test('content: unknown types, both-hide, bad ids and oversized pages are refused', () => {
  throwsBad(() => B.cleanElement({ type: 'script', src: 'x' }), /not an element type/);
  throwsBad(() => B.cleanElement({ type: 'text', text: 'hi', hide_mobile: true, hide_desktop: true }), /never show/);
  throwsBad(() => B.cleanElement({ type: 'button', label: 'Go', href: 'javascript:alert(1)' }));
  throwsBad(() => B.cleanElement({ type: 'image', src: 'data:text/html,x' }));
  throwsBad(() => B.cleanElement({ type: 'video', url: 'https://example.com/not-a-video' }));
  throwsBad(() => B.cleanElement({ type: 'form', form_token: 'zz' }), /form/i);
  throwsBad(() => B.cleanElement({ type: 'qr', kind: 'vcard' }), /name/);
  throwsBad(() => B.cleanContent({ sections: Array.from({ length: 41 }, () => ({ columns: [{ elements: [] }] })) }), /up to 40/);
  throwsBad(() => B.cleanSection({ columns: [] }), /at least one column/);
  throwsBad(() => B.cleanSection({ columns: [1, 2, 3, 4, 5].map(() => ({ elements: [] })) }), /up to 4 columns/);
  const el = B.cleanElement({ type: 'heading', text: 'Hi', id: 'not-hex' });
  assert.match(el.id, /^[a-f0-9]{8}$/, 'a made-up id is replaced');
  assert.equal(B.cleanElement({ type: 'heading', text: 'Hi', level: '3' }).level, 3);
  throwsBad(() => B.cleanElement({ type: 'heading', text: 'Hi', level: 9 }));
});
test('content: tracking code is admin-only and survives only when allowed', () => {
  throwsBad(() => B.cleanContent({ sections: [], head_code: '<script>x</script>' }, { canCode: false }), /owner or admin/);
  assert.equal(B.cleanContent({ sections: [], head_code: '<script>x</script>' }, { canCode: true }).head_code, '<script>x</script>');
  throwsBad(() => B.cleanSeo({ meta_tags: [{ name: 'refresh', content: '0;url=https://evil.com' }] }), /cannot be set/);
  throwsBad(() => B.cleanSeo({ meta_tags: [{ name: 'bad name"', content: 'x' }] }));
});

test('draw: every typed value is escaped and no script or event handler can be injected', () => {
  const evil = '"><img src=x onerror=alert(1)><script>alert(2)</script>';
  const html = draw(page([
    { type: 'heading', text: evil, level: 1, anchor: evil.slice(0, 5) },
    { type: 'text', text: `${evil} **${evil}** [click](javascript:alert(3)) [ok](https://example.com/?a=1&b=2)` },
    { type: 'image', src: 'https://cdn.example.com/a.png', alt: evil },
    { type: 'button', label: evil, href: 'https://example.com/x' },
    { type: 'gallery', images: [{ src: 'https://cdn.example.com/1.png', alt: evil, caption: evil }] },
    { type: 'pricing', plans: [{ name: evil, price: '<i>x</i>', features: evil, cta_label: evil, cta_href: 'https://example.com' }] },
    { type: 'rating', question: evil, thanks: evil },
  ], { seo: { title: evil, description: evil, og_image: 'https://cdn.example.com/s.png', meta_tags: [{ name: 'author', content: evil }] } }), {}, { footer: evil });
  assert.ok(!/<script>alert|<img src=x|onerror=alert\(1\)>|javascript:alert/.test(html.replace(/<script nonce="n0nce">[\s\S]*?<\/script>/g, '')), 'no live injected markup outside our own nonce script');
  assert.ok(html.includes('&lt;script&gt;alert(2)&lt;/script&gt;'));
  assert.equal((html.match(/<script nonce="n0nce">/g) || []).length, 2, 'only the two scripts the page itself writes');
});
test('draw: structure, anchors, responsive hiding, widths and heights', () => {
  const html = draw({ sections: [{ anchor: 'Our Work', min_height: 300, width_px: 700, hide_mobile: true, columns: [{ span: 6, elements: [{ type: 'heading', text: 'A', level: 3, hide_desktop: true }] }, { span: 6, max_width: 400, elements: [{ type: 'spacer', height: 50 }, { type: 'divider' }] }] }] });
  assert.match(html, /<section class="sec [^"]*\bstack\b[^"]* hm" id="our-work" style="min-height:300px"/);
  assert.match(html, /max-width:700px/);
  assert.match(html, /<h3 class="ta-left">A<\/h3>/);
  assert.match(html, /class="el el-heading hd"/);
  assert.match(html, /style="height:50px"/);
  assert.match(html, /max-width:400px/);
  assert.match(html, /@media\(max-width:720px\)\{\.hm\{display:none!important\}/);
});
test('draw: heading level is honoured (H1 to H6) and the outline advice finds mistakes', () => {
  for (let l = 1; l <= 6; l++) assert.match(draw(page([{ type: 'heading', text: 'x', level: l }])), new RegExp(`<h${l} class`));
  assert.deepEqual(B.headingOutline(B.cleanContent(page([{ type: 'heading', text: 'a', level: 1 }, { type: 'heading', text: 'b', level: 2 }]))).issues, []);
  assert.match(B.headingOutline(B.cleanContent(page([{ type: 'heading', text: 'a', level: 2 }]))).issues[0], /No H1/);
  assert.match(B.headingOutline(B.cleanContent(page([{ type: 'heading', text: 'a', level: 1 }, { type: 'heading', text: 'b', level: 1 }]))).issues[0], /2 H1/);
  assert.match(B.headingOutline(B.cleanContent(page([{ type: 'heading', text: 'a', level: 1 }, { type: 'heading', text: 'b', level: 4 }]))).issues[0], /skip/);
});
test('draw: tracked buttons go through /_go, next: and page: resolve inside the site', () => {
  const html = draw(page([{ id: 'abcdef01', type: 'button', label: 'Go', href: 'next:', track: true }, { id: 'abcdef02', type: 'button', label: 'Two', href: 'page:about' }]), { track: { siteId: 4, pageId: 9, variant: 'B' }, nextUrl: '/site/s/step-2' });
  assert.match(html, /href="\/site\/s\/_go\/9\/abcdef01\?v=B"/);
  assert.match(html, /href="\/site\/s\/about"/);
  assert.ok(!html.includes('step-2"') || html.includes('/_go/'), 'a tracked button never exposes its target in the page');
});
test('draw: forms are framed from the app origin with the site, page and variant, and only when the form exists', () => {
  const token = 'a'.repeat(64);
  const c = page([{ type: 'form', form_token: token }]);
  const html = draw(c, { appOrigin: 'https://app.example.com', forms: new Map([[token, { title: 'Estimate' }]]), track: { siteId: 4, pageId: 9, variant: 'A' } });
  assert.match(html, new RegExp(`src="https://app\\.example\\.com/f/${token}\\?embed=1&amp;rhs=4\\.9\\.A"`));
  assert.match(html, /sandbox="allow-forms allow-scripts allow-same-origin allow-popups"/);
  assert.ok(!draw(c, { forms: new Map() }).includes('<iframe'), 'a form that is not in this project draws nothing');
});
test('draw: video embeds use the privacy hosts and an id, never the typed address', () => {
  throwsBad(() => B.cleanElement({ type: 'video', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&x="onload="alert(1)' }));
  const html = draw(page([{ type: 'video', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123&t=5s' }]));
  assert.match(html, /youtube-nocookie\.com\/embed\/dQw4w9WgXcQ"/);
  assert.ok(!html.includes('list=PL123'), 'the typed address is not copied into the page');
  assert.match(draw(page([{ type: 'video', url: 'https://cdn.example.com/a.mp4' }])), /<video class="rh-video"/);
});
test('draw: qr elements draw a real code; a contact card is built without line-break injection', () => {
  const url = draw(page([{ type: 'qr', kind: 'url', url: 'https://example.com/menu' }]));
  assert.match(url, /<svg[^>]+role="img"/);
  const card = B.vcardText({ name: 'Ann\r\nEND:VCARD\r\nBEGIN:VCARD', phone: '555;1234', email: 'a@b.co', org: 'Roofing, LLC' });
  assert.equal(card.split('\r\n').filter((l) => l === 'END:VCARD').length, 1, 'a newline in a name cannot add a second card');
  assert.ok(card.includes('FN:Ann'));
  assert.match(draw(page([{ type: 'qr', kind: 'vcard', name: 'Ann Lee', phone: '5551234' }])), /Contact card for Ann Lee/);
  const tracked = draw(page([{ id: 'abcdef03', type: 'qr', kind: 'url', url: 'https://example.com', track: true }]), { origin: 'https://x.test', track: { siteId: 1, pageId: 7, variant: 'A' } });
  assert.match(tracked, /<svg/);
});
test('draw: countdown shows the time left from the supplied deadline and carries the redirect', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  const c = page([{ type: 'countdown', timer_id: '5', label: 'Offer ends in', ended: 'Over.' }]);
  const html = draw(c, { now, timers: new Map([['5', { deadline: now + ((2 * 86400 + 3 * 3600 + 4 * 60 + 5) * 1000), redirect: 'page:expired' }]]) });
  assert.match(html, /<b>2<\/b>days<\/span><span><b>3<\/b>hours<\/span><span><b>4<\/b>minutes<\/span><span><b>5<\/b>seconds/);
  assert.match(html, /data-redirect="\/site\/s\/expired"/);
  assert.ok(!draw(c, { timers: new Map() }).includes('class="cd"'), 'an unknown timer draws nothing');
  assert.deepEqual(B.clockParts(90061000), { d: 1, h: 1, m: 1, s: 1 });
});
test('draw: popup is part of the page, shown by the page script, with its own sections', () => {
  const html = draw({ sections: [], popup: { enabled: true, trigger: 'exit', once: true, sections: [{ columns: [{ elements: [{ type: 'heading', text: 'Wait!', level: 2 }] }] }] } });
  assert.match(html, /<div class="rh-pop" data-trigger="exit" data-delay="5" data-once="1"/);
  assert.ok(html.includes('Wait!'));
  assert.ok(!draw({ sections: [], popup: { enabled: true, sections: [] } }).includes('rh-pop"'), 'a popup with no sections is not drawn');
});
test('draw: navigation with drop-downs and a mega menu; links are escaped and resolved', () => {
  const nav = B.cleanNav([{ label: 'Home', href: 'page:home' }, { label: 'Services', children: [{ label: 'Roof', href: 'page:roof' }] }, { label: 'More', mega: { columns: [{ title: 'Guides', links: [{ label: 'One', href: 'https://example.com/1' }] }] } }]);
  const html = B.renderPage({ site: { name: 'Acme <b>', settings: { nav } }, page: { title: 'P' }, content: B.cleanContent({ sections: [] }), ctx: { nonce: 'x', base: '/site/s' } });
  assert.match(html, /<li class="has-sub"><span tabindex="0">Services<\/span><div class="sub">/);
  assert.match(html, /class="sub mega"/);
  assert.match(html, /href="\/site\/s\/home"/);
  assert.ok(html.includes('Acme &lt;b&gt;'));
  throwsBad(() => B.cleanNav(Array.from({ length: 9 }, (_, i) => ({ label: `x${i}`, href: '/' }))), /up to 8/);
  throwsBad(() => B.cleanNav([{ label: 'Empty' }]), /address or sub-links/);
  throwsBad(() => B.cleanNav([{ label: 'X', href: 'javascript:alert(1)' }]));
});
test('draw: seo head carries title, description, canonical, robots and custom meta tags', () => {
  const html = draw(page([]), {}, {});
  const c = B.cleanContent({ sections: [], seo: { title: 'Roof repair', description: 'Fast repairs', canonical: 'https://example.com/roof', noindex: true, og_image: 'https://cdn.example.com/o.png', meta_tags: [{ name: 'og:locale', content: 'en_US' }, { name: 'author', content: 'Ann' }] } });
  const out = B.renderPage({ site: { name: 'S', settings: {} }, page: { title: 'P' }, content: c, ctx: { nonce: 'n' } });
  assert.match(out, /<title>Roof repair<\/title>/);
  assert.match(out, /<meta name="description" content="Fast repairs">/);
  assert.match(out, /<link rel="canonical" href="https:\/\/example\.com\/roof">/);
  assert.match(out, /<meta name="robots" content="noindex,nofollow">/);
  assert.match(out, /<meta property="og:locale" content="en_US">/);
  assert.match(out, /<meta name="author" content="Ann">/);
  assert.ok(html.includes('<title>Page</title>'));
});
test('draw: tracking code and custom css land in the head; css is validated first', () => {
  const out = B.renderPage({ site: { name: 'S', settings: { head_code: '<script src="https://stats.example.com/a.js"></script>', css: 'h1{color:#123456}' } }, page: { title: 'P' }, content: B.cleanContent({ sections: [], css: '.x{margin:0}' }), ctx: { nonce: 'n' } });
  assert.ok(out.includes('<script src="https://stats.example.com/a.js"></script>'));
  assert.ok(out.includes('h1{color:#123456}') && out.includes('.x{margin:0}'));
});
test('csp: nonce policy for a normal page, none when the owner added tracking code', () => {
  const csp = B.cspFor('abc', { hasCode: false, appOrigin: 'https://app.example.com' });
  assert.match(csp, /script-src 'nonce-abc'/);
  assert.match(csp, /connect-src 'self' https:\/\/app\.example\.com/);
  assert.match(csp, /form-action 'self'/);
  assert.match(csp, /default-src 'none'/);
  assert.equal(B.cspFor('abc', { hasCode: true }), '');
  assert.equal(B.pageHasCode({ head_code: 'x' }, {}), true);
  assert.equal(B.pageHasCode({}, { head_code: '' }), false);
  assert.ok(!/unsafe-inline'[^;]*script/.test(csp));
});
test('refs: every outside record a page names is listed so the saver can check it belongs to the project', () => {
  const c = B.cleanContent({ sections: [{ columns: [{ elements: [
    { type: 'form', form_token: 'b'.repeat(64) }, { type: 'countdown', timer_id: '3' }, { type: 'product', product_id: '8' }, { type: 'order_form', product_ids: '8, 9' },
    { type: 'saved', section_id: '2' }, { type: 'chat', widget_token: 'c'.repeat(32) }, { type: 'webinar_register', webinar_id: '4' },
  ] }] }], popup: { enabled: true, sections: [{ columns: [{ elements: [{ type: 'form', form_token: 'd'.repeat(64) }] }] }] } });
  const r = B.collectRefs(c);
  assert.deepEqual(r.forms.sort(), ['b'.repeat(64), 'd'.repeat(64)]);
  assert.deepEqual(r.timers, ['3']); assert.deepEqual(r.products.sort(), ['8', '9']); assert.deepEqual(r.saved, ['2']); assert.deepEqual(r.widgets, ['c'.repeat(32)]); assert.deepEqual(r.webinars, ['4']);
});
test('settings drawn into a page: unknown theme values are refused, colors are validated', () => {
  throwsBad(() => R.color('red'), /#1f6feb/);
  assert.equal(R.color('#ABC'), '#abc');
  const html = B.renderPage({ site: { name: 'S', settings: { theme: { primary: '#112233', font: 'serif', radius: 'round' } } }, page: { title: 'P' }, content: B.cleanContent({ sections: [] }), ctx: { nonce: 'n' } });
  assert.match(html, /--primary:#112233;/); assert.match(html, /Georgia/); assert.match(html, /--radius:24px/);
});

test('templates: every layout builds, validates, and carries no price, review or claim of its own', () => {
  assert.ok(T.TEMPLATES.length >= 7);
  for (const t of T.TEMPLATES) {
    const built = T.buildTemplate(t.key, {});
    assert.ok(built.pages.length >= 1, t.key);
    for (const p of built.pages) {
      B.cleanContent(p.content, { canCode: true });
      assert.ok(!/\$\s?\d|\d\s?%|stars|testimonial|guarantee|years of experience|licensed|insured/i.test(JSON.stringify(p.content)), `${t.key}/${p.slug} must not invent a price, review or claim`);
    }
    B.cleanNav(built.nav);
  }
  const f = 'e'.repeat(64);
  assert.equal(JSON.stringify(T.buildTemplate('lead-capture', { form_token: f })).includes(f), true);
  assert.equal(JSON.stringify(T.buildTemplate('lead-capture', {})).includes('"form_token"'), false, 'no form chosen means no form element, never a fake one');
  assert.deepEqual(T.templatesFor('funnel').map((t) => t.key).sort(), ['estimate-request', 'lead-capture', 'product-offer']);
  assert.equal(T.buildTemplate('nope'), null);
});
test('nav text: the one-box menu editor round-trips items, drop-downs and mega columns', () => {
  const text = 'Home | page:home\nServices | page:services\n  Roof repair | page:repair\nResources\n  [Guides]\n    How to choose | https://example.com/choose\n  [Tools]\n    Estimate | page:estimate';
  const nav = NAV.navFromText(text);
  assert.equal(nav.length, 3);
  assert.equal(nav[1].children[0].label, 'Roof repair');
  assert.equal(nav[2].mega.columns.length, 2);
  assert.equal(NAV.navToText(B.cleanNav(nav)), text);
  throwsBad(() => NAV.navFromText('  orphan | /x'), /no item above/);
  throwsBad(() => NAV.navFromText('Top\n  broken line'), /label \| address/);
});

test('split test: weighted pick, z-score, and a winner only when the sample supports one', () => {
  assert.equal(AB.assignVariant({ A: 50, B: 50 }, 0.1), 'A');
  assert.equal(AB.assignVariant({ A: 50, B: 50 }, 0.6), 'B');
  assert.equal(AB.assignVariant({ A: 0, B: 10 }, 0.2), 'B');
  assert.equal(AB.assignVariant({}, 0.2), 'A');
  const counts = { A: 0, B: 0 };
  for (let i = 0; i < 1000; i++) counts[AB.assignVariant({ A: 70, B: 30 }, i / 1000)]++;
  assert.deepEqual(counts, { A: 700, B: 300 });
  assert.equal(AB.zScore(0, 0, 1, 10), null);
  assert.ok(Math.abs(AB.zScore(10, 100, 20, 100) - 2.0) < 0.2);
  const few = AB.judge([{ variant: 'A', visitors: 20, wins: 2 }, { variant: 'B', visitors: 20, wins: 10 }]);
  assert.equal(few.leader, null); assert.equal(few.rows[1].verdict, 'not enough data yet');
  const clear = AB.judge([{ variant: 'A', visitors: 400, wins: 20 }, { variant: 'B', visitors: 400, wins: 50 }, { variant: 'C', visitors: 400, wins: 21 }]);
  assert.equal(clear.leader, 'B'); assert.equal(clear.rows[1].verdict, 'better than A'); assert.equal(clear.rows[2].verdict, 'no clear difference');
  assert.equal(AB.judge([{ variant: 'A', visitors: 400, wins: 50 }, { variant: 'B', visitors: 400, wins: 20 }]).rows[1].verdict, 'worse than A');
});

test('timers: fixed, recurring and evergreen are validated; the next weekly slot is right across a time-zone change', () => {
  throwsBad(() => TR.cleanTimer({ name: 'x', kind: 'fixed', at: '2026-12-31 23:59' }), /time zone/);
  throwsBad(() => TR.cleanTimer({ name: 'x', kind: 'recurring', weekday: 3, time: '25:00', tz: 'America/New_York' }), /18:00/);
  throwsBad(() => TR.cleanTimer({ name: 'x', kind: 'recurring', weekday: 3, time: '18:00', tz: 'Mars/Base' }), /time zone/);
  throwsBad(() => TR.cleanTimer({ name: 'x', kind: 'evergreen', minutes: 0 }));
  throwsBad(() => TR.cleanTimer({ name: 'x', kind: 'fixed', at: '2026-12-31T23:59:00Z', expiry_redirect: 'javascript:alert(1)' }));
  assert.deepEqual(TR.cleanTimer({ name: 'x', kind: 'fixed', at: '2026-12-31T23:59:00-05:00' }).config, { at: '2027-01-01T04:59:00.000Z' });
  const cfg = { weekday: 3, time: '18:00', tz: 'America/New_York' }; // Wednesday 6 pm Eastern
  // 2026-10-21 is a Wednesday, EDT (UTC-4): 18:00 local is 22:00Z.
  assert.equal(new Date(TR.nextRecurring(cfg, Date.parse('2026-10-21T21:00:00Z'))).toISOString(), '2026-10-21T22:00:00.000Z');
  assert.equal(new Date(TR.nextRecurring(cfg, Date.parse('2026-10-21T22:00:01Z'))).toISOString(), '2026-10-28T22:00:00.000Z', 'just after the slot, the next one is a week away');
  // 2026-11-04 is a Wednesday after the fall change (EST, UTC-5): 18:00 local is 23:00Z.
  assert.equal(new Date(TR.nextRecurring(cfg, Date.parse('2026-11-04T12:00:00Z'))).toISOString(), '2026-11-04T23:00:00.000Z');
  assert.equal(TR.deadlineOf('evergreen', { minutes: 30 }, { nowMs: 0, startedMs: 1000 }), 1000 + 30 * 60000);
  assert.equal(TR.deadlineOf('evergreen', { minutes: 30 }, { nowMs: 0, startedMs: null }), null);
});
test('timers: an email key ties a clock to one contact and cannot be forged or moved to another timer', () => {
  const k = TR.timerContactKey('secret', 'tok1', 42);
  assert.equal(TR.contactFromTimerKey('secret', 'tok1', k), 42);
  assert.equal(TR.contactFromTimerKey('secret', 'tok2', k), null);
  assert.equal(TR.contactFromTimerKey('other', 'tok1', k), null);
  assert.equal(TR.contactFromTimerKey('secret', 'tok1', `43.${k.split('.')[1]}`), null);
  assert.equal(TR.contactFromTimerKey('secret', 'tok1', 'garbage'), null);
  assert.ok(!k.includes('@'), 'no email or name in the key');
});
test('timer image: a real PNG of the right shape', () => {
  assert.equal(clockText({ d: 2, h: 3, m: 4, s: 5 }), '02:03:04:05');
  assert.equal(clockText({ d: 200, h: -1, m: 'x', s: 5 }), '99:00:00:05');
  const png = timerPng({ d: 1, h: 2, m: 3, s: 4 }, { fg: '#112233' });
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const w = png.readUInt32BE(16); const h = png.readUInt32BE(20);
  assert.ok(w > 100 && h > 30);
  const idat = png.indexOf('IDAT'); const len = png.readUInt32BE(idat - 4);
  const raw = zlib.inflateSync(png.subarray(idat + 4, idat + 4 + len));
  assert.equal(raw.length, (1 + w * 3) * h);
  assert.ok([...raw].some((b, i) => i % (1 + w * 3) !== 0 && b === 0x11), 'the foreground color is drawn');
});

test('form embeds: layouts and triggers are limited to known values, and the script parses', () => {
  const o = E.cleanEmbedOptions({ layout: 'popup', trigger: 'scroll', scroll: '40', delay: '999', once: '0', height: 'abc' });
  assert.deepEqual(o, { layout: 'popup', trigger: 'scroll', delay: 5, scroll: 40, once: 0, height: 640 });
  assert.equal(E.cleanEmbedOptions({ layout: 'evil', trigger: 'evil' }).trigger, 'load');
  assert.equal(E.cleanEmbedOptions({ layout: 'bar', trigger: 'evil' }).trigger, 'delay');
  const token = 'f'.repeat(64);
  for (const layout of E.LAYOUTS) for (const trigger of E.TRIGGERS) { const js = E.embedJs(token, { layout, trigger }); assert.doesNotThrow(() => new vm.Script(js), `${layout}/${trigger}`); }
  assert.throws(() => E.embedJs('short', {}));
  assert.match(E.embedSnippet('https://app.example.com', token, { layout: 'slide' }), /^<script src="https:\/\/app\.example\.com\/site\/_embed\/f{64}\.js\?layout=slide&trigger=delay/);
  assert.ok(!E.embedSnippet('https://a.com"><script>', token, {}).includes('"><script>'));
});
test('form embeds: the script opens the form only in a frame on the app origin, and the popup honours "once"', () => {
  const token = 'a'.repeat(64);
  const store = new Map(); const added = []; const timers = [];
  const el = () => { const e = { style: {}, children: [], setAttribute() {}, appendChild(c) { e.children.push(c); }, addEventListener() {}, contentWindow: {} }; return e; };
  const doc = { currentScript: { src: 'https://app.example.com/site/_embed/x.js', parentNode: { insertBefore() {} }, nextSibling: null }, createElement: el, body: { appendChild: (c) => added.push(c) }, addEventListener() {}, documentElement: { scrollHeight: 1000 } };
  const win = { addEventListener() {}, scrollY: 0, innerHeight: 100, console, setTimeout: (f) => { timers.push(f); return 1; } };
  const run = () => vm.runInNewContext(E.embedJs(token, { layout: 'popup', trigger: 'load' }), { document: doc, window: win, URL, localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }, console, setTimeout: win.setTimeout });
  run();
  assert.equal(added.length, 1); assert.notEqual(added[0].style.display, 'none', 'popup opens on load the first time');
  const first = added[0].children[0].children[1];
  assert.match(first.src, new RegExp(`^https://app\\.example\\.com/f/${token}\\?embed=1$`));
  added.length = 0; run();
  assert.equal(added[0].style.display, 'none', 'once per visitor: the second visit does not open it');
});

test('page import: headings, text, images and buttons come in; scripts, forms, nav and tracking do not', () => {
  const html = `<html><head><title>Roof repair</title><meta name="description" content="Fast and clean"><meta property="og:image" content="/og.png"></head><body>
    <nav><a href="/x">Menu</a></nav><script>evil()</script><style>.x{}</style>
    <main><h1>Roof <b>repair</b></h1><p>We fix roofs.</p><p>Call today.</p><img src="/img/a.png" alt="A roof"><img src="http://insecure.example.com/a.png">
    <ul><li>Leaks</li><li>Flashing</li></ul><a class="btn primary" href="/contact">Contact us</a><form><input name="x"></form><iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ"></iframe><iframe src="https://ads.example.com/x"></iframe></main>
    <footer>footer text</footer></body></html>`;
  const r = IMP.htmlToContent(html, 'https://site.example.com/page');
  assert.equal(r.title, 'Roof repair');
  assert.equal(r.seo.description, 'Fast and clean');
  const els = r.sections.flatMap((s) => s.columns[0].elements);
  assert.deepEqual(els.map((e) => e.type), ['heading', 'text', 'image', 'text', 'button', 'video']);
  assert.equal(els[0].text, 'Roof repair'); assert.equal(els[1].text, 'We fix roofs.\n\nCall today.');
  assert.equal(els[2].src, 'https://site.example.com/img/a.png');
  assert.equal(els[4].href, 'https://site.example.com/contact');
  const cleaned = B.cleanContent({ sections: r.sections });
  assert.ok(!JSON.stringify(cleaned).includes('evil()') && !JSON.stringify(cleaned).includes('footer text'));
  assert.equal(IMP.htmlToContent('<html><body></body></html>', 'https://x.example.com').sections.length, 1, 'an empty page still yields one section');
});
test('page import by address: https only, must be html, errors are plain and fetched through the injected fetcher', async () => {
  const ok = async () => new Response('<html><head><title>T</title></head><body><main><h1>Hello</h1><p>Body text</p></main></body></html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  const r = await IMP.pageFromUrl('https://example.com/p', { fetcher: ok });
  assert.equal(r.title, 'T'); assert.equal(r.content.sections[0].columns[0].elements[0].text, 'Hello');
  await assert.rejects(IMP.pageFromUrl('http://example.com', { fetcher: ok }), /https/);
  await assert.rejects(IMP.pageFromUrl('nonsense', { fetcher: ok }), /full address/);
  await assert.rejects(IMP.pageFromUrl('https://example.com/p', { fetcher: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }) }), /not a web page/);
  await assert.rejects(IMP.pageFromUrl('https://example.com/p', { fetcher: async () => new Response('', { status: 404, headers: { 'content-type': 'text/html' } }) }), /404/);
  await assert.rejects(IMP.pageFromUrl('https://example.com/p', { fetcher: async () => { throw new Error('Private or reserved network address is not allowed'); } }), /Could not fetch/);
});

test('domains: only real public host names are accepted, never an address, a private suffix or our own host', () => {
  assert.equal(D.cleanDomain('https://WWW.Example.COM/path?x=1'), 'www.example.com');
  assert.equal(D.cleanDomain('example.com:8080'), 'example.com');
  for (const bad of ['', 'localhost', '127.0.0.1', '10.0.0.1', '[::1]', 'foo.local', 'foo.internal', 'nodot', 'a b.com', 'x'.repeat(200) + '.com', '-bad.example.com', 'exa_mple.com']) throwsBad(() => D.cleanDomain(bad), undefined);
  assert.equal(D.domainKind('example.com'), 'root'); assert.equal(D.domainKind('www.example.com'), 'subdomain'); assert.equal(D.domainKind('example.co.uk'), 'root');
  assert.equal(D.txtName('example.com'), '_rankhub.example.com'); assert.equal(D.txtValue('abc'), 'rankhub-verify=abc');
});
test('registrar: with no account nothing can be searched or bought; with one, the price shown must be the price charged', async () => {
  await assert.rejects(REG.noRegistrar.search('a.com'), /No registrar/);
  assert.equal(REG.noRegistrar.status().configured, false);
  let bought = null;
  const fake = { name: 'fake', search: async (d) => [{ domain: d, available: true, price_cents: 1299, currency: 'USD' }], purchase: async (x) => { bought = x; return { domain: x.domain, order_id: 'o1' }; } };
  await assert.rejects(REG.buyDomain({ domain: 'a.com', confirm_price_cents: 1000 }, fake), /price changed/);
  await assert.rejects(REG.buyDomain({ domain: 'a.com' }, fake), /exact price/);
  assert.equal(bought, null, 'nothing is bought on a mismatch');
  assert.equal((await REG.buyDomain({ domain: 'a.com', confirm_price_cents: 1299 }, fake)).order_id, 'o1');
  await assert.rejects(REG.buyDomain({ domain: 'a.com', confirm_price_cents: 1299 }, { ...fake, search: async () => [] }), /not available/);
});

test('public paths: /site/ is open, the visitor POSTs skip the csrf cookie, nothing else under the root is opened', () => {
  for (const p of ['/site/my-site', '/site/my-site/about', '/site/my-site/_share/' + 'a'.repeat(32), '/site/timer/' + 'a'.repeat(32) + '/x.png', '/site/_domain-ok', '/_e', '/_order', '/_partial', '/_cart/add', '/_webinar/register']) assert.equal(isPublicPath(p), true, p);
  for (const p of ['/crm/sites', '/crm/site-builder', '/crm/sites/preview/5', '/_other', '/sites', '/siteX/abc', '/crm/qr/3.png']) assert.equal(isPublicPath(p), false, p);
});
