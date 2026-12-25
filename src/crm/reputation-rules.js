// Pure rules for the Reputation lane (GHL parity lane 5, 2026-10-19). No database, no network.
//   review links    several review sites in one request, balanced across platforms
//   spam            a plain rule-based classifier (no AI, no provider): flags a review, never deletes it
//   negative        which ratings need a personal response
//   widget options  layouts and filters, with the public (embed-time) overrides clamped so a visitor can narrow what the
//                   owner chose but never widen it
// Unit-tested in test/crm.reputation-lane5.pure.test.js.

export const BALANCE_MODES = ['single', 'rotate', 'fewest_reviews'];
export const WIDGET_LAYOUTS = ['list', 'grid', 'carousel', 'badge', 'wall', 'summary']; // wave 2 lane 18: wall (masonry columns) and summary (badge plus the AI summary)
export const WIDGET_SOURCES = ['manual', 'csv', 'google', 'facebook', 'yelp', 'other'];
export const MAX_LINKS = 5;

const hostSource = (host) => (/(^|\.)(google\.|g\.page|goo\.gl|maps\.app)/.test(host) || host === 'g.page' ? 'google'
  : /(^|\.)(facebook\.com|fb\.com|fb\.me)$/.test(host) ? 'facebook'
    : /(^|\.)yelp\.com$/.test(host) ? 'yelp' : 'other');

// "Label | https://link" per line (the label is optional). Returns { links, error }. https/http only.
export function parseLinks(text) {
  const links = []; const seen = new Set();
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const bar = line.lastIndexOf('|');
    const label = (bar >= 0 ? line.slice(0, bar) : '').trim().slice(0, 40);
    const urlText = (bar >= 0 ? line.slice(bar + 1) : line).trim();
    let u;
    try { u = new URL(urlText); if (!['http:', 'https:'].includes(u.protocol)) throw new Error(); } catch { return { links: [], error: `"${line.slice(0, 60)}" is not a full web address` }; }
    const url = u.toString().slice(0, 1000);
    if (seen.has(url)) continue;
    seen.add(url);
    const source = hostSource(u.hostname.toLowerCase());
    links.push({ key: `l${links.length + 1}`, label: label || (source === 'other' ? u.hostname.replace(/^www\./, '') : source[0].toUpperCase() + source.slice(1)), url, source });
    if (links.length > MAX_LINKS) return { links: [], error: `Use up to ${MAX_LINKS} review links` };
  }
  return { links, error: '' };
}
export const linksToText = (links) => (links || []).map((l) => `${l.label} | ${l.url}`).join('\n');
export function readLinks(json) {
  try { const a = JSON.parse(json || '[]'); return Array.isArray(a) ? a.filter((l) => l && typeof l.url === 'string' && typeof l.key === 'string').slice(0, MAX_LINKS) : []; } catch { return []; }
}

// Chooses the link for the next request. `assigned` = requests already given each link key (open or done);
// `reviews` = stored reviews per source. rotate: the link handed out least so far. fewest_reviews: the platform with the
// fewest reviews, ties broken by least handed out. single (or one link): the first link. Ties keep the listed order.
export function pickLink(links, mode, assigned = {}, reviews = {}) {
  if (!links?.length) return null;
  if (mode === 'single' || links.length === 1) return links[0];
  const used = (l) => Number(assigned[l.key] || 0);
  const have = (l) => Number(reviews[l.source] || 0);
  const score = mode === 'fewest_reviews' ? (l) => [have(l), used(l)] : (l) => [used(l), 0];
  return [...links].sort((a, b) => { const x = score(a); const y = score(b); return x[0] - y[0] || x[1] - y[1]; })[0];
}
export const linkListText = (links) => (links || []).map((l) => `${l.label}: ${l.url}`).join('\n');

// ---------- spam ----------
const PROMO = /\b(click here|buy now|free money|crypto|bitcoin|forex|casino|viagra|loan offer|seo services|guaranteed (?:rank|traffic)|work from home|whatsapp me|telegram|dm me|promo code|limited offer|visit my (?:site|website|profile))\b/i;
// Returns { spam, reason }. Rule-based and deliberately conservative: it only flags what a person would call junk, and
// an owner can clear any flag. `sameBodyOtherAuthor` = this exact text is already stored under another reviewer.
export function classifySpam({ body = '', rating = 5, sameBodyOtherAuthor = false } = {}) {
  const t = String(body);
  if (/(https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|net|org|biz|info|xyz|top|ru|cn)\b\/?)/i.test(t)) return { spam: true, reason: 'contains a web address' };
  if ((t.match(/\+?\d[\d\s().-]{8,}\d/g) || []).some((m) => m.replace(/\D/g, '').length >= 10 && !/^\d{4}-\d{2}-\d{2}$/.test(m.trim()))) return { spam: true, reason: 'contains a phone number' };
  if (/[\w.+-]+@[\w-]+\.[a-z]{2,}/i.test(t)) return { spam: true, reason: 'contains an email address' };
  if (PROMO.test(t)) return { spam: true, reason: 'reads like an advertisement' };
  if (/(.)\1{11,}/.test(t)) return { spam: true, reason: 'repeated characters' };
  const letters = t.replace(/[^A-Za-z]/g, '');
  if (letters.length >= 30 && letters.replace(/[^A-Z]/g, '').length / letters.length > 0.8) return { spam: true, reason: 'all capital letters' };
  if (sameBodyOtherAuthor && t.trim().length >= 20) return { spam: true, reason: 'same text posted by another reviewer' };
  void rating;
  return { spam: false, reason: '' };
}

export const isNegative = (rating, maxRating = 2) => Number(rating) >= 1 && Number(rating) <= Number(maxRating);

// ---------- widget options ----------
const clampInt = (v, lo, hi, d) => { const n = Number(v); return Number.isInteger(n) ? Math.min(hi, Math.max(lo, n)) : d; };
export const cleanSources = (v) => [...new Set((Array.isArray(v) ? v : String(v || '').split(',')).map((s) => String(s).trim().toLowerCase()).filter((s) => WIDGET_SOURCES.includes(s)))];
export function cleanWidgetSettings(i) {
  return {
    widget_layout: WIDGET_LAYOUTS.includes(i.widget_layout) ? i.widget_layout : 'list',
    widget_sources: cleanSources(i.widget_sources).join(','),
    widget_max: clampInt(i.widget_max, 1, 30, 12),
  };
}
// Public overrides (?layout=&source=&max=&min=): layout is free, the rest can only narrow the owner's setting.
export function widgetOptions(s, q = {}) {
  const ownerSources = cleanSources(s.widget_sources);
  const asked = cleanSources(q.source);
  const sources = asked.length ? (ownerSources.length ? asked.filter((x) => ownerSources.includes(x)) : asked) : ownerSources;
  return {
    layout: WIDGET_LAYOUTS.includes(q.layout) ? q.layout : (WIDGET_LAYOUTS.includes(s.widget_layout) ? s.widget_layout : 'list'),
    sources,
    sourcesNarrowedToNothing: asked.length > 0 && ownerSources.length > 0 && !sources.length,
    max: Math.min(clampInt(s.widget_max, 1, 30, 12), clampInt(q.max, 1, 30, 30)),
    min: Math.max(clampInt(s.widget_min_rating, 1, 5, 4), clampInt(q.min, 1, 5, 1)),
  };
}

// W7.3 D-A5-060: extra email templates for reminder drafts. Entered in one box with a line of `---` between templates;
// stored as a JSON array. At most 2 extra templates (the main email text is the first of three), each up to 5000 characters.
export const MAX_REMINDER_TEMPLATES = 2;
export function parseReminderTemplates(input) {
  const raw = Array.isArray(input) ? input : String(input ?? '').split(/\r?\n-{3,}[ \t]*\r?\n/);
  const out = raw.map((t) => String(t ?? '').trim()).filter(Boolean);
  if (out.length > MAX_REMINDER_TEMPLATES) return { error: `Use at most ${MAX_REMINDER_TEMPLATES} extra reminder templates` };
  if (out.some((t) => t.length > 5000)) return { error: 'Each reminder template is at most 5000 characters' };
  return { templates: out };
}
export function readReminderTemplates(stored) {
  if (!stored) return [];
  try { const v = JSON.parse(String(stored)); return Array.isArray(v) ? v.map(String).filter(Boolean).slice(0, MAX_REMINDER_TEMPLATES) : []; } catch { return []; }
}
export function reminderTemplatesText(list) { return (list || []).join('\n---\n'); }
// The main email text is sent first; reminder number n (1 = first reminder) takes the next template in the rotation.
export function pickEmailTemplate(mainText, extras, reminderNumber) {
  if (!extras?.length || !reminderNumber) return mainText;
  const list = [mainText, ...extras];
  return list[reminderNumber % list.length];
}
