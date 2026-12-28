// Renderer for the ad-matched landing pages (Dec 15, 2026).
//
// Pure functions: catalog data in, HTML/text out. Follows the house public
// page pattern (standalone document, /static stylesheet, blueprint navy/amber
// identity shared with views/public/vertical-agent.ejs). Every page uses the
// blueprint skeleton: benefit H1 -> problem -> "how it works" 3 steps ->
// feature blocks -> proof band -> internal-link mesh -> FAQ block (with
// FAQPage schema) -> CTA band. JSON-LD is emitted at the end of <body> so
// the visible copy always leads the machine layer.

import { ALL_MARKETING_PAGES } from './catalog.js';

export const AD_CLUSTERS = [
  { id: 'roof-measurement-reports', label: 'Roof measurement reports', source: 'Roofr (creatives running since Feb 2023)' },
  { id: 'proposals-that-win-jobs', label: 'Proposals that win jobs / quote-to-contract', source: 'Roofr, Leap, AccuLynx' },
  { id: 'free-estimate-templates', label: 'Free estimate/proposal/contract templates', source: 'Jobber, AccuLynx lead-magnet ads' },
  { id: 'instant-homeowner-estimator', label: 'Instant homeowner estimator widget', source: 'Roofr Instant Estimator' },
  { id: 'trade-software-roofing', label: 'Per-trade software: roofing', source: 'ServiceTitan, AccuLynx, Housecall Pro, Leap' },
  { id: 'trade-software-property', label: 'Per-trade software: property management', source: 'ServiceTitan per-trade matrix pattern' },
  { id: 'trade-software-facilities', label: 'Per-trade software: facilities', source: 'ServiceTitan per-trade matrix pattern' },
  { id: 'trade-software-remodeling', label: 'Per-trade software: remodeling', source: 'Leap, ServiceTitan per-trade matrix pattern' },
  { id: 'all-in-one-platform', label: 'All-in-one platform / see how it works', source: 'ServiceTitan, Jobber, Housecall Pro' },
  { id: 'contractor-crm', label: 'Contractor CRM (free-trial intent)', source: 'JobNimbus, AccuLynx' },
  { id: 'ai-answers-and-reporting', label: 'Reporting dashboards + plain-language AI answers', source: 'JobNimbus analytics ads' },
  { id: 'vendor-ai-assistants', label: 'Vendor AI assistants', source: 'Housecall Pro, CompanyCam' },
  { id: 'ai-approval-safety', label: 'AI safety / approval model (the counter-position)', source: 'Counter to the vendor-AI autonomy pitch' },
  { id: 'photo-documentation', label: 'Job-site photo documentation', source: 'CompanyCam' },
  { id: 'ai-receptionist-missed-calls', label: 'AI receptionist / never miss a call', source: 'Roofr AI Receptionist, Housecall Pro' },
  { id: 'invoicing-and-payments', label: 'Invoicing & getting paid', source: 'Jobber, Roofr Payments, Housecall Pro' },
  { id: 'scheduling-and-dispatch', label: 'Scheduling & dispatch', source: 'ServiceTitan sitelinks, Jobber' },
  { id: 'lead-follow-up-automation', label: 'Lead follow-up automation', source: 'JobNimbus, Jobber' },
  { id: 'spanish-bilingual', label: 'Spanish / bilingual product', source: 'Roofr /es/ landers, Jobber /es/' },
  { id: 'published-pricing', label: 'Published pricing (the universal sitelink)', source: 'Nearly every incumbent ad carries a pricing sitelink' },
];

const PATHS = new Set(ALL_MARKETING_PAGES.map((p) => p.path));
const BY_PATH = new Map(ALL_MARKETING_PAGES.map((p) => [p.path, p]));

const esc = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function twinPath(path) {
  const twin = path.startsWith('/es/') ? path.slice(3) : `/es${path}`;
  return PATHS.has(twin) ? twin : null;
}

const STR = {
  en: {
    skip: 'Skip to content',
    nav: [['/features/ai-harness', 'AI Harness'], ['/features/job-board', 'Job Board'], ['/for/roofers', 'For Roofers'], ['/pricing', 'Pricing'], ['/founding', 'Why HarnessBiz']],
    howTitle: 'How does it work in HarnessBiz?',
    problemEyebrow: 'The problem',
    proofEyebrow: 'Proof',
    connectsTitle: 'What it connects to',
    connectsEyebrow: 'Keep exploring',
    faqHeading: 'Frequently asked questions',
    member: 'Open my workspace',
    create: 'Create a workspace',
    apply: 'Apply for Hosted',
    signin: 'Sign in',
    invite: 'Apply for a hosted workspace — your whole team included; the application takes two minutes.',
    langName: 'Español',
    footerTag: 'Built by a working Kentucky contractor. Run by his own companies first.',
    featuresTitle: 'What you get',
  },
  es: {
    skip: 'Saltar al contenido',
    nav: [['/es/features/ai-harness', 'Arnés de IA'], ['/es/features/job-board', 'Tablero'], ['/for/roofers', 'Para Techadores'], ['/es/pricing', 'Precios'], ['/founding', 'Por qué HarnessBiz']],
    howTitle: '¿Cómo funciona en HarnessBiz?',
    problemEyebrow: 'El problema',
    proofEyebrow: 'Prueba',
    connectsTitle: 'Con qué se conecta',
    connectsEyebrow: 'Sigue explorando',
    faqHeading: 'Preguntas frecuentes',
    member: 'Abrir mi espacio',
    create: 'Crear un espacio',
    apply: 'Solicitar Hospedado',
    signin: 'Iniciar sesión',
    invite: 'Solicita un espacio hospedado — todo tu equipo incluido; la solicitud toma dos minutos y guarda tu territorio.',
    langName: 'English',
    footerTag: 'Hecho por un contratista en activo de Kentucky. Operado primero por sus propias empresas.',
    featuresTitle: 'Lo que obtienes',
  },
};

function schemaFor(page, origin) {
  const graph = [
    {
      '@type': 'SoftwareApplication',
      name: 'HarnessBiz',
      applicationCategory: 'BusinessApplication',
      operatingSystem: 'Web',
      url: `${origin}${page.path}`,
      description: page.metaDescription,
    },
    {
      '@type': 'FAQPage',
      mainEntity: page.faqs.map((f) => ({
        '@type': 'Question',
        name: f.q,
        acceptedAnswer: { '@type': 'Answer', text: f.a },
      })),
    },
    {
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'HarnessBiz', item: `${origin}/` },
        { '@type': 'ListItem', position: 2, name: page.eyebrow, item: `${origin}${page.path}` },
      ],
    },
  ];
  return JSON.stringify({ '@context': 'https://schema.org', '@graph': graph });
}

export function renderMarketingPage(page, { origin = 'https://ops.example.com', signupEnabled = false, member = false } = {}) {
  const s = STR[page.lang] || STR.en;
  const twin = twinPath(page.path);
  // Dec 20, 2026 (copy updated Dec 23, 2026 for the app-only model): while
  // paid self-signup is dark, /signup IS the hosted application — a working capture, not a dead end. Signed-out CTAs land
  // there in every state; members go to their workspace.
  const entry = member ? '/library' : '/signup';
  const cta = member ? s.member : signupEnabled ? s.create : s.apply;
  const steps = page.steps.map((st, i) => `
        <li class="step"><span class="step-n">${i + 1}</span><div><h3>${esc(st.t)}</h3><p>${esc(st.b)}</p></div></li>`).join('');
  const features = page.features.map((f) => `
        <div class="card"><h3>${esc(f.t)}</h3><p>${esc(f.b)}</p></div>`).join('');
  const connects = (page.connects || []).map((target) => {
    const targetPage = BY_PATH.get(target);
    const label = targetPage ? targetPage.eyebrow : target;
    return `<a class="mesh-link" href="${esc(target)}">${esc(label)} <span aria-hidden="true">→</span></a>`;
  }).join('\n        ');
  const faqs = page.faqs.map((f) => `
        <details class="faq"><summary>${esc(f.q)}</summary><p>${esc(f.a)}</p></details>`).join('');
  const alternates = twin
    ? `\n  <link rel="alternate" hreflang="${page.lang === 'es' ? 'en' : 'es'}" href="${esc(origin)}${esc(twin)}" />\n  <link rel="alternate" hreflang="${page.lang}" href="${esc(origin)}${esc(page.path)}" />\n  <link rel="alternate" hreflang="x-default" href="${esc(origin)}${esc(page.lang === 'es' ? twin : page.path)}" />`
    : '';
  return `<!doctype html>
<html lang="${page.lang}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="theme-color" content="#0c2339" />
  <meta name="description" content="${esc(page.metaDescription)}" />
  <title>${esc(page.title)} · HarnessBiz</title>
  <link rel="canonical" href="${esc(origin)}${esc(page.path)}" />${alternates}
  <meta property="og:title" content="${esc(page.title)}" />
  <meta property="og:description" content="${esc(page.metaDescription)}" />
  <meta property="og:type" content="website" />
  <meta property="og:url" content="${esc(origin)}${esc(page.path)}" />
  <link rel="stylesheet" href="/static/marketing.css" />
</head>
<body>
<a class="skip" href="#main">${esc(s.skip)}</a>
<div class="blueprint">
  <header class="wrap">
    <a class="wordmark" href="/" aria-label="HarnessBiz home">
      <svg width="37" height="34" viewBox="0 0 37 34" fill="none" aria-hidden="true"><path d="M2 4l12 25L27 4h-7L14 16 8 4Z" fill="#ffbd4e"/><path d="M20 29l8-16 7 16h-6l-1-3-2 3Z" fill="currentColor"/></svg>
      HarnessBiz
    </a>
    <nav aria-label="Marketing">
      ${s.nav.map(([href, label]) => `<a href="${esc(href)}">${esc(label)}</a>`).join('\n      ')}
      ${twin ? `<a href="${esc(twin)}" lang="${page.lang === 'es' ? 'en' : 'es'}">${esc(s.langName)}</a>` : ''}
    </nav>
    <a class="sign-in" href="${esc(entry)}">${esc(cta)} <span aria-hidden="true">→</span></a>
  </header>
  <main id="main">
    <section class="hero wrap" aria-labelledby="headline">
      <p class="eyebrow">${esc(page.eyebrow)}</p>
      <h1 id="headline">${esc(page.h1)}</h1>
      <p class="intro">${esc(page.intro)}</p>
      <div class="actions">
        <a class="button" href="${esc(entry)}">${esc(cta)} <span aria-hidden="true">→</span></a>
        <a class="jump" href="#faq">${esc(s.faqHeading)} <span aria-hidden="true">↓</span></a>
      </div>
      ${!member && !signupEnabled ? `<p class="invite">${esc(s.invite)}</p>` : ''}
    </section>
  </main>
</div>
<main>
  <section class="wrap block" aria-labelledby="problem-title">
    <p class="eyebrow">${esc(s.problemEyebrow)}</p>
    <h2 id="problem-title">${esc(page.problem.heading)}</h2>
    <p class="lede">${esc(page.problem.body)}</p>
  </section>
  <section class="wrap block" aria-labelledby="how-title">
    <p class="eyebrow">${esc(page.eyebrow)}</p>
    <h2 id="how-title">${esc(s.howTitle)}</h2>
    <ol class="steps">${steps}
    </ol>
  </section>
  <section class="wrap block" aria-labelledby="features-title">
    <p class="eyebrow">${esc(page.eyebrow)}</p>
    <h2 id="features-title">${esc(s.featuresTitle)}</h2>
    <div class="grid">${features}
    </div>
  </section>
  <section class="night" aria-labelledby="proof-title">
    <div class="wrap block">
      <p class="eyebrow">${esc(s.proofEyebrow)}</p>
      <h2 id="proof-title">${esc(page.proof.heading)}</h2>
      <p class="lede">${esc(page.proof.body)}</p>
    </div>
  </section>
  <section class="wrap block" aria-labelledby="connects-title">
    <p class="eyebrow">${esc(s.connectsEyebrow)}</p>
    <h2 id="connects-title">${esc(s.connectsTitle)}</h2>
    <div class="mesh">
        ${connects}
    </div>
  </section>
  <section class="wrap block" id="faq" aria-labelledby="faq-title">
    <p class="eyebrow">${esc(page.eyebrow)}</p>
    <h2 id="faq-title">${esc(s.faqHeading)}</h2>
    ${faqs}
  </section>
  <section class="night" aria-labelledby="cta-title">
    <div class="wrap block cta-band">
      <h2 id="cta-title">${esc(page.ctaHeading)}</h2>
      <p class="lede">${esc(page.ctaBody)}</p>
      <div class="actions">
        <a class="button" href="${esc(entry)}">${esc(cta)} <span aria-hidden="true">→</span></a>
        <a class="jump" href="${page.lang === 'es' ? '/es/pricing' : '/pricing'}">${page.lang === 'es' ? 'Ver precios' : 'See pricing'} <span aria-hidden="true">→</span></a>
      </div>
    </div>
  </section>
</main>
<footer class="wrap site-footer">
  <p>${esc(s.footerTag)}</p>
  <p><a href="/verticalagent">HarnessBiz</a> · <a href="/founding">Why HarnessBiz</a> · <a href="/trust">Trust &amp; status</a> · <a href="/support">Support</a> · <a href="/terms">Terms</a> · <a href="/privacy">Privacy</a> · <a href="/faq">FAQ</a> · <a href="/changelog">Changelog</a></p>
</footer>
<script type="application/ld+json">${schemaFor(page, origin)}</script>
</body>
</html>`;
}

export function renderLlmsTxt(origin = 'https://ops.example.com') {
  const lines = [
    '# HarnessBiz',
    '',
    '> HarnessBiz is the business harness for contractors and local service companies: jobs, customers, estimates, invoices, schedule, money and phone in one workspace — with the customer\'s own AI connected over MCP to work it. Flat pricing per workspace, no per-seat charges, no AI credit meter. Built and run by a working Kentucky contractor.',
    '',
    '## Feature pages',
    '',
  ];
  for (const p of ALL_MARKETING_PAGES.filter((x) => x.lang === 'en')) {
    lines.push(`- [${p.title}](${origin}${p.path}): ${p.metaDescription}`);
  }
  lines.push('', '## Páginas en español', '');
  for (const p of ALL_MARKETING_PAGES.filter((x) => x.lang === 'es')) {
    lines.push(`- [${p.title}](${origin}${p.path}): ${p.metaDescription}`);
  }
  lines.push('', '## About this file', '');
  lines.push('This file follows the llms.txt proposal: a Markdown index of key pages for the AI engines and browsing tools that read it. Google Search does not use llms.txt.');
  lines.push('');
  return lines.join('\n');
}

export function buildAdManifest() {
  return {
    generated: '2026-12-15',
    source: 'rankhub-features-pages-blueprint-2026-12-15.md + ADS ADDENDUM (DataForSEO Transparency Center pulls, Dec 15 2026)',
    clusters: AD_CLUSTERS,
    pages: ALL_MARKETING_PAGES.map((p) => ({
      path: p.path,
      lang: p.lang,
      cluster: p.cluster,
      alsoCovers: p.alsoCovers || [],
      title: p.title,
      keywords: p.keywords,
      adAngles: p.adAngles,
    })),
  };
}
