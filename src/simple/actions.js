// src/simple/actions.js — "Do this week": at most five cards, biggest impact first. Spec 2026-10-04-simple-mode §5.
// Pure: the route gathers the inputs (src/simple/home.js); nothing here reads the database or prints a price.
import { words } from './dictionary.js';
import { bestPosition } from './score.js';

const DAY = 86400000;
// "Do it for me" targets for the GBP checks RankHub can draft. Keys are the real CHECKS keys of
// src/harvest/gbp-audit.js (the plan's gbp.posts / gbp.reply_rate do not exist there).
const GBP_CTA = {
  'gbp.description': '/local/gbp-description', 'gbp.description_limit': '/local/gbp-description',
  'gbp.posts_30d': '/local/gbp-agent', 'gbp.services_count': '/local/gbp-agent', 'gbp.services_described': '/local/gbp-agent',
  'gbp.services_clean': '/local/gbp-agent', 'gbp.qa_count': '/local/gbp-agent', 'gbp.owner_replies': '/local/reviews',
};
const IMPACT_RANK = { high: 3, medium: 2, low: 1 };

function serviceTown(keyword, services, towns) {
  const k = String(keyword || '').toLowerCase();
  const s = services.find((x) => k.includes(String(x).toLowerCase()));
  const t = towns.find((x) => k.includes(String(x).toLowerCase()));
  return s && t ? { service: s, town: t } : null;
}
function pageCovers(pages, service, town) {
  const s = String(service).toLowerCase();
  const t = String(town).toLowerCase();
  const slug = (x) => x.replace(/\s+/g, '-');
  return pages.some((p) => {
    const txt = `${p.title || ''} ${p.h1 || ''} ${p.url || ''}`.toLowerCase();
    return (txt.includes(s) || txt.includes(slug(s))) && (txt.includes(t) || txt.includes(slug(t)));
  });
}
// "29 pages are slow to start loading" / "1 page is slow to start loading" from the dictionary's "Pages are ...".
function countTitle(what, n) {
  if (!n) return what;
  const lower = what.charAt(0).toLowerCase() + what.slice(1);
  if (n === 1) {
    if (/^(some )?pages are\b/.test(lower)) return `1 ${lower.replace(/^(some )?pages are\b/, 'page is')}`;
    if (/^pages\b/.test(lower)) return `1 ${lower.replace(/^pages\b/, 'page')}`;
    return `${what} (1 page)`;
  }
  return /^pages\b/.test(lower) ? `${n} ${lower}` : `${what} (${n} pages)`;
}

export function buildCards(input, { now = Date.now(), max = 5 } = {}) {
  const { gbpFailing = [], rankRows = [], ourPages = [], crawlIssues = [], ourReviews = null, rivalReviews = [], localLinks = { ours: [], theirs: [] }, skipped = [], done = [], services = [], towns = [] } = input || {};
  const out = [];
  const seen = new Set();
  const push = (c) => { if (!seen.has(c.key)) { seen.add(c.key); out.push(c); } };
  // 1. Failing GBP checks, biggest point loss first.
  [...gbpFailing].sort((a, b) => (Number(b.points) - Number(b.earned)) - (Number(a.points) - Number(a.earned))).forEach((f) => {
    const w = words(f.check);
    const href = GBP_CTA[f.check];
    push({
      key: `gbp:${f.check}`, kind: 'gbp', title: w.what, why: w.why || 'Your Google profile is what shows in the map results.', how: w.fix,
      effort: w.effort, impact: w.impact, doer: w.doer, cta: href ? { label: w.doer === 'rankhub' ? 'Do it for me' : 'Open', href } : null,
      priority: 100 + (Number(f.points) - Number(f.earned)),
    });
  });
  // 2. Keywords at 4-10 with no page on our site that names the service and the town.
  for (const r of rankRows) {
    const b = bestPosition(r);
    if (b == null || b < 4 || b > 10) continue;
    const st = serviceTown(r.keyword, services, towns);
    if (!st || pageCovers(ourPages, st.service, st.town)) continue;
    push({
      key: `page:${r.keyword}`, kind: 'page', title: `Write a page for ${st.service} in ${st.town}`,
      why: `You are #${b} for "${r.keyword}" and no page on your site is about exactly that.`,
      how: 'A page whose title, heading and first paragraph say the service and the town, with photos from a local job.',
      effort: '1 hour', impact: 'high', doer: 'rankhub',
      cta: { label: 'Draft a brief', href: `/content/brief-generator?keyword=${encodeURIComponent(r.keyword)}${r.location_code ? `&location=${r.location_code}` : ''}` },
      priority: 80 - b,
    });
  }
  // 3. Crawl issues the dictionary rates high impact.
  for (const i of crawlIssues) {
    const w = words(i.rule_id);
    if (w.impact !== 'high') continue;
    const n = Number(i.affected || 0);
    push({
      key: `issue:${i.rule_id}`, kind: 'issue', title: countTitle(w.what, n), why: w.why, how: w.fix, effort: w.effort, impact: w.impact, doer: w.doer,
      cta: i.source_url ? { label: 'See a page', href: i.source_url } : null, priority: 60 + Math.min(10, n),
    });
  }
  // 4. Review gap: a rival with at least twice our Google reviews (never when our own count is unknown).
  const bigRival = rivalReviews.filter((r) => Number(r.reviews_count) > 0).sort((a, b) => Number(b.reviews_count) - Number(a.reviews_count))[0];
  if (ourReviews != null && bigRival && Number(bigRival.reviews_count) >= 2 * Number(ourReviews)) {
    push({
      key: 'reviews:gap', kind: 'reviews', title: 'Ask your last 10 paid customers for a review',
      why: `${bigRival.name} has ${bigRival.reviews_count} Google reviews; you have ${ourReviews}. Reviews are the biggest map-ranking signal you control.`,
      how: 'Text each customer your review link the day the job is paid. Reply to every review within two days.',
      effort: '10 min', impact: 'high', doer: 'owner', cta: { label: 'Get your review link', href: '/local/review-link' }, priority: 50,
    });
  }
  // 5. Local links a rival has and we do not.
  const ours = new Set((localLinks?.ours || []).map((d) => String(d).toLowerCase()));
  for (const l of localLinks?.theirs || []) {
    if (!l?.domain || ours.has(String(l.domain).toLowerCase())) continue;
    push({
      key: `link:${l.domain}`, kind: 'link', title: `Ask ${l.domain} to list you`,
      why: `${l.rival} is listed there; a local link tells Google you are a real business in town.`,
      how: 'Email or call them and ask for the same listing. Chambers, suppliers and associations usually say yes to members.',
      effort: '10 min', impact: 'medium', doer: 'owner', cta: l.url ? { label: 'Open their page', href: l.url } : null, priority: 40,
    });
  }
  const doneSet = new Set(done);
  const recentlySkipped = new Set(skipped.filter((s) => now - Date.parse(s.skipped_at) < 30 * DAY).map((s) => s.key));
  return out.filter((c) => !doneSet.has(c.key) && !recentlySkipped.has(c.key))
    .sort((a, b) => b.priority - a.priority || (IMPACT_RANK[b.impact] || 0) - (IMPACT_RANK[a.impact] || 0))
    .slice(0, max);
}
