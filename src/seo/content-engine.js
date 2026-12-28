// G-06 Research-query content engine — pure core (Dec 27, 2026).
//
// Why this exists: AI Overviews appear on 92% of informational and 97% of hybrid queries
// but only 15% of pure local-intent queries (Whitespark, 540 local queries) — so the
// winnable surface for a local business is research queries: FAQ, cost and
// "what happens next" questions. This module mines those topics from the customer's own
// Brain SOPs (brain_documents, collection 'procedures') plus the project's tracked
// keywords, and drafts pages from the SOPs' own words.
//
// HARD RULES, enforced here and in src/tools/content-engine.js:
//  1. NOTHING here publishes. Generation produces draft copy only; the tool layer can
//     materialize an owner-approved draft as an UNPUBLISHED site page. There is no
//     publish call, no published_content write, and no status that means "live".
//  2. Internal pricing NEVER reaches generated copy. Brain SOPs carry rate-card and
//     internal-cost figures; scrubInternalPricing() drops any sentence carrying a
//     currency figure, a per-unit rate, a margin/markup figure, or rate-card language
//     BEFORE a page is assembled, and generatePage() scrubs the assembled page again.
//     The guard report records only pattern labels + counts — never the matched text,
//     so the figures are not re-stored anywhere.
//  3. Copy doctrine (Dec 15): benefits lead, price late. Templates open with the direct
//     answer / benefit, and the only price-shaped line is the closing call to action
//     asking for a written quote — no figures, ever.
//
// Deterministic and $0: no LLM call, no network. A Claude polish pass can slot in later
// behind the same scrub + draft-only contract.

export const PAGE_KINDS = ['faq', 'cost', 'next_steps'];
export const MAX_TOPICS = 24;

// ---------- the pricing guard ----------
const PRICING_PATTERNS = [
  { label: 'currency_figure', re: /\$\s?\d|\b\d{1,3}(?:,\d{3})+(?:\.\d{2})?\s*(?:dollars|usd)\b|\b\d+(?:\.\d{2})\s*(?:dollars|usd)\b/i },
  { label: 'per_unit_rate', re: /\b\d+(?:\.\d+)?\s*(?:\/|per)\s*(?:sf|sq\.?\s*ft|sq|square\s+(?:foot|feet)|linear\s+(?:foot|feet)|lf|hour|hr)\b/i },
  { label: 'margin_figure', re: /\b(?:margin|markup|profit)\b[^.!?]*\b\d+(?:\.\d+)?\s*(?:%|percent)|\b\d+(?:\.\d+)?\s*(?:%|percent)[^.!?]*(?:margin|markup)/i },
  { label: 'rate_card_language', re: /\b(?:rate\s*card|internal\s+(?:price|pricing|cost|rate)|our\s+cost|wholesale\s+(?:price|cost|rate)|sub(?:contractor)?\s+(?:rate|price|cost)|crew\s+rate|labor\s+rate\s+is|material\s+cost\s+is)\b/i },
];

export function pricingHits(sentence) {
  const s = String(sentence || '');
  return PRICING_PATTERNS.filter((p) => p.re.test(s)).map((p) => p.label);
}

// Split into sentences, drop every sentence the guard flags, and report what was removed
// (labels + count only). Markdown headings/list markers survive as their own lines.
export function scrubInternalPricing(text) {
  const removed = [];
  let removedSentences = 0;
  const kept = [];
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) { kept.push(rawLine); continue; }
    const sentences = line.split(/(?<=[.!?])\s+/);
    const keptSentences = [];
    for (const sentence of sentences) {
      const hits = pricingHits(sentence);
      if (hits.length) { removed.push(...hits); removedSentences++; }
      else keptSentences.push(sentence);
    }
    if (keptSentences.length) kept.push(keptSentences.join(' '));
  }
  const counts = {};
  for (const label of removed) counts[label] = (counts[label] || 0) + 1;
  return { text: kept.join('\n').replace(/\n{3,}/g, '\n\n').trim(), removedCount: removedSentences, removedKinds: counts };
}

// Clean source sentences from an SOP body: prose lines only (no headings, tables or
// code), scrubbed, de-duplicated, capped. These are the only words a page may reuse.
export function sourceSentences(bodyMd, { max = 14 } = {}) {
  const out = [];
  const seen = new Set();
  for (const raw of String(bodyMd || '').split('\n')) {
    const line = raw.trim().replace(/^[-*+]\s+/, '').replace(/^\d+[.)]\s+/, '');
    if (!line || line.startsWith('#') || line.startsWith('|') || line.startsWith('```')) continue;
    for (const sentence of line.split(/(?<=[.!?])\s+/)) {
      const s = sentence.trim();
      if (s.length < 25 || s.length > 320) continue;
      const key = s.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(s);
      if (out.length >= max * 3) break;
    }
    if (out.length >= max * 3) break;
  }
  const { text } = scrubInternalPricing(out.join(' '));
  return text ? text.split(/(?<=[.!?])\s+/).filter(Boolean).slice(0, max) : [];
}

// ---------- query classification (the Whitespark split) ----------
const LOCAL_RE = /\bnear me\b|\bnearby\b|\bin my area\b|\b\d{5}\b|\bbest [a-z ]+ near\b/i;
const TRANSACTION_RE = /\b(?:hire|contractor|company|quote|estimate|book|schedule|install|repair|replace|replacement|service|services)\b/i;
const QUESTION_RE = /^(?:how|what|why|when|which|who|does|do|can|is|are|should|will)\b|\?$/i;

export function classifyQuery(query) {
  const q = String(query || '').trim();
  if (!q) return 'local';
  if (LOCAL_RE.test(q)) return 'local';
  const question = QUESTION_RE.test(q) || /\bhow much\b|\bcost of\b|\bprice of\b/i.test(q);
  // Cost/price research is hybrid by nature: an informational question carrying a
  // buying decision behind it — exactly the 97% AI-Overview surface.
  if (/\bhow much\b|\bcost\b|\bprice\b|\bpricing\b/i.test(q)) return 'hybrid';
  if (question && TRANSACTION_RE.test(q)) return 'hybrid';
  if (question) return 'informational';
  return TRANSACTION_RE.test(q) ? 'hybrid' : 'informational';
}

export const slugify = (s, max = 72) => String(s || '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '') || 'page';
const titleCase = (s) => String(s || '').replace(/\s+/g, ' ').trim().replace(/\b\w/g, (c) => c.toUpperCase());

// ---------- topic mining ----------
// procedures: [{ id, title, body_md }]  keywords: [{ keyword, volume }]
// Returns [{ kind, topic, targetQuery, queryClass, slug, sourceDocIds, excerpts }]
export function mineTopics({ procedures = [], keywords = [], max = MAX_TOPICS } = {}) {
  const topics = [];
  const seen = new Set();
  const push = (t) => {
    const slug = slugify(t.targetQuery || t.topic);
    if (!slug || seen.has(slug)) return;
    seen.add(slug);
    topics.push({ slug, excerpts: [], sourceDocIds: [], ...t });
  };

  for (const doc of procedures) {
    const title = String(doc.title || '').trim();
    const excerpts = sourceSentences(doc.body_md);
    const docScrub = scrubInternalPricing(doc.body_md); // source-level guard tally for this SOP
    // Attributed to the FIRST topic actually mined from this SOP only, so queue totals
    // never double-count one document's removals across its several topics.
    let guardPending = { sourceRemovedCount: docScrub.removedCount, sourceRemovedKinds: docScrub.removedKinds };
    const docPush = (t) => {
      const before = topics.length;
      push({ ...t, ...guardPending });
      if (topics.length > before) guardPending = { sourceRemovedCount: 0, sourceRemovedKinds: {} };
    };
    const headings = [...String(doc.body_md || '').matchAll(/^#{1,4}\s+(.+)$/gm)].map((m) => m[1].trim());
    for (const h of headings) {
      if (/\?$/.test(h) || QUESTION_RE.test(h)) {
        docPush({ kind: 'faq', topic: h, targetQuery: h.replace(/\?$/, ''), queryClass: classifyQuery(h), sourceDocIds: [Number(doc.id)], excerpts });
      } else if (/\b(?:cost|price|pricing|estimate|quote)\b/i.test(h)) {
        docPush({ kind: 'cost', topic: h, targetQuery: `how much does ${title.toLowerCase()} cost`, queryClass: 'hybrid', sourceDocIds: [Number(doc.id)], excerpts });
      } else if (/\b(?:what happens|how it works|process|steps|next steps|after you|timeline|what to expect)\b/i.test(h)) {
        docPush({ kind: 'next_steps', topic: h, targetQuery: h.toLowerCase(), queryClass: 'informational', sourceDocIds: [Number(doc.id)], excerpts });
      }
    }
    // A procedure with no usable headings still yields its own "what happens next" page:
    // the SOP itself IS the process a research querier wants to read.
    if (title && excerpts.length >= 2) {
      docPush({ kind: 'next_steps', topic: `What happens next: ${title}`, targetQuery: `what happens during ${title.toLowerCase()}`, queryClass: 'informational', sourceDocIds: [Number(doc.id)], excerpts });
    }
  }

  const kws = [...keywords]
    .filter((k) => k && k.keyword)
    .sort((a, b) => Number(b.volume || 0) - Number(a.volume || 0));
  for (const k of kws) {
    const q = String(k.keyword).trim();
    const cls = classifyQuery(q);
    if (cls === 'local') continue; // the 15% surface — not this engine's target
    const kind = /\b(?:cost|price|how much)\b/i.test(q) ? 'cost' : 'faq';
    push({ kind, topic: titleCase(q), targetQuery: q, queryClass: cls, sourceDocIds: [], excerpts: [], volume: Number(k.volume || 0) || null });
  }

  const kindOrder = { faq: 0, cost: 1, next_steps: 2 };
  topics.sort((a, b) => (kindOrder[a.kind] - kindOrder[b.kind]) || (Number(b.volume || 0) - Number(a.volume || 0)));
  return topics.slice(0, max);
}

// ---------- page generation (draft copy only) ----------
const CTA = 'Want the exact number for your home, in writing, before anyone starts? Ask us for a written quote — the visit comes first, the price is clear before the work is, and there is no pressure to say yes on the spot.';

export function generatePage(topic, { businessName = '' } = {}) {
  const biz = String(businessName || '').trim();
  const excerpts = (topic.excerpts || []).filter(Boolean);
  const lead = excerpts[0] || '';
  const rest = excerpts.slice(1);
  let title;
  if (topic.kind === 'faq') title = titleCase(topic.topic.replace(/\?$/, '')) + '?';
  else if (topic.kind === 'cost') title = titleCase(topic.topic.replace(/\?$/, ''));
  else title = /^what happens/i.test(topic.topic) ? titleCase(topic.topic) : `What Happens Next: ${titleCase(topic.topic)}`;
  const lines = [`# ${title}`, ''];
  if (topic.kind === 'cost') {
    lines.push(`The honest answer: the price depends on your home, the materials you choose, and what we find once we look — anyone who quotes a number without seeing the job is guessing with your money. What we can tell you up front is exactly what drives the number, so you can compare any quote line by line.${lead ? ` ${lead}` : ''}`, '');
    lines.push('## What affects the cost', '');
    for (const s of rest.slice(0, 5)) lines.push(`- ${s}`);
    if (rest.length < 2) lines.push('- The size and shape of the job, and how easy it is to reach the work area.', '- The materials you pick — good, better and best are real choices, and we show you each one.', '- What is underneath: hidden damage found early is cheaper than the same damage found late.');
    lines.push('', '## How to get a number you can trust', '', 'A written quote after a real look at the job. No range over the phone, no figure that changes when the crew arrives.', '');
  } else if (topic.kind === 'next_steps') {
    lines.push(`Knowing what happens before, during and after the work takes the stress out of it. Here is the process${biz ? ` at ${biz}` : ''}, step by step — the same one we follow on every job.${lead ? ` ${lead}` : ''}`, '');
    lines.push('## What happens next', '');
    const steps = rest.length >= 2 ? rest.slice(0, 6) : ['You reach out and tell us what you are seeing — photos help if you have them.', 'We come out, look at the job properly, and explain what we found in plain words.', 'You get the options and the written quote, and you decide with no pressure.', 'The work is scheduled, done, and walked through with you before we call it finished.'];
    steps.forEach((s, i) => lines.push(`${i + 1}. ${s}`));
    lines.push('');
  } else {
    lines.push(`${lead || 'It is a fair question, and it deserves a straight answer from people who do the work every day.'}`, '');
    lines.push('## The short answer', '');
    for (const s of rest.slice(0, 4)) lines.push(s, '');
    lines.push('## What this means for your home', '', 'Every home is different, and the details change the right answer. That is why the visit matters: we look at your actual situation, explain what we see, and put the recommendation in writing.', '');
  }
  lines.push('## The next step', '', CTA, '');
  const rawBody = lines.join('\n');
  const scrubbed = scrubInternalPricing(rawBody); // final pass over the assembled page
  const body = scrubbed.text;
  const excerptSrc = body.split('\n').find((l) => l && !l.startsWith('#')) || '';
  return {
    title,
    slug: topic.slug || slugify(topic.targetQuery || topic.topic),
    bodyMd: body,
    excerpt: excerptSrc.slice(0, 400),
    metaTitle: `${title} | ${biz || 'Your local team'}`.slice(0, 200),
    metaDescription: excerptSrc.slice(0, 320),
    guard: {
      // Two passes, both reported: pricing sentences scrubbed out of the SOP at mining
      // time (they never become excerpts) + anything the final assembled-page pass cut.
      removedCount: scrubbed.removedCount + Number(topic.sourceRemovedCount || 0),
      removedKinds: scrubbed.removedKinds,
      sourceRemovedCount: Number(topic.sourceRemovedCount || 0), sourceRemovedKinds: topic.sourceRemovedKinds || {},
      assembledRemovedCount: scrubbed.removedCount, sourceExcerpts: excerpts.length,
    },
  };
}

// Draft markdown -> native site page sections (heading/text elements only). The page is
// created through the sites store's importContent, which leaves published_content NULL:
// an unpublished draft the owner can edit in the builder and publish through the normal
// site publish flow. This converter has no publish concept.
export function pageToSections(bodyMd) {
  const elements = [];
  for (const raw of String(bodyMd || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const h = /^(#{1,3})\s+(.+)$/.exec(line);
    if (h) elements.push({ type: 'heading', text: h[2].trim(), level: h[1].length });
    else elements.push({ type: 'text', text: line });
  }
  return { sections: [{ columns: [{ span: 12, elements }] }] };
}
