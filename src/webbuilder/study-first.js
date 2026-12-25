// Website Builder — Study-First stage (STUDY_FIRST, under WEBSITE_BUILDER).
// Pure engine: no DB, no I/O. A category corpus (live sites captured with
// Firecrawl, normalized by study-capture.js) is distilled into a pattern
// brief — measured signal counts, the recurring section order, and rules —
// and the brief is applied to a template snapshot at creation time: it
// reorders sections, inserts the pattern sections a template lacks, and
// stamps the snapshot so the draft itself proves which brief shaped it.
//
// HARD RULE (from the Dec 23, 2026 trial caveat, Marcos's go): the brief
// licenses PATTERN-LEVEL borrowing only — sequencing, proof placement, CTA
// discipline. Headlines, wording and claims from a studied site are never
// copied into a draft; the generator's own template copy is all a draft
// ever carries. applyBriefToSnapshot therefore moves and inserts sections
// and never touches a section's text.
export const STUDY_FIRST_RULE = 'Pattern-level borrowing only: take the sequencing, proof placement and CTA discipline the studied sites share — never a headline, sentence or claim from any studied site. Every word in the draft is the business\'s own.';

const clone = (x) => JSON.parse(JSON.stringify(x));

// Signal vocabulary (the trial's measured set). extractSignals detects each
// from scraped markdown with the same plain keyword rules the trial used.
export const SIGNALS = ['phone', 'cta', 'reviews', 'credentials', 'local', 'financing', 'years', 'warranty', 'process', 'projects', 'insurance'];
export const SIGNAL_LABELS = {
  phone: 'Phone number on the page', cta: 'A conversion CTA', reviews: 'Reviews / ratings', credentials: 'Credentials / manufacturer badges',
  local: 'Local / service-area language', financing: 'Financing language', years: 'Founding / years in business', warranty: 'Warranty / guarantee language',
  process: 'Process / transparency language', projects: 'Project / customer scale claims', insurance: 'Insurance / storm help',
};

const CTA_PATTERNS = [
  ['free estimate', /free estimate/i], ['free quote', /free quote/i], ['free inspection', /free inspection/i],
  ['calculator', /calculator|instant quote/i], ['schedule/book', /\b(schedule|book)\b/i], ['call', /\bcall\b/i], ['contact', /contact/i],
];

export function extractSignals(markdown = '') {
  const md = String(markdown || '');
  const links = [...md.matchAll(/\[([^\]]{1,60})\]\(([^)\s]+)\)/g)].map((m) => m[1]);
  const ctaCategories = [];
  for (const text of links) for (const [cat, re] of CTA_PATTERNS) if (re.test(text) && !ctaCategories.includes(cat)) ctaCategories.push(cat);
  const signals = {
    phone: /(\(\d{3}\)\s*|\b\d{3}[-.]\s*)\d{3}[-.]\d{4}\b/.test(md),
    cta: ctaCategories.length > 0,
    reviews: /reviews?|ratings?|★|stars?\b/i.test(md),
    credentials: /licen[cs]ed|insured|certified|manufacturer|accredit|bbb\b/i.test(md),
    local: /serving|service area|locally|hometown|near you/i.test(md),
    financing: /financing|payment plans?|0%\s*apr|monthly payments/i.test(md),
    years: /since\s+(19|20)\d{2}|founded\s+(in\s+)?(19|20)\d{2}|\b\d{1,3}\+?\s*years?\b/i.test(md),
    warranty: /warrant/i.test(md),
    process: /our process|how it works|what to expect|how we work|step\s*1/i.test(md),
    projects: /\b\d[\d,]*\+?\s*(projects|homes|roofs|customers|jobs)\b/i.test(md),
    insurance: /insurance|storm damage|claim/i.test(md),
  };
  return { signals, ctaCategories };
}

// One scraped page -> one normalized corpus record (the seed corpus uses
// this same shape; see study-seed-roofing.js).
export function normalizeScrape({ url, markdown = '', branding = null, metadata = null } = {}) {
  let domain = '';
  try { domain = new URL(url).hostname.replace(/^www\./, ''); } catch { domain = ''; }
  const { signals, ctaCategories } = extractSignals(markdown);
  const fonts = [];
  const rawFonts = branding?.fonts || branding?.typography?.fonts || [];
  for (const f of Array.isArray(rawFonts) ? rawFonts : []) {
    const fam = typeof f === 'string' ? f : (f?.family || f?.name);
    if (fam && !fonts.includes(fam)) fonts.push(fam);
  }
  const title = String(metadata?.title || '');
  return {
    company: title.split('|')[0].trim().slice(0, 120) || domain,
    domain, url: String(url || ''), signals, ctaCategories,
    fonts: fonts.slice(0, 3),
    primaryColor: branding?.colors?.primary || branding?.colors?.primaryColor || null,
  };
}

// The recurring section order, distilled by the trial from measured counts
// plus the screenshot audit. `types` are the Website Builder section types
// each pattern step maps to; `signal` ties the step to its measured
// evidence where one exists.
export const BRIEF_SECTION_ORDER = [
  { kind: 'hero', label: 'Hero — the urgent problem or the outcome, one primary action (call) plus one low-friction inspection/estimate action', types: ['hero'], signal: 'cta' },
  { kind: 'proof', label: 'Proof strip directly under the hero — rating, years, license/credentials, warranty as quantified cells', types: ['stats'], signal: 'reviews' },
  { kind: 'triage', label: 'Problem triage, then services led by repair / replacement / inspection', types: ['services'], signal: null },
  { kind: 'why', label: 'Why choose us, expressed as proof rather than adjectives', types: ['features', 'about'], signal: 'credentials' },
  { kind: 'process', label: 'Process / what happens next — a named 3–4 step path (the corpus\'s most underused trust move)', types: ['process'], signal: 'process' },
  { kind: 'work', label: 'Project photos / before-and-after evidence', types: ['gallery'], signal: 'projects' },
  { kind: 'reviews', label: 'Reviews with counts and platform named', types: ['testimonials'], signal: 'reviews' },
  { kind: 'cost', label: 'Repair-vs-replacement and cost factors — price guidance late, after diagnosis and value', types: ['faq'], signal: 'financing' },
  { kind: 'final', label: 'Final inspection CTA — the same primary action, repeated', types: ['cta'], signal: null },
  { kind: 'contact', label: 'Contact / estimate form — short or staged, beside the ask', types: ['contact'], signal: 'phone' },
];
const RANK = {};
BRIEF_SECTION_ORDER.forEach((step, i) => { for (const t of step.types) RANK[t] = i; });
const rankOf = (type) => (RANK[type] != null ? RANK[type] : 6.5);

// Records -> { briefJson, briefMd }. Deterministic: same corpus, same brief.
export function distillBrief(records, { category = '', label = '', studiedAt = '' } = {}) {
  const list = Array.isArray(records) ? records : [];
  const total = list.length;
  const counts = {};
  for (const s of SIGNALS) counts[s] = { n: list.filter((r) => r?.signals?.[s]).length, total };
  const ctaMap = new Map();
  for (const r of list) for (const c of r?.ctaCategories || []) ctaMap.set(c, (ctaMap.get(c) || 0) + 1);
  const ctaRanking = [...ctaMap.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const fontMap = new Map();
  for (const r of list) for (const f of r?.fonts || []) fontMap.set(f, (fontMap.get(f) || 0) + 1);
  const fontsTop = [...fontMap.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8);
  const sectionOrder = BRIEF_SECTION_ORDER.map((step) => ({
    kind: step.kind, label: step.label, types: [...step.types],
    evidence: step.signal ? { signal: step.signal, n: counts[step.signal].n, total } : null,
  }));
  const rules = [
    'One primary action, repeated — the studied winners repeat a single call/inspection action instead of inventing a new offer per section.',
    'Proof touches the hero: ratings, years, credentials and warranty sit in or directly under the first screen, never buried in an About page.',
    'Headlines sell the outcome, the place or the urgent problem — not the company\'s history.',
    'Forms stay short or staged; trust is earned before a long form is asked for.',
    'Price guidance comes late — after diagnosis and value — and no price, discount or claim is ever invented.',
    STUDY_FIRST_RULE,
  ];
  const briefJson = { category, label, siteCount: total, studiedAt, counts, ctaRanking, fontsTop, sectionOrder, rules, rule: STUDY_FIRST_RULE };
  const pct = (n) => (total ? Math.round((n / total) * 100) : 0);
  const lines = [
    `# Pattern brief — what strong ${label || category} sites repeat`,
    '',
    `**Evidence base:** ${total} live ${label || category} homepages, captured and measured${studiedAt ? ` ${studiedAt}` : ''}. Counts are homepage-wide signal detection.`,
    '',
    '## Measured coverage',
    '',
    ...SIGNALS.map((s) => `- ${SIGNAL_LABELS[s]}: ${counts[s].n}/${total} (${pct(counts[s].n)}%)`),
    '',
    '## CTA language, ranked',
    '',
    ...(ctaRanking.length ? ctaRanking.map(([c, n]) => `- ${c}: ${n}/${total}`) : ['- (none detected)']),
    '',
    '## Section order that recurs',
    '',
    ...sectionOrder.map((s, i) => `${i + 1}. **${s.kind}** — ${s.label}${s.evidence ? ` _(evidence: ${s.evidence.signal} on ${s.evidence.n}/${s.evidence.total})_` : ''}`),
    '',
    '## Look and type',
    '',
    fontsTop.length ? `Most-seen type families: ${fontsTop.map(([f, n]) => `${f} (${n})`).join(', ')}. One assertive sans does most of the work; deep navy/black plus one hot action color dominates the strong pages.` : 'One assertive sans family does most of the work; deep navy/black plus one hot action color dominates the strong pages.',
    '',
    '## Rules',
    '',
    ...rules.map((r) => `- ${r}`),
    '',
  ];
  return { briefJson, briefMd: lines.join('\n') };
}

let insertSeq = 0;
const insertId = () => `ssf${Date.now().toString(36)}${(insertSeq++).toString(36)}`;

// The pattern sections a brief requires that a template may lack. Copy is
// structural scaffolding in the templates' own register — headings and
// generic labels only, never a studied site's words and never a factual
// claim about the business (the editor fills in the business's real proof).
const PATTERN_INSERTS = {
  stats: () => ({ id: insertId(), type: 'stats', props: { heading: 'By the numbers', items: [
    { title: 'Years in business', text: 'Serving the area season after season.' },
    { title: 'Jobs completed', text: 'Homes and buildings across the region.' },
    { title: 'Warranty', text: 'Craftsmanship backed in writing on every job.' },
    { title: 'Reviews', text: 'Real reviews from real customers.' },
  ] } }),
  process: () => ({ id: insertId(), type: 'process', props: { heading: 'How it works', body: 'One call starts it: we inspect, explain what we find in plain language, quote it in writing, then do the work on the schedule we agreed — no surprises in between.' } }),
};

// Apply a brief to a template snapshot: reorder the home page into the
// brief's section order, insert the missing pattern sections, and stamp
// the snapshot with the brief it was shaped by. Returns a NEW snapshot;
// the input is not mutated. Section text is never altered.
export function applyBriefToSnapshot(snapshot, briefJson, { briefMd = '', source = 'seed' } = {}) {
  const snap = clone(snapshot);
  const home = (snap.pages || [])[0];
  if (home) {
    const present = new Set((home.sections || []).map((s) => s.type));
    for (const type of ['stats', 'process']) {
      if (!present.has(type) && PATTERN_INSERTS[type]) home.sections.push(PATTERN_INSERTS[type]());
    }
    home.sections = (home.sections || [])
      .map((s, i) => ({ s, i }))
      .sort((a, b) => (rankOf(a.s.type) - rankOf(b.s.type)) || (a.i - b.i))
      .map(({ s }) => s);
  }
  const order = home ? home.sections.map((s) => s.type) : [];
  snap.studyFirst = {
    category: briefJson?.category || '', label: briefJson?.label || '',
    siteCount: Number(briefJson?.siteCount || 0), source,
    appliedAt: new Date().toISOString(), sectionOrder: order, rule: 'pattern-only',
  };
  if (briefMd) snap.designBrief = briefMd;
  return snap;
}
