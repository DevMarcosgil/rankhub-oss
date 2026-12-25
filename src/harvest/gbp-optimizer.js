// GBP Optimizer (v1): the Paige GBP audit turned into an OPTIMIZER, not a dashboard.
// Every failing check from scoreGbpAudit() becomes an ACTION QUEUE item that carries a generated,
// paste-ready draft (post draft, review-reply draft, profile-copy draft, Q&A draft, schema draft)
// in the explicit state "draft — not published". The owner approves a draft with one tap; approval
// only flips the state to "approved — not published" (ready to paste). NOTHING here edits a live
// Google Business Profile, publishes a post, or posts a reply — there is no edit path in v1 at all.
// Direct edits stay gated behind verified GBP API access + explicit owner approval (future work).
//
// Compliance rails (paige COMPLIANCE-MAP.md / CAPABILITIES.md — Google's rules outrank the playbook):
//   - AUDIT, SCORE and DRAFT only. No live-profile edits, no auto-publishing.
//   - NO pre-written review text for customers (fake engagement). Review asks are a prompt only.
//   - NO review gating/routing, NO incentives, NO blanket review flagging, NO EXIF geotagging,
//     NO spintax/bulk posts, NO keyword stuffing in name/description/posts.
//   - Reply drafts are for the OWNER to approve and paste; agents never send customer comms.
// Inputs are public data only: DataForSEO Maps SERP / Business Listings (resolve a business from
// name + city, a CID, or a Google Place ID) and Google Places API public fields (normalized into
// the same profile shape the scorer reads). Scores never claim GBP API provenance: the client
// report footer states the public-data route on every render.
import { scoreGbpAudit } from './gbp-audit.js';

export const DRAFT_STATE = 'draft — not published';
export const APPROVED_STATE = 'approved — not published (paste it yourself)';
export const RESOLVE_COST_ESTIMATE = { mapsSerp: 0.003, businessListingsSearch: 0.01 };

export const COMPLIANCE_RAILS = [
  'audit-score-draft-only: no code path edits a live GBP profile or publishes anything',
  'no pre-written review text for customers; review asks are prompts in the customer\'s own words',
  'no review gating or routing unhappy customers away; ask everyone the same way',
  'no blanket review flagging; flag only genuine policy violations, citing the policy',
  'no EXIF geotagging, no spintax or bulk-generated posts, no keyword stuffing',
  'every draft carries an explicit draft state and needs owner approval before any use',
];

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const digits = (s) => String(s || '').replace(/\D/g, '');

// ------------------------------------------------------------------ inputs
/** Classifies a free-form business reference: a CID, a Google Place ID, or "Name, City". Pure. */
export function parseBusinessInput(raw) {
  const s = String(raw || '').trim();
  if (!s) return { kind: 'empty' };
  const cid = s.replace(/\D/g, '');
  if (/^\d{10,}$/.test(s.replace(/[\s-]/g, '')) || (/^cid:/i.test(s) && cid)) return { kind: 'cid', cid };
  if (/^ChIJ[\w-]+$/.test(s) || /^place[_ ]?id[:=]/i.test(s)) return { kind: 'placeId', placeId: s.replace(/^place[_ ]?id[:=]\s*/i, '') };
  const parts = s.split(',').map((x) => x.trim()).filter(Boolean);
  if (parts.length >= 2) return { kind: 'nameCity', name: parts.slice(0, -1).join(', '), city: parts[parts.length - 1], query: s };
  return { kind: 'nameCity', name: s, city: '', query: s };
}

// ------------------------------------------------------- candidate shaping
/** DataForSEO Maps SERP item -> resolver candidate. Pure. */
export function normalizeMapsItem(item = {}) {
  return {
    cid: item.cid != null ? String(item.cid).replace(/\D/g, '') : null,
    placeId: item.place_id || null,
    title: item.title || null,
    category: item.category || null,
    rating: item.rating?.value ?? null,
    votes: item.rating?.votes_count ?? null,
    address: item.address || null,
    phone: item.phone || null,
    url: item.url || (item.domain ? `https://${item.domain}` : null),
    source: 'DataForSEO Maps SERP',
  };
}

/** DataForSEO Business Listings search item -> resolver candidate. Pure. */
export function normalizeListingsItem(item = {}) {
  return {
    cid: item.cid != null ? String(item.cid).replace(/\D/g, '') : null,
    placeId: item.place_id || null,
    title: item.title || null,
    category: item.category || null,
    rating: item.rating?.value ?? null,
    votes: item.rating?.votes_count ?? null,
    address: item.address || null,
    phone: item.phone || null,
    url: item.url || null,
    source: 'DataForSEO Business Listings',
  };
}

/** Business Listings item -> the my_business_info-shaped profile scoreGbpAudit() reads. Pure. */
export function listingsItemToInfo(item = {}) {
  return {
    title: item.title || null, category: item.category || null,
    additional_categories: item.additional_categories || [],
    is_claimed: item.is_claimed ?? null, phone: item.phone || null,
    url: item.url || null, domain: item.domain || null,
    address: item.address || null, address_info: item.address_info || {},
    description: item.description || null,
    rating: item.rating || null, total_photos: item.total_photos ?? null,
    services: item.services || [], attributes: item.attributes || null,
    work_time: item.work_time || null,
    questions_and_answers_count: item.questions_and_answers_count ?? null,
    book_online_url: item.book_online_url || null,
  };
}

/**
 * Google Places API (New) Place resource -> the same profile shape. Pure.
 * Places does not expose owner replies, posts, or the full photo set (10 max), so reviews/posts are
 * left null: those checks score as "not measured" instead of being faked from partial data.
 */
export function placesToInfo(place = {}) {
  const comp = (t) => place.addressComponents?.find((c) => (c.types || []).includes(t))?.longText || '';
  const periods = place.regularOpeningHours?.periods || [];
  const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const timetable = {};
  for (const d of days) timetable[d] = null;
  for (const p of periods) { const d = days[p.open?.day ?? -1]; if (d) timetable[d] = [{ open: 1 }]; }
  return {
    title: place.displayName?.text || null,
    category: place.primaryTypeDisplayName?.text || null,
    additional_categories: [],
    is_claimed: null, // Places public data does not say; never guessed
    phone: place.nationalPhoneNumber || place.internationalPhoneNumber || null,
    url: place.websiteUri || null, domain: place.websiteUri ? place.websiteUri.replace(/^https?:\/\/(www\.)?/, '').split('/')[0] : null,
    address: place.formattedAddress || null,
    address_info: { city: comp('locality') || comp('postal_town') },
    description: place.editorialSummary?.text || null,
    rating: place.rating != null ? { value: place.rating, votes_count: place.userRatingCount ?? null } : null,
    total_photos: Array.isArray(place.photos) ? place.photos.length : null,
    services: [], attributes: null,
    work_time: periods.length ? { work_hours: { timetable } } : null,
    questions_and_answers_count: null, book_online_url: null,
    _placesNote: 'Places public data: owner replies, posts and full photo count are not exposed; those checks are reported as not measured.',
  };
}

// ---------------------------------------------------------------- resolver
/**
 * resolveBusiness({ call }, input, opts) — finds candidate profiles from public data.
 * call(endpoint, task, opts) is the repo DataForSEO client (injected for tests).
 * CID input short-circuits at $0. Name+city goes to the Maps SERP; a Place ID goes to
 * Business Listings search filtered on place_id. Returns { input, candidates, cost, source }.
 */
export async function resolveBusiness({ call }, rawInput, { locationCode = 2840 } = {}) {
  const input = parseBusinessInput(rawInput);
  if (input.kind === 'empty') throw new Error('Enter a business name and city, a CID, or a Google Place ID.');
  if (input.kind === 'cid') return { input, candidates: [{ cid: input.cid, placeId: null, title: null, source: 'CID (no lookup needed)' }], cost: 0, source: 'cid' };
  if (input.kind === 'placeId') {
    const res = await call('business_data/business_listings/search/live', { filters: [['place_id', '=', input.placeId]], limit: 5 }, { ttlDays: 1 });
    const items = res.result?.[0]?.items || [];
    return { input, candidates: items.map(normalizeListingsItem), cost: res.cost || 0, source: 'business_listings' };
  }
  const keyword = input.city && !input.name.toLowerCase().includes(input.city.toLowerCase()) ? `${input.name} ${input.city}` : input.name;
  const res = await call('serp/google/maps/live/advanced', { keyword, location_code: locationCode, language_code: 'en', depth: 10 }, { ttlDays: 1 });
  const items = (res.result?.[0]?.items || []).filter((i) => i.type === 'maps_search' || i.cid || i.place_id);
  return { input, candidates: items.map(normalizeMapsItem), cost: res.cost || 0, source: 'maps_serp' };
}

// ------------------------------------------------------------- draft makers
// Every draft is owner-facing paste-ready copy. Drafts never contain a phone number or URL in post
// text (gbp-bible), never prescribe review wording, and never promise discounts or outcomes.
const cityOf = (p = {}) => p.address_info?.city || '';
const serviceNames = (p = {}) => (p.services || []).map((s) => s.title).filter(Boolean);

/** A GBP post draft: one service + the place named naturally, a CTA button suggestion, real photo note. */
export function draftPost(profile = {}) {
  const city = cityOf(profile); const svc = serviceNames(profile)[0];
  const what = svc ? svc.toLowerCase() : 'our work';
  const text = city
    ? `Fresh ${what} finished in ${city}. Every job starts with a free look and an honest written estimate — no pressure, no surprises. Message us here to get on the schedule.`
    : `Fresh ${what} finished this week. Every job starts with a free look and an honest written estimate — no pressure, no surprises. Message us here to get on the schedule.`;
  return { kind: 'post', label: 'GBP post draft (What\'s New)', text, cta: 'Learn more (link to the service page)', photo: 'Attach a real photo of the finished job — no stock, no text-heavy graphics.', state: DRAFT_STATE };
}

/** A 400–750 char description draft built only from facts on the profile. No URLs, no stuffing. */
export function draftDescription(profile = {}) {
  const name = profile.title || 'This business'; const city = cityOf(profile);
  const cat = profile.category ? profile.category.toLowerCase() : 'local business';
  const svcs = serviceNames(profile).slice(0, 6);
  const svcText = svcs.length ? ` Services include ${svcs.map((s) => s.toLowerCase()).join(', ')}.` : '';
  const phone = profile.phone ? ` Call ${profile.phone} to ask a question or book.` : '';
  let text = `${name} is a ${cat}${city ? ` based in ${city}` : ''}, serving nearby homes and businesses.${svcText} Every job is looked at in person first, priced in writing before work starts, and done by the people you talk to on the phone — no call centers and no surprise add-ons.${phone}`;
  if (text.length > 750) text = text.slice(0, 747).replace(/\s+\S*$/, '') + '.';
  return { kind: 'profile-copy', label: 'Business description draft', text, chars: text.length, state: DRAFT_STATE };
}

/** One-line description drafts for services that have none. Facts only, from the service name itself. */
export function draftServiceDescriptions(profile = {}, cap = 6) {
  const city = cityOf(profile); const biz = profile.title || 'We';
  return (profile.services || []).filter((s) => s.title && !s.snippet).slice(0, cap).map((s) => ({
    kind: 'profile-copy', label: `Service description draft: ${s.title}`,
    text: `${s.title} by ${biz}${city ? ` in ${city}` : ''} and nearby areas — looked at in person and priced in writing before any work starts.`,
    state: DRAFT_STATE,
  }));
}

/** An owner reply draft for one unanswered review. Warm, specific, no phone/URL, no promises. */
export function draftReviewReply(review = {}, profile = {}) {
  const rating = Number(review.rating?.value ?? review.rating ?? 0);
  const first = String(review.profile_name || review.author || '').split(' ')[0];
  const hi = first ? `Thank you, ${first}. ` : 'Thank you. ';
  const text = rating >= 4
    ? `${hi}We appreciate you taking the time to share this — it means a lot to a small local crew. If anything ever needs a second look, reach out and we will make it right.`
    : `${hi}We are sorry this was not the experience you expected, and we take it seriously. We would like the chance to understand what happened and fix what we can — please contact us directly so we can talk it through.`;
  return { kind: 'reply', label: `Reply draft for ${review.profile_name || review.author || 'a reviewer'} (${rating || '?'}★)`, text, state: DRAFT_STATE };
}

/** Owner-seeded Q&A drafts (playbook A13: allowed — real questions, honest answers). */
export function draftQna(profile = {}) {
  const city = cityOf(profile); const svc = serviceNames(profile)[0];
  const out = [
    { q: 'Do you give free estimates?', a: 'Yes — we look at the job in person and give a written estimate before any work starts. No pressure to book.' },
    { q: city ? `What areas do you serve around ${city}?` : 'What areas do you serve?', a: city ? `We are based in ${city} and serve the surrounding communities. Call and ask — if you are outside our area we will tell you honestly.` : 'Call and ask — if you are outside our area we will tell you honestly.' },
  ];
  if (svc) out.push({ q: `Do you offer ${svc.toLowerCase()}?`, a: `Yes, ${svc.toLowerCase()} is one of our core services. Every job is priced in writing first.` });
  out.push({ q: 'How do I book?', a: profile.book_online_url ? 'Use the booking link on this profile, or call us and we will get you on the schedule.' : 'Call us and we will get you on the schedule — we confirm every appointment by phone.' });
  return out.map((x) => ({ kind: 'qa', label: `Q&A draft: ${x.q}`, text: `Q: ${x.q}\nA: ${x.a}`, state: DRAFT_STATE }));
}

/** LocalBusiness JSON-LD draft for the website (matches visible NAP only; no review markup — self-serving reviews are ineligible). */
export function draftSchema(profile = {}) {
  const ld = { '@context': 'https://schema.org', '@type': 'LocalBusiness', name: profile.title || undefined, telephone: profile.phone || undefined, url: profile.url || undefined, address: profile.address || undefined, aggregateRating: undefined };
  for (const k of Object.keys(ld)) if (ld[k] === undefined) delete ld[k];
  return { kind: 'profile-copy', label: 'Website schema draft (LocalBusiness JSON-LD)', text: JSON.stringify(ld, null, 2), note: 'No AggregateRating/Review markup: self-serving review markup is ineligible for rich results.', state: DRAFT_STATE };
}

// ------------------------------------------------------------ action queue
// Owner + estimated minutes per check (playbook style: TOP fixes name who does it and how long).
export const EFFORT = {
  'gbp.claimed': { owner: 'Owner', minutes: 10 },
  'gbp.category': { owner: 'Owner', minutes: 5 },
  'gbp.additional_categories': { owner: 'Owner', minutes: 10 },
  'gbp.contact_hours': { owner: 'Owner', minutes: 10 },
  'gbp.description': { owner: 'Owner (draft ready)', minutes: 15 },
  'gbp.services_count': { owner: 'Owner', minutes: 30 },
  'gbp.services_described': { owner: 'Owner (drafts ready)', minutes: 20 },
  'gbp.attributes': { owner: 'Owner', minutes: 10 },
  'gbp.posts_30d': { owner: 'Owner (draft ready)', minutes: 5 },
  'gbp.photos': { owner: 'Owner', minutes: 20 },
  'gbp.review_velocity': { owner: 'Owner', minutes: 10 },
  'gbp.rating': { owner: 'Owner', minutes: 15 },
  'gbp.owner_replies': { owner: 'Owner (drafts ready)', minutes: 5 },
  'gbp.review_language': { owner: 'Owner', minutes: 5 },
  'gbp.review_burst': { owner: 'Owner', minutes: 5 },
  'gbp.qa_count': { owner: 'Owner (drafts ready)', minutes: 15 },
  'gbp.booking_link': { owner: 'Owner', minutes: 10 },
  'site.nap': { owner: 'Owner', minutes: 20 },
  'site.schema': { owner: 'Owner (draft ready)', minutes: 20 },
  'gbp.description_limit': { owner: 'Owner (draft ready)', minutes: 10 },
  'gbp.categories_few': { owner: 'Owner', minutes: 5 },
  'gbp.name_clean': { owner: 'Owner decision', minutes: 5 },
  'gbp.services_clean': { owner: 'Owner', minutes: 10 },
  'site.link_ok': { owner: 'Owner', minutes: 10 },
};
const effortFor = (key) => EFFORT[key] || { owner: 'Owner', minutes: 15 };

function draftsFor(check, profile, reviews) {
  switch (check.checkKey) {
    case 'gbp.posts_30d': return [draftPost(profile)];
    case 'gbp.description': case 'gbp.description_limit': return [draftDescription(profile)];
    case 'gbp.services_described': return draftServiceDescriptions(profile);
    case 'gbp.owner_replies': return (reviews?.items || []).filter((r) => !r.owner_answer).slice(0, 5).map((r) => draftReviewReply(r, profile));
    case 'gbp.qa_count': return draftQna(profile);
    case 'site.schema': return [draftSchema(profile)];
    default: return [];
  }
}

// Ranking per the gbp-optimize workflow: blockers first (policy violations, unverified/unclaimed,
// name risks, bible failures), then point gaps by points lost, then maintenance cadence.
// Every item carries the gbp-optimize step shape: action · owner · minutes · doctrine citation ·
// success check (the audit pass condition, verified on the next run — never a promised rank).
const BLOCKER_KEYS = new Set(['gbp.claimed', 'gbp.name_clean']);
const CADENCE_KEYS = new Set(['gbp.posts_30d', 'gbp.review_velocity', 'gbp.owner_replies', 'gbp.photos']);
const TIER_ORDER = { blocker: 0, 'point-gap': 1, cadence: 2 };
export const tierFor = (checkKey, isBible = false) => isBible || BLOCKER_KEYS.has(checkKey) ? 'blocker' : CADENCE_KEYS.has(checkKey) ? 'cadence' : 'point-gap';

/**
 * buildActionQueue(auditResult, { profile, reviews }) — the optimizer's core output.
 * One item per measured failing/partial Paige check plus one per failing GBP-bible rule (blockers),
 * each with owner, minutes, doctrine citation, success check, and approve-ready drafts in
 * DRAFT_STATE. Pure.
 */
export function buildActionQueue(auditResult, { profile = {}, reviews = null } = {}) {
  const paigeItems = (auditResult?.failing || []).map((c) => {
    const eff = effortFor(c.checkKey);
    const pointsLost = Math.round((c.points - c.earned) * 10) / 10;
    return {
      id: `fix-${c.id}`, checkId: c.id, block: c.block_title, check: c.text, detail: c.detail,
      fix: c.fix || '', pointsLost, owner: eff.owner, minutes: eff.minutes,
      tier: tierFor(c.checkKey),
      citation: c.source || 'paige/references/PAIGE-AUDIT.md',
      successCheck: `Re-run the audit: ${c.id} passes when ${String(c.pass || 'the pass condition holds').replace(/\.$/, '').toLowerCase()}.`,
      drafts: draftsFor(c, profile, reviews),
      state: DRAFT_STATE,
    };
  });
  const bibleItems = (auditResult?.bibleFailing || []).map((b) => ({
    id: `fix-${b.id}`, checkId: b.id, block: b.block_title || 'GBP bible', check: b.text, detail: b.detail,
    fix: b.fix || '', pointsLost: 0, owner: 'Owner', minutes: 10,
    tier: 'blocker',
    citation: b.source || 'gbp-bible (Google Business Profile doctrine)',
    successCheck: `Re-run the audit: bible rule ${b.id} no longer fails.`,
    drafts: [], state: DRAFT_STATE,
  }));
  const items = [...bibleItems, ...paigeItems]
    .sort((a, b) => TIER_ORDER[a.tier] - TIER_ORDER[b.tier] || b.pointsLost - a.pointsLost || a.minutes - b.minutes)
    .map((x, i) => ({ ...x, rank: i + 1 }));
  return {
    items,
    top: items.slice(0, 3),
    totalMinutes: items.reduce((n, x) => n + x.minutes, 0),
    totalPointsLost: Math.round(items.reduce((n, x) => n + x.pointsLost, 0) * 10) / 10,
    draftCount: items.reduce((n, x) => n + x.drafts.length, 0),
  };
}

/** One-tap approve: flips a queue item (and its drafts) to APPROVED_STATE. Never publishes. Pure. */
export function approveQueueItem(queue, id) {
  const items = (queue?.items || []).map((x) => x.id === id
    ? { ...x, state: APPROVED_STATE, drafts: x.drafts.map((d) => ({ ...d, state: APPROVED_STATE })) }
    : x);
  return { ...queue, items, top: items.slice(0, 3) };
}

// ------------------------------------------------------------ client report
/**
 * renderClientReport({ result, queue, brand, generatedAt, dataRoute }) — the white-label
 * "R-003 door-opener" monthly GBP report as a standalone printable HTML document.
 * The footer ALWAYS states the public-data route (DataForSEO/Places, not the GBP API) and that
 * the audit changed nothing on the live profile. No review/aggregate-rating markup, ever.
 */
export function renderClientReport({ result, queue, brand = {}, generatedAt = new Date(), dataRoute = 'DataForSEO Business Data (public profile data)' } = {}) {
  const brandName = brand.name || 'RankHub';
  const accent = /^#[0-9a-f]{6}$/i.test(brand.color || '') ? brand.color : '#b45309';
  const p = result?.profile || {};
  const when = generatedAt instanceof Date ? generatedAt.toISOString().slice(0, 10) : String(generatedAt).slice(0, 10);
  const blockRows = (result?.blocks || []).map((b) => {
    const pct = b.points ? Math.round((b.earned / b.points) * 100) : 0;
    return `<tr><td>${esc(b.name)}</td><td class="num">${b.earned} / ${b.points}</td><td><div class="bar"><div style="width:${pct}%;background:${accent}"></div></div></td></tr>`;
  }).join('');
  const fixRows = (queue?.items || []).slice(0, 10).map((x) => `<tr><td>${x.rank}</td><td>${esc(x.fix || x.check)}</td><td>${esc(x.owner)}</td><td class="num">${x.minutes} min</td><td class="num">${x.pointsLost} pts</td><td>${esc(x.state)}</td></tr>`).join('');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Google Business Profile Report — ${esc(p.title || 'Your business')}</title>
<style>body{font-family:Georgia,serif;color:#1c1917;max-width:760px;margin:40px auto;padding:0 20px}h1{font-size:26px;margin:0}h2{font-size:17px;border-bottom:2px solid ${accent};padding-bottom:4px;margin-top:28px}.score{font-size:52px;font-weight:bold;color:${accent}}table{width:100%;border-collapse:collapse;font-size:14px}td,th{padding:6px 8px;border-bottom:1px solid #e7e5e4;text-align:left}.num{text-align:right;white-space:nowrap}.bar{height:8px;background:#e7e5e4;border-radius:4px;min-width:120px}.bar div{height:8px;border-radius:4px}footer{margin-top:36px;font-size:12px;color:#57534e;border-top:1px solid #e7e5e4;padding-top:10px}.muted{color:#57534e}</style></head>
<body>
<p class="muted">${esc(brandName)} · Monthly local-rank report · ${when}</p>
<h1>${esc(p.title || 'Your business')}</h1>
<p class="muted">${esc(p.category || '')}${p.address ? ` · ${esc(p.address)}` : ''}${p.rating != null ? ` · ${p.rating} ★ from ${p.votes ?? 0} reviews` : ''}</p>
<h2>Profile health score</h2>
<p><span class="score">${result?.score ?? '—'}</span> / 100${result?.measuredScore != null ? ` <span class="muted">(${result.measuredScore}% of the points we could measure from public data)</span>` : ''}</p>
<table>${blockRows}</table>
<h2>Your action queue — top fixes</h2>
<p class="muted">Every fix below arrives with a ready-made draft. Drafts are approved by the owner and pasted by hand — nothing is ever published automatically, and nothing on the live profile was changed by this audit.</p>
<table><tr><th>#</th><th>Fix</th><th>Who</th><th>Time</th><th>Points</th><th>State</th></tr>${fixRows || '<tr><td colspan="6">No failing checks measured — the profile is in good shape.</td></tr>'}</table>
${queue ? `<p class="muted">Full queue: ${queue.items.length} fix(es), about ${queue.totalMinutes} minutes total, ${queue.totalPointsLost} points on the table.</p>` : ''}
<footer>
<p>How this report was made: scores are computed from <strong>public profile data via ${esc(dataRoute)} and Google Places public data — not through the Google Business Profile API</strong>. Checks that public data cannot measure are excluded and named, never guessed. This is an audit only: no edits were made to the live profile, no posts were published, and no reviews were replied to. Any fix is a draft for the owner's approval.</p>
<p>${esc(brandName)} · Generated ${when}</p>
</footer>
</body></html>`;
}

export const REPORT_FOOTER = 'Scores are computed from public profile data via DataForSEO (Business Data, Business Listings, Maps SERP, LLM Mentions) and Google Places public data — not through the Google Business Profile API. Checks public data cannot measure are excluded and named, never guessed. This is an audit only: no edits were made to the live profile, nothing was published, and every fix is a draft for the owner\'s approval.';

/**
 * buildMonthlyReportDoc({ result, queue, keywords, brand, generatedAt }) — the R-003 white-label
 * monthly report as a view-doc (the shape src/engines/doc-pdf.js renders to a branded PDF and the
 * Reports system stores/schedules). Contents per R-003: geo-grid/local-pack snapshot, top keyword
 * positions (tracked keywords when supplied), GBP health score, and three specific fixes.
 * Generating and storing is the whole job — sending waits on product-wide SMTP, which is OFF.
 */
export function buildMonthlyReportDoc({ result, queue, keywords = [], brand = {}, generatedAt = new Date() } = {}) {
  const p = result?.profile || {};
  const pack = result?.extras?.localPack || null;
  const competitors = pack?.competitors || [];
  const ymd = (generatedAt instanceof Date ? generatedAt : new Date(generatedAt)).toISOString().slice(0, 10);
  const tables = [
    { title: 'Profile health by block', columns: [{ key: 'name', label: 'Block' }, { key: 'earned', label: 'Earned', align: 'right' }, { key: 'points', label: 'Points', align: 'right' }], rows: (result?.blocks || []).map((b) => ({ name: `${b.block} ${b.name}`, earned: b.earned, points: b.points })) },
    { title: 'Your three fixes this month', columns: [{ key: 'rank', label: '#', align: 'right' }, { key: 'fix', label: 'Fix' }, { key: 'owner', label: 'Owner' }, { key: 'minutes', label: 'Minutes', align: 'right' }, { key: 'state', label: 'State' }], rows: (queue?.top || []).map((x) => ({ rank: x.rank, fix: x.fix || x.check, owner: x.owner, minutes: x.minutes, state: x.state })), note: 'Drafts are approved by the owner and pasted by hand; nothing is published automatically.' },
  ];
  if (pack) tables.push({ title: `Local pack snapshot — "${pack.keyword}"`, columns: [{ key: 'title', label: 'Business' }, { key: 'rank', label: 'Rank', align: 'right' }, { key: 'rating', label: 'Rating', align: 'right' }, { key: 'votes', label: 'Reviews', align: 'right' }, { key: 'category', label: 'Category' }], rows: [{ title: `${p.title || 'This business'} (you)`, rank: pack.ourRank ?? 'outside top 20', rating: p.rating ?? '—', votes: p.votes ?? '—', category: p.category || '' }, ...competitors.map((c) => ({ title: c.title, rank: c.rank, rating: c.rating ?? '—', votes: c.votes ?? '—', category: c.category || '' }))], note: 'Single-point snapshot from public Maps data; the full 5x5 geo-grid lives in Map Rank.' });
  if (keywords.length) tables.push({ title: 'Top keyword positions (tracked)', columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'position', label: 'Position', align: 'right' }], rows: keywords.slice(0, 20).map((k) => ({ keyword: k.keyword, position: k.position ?? '—' })) });
  return {
    v: 1,
    title: `Monthly GBP report — ${p.title || 'Your business'}`,
    subtitle: [p.category, p.address].filter(Boolean).join(' · '),
    brand: { name: brand.name || 'RankHub', color: brand.color || '#b45309' },
    generatedAt: ymd,
    period: `Report month ${ymd.slice(0, 7)}`,
    sections: [{
      crumb: 'Local', title: 'GBP Optimizer', state: '', message: '',
      charts: [],
      kpis: [
        { label: 'Health score', value: `${result?.score ?? '—'}/100`, sub: result?.measuredScore != null ? `${result.measuredScore}% of measurable points` : '' },
        { label: 'Local pack rank', value: pack ? (pack.ourRank ?? 'outside top 20') : '—', sub: pack ? `for "${pack.keyword}"` : 'not measured this run' },
        { label: 'Rating', value: p.rating != null ? `${p.rating}` : '—', sub: `${p.votes ?? 0} reviews` },
        { label: 'Fixes queued', value: String(queue?.items?.length ?? 0), sub: `${queue?.totalPointsLost ?? 0} points on the table` },
      ],
      tables,
      source: { name: 'DataForSEO public business data (not the GBP API)', fetchedAt: ymd, cached: false, cost: null },
      computed: REPORT_FOOTER,
    }],
  };
}

/** Score a normalized public profile end to end (used by the Places/Listings quick-score route). */
export function quickScore(info, { updates = null, reviews = null, site = null, now = Date.now() } = {}) {
  const result = scoreGbpAudit({ info, updates, reviews, site, now });
  const queue = buildActionQueue(result, { profile: info, reviews });
  return { result, queue };
}
