// Meta (Facebook / Instagram) campaign builder (GHL parity wave 2, lane 13). Pure validation and request building, plus
// one submit function that needs the Meta credential and an explicit call. HARD RULES, enforced in buildCalls and tested:
// every object is created with status PAUSED, nothing here activates a campaign, and there is no code path that raises a
// budget. Turning an ad on is done in Meta Ads Manager by a person.
import { metaCreds, NEEDS } from './creds.js';

export const OBJECTIVES = ['OUTCOME_LEADS', 'OUTCOME_TRAFFIC', 'OUTCOME_AWARENESS', 'OUTCOME_ENGAGEMENT', 'OUTCOME_SALES'];
export const SPECIAL_CATEGORIES = ['NONE', 'HOUSING', 'CREDIT', 'EMPLOYMENT', 'ISSUES_ELECTIONS_POLITICS'];
export const OPTIMIZATION = { OUTCOME_LEADS: 'LEAD_GENERATION', OUTCOME_TRAFFIC: 'LINK_CLICKS', OUTCOME_AWARENESS: 'REACH', OUTCOME_ENGAGEMENT: 'POST_ENGAGEMENT', OUTCOME_SALES: 'OFFSITE_CONVERSIONS' };
export const CTAS = ['LEARN_MORE', 'CONTACT_US', 'GET_QUOTE', 'CALL_NOW', 'BOOK_TRAVEL', 'SIGN_UP', 'APPLY_NOW', 'SHOP_NOW', 'GET_OFFER', 'SEND_MESSAGE', 'WHATSAPP_MESSAGE'];
// Batch T (W9.4): D-A5-044 bid strategies, GHL-324 manual placements, D-A5-038 messaging destinations.
export const BID_STRATEGIES = ['LOWEST_COST_WITHOUT_CAP', 'LOWEST_COST_WITH_BID_CAP', 'COST_CAP'];
export const PLATFORMS = ['facebook', 'instagram', 'audience_network', 'messenger'];
export const FACEBOOK_POSITIONS = ['feed', 'profile_feed', 'marketplace', 'video_feeds', 'search', 'stories', 'instream_video'];
export const INSTAGRAM_POSITIONS = ['stream', 'story', 'explore', 'reels', 'profile_feed', 'ig_search'];
export const DESTINATIONS = ['MESSENGER', 'INSTAGRAM_DIRECT', 'WHATSAPP'];
export const MAX_CAROUSEL_CARDS = 10;
export const MAX_ADSETS = 10;
export const MAX_ADS_PER_SET = 10;
export const MIN_DAILY_CENTS = 100; // Meta's lowest daily budget differs by currency and goal; Meta itself refuses a lower one

const txt = (v, max) => String(v ?? '').trim().slice(0, max);
const int = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : NaN);
const isoOk = (v) => { const s = txt(v, 40); return s && !Number.isNaN(Date.parse(s)) ? new Date(s).toISOString() : ''; };
const idList = (v, max = 50) => [...new Set([].concat(v || []).map((x) => txt(typeof x === 'object' ? x?.id : x, 60)).filter(Boolean))].slice(0, max);

// Batch T helpers: bid strategy (D-A5-044), placements (GHL-324), destination (D-A5-038), targeting extras (D-A5-032).
function cleanBid(input, at, errors) {
  const strategy = txt(input.bid_strategy, 40).toUpperCase();
  if (!strategy) return {};
  if (!BID_STRATEGIES.includes(strategy)) { errors.push(`${at}: unknown bid strategy ${txt(strategy, 40)}.`); return {}; }
  const out = { bid_strategy: strategy };
  if (strategy !== 'LOWEST_COST_WITHOUT_CAP') {
    const amt = int(input.bid_amount_cents);
    if (!(amt > 0)) errors.push(`${at}: a ${strategy === 'COST_CAP' ? 'cost cap' : 'bid cap'} needs a bid amount in cents.`);
    else out.bid_amount_cents = amt;
  }
  return out;
}
function cleanPlacements(input, at, errors) {
  const p = input && typeof input === 'object' ? input : null;
  if (!p) return null;
  if (p.instagram_only) return { platforms: ['instagram'] };
  const platforms = [].concat(p.platforms || []).map((x) => txt(x, 30).toLowerCase()).filter((x) => PLATFORMS.includes(x));
  const bad = [].concat(p.platforms || []).map((x) => txt(x, 30)).filter((x) => x && !PLATFORMS.includes(x.toLowerCase()));
  for (const bname of bad) errors.push(`${at}: unknown placement platform ${bname}.`);
  if (!platforms.length) return null;
  const out = { platforms: [...new Set(platforms)] };
  const fb = [].concat(p.facebook_positions || []).map((x) => txt(x, 30).toLowerCase()).filter((x) => FACEBOOK_POSITIONS.includes(x));
  const ig = [].concat(p.instagram_positions || []).map((x) => txt(x, 30).toLowerCase()).filter((x) => INSTAGRAM_POSITIONS.includes(x));
  if (fb.length) out.facebook_positions = [...new Set(fb)];
  if (ig.length) out.instagram_positions = [...new Set(ig)];
  return out;
}
function cleanDestination(input, objective, at, errors) {
  const d = input && typeof input === 'object' ? input : null;
  if (!d || !txt(d.type, 30)) return null;
  const type = txt(d.type, 30).toUpperCase();
  if (!DESTINATIONS.includes(type)) { errors.push(`${at}: messaging destination is one of ${DESTINATIONS.join(', ')}.`); return null; }
  if (objective !== 'OUTCOME_ENGAGEMENT') errors.push(`${at}: messaging-app ads use the engagement objective.`);
  const out = { type };
  if (type === 'WHATSAPP') {
    const num = txt(d.whatsapp_number, 30).replace(/[^\d+]/g, '');
    if (!/^\+?\d{7,20}$/.test(num)) errors.push(`${at}: a WhatsApp ad needs the WhatsApp number it opens.`);
    else out.whatsapp_number = num;
  }
  return out;
}
function cleanTargetingExtras(t, at, errors) {
  const out = {};
  const interests = [].concat(t.interests || []).map((x) => (typeof x === 'object' ? { id: txt(x.id, 60), name: txt(x.name, 120) } : { id: txt(x, 60), name: '' })).filter((x) => x.id);
  if (interests.length) out.interests = interests.slice(0, 100);
  const custom = idList(t.custom_audiences); if (custom.length) out.custom_audiences = custom;
  const excluded = idList(t.excluded_custom_audiences); if (excluded.length) out.excluded_custom_audiences = excluded;
  const ex = t.geo_exclude && typeof t.geo_exclude === 'object' ? t.geo_exclude : null;
  if (ex) {
    const countries = [].concat(ex.countries || []).map((c) => String(c).toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c));
    const places = [].concat(ex.places || []).map((p) => ({ lat: Number(p?.lat), lng: Number(p?.lng), radius_miles: Number(p?.radius_miles || 15) })).filter((p) => Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180 && p.radius_miles >= 1 && p.radius_miles <= 50);
    if (countries.length || places.length) out.geo_exclude = { ...(countries.length ? { countries } : {}), ...(places.length ? { places } : {}) };
  }
  return out;
}

/** Normalises and validates a campaign spec. Returns { spec, errors[] }. Never throws on bad content, so a form can show every problem. */
export function validateSpec(input = {}) {
  const errors = [];
  const objective = OBJECTIVES.includes(input.objective) ? input.objective : '';
  if (!objective) errors.push(`Objective must be one of ${OBJECTIVES.join(', ')}.`);
  const cats = [].concat(input.special_ad_categories || []).map((c) => String(c).toUpperCase()).filter(Boolean);
  const special = cats.length ? cats : ['NONE'];
  for (const c of special) if (!SPECIAL_CATEGORIES.includes(c)) errors.push(`Unknown special ad category ${txt(c, 30)}.`);
  const housing = special.includes('HOUSING');
  const name = txt(input.name, 120);
  if (!name) errors.push('Name the campaign.');
  const sets = Array.isArray(input.adsets) ? input.adsets : [];
  if (!sets.length) errors.push('Add at least one ad set.');
  if (sets.length > MAX_ADSETS) errors.push(`A campaign holds at most ${MAX_ADSETS} ad sets.`);
  // D-A5-044: the budget can sit on the campaign (daily, or lifetime with an end date) instead of on each ad set.
  const budgetMode = input.budget_mode === 'campaign' ? 'campaign' : 'adset';
  let campaignBudget = null;
  if (budgetMode === 'campaign') {
    const daily = int(input.daily_budget_cents); const lifetime = int(input.lifetime_budget_cents);
    if (!(daily >= MIN_DAILY_CENTS) && !(lifetime >= MIN_DAILY_CENTS)) errors.push(`Campaign budget: set a daily or a lifetime budget of at least ${MIN_DAILY_CENTS} cents.`);
    const end = isoOk(input.end_time);
    if (lifetime >= MIN_DAILY_CENTS && !end) errors.push('Campaign budget: a lifetime budget needs an end date.');
    campaignBudget = { ...(daily >= MIN_DAILY_CENTS ? { daily_budget_cents: daily } : {}), ...(lifetime >= MIN_DAILY_CENTS ? { lifetime_budget_cents: lifetime } : {}), ...(end ? { end_time: end } : {}), ...cleanBid(input, 'Campaign', errors) };
  }
  const adsets = sets.slice(0, MAX_ADSETS).map((s, i) => {
    const at = `Ad set ${i + 1}`;
    const budget = int(s.daily_budget_cents);
    if (budgetMode === 'adset' && !(budget >= MIN_DAILY_CENTS)) errors.push(`${at}: set a daily budget of at least ${MIN_DAILY_CENTS} cents.`);
    const t = s.targeting || {};
    const ageMin = int(t.age_min ?? 18); const ageMax = int(t.age_max ?? 65);
    if (!(ageMin >= 18 && ageMax <= 65 && ageMin <= ageMax)) errors.push(`${at}: ages run from 18 to 65.`);
    const countries = [].concat(t.countries || ['US']).map((c) => String(c).toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c));
    // A saved draft stores the place as targeting.geo; a form posts it as lat / lng / radius_miles. Both read the same.
    const place = t.geo || (t.lat != null && t.lat !== '' && t.lng != null && t.lng !== '' ? t : null);
    if (!countries.length && !place) errors.push(`${at}: choose a country or a place with a radius.`);
    const geo = place ? { lat: Number(place.lat), lng: Number(place.lng), radius_miles: Number(place.radius_miles || 15) } : null;
    if (geo && !(Math.abs(geo.lat) <= 90 && Math.abs(geo.lng) <= 180 && geo.radius_miles >= 1 && geo.radius_miles <= 50)) errors.push(`${at}: the place needs a latitude, longitude and a radius of 1 to 50 miles.`);
    if (housing) {
      // Meta's special ad category rules (housing): no age or gender narrowing, and a radius of at least 15 miles around a place.
      if (ageMin !== 18 || ageMax !== 65) errors.push(`${at}: housing ads cannot narrow age; use 18 to 65.`);
      if (t.genders && [].concat(t.genders).length) errors.push(`${at}: housing ads cannot target by gender.`);
      if (geo && geo.radius_miles < 15) errors.push(`${at}: housing ads need a radius of at least 15 miles.`);
    }
    const adList = Array.isArray(s.ads) ? s.ads : [];
    if (!adList.length) errors.push(`${at}: add at least one ad.`);
    if (adList.length > MAX_ADS_PER_SET) errors.push(`${at}: at most ${MAX_ADS_PER_SET} ads per ad set.`);
    const ads = adList.slice(0, MAX_ADS_PER_SET).map((a, j) => {
      const an = `${at}, ad ${j + 1}`;
      const message = txt(a.message, 2000); const link = txt(a.link, 1000); const headline = txt(a.headline, 100); const image = txt(a.image_url, 1000);
      if (!message) errors.push(`${an}: write the ad text.`);
      if (!/^https:\/\/\S+$/i.test(link)) errors.push(`${an}: the link must be a https address.`);
      if (image && !/^https:\/\/\S+$/i.test(image)) errors.push(`${an}: the image must be a https address.`);
      const cta = a.cta ? String(a.cta).toUpperCase() : 'LEARN_MORE';
      if (!CTAS.includes(cta)) errors.push(`${an}: unknown button ${txt(cta, 30)}.`);
      const out = { name: txt(a.name, 120) || `Ad ${j + 1}`, message, headline, link, image_url: image, cta };
      // D-A5-036: carousel (2-10 cards) and video creatives ride in the same ad shape.
      const kind = ['carousel', 'video'].includes(a.creative_type) ? a.creative_type : 'link';
      out.creative_type = kind;
      if (kind === 'carousel') {
        const cards = (Array.isArray(a.cards) ? a.cards : []).slice(0, MAX_CAROUSEL_CARDS).map((c, k) => {
          const cn = `${an}, card ${k + 1}`;
          const ci = txt(c?.image_url, 1000); const cl = txt(c?.link, 1000) || link;
          if (!/^https:\/\/\S+$/i.test(ci)) errors.push(`${cn}: the card image must be a https address.`);
          if (!/^https:\/\/\S+$/i.test(cl)) errors.push(`${cn}: the card link must be a https address.`);
          return { image_url: ci, headline: txt(c?.headline, 100), link: cl, description: txt(c?.description, 200) };
        });
        if (cards.length < 2) errors.push(`${an}: a carousel needs 2 to ${MAX_CAROUSEL_CARDS} cards.`);
        out.cards = cards;
      }
      if (kind === 'video') {
        const vid = txt(a.video_id, 60); const vurl = txt(a.video_url, 1000);
        if (!vid && !/^https:\/\/\S+$/i.test(vurl)) errors.push(`${an}: a video ad needs the uploaded video id or a https video address.`);
        if (vid) out.video_id = vid;
        if (vurl) out.video_url = vurl;
      }
      return out;
    });
    const start = isoOk(s.start_time); const end = isoOk(s.end_time);
    if (start && end && Date.parse(end) <= Date.parse(start)) errors.push(`${at}: the end time must be after the start time.`);
    const placements = cleanPlacements(s.placements, at, errors);
    const destination = cleanDestination(s.destination, objective, at, errors);
    return { name: txt(s.name, 120) || `Ad set ${i + 1}`, ...(budgetMode === 'adset' ? { daily_budget_cents: budget } : {}), ...(budgetMode === 'adset' ? cleanBid(s, at, errors) : {}), ...(start ? { start_time: start } : {}), ...(end ? { end_time: end } : {}), ...(placements ? { placements } : {}), ...(destination ? { destination } : {}), targeting: { countries, age_min: ageMin, age_max: ageMax, genders: [].concat(t.genders || []).map(Number).filter((g) => g === 1 || g === 2), geo, ...cleanTargetingExtras(t, at, errors) }, ads };
  });
  const total = budgetMode === 'campaign' ? (campaignBudget?.daily_budget_cents || 0) : adsets.reduce((n, s) => n + (Number.isFinite(s.daily_budget_cents) ? s.daily_budget_cents : 0), 0);
  return { spec: { name, objective, special_ad_categories: special, budget_mode: budgetMode, ...(campaignBudget ? { budget: campaignBudget } : {}), adsets }, daily_budget_cents: total, errors };
}

/** Ordered Graph calls for one validated spec. `ref` fields are filled with ids from earlier calls by submit(). */
export function buildCalls(spec, { adAccountId, pageId }) {
  const act = `act_${adAccountId}`;
  const campaignBody = { name: spec.name, objective: spec.objective, status: 'PAUSED', special_ad_categories: spec.special_ad_categories.filter((c) => c !== 'NONE') };
  if (spec.budget_mode === 'campaign' && spec.budget) { // D-A5-044: campaign budget + bid strategy live on the campaign
    if (spec.budget.daily_budget_cents) campaignBody.daily_budget = spec.budget.daily_budget_cents;
    if (spec.budget.lifetime_budget_cents) campaignBody.lifetime_budget = spec.budget.lifetime_budget_cents;
    if (spec.budget.bid_strategy) { campaignBody.bid_strategy = spec.budget.bid_strategy; if (spec.budget.bid_amount_cents) campaignBody.bid_amount = spec.budget.bid_amount_cents; }
  }
  const calls = [{ key: 'campaign', path: `/${act}/campaigns`, body: campaignBody }];
  spec.adsets.forEach((s, i) => {
    const t = s.targeting;
    const targeting = { age_min: t.age_min, age_max: t.age_max, ...(t.genders.length ? { genders: t.genders } : {}), geo_locations: t.geo ? { custom_locations: [{ latitude: t.geo.lat, longitude: t.geo.lng, radius: t.geo.radius_miles, distance_unit: 'mile' }] } : { countries: t.countries } };
    // D-A5-032: interest and audience targeting, plus geo exclusions.
    if (t.interests?.length) targeting.flexible_spec = [{ interests: t.interests.map((x) => ({ id: x.id, name: x.name || undefined })) }];
    if (t.custom_audiences?.length) targeting.custom_audiences = t.custom_audiences.map((id) => ({ id }));
    if (t.excluded_custom_audiences?.length) targeting.excluded_custom_audiences = t.excluded_custom_audiences.map((id) => ({ id }));
    if (t.geo_exclude) targeting.excluded_geo_locations = { ...(t.geo_exclude.countries?.length ? { countries: t.geo_exclude.countries } : {}), ...(t.geo_exclude.places?.length ? { custom_locations: t.geo_exclude.places.map((p) => ({ latitude: p.lat, longitude: p.lng, radius: p.radius_miles, distance_unit: 'mile' })) } : {}) };
    // GHL-324: manual placements when the spec names them; the default stays Facebook + Instagram automatic.
    if (s.placements) {
      targeting.publisher_platforms = s.placements.platforms;
      if (s.placements.facebook_positions) targeting.facebook_positions = s.placements.facebook_positions;
      if (s.placements.instagram_positions) targeting.instagram_positions = s.placements.instagram_positions;
    } else targeting.publisher_platforms = ['facebook', 'instagram'];
    const adsetBody = { name: s.name, campaign_id: { ref: 'campaign' }, billing_event: 'IMPRESSIONS', optimization_goal: OPTIMIZATION[spec.objective], targeting, status: 'PAUSED' };
    if (spec.budget_mode !== 'campaign') {
      adsetBody.daily_budget = s.daily_budget_cents;
      adsetBody.bid_strategy = s.bid_strategy || 'LOWEST_COST_WITHOUT_CAP';
      if (s.bid_amount_cents) adsetBody.bid_amount = s.bid_amount_cents;
    }
    if (s.start_time) adsetBody.start_time = s.start_time;
    if (s.end_time) adsetBody.end_time = s.end_time;
    if (s.destination) { // D-A5-038: messaging-app engagement ads optimize for conversations with the Page / WhatsApp number
      adsetBody.optimization_goal = 'CONVERSATIONS';
      adsetBody.destination_type = s.destination.type === 'WHATSAPP' ? 'WHATSAPP' : s.destination.type === 'INSTAGRAM_DIRECT' ? 'INSTAGRAM_DIRECT' : 'MESSENGER';
    }
    if (pageId) adsetBody.promoted_object = { page_id: pageId, ...(s.destination?.whatsapp_number ? { whatsapp_number: s.destination.whatsapp_number } : {}) };
    calls.push({ key: `adset${i}`, path: `/${act}/adsets`, body: adsetBody });
    s.ads.forEach((a, j) => {
      const ctaFor = () => (s.destination?.type === 'WHATSAPP' ? { type: 'WHATSAPP_MESSAGE', value: { whatsapp_number: s.destination.whatsapp_number } } : s.destination ? { type: 'SEND_MESSAGE', value: { link: a.link } } : { type: a.cta, value: { link: a.link } });
      let storySpec;
      if (a.creative_type === 'carousel') { // D-A5-036
        storySpec = { page_id: pageId, link_data: { message: a.message, link: a.link, ...(a.headline ? { name: a.headline } : {}), child_attachments: a.cards.map((c) => ({ link: c.link, ...(c.headline ? { name: c.headline } : {}), ...(c.description ? { description: c.description } : {}), picture: c.image_url, call_to_action: ctaFor() })), call_to_action: ctaFor() } };
      } else if (a.creative_type === 'video') {
        if (a.video_url && !a.video_id) calls.push({ key: `video${i}_${j}`, path: `/${act}/advideos`, body: { file_url: a.video_url, name: a.name } });
        storySpec = { page_id: pageId, video_data: { video_id: a.video_id || { ref: `video${i}_${j}` }, ...(a.headline ? { title: a.headline } : {}), message: a.message, ...(a.image_url ? { image_url: a.image_url } : {}), call_to_action: ctaFor() } };
      } else {
        storySpec = { page_id: pageId, link_data: { message: a.message, link: a.link, ...(a.headline ? { name: a.headline } : {}), ...(a.image_url ? { picture: a.image_url } : {}), call_to_action: ctaFor() } };
      }
      calls.push({ key: `creative${i}_${j}`, path: `/${act}/adcreatives`, body: { name: a.name, object_story_spec: storySpec } });
      calls.push({ key: `ad${i}_${j}`, path: `/${act}/ads`, body: { name: a.name, adset_id: { ref: `adset${i}` }, creative: { creative_id: { ref: `creative${i}_${j}` } }, status: 'PAUSED' } });
    });
  });
  return calls;
}

const GRAPH = 'https://graph.facebook.com/v21.0';
const resolve = (v, ids) => (v && typeof v === 'object' && !Array.isArray(v) ? (v.ref ? ids[v.ref] : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolve(x, ids)]))) : Array.isArray(v) ? v.map((x) => resolve(x, ids)) : v);

/**
 * Sends the calls. Needs the Meta ads credential (throws code needs_credentials otherwise). Creates PAUSED objects only.
 * On a failure the ids created so far are returned in error.created so a person can find them in Ads Manager.
 */
export async function submit(spec, { http = globalThis.fetch } = {}) {
  const c = metaCreds();
  if (!c) throw Object.assign(new Error(`needs ${NEEDS.meta.envVar}`), { code: 'needs_credentials', needs: NEEDS.meta });
  if (!c.pageId) throw Object.assign(new Error('needs ADS_META_PAGE (the Facebook Page the ads run from)'), { code: 'needs_credentials', needs: NEEDS.meta });
  const calls = buildCalls(spec, c);
  for (const call of calls) if (call.body.status && call.body.status !== 'PAUSED') throw new Error('Refusing to send a non-paused object'); // belt and braces: buildCalls only emits PAUSED
  const ids = {};
  for (const call of calls) {
    const res = await http(`${GRAPH}${call.path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.token}` }, body: JSON.stringify(resolve(call.body, ids)) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.id) throw Object.assign(new Error(`Meta ${res.status}: ${String(json?.error?.message || JSON.stringify(json)).replace(c.token, '[token]').slice(0, 300)}`), { code: 'meta_error', created: { ...ids } });
    ids[call.key] = String(json.id);
  }
  return ids;
}

export const LEAD_FIELDS = ['FULL_NAME', 'EMAIL', 'PHONE', 'CITY', 'ZIP', 'STREET_ADDRESS', 'COMPANY_NAME', 'JOB_TITLE'];

/** Instant-form spec -> the leadgen_forms body. Needs a privacy policy link (Meta requires it) and at least one question. */
export function validateLeadForm(input = {}) {
  const errors = [];
  const name = txt(input.name, 120);
  if (!name) errors.push('Name the form.');
  const questions = [].concat(input.questions || []).map((q) => String(q).toUpperCase()).filter((q) => LEAD_FIELDS.includes(q));
  if (!questions.length) errors.push(`Pick at least one question (${LEAD_FIELDS.join(', ')}).`);
  const policy = txt(input.privacy_url, 1000);
  if (!/^https:\/\/\S+$/i.test(policy)) errors.push('A https privacy policy link is required.');
  const follow = txt(input.follow_up_url, 1000);
  if (follow && !/^https:\/\/\S+$/i.test(follow)) errors.push('The thank-you link must be a https address.');
  const spec = { name, questions: [...new Set(questions)].map((type) => ({ type })), privacy_policy: { url: policy, link_text: txt(input.privacy_text, 70) || 'Privacy policy' }, ...(follow ? { follow_up_action_url: follow } : {}), locale: 'en_US' };
  return { spec, errors };
}

