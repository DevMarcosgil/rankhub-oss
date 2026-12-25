// GBP audit: Paige-style score /100 (9 blocks, points from data/rules/paige-gbp-60.json) plus the
// gbp-bible B1-B8 rules, from DataForSEO Business Data (my_business_info + my_business_updates +
// reviews) and our own fetch of the profile's website. Ported from the logic of
// projects/steaksummit/gbp-audit.js (which only fetched and printed) with the scoring from
// paige/references/PAIGE-AUDIT.md. A check that cannot be measured is 'unknown' and earns 0 points but
// is excluded from the "measured" percentage, so a missing feed never reads as a failure of the profile.
import { loadPack } from './rules.js';
import { readPage } from './portfolio.js';

export const COST_ESTIMATE = { my_business_info: 0.0054, reviews: 0.0015, my_business_updates: 0.00225 };
export const ESTIMATED_TOTAL = Math.round(Object.values(COST_ESTIMATE).reduce((a, b) => a + b, 0) * 1000) / 1000;

const DAY = 86400000;
const ts = (v) => { if (!v) return null; const d = new Date(String(v).replace(' ', 'T').replace(/ ?\+00:00$/, 'Z')); return Number.isNaN(d.getTime()) ? null : d.getTime(); };
const digits = (s) => String(s || '').replace(/\D/g, '').slice(-10);
const words = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length > 3);

function hoursInfo(info) {
  const t = info?.work_time?.work_hours?.timetable;
  if (!t || typeof t !== 'object') return { days: 0, keys: 0 };
  return { days: Object.values(t).filter((d) => Array.isArray(d) && d.length).length, keys: Object.keys(t).length };
}
function attrCount(info) {
  const av = info?.attributes?.available_attributes;
  return av && typeof av === 'object' ? Object.values(av).reduce((n, v) => n + (Array.isArray(v) ? v.length : 1), 0) : 0;
}

// Each check: (ctx) -> { status: pass|partial|fail|unknown, frac?, detail }. frac = share of the points earned.
export const CHECKS = {
  'gbp.claimed': ({ info }) => info.is_claimed === true ? { status: 'pass', detail: 'claimed' } : info.is_claimed === false ? { status: 'fail', detail: 'not claimed' } : { status: 'unknown', detail: 'no data' },
  'gbp.category': ({ info }) => info.category ? { status: 'pass', detail: `${info.category} (whether it is the most specific is a manual call)` } : { status: 'fail', detail: 'no primary category' },
  'gbp.additional_categories': ({ info }) => { const n = (info.additional_categories || []).length; return n >= 1 ? { status: 'pass', detail: `${n} additional` } : { status: 'fail', detail: 'none set' }; },
  'gbp.contact_hours': ({ info }) => {
    const h = hoursInfo(info); const have = [!!info.phone, !!(info.url || info.domain), h.days >= 5 && h.keys >= 7];
    const n = have.filter(Boolean).length;
    return { status: n === 3 ? 'pass' : n ? 'partial' : 'fail', frac: n / 3, detail: `phone ${have[0] ? 'yes' : 'NO'}, website ${have[1] ? 'yes' : 'NO'}, hours ${h.days} of 7 days${have[2] ? '' : ' (incomplete)'}` };
  },
  'gbp.description': ({ info }) => {
    const d = String(info.description || ''); const len = d.length; const url = /https?:\/\/|www\./i.test(d);
    const city = info.address_info?.city || ''; const town = city && d.toLowerCase().includes(city.toLowerCase()); const county = /count(?:y|ies)/i.test(d);
    const lenOk = len >= 400 && len <= 750 && !url;
    const frac = (lenOk ? 0.5 : len >= 250 && len <= 750 && !url ? 0.25 : 0) + (town ? 0.25 : 0) + (county ? 0.25 : 0);
    return { status: frac >= 1 ? 'pass' : frac > 0 ? 'partial' : 'fail', frac, detail: `${len} chars (want 400-750)${url ? ', contains a URL' : ''}; town ${town ? 'named' : 'NOT named'}; county words ${county ? 'present' : 'absent'}. Brokerage and phone are read by eye.` };
  },
  'gbp.services_count': ({ info }) => { const n = (info.services || []).length; return { status: n >= 12 ? 'pass' : n >= 6 ? 'partial' : 'fail', frac: Math.min(1, n / 12), detail: `${n} services (want 12+)` }; },
  'gbp.services_described': ({ info }) => { const s = info.services || []; if (!s.length) return { status: 'fail', frac: 0, detail: 'no services' }; const n = s.filter((x) => x.snippet).length; const f = n / s.length; return { status: f >= 1 ? 'pass' : f > 0 ? 'partial' : 'fail', frac: f, detail: `${n} of ${s.length} services have a description` }; },
  'gbp.attributes': ({ info }) => { const n = attrCount(info); return { status: n >= 3 ? 'pass' : n ? 'partial' : 'fail', frac: Math.min(1, n / 3), detail: `${n} attribute(s)` }; },
  'gbp.posts_30d': ({ updates, now }) => {
    if (!Array.isArray(updates)) return { status: 'unknown', detail: 'posts not fetched' };
    const n = updates.map((u) => ts(u.timestamp)).filter((t) => t && now - t <= 30 * DAY).length;
    return { status: n >= 6 ? 'pass' : n ? 'partial' : 'fail', frac: Math.min(1, n / 6), detail: `${n} post(s) in the last 30 days (want 6)` };
  },
  'gbp.photos': ({ info }) => { const n = Number(info.total_photos || 0); return { status: n >= 20 ? 'pass' : n ? 'partial' : 'fail', frac: Math.min(1, n / 20), detail: `${n} photo(s) (want 20)` }; },
  'gbp.review_velocity': ({ reviews, now }) => {
    if (!reviews) return { status: 'unknown', detail: 'reviews not fetched' };
    const n = reviews.items.map((r) => ts(r.timestamp)).filter((t) => t && now - t <= 56 * DAY).length;
    return { status: n >= 8 ? 'pass' : n ? 'partial' : 'fail', frac: Math.min(1, n / 8), detail: `${n} review(s) in the last 8 weeks (want 8)` };
  },
  'gbp.rating': ({ info }) => { const v = Number(info.rating?.value || 0); return v ? (v >= 4.6 ? { status: 'pass', detail: `${v} from ${info.rating?.votes_count ?? '?'} review(s)` } : v >= 4 ? { status: 'partial', frac: 0.5, detail: `${v} (want 4.6+)` } : { status: 'fail', detail: `${v}` }) : { status: 'unknown', detail: 'no rating' }; },
  'gbp.owner_replies': ({ reviews }) => {
    if (!reviews || !reviews.items.length) return { status: reviews ? 'unknown' : 'unknown', detail: reviews ? 'no reviews fetched' : 'reviews not fetched' };
    const n = reviews.items.filter((r) => r.owner_answer).length; const f = n / reviews.items.length;
    return { status: f >= 1 ? 'pass' : f > 0 ? 'partial' : 'fail', frac: f, detail: `${n} of ${reviews.items.length} fetched review(s) have an owner reply (48-hour timing is read by eye)` };
  },
  'gbp.review_language': ({ info, reviews }) => {
    if (!reviews || !reviews.items.length) return { status: 'unknown', detail: 'no reviews fetched' };
    const vocab = new Set([...words(info.address_info?.city), ...words(info.category), ...(info.services || []).flatMap((s) => words(s.title))]);
    const texts = reviews.items.filter((r) => r.review_text);
    if (!texts.length) return { status: 'unknown', detail: 'no review text' };
    const hit = texts.filter((r) => words(r.review_text).some((w) => vocab.has(w))).length; const f = hit / texts.length;
    return { status: f >= 0.5 ? 'pass' : hit ? 'partial' : 'fail', frac: Math.min(1, f / 0.5), detail: `${hit} of ${texts.length} reviews name a service or the town (want 50%; keyword scan, so it is a floor)` };
  },
  'gbp.review_burst': ({ reviews }) => {
    if (!reviews || !reviews.items.length) return { status: 'unknown', detail: 'no reviews fetched' };
    const days = {}; for (const r of reviews.items) { const t = ts(r.timestamp); if (t) { const k = new Date(t).toISOString().slice(0, 10); days[k] = (days[k] || 0) + 1; } }
    const worst = Object.entries(days).sort((a, b) => b[1] - a[1])[0];
    return worst && worst[1] >= 5 ? { status: 'fail', detail: `${worst[1]} reviews on ${worst[0]}` } : { status: 'pass', detail: worst ? `busiest day ${worst[0]} had ${worst[1]}` : 'none dated' };
  },
  // Extras (P-F / P-G / P-H1): measured by gbp-extras.js from public data in the same audit run.
  'gbp.citations_consistent': ({ extras }) => {
    const c = extras?.citations; if (!c) return { status: 'unknown', detail: 'citation listings not fetched' };
    if (!c.found) return { status: 'fail', frac: 0, detail: 'no listings for this business name in the DataForSEO Business Listings database' };
    const f = c.consistent / c.found;
    return { status: f >= 0.8 ? 'pass' : f > 0 ? 'partial' : 'fail', frac: f, detail: `${c.consistent} of ${c.found} same-name listing(s) carry the profile phone and website (Business Listings database proxy for tier-1 citation consistency)` };
  },
  'gbp.no_duplicates': ({ extras }) => {
    const c = extras?.citations; if (!c) return { status: 'unknown', detail: 'citation listings not fetched' };
    return c.duplicates.length ? { status: 'fail', frac: 0, detail: `${c.duplicates.length} same-name listing(s) with a different phone or website: ${c.duplicates.slice(0, 3).map((d) => `${d.phone || '?'} / ${d.url || '?'}`).join('; ')}` } : { status: 'pass', detail: 'no same-name listing with mismatched phone or website' };
  },
  'gbp.local_pack': ({ extras }) => {
    const g = extras?.localPack; if (!g) return { status: 'unknown', detail: 'local pack snapshot not fetched' };
    return { status: 'partial', frac: 0.5, detail: `single-point local-pack snapshot for "${g.keyword}" (${g.depth} results): we rank ${g.ourRank ?? 'outside the top 20'}. A snapshot is half credit — the full 5x5 geo-grid baseline lives in Map Rank and is the other half.` };
  },
  'gbp.solv_trend': ({ extras }) => {
    const g = extras?.localPack; const prev = extras?.prevGrid;
    if (!g || !prev) return { status: 'unknown', detail: prev ? 'local pack snapshot not fetched' : 'no previous audit snapshot to trend against (first run)' };
    const was = prev.inTop3 ? 1 : 0; const is = g.inTop3 ? 1 : 0;
    if (is > was) return { status: 'pass', detail: `moved into the local top 3 for "${g.keyword}" (was rank ${prev.ourRank ?? 'outside top 20'}, now ${g.ourRank})` };
    if (is === was && is === 1) return { status: 'pass', detail: `still in the local top 3 for "${g.keyword}" (rank ${g.ourRank})` };
    if (is < was) return { status: 'fail', frac: 0, detail: `dropped out of the local top 3 for "${g.keyword}" (was ${prev.ourRank}, now ${g.ourRank ?? 'outside top 20'})` };
    return { status: 'partial', frac: 0.5, detail: `still outside the local top 3 for "${g.keyword}" (rank ${g.ourRank ?? 'outside top 20'}, was ${prev.ourRank ?? 'outside top 20'})` };
  },
  'gbp.competitor_board': ({ extras }) => {
    const g = extras?.localPack; if (!g) return { status: 'unknown', detail: 'local pack snapshot not fetched' };
    if (!g.competitors.length) return { status: 'fail', frac: 0, detail: 'no competitors in the local pack snapshot' };
    const top = g.competitors[0];
    return { status: 'pass', detail: `top 3 captured: ${g.competitors.map((c) => `${c.title} (${c.rating ?? '?'} stars, ${c.votes ?? '?'} reviews)`).join('; ')}. Biggest gap: ${top.title} leads by ${top.votesGap != null ? `${top.votesGap} reviews` : 'an unmeasured margin'}.` };
  },
  'gbp.llm_visibility': ({ extras }) => {
    const l = extras?.llm; if (!l || !l.checked) return { status: 'unknown', detail: 'LLM mentions not run for this audit (needs the profile website domain; run via the GBP Optimizer)' };
    return l.found ? { status: 'pass', detail: `cited or named in LLM answers (${l.citedIn} citation(s) across ${l.mentions} mention(s), platforms: ${l.platforms.join(', ') || 'n/a'})` } : { status: 'fail', frac: 0, detail: `checked ${l.mentions} LLM mention(s) of the category space; this business is not cited or named in any of them` };
  },
  'gbp.qa_count': ({ info }) => { const n = Number(info.questions_and_answers_count || 0); return { status: n >= 4 ? 'pass' : n ? 'partial' : 'fail', frac: Math.min(1, n / 4), detail: `${n} Q&A (want 4+)` }; },
  'gbp.booking_link': ({ info }) => info.book_online_url ? { status: 'pass', detail: info.book_online_url } : { status: 'fail', detail: 'no booking link' },
  'site.nap': ({ info, site }) => {
    if (!site) return { status: 'unknown', detail: 'website not fetched' };
    if (!site.ok) return { status: 'fail', frac: 0, detail: `website did not return 200 (${site.status ?? site.error})` };
    const city = info.address_info?.city || '';
    const have = [site.phones.includes(digits(info.phone)), !!info.title && site.text.includes(String(info.title).toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim().split(' ').slice(0, 2).join(' ')), !!city && site.text.includes(city.toLowerCase())];
    const n = have.filter(Boolean).length;
    return { status: n === 3 ? 'pass' : n ? 'partial' : 'fail', frac: n / 3, detail: `site shows phone ${have[0] ? 'yes' : 'NO'}, name ${have[1] ? 'yes' : 'NO'}, town ${have[2] ? 'yes' : 'NO'} (compared to the GBP)` };
  },
  'site.schema': ({ site }) => {
    if (!site) return { status: 'unknown', detail: 'website not fetched' };
    if (!site.ok) return { status: 'fail', frac: 0, detail: 'website did not return 200' };
    const t = site.jsonLd.join(' '); const local = /LocalBusiness|RealEstateAgent|RoofingContractor|GeneralContractor|HomeAndConstructionBusiness|ProfessionalService/i.test(t);
    const org = /Organization/i.test(t) || site.sameAs; const f = (local ? 0.5 : 0) + (org ? 0.5 : 0);
    return { status: f >= 1 ? 'pass' : f ? 'partial' : 'fail', frac: f, detail: `JSON-LD types: ${site.jsonLd.join(', ') || 'none'}; sameAs ${site.sameAs ? 'yes' : 'no'}` };
  },
  // Bible
  'gbp.description_limit': ({ info }) => { const d = String(info.description || ''); if (!d) return { status: 'fail', detail: 'no description' }; const bad = d.length > 750 || /https?:\/\/|www\.|<[a-z][^>]*>/i.test(d); return { status: bad ? 'fail' : 'pass', detail: `${d.length} chars (max 750)${bad ? ', over the limit or carries a URL/HTML' : ''}` }; },
  'gbp.categories_few': ({ info }) => { const n = (info.additional_categories || []).length; return n > 4 ? { status: 'fail', detail: `${n} additional categories: Google says use as few as possible` } : { status: 'pass', detail: `${n} additional` }; },
  'gbp.name_clean': ({ info }) => {
    const t = String(info.title || ''); const issues = [];
    if (/\d{3}[\s.-]?\d{3}[\s.-]?\d{4}/.test(t)) issues.push('phone in name'); if (/https?:|www\.|\.com/i.test(t)) issues.push('URL in name');
    if (t.length > 6 && t === t.toUpperCase()) issues.push('ALL-CAPS'); if (/[|:]|\s[-–—]\s|[a-z]-\s[A-Z]/.test(t)) issues.push('tagline or dash-suffix');
    return issues.length ? { status: 'fail', detail: `"${t}": ${issues.join(', ')}. Name = real-world signage name only; a name change can trigger re-verification, so it is Marcos's call.` } : { status: 'pass', detail: `"${t}"` };
  },
  'gbp.services_clean': ({ info }) => { const bad = (info.services || []).filter((s) => /\$\s?\d|\d{3}[\s.-]\d{3}[\s.-]\d{4}/.test(`${s.title} ${s.snippet || ''}`)); return bad.length ? { status: 'fail', detail: `${bad.length} service(s) carry a price or phone: ${bad.slice(0, 3).map((s) => s.title).join('; ')}` } : { status: 'pass', detail: 'no prices or phones in service names' }; },
  'site.link_ok': ({ site }) => !site ? { status: 'unknown', detail: 'website not fetched' } : site.ok ? { status: 'pass', detail: `website returns ${site.status}` } : { status: 'fail', detail: `website returned ${site.status ?? site.error}` },
};

export const FIXES = {
  'gbp.claimed': 'Claim and verify the profile in Google Business Profile Manager.',
  'gbp.category': 'Set the single most specific primary category (for example Real estate agent).',
  'gbp.additional_categories': 'Add only additional categories the business truly is. Google says use as few as possible; one or two accurate ones is enough.',
  'gbp.contact_hours': 'Fill phone, website and hours for all 7 days (mark closed days as closed).',
  'gbp.description': 'Rewrite the description to 400-750 characters: brokerage (KREC advertising rule), base town, service counties, core services, phone. No URLs, no promos, no keyword stuffing.',
  'gbp.services_count': 'List every real service (target 12 or more), each as its own entry.',
  'gbp.services_described': 'Add a description to every service; no prices or phone numbers in service names.',
  'gbp.attributes': 'Turn on every attribute that is true (identity, accessibility, online appointments).',
  'gbp.posts_30d': 'Publish at least 6 posts a month (about one per 5 days). Drafts only: no phone number in post text, real photo, service plus place named.',
  'gbp.photos': 'Upload real photos to reach 20 or more: logo, cover, owner, team or office, place, work. No stock, no text-heavy graphics; add one new photo a month.',
  'gbp.review_velocity': 'Ask every customer for a review (QR plus text or email from GHL). No gating, no incentives, no pre-written text; steady beats bursts.',
  'gbp.rating': 'Reply to and resolve low reviews; ask happy customers to review. Never gate or incentivize.',
  'gbp.owner_replies': 'Reply to every review, new ones within 48 hours. Drafts below are for you to paste; never share customer personal info.',
  'gbp.review_language': 'When asking for reviews, invite customers to describe the service and the neighborhood in their own words (never prescribe wording).',
  'gbp.review_burst': 'Spread review requests over time; five or more in one day is a documented risk signal.',
  'gbp.citations_consistent': 'Fix the phone and website on every listing that disagrees with the profile (Bing Places and Apple Business Connect first — they feed the AI answers), then re-check here.',
  'gbp.no_duplicates': 'Claim and correct or remove the duplicate/legacy listings with the old phone or website. Removal is the owner acting in each directory; RankHub never edits listings.',
  'gbp.local_pack': 'Run the full 5x5 geo-grid in Map Rank for the money keyword and keep the before/after scans; re-run every 30 days.',
  'gbp.solv_trend': 'Work the point gaps above (reviews, photos, posts cadence) and re-scan in 30 days; proximity dominates the pack, so trend is measured, never promised.',
  'gbp.competitor_board': 'Close the named gap against the top competitor: match their review count pace and check their categories are ones you can truly deliver.',
  'gbp.llm_visibility': 'Get cited where LLMs look: complete GBP, Bing Places, consistent citations, and site FAQs that answer "best [category] in [city]" questions with real facts.',
  'gbp.qa_count': 'Seed and answer at least 4 real questions in the profile Q&A.',
  'gbp.booking_link': 'Add a booking or appointment link that returns 200.',
  'site.nap': 'Make the website show the same name, phone and town as the profile, on the homepage and the contact page.',
  'site.schema': 'Add LocalBusiness (or the specific subtype) plus Organization JSON-LD with sameAs to the profile, matching visible content only.',
  'gbp.description_limit': 'Keep the description at 750 characters or fewer with no URLs or HTML.',
  'gbp.categories_few': 'Remove additional categories that do not state what the business IS.',
  'gbp.name_clean': 'Use the real-world signage name only (no tagline, keywords, phone or URL). Name changes can force re-verification: Marcos decides.',
  'gbp.services_clean': 'Remove prices and phone numbers from custom service names; Google auto-rejects them.',
  'site.link_ok': 'Fix the website URL on the profile so it returns 200 and fully loads (Google-BusinessLinkVerification ignores robots.txt but fails on CAPTCHAs and redirect errors).',
};

// BUG-035: Paige's rulebook was written for the realty profile. The brokerage/KREC element, the "Real estate agent"
// category example and the RealEstateAgent schema type only apply to a real estate profile; every other vertical
// gets the same check worded for its trade. The scoring itself is unchanged (brokerage is read by eye, never scored).
export function auditVertical(info = {}, opts = {}) {
  if (opts.vertical) return String(opts.vertical);
  const cats = [info?.category, ...(info?.additional_categories || [])].filter(Boolean).join(' ').toLowerCase();
  if (/real estate|realtor|broker|property management/.test(cats)) return 'real_estate';
  if (/roof/.test(cats)) return 'roofing';
  return cats ? 'other' : 'unknown';
}
const CATEGORY_EXAMPLE = { roofing: 'Roofing contractor', real_estate: 'Real estate agent' };
export function adaptRuleText(id, text, vertical) {
  const t = String(text || '');
  if (vertical === 'real_estate' || vertical === 'unknown') return t;
  const ex = CATEGORY_EXAMPLE[vertical];
  if (id === 'P-B1') return t.replace(/names the brokerage \(KREC\), /i, 'names the business, ');
  if (id === 'P-A3') return ex ? t.replace(/e\.g\. Real estate agent/i, `e.g. ${ex}`) : t.replace(/\s*e\.g\. Real estate agent/i, '');
  if (id === 'P-H2') return t.replace(/RealEstateAgent\/LocalBusiness/, vertical === 'roofing' ? 'LocalBusiness (RoofingContractor)' : 'LocalBusiness');
  return t;
}
export function fixFor(checkKey, vertical) {
  if (vertical !== 'real_estate' && vertical !== 'unknown') {
    if (checkKey === 'gbp.description') return 'Rewrite the description to 400-750 characters: business name, base town, service counties, core services, phone. No URLs, no promos, no keyword stuffing.';
    if (checkKey === 'gbp.category') return `Set the single most specific primary category${CATEGORY_EXAMPLE[vertical] ? ` (for example ${CATEGORY_EXAMPLE[vertical]})` : ''}.`;
  }
  return FIXES[checkKey] || null;
}
// Re-words a stored audit result for its vertical (results saved before BUG-035 carry the realty wording).
export function adaptResult(res) {
  if (!res) return res;
  const vertical = res.vertical || auditVertical({ category: res.profile?.category });
  const fixC = (c) => ({ ...c, text: adaptRuleText(c.id, c.text, vertical), pass: c.pass == null ? c.pass : adaptRuleText(c.id, c.pass, vertical) || 'set', fix: c.fix ? fixFor(c.checkKey, vertical) || c.fix : c.fix });
  return { ...res, vertical, checks: (res.checks || []).map(fixC), failing: (res.failing || []).map(fixC), unmeasured: (res.unmeasured || []).map(fixC) };
}

/** Reads the profile's website into the compact shape the site.* checks use. Pure. */
export function siteFacts(page, info) {
  if (!page) return null;
  const ok = page.status >= 200 && page.status < 300 && !page.error;
  if (!ok) return { ok: false, status: page.status, error: page.error, phones: [], text: '', jsonLd: [], sameAs: false };
  const r = readPage(page.html, { finalUrl: page.finalUrl });
  const text = String(page.html).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').toLowerCase();
  const phones = [...new Set([...text.matchAll(/(?:\+?1[\s.-]?)?\(?([2-9]\d{2})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})/g)].map((m) => `${m[1]}${m[2]}${m[3]}`))];
  for (const m of String(page.html).matchAll(/href=["']tel:([^"']+)["']/gi)) phones.push(digits(m[1]));
  return { ok: true, status: page.status, phones, text, jsonLd: r.jsonLd, sameAs: /"sameAs"/i.test(page.html) };
}

/**
 * scoreGbpAudit({ info, updates, reviews, site, now })
 *  info: google_business_info item; updates: my_business_updates items | null; reviews: { items, reviews_count } | null;
 *  site: siteFacts() | null. Returns the full audit result.
 */
export function scoreGbpAudit({ info, updates = null, reviews = null, site = null, extras = null, now = Date.now() }, opts = {}) {
  const paige = loadPack('paige-gbp-60', opts); const bible = loadPack('gbp-bible-B1-B8', opts);
  const ctx = { info: info || {}, updates, reviews, site, extras, now };
  const vertical = auditVertical(info || {}, opts);
  const checks = paige.rules.map((r) => {
    const fn = CHECKS[r.automatable.check];
    const res = r.automatable.automatable === 'yes' && fn ? fn(ctx) : { status: 'unknown', detail: r.automatable.ref };
    const frac = res.status === 'pass' ? 1 : res.status === 'unknown' ? 0 : Math.max(0, Math.min(1, res.frac ?? (res.status === 'partial' ? 0.5 : 0)));
    const measured = res.status !== 'unknown';
    return { id: r.id, block: r.block, block_title: r.block_title, text: adaptRuleText(r.id, r.text, vertical), pass: adaptRuleText(r.id, r.pass, vertical) || 'set', points: r.points, status: res.status, earned: Math.round(r.points * frac * 100) / 100, measured, detail: res.detail, manual: r.automatable.automatable !== 'yes', source: r.source, fix: measured && res.status !== 'pass' ? fixFor(r.automatable.check, vertical) : null, checkKey: r.automatable.check };
  });
  const blocks = paige.blocks.map((b) => {
    const cs = checks.filter((c) => c.block === b.block);
    return { block: b.block, name: b.name, points: b.points, earned: Math.round(cs.reduce((n, c) => n + c.earned, 0) * 100) / 100, measuredPoints: cs.filter((c) => c.measured).reduce((n, c) => n + c.points, 0) };
  });
  const earned = Math.round(blocks.reduce((n, b) => n + b.earned, 0) * 10) / 10;
  const measuredPoints = blocks.reduce((n, b) => n + b.measuredPoints, 0);
  const measuredEarned = checks.filter((c) => c.measured).reduce((n, c) => n + c.earned, 0);
  const bibleChecks = bible.rules.map((r) => {
    const fn = CHECKS[r.automatable.check];
    const res = r.automatable.automatable === 'yes' && fn && r.automatable.mode !== 'qa' ? fn(ctx) : r.automatable.mode === 'qa' ? { status: 'gate', detail: 'enforced at publish time by the Social prePublishQA gate' } : { status: 'manual', detail: r.automatable.ref };
    return { id: r.id, block: r.block, block_title: r.block_title, text: r.text, severity: r.severity, status: res.status, detail: res.detail, source: r.source, fix: res.status === 'fail' ? fixFor(r.automatable.check, vertical) : null };
  });
  return {
    vertical, score: earned, outOf: 100, measuredPoints, measuredScore: measuredPoints ? Math.round((measuredEarned / measuredPoints) * 100) : null,
    blocks, checks, bible: bibleChecks,
    failing: checks.filter((c) => c.measured && c.status !== 'pass').sort((a, b) => (b.points - b.earned) - (a.points - a.earned)),
    bibleFailing: bibleChecks.filter((c) => c.status === 'fail'),
    unmeasured: checks.filter((c) => !c.measured),
    profile: info ? { title: info.title, category: info.category, rating: info.rating?.value ?? null, votes: info.rating?.votes_count ?? null, address: info.address || null, url: info.url || null, phone: info.phone || null } : null,
    extras: extras || null,
    reviewsUsed: reviews ? reviews.items.length : 0, postsUsed: Array.isArray(updates) ? updates.length : 0,
  };
}
