// Pure rules for Reputation's AI replies, summaries, drip mode, listings plan and testimonial collectors (GHL parity wave 2,
// lane 18). No database, no clock, no network: unit-tested on their own. src/crm/review-ai.js uses them.

export class RuleError extends Error { constructor(statusCode, message) { super(message); this.statusCode = statusCode; this.crm = true; } }
const fail = (status, message) => { throw new RuleError(status, message); };
const text = (v, { max, min = 0, label }) => {
  if (v != null && typeof v !== 'string' && typeof v !== 'number') fail(400, `${label} must be text`);
  const s = String(v ?? '').replace(/[ \t]+/g, ' ').trim();
  if (s.length < min) fail(400, `${label} is required`);
  if (s.length > max) fail(400, `${label} is too long`);
  return s;
};
const whole = (v, lo, hi, label) => { const n = Number(v); if (v === '' || v == null || !Number.isInteger(n) || n < lo || n > hi) fail(400, `${label} must be a whole number from ${lo} to ${hi}`); return n; };
const flag = (v, fallback) => (v === undefined ? fallback : ['1', 'true', 'on', true, 1].includes(v));

// ---------- agents ----------
export const TONES = ['warm', 'professional', 'friendly', 'brief', 'apologetic'];
export function normalizeAgent(input, existing = null) {
  const has = (k) => input[k] !== undefined;
  const tone = has('tone') ? String(input.tone) : (existing?.tone ?? 'warm');
  if (!TONES.includes(tone)) fail(400, `Tone is one of ${TONES.join(', ')}`);
  const out = {
    name: has('name') || !existing ? text(input.name, { max: 80, min: 1, label: 'Agent name' }) : existing.name,
    tone,
    instructions: has('instructions') ? text(input.instructions, { max: 1500, label: 'Instructions' }) : (existing?.instructions ?? ''),
    active: flag(input.active, existing ? !!existing.active : true),
    drip_enabled: flag(input.drip_enabled, existing ? !!existing.drip_enabled : false),
    drip_min_age_days: has('drip_min_age_days') ? whole(input.drip_min_age_days, 1, 730, 'Review age') : Number(existing?.drip_min_age_days ?? 30),
    drip_per_day: has('drip_per_day') ? whole(input.drip_per_day, 1, 20, 'Replies a day') : Number(existing?.drip_per_day ?? 3),
    drip_start_hour: has('drip_start_hour') ? whole(input.drip_start_hour, 0, 23, 'Start hour') : Number(existing?.drip_start_hour ?? 9),
    drip_end_hour: has('drip_end_hour') ? whole(input.drip_end_hour, 1, 24, 'End hour') : Number(existing?.drip_end_hour ?? 17),
  };
  if (out.drip_end_hour <= out.drip_start_hour) fail(400, 'The last hour must be after the first');
  return out;
}
// Only a business brand rule set keeps replies clean; the model also gets BRAND_RULES from src/integrations/claude.js.
export function replyPrompt({ agent, review, business = '' }) {
  const first = String(review.author || '').trim().split(/\s+/)[0] || 'there';
  const system = [
    `You write a reply to a customer review for ${business || 'a local home-services business'}.`,
    `Tone: ${agent.tone}.`, agent.instructions ? `Owner instructions: ${agent.instructions}` : '',
    'Write 2 to 4 sentences. Thank the reviewer by first name. Use only what the review says; never invent details about the job, prices, dates, people or promises.',
    review.rating <= 3 ? 'The review is negative: acknowledge the concern plainly, do not argue or make excuses, and invite them to contact the business to make it right.' : '',
    'Return only the reply text, no quotation marks, no subject line, no signature block.',
  ].filter(Boolean).join('\n');
  const user = `Reviewer first name: ${first}\nRating: ${review.rating} of 5\nReview: ${String(review.body || '(no text)').slice(0, 2000)}`;
  return { system, user };
}
export function summaryPrompt(reviews) {
  const system = ['Summarize customer reviews for the business owner.', 'Write 3 to 5 sentences: what customers praise most, what they criticize if anything, and the overall feel.',
    'Use only the review text below. Do not invent numbers, quotes, names or events. If there are few reviews, say so.', 'Return only the summary text.'].join('\n');
  const user = reviews.map((r, i) => `${i + 1}. ${r.rating}/5: ${String(r.body || '(no text)').replace(/\s+/g, ' ').slice(0, 500)}`).join('\n');
  return { system, user };
}
export function cleanOutput(t, max = 2000) {
  const s = String(t ?? '').replace(/^```[a-z]*\n?|```$/gim, '').trim().replace(/^["\u201c]|["\u201d]$/g, '').trim();
  if (!s) fail(502, 'The AI returned nothing. Try again.');
  return s.slice(0, max);
}

// ---------- drip mode ----------
export const inDripWindow = (hour, start, end) => hour >= start && hour < end;
// reviews: [{ id, rating, body, reviewed_ms, spam, hasReply }]. Eligible: real, no reply yet, old enough. Oldest first, at most `remaining`.
export function dripPicks(reviews, { nowMs, minAgeDays, remaining }) {
  if (remaining <= 0) return [];
  const cutoff = nowMs - minAgeDays * 86400000;
  return reviews.filter((r) => !r.spam && !r.hasReply && r.reviewed_ms <= cutoff).sort((a, b) => a.reviewed_ms - b.reviewed_ms || a.id - b.id).slice(0, remaining);
}

// ---------- listings plan ----------
export const ENGINES = ['yext', 'uberall'];
export const CADENCES = ['off', 'weekly', 'monthly'];
export function centsFrom(v) {
  if (v == null || v === '') return null;
  const raw = String(v).trim().replace(/^\$/, '');
  if (!/^(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/.test(raw)) fail(400, 'Price must be a dollar amount like 49 or 49.99');
  const c = Math.round(Number(raw.replace(/,/g, '')) * 100);
  if (c > 100000000) fail(400, 'Price is too large');
  return c;
}
export function normalizeListingSettings(input, existing = null) {
  const has = (k) => input[k] !== undefined;
  const engine = has('engine') ? String(input.engine) : (existing?.engine ?? 'yext');
  if (!ENGINES.includes(engine)) fail(400, 'Choose Yext or Uberall');
  const cadence = has('recap_cadence') ? String(input.recap_cadence) : (existing?.recap_cadence ?? 'off');
  if (!CADENCES.includes(cadence)) fail(400, 'Choose off, weekly or monthly');
  const email = has('recap_email') ? String(input.recap_email ?? '').trim().toLowerCase() : (existing?.recap_email ?? '');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Enter a valid email for the recap');
  if (cadence !== 'off' && !email) fail(400, 'Enter who gets the recap');
  return { engine, resale_price_cents: has('resale_price') ? centsFrom(input.resale_price) : (existing?.resale_price_cents == null ? null : Number(existing.resale_price_cents)), recap_cadence: cadence, recap_email: email };
}
// rows: [{ site, views, clicks, completeness }] from the listings engine. CTR is clicks over views, never guessed when views are 0.
export function recapTable(rows) {
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const out = rows.map((r) => ({ site: String(r.site), views: n(r.views), clicks: n(r.clicks), ctr: n(r.views) > 0 ? Math.round((n(r.clicks) / n(r.views)) * 1000) / 10 : null, completeness: r.completeness == null ? null : Math.max(0, Math.min(100, Math.round(n(r.completeness)))) }));
  const views = out.reduce((t, r) => t + r.views, 0); const clicks = out.reduce((t, r) => t + r.clicks, 0);
  const comp = out.filter((r) => r.completeness != null);
  return { rows: out, totals: { views, clicks, ctr: views > 0 ? Math.round((clicks / views) * 1000) / 10 : null, completeness: comp.length ? Math.round(comp.reduce((t, r) => t + r.completeness, 0) / comp.length) : null } };
}

// ---------- testimonials ----------
export function normalizeCollector(input, existing = null) {
  const has = (k) => input[k] !== undefined;
  return { title: has('title') || !existing ? text(input.title, { max: 120, min: 1, label: 'Title' }) : existing.title, prompt: has('prompt') ? text(input.prompt, { max: 500, label: 'Prompt' }) : (existing?.prompt ?? ''), active: flag(input.active, existing ? !!existing.active : true),
    // D-A5-063 (Batch S): the page's welcome and thank-you text. Kept on the collector so each link speaks in its own words.
    welcome_text: has('welcome_text') ? text(input.welcome_text, { max: 1000, label: 'Welcome text' }) : (existing?.welcome_text ?? ''), thanks_text: has('thanks_text') ? text(input.thanks_text, { max: 1000, label: 'Thank-you text' }) : (existing?.thanks_text ?? '') };
}
export function normalizeTestimonial(input) {
  const name = text(input.name, { max: 160, min: 1, label: 'Your name' });
  const email = String(input.email ?? '').trim().toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Enter a valid email');
  let url = String(input.video_url ?? '').trim();
  if (url) { if (url.length > 500 || !/^https:\/\/[^\s]+$/i.test(url)) fail(400, 'The video link must start with https://'); }
  const story = text(input.story, { max: 4000, label: 'Your story' });
  // D-A5-063/064 (Batch S): a recorded/uploaded media file counts as the video, and the marketing-consent tick is kept.
  const media_id = Number.isInteger(Number(input.media_id)) && Number(input.media_id) > 0 ? Number(input.media_id) : null;
  if (!url && !story && !media_id) fail(400, 'Add a link to your video or write a few lines');
  return { name, email, video_url: url, story, media_id, consent: input.consent === true || input.consent === 1 || input.consent === '1' || input.consent === 'on' };
}
export const TESTIMONIAL_STATUSES = ['pending', 'approved', 'hidden'];
