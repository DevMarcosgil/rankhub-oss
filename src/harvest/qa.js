// prePublishQA(draft): the publish gate for every Social publish/schedule action.
// Pure and synchronous: rules and word lists come from the data packs (data/rules/*.json) and the
// known-true facts from data/facts.json. Anything that must know about OTHER posts (identical text,
// cadence) receives them in `ctx` so the gate stays testable without a database.
//
// draft = { channel, profile, text, mediaUrl, mediaType, audio, link, postType, offer:{title,start,end},
//           shareOf, html, verified:{claims:boolean}, via }
// ctx   = { siblings:[{channel, profile, text}], todayCounts:{channel:n}, facts, packs }
// Returns { ok, blocks:[{id,pack,rule,message,evidence}], warnings:[...], failing:[ids], released:[ids] }.
// Blocks are BLOCKS: exit 3 (nothing readable) is never a pass, so an empty draft is blocked.
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { loadPack } from './rules.js';

let factsCache = null;
// Licence entries are typed records { number, kind, label, domains } (BUG-006); a bare string is a number with no kind
// and no scope, which the gate still accepts as ours but no writer may state. licences = the numbers (gate);
// licenceRecords = the records (writers, through brand-voice.licencesFor).
export function licenceRecords(list) {
  return (Array.isArray(list) ? list : []).map((l) => (l && typeof l === 'object'
    ? { number: String(l.number ?? '').trim(), kind: l.kind ? String(l.kind).trim().toLowerCase() : null, label: l.label ? String(l.label).trim() : null, domains: (Array.isArray(l.domains) ? l.domains : []).map((d) => String(d).trim().toLowerCase().replace(/^www\./, '')).filter(Boolean) }
    : { number: String(l ?? '').trim(), kind: null, label: null, domains: [] })).filter((l) => l.number);
}
// Typed true statements a writer may make (FACT-KY): { kind, region, text }. kind matches the project's trade
// ('roofing'), region a two-letter state; a statement with no kind or region applies to every project.
export function statementRecords(list) {
  return (Array.isArray(list) ? list : []).filter((x) => x && typeof x === 'object' && String(x.text || '').trim())
    .map((x) => ({ kind: x.kind ? String(x.kind).trim().toLowerCase() : null, region: x.region ? String(x.region).trim().toUpperCase() : null, text: String(x.text).trim() }));
}
export function normalizeFacts(f = {}) {
  const records = licenceRecords(f.licenceRecords || f.licences);
  return { phones: f.phones || [], licences: records.map((l) => l.number), licenceRecords: records, statements: statementRecords(f.statements), domains: f.domains || [], mustAppear: f.mustAppear || [] };
}
function settingsOf(project) {
  const s = project?.settings;
  if (!s) return {};
  if (typeof s === 'object') return s;
  try { return JSON.parse(s) || {}; } catch { return {}; }
}
export const projectDomain = (project) => (project?.domain ? String(project.domain).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0] : null);
// A roofing business: projects.settings.industry says so, or the domain or name is about roofs.
export function isRoofingProject(project) {
  const ind = String(settingsOf(project).industry || '').toLowerCase();
  if (ind) return /roof/.test(ind);
  return /roof/i.test(`${project?.domain || ''} ${project?.name || ''}`);
}
// BUG-006: the licence records a project may state: typed (kind set), scoped to the project's domain, and of kind
// 'roofing' for a roofing project. Shared by the writers (brand-voice) and the project-aware publish gate.
export function projectLicences(project, facts) {
  const own = projectDomain(project);
  if (!own) return [];
  const roofing = isRoofingProject(project);
  return normalizeFacts(facts).licenceRecords.filter((l) => l.kind && l.domains.includes(own) && (!roofing || l.kind === 'roofing'));
}
// Two-letter state of a project: settings.region / settings.state, the location name, or a known KY location code.
const KY_LOCATION_CODES = new Set([1017874, 1017818]); // Richmond KY, Lexington KY (DataForSEO location codes)
const STATE_NAMES = [['west virginia', 'WV'], ['kentucky', 'KY'], ['ohio', 'OH'], ['tennessee', 'TN'], ['indiana', 'IN'], ['virginia', 'VA']];
export function projectRegion(project) {
  const s = settingsOf(project);
  const set = String(s.region || s.state || '').trim();
  if (/^[a-z]{2}$/i.test(set)) return set.toUpperCase();
  const name = `${set} ${project?.location_name || ''}`.toLowerCase();
  for (const [k, v] of STATE_NAMES) if (name.includes(k)) return v;
  const m = String(project?.location_name || '').match(/,\s*([A-Z]{2})\b/);
  if (m) return m[1];
  if (KY_LOCATION_CODES.has(Number(project?.location_code))) return 'KY';
  return null;
}
// FACT-KY: the typed statements a writer may make for this project (matching trade and state).
export function projectStatements(project, facts) {
  const roofing = isRoofingProject(project);
  const region = projectRegion(project);
  return normalizeFacts(facts).statements.filter((st) => (!st.kind || (st.kind === 'roofing' && roofing)) && (!st.region || st.region === region));
}
export function loadFacts(file = path.join(config.root, 'data', 'facts.json')) {
  if (!factsCache || factsCache.file !== file) {
    let f = {};
    try { f = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* missing facts file: every claim is unverified */ }
    factsCache = { file, facts: normalizeFacts(f) };
  }
  return factsCache.facts;
}

const STREET = '(?:st|street|rd|road|ave|avenue|dr|drive|ln|lane|blvd|boulevard|way|pike|ct|court|pl|place|hwy|highway|cir|circle)';
const digits = (s) => String(s).replace(/\D/g, '');
const norm = (s) => String(s || '').toLowerCase().replace(/https?:\/\/\S+/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
const PHONE = /(?:\+?1[\s.-]?)?\(?([2-9]\d{2})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})\b/g;

function wordHits(text, words) {
  const hits = new Set();
  const lower = String(text || '').toLowerCase();
  for (const w of words) {
    const re = new RegExp(`(?<![a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}(?![a-z0-9])(?!\\s+${STREET}\\b)`, 'gi');
    if (re.test(lower)) hits.add(w);
  }
  return [...hits];
}
function phonesIn(text) {
  const out = []; let m; PHONE.lastIndex = 0;
  while ((m = PHONE.exec(String(text || '')))) out.push(`${m[1]}${m[2]}${m[3]}`);
  return out;
}
function domainsIn(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(/\b(?:https?:\/\/)?((?:[a-z0-9-]+\.)+(?:com|net|org|pro|co|us|io|info|services|biz|app|dev|me|tv|ky))\b(?:\/[^\s]*)?/gi)) out.add(m[1].toLowerCase().replace(/^www\./, ''));
  return [...out];
}
const okDomain = (d, facts) => facts.domains.some((f) => d === f || d.endsWith(`.${f}`));

export function prePublishQA(draft = {}, ctx = {}) {
  const facts = ctx.facts ? normalizeFacts(ctx.facts) : loadFacts();
  const spl = ctx.packs?.spl || loadPack('social-posting-laws');
  const pq = ctx.packs?.pq || loadPack('pre-publish-qa');
  const bible = ctx.packs?.bible || loadPack('gbp-bible-B1-B8');
  const lists = spl.lists || {};
  const d = { channel: 'facebook', text: '', mediaUrl: '', ...draft };
  d.channel = String(d.channel || 'facebook').toLowerCase();
  const text = String(d.text || '');
  const html = String(d.html || '');
  const claimText = `${text}\n${d.link || ''}\n${d.audio || ''}`;
  const blocks = []; const warnings = []; const released = [];
  const ack = !!d.verified?.claims;
  const ruleOf = (id) => spl.byId.get(id) || pq.byId.get(id) || bible.byId.get(id);
  const add = (list, id, message, evidence = []) => list.push({ id, pack: spl.byId.has(id) ? 'social-posting-laws' : bible.byId.has(id) ? 'gbp-bible-B1-B8' : 'pre-publish-qa', rule: ruleOf(id)?.text || id, source: ruleOf(id)?.source || null, message, evidence: evidence.slice(0, 8) });
  // A claim check (phone / URL / licence / price) is released when the owner ticked "I verified these".
  const claim = (id, message, evidence) => { if (ack) { released.push(id); add(warnings, id, `${message} (released: owner ticked verified)`, evidence); } else add(blocks, id, message, evidence); };

  // --- unreadable: nothing to read is never a pass (exit 3)
  if (!text.trim() && !d.mediaUrl && !html.trim() && !d.shareOf) add(blocks, 'PQ-12', 'Nothing readable in this draft: no text, no media. The check did not happen, so it is not a pass.');

  // --- brand content lists (text, and the audio track name for videos)
  const scan = `${text}\n${d.audio || ''}\n${html ? html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<!--[\s\S]*?-->/gi, ' ').replace(/<[^>]+>/g, ' ') : ''}`;
  const prof = wordHits(scan, lists.profanity || []);
  if (prof.length) { add(blocks, 'SPL-B1', 'Profanity or obscenity in the draft.', prof); add(blocks, 'SPL-B4', 'Brand content must stay clean and neutral.', prof); }
  const rel = wordHits(scan, lists.religion || []);
  if (rel.length) add(blocks, 'SPL-B2', 'Religion words in brand content.', rel);
  const pol = wordHits(scan, lists.politics || []);
  if (pol.length) add(blocks, 'SPL-B3', 'Politics words in brand content.', pol);
  if (d.audio) {
    const bad = [...wordHits(d.audio, lists.profanity || []), ...wordHits(d.audio, lists.religion || []), ...wordHits(d.audio, lists.politics || [])];
    if (bad.length) add(blocks, 'SPL-V2', 'The sound must be clean: no vulgar, religious or political track.', bad);
  }

  // --- fenced profiles
  const fenceText = `${d.profile || ''} ${d.link || ''} ${text}`.toLowerCase();
  const fenced = (lists.fencedProfiles || []).filter((f) => fenceText.includes(f));
  if (fenced.length) add(blocks, 'SPL-F3', 'This profile or page is fenced: never post to it.', fenced);

  // --- channel-specific
  const isGbp = ['gbp', 'google', 'google_business', 'googlebusiness'].includes(d.channel);
  if (isGbp) {
    const ph = phonesIn(text);
    if (ph.length) add(blocks, 'SPL-G1', 'A phone number is in the Google Business Profile post text. The Call button carries the number.', ph);
    const shout = (text.match(/[A-Z]{4,}/g) || []).length;
    const spam = /(act now|call now|limited time|hurry|best price|cheapest|lowest price|guaranteed? (?:lowest|best)|buy now|click here)/i.exec(text);
    if (spam || (text.match(/!/g) || []).length >= 3 || shout >= 4) add(blocks, 'BIBLE:B1.2', 'The post reads as promotional spam (hard-sell phrase, repeated exclamation marks or shouting). One profile, one voice.', [spam?.[0] || (shout >= 4 ? 'ALL CAPS words' : 'exclamation marks')]);
    if (!d.mediaUrl) add(warnings, 'BIBLE:B1.5', 'No image: GBP posts with a real photo perform better; add a hosted image URL.', []);
    if (d.postType === 'offer' && !(d.offer?.title && d.offer?.start && d.offer?.end)) add(blocks, 'BIBLE:B1.3', 'Offer posts require a title plus start and end dates.', []);
    if (d.mediaUrl && !/^https:\/\/\S+\.(?:jpe?g|png|webp|gif)(?:\?\S*)?$/i.test(d.mediaUrl) && !/^https:\/\/\S+$/i.test(d.mediaUrl)) add(blocks, 'BIBLE:B1.5', 'Post media must be a hosted image URL.', [d.mediaUrl]);
  }
  if (d.channel === 'fb_group' && !d.mediaUrl && !d.shareOf) add(blocks, 'SPL-F1', 'Facebook group posts always carry a photo, or reshare a post that has one. Never text-only.');
  const isVideo = d.mediaType === 'video' || ['tiktok', 'reel', 'youtube_short'].includes(d.channel);
  if (isVideo && !String(d.audio || '').trim()) add(blocks, 'SPL-V1', 'Video needs a trending sound from the platform Commercial Sounds library. A muted or original-audio-only video fails QA.');
  if (d.channel === 'tiktok' && d.via === 'api') add(warnings, 'SPL-T1', 'TikTok API publishing from an unaudited client is forced to PRIVATE; the call still succeeds. Post from the app until the audit passes.');
  if (d.channel === 'instagram' && (text.match(/#\w+/g) || []).length > 5) add(warnings, 'SPL-S3', 'More than 5 hashtags: 3-5, categorization only.', []);

  // --- identical text across profiles
  const me = norm(text);
  if (me.length >= 20) {
    const dup = (ctx.siblings || []).filter((s) => norm(s.text) === me && `${s.channel}|${s.profile || ''}` !== `${d.channel}|${d.profile || ''}`);
    if (dup.length) add(blocks, 'SPL-G2', 'Identical text is queued on another profile. One profile, one voice; never blast the same post.', dup.map((s) => `${s.channel}${s.profile ? ` / ${s.profile}` : ''}`));
  }

  // --- claims: phone, URL, licence, price (verified against data/facts.json)
  const known = new Set((facts.phones || []).map((p) => digits(p).slice(-10)));
  if (!isGbp) {
    const bad = [...new Set(phonesIn(claimText))].filter((p) => !known.has(p));
    if (bad.length) claim('PQ-01', 'Phone number not in the known-true facts.', bad);
  }
  const doms = [...new Set([...domainsIn(claimText), ...domainsIn(html.replace(/<[^>]+href=["']([^"']+)["'][^>]*>/gi, ' $1 '))])].filter((x) => x.includes('.'));
  const foreign = doms.filter((x) => !okDomain(x, facts));
  if (foreign.length) claim('PQ-02', 'A domain that is not ours (or not in the facts file).', foreign);
  // A licence number is ours when it is in facts.json; with ctx.project, only one that project may state (BUG-006:
  // the real estate licence never passes on the roofing site, including the bare 'Ours is 900100' shape).
  const lic = [...text.matchAll(/\b(?:licen[sc]e|lic\.?|krec)\s*(?:no\.?|number|#)?\s*(?:is\s*)?:?\s*#?\s*(\d{4,8})\b|\bours is\s*#?\s*(\d{4,8})\b/gi)].map((m) => m[1] || m[2]);
  // Without a project (a GBP draft, a review reply) a typed record is ours only when the draft names one of its domains;
  // untyped legacy strings keep their old meaning. Fail closed: 900100 never passes on an unscoped CRR draft.
  const okLic = ctx.project
    ? projectLicences(ctx.project, facts).map((l) => l.number)
    : (facts.licenceRecords || []).filter((l) => !l.kind || l.domains.some((dom) => doms.some((x) => okDomain(x, { domains: [dom] })))).map((l) => l.number);
  // A known licence number this draft may not state is a claim in any shape ('KY #900100', '(900100)'), not only after
  // the word licence: the bare number is what a reader takes as the licence.
  const numbersInDraft = new Set(`${scan}\n${d.link || ''}`.match(/\d+/g) || []);
  const bare = (facts.licenceRecords || []).map((l) => l.number).filter((n) => !okLic.includes(n) && numbersInDraft.has(n));
  const badLic = [...new Set([...lic.filter((l) => !okLic.includes(l)), ...bare])];
  if (badLic.length) claim('PQ-03', 'A licence number that is not ours.', badLic);
  const prices = [...text.matchAll(/\$\s?\d[\d,]*(?:\.\d{1,2})?(?:\s?(?:k|K|million|M))?/g)].map((m) => m[0]);
  if (prices.length) claim('PQ-06', 'A price is stated. Prices are never approved automatically; confirm each against the source.', prices);
  for (const bp of pq.bannedPhrases || []) {
    let re; try { re = new RegExp(bp.pattern, 'i'); } catch { continue; }
    const m = re.exec(scan);
    if (m) add(bp.level === 'BLOCK' ? blocks : warnings, 'PQ-04', `${bp.why}`, [m[0]]);
  }
  for (const must of facts.mustAppear || []) if (must && !scan.toLowerCase().includes(String(must).toLowerCase())) add(warnings, 'PQ-05', 'A required element is missing.', [must]);

  // --- HTML drafts: dialled vs displayed number, unreplaced tokens
  if (html) {
    const shown = new Set(phonesIn(html.replace(/<a[^>]*href=["']tel:[^"']*["'][^>]*>/gi, '').replace(/<[^>]+>/g, ' ')));
    const dialled = [...html.matchAll(/href=["']tel:([^"']+)["']/gi)].map((m) => digits(decodeURIComponent(m[1])).slice(-10));
    const linkText = [...html.matchAll(/<a[^>]*href=["']tel:([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)].map((m) => ({ dial: digits(m[1]).slice(-10), label: digits(m[2].replace(/<[^>]+>/g, '')).slice(-10) }));
    const mism = linkText.filter((x) => x.label.length === 10 && x.dial.length === 10 && x.label !== x.dial);
    if (mism.length) add(blocks, 'PQ-07', 'The page shows one number and dials another.', mism.map((x) => `shows ${x.label}, dials ${x.dial}`));
    void shown; void dialled;
  }
  const tokens = [...`${text}\n${html}`.matchAll(/\[\[[A-Z0-9_-]+\]\]|\{\{[^}]+\}\}|%%[A-Z0-9_]+%%|\$\{[a-zA-Z_][\w.]*\}/g)].map((m) => m[0]);
  if (tokens.length) add(blocks, 'PQ-08', 'An unreplaced template token is still in the draft.', tokens);

  // --- cadence (warning: the account age is unknown here)
  for (const r of spl.rules.filter((x) => x.cap && x.cap.channel === d.channel)) {
    const n = Number(ctx.todayCounts?.[d.channel] || 0);
    if (n + 1 > r.cap.perDay) add(warnings, r.id, `This would be post ${n + 1} today on ${d.channel}; the safe cadence tops out at ${r.cap.perDay}/day.`, []);
  }

  // unique ids in order of appearance
  const failing = [...new Set(blocks.map((b) => b.id))];
  return { ok: blocks.length === 0, blocks, warnings, failing, released, checkedRules: spl.rules.length + pq.rules.length };
}

/** "SPL-B1, PQ-06" text for redirects and error columns. */
export function failingText(result) { return (result.failing || []).join(', '); }
