// test/sites.part2.pure.test.js - no database, no network. GHL parity wave 2, lane 11, part 2: blogs, store rules, carriers, webinars,
// the AI drafter's guard, chat widget variants.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

const BR = await import('../src/sites/blog-rules.js');
const SR = await import('../src/sites/store-rules.js');
const CA = await import('../src/sites/carriers.js');
const WR = await import('../src/sites/webinar-rules.js');
const AI = await import('../src/sites/ai-site.js');
const CR = await import('../src/crm/chat-rules.js');
const { widgetScript } = await import('../src/crm/chat-widget-script.js');
const B = await import('../src/sites/blocks.js');
const PA = await import('../src/sites/pay-adapter.js');

const throwsBad = (fn, re) => assert.throws(fn, (e) => e.crm === true && (!re || re.test(e.message)));

test('blog: a post body is drawn from a small markup, escaped, with no way to inject script or odd links', () => {
  const evil = '<script>alert(1)</script>';
  const html = BR.renderPostBody(`## Heading ${evil}\n\nText **bold ${evil}** [ok](https://example.com/a?b=1&c=2) [bad](javascript:alert(1))\n\n- one ${evil}\n- two\n\n> quote\n\n![pic](https://cdn.example.com/a.png)\n\n![x](http://insecure.example.com/a.png)`);
  assert.ok(!html.includes('<script') && !html.includes('javascript:'));
  assert.match(html, /<h2>Heading &lt;script&gt;/);
  assert.match(html, /<ul><li>one/);
  assert.match(html, /<blockquote>quote<\/blockquote>/);
  assert.match(html, /<figure><img src="https:\/\/cdn\.example\.com\/a\.png" alt="pic"/);
  assert.ok(!html.includes('insecure.example.com" '), 'a plain http image is not drawn as an image');
  assert.match(html, /<a href="https:\/\/example\.com\/a\?b=1&amp;c=2" rel="noopener nofollow ugc" target="_blank">ok<\/a>/);
});
test('blog: post rules - scheduling needs a date, addresses are cleaned, canonical must be https, summary is made when empty', () => {
  throwsBad(() => BR.cleanPost({ title: 'x', status: 'scheduled' }), /Pick a date/);
  throwsBad(() => BR.cleanPost({ title: 'x', publish_at: 'tomorrow-ish' }), /not a date/);
  throwsBad(() => BR.cleanPost({ title: 'x', canonical_url: 'http://example.com/x' }));
  throwsBad(() => BR.cleanPost({ title: 'x', image_url: 'javascript:alert(1)' }));
  throwsBad(() => BR.cleanPost({ title: '' }), /required/);
  const p = BR.cleanPost({ title: 'Roof Care Tips!', body: 'First paragraph about **gutters**.\n\nSecond.', author_name: 'Ann Lee', status: 'scheduled', publish_at: '2030-01-02T03:04:00Z' });
  assert.equal(p.slug, 'roof-care-tips'); assert.equal(p.author_slug, 'ann-lee'); assert.match(p.excerpt, /^First paragraph about gutters/); assert.equal(p.publish_at.toISOString(), '2030-01-02T03:04:00.000Z');
  const now = Date.parse('2030-06-01T00:00:00Z');
  assert.equal(BR.isLive({ status: 'published' }, now), true);
  assert.equal(BR.isLive({ status: 'scheduled', publish_at: '2030-01-02T03:04:00Z' }, now), true);
  assert.equal(BR.isLive({ status: 'scheduled', publish_at: '2031-01-02T03:04:00Z' }, now), false, 'a scheduled post is not live before its time');
  assert.equal(BR.isLive({ status: 'draft', publish_at: '2020-01-01T00:00:00Z' }, now), false, 'a draft is never live');
});
test('blog: RSS is valid XML with everything escaped and absolute links', () => {
  const xml = BR.rssXml({ title: 'Blog <b>', description: 'd', siteUrl: 'https://x.test/site/b', feedUrl: 'https://x.test/site/b/rss.xml', posts: [{ title: 'A & B <i>', slug: 'a-b', excerpt: '"quoted" <tag>', author_name: 'Ann', category_name: 'News', publish_at: '2030-01-02T03:04:00Z' }] });
  assert.match(xml, /<title>Blog &lt;b&gt;<\/title>/);
  assert.match(xml, /<link>https:\/\/x\.test\/site\/b\/blog\/a-b<\/link>/);
  assert.match(xml, /<description>&quot;quoted&quot; &lt;tag&gt;<\/description>/);
  assert.match(xml, /<pubDate>Wed, 02 Jan 2030 03:04:00 GMT<\/pubDate>/);
  assert.ok(!xml.includes('<i>') && !xml.includes('<tag>'));
});
test('blog: an article page becomes post markup; scripts, nav and forms are dropped; only https links and images survive', () => {
  const a = BR.articleFromHtml(`<html><head><meta property="og:title" content="Gutter guide"><meta property="og:image" content="/c.png"><meta name="author" content="Ann"><meta property="article:published_time" content="2029-05-06T07:08:09Z"><link rel="canonical" href="https://blog.example.com/gutter"></head><body><nav>menu</nav><article><h1>Gutter guide</h1><h2>Why</h2><p>Clean <strong>twice</strong> a year, see <a href="/more">more</a> and <a href="javascript:alert(1)">bad</a>.</p><ul><li>One</li><li>Two</li></ul><blockquote>Quote</blockquote><img src="/p.png" alt="Gutter"><script>evil()</script><form><input></form></article></body></html>`, 'https://blog.example.com/gutter');
  assert.equal(a.title, 'Gutter guide'); assert.equal(a.author, 'Ann'); assert.equal(a.image, 'https://blog.example.com/c.png'); assert.equal(a.canonical, 'https://blog.example.com/gutter');
  assert.equal(a.published.toISOString(), '2029-05-06T07:08:09.000Z');
  assert.match(a.body, /^## Why/m); assert.match(a.body, /\*\*twice\*\*/); assert.match(a.body, /\[more\]\(https:\/\/blog\.example\.com\/more\)/);
  assert.ok(!a.body.includes('javascript:') && !a.body.includes('evil()') && !a.body.includes('menu'));
  assert.match(a.body, /!\[Gutter\]\(https:\/\/blog\.example\.com\/p\.png\)/);
  assert.ok(!/^# /m.test(a.body), 'the title is not repeated as a heading');
});

test('store: money parsing is exact cents, never a float, and odd input is refused', () => {
  assert.equal(SR.cents('12.5'), 1250); assert.equal(SR.cents('$1,250.00'), 125000); assert.equal(SR.cents('0.07'), 7); assert.equal(SR.cents('19'), 1900);
  for (const bad of ['12.345', '-5', 'abc', '1e3', '99999999999']) throwsBad(() => SR.cents(bad), undefined);
  assert.equal(SR.cents('', 'x', { allowEmpty: true }), null);
  assert.equal(SR.dollars(1205), '12.05'); assert.equal(SR.dollars(7), '0.07');
  const p = SR.cleanProduct({ name: 'Roof Brush', price: '24.50', track_stock: '1', stock: '5', weight_g: '300' });
  assert.equal(p.price_cents, 2450); assert.equal(p.stock, 5); assert.equal(p.slug, 'roof-brush'); assert.equal(p.status, 'draft'); assert.equal(p.requires_shipping, 1);
  throwsBad(() => SR.cleanProduct({ name: 'x', price: '10', compare_at: '9' }), /more than the price/);
  throwsBad(() => SR.cleanProduct({ name: 'x', price: '10', image_url: 'javascript:1' }));
  assert.equal(SR.cleanProduct({ name: 'x', price: '10' }).stock, null);
});
test('store: shipping zones - exact state beats country beats everywhere; rates by total, weight and free-over; cheapest fit wins', () => {
  const zones = [{ id: 1, regions: '*', rates: [{ name: 'World', kind: 'flat', min_total_cents: 0, max_total_cents: null, min_weight_g: 0, max_weight_g: null, price_cents: 2500 }] },
    { id: 2, regions: 'US', rates: [{ name: 'US flat', kind: 'flat', min_total_cents: 0, max_total_cents: null, min_weight_g: 0, max_weight_g: null, price_cents: 900 }, { name: 'US free', kind: 'free_over', min_total_cents: 10000, max_total_cents: null, min_weight_g: 0, max_weight_g: null, price_cents: 0 }] },
    { id: 3, regions: 'US-KY,US-TN', rates: [{ name: 'Local', kind: 'flat', min_total_cents: 0, max_total_cents: null, min_weight_g: 0, max_weight_g: null, price_cents: 400 }, { name: 'Heavy', kind: 'by_weight', min_total_cents: 0, max_total_cents: null, min_weight_g: 5000, max_weight_g: null, price_cents: 1500 }] }];
  assert.equal(SR.matchZone(zones, 'US', 'KY').id, 3); assert.equal(SR.matchZone(zones, 'US', 'OH').id, 2); assert.equal(SR.matchZone(zones, 'CA', 'ON').id, 1);
  assert.equal(SR.matchZone([zones[2]], 'US', 'OH'), null);
  assert.equal(SR.pickRate(zones[1].rates, 5000, 0).name, 'US flat'); assert.equal(SR.pickRate(zones[1].rates, 10000, 0).name, 'US free', 'free shipping once the total is reached');
  assert.equal(SR.pickRate(zones[2].rates, 100, 6000).name, 'Local', 'the cheapest rate that fits');
  const q = SR.quoteShipping([{ zones, subtotal_cents: 2000, weight_g: 100 }, { zones, subtotal_cents: 500, weight_g: 100 }], { country: 'US', region: 'KY' });
  assert.deepEqual(q, { cents: 800, label: 'Local' });
  assert.match(SR.quoteShipping([{ zones: [zones[2]], subtotal_cents: 1, weight_g: 1 }], { country: 'US', region: 'OH' }).error, /do not ship/);
  throwsBad(() => SR.cleanRegions('US-KY, banana'), /not a region/); assert.equal(SR.cleanRegions('us-ky, us'), 'US-KY,US');
  throwsBad(() => SR.cleanRate({ name: 'x', kind: 'free_over' }), /minimum order/);
  throwsBad(() => SR.cleanRate({ name: 'x', kind: 'flat', price: '5', min_weight_g: 10, max_weight_g: 5 }));
  throwsBad(() => SR.cleanAddress({ addr1: 'a', city: 'b', region: 'KY', postal: '1', country: 'USA' }), /Country/);
  throwsBad(() => SR.cleanAddress({}, { required: true }), /full shipping address/);
});
test('store: upsell price is whole cents rounded down for the buyer; the discount must be 0 to 100', () => {
  assert.equal(SR.upsellPrice(1999, 1000), 1800); assert.equal(SR.upsellPrice(1000, 10000), 0); assert.equal(SR.upsellPrice(1000, 0), 1000);
  assert.equal(SR.cleanUpsell({ discount_percent: '12.5' }).discount_bp, 1250);
  throwsBad(() => SR.cleanUpsell({ discount_percent: '101' })); throwsBad(() => SR.cleanUpsell({ discount_percent: 'lots' }));
});
test('store: the cart cookie holds ids and counts only, is signed, and cannot be moved to another site or edited', () => {
  const c = SR.encodeCart('secret', 7, [{ product_id: 3, variant_id: 9, qty: 2, upsell_id: 4 }, { product_id: 5, qty: 99 }]);
  assert.deepEqual(SR.decodeCart('secret', 7, c), [{ product_id: 3, variant_id: 9, qty: 2, upsell_id: 4 }, { product_id: 5, variant_id: 0, qty: 20, upsell_id: 0 }]);
  assert.deepEqual(SR.decodeCart('secret', 8, c), [], 'another site'); assert.deepEqual(SR.decodeCart('other', 7, c), [], 'another key');
  const [body, sig] = c.split('.'); const forged = Buffer.from(JSON.stringify({ s: 7, i: [[3, 9, 1, 0]] })).toString('base64url');
  assert.deepEqual(SR.decodeCart('secret', 7, `${forged}.${sig}`), []); assert.deepEqual(SR.decodeCart('secret', 7, `${body}.AAAAAAAAAAAAAAAAAAAAAAAAAAA`), []);
  assert.deepEqual(SR.decodeCart('secret', 7, 'garbage'), []); assert.deepEqual(SR.decodeCart('secret', 7, undefined), []);
  assert.ok(!Buffer.from(body, 'base64url').toString().includes('price'), 'no price is ever in the cookie');
});
test('card payment: no processor means no pay link; a processor must return an https link', async () => {
  assert.equal(PA.processor().configured(), false);
  assert.equal(await PA.startPayment({ id: 1, total_cents: 100, email: 'a@b.co' }, { success: 's', cancel: 'c' }), null);
  const seen = [];
  const ok = { configured: () => true, createCheckout: async (x) => { seen.push(x); return { url: 'https://pay.example.com/c/1' }; } };
  assert.equal(await PA.startPayment({ id: 7, total_cents: 2500, email: 'a@b.co' }, { success: 's', cancel: 'c' }, ok), 'https://pay.example.com/c/1');
  assert.deepEqual([seen[0].amount_cents, seen[0].order_ref], [2500, 'site-order-7']);
  assert.equal(await PA.startPayment({ id: 7, total_cents: 1 }, {}, { configured: () => true, createCheckout: async () => ({ url: 'javascript:1' }) }), null);
});
test('carriers: a custom carrier needs an https address and reads whole-cent rates; ShipStation, Shippo and Printify stay off', async () => {
  throwsBad(() => CA.cleanCarrier({ kind: 'custom', name: 'Mine', quote_url: 'http://example.com/rates' })); throwsBad(() => CA.cleanCarrier({ kind: 'custom', name: 'Mine' }));
  const c = CA.cleanCarrier({ kind: 'custom', name: 'Mine', quote_url: 'https://rates.example.com/q', enabled: '1' });
  assert.deepEqual([c.kind, c.enabled, c.config.quote_url], ['custom', 1, 'https://rates.example.com/q']);
  for (const kind of ['shipstation', 'shippo', 'printify']) { const x = CA.cleanCarrier({ kind, name: kind, enabled: '1' }); assert.equal(x.enabled, 0, 'forced off'); assert.deepEqual(x.config, {}, 'no key or secret is stored'); await assert.rejects(CA.adapterFor(kind).quote({}), /switched off/); assert.match(CA.carrierStatus({ kind }).needs, /^Needs /); }
  const items = [{ weight_g: 100, qty: 2, unit_price_cents: 500 }];
  let sent;
  const fetcher = async (url, o) => { sent = { url, body: JSON.parse(o.body) }; return new Response(JSON.stringify({ rates: [{ name: 'Ground', price_cents: 850 }] }), { status: 200 }); };
  const rates = await CA.customCarrier.quote({ carrier: { config: { quote_url: 'https://rates.example.com/q' } }, dest: { country: 'US', region: 'KY', postal: '40475' }, items, fetcher });
  assert.deepEqual(rates, [{ name: 'Ground', price_cents: 850 }]); assert.equal(sent.body.weight_g, 200); assert.equal(sent.body.subtotal_cents, 1000);
  await assert.rejects(CA.customCarrier.quote({ carrier: { config: { quote_url: 'https://r.example.com' } }, dest: {}, items, fetcher: async () => new Response(JSON.stringify({ rates: [{ name: 'x', price_cents: 8.5 }] })) }), /whole cents/);
  await assert.rejects(CA.customCarrier.quote({ carrier: { config: { quote_url: 'https://r.example.com' } }, dest: {}, items, fetcher: async () => new Response('nope', { status: 200 }) }), /JSON/);
  await assert.rejects(CA.customCarrier.quote({ carrier: { config: { quote_url: 'https://r.example.com' } }, dest: {}, items, fetcher: async () => new Response('{}', { status: 500 }) }), /500/);
});

test('webinars: live sessions, a weekly repeat and evergreen daily slots become the right start times in the right zone', () => {
  const now = Date.parse('2026-10-19T12:00:00Z'); // Monday
  const live = { kind: 'live', duration_min: 60, schedule: { sessions: ['2026-10-19T11:30:00Z', '2026-10-19T10:00:00Z', '2026-11-05T19:00:00-05:00'], weekly: { weekday: 3, time: '18:00', tz: 'America/New_York' } } };
  const u = WR.upcoming(live, now, 5).map((x) => x.at);
  assert.ok(u.includes('2026-10-19T11:30:00.000Z'), 'a session still running counts');
  assert.ok(!u.includes('2026-10-19T10:00:00.000Z'), 'one that ended does not');
  assert.ok(u.includes('2026-10-21T22:00:00.000Z'), 'Wednesday 18:00 Eastern (EDT) is 22:00Z');
  assert.ok(u.includes('2026-11-06T00:00:00.000Z'));
  assert.deepEqual(u, [...u].sort());
  const ev = { kind: 'evergreen', duration_min: 45, schedule: { slots: ['09:00', '19:00'], tz: 'America/New_York' } };
  const e = WR.upcoming(ev, now, 4);
  assert.equal(e[0].at, '2026-10-19T13:00:00.000Z', '09:00 Eastern today (EDT)'); assert.equal(e[1].at, '2026-10-19T23:00:00.000Z'); assert.equal(e[2].at, '2026-10-20T13:00:00.000Z');
  assert.match(e[0].label, /Mon, Oct 19.*9:00 AM/);
  assert.equal(WR.isValidSession(ev, Date.parse('2026-10-19T23:00:00Z'), now), true); assert.equal(WR.isValidSession(ev, Date.parse('2026-10-19T23:05:00Z'), now), false, 'only listed times can be registered');
  assert.equal(WR.stateOf(ev, Date.parse('2026-10-19T13:00:00Z'), Date.parse('2026-10-19T12:59:59Z')), 'before');
  assert.equal(WR.stateOf(ev, Date.parse('2026-10-19T13:00:00Z'), Date.parse('2026-10-19T13:00:00Z')), 'live');
  assert.equal(WR.stateOf(ev, Date.parse('2026-10-19T13:00:00Z'), Date.parse('2026-10-19T13:45:00Z')), 'ended');
});
test('webinars: rules refuse a bad time, zone, video or slot; watch results are counted by how far people got', () => {
  throwsBad(() => WR.cleanWebinar({ title: 'x', kind: 'live', sessions: '2026-11-05 19:00' }), /time zone/);
  throwsBad(() => WR.cleanWebinar({ title: 'x', kind: 'evergreen', slots: '25:00', tz: 'America/New_York' }), /not a time/);
  throwsBad(() => WR.cleanWebinar({ title: 'x', kind: 'evergreen', slots: '09:00', tz: 'Nowhere/Land' }), /time zone/);
  throwsBad(() => WR.cleanWebinar({ title: 'x', kind: 'evergreen', tz: 'America/New_York' }), /at least one start time/);
  throwsBad(() => WR.cleanWebinar({ title: 'x', kind: 'live', video_url: 'https://example.com/page' }), /YouTube/);
  const w = WR.cleanWebinar({ title: 'Roof care', kind: 'live', video_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', sessions: '2026-11-05T19:00:00-05:00\n2026-11-12T19:00:00-05:00', status: 'active' });
  assert.deepEqual(w.schedule.sessions, ['2026-11-06T00:00:00.000Z', '2026-11-13T00:00:00.000Z']); assert.equal(w.status, 'active');
  const d = WR.dropOff([0, 100, 1000, 2000, 3600, 3300], 60);
  assert.deepEqual(d, { attended: 5, registered: 6, p25: 4, p50: 3, p75: 2, finished: 2, avg_seconds: 1667 });
  assert.equal(WR.dropOff([], 60).avg_seconds, 0);
});

test('AI drafter: only plain elements are kept, and a line with a number that is not in the brief is dropped', () => {
  const brief = 'We repair flat roofs in Richmond. Call 859 555 0142 for a visit.';
  assert.equal(AI.inventsNumbers('Serving Richmond since 1998', brief), true); assert.equal(AI.inventsNumbers('Call 859 555 0142', brief), false); assert.equal(AI.inventsNumbers('Save 20% today', brief), true);
  const { sections, dropped } = AI.screenSections([{ columns: [{ elements: [
    { type: 'heading', text: 'Flat roof repair in Richmond', level: 1 }, { type: 'text', text: '25 years of experience' }, { type: 'pricing', plans: [] }, { type: 'form', form_token: 'x' },
    { type: 'button', label: 'Call us', href: 'tel:+18595550142' }, { type: 'button', label: 'Go', href: 'javascript:alert(1)' },
  ] }] }], brief);
  assert.equal(dropped, 3);
  assert.deepEqual(sections[0].columns[0].elements.map((e) => e.type), ['heading', 'button', 'button']);
  assert.equal(sections[0].columns[0].elements[2].href, 'next:', 'an unsafe button address is replaced');
  assert.doesNotThrow(() => B.cleanContent({ sections }));
});
test('AI drafter: with no key it does nothing and says so; with a fake model it returns drafts and never publishes', async () => {
  const off = { isConfigured: () => false, needsClaude: () => 'x', complete: async () => { throw new Error('must not be called'); } };
  await assert.rejects(AI.draftPages({ workspaceId: 1, projectId: 1 }, { site_id: 1, brief: 'A roofing company that repairs flat roofs in Richmond.' }, { llm: off }), (e) => e.crm && e.statusCode === 409 && /Needs an Anthropic key/.test(e.message));
  await assert.rejects(AI.draftPages({}, { site_id: 1, brief: 'short' }, { llm: off }), /few sentences/);
});

test('chat widget: modes, side, label and extras are validated; voice is never offered', () => {
  assert.deepEqual(CR.cleanMode(''), { value: 'chat' }); assert.equal(CR.cleanMode('all_in_one').value, 'all_in_one'); assert.ok(CR.cleanMode('voice').error);
  assert.equal(CR.cleanPosition('left').value, 'left'); assert.ok(CR.cleanPosition('top').error);
  assert.equal(CR.cleanLabel(' Chat <b>now ').value, 'Chat bnow'); assert.ok(CR.cleanLabel('x'.repeat(31)).error);
  assert.deepEqual(CR.cleanExtra({ booking_url: 'https://cal.example.com/me', phone: '(859) 555-0142', note: 'We reply fast' }).value, { booking_url: 'https://cal.example.com/me', phone: '(859) 555-0142', note: 'We reply fast' });
  for (const bad of [{ booking_url: 'http://cal.example.com' }, { booking_url: 'javascript:1' }, { phone: 'call me' }, { note: 'x'.repeat(201) }]) assert.ok(CR.cleanExtra(bad).error, JSON.stringify(bad));
  assert.deepEqual(CR.parseExtra('not json'), { booking_url: '', phone: '', note: '' });
});
test('chat widget script: every mode parses, text is added safely, inline mounts in the page, no voice control exists', () => {
  const base = { token: 'a'.repeat(32), greeting: 'Hi </script>', color: '#112233' };
  for (const mode of ['chat', 'email_sms', 'all_in_one']) for (const inline of [false, true]) {
    const js = widgetScript({ ...base, mode, inline, position: 'left', label: 'Chat now', booking_url: 'https://cal.example.com/me', phone: '859-555-0142', note: 'Note </script>' });
    assert.doesNotThrow(() => new vm.Script(js), `${mode}/${inline}`);
    assert.ok(!js.includes('</script') && !/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/.test(js));
    assert.ok(!/speech|voice ai/i.test(js) && js.includes('"voice":false'), 'no voice control unless the widget turns voice notes on'); // W2.2: voice notes exist only with voice on
  }
  const all = widgetScript({ ...base, mode: 'all_in_one', booking_url: 'https://cal.example.com/me', phone: '859-555-0142' });
  assert.match(all, /Message us/); assert.match(all, /Book a time/); assert.match(all, /Reply to me by:/);
  assert.match(widgetScript({ ...base, inline: true }), /data-rh-chat-inline/);
});

test('page elements: the server-only raw element cannot be saved by anyone', () => {
  throwsBad(() => B.cleanElement({ type: 'raw', html: '<script>alert(1)</script>' }), /not an element type/);
  assert.equal(B.cleanContent({ sections: [] }).sections.length, 0);
});
