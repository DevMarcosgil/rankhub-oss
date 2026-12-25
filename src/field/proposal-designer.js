// Proposal Designer (owner ask, Dec 14, 2026): the Design tab inside a proposal — cover designer, page builder
// and a document editor for text pages. Pure helpers only: the page catalogue in plain words, the AI page
// topics, the AI prompt, and reply cleanup. Storage stays the proposal's own sections (proposal-sections.js)
// and the rich-text subset (rich-text.js); the designer is a clearer face on the same record, never a second
// document system.

// The pages a proposal can hold, in the words a contractor would use. `type` is the section type the layout
// store already understands; `blurb` is what the page does, shown on the add-a-page cards.
export const PAGE_CHOICES = [
  { type: 'text', label: 'Text page', blurb: 'Write anything: why choose us, our process, what happens next. You write it in the page editor, or AI drafts it for you.' },
  { type: 'intro', label: 'Introduction', blurb: 'The opening letter to the customer. One per proposal.' },
  { type: 'photos', label: 'Photos page', blurb: 'The job photos you ticked, laid out on pages. One per proposal.' },
  { type: 'report', label: 'Measurement report', blurb: 'The measurement report pages. Needs a measure on the proposal. One per proposal.' },
  { type: 'terms', label: 'Terms page', blurb: 'Your terms and conditions. One per proposal.' },
  { type: 'warranty', label: 'Warranty page', blurb: 'What you guarantee and for how long. One per proposal.' },
  { type: 'pdf', label: 'Upload a PDF page', blurb: 'A PDF you already have — a spec sheet, a warranty booklet, a brochure. It becomes pages inside the proposal the customer signs.' },
];

// One-line description of a page already on the proposal, for its card in the page builder.
export const PAGE_BLURBS = {
  cover: 'The first page: your company, the customer, the cover photo.',
  intro: 'The opening letter to the customer.',
  estimate: 'The priced options. Always on the proposal.',
  text: 'A page you write yourself.',
  photos: 'The job photos you ticked.',
  report: 'The measurement report pages.',
  terms: 'Your terms and conditions.',
  warranty: 'What you guarantee.',
  pdf: 'An uploaded PDF, inside the signed document.',
};

// AI page topics: pick one and the AI drafts the page; the draft lands in the editor, never saved or sent
// until the owner saves it. Instructions forbid invented facts (prices, dates, licence numbers, warranty
// lengths) — the same honesty floor as the AI proposal draft.
export const AI_PAGE_TOPICS = [
  { key: 'why-us', label: 'Why choose us', instruction: 'Write a "why choose us" page for a local roofing and home-services company: trustworthy, local, careful work, clear communication, cleanup, and standing behind the work. No invented years in business, review counts, awards or certifications.' },
  { key: 'process', label: 'Our process', instruction: 'Write an "our process" page: what happens from the first call to the finished job — inspection, written proposal, scheduling, the work itself, cleanup, walkthrough, and how payment works at each step in general terms (no amounts, no percentages, no dates).' },
  { key: 'about', label: 'About our company', instruction: 'Write an "about our company" page for a local, owner-run roofing and home-services company: local roots, the owner is involved in the work, one point of contact. No invented founding year, crew size, or service-area claims beyond "local".' },
  { key: 'warranty', label: 'Our warranty promise', instruction: 'Write a warranty promise page in plain words: we stand behind our workmanship, if something we installed fails because of how we installed it we come back and make it right, and manufacturer materials carry their own warranties. Do NOT state any number of years or any specific coverage length.' },
  { key: 'next', label: 'What happens next', instruction: 'Write a "what happens next" page for a customer who just signed: how scheduling works, what to expect on the day, how we protect the property, cleanup, the final walkthrough, and how to reach us with questions. No dates, no amounts.' },
  { key: 'care', label: 'Caring for your new roof', instruction: 'Write a "caring for your new roof" page: simple seasonal checks a homeowner can do, keeping gutters clear, watching for missing shingles after storms, when to call us. General guidance only, no product claims.' },
];

const AI_SYSTEM = [
  'You write ONE page of a customer proposal for a local roofing / home-services company, in the rich-text subset the proposal uses:',
  '**bold**, *italic*, __underline__, a line starting with "- " is a bullet, a line starting with "1. " is a numbered item, {large}...{/large} makes a line bigger (use it once for the page heading).',
  'Write 120 to 260 words. Plain, warm, professional. No prices, no dollar amounts, no percentages, no dates, no phone numbers, no licence numbers, no warranty lengths, no review counts, no awards — if the instruction does not give a fact, do not invent it.',
  'Reply with the page text only — no JSON, no code fences, no commentary.',
].join('\n');

export function buildAiPagePrompt({ topicKey = '', instruction = '', companyName = '' } = {}) {
  const topic = AI_PAGE_TOPICS.find(t => t.key === topicKey) || null;
  const ask = String(instruction || '').trim() || topic?.instruction || '';
  if (!ask) return null;
  const company = String(companyName || '').trim();
  return {
    system: AI_SYSTEM,
    content: `${ask}${company ? `\nThe company is called ${company}.` : ''}\nWrite the page now.`,
    topic_label: topic?.label || 'Custom page',
  };
}

// The model's reply becomes editor text: strip code fences and cap at the rich-text limit.
export function cleanAiPage(text) {
  let s = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  s = s.replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/, '').trim();
  return s.slice(0, 8000);
}
