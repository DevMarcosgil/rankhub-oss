// Website Builder WB-2 — the template catalog (flag WEBSITE_BUILDER).
// Four original templates, each a multi-page kit (spec §3.1 WB-2 scope:
// Summit Lead, Trade Pro, Clean Local, One-Page Link). Designs are original
// work informed by WordPress starter-template patterns (Astra/Divi/Kadence
// taxonomy, Gutenberg theme.json-style design tokens) — no copied code or
// assets. A template is data: tokens + pages[] + sections[] (spec §3.3).
// The renderer (render.js) turns a snapshot of this shape into static HTML.

let n = 0;
const sec = (type, props = {}) => ({ id: `s${++n}`, type, props });
const page = (slug, title, sections) => ({ slug, title, sections });

const TOKENS_BASE = {
  fontDisplay: 'Georgia, "Times New Roman", serif',
  fontBody: 'system-ui, -apple-system, "Segoe UI", sans-serif',
  radius: '14px',
};

export const TEMPLATES = [
  {
    slug: 'summit-lead',
    name: 'Summit Lead',
    category: 'Landing Page',
    description: 'Dark premium landing page, phone-first, estimate form above the fold. Built for roofing and contractor lead generation.',
    tokens: { ...TOKENS_BASE, primary: '#0b1f3a', accent: '#f5a623', bg: '#0b1f3a', surface: '#12294d', text: '#f4f6fb', muted: '#aebad0' },
    pages: [
      page('home', 'Home', [
        sec('hero', { heading: 'A roof you never have to worry about again.', subtext: 'Free inspections, straight answers, and work backed in writing. Tell us where to look and we will be there.', cta_text: 'Get my free estimate', cta_href: '#contact', form: true }),
        sec('services', { heading: 'What we do', items: [
          { title: 'Roof repair', text: 'Leaks, storm damage and worn-out sections — found fast, fixed right.' },
          { title: 'Full replacement', text: 'Shingle, metal and TPO systems installed by our own crews.' },
          { title: 'Gutters & drainage', text: 'Gutters, guards and drainage that keep water away from the house.' },
        ] }),
        sec('testimonials', { heading: 'Neighbors who called us first', source: 'snapshot', items: [] }),
        sec('faq', { heading: 'Straight answers', items: [
          { title: 'How much does an inspection cost?', text: 'Inspections are free. You get photos and a written summary either way.' },
          { title: 'How fast can you come out?', text: 'Most inspections are scheduled within two business days.' },
        ] }),
        sec('contact', { heading: 'Get your free estimate', subtext: 'Leave your details and we will call you back to schedule.', form: true }),
      ]),
      page('services', 'Services', [
        sec('hero', { heading: 'Services', subtext: 'Everything your roof and gutters need, from one crew.', cta_text: 'Get a free estimate', cta_href: '#contact' }),
        sec('services', { heading: 'Our services', items: [
          { title: 'Roof repair', text: 'Leaks, storm damage and worn-out sections — found fast, fixed right.' },
          { title: 'Full replacement', text: 'Shingle, metal and TPO systems installed by our own crews.' },
          { title: 'Inspections', text: 'Free inspections with photos and a written summary.' },
        ] }),
        sec('contact', { heading: 'Talk to us', form: true }),
      ]),
      page('reviews', 'Reviews', [
        sec('hero', { heading: 'Reviews', subtext: 'What homeowners say after the work is done.', cta_text: 'Become the next one', cta_href: '#contact' }),
        sec('testimonials', { heading: 'Recent reviews', source: 'snapshot', items: [] }),
        sec('contact', { heading: 'Get your free estimate', form: true }),
      ]),
      page('contact', 'Contact', [
        sec('contact', { heading: 'Contact us', subtext: 'Call, or leave a message and we will call you.', form: true }),
      ]),
    ],
  },
  {
    slug: 'trade-pro',
    name: 'Trade Pro',
    category: 'Business',
    description: 'Full service-company site: hero, services, work gallery, reviews, service stats and contact. The flagship for trades.',
    tokens: { ...TOKENS_BASE, primary: '#123c2b', accent: '#e8b33c', bg: '#ffffff', surface: '#f2f5f1', text: '#17251d', muted: '#5c6d62' },
    pages: [
      page('home', 'Home', [
        sec('hero', { heading: 'Done right the first time.', subtext: 'Licensed, insured, and local. Browse our work, read real reviews, and book in one tap.', cta_text: 'See our work', cta_href: '#work' }),
        sec('services', { heading: 'Services', items: [
          { title: 'Repairs', text: 'Fast, warranted repairs for homes and commercial buildings.' },
          { title: 'Installations', text: 'New systems designed for the building and the budget.' },
          { title: 'Maintenance', text: 'Scheduled care that catches small problems early.' },
        ] }),
        sec('gallery', { heading: 'Recent work', items: [] }),
        sec('stats', { heading: 'By the numbers', items: [
          { title: 'Years in business', text: 'Serving the area season after season.' },
          { title: 'Jobs completed', text: 'Homes and buildings across the region.' },
          { title: 'Warranty', text: 'Craftsmanship backed in writing on every job.' },
        ] }),
        sec('testimonials', { heading: 'What customers say', source: 'snapshot', items: [] }),
        sec('cta', { heading: 'Ready when you are.', subtext: 'One call gets a real person and a straight quote.', cta_text: 'Contact us', cta_href: '#contact' }),
        sec('contact', { heading: 'Contact', form: true }),
      ]),
      page('services', 'Services', [
        sec('hero', { heading: 'Services', subtext: 'Repairs, installations and maintenance.', cta_text: 'Book a visit', cta_href: '#contact' }),
        sec('services', { heading: 'What we offer', items: [
          { title: 'Repairs', text: 'Fast, warranted repairs for homes and commercial buildings.' },
          { title: 'Installations', text: 'New systems designed for the building and the budget.' },
          { title: 'Maintenance', text: 'Scheduled care that catches small problems early.' },
        ] }),
        sec('contact', { heading: 'Book a visit', form: true }),
      ]),
      page('work', 'Our Work', [
        sec('hero', { heading: 'Our work', subtext: 'Recent jobs, photographed by our own crews.', cta_text: 'Start yours', cta_href: '#contact' }),
        sec('gallery', { heading: 'Gallery', items: [] }),
        sec('contact', { heading: 'Start your project', form: true }),
      ]),
      page('reviews', 'Reviews', [
        sec('hero', { heading: 'Reviews', subtext: 'Real customers, real jobs.', cta_text: 'Join them', cta_href: '#contact' }),
        sec('testimonials', { heading: 'Recent reviews', source: 'snapshot', items: [] }),
        sec('contact', { heading: 'Get a quote', form: true }),
      ]),
      page('contact', 'Contact', [
        sec('contact', { heading: 'Contact us', subtext: 'We answer during business hours and return every message.', form: true }),
      ]),
    ],
  },
  {
    slug: 'clean-local',
    name: 'Clean Local',
    category: 'Business',
    description: 'Light, fast, minimal local-service site in the Astra style. Any local service: plumbing, HVAC, cleaning, tree work.',
    tokens: { ...TOKENS_BASE, fontDisplay: 'system-ui, -apple-system, "Segoe UI", sans-serif', primary: '#0f5e6b', accent: '#ff7a59', bg: '#ffffff', surface: '#f4f8f8', text: '#14232a', muted: '#5f747c' },
    pages: [
      page('home', 'Home', [
        sec('hero', { heading: 'Local help, without the runaround.', subtext: 'Up-front pricing, tidy work, and a crew that shows up when promised.', cta_text: 'Book now', cta_href: '#contact' }),
        sec('features', { heading: 'Why neighbors pick us', items: [
          { title: 'Up-front pricing', text: 'You approve the price before any work starts.' },
          { title: 'On time', text: 'Real arrival windows, and a call if anything changes.' },
          { title: 'Tidy finish', text: 'We leave the place cleaner than we found it.' },
        ] }),
        sec('services', { heading: 'Services', items: [
          { title: 'Repairs', text: 'Most repairs finished in a single visit.' },
          { title: 'Installations', text: 'New equipment fitted, tested and explained.' },
          { title: 'Check-ups', text: 'Seasonal check-ups that prevent breakdowns.' },
        ] }),
        sec('testimonials', { heading: 'Kind words', source: 'snapshot', items: [] }),
        sec('contact', { heading: 'Book a visit', form: true }),
      ]),
      page('services', 'Services', [
        sec('hero', { heading: 'Services', subtext: 'Simple menu, honest prices.', cta_text: 'Book now', cta_href: '#contact' }),
        sec('services', { heading: 'What we do', items: [
          { title: 'Repairs', text: 'Most repairs finished in a single visit.' },
          { title: 'Installations', text: 'New equipment fitted, tested and explained.' },
          { title: 'Check-ups', text: 'Seasonal check-ups that prevent breakdowns.' },
        ] }),
        sec('contact', { heading: 'Book a visit', form: true }),
      ]),
      page('about', 'About', [
        sec('about', { heading: 'A small local team', body: 'We live here, we work here, and our name is on every job. No call centers, no subcontractor roulette — the people who quote your job are the people who do it.' }),
        sec('contact', { heading: 'Say hello', form: true }),
      ]),
      page('contact', 'Contact', [
        sec('contact', { heading: 'Contact', subtext: 'Tell us what you need and when.', form: true }),
      ]),
    ],
  },
  {
    slug: 'one-page-link',
    name: 'One-Page Link',
    category: 'One-Page',
    description: 'Link-in-bio / digital business card with booking CTA and reviews. The fastest publish in the catalog.',
    tokens: { ...TOKENS_BASE, primary: '#1d1b16', accent: '#c8f169', bg: '#1d1b16', surface: '#2a2721', text: '#f5f2ea', muted: '#b8b2a4' },
    pages: [
      page('home', 'Home', [
        sec('hero', { heading: 'Your business, one link.', subtext: 'Everything a customer needs — call, book, reviews, directions — on one fast page.', cta_text: 'Book now', cta_href: '#contact' }),
        sec('links', { heading: 'Quick links', items: [
          { title: 'Call us', text: 'Tap to call the office.' },
          { title: 'Get an estimate', text: 'Two-minute form, real reply.' },
          { title: 'See our work', text: 'Photos from recent jobs.' },
          { title: 'Leave a review', text: 'It takes thirty seconds and helps a lot.' },
        ] }),
        sec('testimonials', { heading: 'What people say', source: 'snapshot', items: [] }),
        sec('contact', { heading: 'Get in touch', form: true }),
      ]),
    ],
  },
];

export function getTemplate(slug) {
  return TEMPLATES.find((t) => t.slug === slug) || null;
}

// A fresh, deep-copied snapshot for a new site, with the project's real
// business name filled in (never invented copy beyond the template's own).
export function snapshotFromTemplate(template, { businessName = '' } = {}) {
  const snap = JSON.parse(JSON.stringify({ template: template.slug, tokens: template.tokens, pages: template.pages }));
  if (businessName) snap.businessName = businessName;
  return snap;
}
