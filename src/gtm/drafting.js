// GTM Executors Phase 3 — the activation-draft composer (pure, no I/O).
// The Dobson pattern set as data, rotated deterministically by touch.
// A draft is built only from what is actually known: the contact, its
// enrichment, and the campaign ICP + offer line. A field that is absent
// omits its clause entirely — a draft never carries a placeholder, never
// introduces a price, and never states a fact that did not come from
// those inputs. Every field a draft uses is named in its citations, so
// a reviewer can trace each claim back to its source in one glance.

const present = (v) => {
  if (v == null) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  return String(v).trim();
};

// One clause of a draft: its text plus the input fields it consumed.
// Clauses with no text are dropped, and citations are the union of the
// surviving clauses' fields — so the citation list can never claim a
// field the body does not use, or hide one it does.
const clause = (text, icpFields = [], enrichmentFields = []) => ({ text: present(text), icpFields, enrichmentFields });

function observation({ company, enrichment }) {
  const out = [];
  const website = present(enrichment.website);
  const rating = enrichment.rating != null && enrichment.rating !== '' ? enrichment.rating : null;
  const reviews = enrichment.reviews != null && enrichment.reviews !== '' ? enrichment.reviews : null;
  if (website) {
    out.push(clause(
      company ? `I was looking at ${company} (${website}) and had an idea.` : `I came across ${website} and had an idea.`,
      [], ['website'],
    ));
  }
  if (rating != null && reviews != null) {
    out.push(clause(`Your ${rating}-star average across ${reviews} reviews is exactly the kind of reputation worth building on.`, [], ['rating', 'reviews']));
  } else if (rating != null) {
    out.push(clause(`Your ${rating}-star rating is exactly the kind of reputation worth building on.`, [], ['rating']));
  } else if (reviews != null) {
    out.push(clause(`Your ${reviews} reviews are exactly the kind of reputation worth building on.`, [], ['reviews']));
  }
  return out;
}

function buildSmallAsk(ctx) {
  const { firstName, company, offerLine } = ctx;
  return {
    subject: company ? `A small ask for ${company}` : 'A small ask',
    lines: [
      clause(firstName ? `Hi ${firstName},` : 'Hi there,'),
      ...observation(ctx),
      clause(offerLine),
      clause(company
        ? `Could I send you a free sample made for ${company}? No meeting, no pitch — just the sample.`
        : 'Could I send you a free sample? No meeting, no pitch — just the sample.'),
      clause('Thanks for your time.'),
    ],
  };
}

function buildPainBump(ctx) {
  const { firstName, company, icp, offerLine } = ctx;
  const who = present(icp.who);
  const pain = present(icp.pain);
  const outcome = present(icp.outcome);
  const timeframe = present(icp.timeframe);
  const lines = [clause(firstName ? `Hi ${firstName},` : 'Hi there,')];
  if (pain && who) lines.push(clause(`Most ${who} I talk with say the hard part is ${pain}.`, ['who', 'pain']));
  else if (pain) lines.push(clause(`The hard part, from what I hear, is ${pain}.`, ['pain']));
  if (outcome && timeframe) lines.push(clause(`The goal is simple: ${outcome} — ideally within ${timeframe}.`, ['outcome', 'timeframe']));
  else if (outcome) lines.push(clause(`The goal is simple: ${outcome}.`, ['outcome']));
  else if (timeframe) lines.push(clause(`And the window that matters is ${timeframe}.`, ['timeframe']));
  lines.push(clause(offerLine));
  lines.push(clause('Worth a second look? A short reply is all it takes.'));
  return { subject: company ? `A quick bump for ${company}` : 'A quick bump', lines };
}

function buildDirectClose(ctx) {
  const { firstName, company, icp, offerLine } = ctx;
  const outcome = present(icp.outcome);
  const timeframe = present(icp.timeframe);
  const lines = [
    clause(firstName ? `Hi ${firstName},` : 'Hi there,'),
    clause('This is my last note, so I will keep it short.'),
    clause(offerLine),
  ];
  if (outcome) lines.push(clause(`If ${outcome} still matters, the door is open.`, ['outcome']));
  if (timeframe) lines.push(clause(`And if ${timeframe} is the window, now is the time to say so.`, ['timeframe']));
  lines.push(clause('Reply yes and we will take it from there — or reply no and I will close the file. Either way, thanks for reading.'));
  return { subject: company ? `Closing the loop, ${company}` : 'Closing the loop', lines };
}

export const PATTERNS = [
  { key: 'small-ask', build: buildSmallAsk },
  { key: 'pain-bump', build: buildPainBump },
  { key: 'direct-close', build: buildDirectClose },
];

const ICP_ORDER = ['who', 'pain', 'outcome', 'timeframe'];
const ENRICH_ORDER = ['website', 'rating', 'reviews'];

export function composeDraft({ contact = {}, enrichment = {}, icp = {}, offerLine = '', touch = 1, touches = 3 } = {}) {
  const t = Math.max(1, Number(touch) || 1);
  const pattern = PATTERNS[(t - 1) % PATTERNS.length];
  const name = present(contact.name);
  const ctx = {
    firstName: name ? name.split(/\s+/)[0] : '',
    company: present(contact.company),
    enrichment: enrichment || {},
    icp: icp || {},
    offerLine: present(offerLine),
    touches,
  };
  const { subject, lines } = pattern.build(ctx);
  const kept = lines.filter((l) => l.text);
  const usedIcp = new Set(kept.flatMap((l) => l.icpFields));
  const usedEnrich = new Set(kept.flatMap((l) => l.enrichmentFields));
  return {
    subject,
    body: kept.map((l) => l.text).join('\n\n'),
    citations: {
      icpFields: ICP_ORDER.filter((f) => usedIcp.has(f)),
      enrichmentFields: ENRICH_ORDER.filter((f) => usedEnrich.has(f)),
      pattern: pattern.key,
    },
  };
}

// The fastlane launch-checklist draft. It names the live gates as
// checklist steps a human confirms before anything goes out — the
// scrub, consent, and quiet hours are cited here, never rebuilt here.
export function composeChecklistDraft({ campaign = {}, icp = {}, offerLine = '', items = [] } = {}) {
  const name = present(campaign?.name);
  const out = [];
  for (const item of items || []) {
    const text = present(item);
    if (text) out.push(text);
  }
  const offer = present(offerLine);
  if (offer) out.push(`Offer line locked, verbatim: ${offer}`);
  const who = present(icp?.who);
  if (who) out.push(`ICP confirmed for: ${who}`);
  out.push('DNC scrub runs in the send path before any message goes out — a draft never bypasses it');
  out.push('Consent on file for every recipient before the first touch');
  out.push('Quiet hours honored: messages only land 10 AM–8 PM in the recipient timezone');
  out.push('Every draft waits for a Tier-2 approval — nothing goes out on its own');
  return { title: name ? `Launch checklist — ${name}` : 'Launch checklist', items: out };
}
