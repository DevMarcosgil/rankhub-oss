// src/simple/dictionary.js — plain words for every finding. The engines keep their keys; Simple mode shows these.
// Spec 2026-10-04-simple-mode §3.4. The test enforces coverage, so a new rule cannot ship without words.
import { RULES } from '../engines/rules.js';
import { CHECKS, FIXES } from '../harvest/gbp-audit.js';
import { EXTRA_PLAIN } from './dictionary-extra.js'; // lane S1 rules

// Overrides and the three fields the engines do not carry. Keys: crawl rule ids and GBP check keys.
// Crawl rules carry their own plain `fix`: the engine text (301, canonical, JSON-LD ...) stays in Advanced mode.
export const EXTRA = {
  ...EXTRA_PLAIN,
  // crawl rules
  http_error:              { what: 'Some pages are broken (error page)', fix: 'Bring the page back, or send visitors to the closest working page and update your links to it.', effort: '1 hour', impact: 'high', doer: 'web' },
  fetch_failed:            { what: 'Some pages could not be opened at all', fix: 'Ask your web person to check that the site and its address are up, then check again.', effort: 'ask a pro', impact: 'high', doer: 'web' },
  redirect_chain:          { what: 'Some links bounce through several redirects', fix: 'Make the old address send visitors straight to the final page in one step.', effort: '1 hour', impact: 'low', doer: 'web' },
  redirect_to_error:       { what: 'A redirect lands on a broken page', fix: 'Point the forward at a working page, or remove it.', effort: '1 hour', impact: 'medium', doer: 'web' },
  redirect_loop:           { what: 'A redirect goes in circles', fix: 'Ask your web person to stop the address forwarding back to itself.', effort: 'ask a pro', impact: 'high', doer: 'web' },
  title_missing:           { what: 'Pages have no title', fix: 'Give each page its own short title, about 20 to 60 letters, that says what it is about.', effort: '10 min', impact: 'high', doer: 'owner' },
  title_duplicate:         { what: 'Pages share the same title', fix: 'Give every page its own title, naming what only that page covers.', effort: '10 min', impact: 'medium', doer: 'owner' },
  title_long:              { what: 'Titles are too long to show in Google', fix: 'Shorten the title to about 60 letters and put the main words first.', effort: '10 min', impact: 'low', doer: 'owner' },
  title_short:             { what: 'Titles are too short to say what the page is', fix: 'Add what the page covers and your town or business name.', effort: '10 min', impact: 'low', doer: 'owner' },
  description_missing:     { what: 'Pages have no description for Google', fix: 'Write one or two sentences (about 70 to 160 letters) that make people want to click.', effort: '10 min', impact: 'medium', doer: 'owner' },
  description_duplicate:   { what: 'Pages share the same description', fix: 'Write a different description for each page.', effort: '10 min', impact: 'medium', doer: 'owner' },
  description_long:        { what: 'Descriptions are too long', fix: 'Shorten the description to about 160 letters.', effort: '10 min', impact: 'low', doer: 'owner' },
  h1_missing:              { what: 'Pages have no main heading', fix: 'Add one main heading at the top that says what the page is about.', effort: '10 min', impact: 'medium', doer: 'owner' },
  h1_multiple:             { what: 'Pages have more than one main heading', fix: 'Keep one main heading and make the others smaller sub-headings.', effort: '10 min', impact: 'low', doer: 'owner' },
  thin_content:            { what: 'Pages have very little text', fix: 'Add helpful text, or fold the page into a fuller one.', effort: '1 hour', impact: 'medium', doer: 'owner' },
  slow_ttfb:               { what: 'Pages are slow to start loading', fix: 'Ask your web person or host about speeding up the server, for example with caching or a better plan.', effort: '1 hour', impact: 'high', doer: 'web' },
  page_too_large:          { what: 'Pages are too heavy to load fast', fix: 'Ask your web person to make the page lighter so it loads faster.', effort: '1 hour', impact: 'medium', doer: 'web' },
  noindex:                 { what: 'Pages tell Google not to list them', fix: 'If the page should show up in Google, ask your web person to remove the "do not list" setting.', effort: '10 min', impact: 'high', doer: 'web' },
  canonical_missing:       { what: 'Pages do not say which address is the real one', fix: 'Ask your web person to mark each page as the main copy of itself.', effort: '1 hour', impact: 'low', doer: 'web' },
  canonical_other:         { what: 'Pages point Google to a different address', fix: 'Check that the page Google is pointed to is the one you want to show up.', effort: '1 hour', impact: 'medium', doer: 'web' },
  broken_internal_link:    { what: 'Links on your site go to broken pages', fix: 'Fix the link or take it out.', effort: '1 hour', impact: 'medium', doer: 'owner' },
  orphan_page:             { what: 'Pages nothing links to', fix: 'Link to it from a related page or from the menu.', effort: '1 hour', impact: 'low', doer: 'owner' },
  img_alt_missing:         { what: 'Photos have no description for Google', fix: 'Add a few words describing each photo; decorative images can stay blank.', effort: '1 hour', impact: 'low', doer: 'owner' },
  http_links:              { what: 'Links point to the insecure version of pages', fix: 'Change your links so they use the secure (padlock) address.', effort: '1 hour', impact: 'low', doer: 'web' },
  mixed_content:           { what: 'Secure pages load insecure files', fix: 'Ask your web person to load every image and file over the secure (padlock) address.', effort: '1 hour', impact: 'medium', doer: 'web' },
  hsts_missing:            { what: 'Your site can be opened over an unprotected connection the first time', fix: 'Ask your web person to make browsers always use the secure (padlock) address.', effort: '10 min', impact: 'low', doer: 'web' },
  tls_expiring:            { what: 'The security certificate is about to expire', fix: 'Renew the security certificate now and turn on automatic renewal with your host.', effort: '10 min', impact: 'high', doer: 'web' },
  tls_problem:             { what: 'The security certificate has a problem', fix: 'Ask your web person or host to renew the security certificate for your site.', effort: 'ask a pro', impact: 'high', doer: 'web' },
  viewport_missing:        { what: 'Pages are not set up for phones', fix: 'Ask your web person to add the standard phone setting to every page.', effort: '10 min', impact: 'high', doer: 'web' },
  lang_missing:            { what: 'Pages do not say what language they are in', fix: 'Ask your web person to mark the pages as English (or their language).', effort: '10 min', impact: 'low', doer: 'web' },
  hreflang_invalid:        { what: 'Language tags are wrong', fix: 'Ask your web person to fix the language tags on the pages.', effort: 'ask a pro', impact: 'low', doer: 'web' },
  hreflang_no_return:      { what: 'Language tags do not match up', fix: 'Ask your web person to make the language tags point to each other both ways.', effort: 'ask a pro', impact: 'low', doer: 'web' },
  jsonld_invalid:          { what: 'The business details code is broken', fix: 'Ask your web person to fix the business details code; Google\'s free Rich Results Test shows the error.', effort: 'ask a pro', impact: 'medium', doer: 'web' },
  jsonld_unknown_type:     { what: 'The business details code uses an unknown type', fix: 'Ask your web person to use a business type Google knows, like RoofingContractor or LocalBusiness.', effort: 'ask a pro', impact: 'low', doer: 'web' },
  structured_data_missing: { what: 'Pages carry no business details code', fix: 'Ask your web person to add business details code (name, address, phone, services) to your pages.', effort: '1 hour', impact: 'medium', doer: 'web' },
  robots_missing:          { what: 'The site has no robots file', fix: 'Ask your web person to add the standard robots file and list your sitemap in it.', effort: '10 min', impact: 'low', doer: 'web' },
  sitemap_missing:         { what: 'The site has no sitemap', fix: 'Ask your web person to publish a sitemap (a list of your pages for Google).', effort: '10 min', impact: 'medium', doer: 'web' },
  // GBP and site checks (keys from src/harvest/gbp-audit.js CHECKS)
  'gbp.claimed':               { what: 'Your Google profile is not claimed by you', why: 'Only a profile you control can be edited, and Google trusts claimed profiles more.', effort: 'ask a pro', impact: 'high', doer: 'owner' },
  'gbp.category':              { what: 'Your Google profile has no main category', why: 'The main category is the biggest signal Google uses to decide which searches your business shows up for.', effort: '10 min', impact: 'high', doer: 'owner' },
  'gbp.additional_categories': { what: 'Your Google profile has no extra categories', why: 'Extra categories let you appear for the other services you offer, not just your main one.', effort: '10 min', impact: 'medium', doer: 'owner' },
  'gbp.contact_hours':         { what: 'Your Google profile is missing phone, website or hours', why: 'Google shows phone, website and hours to searchers, and a profile missing them looks unfinished and gets fewer calls.', effort: '10 min', impact: 'high', doer: 'owner' },
  'gbp.description':           { what: 'Your Google profile description needs work', why: 'The description tells Google and customers what you do and where, in your own words.', effort: '10 min', impact: 'medium', doer: 'rankhub' },
  'gbp.services_count':        { what: 'Your Google profile lists too few services', why: 'Each service you list is another search your profile can match.', effort: '10 min', impact: 'high', doer: 'rankhub' },
  'gbp.services_described':    { what: 'Your services have no descriptions on Google', why: 'A short description under each service helps Google match you to the right searches and helps customers choose you.', effort: '1 hour', impact: 'medium', doer: 'rankhub' },
  'gbp.attributes':            { what: 'Your Google profile has no details like wheelchair access or free quotes', why: 'Details like wheelchair access or free quotes help customers pick you and match more specific searches.', effort: '10 min', impact: 'low', doer: 'owner' },
  'gbp.posts_30d':             { what: 'You have not posted on Google lately', why: 'Regular posts show Google the business is active, and customers see fresh news and offers.', effort: '10 min', impact: 'high', doer: 'rankhub' },
  'gbp.photos':                { what: 'Your Google profile needs more photos', why: 'Customers pick businesses with real photos, and profiles with more photos get more calls and visits.', effort: '10 min', impact: 'high', doer: 'owner' },
  'gbp.review_velocity':       { what: 'You are not getting new reviews fast enough', why: 'A steady stream of new reviews tells Google and customers you are busy and trusted right now.', effort: '1 hour', impact: 'high', doer: 'owner' },
  'gbp.rating':                { what: 'Your Google star rating is low', why: 'Customers skip businesses with a low star rating, and Google shows higher-rated ones first.', effort: 'ask a pro', impact: 'high', doer: 'owner' },
  'gbp.owner_replies':         { what: 'Reviews are going unanswered', why: 'Replying to reviews shows customers and Google that you care, and it lifts how trusted the profile looks.', effort: '10 min', impact: 'medium', doer: 'rankhub' },
  'gbp.review_language':       { what: 'Reviews rarely mention your service or town', why: 'When reviews name your service and town, Google learns what you are known for and where.', effort: '1 hour', impact: 'medium', doer: 'owner' },
  'gbp.review_burst':          { what: 'Your reviews arrived in one sudden burst', why: 'A sudden pile of reviews in a few days looks fake to Google and can get them removed.', effort: 'ask a pro', impact: 'low', doer: 'owner' },
  'gbp.citations_consistent':  { what: 'Your other listings do not all match your Google profile', why: 'A listing that uses your business name with a different phone or website teaches Google and the AI answers the wrong details.', effort: '1 hour', impact: 'high', doer: 'owner' },
  'gbp.no_duplicates':         { what: 'Another listing uses your name with different details', why: 'A second listing with your name and a different phone or website splits your reviews and sends customers to the wrong place.', effort: '1 hour', impact: 'high', doer: 'owner' },
  'gbp.local_pack':            { what: 'Your place in the local pack is only a single snapshot', why: 'One search from one point is not the map. The 5 by 5 grid in Map Rank is the measure of where you rank.', effort: '10 min', impact: 'high', doer: 'rankhub' },
  'gbp.solv_trend':            { what: 'Your local top 3 has not been compared with the last audit', why: 'The change since the last audit is what shows whether the profile work moved you into the local top 3. One snapshot cannot show a trend.', effort: '1 hour', impact: 'medium', doer: 'owner' },
  'gbp.competitor_board':      { what: 'The local pack shows who is ahead of you', why: 'The businesses in the local top 3, and how many more reviews the leader has, are the gap this check names.', effort: '1 hour', impact: 'medium', doer: 'owner' },
  'gbp.llm_visibility':        { what: 'AI answers are not naming your business', why: 'When an AI answer cites or names a business for your kind of work, that is the business customers call.', effort: '1 hour', impact: 'high', doer: 'owner' },
  'gbp.qa_count':              { what: 'Your Google profile has no questions and answers', why: 'Questions and answers on your profile answer customers up front and add words Google can match to searches.', effort: '10 min', impact: 'low', doer: 'rankhub' },
  'gbp.booking_link':          { what: 'Your Google profile has no booking or quote link', why: 'A booking or quote link lets a customer act right from Google instead of leaving to search again.', effort: '10 min', impact: 'medium', doer: 'owner' },
  'site.nap':                  { what: 'Your website and Google profile do not match', why: 'Google compares your name, address and phone on your website with your profile, and a mismatch makes it trust both less.', effort: '1 hour', impact: 'high', doer: 'web' },
  'site.schema':               { what: 'Your website does not carry your business details for Google', why: 'Business details code on your website tells Google exactly who you are and where, so it can connect the site to your profile.', effort: '1 hour', impact: 'medium', doer: 'web' },
  'gbp.description_limit':     { what: 'Your Google description breaks a Google rule', why: 'Google has a length limit and rules on what a description can say, and breaking them can get the text cut or rejected.', effort: '10 min', impact: 'medium', doer: 'rankhub' },
  'gbp.categories_few':        { what: 'Your Google profile has too few categories', why: 'Too few categories means missed searches, because each category is a set of searches you can appear for.', effort: '10 min', impact: 'low', doer: 'owner' },
  'gbp.name_clean':            { what: 'Your Google business name has extra words in it', why: 'Google requires your real business name, and stuffing extra words in it can get the profile suspended.', effort: '10 min', impact: 'medium', doer: 'owner' },
  'gbp.services_clean':        { what: 'Your Google services list has filler in it', why: 'Filler or keyword-stuffed services look spammy to Google and do not help customers.', effort: '10 min', impact: 'low', doer: 'rankhub' },
  'site.link_ok':              { what: 'The website link on your Google profile does not work', why: 'A dead website link sends customers to an error page and tells Google your profile is out of date.', effort: '10 min', impact: 'high', doer: 'owner' },
};

const RULE_BY_ID = new Map(RULES.map((r) => [r.id, r]));
const FALLBACK = { effort: 'ask a pro', impact: 'low', doer: 'owner' };

export function words(key) {
  const k = String(key || '');
  const rule = RULE_BY_ID.get(k);
  const extra = EXTRA[k] || {};
  const gbp = k.startsWith('gbp.') || k.startsWith('site.');
  return {
    key: k,
    what: extra.what || rule?.title || k,
    why: extra.why || rule?.why || (gbp ? 'Google ranks complete, active profiles higher in the map results.' : ''),
    fix: extra.fix || rule?.fix || (gbp ? FIXES[k] || '' : ''),
    effort: extra.effort || FALLBACK.effort,
    impact: extra.impact || FALLBACK.impact,
    doer: extra.doer || FALLBACK.doer,
  };
}

// Keys the engines know that EXTRA does not: the test asserts this is empty.
export function coverage() {
  const need = [...RULES.map((r) => r.id), ...Object.keys(CHECKS)];
  return need.filter((k) => !EXTRA[k]);
}
