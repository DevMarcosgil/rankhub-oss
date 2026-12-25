// test/ghl-batch-t.pure.test.js - GHL Batch T (20 phone/ads rows). No database, no network: the pure rules only -
// Meta spec extensions (targeting, carousel/video, messaging destinations, budgets, placements), custom-value
// resolution, the local ad preview, the pixel snippet, the live-edit diff, brand readiness and audience hashing.
// Run: node scripts/quiet.mjs -- node --test test/ghl-batch-t.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

const meta = await import('../src/ads/meta.js');
const cv = await import('../src/ads/custom-values.js');
const preview = await import('../src/ads/preview.js');
const pixel = await import('../src/ads/pixel.js');
const manager = await import('../src/ads/manager.js');
const brand = await import('../src/crm/phone/brand-profile.js');
const audiences = await import('../src/ads/audiences.js');
const conv = await import('../src/ads/conversions.js');
const mcp = await import('../src/api/mcp-tools.js');

const baseSpec = (over = {}) => ({
  name: 'Spring roofs', objective: 'OUTCOME_TRAFFIC',
  adsets: [{ name: 'Set 1', daily_budget_cents: 1500, targeting: { countries: ['US'] }, ads: [{ name: 'Ad 1', message: 'Roof repair done right', headline: 'Free inspection', link: 'https://example.com/roofs', cta: 'GET_QUOTE' }] }],
  ...over,
});

// ---------- D-A5-032: audience targeting ----------
test('D-A5-032 targeting: interests, custom audiences and geo exclusions reach the Graph targeting', () => {
  const spec = baseSpec();
  spec.adsets[0].targeting = { countries: ['US'], interests: [{ id: '6003139266461', name: 'Home improvement' }], custom_audiences: ['111', '222'], excluded_custom_audiences: ['333'], geo_exclude: { countries: ['CA'], places: [{ lat: 38, lng: -84.5, radius_miles: 10 }] } };
  const { spec: v, errors } = meta.validateSpec(spec);
  assert.deepEqual(errors, []);
  const calls = meta.buildCalls(v, { adAccountId: '123', pageId: '55' });
  const t = calls[1].body.targeting;
  assert.deepEqual(t.flexible_spec, [{ interests: [{ id: '6003139266461', name: 'Home improvement' }] }]);
  assert.deepEqual(t.custom_audiences, [{ id: '111' }, { id: '222' }]);
  assert.deepEqual(t.excluded_custom_audiences, [{ id: '333' }]);
  assert.deepEqual(t.excluded_geo_locations.countries, ['CA']);
  assert.equal(t.excluded_geo_locations.custom_locations[0].radius, 10);
});

test('D-A5-032 targeting: a plain spec keeps the exact old targeting shape', () => {
  const { spec: v, errors } = meta.validateSpec(baseSpec());
  assert.deepEqual(errors, []);
  const t = meta.buildCalls(v, { adAccountId: '123', pageId: '55' })[1].body.targeting;
  assert.deepEqual(t.publisher_platforms, ['facebook', 'instagram']);
  assert.equal(t.flexible_spec, undefined);
  assert.equal(t.custom_audiences, undefined);
});

// ---------- D-A5-036: carousel + video ----------
test('D-A5-036 carousel: cards become child_attachments; fewer than 2 cards is an error', () => {
  const spec = baseSpec();
  spec.adsets[0].ads[0] = { name: 'Cards', message: 'Pick your roof', link: 'https://example.com/', creative_type: 'carousel', cards: [{ image_url: 'https://example.com/1.jpg', headline: 'Shingle', link: 'https://example.com/shingle' }, { image_url: 'https://example.com/2.jpg', headline: 'Metal', link: 'https://example.com/metal' }] };
  const { spec: v, errors } = meta.validateSpec(spec);
  assert.deepEqual(errors, []);
  const creative = meta.buildCalls(v, { adAccountId: '1', pageId: '9' }).find((c) => c.key === 'creative0_0');
  assert.equal(creative.body.object_story_spec.link_data.child_attachments.length, 2);
  assert.equal(creative.body.object_story_spec.link_data.child_attachments[1].name, 'Metal');
  const bad = baseSpec(); bad.adsets[0].ads[0] = { name: 'X', message: 'm', link: 'https://example.com/', creative_type: 'carousel', cards: [{ image_url: 'https://example.com/1.jpg', link: 'https://example.com/' }] };
  assert.ok(meta.validateSpec(bad).errors.some((e) => /carousel needs 2/.test(e)));
});

test('D-A5-036 video: an id is used directly; a URL adds an upload call whose id the creative references', () => {
  const byId = baseSpec(); byId.adsets[0].ads[0] = { name: 'V', message: 'Watch', link: 'https://example.com/', creative_type: 'video', video_id: '777' };
  const calls1 = meta.buildCalls(meta.validateSpec(byId).spec, { adAccountId: '1', pageId: '9' });
  assert.equal(calls1.find((c) => c.key === 'creative0_0').body.object_story_spec.video_data.video_id, '777');
  assert.ok(!calls1.some((c) => c.key.startsWith('video')));
  const byUrl = baseSpec(); byUrl.adsets[0].ads[0] = { name: 'V', message: 'Watch', link: 'https://example.com/', creative_type: 'video', video_url: 'https://example.com/v.mp4' };
  const calls2 = meta.buildCalls(meta.validateSpec(byUrl).spec, { adAccountId: '1', pageId: '9' });
  assert.equal(calls2.find((c) => c.key === 'video0_0').body.file_url, 'https://example.com/v.mp4');
  assert.deepEqual(calls2.find((c) => c.key === 'creative0_0').body.object_story_spec.video_data.video_id, { ref: 'video0_0' });
  const bad = baseSpec(); bad.adsets[0].ads[0] = { name: 'V', message: 'm', link: 'https://example.com/', creative_type: 'video' };
  assert.ok(meta.validateSpec(bad).errors.some((e) => /video id/.test(e)));
});

// ---------- D-A5-038: messaging destinations ----------
test('D-A5-038 messaging: a WhatsApp destination optimizes for conversations and the CTA carries the number', () => {
  const spec = baseSpec({ objective: 'OUTCOME_ENGAGEMENT' });
  spec.adsets[0].destination = { type: 'WHATSAPP', whatsapp_number: '+15025550123' };
  const { spec: v, errors } = meta.validateSpec(spec);
  assert.deepEqual(errors, []);
  const calls = meta.buildCalls(v, { adAccountId: '1', pageId: '9' });
  assert.equal(calls[1].body.optimization_goal, 'CONVERSATIONS');
  assert.equal(calls[1].body.destination_type, 'WHATSAPP');
  assert.equal(calls[1].body.promoted_object.whatsapp_number, '+15025550123');
  assert.equal(calls[2].body.object_story_spec.link_data.call_to_action.type, 'WHATSAPP_MESSAGE');
  const wrong = baseSpec(); wrong.adsets[0].destination = { type: 'MESSENGER' };
  assert.ok(meta.validateSpec(wrong).errors.some((e) => /engagement objective/.test(e)));
});

// ---------- D-A5-044 + GHL-324: budgets, bid strategies, placements ----------
test('D-A5-044 budgets: campaign-level daily and lifetime budgets, bid caps at both levels', () => {
  const camp = baseSpec({ budget_mode: 'campaign', daily_budget_cents: 5000, bid_strategy: 'COST_CAP', bid_amount_cents: 900 });
  delete camp.adsets[0].daily_budget_cents;
  const { spec: v, errors } = meta.validateSpec(camp);
  assert.deepEqual(errors, []);
  const calls = meta.buildCalls(v, { adAccountId: '1', pageId: '9' });
  assert.equal(calls[0].body.daily_budget, 5000);
  assert.equal(calls[0].body.bid_strategy, 'COST_CAP');
  assert.equal(calls[0].body.bid_amount, 900);
  assert.equal(calls[1].body.daily_budget, undefined);
  const life = baseSpec({ budget_mode: 'campaign', lifetime_budget_cents: 20000, end_time: '2027-01-31T00:00:00Z' });
  delete life.adsets[0].daily_budget_cents;
  assert.equal(meta.buildCalls(meta.validateSpec(life).spec, { adAccountId: '1', pageId: '9' })[0].body.lifetime_budget, 20000);
  const noEnd = baseSpec({ budget_mode: 'campaign', lifetime_budget_cents: 20000 });
  assert.ok(meta.validateSpec(noEnd).errors.some((e) => /end date/.test(e)));
  const cap = baseSpec(); cap.adsets[0].bid_strategy = 'LOWEST_COST_WITH_BID_CAP'; cap.adsets[0].bid_amount_cents = 250;
  const capCalls = meta.buildCalls(meta.validateSpec(cap).spec, { adAccountId: '1', pageId: '9' });
  assert.equal(capCalls[1].body.bid_strategy, 'LOWEST_COST_WITH_BID_CAP');
  assert.equal(capCalls[1].body.bid_amount, 250);
  const capBad = baseSpec(); capBad.adsets[0].bid_strategy = 'COST_CAP';
  assert.ok(meta.validateSpec(capBad).errors.some((e) => /bid amount/.test(e)));
});

test('GHL-324 placements: Instagram-only and manual positions reach the targeting', () => {
  const ig = baseSpec(); ig.adsets[0].placements = { instagram_only: true };
  const t1 = meta.buildCalls(meta.validateSpec(ig).spec, { adAccountId: '1', pageId: '9' })[1].body.targeting;
  assert.deepEqual(t1.publisher_platforms, ['instagram']);
  const manual = baseSpec(); manual.adsets[0].placements = { platforms: ['facebook'], facebook_positions: ['feed', 'search'] };
  const t2 = meta.buildCalls(meta.validateSpec(manual).spec, { adAccountId: '1', pageId: '9' })[1].body.targeting;
  assert.deepEqual(t2.publisher_platforms, ['facebook']);
  assert.deepEqual(t2.facebook_positions, ['feed', 'search']);
});

// ---------- D-A5-034: custom values ----------
test('D-A5-034 custom values: tokens resolve, unknown tokens are named, other namespaces are untouched', () => {
  const values = { city: 'Lexington', offer: 'free inspection' };
  const r = cv.resolveAdText('Roof repair in {{custom.city}} — {{offer}}!', values);
  assert.equal(r.text, 'Roof repair in Lexington — free inspection!');
  assert.deepEqual(r.missing, []);
  const miss = cv.resolveAdText('Call {{custom.phone}} or {{agent}}', values);
  assert.deepEqual(miss.missing.sort(), ['agent', 'phone']);
  const spec = cv.resolveSpecValues({ adsets: [{ ads: [{ message: 'In {{custom.city}}', link: 'https://example.com/{{custom.city}}' }] }] }, values);
  assert.equal(spec.spec.adsets[0].ads[0].message, 'In Lexington');
  assert.deepEqual(spec.missing, []);
});

// ---------- D-A5-043: local preview ----------
test('D-A5-043 preview: feed and story cards render from the spec, with the copy escaped', () => {
  const html = preview.previewHtml({ adsets: [{ ads: [{ name: 'A1', message: 'Leaks <fixed> fast', headline: 'Roof repair', link: 'https://example.com/', cta: 'GET_QUOTE', image_url: 'https://example.com/x.jpg' }] }] }, { brand: 'Central Roof' });
  assert.match(html, /adpv-feed/);
  assert.match(html, /adpv-story/);
  assert.match(html, /Leaks &lt;fixed&gt; fast/);
  assert.match(html, /GET QUOTE/);
  assert.equal(preview.previewHtml({ adsets: [] }), '<p class="adpv-empty">This campaign has no ads yet.</p>');
});

// ---------- D-A5-048/112: pixel ----------
test('D-A5-112 pixel: the snippet carries the id, Lead on submit and Purchase on the marked page; bad ids give nothing', () => {
  const s = pixel.pixelSnippet('123456789012345');
  assert.match(s, /fbq\('init','123456789012345'\)/);
  assert.match(s, /fbq\('track','Lead'\)/);
  assert.match(s, /rh-pixel-event/);
  assert.match(s, /fbq\('track','Purchase'\)/);
  assert.equal(pixel.pixelSnippet('not-a-pixel'), '');
  assert.equal(pixel.validPixelId('12345'), true);
  assert.equal(pixel.validPixelId('12a45'), false);
});

// ---------- D-A5-037: the live-edit diff ----------
test('D-A5-037 diff: budget and text changes are found per object; turning on is refused, pausing is allowed', () => {
  const oldS = meta.validateSpec(baseSpec()).spec;
  const changed = baseSpec(); changed.adsets[0].daily_budget_cents = 2500; changed.adsets[0].ads[0].message = 'New text';
  const newS = meta.validateSpec(changed).spec;
  const d = manager.diffSpecs(oldS, newS, {});
  assert.equal(d.adsets.adset0.daily_budget_cents, 2500);
  assert.equal(d.ads.ad0_0.changes.message, 'New text');
  assert.deepEqual(manager.diffSpecs(oldS, oldS, {}).campaign, {});
  assert.equal(manager.diffSpecs(oldS, oldS, { status: 'PAUSED' }).campaign.status, 'PAUSED');
  assert.throws(() => manager.diffSpecs(oldS, oldS, { status: 'ACTIVE' }), /can only be paused/);
});

// ---------- GHL-761: brand readiness ----------
test('GHL-761 readiness: missing facts are listed by name; a full profile is ready', () => {
  const empty = brand.brandReadiness(null);
  assert.equal(empty.ready, false);
  assert.ok(empty.missing.includes('Legal business name'));
  assert.ok(empty.missing.includes('Tax id (EIN)'));
  const full = { legal_name: 'Acme Roofing LLC', entity_type: 'llc', vertical: 'Roofing', website: 'https://acmeroofing.example', street: '1 Main St', city: 'Richmond', region: 'KY', postal: '40475', contact_name: 'Workspace Owner', contact_email: 'a@b.com', contact_phone: '8595550123', tax_id_last2: '12' };
  assert.deepEqual(brand.brandReadiness(full), { ready: true, missing: [] });
  const badMail = brand.brandReadiness({ ...full, contact_email: 'nope' });
  assert.equal(badMail.ready, false);
  assert.ok(badMail.missing.some((m) => /valid address/.test(m)));
});

// ---------- D-A5-033: hashing ----------
test('D-A5-033 hashing: audience members hash exactly like conversion uploads, deduped', () => {
  const h = audiences.hashMembers([{ email: ' A@B.com ', phone: '(502) 555-0123' }, { email: 'a@b.com', phone: '' }, { email: '', phone: '' }]);
  assert.deepEqual(h.emails, [conv.hashEmail('a@b.com')]);
  assert.deepEqual(h.phones, [conv.hashPhone('5025550123')]);
  assert.equal(h.members, 2);
});

// ---------- D-A5-039: MCP tools ----------
test('D-A5-039 MCP: the ads tools map to the REST routes and hide while the flag is off', () => {
  assert.deepEqual(mcp.toRestCall('ads_list_campaigns', { project: 5 }), { method: 'GET', path: '/api/v1/ads/campaigns?project=5' });
  const submit = mcp.toRestCall('ads_submit_campaign', { project: 5, campaign_id: 9, confirm: true });
  assert.equal(submit.method, 'POST');
  assert.equal(submit.path, '/api/v1/ads/campaigns/9/submit');
  assert.equal(submit.body.confirm, true);
  const off = (name) => name !== 'adsApi';
  assert.equal(mcp.toolVisible('ads_list_campaigns', off), false);
  assert.equal(mcp.toolVisible('ads_list_campaigns', () => true), true);
});
