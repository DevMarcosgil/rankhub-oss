// Builds data/rules/*.json from the JARVIS skill and memory files. Re-runnable; the JSON is the
// artifact the app loads (src/harvest/rules.js). Nothing here is invented: every rule is a heading,
// table row or bullet in a source file, and `source` names it.
//   node scripts/build-rules.mjs [jarvisRoot]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAudit } from './build-rules-parse.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const J = process.argv[2] || 'A:/JARVIS/dev/jarvis';
const SK = `${J}/.claude/skills`;
const OUT = path.join(ROOT, 'data', 'rules');
fs.mkdirSync(OUT, { recursive: true });
const SRC = (p) => p.replace(J, 'A:\\JARVIS\\dev\\jarvis').replace(/\//g, '\\');
const write = (name, obj) => { fs.writeFileSync(path.join(OUT, name), JSON.stringify(obj, null, 1) + '\n'); console.log(name, obj.rules?.length ?? '', obj.counts ? JSON.stringify(obj.counts) : ''); };
const clean = (s) => String(s).replace(/[🔴🟢🟡🛑]/gu, '').replace(/⚠\s*/gu, '').replace(/\*\*/g, '').replace(/`/g, '').replace(/\s+/g, ' ').trim();
const today = new Date().toISOString().slice(0, 10);

// ---------- automation map for the 276 checklist: ruleId -> how it can be evaluated ----------
// mode: crawler (evaluated on the Site Audit checklist tab) | gsc (needs the Google connector) | dataforseo | manual
const A = {};
const crawl = (ids, ref, check) => { for (const id of [].concat(ids)) A[id] = { mode: 'crawler', ref, check }; };
const issues = (ids, ...rules) => crawl(ids, `crawl_issues: ${rules.join(', ')}`, { t: 'issues', rules });
issues('A3', 'http_error', 'fetch_failed', 'redirect_to_error', 'redirect_loop');
issues('A5', 'noindex');
issues('B7', 'redirect_chain');
issues('CI-H3', 'redirect_chain');
issues('E1', 'title_missing', 'title_duplicate');
issues('R-D1', 'title_missing');
issues('R-D3', 'title_duplicate');
issues('R-D8', 'description_duplicate');
issues('E2', 'description_missing', 'description_duplicate', 'description_long');
issues('E5', 'h1_missing', 'h1_multiple');
issues('R-D5', 'h1_multiple');
issues('E7', 'img_alt_missing');
issues('R-F5', 'img_alt_missing');
issues('F6', 'viewport_missing');
issues('R-E5', 'viewport_missing');
issues('CI-G1', 'viewport_missing');
issues('CI-D2', 'canonical_missing');
issues('CI-E12', 'orphan_page');
issues('R-D6', 'lang_missing');
issues('CI-E9', 'broken_internal_link');
issues('E9', 'broken_internal_link');
issues('R-E4', 'mixed_content', 'http_links');
issues('CI-D10', 'mixed_content', 'http_links');
issues('11', 'title_missing', 'title_duplicate');
issues('13', 'description_missing', 'description_duplicate', 'description_long');
issues('15', 'h1_missing', 'h1_multiple');
issues('25', 'img_alt_missing');
issues('28', 'canonical_missing', 'canonical_other');
crawl('A1', 'crawl summary.robotsTxt is not an HTTP 5xx', { t: 'summary_not_match', field: 'robotsTxt', regex: '^http 5' });
crawl('CI-A3', 'crawl summary.robotsTxt is not an HTTP 5xx', { t: 'summary_not_match', field: 'robotsTxt', regex: '^http 5' });
crawl('A7', 'crawl home URL is https and no mixed content', { t: 'home_https' });
crawl('A8', 'crawl summary.sitemap = present', { t: 'summary_eq', field: 'sitemap', value: 'present' });
crawl('CI-B3', 'crawl summary.sitemap = present (found at the site root)', { t: 'summary_eq', field: 'sitemap', value: 'present' });
crawl('CI-A13', 'crawl summary.robotsSitemaps has an absolute Sitemap: line', { t: 'summary_nonempty', field: 'robotsSitemaps' });
crawl('E11', 'crawl_pages.structured_data (presence only; validity is manual)', { t: 'any_page', field: 'structured_data', partial: true });
crawl('R-G1', 'crawl_pages.structured_data (presence only; format and validity are manual)', { t: 'any_page', field: 'structured_data', partial: true });
// Search Console lane (needs the Google connector consent; listed as to-do until then)
for (const id of ['A4', 'B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'C0', 'C0b', 'F1', 'F2', 'F3', 'F4', 'A9', 'CI-B9', 'CI-I1', 'CI-I2']) A[id] = { mode: 'gsc', ref: 'Search Console report (needs the Google connector)' };
for (const id of ['F5', 'R-E2']) A[id] = { mode: 'dataforseo', ref: 'on_page/lighthouse/live/json (Core Web Vitals lab data) or Search Console CWV report' };

// ---------- 1. SEO checklist ----------
const REF = `${SK}/seo-checklist-optimization/references`;
const packs = [
  { key: 'site', file: 'AUDIT-SITE.md', prefix: '', declared: 78, blockSeverity: { A: 'blocker' } },
  { key: 'crawl-index', file: 'AUDIT-CRAWL-INDEX.md', prefix: '', declared: 102 },
  { key: 'ranking', file: 'AUDIT-RANKING-APPEARANCE.md', prefix: '', declared: 96 },
];
const seoRules = [];
const counts = {};
const blocks = {};
for (const p of packs) {
  const rs = parseAudit(`${REF}/${p.file}`, { blockSeverity: p.blockSeverity || {} });
  counts[p.key] = rs.length;
  for (const r of rs) {
    const auto = A[r.id] || null;
    seoRules.push({
      id: p.key === 'site' ? `S-${r.id}` : r.id, pack: p.key, block: r.block, block_title: r.blockTitle, subsection: r.subsection || null,
      text: r.text, how: r.how, pass: r.pass, fix: r.fix, detail: r.detail, severity: r.severity,
      source: `${SRC(`${REF}/${p.file}`)} § ${r.id}`,
      automatable: auto ? { automatable: auto.mode === 'crawler' ? 'yes' : 'no', mode: auto.mode, ref: auto.ref, check: auto.check || null } : { automatable: 'no', mode: 'manual', ref: r.how ? `manual: ${r.how.slice(0, 120)}` : 'manual review against the source doc', check: null },
    });
    blocks[`${p.key}:${r.block}`] = { title: r.blockTitle, n: (blocks[`${p.key}:${r.block}`]?.n || 0) + 1 };
  }
}
// Per-page checklist: 4 hard stops + 34 graded
{
  const lines = fs.readFileSync(`${REF}/AUDIT-PAGE.md`, 'utf8').split(/\r?\n/);
  let sect = null; let n = 0; const rs = [];
  const stops = { 1: 'The commodity test: could a generative AI model have produced this page from general knowledge alone?', 2: 'Truth: every number linked, dated and sourced or absent; no invented deals, clients, jobs or prices; no easily-verified errors', 3: 'Rails: not a doorway, not scraped, not keyword-stuffed (schema, meta, title, alt); no paid links; fair-housing clean; licence byline', 4: 'Crawlability of this specific page' };
  for (const l of lines) {
    let m = /^## 🛑 HARD STOP (\d) — (.*)$/u.exec(l);
    if (m) { rs.push({ id: `PG-HS${m[1]}`, block: 'PG-HS', block_title: 'Hard stops (any fail = do not publish)', subsection: clean(m[2]), text: stops[m[1]], severity: 'blocker' }); continue; }
    m = /^## (.*?)\s*\((\d+)\)\s*$/.exec(l);
    if (m) { sect = clean(m[1]); continue; }
    if (/^# AFTER PUBLISHING/.test(l)) break;
    m = /^(\d+)\.\s+(.*)$/.exec(l);
    if (m && sect) { n++; rs.push({ id: `PG-${m[1]}`, block: 'PG-G', block_title: 'Graded checks', subsection: sect, text: clean(m[2]), severity: 'warning' }); continue; }
  }
  // wrapped continuation lines belong to the previous numbered item: re-read to append
  const byN = new Map(rs.map((r) => [r.id, r]));
  let last = null;
  for (const l of lines) {
    const m = /^(\d+)\.\s+/.exec(l);
    if (m && byN.has(`PG-${m[1]}`)) { last = byN.get(`PG-${m[1]}`); continue; }
    if (/^#/.test(l) || l.trim() === '') { last = null; continue; }
    if (last && /^\s{2,}/.test(l)) last.text = clean(`${last.text} ${l}`);
  }
  counts.page = rs.length;
  const AP = { 'PG-11': ['issues', ['title_missing', 'title_duplicate']], 'PG-13': ['issues', ['description_missing', 'description_duplicate', 'description_long']], 'PG-15': ['issues', ['h1_missing', 'h1_multiple']], 'PG-25': ['issues', ['img_alt_missing']], 'PG-28': ['issues', ['canonical_missing', 'canonical_other']], 'PG-HS4': ['issues', ['noindex', 'http_error', 'fetch_failed']] };
  for (const r of rs) {
    const a = AP[r.id];
    seoRules.push({ ...r, how: null, pass: null, fix: null, detail: r.text, source: `${SRC(`${REF}/AUDIT-PAGE.md`)} § ${r.id.replace('PG-', '').replace('HS', 'HARD STOP ')}`,
      automatable: a ? { automatable: 'yes', mode: 'crawler', ref: `crawl_issues: ${a[1].join(', ')}`, check: { t: 'issues', rules: a[1] } } : { automatable: 'no', mode: 'manual', ref: 'manual review before publishing (editorial judgement)', check: null } });
  }
}
write('seo-checklist-276.json', {
  pack: 'seo-checklist-276', title: 'SEO checklist (Google doctrine)', version: today, source_skill: SRC(`${SK}/seo-checklist-optimization`),
  note: 'Canonical: Google\'s own docs outrank every third-party SEO source. The skill headers declare Site 78 / Crawl-Index 102 / Ranking 96 (= 276) and Page 34, but the block headings and the check IDs actually present in the files number more; every check that exists is included here.',
  declared: { site: 78, 'crawl-index': 102, ranking: 96, page: 34, total_276: 276 }, counts, total: seoRules.length,
  blocks, rules: seoRules,
});

// ---------- 2. Paige GBP audit ----------
{
  const file = `${SK}/paige/references/PAIGE-AUDIT.md`;
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const AUTO = {
    'P-A1': ['dataforseo', 'my_business_info.is_claimed', 'gbp.claimed'], 'P-A3': ['dataforseo', 'my_business_info.category (presence only; "most specific" is manual)', 'gbp.category'],
    'P-A4': ['dataforseo', 'my_business_info.additional_categories', 'gbp.additional_categories'], 'P-A5': ['dataforseo', 'my_business_info.phone + url + work_time (7 days)', 'gbp.contact_hours'],
    'P-B1': ['dataforseo', 'my_business_info.description (400-750 chars, no URL, town + county words)', 'gbp.description'], 'P-B2': ['dataforseo', 'my_business_info.services count', 'gbp.services_count'],
    'P-B3': ['dataforseo', 'my_business_info.services[].snippet', 'gbp.services_described'], 'P-B4': ['dataforseo', 'my_business_info.attributes.available_attributes', 'gbp.attributes'],
    'P-C1': ['dataforseo', 'my_business_updates timestamps, last 30 days', 'gbp.posts_30d'], 'P-D1': ['dataforseo', 'my_business_info.total_photos', 'gbp.photos'],
    'P-E1': ['dataforseo', 'reviews timestamps, last 8 weeks', 'gbp.review_velocity'], 'P-E2': ['dataforseo', 'my_business_info.rating.value', 'gbp.rating'],
    'P-E3': ['dataforseo', 'reviews[].owner_answer', 'gbp.owner_replies'], 'P-E4': ['dataforseo', 'reviews[].review_text keyword scan (town/service)', 'gbp.review_language'],
    'P-E5': ['dataforseo', 'reviews timestamps, burst of 5+ on one day', 'gbp.review_burst'], 'P-F1': ['crawler', 'own fetch of the profile website: phone digits, name and town vs GBP', 'site.nap'],
    'P-F3': ['dataforseo', 'Business Listings search: same-name listings carrying the profile phone + website', 'gbp.citations_consistent'],
    'P-F4': ['dataforseo', 'Business Listings search: same-name listings with a different phone or website', 'gbp.no_duplicates'],
    'P-G1': ['dataforseo', 'Maps SERP local-pack snapshot for "<category> <city>" (full 5x5 grid = Map Rank)', 'gbp.local_pack'],
    'P-G2': ['dataforseo', 'local-pack top-3 share vs the previous audit snapshot', 'gbp.solv_trend'],
    'P-G3': ['dataforseo', 'Maps SERP top-3 competitor board (name, rating, count, categories) + gaps', 'gbp.competitor_board'],
    'P-H1': ['dataforseo', 'LLM Mentions (ai_optimization/llm_mentions): domain cited or business named in AI answers', 'gbp.llm_visibility'],
    'P-H2': ['crawler', 'own fetch of the profile website: JSON-LD LocalBusiness/RealEstateAgent + sameAs', 'site.schema'], 'P-I1': ['dataforseo', 'my_business_info.questions_and_answers_count', 'gbp.qa_count'],
    'P-I2': ['dataforseo', 'my_business_info.book_online_url', 'gbp.booking_link'],
  };
  let blk = null; let blkName = null; let blkPts = null; const rules = []; const blockTotals = [];
  for (const l of lines) {
    let m = /^### (P-[A-I]) (.*?) \((\d+)\)/.exec(l);
    if (m) { blk = m[1]; blkName = m[2]; blkPts = Number(m[3]); blockTotals.push({ block: blk, name: blkName, points: blkPts }); continue; }
    m = /^\| ([A-I]\d+) \| (.*?) \| (\d+) \| (.*?) \|\s*$/.exec(l);
    if (m && blk) {
      const id = `P-${m[1]}`; const a = AUTO[id];
      rules.push({ id, pack: 'paige', block: blk, block_title: blkName, text: clean(m[2]), pass: clean(m[4]), points: Number(m[3]), severity: 'warning',
        source: `${SRC(file)} § ${blk} ${m[1]}`, fix: null,
        automatable: a ? { automatable: 'yes', mode: a[0], ref: a[1], check: a[2] } : { automatable: 'no', mode: 'manual', ref: 'manual: not exposed by DataForSEO Business Data; confirm in the Google profile or the site', check: null } });
    }
  }
  const total = rules.reduce((s, r) => s + r.points, 0);
  write('paige-gbp-60.json', {
    pack: 'paige-gbp-60', title: 'Paige GBP audit (Merchynt-style)', version: today, source_skill: SRC(`${SK}/paige`),
    note: 'The skill header says 60 checks; the tables in PAIGE-AUDIT.md contain the rows below and the block points sum to 100. All rows present in the file are included, none invented.',
    declared: { checks: 60, points: 100, blocks: 9 }, counts: { checks: rules.length, points: total, blocks: blockTotals.length }, total: rules.length, blocks: blockTotals, rules,
  });
}

// ---------- 3. gbp-bible B1-B8 ----------
{
  const file = `${SK}/gbp-bible/references/WANDA-DIGEST.md`;
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const AUTO = {
    'B1.1': ['qa', 'prePublishQA: no phone number in GBP post text', 'qa.gbp_no_phone'], 'B1.2': ['qa', 'prePublishQA: profanity list + identical text across profiles', 'qa.gbp_no_blast'],
    'B1.3': ['qa', 'prePublishQA: Offer posts need title + start/end dates', 'qa.gbp_offer_dates'], 'B1.5': ['qa', 'prePublishQA: post media must be a hosted image URL', 'qa.gbp_media_url'],
    'B2.3': ['dataforseo', 'reviews[].owner_answer coverage', 'gbp.owner_replies'], 'B2.5': ['dataforseo', 'reviews timestamps: no burst of 5+ on one day', 'gbp.review_burst'],
    'B4.1': ['dataforseo', 'my_business_info.description <= 750 chars, no URLs/HTML', 'gbp.description_limit'], 'B4.2': ['dataforseo', 'my_business_info.additional_categories (as few as possible)', 'gbp.categories_few'],
    'B4.3': ['dataforseo', 'my_business_info.title has no phone, URL, ALL-CAPS or tagline', 'gbp.name_clean'], 'B4.5': ['dataforseo', 'my_business_info.services[] titles carry no price/phone', 'gbp.services_clean'],
    'B5.1': ['crawler', 'own fetch of the profile website URL returns 200', 'site.link_ok'],
  };
  let sec = null; let secTitle = null; let n = 0; const rules = []; const sections = [];
  for (const l of lines) {
    let m = /^## (B\d) · (.*?)(?: \(.*\))?\s*$/.exec(l);
    if (m) { sec = m[1]; secTitle = clean(m[2]); n = 0; sections.push({ block: sec, title: secTitle }); continue; }
    m = /^- (.*)$/.exec(l);
    if (m && sec) {
      n++; const id = `${sec}.${n}`; const txt = clean(m[1]); const a = AUTO[id];
      rules.push({ id: `BIBLE:${id}`, pack: 'gbp-bible', block: sec, block_title: secTitle, text: txt, severity: (a && a[0] === 'qa') || /^(Never|No |Self-reviews|Ask everyone)|\bbanned\b|\bnever\b/i.test(txt) ? 'blocker' : 'info',
        source: `${SRC(file)} § ${sec}`, fix: null, points: null,
        automatable: a ? { automatable: 'yes', mode: a[0], ref: a[1], check: a[2] } : { automatable: 'no', mode: 'manual', ref: 'manual or context: cite as BIBLE:' + id, check: null } });
    }
  }
  write('gbp-bible-B1-B8.json', {
    pack: 'gbp-bible-B1-B8', title: 'GBP Bible digest (B1-B8)', version: today, source_skill: SRC(`${SK}/gbp-bible`),
    note: 'Precedence: this digest outranks the Paige module and every third-party tactic. Cite as BIBLE:<section>.', counts: { sections: sections.length, rules: rules.length }, total: rules.length, blocks: sections, rules,
  });
}

// ---------- 4. Search Essentials + spam policies ----------
{
  const spam = `${REF}/SPAM-EXPOSURE.md`; const doc = `${REF}/DOCTRINE-SEARCH-ESSENTIALS.md`;
  const rules = [];
  const push = (r) => rules.push({ pack: 'search-essentials', fix: null, points: null, ...r });
  // technical requirements
  const tech = [['Googlebot is not blocked', 'Page Indexing report + Crawl Stats report + URL Inspection', 'S-A2'], ['Page returns HTTP 200', 'URL Inspection tool', 'S-A3'], ['Page has indexable content (supported file type, no spam-policy violation)', 'Supported file type and no spam-policy violation', 'S-A5']];
  tech.forEach(([t, how], i) => push({ id: `SE-T${i + 1}`, block: 'SE-T', block_title: 'Technical requirements (the floor)', text: t, severity: 'blocker', source: `${SRC(doc)} § 1`, automatable: i === 1 ? { automatable: 'yes', mode: 'crawler', ref: 'crawl_issues: http_error, fetch_failed', check: { t: 'issues', rules: ['http_error', 'fetch_failed'] } } : i === 2 ? { automatable: 'yes', mode: 'crawler', ref: 'crawl_issues: noindex', check: { t: 'issues', rules: ['noindex'] } } : { automatable: 'no', mode: 'gsc', ref: how, check: null } }));
  // 16 spam policies
  const sl = fs.readFileSync(spam, 'utf8').split(/\r?\n/);
  let cur = null; const pol = [];
  for (const l of sl) {
    const m = /^### (\d+)\. (.*)$/.exec(l);
    if (m) { cur = { n: Number(m[1]), title: clean(m[2].replace(/\*portfolio-relevant\*/, '')), sev: /🔴/u.test(l) ? 'blocker' : /⚠/u.test(l) ? 'risk' : 'warning', body: [] }; pol.push(cur); continue; }
    if (/^## Plus four/.test(l) || /^# THE 14/.test(l)) { cur = null; }
    if (cur && l.trim()) cur.body.push(l);
  }
  const SPAM_AUTO = { 5: ['issues', ['img_alt_missing'], false], 12: null };
  for (const p of pol) push({ id: `SP-${String(p.n).padStart(2, '0')}`, block: 'SP', block_title: 'The 16 spam policies', text: `${p.title}: ${clean(p.body.join(' ')).slice(0, 320)}`, severity: p.sev, source: `${SRC(spam)} § ${p.n}`, automatable: { automatable: 'no', mode: 'manual', ref: 'manual review with the exact policy wording; Search Console Manual actions report', check: null } });
  // 4 demotion categories
  const dem = [['Legal removals', 'a significant volume of valid copyright complaints demotes other content from the whole site; same for defamation, counterfeit, court-ordered removals'], ['Personal information removals', 'exploitative removal practices, doxxing, non-consensual imagery'], ['Policy circumvention', 'using existing or new subdomains, subdirectories or sites with the intention of continuing to violate the policies escalates to broader action'], ['Scam and fraud', 'impersonating a business, false business information, fake contact details']];
  dem.forEach(([t, d], i) => push({ id: `SD-${i + 1}`, block: 'SD', block_title: 'Demotion categories', text: `${t}: ${d}`, severity: 'risk', source: `${SRC(spam)} § Plus four demotion categories`, automatable: { automatable: 'no', mode: 'manual', ref: 'manual review', check: null } }));
  // 14 manual actions (table rows)
  let inTable = false; let mi = 0;
  for (const l of sl) {
    if (/^# THE 14 MANUAL ACTIONS/.test(l)) { inTable = true; continue; }
    if (inTable && /^#/.test(l) && !/^# THE 14/.test(l)) inTable = false;
    const m = /^\| \*\*(.*?)\*\* \| (.*) \|\s*$/.exec(l);
    if (inTable && m) { mi++; push({ id: `MA-${String(mi).padStart(2, '0')}`, block: 'MA', block_title: 'Manual actions to stay clear of', text: `${clean(m[1])}: ${clean(m[2]).slice(0, 300)}`, severity: 'risk', source: `${SRC(spam)} § THE 14 MANUAL ACTIONS`, automatable: { automatable: 'no', mode: 'gsc', ref: 'Search Console > Security & Manual actions > Manual actions (needs the Google connector)', check: null } }); }
  }
  // pre-publish checklist (section 10)
  const dl = fs.readFileSync(doc, 'utf8').split(/\r?\n/);
  let on = false; let grp = null; let k = 0;
  for (const l of dl) {
    if (/^## 10\. WANDA'S PRE-PUBLISH CHECKLIST/.test(l)) { on = true; continue; }
    if (on && /^## 11\./.test(l)) break;
    if (!on) continue;
    const g = /^\*\*(.*?)\*\*\s*$/.exec(l); if (g) { grp = clean(g[1]); continue; }
    const m = /^- \[ \] (.*)$/.exec(l);
    if (m) { k++; push({ id: `PP-${String(k).padStart(2, '0')}`, block: 'PP', block_title: 'Pre-publish checklist (Search Essentials)', subsection: grp, text: clean(m[1]), severity: ['Purpose', 'Truth (YMYL bar — every site here is YMYL)', 'Attribution', 'Rails'].includes(grp) ? 'blocker' : 'warning', source: `${SRC(doc)} § 10 ${grp}`, automatable: { automatable: 'no', mode: 'manual', ref: 'editorial judgement before publishing', check: null } }); }
  }
  const cnt = {}; rules.forEach((r) => { cnt[r.block] = (cnt[r.block] || 0) + 1; });
  write('search-essentials.json', {
    pack: 'search-essentials', title: 'Google Search Essentials and spam policies', version: today, source_skill: SRC(`${SK}/seo-checklist-optimization`),
    note: 'Bible 1. Sources: DOCTRINE-SEARCH-ESSENTIALS.md and SPAM-EXPOSURE.md. Google\'s published guidance outranks operator advice.', counts: cnt, total: rules.length, rules,
  });
}

// ---------- 5. social posting laws ----------
{
  const memSrc = `${J}/memory/social-posting-laws.md`;
  const src = (x) => `${SRC(memSrc)}${x ? ' § ' + x : ''}`;
  const M = (id, block, text, sev, auto, srcx, extra = {}) => ({ id, pack: 'social-posting-laws', block, text, severity: sev, source: srcx || src(''), automatable: auto, fix: null, points: null, ...extra });
  const yes = (mode, ref, check) => ({ automatable: 'yes', mode, ref, check });
  const no = (ref) => ({ automatable: 'no', mode: 'manual', ref, check: null });
  const rules = [
    M('SPL-C1', 'Cadence', 'Pinterest: 3-5 pins/day in weeks 1-4, then 10-15 (cap 25)', 'warning', yes('db', 'social_posts count per day per channel', 'cadence.pinterest'), src('Safe cadence'), { cap: { channel: 'pinterest', perDay: 5 } }),
    M('SPL-C2', 'Cadence', 'Instagram: 3-4 feed posts/week plus 1-2 Stories/day, then 1 feed/day plus Reels; API limit 100 posts/24h', 'warning', yes('db', 'social_posts count per day per channel', 'cadence.instagram'), src('Safe cadence'), { cap: { channel: 'instagram', perDay: 1 } }),
    M('SPL-C3', 'Cadence', 'Facebook Page: 1 post/day, then 1-2 (organic reach is near zero)', 'warning', yes('db', 'social_posts count per day per channel', 'cadence.facebook'), src('Safe cadence'), { cap: { channel: 'facebook', perDay: 2 } }),
    M('SPL-C4', 'Cadence', 'TikTok: 1-2 manual posts/day, then 2-4', 'warning', yes('db', 'social_posts count per day per channel', 'cadence.tiktok'), src('Safe cadence'), { cap: { channel: 'tiktok', perDay: 4 } }),
    M('SPL-C5', 'Cadence', 'YouTube: 1 Short/day plus 1 long video/week', 'warning', no('cadence by hand: no YouTube lane in RankHub'), src('Safe cadence')),
    M('SPL-C6', 'Cadence', 'Reddit: comments only for weeks 1-3, then 2-3 posts/week; 90/10 rule; about 100 comment karma and 30 days before business subreddits', 'warning', no('manual: account age and karma'), src('Safe cadence and Reddit')),
    M('SPL-C7', 'Cadence', 'Bluesky/Tumblr 1-3/day auto-syndicated; Etsy 1-3 NEW listings/day drip', 'info', no('manual'), src('Safe cadence')),
    M('SPL-T1', 'API traps', 'TikTok Content Posting API: unaudited clients are forced to PRIVATE viewing (max 5 users/24h) while the API still accepts PUBLIC_TO_EVERYONE; passing the audit does not retro-publish', 'blocker', yes('qa', 'prePublishQA warns on tiktok API publish until the audit is recorded', 'trap.tiktok'), src('THE API TRAPS')),
    M('SPL-T2', 'API traps', 'YouTube videos.insert from unverified API projects is private-until-audit; Studio scheduling has no restriction, use it until the audit passes', 'blocker', no('manual'), src('THE API TRAPS')),
    M('SPL-T3', 'API traps', 'LinkedIn company-page API needs Marketing API Program acceptance; file the free audits and the Pinterest API Trial early', 'warning', no('manual'), src('THE API TRAPS')),
    M('SPL-S1', 'Platform SEO', 'Etsy: recency boost goes to NEW listings (biggest) and renewals (smaller); editing gives none, so renew only proven listings', 'info', no('manual'), src('Platform SEO laws')),
    M('SPL-S2', 'Platform SEO', 'Pinterest: keywords in the first 40 title characters; duplicate-image spam is the #1 suspension trigger (never the same pin to a second board within ~2 days)', 'warning', yes('qa', 'prePublishQA: pinterest title first 40 chars; identical media within 2 days', 'pin.title40'), src('Platform SEO laws')),
    M('SPL-S3', 'Platform SEO', 'Instagram: captions are Google-indexed by default (public professional accounts), so captions are search real estate; hashtags 3-5, categorization only', 'info', yes('qa', 'prePublishQA warns on more than 5 hashtags', 'ig.hashtags5'), src('Platform SEO laws')),
    M('SPL-S4', 'Platform SEO', 'YouTube: title, description and spoken transcript rank, tags do not; Spanish = audio tracks on ONE channel, never a second channel', 'info', no('manual'), src('Platform SEO laws')),
    M('SPL-S5', 'Platform SEO', 'Reddit under-indexes Hispanic audiences (Pew): skip Reddit for Spanish content', 'info', no('manual'), src('Platform SEO laws')),
    M('SPL-F1', 'Facebook', 'Every Facebook group post carries a photo, or is a repost/share of a post that already has an image; never text-only', 'blocker', yes('qa', 'prePublishQA: channel fb_group requires a media URL or a share link', 'qa.fb_group_image'), `${SRC(J + '/memory/fb-group-posts-need-image.md')}; ${SRC(J + '/memory/fb-group-shares-always-image.md')}`),
    M('SPL-F2', 'Facebook', 'Facebook permissions are per app+user: check /me/permissions before any consent; add scopes, never replace', 'warning', no('manual'), SRC(J + '/memory/fb-consent-clobbers-agent-scopes.md')),
    M('SPL-F3', 'Facebook', 'The Affordable Property Repairs page is fenced: never post to it', 'blocker', yes('qa', 'prePublishQA: profile id/name on the fence list', 'qa.fenced_profile'), `${SRC(J + '/docs')} KNOWLEDGE-INVENTORY §5`),
    M('SPL-V1', 'Video', 'Every video (TikTok, Instagram reel, Facebook reel, YouTube Short) carries a trending sound from the platform Commercial Sounds library; a muted or original-audio-only reel is a QA failure', 'blocker', yes('qa', 'prePublishQA: channel video requires the audio track field', 'qa.video_audio'), SRC(J + '/memory/video-trending-audio-clean.md')),
    M('SPL-V2', 'Video', 'The sound must be clean: no vulgar lyrics, no religious tone or worship music, no political content; never pick by title alone', 'blocker', yes('qa', 'prePublishQA: audio field checked against the content lists', 'qa.video_audio_clean'), SRC(J + '/memory/video-trending-audio-clean.md')),
    M('SPL-B1', 'Brand content', 'No profanity: none, not mild, not implied, not censored', 'blocker', yes('qa', 'prePublishQA word list: profanity', 'qa.profanity'), SRC(J + '/OUTPUT.md') + ' § Content rules'),
    M('SPL-B2', 'Brand content', 'No religion: no reference to faith, scripture or church in brand content', 'blocker', yes('qa', 'prePublishQA word list: religion', 'qa.religion'), SRC(J + '/OUTPUT.md') + ' § Content rules'),
    M('SPL-B3', 'Brand content', 'No politics: no candidates, parties, elections or hot-button issues', 'blocker', yes('qa', 'prePublishQA word list: politics', 'qa.politics'), SRC(J + '/OUTPUT.md') + ' § Content rules'),
    M('SPL-B4', 'Brand content', 'No obscenity, innuendo or crude humor; neutral, professional, welcoming to everyone', 'blocker', yes('qa', 'prePublishQA word list: profanity/obscenity', 'qa.profanity'), SRC(J + '/OUTPUT.md') + ' § Content rules'),
    M('SPL-G1', 'GBP posts', 'Never a phone number in Google Business Profile post text; the Call button carries the number', 'blocker', yes('qa', 'prePublishQA: channel gbp, phone pattern in text', 'qa.gbp_no_phone'), `${SRC(J + '/.claude/skills/gbp-bible/references/WANDA-DIGEST.md')} § B1`),
    M('SPL-G2', 'GBP posts', 'One profile, one voice: never blast identical posts across profiles', 'blocker', yes('qa', 'prePublishQA: identical normalized text queued on another profile', 'qa.identical_text'), `${SRC(J + '/.claude/skills/gbp-bible/references/WANDA-DIGEST.md')} § B1`),
    M('SPL-O1', 'One sequence', 'One sequence per contact across all brands; cross-sell by link, never a second sender', 'warning', no('manual: GHL side'), SRC(J + '/memory/one-sequence-per-contact.md')),
  ];
  const cnt = {}; rules.forEach((r) => { cnt[r.block] = (cnt[r.block] || 0) + 1; });
  write('social-posting-laws.json', {
    pack: 'social-posting-laws', title: 'Social posting laws', version: today, source_skill: SRC(memSrc),
    note: 'Measured 2026-08-29 against each platform\'s own docs. Hard limits, not suggestions. The word lists below drive the brand-content gate (prePublishQA); they are deliberately broad and err toward blocking.',
    counts: cnt, total: rules.length, rules,
    lists: {
      fencedProfiles: ['affordable property repairs'],
      profanity: ['damn', 'dammit', 'hell', 'crap', 'shit', 'bullshit', 'fuck', 'fucking', 'bitch', 'bastard', 'asshole', 'ass', 'dick', 'piss', 'pissed', 'slut', 'whore', 'bloody', 'wtf', 'omfg', 'stfu', 'sob', 'douche', 'jackass', 'goddamn'],
      religion: ['god', 'jesus', 'christ', 'christian', 'church', 'bible', 'scripture', 'gospel', 'pray', 'prayer', 'prayers', 'praying', 'blessed', 'blessing', 'amen', 'faith', 'worship', 'lord', 'heaven', 'holy', 'sermon', 'pastor', 'allah', 'muslim', 'jewish', 'mosque', 'synagogue', 'temple', 'jehovah', 'hallelujah'],
      politics: ['election', 'vote', 'voting', 'ballot', 'democrat', 'democrats', 'republican', 'republicans', 'gop', 'trump', 'biden', 'harris', 'obama', 'maga', 'liberal', 'liberals', 'conservative', 'conservatives', 'congress', 'senator', 'governor', 'president', 'abortion', 'gun control', 'second amendment', 'immigration', 'illegal aliens', 'left-wing', 'right-wing', 'woke', 'socialist', 'communist'],
    },
  });
}

// ---------- 6. pre-publish-qa ----------
{
  const skill = `${SK}/pre-publish-qa/SKILL.md`; const facts = `${SK}/pre-publish-qa/facts.example.json`;
  const F = JSON.parse(fs.readFileSync(facts, 'utf8'));
  const S = (x) => `${SRC(skill)} § ${x}`;
  const Q = (id, block, text, sev, auto, srcx, extra = {}) => ({ id, pack: 'pre-publish-qa', block, text, severity: sev, source: srcx, automatable: auto, fix: null, points: null, ...extra });
  const yes = (ref, check) => ({ automatable: 'yes', mode: 'qa', ref, check });
  const rules = [
    Q('PQ-01', 'Facts', 'Phones are compared on digits only, so (859) 555-0142, 859.555.0142 and 8595550142 are one number; a phone not in the facts file blocks', 'blocker', yes('prePublishQA: digits-only compare against data/facts.json', 'qa.phones'), S('What it checks')),
    Q('PQ-02', 'Facts', 'Any URL on screen or in the text whose domain is not ours is a BLOCK', 'blocker', yes('prePublishQA: domains vs data/facts.json + Assets', 'qa.domains'), S('What it checks')),
    Q('PQ-03', 'Facts', 'If the asset shows a licence number at all and it is not ours, block', 'blocker', yes('prePublishQA: licence patterns vs facts.licences', 'qa.licences'), S('What it checks')),
    Q('PQ-04', 'Facts', 'Regulated phrases block (deductible absorption, free roof, guaranteed approval); the shipped list is a starting point for Marcos and counsel, not legal advice', 'blocker', yes('prePublishQA: bannedPhrases from facts', 'qa.banned'), S('What it checks'), { patterns: F.bannedPhrases }),
    Q('PQ-05', 'Facts', 'Required elements a brand must always show (mustAppear) are present', 'warning', yes('prePublishQA: brand mustAppear', 'qa.must_appear'), S('What it checks')),
    Q('PQ-06', 'Facts', 'Every $ figure is surfaced for confirmation and never approved automatically; unverified prices block until the owner ticks the verification box', 'blocker', yes('prePublishQA: price regex', 'qa.prices'), S('What it checks')),
    Q('PQ-07', 'Web page', 'tel-mismatch: the page shows one number and dials another (visible text vs tel: href). BLOCK; does not depend on the facts file', 'blocker', yes('prePublishQA: tel: href digits vs visible phone digits (HTML drafts)', 'qa.tel_mismatch'), S('Two findings only this path can produce')),
    Q('PQ-08', 'Web page', 'unreplaced-token: [[TOKEN]], {{phone}}, %%TOKEN%% or ${var} still in the served bytes. BLOCK', 'blocker', yes('prePublishQA: token regexes', 'qa.unreplaced_token'), S('Two findings only this path can produce')),
    Q('PQ-09', 'Web page', 'Read four layers, all can block: visible text, functional (tel:/mailto:/sms: hrefs and outbound links), alt/aria-label/title, and meta (title, description, og:*)', 'blocker', yes('prePublishQA: layers covered for text and HTML drafts', 'qa.layers'), S('The web page path')),
    Q('PQ-10', 'Web page', 'Do NOT read script, style, noscript, template, comments or hidden elements: a number in a commented block is published to nobody', 'info', yes('prePublishQA strips those before reading', 'qa.strip_hidden'), S('The web page path')),
    Q('PQ-11', 'Web page', 'A non-2xx response is not read as content: passing QA on an error page is a false green', 'blocker', yes('portfolio fetcher never scores non-2xx bodies', 'qa.non2xx'), S('--as googlebot')),
    Q('PQ-12', 'Exit codes', 'Exit 3: nothing readable came out of the asset, so the check did not happen. Never treated as a pass (empty text with no media is blocked)', 'blocker', yes('prePublishQA: empty draft is a block, not a pass', 'qa.unreadable'), S('Three design decisions')),
    Q('PQ-13', 'Facts', 'Empty facts warn instead of blocking (a wrong "known truth" teaches everyone to ignore the gate). In RankHub the owner can tick "I verified these numbers" to release a claim; that is recorded on the post', 'info', yes('prePublishQA: verifiedClaims flag', 'qa.ack'), S('Three design decisions')),
    Q('PQ-14', 'Rails', 'A clean result checks facts, never taste: the clarity gate and ANTI-SLOP-GATE are separate and still apply', 'info', { automatable: 'no', mode: 'manual', ref: 'manual', check: null }, S('Rails')),
    Q('PQ-15', 'Rails', 'Never fill the facts file with a guessed number: blank is honest, wrong is corrosive', 'info', { automatable: 'no', mode: 'manual', ref: 'manual', check: null }, S('Rails')),
    Q('PQ-16', 'Rails', 'Never run warn-only in an automated lane', 'info', yes('prePublishQA has no warn-only switch', 'qa.no_warn_only'), S('Rails')),
  ];
  const cnt = {}; rules.forEach((r) => { cnt[r.block] = (cnt[r.block] || 0) + 1; });
  write('pre-publish-qa.json', {
    pack: 'pre-publish-qa', title: 'Pre-publish QA', version: today, source_skill: SRC(`${SK}/pre-publish-qa`),
    note: 'Blocks on a wrong digit, a foreign domain, a mismatched licence or an illegal claim. Facts live in data/facts.json (public marketing values only).',
    counts: cnt, total: rules.length, rules, bannedPhrases: F.bannedPhrases,
  });
}
