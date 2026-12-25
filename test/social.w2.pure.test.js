// test/social.w2.pure.test.js - GHL parity wave 2, lane 13. No database, no network: every function here is pure or takes an
// injected http. Networks without a credential must refuse with the exact names; every ad object must be PAUSED.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.NODE_ENV = 'test';
for (const k of Object.keys(process.env)) if (/^(SOCIAL_|ADS_|META_IG)/.test(k)) delete process.env[k];

const nets = await import('../src/social/networks.js');
const planner = await import('../src/social/planner.js');
const feeds = await import('../src/social/feeds.js');
const hooks = await import('../src/social/hooks.js');
const adMeta = await import('../src/ads/meta.js');
const adGoogle = await import('../src/ads/google.js');
const adConv = await import('../src/ads/conversions.js');
const wf = await import('../src/crm/workflows.js');
const { config } = await import('../src/config.js');

const res = (body, { ok = true, status = 200, headers = {} } = {}) => ({ ok, status, headers: { get: (k) => headers[k.toLowerCase()] }, json: async () => body });

// ---------- per-network previews ----------
test('preview: each network applies its own limits and media rules', () => {
  assert.equal(nets.preview('x', { text: 'a'.repeat(281) }).ok, false, 'X is 280');
  assert.equal(nets.preview('x', { text: 'a'.repeat(280) }).ok, true);
  assert.match(nets.preview('instagram', { text: 'hello' }).errors.join(' '), /image or a video/, 'Instagram needs media');
  assert.equal(nets.preview('instagram', { text: 'hello', mediaUrl: 'https://cdn.example.com/a.jpg' }).ok, true);
  const tags = Array.from({ length: 31 }, (_, i) => `#t${i}`).join(' ');
  assert.match(nets.preview('instagram', { text: tags, mediaUrl: 'https://cdn.example.com/a.jpg' }).errors.join(' '), /30 hashtags/);
  assert.match(nets.preview('tiktok', { text: 'hi', mediaUrl: 'https://cdn.example.com/a.jpg' }).errors.join(' '), /video/, 'TikTok refuses a still image');
  assert.equal(nets.preview('tiktok', { text: 'hi', mediaUrl: 'https://cdn.example.com/a.mp4' }).ok, true);
  assert.match(nets.preview('pinterest', { text: 'pin' }).errors.join(' '), /image/);
  assert.equal(nets.preview('bluesky', { text: 'é'.repeat(300) }).ok, true, 'Bluesky counts graphemes');
  assert.equal(nets.preview('bluesky', { text: 'a'.repeat(301) }).ok, false);
  assert.match(nets.preview('linkedin', { text: 'hi', story: true }).errors.join(' '), /no Story/);
  assert.match(nets.preview('instagram', { text: '', mediaUrl: 'http://insecure.example.com/a.jpg' }).errors.join(' '), /https/);
  assert.equal(nets.preview('instagram', { text: '', mediaUrl: 'https://cdn.example.com/a.jpg', story: true }).ok, true, 'a Story is media only');
  assert.equal(nets.preview('nope', { text: 'x' }), null);
});

test('without a credential every adapter network refuses with the names it needs, and sends nothing', async () => {
  let calls = 0;
  const http = async () => { calls++; return res({}); };
  for (const n of nets.ADAPTER_NETWORKS) {
    assert.equal(nets.isConnected(n), false, `${n} is not connected`);
    const post = { text: 'Roof tip', mediaUrl: ['tiktok', 'youtube'].includes(n) ? 'https://cdn.example.com/a.mp4' : 'https://cdn.example.com/a.jpg' };
    await assert.rejects(() => nets.publish(n, post, { http }), (e) => e.code === 'needs_credentials' && new RegExp(nets.NETWORKS[n].env[0]).test(e.message), n);
  }
  assert.equal(calls, 0, 'no request left the process');
  assert.deepEqual(nets.ADAPTER_NETWORKS.sort(), ['bluesky', 'instagram', 'linkedin', 'pinterest', 'threads', 'tiktok', 'x', 'youtube']);
});

test('with a credential the adapters call the documented endpoints with a bearer token and return the network id', async () => {
  process.env.SOCIAL_X_TOKEN = 'xtok';
  process.env.SOCIAL_LINKEDIN_TOKEN = 'ltok'; process.env.SOCIAL_LINKEDIN_AUTHOR = 'urn:li:organization:123';
  process.env.SOCIAL_PINTEREST_TOKEN = 'ptok'; process.env.SOCIAL_PINTEREST_BOARD = '99999999';
  process.env.SOCIAL_THREADS_TOKEN = 'ttok'; process.env.SOCIAL_THREADS_USER = '5555555';
  process.env.SOCIAL_BLUESKY_HANDLE = 'shop.bsky.social'; process.env.SOCIAL_BLUESKY_PASSWORD = 'app-password-1';
  process.env.SOCIAL_TIKTOK_TOKEN = 'tktok';
  process.env.META_IG_USER_ID = '17841400000000000';
  config.meta.pageToken = 'metatok'; // config reads the environment once, at import
  try {
    const seen = [];
    const http = async (url, opts = {}) => {
      seen.push({ url, method: opts.method, auth: opts.headers?.Authorization, body: typeof opts.body === 'string' ? JSON.parse(opts.body) : null });
      if (/api\.x\.com/.test(url)) return res({ data: { id: 'x1' } });
      if (/initializeUpload/.test(url)) return res({ value: { image: 'urn:li:image:9', uploadUrl: 'https://api.linkedin.com/upload/9' } });
      if (/linkedin/.test(url)) return res({}, { headers: { 'x-restli-id': 'urn:li:share:7' } });
      if (/pinterest/.test(url)) return res({ id: 'pin1' });
      if (/threads_publish/.test(url)) return res({ id: 'th2' });
      if (/threads/.test(url)) return res({ id: 'th1' });
      if (/createSession/.test(url)) return res({ accessJwt: 'jwt', did: 'did:plc:abc' });
      if (/createRecord/.test(url)) return res({ uri: 'at://did:plc:abc/app.bsky.feed.post/3k' });
      if (/tiktokapis/.test(url)) return res({ error: { code: 'ok' }, data: { publish_id: 'v_pub_1' } });
      if (/media_publish/.test(url)) return res({ id: 'ig2' });
      if (/\/media$/.test(url)) return res({ id: 'ig1' });
      return res({}, { ok: false, status: 404 });
    };
    assert.equal((await nets.publish('x', { text: 'hello' }, { http })).externalId, 'x1');
    assert.equal(seen.at(-1).auth, 'Bearer xtok');
    assert.equal((await nets.publish('linkedin', { text: 'hello' }, { http })).externalId, 'urn:li:share:7');
    assert.equal(seen.at(-1).body.author, 'urn:li:organization:123');
    assert.equal(seen.at(-1).body.lifecycleState, 'PUBLISHED');
    // Batch S GHL-267: LinkedIn media now goes through initializeUpload + PUT + a post carrying the media urn
    // (before Batch S the adapter refused media outright). The media bytes come through the injected mediaHttp.
    const mediaHttp = async () => ({ ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer });
    const liMedia = await nets.publish('linkedin', { text: 'hello', mediaUrl: 'https://cdn.example.com/a.jpg' }, { http, mediaHttp });
    assert.equal(liMedia.externalId, 'urn:li:share:7');
    assert.ok(seen.some((s) => /initializeUpload/.test(s.url)), 'the upload was initialized');
    assert.ok(seen.some((s) => s.method === 'PUT' && /upload\/9/.test(s.url)), 'the bytes were PUT to the upload URL');
    assert.equal(seen.at(-1).body.content.media.id, 'urn:li:image:9');
    assert.equal((await nets.publish('pinterest', { text: 'tips', title: 'Gutter tips', mediaUrl: 'https://cdn.example.com/a.jpg' }, { http })).externalId, 'pin1');
    assert.equal(seen.at(-1).body.board_id, '99999999');
    assert.equal(seen.at(-1).body.media_source.url, 'https://cdn.example.com/a.jpg');
    assert.equal((await nets.publish('threads', { text: 'hello' }, { http })).externalId, 'th2');
    assert.equal((await nets.publish('bluesky', { text: 'hello' }, { http })).externalId.startsWith('at://'), true);
    assert.equal(seen.at(-1).body.collection, 'app.bsky.feed.post');
    const tk = await nets.publish('tiktok', { text: 'clip', mediaUrl: 'https://cdn.example.com/a.mp4' }, { http });
    assert.equal(tk.externalId, 'v_pub_1');
    assert.equal(seen.at(-1).body.post_info.privacy_level, 'SELF_ONLY', 'TikTok posts are private until the app is audited');
    const ig = await nets.publish('instagram', { text: 'Before and after', mediaUrl: 'https://cdn.example.com/a.jpg' }, { http });
    assert.equal(ig.externalId, 'ig2');
    assert.match(seen.at(-2).url, /17841400000000000\/media$/);
    assert.equal(seen.at(-2).body.image_url, 'https://cdn.example.com/a.jpg');
    await nets.publish('instagram', { text: '', mediaUrl: 'https://cdn.example.com/a.jpg', story: true }, { http });
    assert.equal(seen.at(-2).body.media_type, 'STORIES');
    // an invalid post is refused before any request
    const before = seen.length;
    await assert.rejects(() => nets.publish('x', { text: 'a'.repeat(300) }, { http }), (e) => e.code === 'invalid');
    assert.equal(seen.length, before);
  } finally {
    config.meta.pageToken = '';
    for (const k of Object.keys(process.env)) if (/^(SOCIAL_|META_IG|META_PAGE)/.test(k)) delete process.env[k];
  }
});

test('a token never appears in an error message', async () => {
  process.env.SOCIAL_X_TOKEN = 'super-secret-token-123';
  try {
    const http = async () => res({ detail: 'Unauthorized super-secret-token-123' }, { ok: false, status: 401 });
    await assert.rejects(() => nets.publish('x', { text: 'hi' }, { http }), (e) => e.code === 'http_error' && !/super-secret-token-123/.test(e.message));
  } finally { delete process.env.SOCIAL_X_TOKEN; }
});

// ---------- bulk CSV ----------
test('parseBulk: reads the header, validates every row, and caps at 90', () => {
  const future = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  const csv = ['Text,Channels,Date,Media URL', `"Roof tip, number one",facebook;instagram,${future} 09:00,https://cdn.example.com/a.jpg`, `Plain post,facebook,${future},`].join('\n');
  const r = planner.parseBulk(csv);
  assert.equal(r.errors.length, 0);
  assert.equal(r.rows.length, 2);
  assert.deepEqual(r.rows[0].channels, ['facebook', 'instagram']);
  assert.equal(r.rows[0].text, 'Roof tip, number one');
  assert.equal(r.rows[0].scheduledAt, `${future}T09:00:00.000Z`);
  const bad = planner.parseBulk(['text,channels,date', 'x,facebook,not-a-date', ',facebook,', 'y,myspace,', 'z,instagram,'].join('\n'));
  assert.equal(bad.rows.length, 0);
  assert.deepEqual(bad.errors.map((e) => e.line), [2, 3, 4, 5]);
  assert.match(bad.errors[0].error, /not a valid date/);
  assert.match(bad.errors[2].error, /unknown channel/);
  assert.match(bad.errors[3].error, /image or a video/, 'a row is previewed per network');
  const past = planner.parseBulk('text,channels,date\nold,facebook,2020-01-01 09:00');
  assert.match(past.errors[0].error, /in the past/);
  const many = ['text,channels'].concat(Array.from({ length: 91 }, (_, i) => `post ${i},facebook`)).join('\n');
  assert.throws(() => planner.parseBulk(many), /at most 90/);
  assert.throws(() => planner.parseBulk('text\nonly text'), /"channels" column/);
  assert.throws(() => planner.parseBulk('channels\nfacebook'), /"text" column/);
});

// ---------- recurrence ----------
test('compose preview: the same words on two networks are refused up front; a recurring post and a feed take one network', () => {
  const plans = planner.planCompose({ text: 'Check your gutters after every big storm.' }, ['facebook', 'x']);
  assert.equal(plans[0].preview.ok, true);
  assert.equal(plans[1].preview.ok, false);
  assert.match(plans[1].preview.errors.join(' '), /Same words as facebook/);
  const own = planner.planCompose({ text: 'Check your gutters after every big storm.', variants: { x: { text: 'Gutters first after a storm.' } } }, ['facebook', 'x']);
  assert.ok(own.every((p) => p.preview.ok));
  assert.throws(() => planner.planCompose({ text: 'x' }, ['myspace']), /Unknown channel/);
});

test('occurrences: daily, weekly, monthly (clamped to month end) and yearly', () => {
  const from = new Date('2026-01-01T00:00:00Z');
  const to = new Date('2027-12-31T00:00:00Z');
  const daily = planner.occurrences({ freq: 'daily', every_n: 2, start_at: '2026-01-10T09:00:00Z' }, from, new Date('2026-01-16T00:00:00Z'));
  assert.deepEqual(daily.map((d) => d.toISOString().slice(0, 10)), ['2026-01-10', '2026-01-12', '2026-01-14']);
  const weekly = planner.occurrences({ freq: 'weekly', every_n: 1, start_at: '2026-01-05T09:00:00Z' }, from, new Date('2026-01-27T00:00:00Z'));
  assert.deepEqual(weekly.map((d) => d.toISOString().slice(0, 10)), ['2026-01-05', '2026-01-12', '2026-01-19', '2026-01-26']);
  const monthly = planner.occurrences({ freq: 'monthly', every_n: 1, start_at: '2026-01-31T09:00:00Z' }, from, new Date('2026-04-30T23:00:00Z'));
  assert.deepEqual(monthly.map((d) => d.toISOString().slice(0, 10)), ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30']);
  const yearly = planner.occurrences({ freq: 'yearly', every_n: 1, start_at: '2024-02-29T09:00:00Z' }, from, to);
  assert.deepEqual(yearly.map((d) => d.toISOString().slice(0, 10)), ['2026-02-28', '2027-02-28']);
  const capped = planner.occurrences({ freq: 'daily', every_n: 1, start_at: '2026-01-01T09:00:00Z', until_at: '2026-01-03T12:00:00Z' }, from, to);
  assert.equal(capped.length, 3, 'until_at stops the series');
});

// ---------- queues ----------
test('parseSlots and nextSlots: weekly time slots, skipping the ones taken', () => {
  const slots = planner.parseSlots('Mon 09:00\nThu 14:30');
  assert.deepEqual(slots, [{ dow: 1, time: '09:00' }, { dow: 4, time: '14:30' }]);
  assert.throws(() => planner.parseSlots('Funday 99:00'), /should look like/);
  assert.throws(() => planner.parseSlots('Mon 25:00'), /not a valid time/);
  assert.throws(() => planner.parseSlots(''), /at least one/);
  const from = new Date('2026-11-02T10:00:00Z'); // a Monday, after the 09:00 slot
  const next = planner.nextSlots(slots, from, 3);
  assert.deepEqual(next.map((d) => d.toISOString()), ['2026-11-05T14:30:00.000Z', '2026-11-09T09:00:00.000Z', '2026-11-12T14:30:00.000Z']);
  const taken = new Set([new Date('2026-11-05T14:30:00Z').getTime()]);
  assert.equal(planner.nextSlots(slots, from, 1, taken)[0].toISOString(), '2026-11-09T09:00:00.000Z');
});

// ---------- RSS ----------
test('parseFeed: RSS 2.0 and Atom items, with entities and CDATA decoded', () => {
  const rss = `<?xml version="1.0"?><rss><channel><title>Blog</title>
    <item><title><![CDATA[Flat roof &amp; drainage]]></title><link>https://example.com/a</link><guid>g-1</guid><pubDate>Mon, 02 Nov 2026 10:00:00 GMT</pubDate></item>
    <item><title>No link here</title></item>
    <item><title>Second</title><link>https://example.com/b</link></item></channel></rss>`;
  const items = feeds.parseFeed(rss);
  assert.equal(items.length, 2);
  assert.equal(items[0].title, 'Flat roof & drainage');
  assert.equal(items[0].guid, 'g-1');
  assert.equal(items[1].guid, 'https://example.com/b', 'the link stands in for a missing guid');
  const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Atom one</title><id>tag:x,1</id><link rel="self" href="https://example.com/self"/><link rel="alternate" href="https://example.com/atom-1"/><updated>2026-11-02T10:00:00Z</updated></entry></feed>`;
  const a = feeds.parseFeed(atom);
  assert.deepEqual(a.map((i) => [i.title, i.link, i.guid]), [['Atom one', 'https://example.com/atom-1', 'tag:x,1']]);
  assert.deepEqual(feeds.parseFeed('<html>not a feed</html>'), []);
  assert.deepEqual(feeds.parseFeed(`<rss><item><title>x</title><link>javascript:alert(1)</link></item></rss>`), [], 'only http(s) links');
});

// ---------- webhook signatures ----------
test('metaSignatureOk accepts only the HMAC of the exact raw body', () => {
  const body = Buffer.from('{"entry":[]}');
  const sig = `sha256=${crypto.createHmac('sha256', 'appsecretappsecret12').update(body).digest('hex')}`;
  assert.equal(hooks.metaSignatureOk('appsecretappsecret12', body, sig), true);
  assert.equal(hooks.metaSignatureOk('appsecretappsecret12', Buffer.from('{"entry":[ ]}'), sig), false, 'a changed body fails');
  assert.equal(hooks.metaSignatureOk('othersecretothersec', body, sig), false);
  assert.equal(hooks.metaSignatureOk('', body, sig), false, 'no secret saved = nothing passes');
  assert.equal(hooks.metaSignatureOk('appsecretappsecret12', body, ''), false);
  assert.equal(hooks.metaSignatureOk('appsecretappsecret12', body, 'sha256=00'), false);
});

// ---------- comment trigger filters ----------
test('comment triggers are live; the keyword filter matches any listed word inside the comment', () => {
  const live = wf.builderCatalogue().triggers.map((t) => t.key);
  for (const k of ['facebook_comment_s_on_a_post', 'instagram_comment_s_on_a_post', 'google_lead_form_submitted']) assert.ok(live.includes(k), `${k} is offered`);
  assert.deepEqual(wf.TRIGGER_FILTERS.facebook_comment_s_on_a_post, ['post_id', 'keyword']);
  assert.equal(wf.matches({ keyword: 'quote' }, { keyword: 'can i get a quote please' }), true);
  assert.equal(wf.matches({ keyword: 'quote|estimate' }, { keyword: 'what is the estimate' }), true);
  assert.equal(wf.matches({ keyword: 'quote' }, { keyword: 'nice roof' }), false);
  assert.equal(wf.matches({ keyword: 'QUOTE' }, { keyword: 'a quote' }), true, 'case-insensitive');
  assert.equal(wf.matches({ post_id: '55' }, { post_id: '55' }), true);
  assert.equal(wf.matches({ post_id: '55' }, { post_id: '56' }), false);
  assert.equal(wf.matches({ keyword: '' }, { keyword: 'anything' }), true, 'an empty filter matches all');
});

// ---------- ads: Meta ----------
const metaSpec = () => ({ name: 'Spring tune-up', objective: 'OUTCOME_LEADS', special_ad_categories: ['NONE'], adsets: [{ name: 'Richmond', daily_budget_cents: 1500, targeting: { countries: ['US'], age_min: 25, age_max: 60, lat: 37.7479, lng: -84.2947, radius_miles: 20 }, ads: [{ name: 'Ad A', message: 'Free roof check this week.', headline: 'Roof check', link: 'https://example.com/roof', cta: 'GET_QUOTE' }] }] });

test('Meta: a valid spec builds campaign, ad set, creative and ad, every one PAUSED', () => {
  const v = adMeta.validateSpec(metaSpec());
  assert.deepEqual(v.errors, []);
  assert.equal(v.daily_budget_cents, 1500);
  const calls = adMeta.buildCalls(v.spec, { adAccountId: '123456789', pageId: '987654321' });
  assert.deepEqual(calls.map((c) => c.key), ['campaign', 'adset0', 'creative0_0', 'ad0_0']);
  assert.ok(calls.every((c) => c.path.startsWith('/act_123456789/')));
  for (const c of calls.filter((x) => x.key !== 'creative0_0')) assert.equal(c.body.status, 'PAUSED', `${c.key} is paused`);
  assert.ok(!JSON.stringify(calls).includes('"ACTIVE"'), 'no object is ever ACTIVE');
  assert.equal(calls[1].body.targeting.geo_locations.custom_locations[0].radius, 20);
  assert.deepEqual(calls[1].body.campaign_id, { ref: 'campaign' });
});

test('Meta: limits and housing rules are enforced', () => {
  const s = metaSpec();
  s.adsets = Array.from({ length: 11 }, () => metaSpec().adsets[0]);
  assert.match(adMeta.validateSpec(s).errors.join(' '), /at most 10 ad sets/);
  const t = metaSpec(); t.adsets[0].ads = Array.from({ length: 11 }, () => metaSpec().adsets[0].ads[0]);
  assert.match(adMeta.validateSpec(t).errors.join(' '), /at most 10 ads/);
  const h = metaSpec(); h.special_ad_categories = ['HOUSING'];
  const e = adMeta.validateSpec(h).errors.join(' ');
  assert.match(e, /housing ads cannot narrow age/);
  h.adsets[0].targeting = { countries: ['US'], age_min: 18, age_max: 65, lat: 37.7, lng: -84.3, radius_miles: 5 };
  assert.match(adMeta.validateSpec(h).errors.join(' '), /radius of at least 15/);
  h.adsets[0].targeting.radius_miles = 15;
  assert.deepEqual(adMeta.validateSpec(h).errors, []);
  const m = metaSpec(); m.adsets[0].daily_budget_cents = 10; m.adsets[0].ads[0].link = 'http://insecure.example.com'; m.objective = 'WHATEVER';
  const me = adMeta.validateSpec(m).errors.join(' ');
  assert.match(me, /daily budget/); assert.match(me, /https/); assert.match(me, /Objective/);
  // a stored draft (normalised spec) validates the same way: the place survives the round trip
  const round = adMeta.validateSpec(adMeta.validateSpec(metaSpec()).spec);
  assert.deepEqual(round.errors, []);
  assert.equal(round.spec.adsets[0].targeting.geo.radius_miles, 20);
});

test('Meta lead form needs a privacy link and at least one question', () => {
  assert.match(adMeta.validateLeadForm({ name: 'Quote', questions: ['EMAIL'] }).errors.join(' '), /privacy policy/);
  assert.match(adMeta.validateLeadForm({ name: 'Quote', privacy_url: 'https://example.com/p', questions: ['DROP'] }).errors.join(' '), /at least one question/);
  const ok = adMeta.validateLeadForm({ name: 'Quote', privacy_url: 'https://example.com/p', questions: ['full_name', 'EMAIL', 'EMAIL'] });
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.spec.questions, [{ type: 'FULL_NAME' }, { type: 'EMAIL' }]);
});

test('Meta submit without a credential sends nothing', async () => {
  let calls = 0;
  await assert.rejects(() => adMeta.submit(adMeta.validateSpec(metaSpec()).spec, { http: async () => { calls++; return res({}); } }), (e) => e.code === 'needs_credentials' && /ADS_META_TOKEN/.test(e.message));
  assert.equal(calls, 0);
});

test('Meta submit with a credential creates in order, substitutes ids, and stops at the first failure', async () => {
  process.env.ADS_META_TOKEN = 'adtok'; process.env.ADS_META_ACCOUNT = '123456789'; process.env.ADS_META_PAGE = '987654321';
  try {
    const sent = [];
    let n = 0;
    const http = async (url, opts) => { sent.push({ url, auth: opts.headers.Authorization, body: JSON.parse(opts.body) }); return res({ id: `id${++n}` }); };
    const ids = await adMeta.submit(adMeta.validateSpec(metaSpec()).spec, { http });
    assert.deepEqual(ids, { campaign: 'id1', adset0: 'id2', creative0_0: 'id3', ad0_0: 'id4' });
    assert.equal(sent[1].body.campaign_id, 'id1');
    assert.equal(sent[3].body.adset_id, 'id2');
    assert.equal(sent[3].body.creative.creative_id, 'id3');
    assert.ok(sent.every((s) => s.auth === 'Bearer adtok'));
    assert.ok(sent.every((s) => s.body.status === undefined || s.body.status === 'PAUSED'));
    const failing = async (url) => (/adsets/.test(url) ? res({ error: { message: 'bad adtok' } }, { ok: false, status: 400 }) : res({ id: 'c1' }));
    await assert.rejects(() => adMeta.submit(adMeta.validateSpec(metaSpec()).spec, { http: failing }), (e) => e.code === 'meta_error' && e.created.campaign === 'c1' && !/adtok/.test(e.message));
  } finally { for (const k of Object.keys(process.env)) if (/^ADS_/.test(k)) delete process.env[k]; }
});

// ---------- ads: Google ----------
const gSpec = () => ({ name: 'Roof repair search', daily_budget_cents: 2000, ad_groups: [{ name: 'Repair', cpc_bid_cents: 150, keywords: [{ text: 'roof repair richmond ky', match: 'PHRASE' }], ads: [{ headlines: ['Roof repair', 'Free inspection', 'Local roofers'], descriptions: ['Leaks fixed fast by a local crew.', 'Call for a free roof check today.'], final_url: 'https://example.com/roof' }] }] });

test('Google: a valid spec builds paused budget, campaign, ad group, keywords and ad', () => {
  const v = adGoogle.validateSpec(gSpec());
  assert.deepEqual(v.errors, []);
  const calls = adGoogle.buildCalls(v.spec, { customerId: '1234567890' });
  assert.deepEqual(calls.map((c) => c.key), ['budget', 'campaign', 'group0', 'kw0', 'ad0_0']);
  assert.equal(calls[0].body.operations[0].create.amountMicros, '20000000', '2000 cents = 20 dollars = 20,000,000 micros');
  assert.equal(calls[1].body.operations[0].create.status, 'PAUSED');
  assert.equal(calls[2].body.operations[0].create.status, 'PAUSED');
  assert.equal(calls[4].body.operations[0].create.status, 'PAUSED');
  assert.equal(calls[1].body.operations[0].create.networkSettings.targetContentNetwork, false);
  assert.ok(!/"status":"ENABLED"/.test(JSON.stringify(calls.filter((c) => c.key !== 'kw0'))), 'only keyword criteria are ENABLED');
});

test('Google: ad text limits and the three-ads-per-group cap', () => {
  const g = gSpec();
  g.ad_groups[0].ads[0].headlines = ['A'.repeat(31), 'b', 'c'];
  assert.match(adGoogle.validateSpec(g).errors.join(' '), /over 30 characters/);
  const h = gSpec(); h.ad_groups[0].ads[0].descriptions = ['only one'];
  assert.match(adGoogle.validateSpec(h).errors.join(' '), /2 to 4 descriptions/);
  const i = gSpec(); i.ad_groups[0].ads = Array.from({ length: 4 }, () => gSpec().ad_groups[0].ads[0]);
  assert.match(adGoogle.validateSpec(i).errors.join(' '), /at most 3 ads/);
  const j = gSpec(); j.ad_groups[0].keywords = []; j.ad_groups[0].ads[0].final_url = 'http://x.example.com';
  const e = adGoogle.validateSpec(j).errors.join(' ');
  assert.match(e, /keyword/); assert.match(e, /https/);
});

test('Google submit needs the developer token and sends nothing without it', async () => {
  let calls = 0;
  await assert.rejects(() => adGoogle.submit(adGoogle.validateSpec(gSpec()).spec, { http: async () => { calls++; return res({}); } }), (e) => e.code === 'needs_credentials' && /ADS_GOOGLE_DEVELOPER_TOKEN/.test(e.message));
  assert.equal(calls, 0);
  process.env.ADS_GOOGLE_TOKEN = 'gtok'; process.env.ADS_GOOGLE_DEVELOPER_TOKEN = 'devtok'; process.env.ADS_GOOGLE_CUSTOMER_ID = '123-456-7890';
  try {
    const sent = [];
    const http = async (url, opts) => { sent.push({ url, headers: opts.headers, body: JSON.parse(opts.body) }); return res({ results: [{ resourceName: `customers/1234567890/x/${sent.length}` }] }); };
    const names = await adGoogle.submit(adGoogle.validateSpec(gSpec()).spec, { http });
    assert.equal(Object.keys(names).length, 5);
    assert.equal(sent[0].headers['developer-token'], 'devtok');
    assert.equal(sent[1].body.operations[0].create.campaignBudget, 'customers/1234567890/x/1', 'the budget resource name is substituted');
    assert.match(sent[0].url, /customers\/1234567890\/campaignBudgets:mutate$/);
  } finally { for (const k of Object.keys(process.env)) if (/^ADS_/.test(k)) delete process.env[k]; }
});

// ---------- conversions ----------
test('conversions: identifiers are normalised then hashed, never sent in the clear', () => {
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
  assert.equal(adConv.hashEmail('  Jane.Doe@Example.COM '), sha('jane.doe@example.com'));
  assert.equal(adConv.hashEmail('not an email'), '');
  assert.equal(adConv.hashPhone('(859) 555-0123'), sha('18595550123'), 'US numbers get the country code');
  assert.equal(adConv.hashPhone('+1 859 555 0123'), sha('18595550123'));
  assert.equal(adConv.hashPhone('12'), '');
  const rows = [{ event_name: 'Lead', event_time: '2026-11-02T10:00:00Z', event_id: 'e1', user_data: JSON.stringify({ em: sha('a@b.co') }), value_cents: 12550, currency: 'USD', click_id: null }];
  const body = adConv.metaEvents(rows);
  assert.equal(body.data[0].event_time, 1793613600);
  assert.deepEqual(body.data[0].user_data, { em: [sha('a@b.co')] });
  assert.deepEqual(body.data[0].custom_data, { value: 125.5, currency: 'USD' });
  assert.ok(!JSON.stringify(body).includes('a@b.co'));
  const up = adConv.googleUpload([{ ...rows[0], click_id: 'gclid-1' }, { ...rows[0], event_id: 'e2' }], { customerId: '1234567890', conversionAction: '555' });
  assert.equal(up.conversions.length, 1, 'a row with no click id cannot be matched and is left out');
  assert.equal(up.conversions[0].conversionAction, 'customers/1234567890/conversionActions/555');
  assert.equal(up.conversions[0].conversionDateTime, '2026-11-02 10:00:00+00:00');
  assert.equal(up.partialFailure, true);
});
