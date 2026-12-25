// GBP Optimizer v1: resolver, audit extras (P-F/P-G/P-H1), action queue, drafts, reports.
// Pure fixtures only — no live DataForSEO spend, no DB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as opt from '../src/harvest/gbp-optimizer.js';
import { analyzeLocalPack, analyzeCitations, analyzeMentions } from '../src/harvest/gbp-extras.js';
import { scoreGbpAudit } from '../src/harvest/gbp-audit.js';
import { docPdf } from '../src/engines/doc-pdf.js';

const NOW = Date.parse('2026-11-29T12:00:00Z');
const info = {
  title: 'Acme Roofing', cid: '18122406535799358842', category: 'Roofing contractor', additional_categories: ['Gutter cleaning service'],
  is_claimed: true, phone: '+1 555-010-0100', url: 'https://acmeroofing.example/', domain: 'acmeroofing.example',
  address: '100 Main St, Richmond, KY 40475', address_info: { city: 'Richmond' }, total_photos: 84,
  description: 'Acme Roofing is a roofing contractor based in Richmond, serving Madison county homes with roof repair and replacement. Call 555-010-0100.',
  rating: { value: 5, votes_count: 7 }, attributes: { available_attributes: { accessibility: ['has_wheelchair_accessible_entrance'] } },
  work_time: { work_hours: { timetable: { monday: [{ open: 1 }], tuesday: [{ open: 1 }], wednesday: [{ open: 1 }], thursday: [{ open: 1 }], friday: [{ open: 1 }], saturday: null, sunday: null } } },
  services: [{ title: 'Roof repair', snippet: 'Repairs done right.' }, { title: 'Gutter guards', snippet: null }],
  questions_and_answers_count: 1, book_online_url: null,
};

test('parseBusinessInput classifies cid, place id, and name+city', () => {
  assert.equal(opt.parseBusinessInput('18122406535799358842').kind, 'cid');
  assert.equal(opt.parseBusinessInput('cid:9914071330704883930').cid, '9914071330704883930');
  assert.equal(opt.parseBusinessInput('ChIJN1t_tDeuEmsRUsoyG83frY4').kind, 'placeId');
  const nc = opt.parseBusinessInput('Acme Roofing, Richmond');
  assert.deepEqual([nc.kind, nc.name, nc.city], ['nameCity', 'Acme Roofing', 'Richmond']);
  assert.equal(opt.parseBusinessInput('  ').kind, 'empty');
});

test('resolver: cid short-circuits at $0, name goes to Maps SERP, place id to Business Listings', async () => {
  const calls = [];
  const call = async (endpoint, task) => {
    calls.push(endpoint);
    if (endpoint.startsWith('serp/')) return { cost: 0.003, result: [{ items: [{ type: 'maps_search', cid: '18122406535799358842', place_id: 'ChIJx', title: 'Acme Roofing', category: 'Roofing contractor', rating: { value: 5, votes_count: 7 }, address: 'Richmond, KY' }] }] };
    return { cost: 0.01, result: [{ items: [{ cid: 123, place_id: 'ChIJx', title: 'Biz', rating: { value: 4.5, votes_count: 9 } }] }] };
  };
  const byCid = await opt.resolveBusiness({ call }, '18122406535799358842');
  assert.equal(byCid.cost, 0); assert.equal(calls.length, 0);
  const byName = await opt.resolveBusiness({ call }, 'Acme Roofing, Richmond');
  assert.equal(byName.candidates[0].cid, '18122406535799358842');
  assert.equal(byName.candidates[0].source, 'DataForSEO Maps SERP');
  const byPlace = await opt.resolveBusiness({ call }, 'ChIJx1234567890abcdef');
  assert.equal(byPlace.candidates[0].title, 'Biz');
  assert.equal(calls[calls.length - 1], 'business_data/business_listings/search/live');
});

test('placesToInfo maps a Places (New) place into the scorer shape, reviews left unmeasured', () => {
  const place = { displayName: { text: 'Biz' }, primaryTypeDisplayName: { text: 'Roofing contractor' }, rating: 4.8, userRatingCount: 42, formattedAddress: '1 Main St, Richmond, KY', addressComponents: [{ types: ['locality'], longText: 'Richmond' }], nationalPhoneNumber: '(859) 555-0100', websiteUri: 'https://biz.example/', photos: [{}, {}, {}], regularOpeningHours: { periods: [{ open: { day: 1 } }, { open: { day: 2 } }] } };
  const i = opt.placesToInfo(place);
  assert.equal(i.title, 'Biz'); assert.equal(i.rating.value, 4.8); assert.equal(i.rating.votes_count, 42);
  assert.equal(i.address_info.city, 'Richmond'); assert.equal(i.total_photos, 3);
  assert.equal(i.is_claimed, null, 'claimed status is never guessed from public data');
  const r = opt.quickScore(i, { now: NOW });
  assert.ok(r.result.score >= 0 && r.queue, 'quick score + queue build from Places-shaped data');
});

test('local pack analysis: our rank, top-3 board, and gaps', () => {
  const items = [
    { cid: 1, title: 'Rival A', category: 'Roofing contractor', rating: { value: 4.9, votes_count: 120 } },
    { cid: 18122406535799358842, title: 'Acme Roofing', category: 'Roofing contractor', rating: { value: 5, votes_count: 7 } },
    { cid: 2, title: 'Rival B', category: 'Roofing contractor', rating: { value: 4.7, votes_count: 60 } },
    { cid: 3, title: 'Rival C', category: 'General contractor', rating: { value: 4.5, votes_count: 30 } },
  ];
  const pack = analyzeLocalPack(items, info);
  assert.equal(pack.ourRank, 2); assert.equal(pack.inTop3, true);
  assert.equal(pack.competitors.length, 3);
  assert.equal(pack.competitors[0].title, 'Rival A');
  assert.equal(pack.competitors[0].votesGap, 113);
});

test('citation analysis: consistency and duplicate detection by phone/website', () => {
  const items = [
    { title: 'Acme Roofing', phone: '+1 555-010-0100', url: 'https://acmeroofing.example/' },
    { title: 'Acme Roofing', phone: '859-555-9999', url: 'https://old-site.example/' },
    { title: 'Someone Else', phone: '555-010-0100', url: 'https://acmeroofing.example/' },
  ];
  const c = analyzeCitations(items, info);
  assert.equal(c.found, 2); assert.equal(c.consistent, 1); assert.equal(c.duplicates.length, 1);
});

test('mentions analysis: found only when cited or named', () => {
  const parsed = { items: [{ platform: 'chat_gpt', ourSource: true, brands: [] }, { platform: 'google', ourSource: false, brands: ['Other Co'] }], ourSourceCount: 1 };
  assert.equal(analyzeMentions(parsed, info).found, true);
  const parsed2 = { items: [{ platform: 'google', ourSource: false, brands: ['Other Co'] }], ourSourceCount: 0 };
  const m2 = analyzeMentions(parsed2, info);
  assert.equal(m2.found, false); assert.equal(m2.checked, true);
});

const extras = {
  localPack: { keyword: 'Roofing contractor Richmond', ourRank: 2, inTop3: true, depth: 20, competitors: [{ title: 'Rival A', rank: 1, rating: 4.9, votes: 120, votesGap: 113, ratingGap: -0.1, categoryGap: null }] },
  citations: { found: 4, consistent: 3, duplicates: [{ title: 'Acme Roofing', phone: '859-555-9999', url: 'https://old.example/' }], rows: [] },
  llm: { checked: true, found: false, mentions: 12, citedIn: 0, platforms: ['chat_gpt'] },
  prevGrid: null,
};

test('extras finish the audit: P-F, P-G and P-H1 blocks become measured in the same run', () => {
  const base = scoreGbpAudit({ info, updates: [], reviews: { items: [] }, site: null, now: NOW });
  const full = scoreGbpAudit({ info, updates: [], reviews: { items: [] }, site: null, extras, now: NOW });
  const by = Object.fromEntries(full.checks.map((c) => [c.id, c]));
  assert.equal(by['P-F3'].measured, true);
  assert.equal(by['P-F3'].status, 'partial', '3 of 4 consistent');
  assert.equal(by['P-F4'].status, 'fail', 'one duplicate listing');
  assert.equal(by['P-G3'].status, 'pass', 'competitor board captured');
  assert.equal(by['P-G1'].status, 'partial', 'single-point snapshot is half credit, honestly');
  assert.equal(by['P-G2'].measured, false, 'no previous snapshot on a first run');
  assert.equal(by['P-H1'].status, 'fail', 'checked and not found is a measured fail, not a guess');
  assert.ok(full.measuredPoints > base.measuredPoints, `measured points ${base.measuredPoints} -> ${full.measuredPoints}`);
  const fBlock = full.blocks.find((b) => b.block === 'P-F');
  assert.ok(fBlock.measuredPoints >= 3, 'P-F3 + P-F4 measured from listings (F1 needs a site fetch, F2 stays manual)');
});

test('action queue follows gbp-optimize: blockers first, citation + success check on every item', () => {
  const r = scoreGbpAudit({ info: { ...info, is_claimed: false }, updates: [], reviews: { items: [] }, site: null, extras, now: NOW });
  const q = opt.buildActionQueue(r, { profile: info, reviews: { items: [] } });
  assert.ok(q.items.length >= 5);
  assert.equal(q.items[0].tier, 'blocker', 'unclaimed profile is a blocker and ranks first');
  for (const it of q.items) {
    assert.ok(it.owner && it.minutes > 0, 'owner + minutes');
    assert.ok(it.citation && it.citation.length > 3, 'doctrine citation');
    assert.ok(/Re-run the audit/.test(it.successCheck), 'success check');
    assert.equal(it.state, opt.DRAFT_STATE);
  }
  const tiers = q.items.map((i) => i.tier);
  assert.ok(tiers.lastIndexOf('blocker') < tiers.indexOf('cadence') || !tiers.includes('cadence'), 'blockers before cadence');
});

test('drafts are generated for posts and profile copy, and approval never publishes', () => {
  const r = scoreGbpAudit({ info: { ...info, description: 'Short.' }, updates: [], reviews: { items: [] }, site: null, now: NOW });
  const q = opt.buildActionQueue(r, { profile: info });
  const post = q.items.flatMap((i) => i.drafts).find((d) => d.kind === 'post');
  assert.ok(post, 'post draft exists for the posts fix');
  assert.ok(!/\d{3}[-.\s]\d{4}/.test(post.text), 'no phone number in post text (gbp-bible)');
  assert.ok(!/https?:\/\//.test(post.text), 'no URL in post text');
  const desc = q.items.flatMap((i) => i.drafts).find((d) => d.label.includes('description'));
  assert.ok(desc && desc.text.length <= 750, 'description draft within 750 chars');
  const approved = opt.approveQueueItem(q, q.items[0].id);
  assert.match(approved.items[0].state, /not published/, 'approved state still says not published');
  assert.equal(typeof opt.draftCustomerReview, 'undefined', 'no pre-written customer review text generator exists (compliance)');
});

test('client report: white-label, footer states the public-data route, business name escaped', () => {
  const r = scoreGbpAudit({ info: { ...info, title: 'Biz <script>alert(1)</script>' }, updates: [], reviews: { items: [] }, site: null, extras, now: NOW });
  const q = opt.buildActionQueue(r, { profile: info });
  const html = opt.renderClientReport({ result: r, queue: q, brand: { name: 'Acme Agency' }, generatedAt: new Date(NOW) });
  assert.match(html, /Acme Agency/);
  assert.match(html, /not through the Google Business Profile API/);
  assert.match(html, /no edits were made to the live profile/i);
  assert.ok(!html.includes('<script>alert(1)</script>'), 'profile title is escaped');
  assert.ok(!/AggregateRating/.test(html), 'no self-serving review markup');
});

test('R-003 monthly report doc builds and renders to a real PDF via doc-pdf', async () => {
  const r = scoreGbpAudit({ info, updates: [], reviews: { items: [] }, site: null, extras, now: NOW });
  const q = opt.buildActionQueue(r, { profile: info });
  const doc = opt.buildMonthlyReportDoc({ result: { ...r, extras }, queue: q, brand: { name: 'Acme Agency' }, generatedAt: new Date(NOW), keywords: [{ keyword: 'roof repair richmond ky', position: 4 }] });
  assert.equal(doc.brand.name, 'Acme Agency');
  assert.match(doc.sections[0].computed, /not through the Google Business Profile API/);
  const titles = doc.sections[0].tables.map((t) => t.title).join(' | ');
  assert.match(titles, /three fixes/i); assert.match(titles, /Local pack snapshot/); assert.match(titles, /Top keyword positions/);
  const pdf = await docPdf(doc);
  const buf = Buffer.isBuffer(pdf) ? pdf : Buffer.from(pdf);
  assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
  assert.ok(buf.length > 2000, `pdf bytes ${buf.length}`);
});
