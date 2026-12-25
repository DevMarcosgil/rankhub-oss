// Lane S2 (2026-10-17), pure parts, no DB and no network: AI Overview citation + local pack ownership parsed from the
// vendor's documented SERP example, the AI Mode / ChatGPT scraper / LLM Mentions parsers against their documented examples,
// and the change detection behind the in-app alerts. Fixtures in test/fixtures/dfs/ are trimmed copies of the vendor
// pages' own example responses (docs.dataforseo.com, read 2026-10-17); see the header of each parser for the page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseAiOverview, parseLocalPack, parseOwnership, featureChanges, normName, ownNames } from '../src/engines/serp-ownership.js';
import { parseAiModeResult, parseScraperResult } from '../src/jobs/ai_run.js';
import { parseMentions, mentionsTask, mentionsPrice, mentionRow } from '../src/engines/llm-mentions.js';

const fx = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/dfs/${name}`, import.meta.url), 'utf8'));
const serp = () => fx('serp-google-organic-advanced.doc.json').tasks[0].result[0];
const clone = (o) => JSON.parse(JSON.stringify(o));

test('AI Overview: the documented example cites autoevolution.com and pistonheads.com; our domain is found by exact host (www ignored)', () => {
  const r = serp();
  const a = parseAiOverview(r, 'autoevolution.com');
  assert.equal(a.present, true);
  assert.equal(a.loaded, true);
  assert.equal(a.cited, true);
  assert.equal(a.ourRank, 1, 'first reference in the block');
  assert.match(a.ourUrls[0], /^https:\/\/www\.autoevolution\.com\/cars\/bmw-m4-f82-2014\.html/);
  const b = parseAiOverview(r, 'www.pistonheads.com');
  assert.equal(b.cited, true);
  assert.equal(b.ourRank, 2);
  const none = parseAiOverview(r, 'acmeroofing.example');
  assert.equal(none.present, true);
  assert.equal(none.loaded, true);
  assert.equal(none.cited, false, 'loaded and not cited is a real zero');
  assert.equal(parseAiOverview(r, 'evolution.com').cited, false, 'a suffix of another domain is not a match');
  assert.equal(parseAiOverview(r, 'cars.autoevolution.com').cited, false, 'a subdomain is not the apex domain (same rule as organic rows)');
});

test('AI Overview: an in-text link_element (bankrate.com in the example) counts as a cited source', () => {
  const a = parseAiOverview(serp(), 'bankrate.com');
  assert.equal(a.cited, true);
});

test('AI Overview: flagged in item_types but not loaded (asynchronous, no content) is unknown, never "not cited"', () => {
  const r = clone(serp());
  r.items = r.items.filter((i) => i.type !== 'ai_overview');
  r.item_types = r.item_types.filter((t) => t === 'ai_overview' || t === 'organic');
  let a = parseAiOverview(r, 'acmeroofing.example');
  assert.equal(a.present, true);
  assert.equal(a.loaded, false);
  assert.equal(a.cited, null);
  assert.equal(parseOwnership(r, { domain: 'acmeroofing.example', name: 'Acme Roofing' }).aioCited, null);
  // the block is there but flagged asynchronous with no content
  const r2 = clone(serp());
  const blk = r2.items.find((i) => i.type === 'ai_overview');
  blk.asynchronous_ai_overview = true; blk.items = []; blk.references = []; blk.markdown = null;
  a = parseAiOverview(r2, 'autoevolution.com');
  assert.equal(a.loaded, false);
  assert.equal(a.cited, null);
});

test('AI Overview: absent is present=false and cited=null; garbage input never throws', () => {
  const r = clone(serp());
  r.items = r.items.filter((i) => i.type !== 'ai_overview');
  r.item_types = r.item_types.filter((t) => t !== 'ai_overview');
  const a = parseAiOverview(r, 'autoevolution.com');
  assert.deepEqual([a.present, a.loaded, a.cited], [false, false, null]);
  for (const bad of [null, undefined, {}, { items: null }, { items: [null, 3, 'x'] }, []]) {
    assert.doesNotThrow(() => parseOwnership(bad, { domain: 'a.com', name: 'A B' }));
  }
  assert.equal(parseOwnership(null, { domain: 'a.com' }).aioCited, null);
  assert.equal(parseOwnership(null, { domain: 'a.com' }).packPosition, null);
});

test('local pack: the documented slot is matched by Google place id, by exact business name, or by domain; otherwise 0 (shown, not listed)', () => {
  const r = serp();
  const byName = parseLocalPack(r, { name: 'The Signal Pub', domain: 'nothere.com' });
  assert.equal(byName.present, true);
  assert.equal(byName.position, 1);
  assert.equal(byName.matchedBy, 'name');
  const byCid = parseLocalPack(r, { name: 'Other Co', domain: 'nothere.com', settings: JSON.stringify({ gbp_cid: '2754844324650035941' }) });
  assert.equal(byCid.position, 1);
  assert.equal(byCid.matchedBy, 'cid');
  const r2 = clone(r);
  r2.items.find((i) => i.type === 'local_pack').domain = 'www.signalpub.example';
  const byDomain = parseLocalPack(r2, { name: 'Other Co', domain: 'signalpub.example' });
  assert.equal(byDomain.position, 1);
  assert.equal(byDomain.matchedBy, 'domain');
  const notIn = parseLocalPack(r, { name: 'Acme Roofing', domain: 'acmeroofing.example' });
  assert.equal(notIn.present, true);
  assert.equal(notIn.position, 0);
  assert.equal(parseOwnership(r, { name: 'Acme Roofing', domain: 'acmeroofing.example' }).packPosition, 0);
  assert.equal(parseOwnership(r, { name: 'The Signal Pub', domain: 'x.com' }).packPosition, 1);
});

test('local pack: several business items are slots in rank order; a name must match exactly (a longer competitor name is not us)', () => {
  const mk = (rank, title, domain = null) => ({ type: 'local_pack', rank_group: rank, rank_absolute: rank, title, domain, url: null, cid: String(1000 + rank), rating: { value: 4.5, votes_count: 12 } });
  const r = { item_types: ['local_pack'], items: [mk(3, 'Acme Roofing LLC'), mk(1, 'Acme Roofing Pros'), mk(2, 'Bluegrass Roofing', 'bluegrassroofing.com')] };
  const p = parseLocalPack(r, { name: 'Acme Roofing', domain: 'acmeroofing.example' });
  assert.equal(p.size, 3);
  assert.deepEqual(p.slots.map((s) => s.rank), [1, 2, 3]);
  assert.equal(p.position, 3, 'LLC suffix is dropped, "Pros" is a different business');
  assert.equal(p.slots[0].ours, false);
  assert.deepEqual(ownNames({ name: 'Acme Roofing (CRR)' }), ['Acme Roofing']);
  assert.equal(normName('Smith & Sons, LLC'), 'smith and sons');
});

test('no local pack: pack_position is NULL (not 0)', () => {
  const r = clone(serp());
  r.items = r.items.filter((i) => i.type !== 'local_pack');
  const o = parseOwnership(r, { name: 'The Signal Pub', domain: 'x.com' });
  assert.equal(o.packPosition, null);
  assert.equal(o.stored.pack.present, false);
});

test('stored detail carries the sources and the pack slots, trimmed', () => {
  const o = parseOwnership(serp(), { name: 'The Signal Pub', domain: 'autoevolution.com' });
  assert.equal(o.aioCited, 1);
  assert.equal(o.stored.aio.cited, true);
  assert.ok(o.stored.aio.refs.length >= 2 && o.stored.aio.refs.length <= 10);
  assert.equal(o.stored.pack.slots[0].title, 'The Signal Pub');
  assert.equal(o.stored.pack.slots[0].ours, true);
  assert.doesNotThrow(() => JSON.stringify(o.stored));
});

test('featureChanges: gained / lost / moved; NULL on either side or a pack that vanished raises nothing', () => {
  const prev = [
    { keyword_id: 1, aio_cited: 0, pack_position: 0 },
    { keyword_id: 2, aio_cited: 1, pack_position: 2 },
    { keyword_id: 3, aio_cited: null, pack_position: null },
    { keyword_id: 4, aio_cited: 1, pack_position: 3 },
    { keyword_id: 5, aio_cited: 0, pack_position: 1 },
    { keyword_id: 6, aio_cited: 1, pack_position: 1 },
  ];
  const cur = [
    { keyword_id: 1, keyword: 'a', aio_cited: 1, pack_position: 2 },
    { keyword_id: 2, keyword: 'b', aio_cited: 0, pack_position: 0 },
    { keyword_id: 3, keyword: 'c', aio_cited: 1, pack_position: 1 },
    { keyword_id: 4, keyword: 'd', aio_cited: null, pack_position: null },
    { keyword_id: 5, keyword: 'e', aio_cited: 0, pack_position: 3 },
    { keyword_id: 6, keyword: 'f', aio_cited: 1, pack_position: 1 },
    { keyword_id: 7, keyword: 'g', aio_cited: 1, pack_position: 1 },
  ];
  const out = featureChanges(cur, prev).map((x) => `${x.keyword}:${x.kind}:${x.from}>${x.to}`);
  assert.deepEqual(out.sort(), ['a:aio_gained:0>1', 'a:pack_gained:0>2', 'b:aio_lost:1>0', 'b:pack_lost:2>0', 'e:pack_moved:1>3'].sort());
});

test('AI Mode parser reads the documented example: answer text, references and in-text links outside Google; shopping cards are not sources', () => {
  const doc = fx('serp-google-ai-mode.doc.json');
  const p = parseAiModeResult(doc.tasks[0].result);
  assert.ok(p.text.includes('iPhone 16'));
  assert.deepEqual(p.itemTypes, ['ai_overview'], 'the item type is ai_overview, the result type is ai_mode');
  for (const d of ['cnet.com', 'macrumors.com', 'whistleout.com.au', 'argos.co.uk', 'currys.co.uk']) assert.ok(p.cited.includes(d), `${d} cited`);
  assert.ok(!p.cited.some((d) => /google\./.test(d)), 'google product and search links are not sources');
  assert.ok(p.citedUrls.every((u) => !/google\.com/.test(u)));
  assert.equal(p.model, 'google-ai-mode');
  // our domain inside the real example's references is found by the same match rule the SERP parser uses
  const mine = parseAiOverview({ item_types: ['ai_overview'], items: doc.tasks[0].result[0].items }, 'macrumors.com');
  assert.equal(mine.cited, true);
});

test('AI Mode parser: empty / failed results return empty fields, never throw', () => {
  for (const bad of [null, undefined, [], [{}], [{ items: null }], { items: [null] }]) {
    const p = parseAiModeResult(bad);
    assert.equal(p.text, '');
    assert.deepEqual(p.cited, []);
  }
});

test('ChatGPT LLM Scraper parser reads the documented example: answer, sources vs searched domains, brand entities, local businesses', () => {
  const doc = fx('chatgpt-llm-scraper.doc.json');
  const p = parseScraperResult(doc.tasks[0].result);
  assert.equal(p.model, 'gpt-4o');
  assert.ok(p.text.length > 20);
  assert.ok(p.cited.includes('en.wikipedia.org') && p.cited.includes('biography.com'));
  assert.ok(p.brandEntities.includes('SEMrush'));
  assert.ok(p.localBusinesses.length >= 1);
  assert.ok(p.localBusinesses[0].title && p.localBusinesses[0].url);
  assert.ok(p.searchedDomains.includes('britannica.com'), 'looked at, not necessarily cited');
  assert.ok(!p.cited.includes('britannica.com'), 'cited = sources only');
  assert.equal(parseScraperResult([]).text, '');
  assert.deepEqual(parseScraperResult(null).cited, []);
});

test('LLM Mentions: request shape and the documented response example', () => {
  const t = mentionsTask('https://www.acmeroofing.example/', { platform: 'google', limit: 20, locationCode: 1017874 });
  assert.deepEqual(t.target, [{ domain: 'acmeroofing.example', search_filter: 'include' }]);
  assert.equal(t.platform, 'google');
  assert.equal(t.limit, 20);
  assert.equal(mentionsTask('a.com', { platform: 'both' }).platform, undefined, 'omitted platform returns both');
  assert.equal(mentionsTask('a.com', { platform: 'chat_gpt', locationCode: 1017874 }).location_code, 2840, 'ChatGPT data is US only');
  assert.throws(() => mentionsTask('', {}));
  assert.equal(mentionsPrice(20), 0.12);
  assert.equal(mentionsPrice(100), 0.2);
  assert.equal(mentionsPrice(1000), 1.1);

  const doc = fx('llm-mentions-search.doc.json');
  const m = parseMentions(doc.tasks[0].result, 'bmwusa.com');
  assert.equal(m.total, 11859);
  assert.equal(m.offset, 0);
  assert.equal(m.items.length, 1);
  const it = m.items[0];
  assert.equal(it.platform, 'google');
  assert.equal(it.model, 'google_ai_overview');
  assert.equal(it.volume, 1500000);
  assert.equal(it.webSearch, true);
  assert.equal(it.monthly.length, 12);
  assert.equal(it.sources.length, 7);
  assert.equal(it.ourSource, true, 'bmwusa.com is source #1 in the example');
  assert.equal(m.ourSourceCount, 1);
  assert.equal(parseMentions(doc.tasks[0].result, 'acmeroofing.example').ourSourceCount, 0);
  assert.equal(mentionRow(it).sources.split(', ').length, 4);
  // documented nulls and old field names do not break it
  assert.doesNotThrow(() => parseMentions([{ total_count: 3, current_offset: 2, items: [{ question: 'q', answer: null, sources: null, search_results: null, brand_entities: null, monthly_searches: null }] }], 'a.com'));
  assert.equal(parseMentions([{ total_count: 3, current_offset: 2, items: [] }], 'a.com').offset, 2);
  assert.deepEqual(parseMentions(null, 'a.com').items, []);
});

test('SERP features: 19 types tracked, including Local Services Ads; the documented example flags them', async () => {
  const { FEATURE_KEYS, parsePositions } = await import('../src/engines/ranktrack.js');
  const { FEATURE_LABELS } = await import('../src/engines/pt-summary.js');
  assert.equal(FEATURE_KEYS.length, 19);
  assert.ok(FEATURE_KEYS.every((k) => FEATURE_LABELS[k]), 'every tracked feature has a label');
  const p = parsePositions(serp(), 'nothere.com');
  assert.equal(p.featureFlags.local_pack, true);
  assert.equal(p.featureFlags.ai_overview, true);
  assert.equal(p.featureFlags.local_services, true);
  assert.equal(p.featureFlags.twitter, true);
  assert.equal(p.featureFlags.jobs, true);
});
