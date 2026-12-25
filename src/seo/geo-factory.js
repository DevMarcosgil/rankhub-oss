/**
 * AI SEO (GEO) & Service x City Page Factory for RankHub SEO Fix Engine (Wave 2).
 *
 * Guardrails:
 * - Zero invented prices (cost_cents is always null unless explicitly supplied by project data).
 * - Zero invented warranty years, material gauges, or fake projects.
 * - SEO titles strictly enforced <= 60 characters.
 */

function cleanText(val) {
  return String(val || '').replace(/\s+/g, ' ').trim();
}

function clampSeoTitle(title, maxLen = 60) {
  const t = cleanText(title);
  if (t.length <= maxLen) return t;
  return `${t.slice(0, maxLen - 1).trim()}…`;
}

export function buildLlmsTxt({
  brand = '',
  domain = '',
  phone = '',
  serviceArea = [],
  services = [],
  keyPages = [],
  credentials = [],
} = {}) {
  const cleanDomain = String(domain || '').trim().replace(/\/+$/, '');
  const lines = [
    `# ${cleanText(brand)}`,
    '',
    `> Local service provider serving ${serviceArea.map(cleanText).filter(Boolean).join(', ') || 'our service area'}.`,
    '',
    '## Contact',
    `- Website: ${cleanDomain}`,
    ...(phone ? [`- Phone: ${cleanText(phone)}`] : []),
    '',
  ];

  if (services.length) {
    lines.push('## Core Services');
    for (const svc of services) {
      const name = typeof svc === 'string' ? svc : svc.name;
      const desc = typeof svc === 'string' ? '' : (svc.description ? `: ${cleanText(svc.description)}` : '');
      lines.push(`- ${cleanText(name)}${desc}`);
    }
    lines.push('');
  }

  if (credentials.length) {
    lines.push('## Verified Credentials');
    for (const cred of credentials) {
      lines.push(`- ${cleanText(cred)}`);
    }
    lines.push('');
  }

  if (keyPages.length) {
    lines.push('## Key Pages');
    for (const p of keyPages) {
      const url = p.url?.startsWith('http') ? p.url : `${cleanDomain}${p.url || ''}`;
      lines.push(`- [${cleanText(p.title || url)}](${url})${p.summary ? `: ${cleanText(p.summary)}` : ''}`);
    }
    lines.push('');
  }

  return lines.join('\n').trim() + '\n';
}

export function buildLocalSchemaGraph({
  businessType = 'RoofingContractor',
  brand = '',
  domain = '',
  phone = '',
  address = null,
  geo = null,
  priceRange = null,
  service = null,
  city = '',
  state = '',
  faqs = [],
} = {}) {
  const cleanDomain = String(domain || '').trim().replace(/\/+$/, '');
  const orgId = `${cleanDomain}/#organization`;
  const graph = [];

  const orgNode = {
    '@type': businessType,
    '@id': orgId,
    name: cleanText(brand),
    url: cleanDomain,
    ...(phone ? { telephone: cleanText(phone) } : {}),
    ...(priceRange ? { priceRange: cleanText(priceRange) } : {}),
    ...(address ? { address: { '@type': 'PostalAddress', ...address } } : {}),
    ...(geo && geo.latitude != null && geo.longitude != null
      ? { geo: { '@type': 'GeoCoordinates', latitude: Number(geo.latitude), longitude: Number(geo.longitude) } }
      : {}),
  };
  graph.push(orgNode);

  if (service && service.name) {
    graph.push({
      '@type': 'Service',
      name: cleanText(service.name),
      provider: { '@id': orgId },
      areaServed: cleanText([city, state].filter(Boolean).join(', ')),
      ...(service.description ? { description: cleanText(service.description) } : {}),
    });
  }

  if (Array.isArray(faqs) && faqs.length > 0) {
    graph.push({
      '@type': 'FAQPage',
      mainEntity: faqs
        .filter((f) => f && cleanText(f.question) && cleanText(f.answer))
        .map((f) => ({
          '@type': 'Question',
          name: cleanText(f.question),
          acceptedAnswer: {
            '@type': 'Answer',
            text: cleanText(f.answer),
          },
        })),
    });
  }

  return {
    '@context': 'https://schema.org',
    '@graph': graph,
  };
}

export function scoreAiOverviewAnswer(text = '', { city = '', serviceName = '' } = {}) {
  const cleaned = cleanText(text);
  const words = cleaned ? cleaned.split(' ').length : 0;
  const issues = [];
  let score = 100;

  if (words < 35) {
    score -= 30;
    issues.push('too_short_under_35_words');
  } else if (words > 65) {
    score -= 20;
    issues.push('too_long_over_65_words');
  }

  if (city && !cleaned.toLowerCase().includes(city.toLowerCase())) {
    score -= 15;
    issues.push('missing_city_entity');
  }

  if (serviceName && !cleaned.toLowerCase().includes(serviceName.toLowerCase())) {
    score -= 15;
    issues.push('missing_service_entity');
  }

  const fluffPattern = /\b(best in class|world-class|unparalleled|synergy|number one|#1)\b/i;
  if (fluffPattern.test(cleaned)) {
    score -= 15;
    issues.push('promotional_fluff_detected');
  }

  return {
    word_count: words,
    ideal_range: '45-55 words',
    score: Math.max(0, score),
    pass: score >= 75,
    issues,
  };
}

export function buildServiceCityDraft({
  brand = '',
  domain = '',
  phone = '',
  city = '',
  state = '',
  serviceName = '',
  serviceSlug = '',
  neighborhoods = [],
  directAnswer = '',
  faqs = [],
  address = null,
  geo = null,
} = {}) {
  const cleanCity = cleanText(city);
  const cleanState = cleanText(state);
  const cleanService = cleanText(serviceName);
  const cleanBrand = cleanText(brand);
  const slug = cleanText(serviceSlug || `${cleanService}-${cleanCity}-${cleanState}`)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

  const rawTitle = `${cleanService} in ${cleanCity}, ${cleanState} | ${cleanBrand}`;
  const seoTitle = clampSeoTitle(rawTitle, 60);
  const h1 = `${cleanService} in ${cleanCity}, ${cleanState}`;

  const fallbackAnswer = `${cleanBrand} provides ${cleanService.toLowerCase()} for property owners across ${cleanCity}, ${cleanState}${
    neighborhoods.length ? ` including ${neighborhoods.slice(0, 3).map(cleanText).join(', ')}` : ''
  }. Call ${cleanText(phone) || 'our team'} to schedule an on-site inspection, receive a documented scope of work, and get clear next steps without guesswork.`;

  const answerText = cleanText(directAnswer) || fallbackAnswer;
  const answerScore = scoreAiOverviewAnswer(answerText, { city: cleanCity, serviceName: cleanService });
  const schemaGraph = buildLocalSchemaGraph({
    brand: cleanBrand,
    domain,
    phone,
    address,
    geo,
    service: { name: `${cleanService} in ${cleanCity}, ${cleanState}`, description: answerText },
    city: cleanCity,
    state: cleanState,
    faqs,
  });

  const metaDescription = clampSeoTitle(
    `Need ${cleanService.toLowerCase()} in ${cleanCity}, ${cleanState}? ${cleanBrand} delivers on-site inspections and documented scopes. Call ${cleanText(phone)}.`,
    155,
  );

  return {
    slug,
    status: 'draft',
    cost_cents: null,
    h1,
    seo_title: seoTitle,
    meta_description: metaDescription,
    direct_answer: answerText,
    ai_overview_score: answerScore,
    neighborhoods: neighborhoods.map(cleanText).filter(Boolean),
    schema_json_ld: schemaGraph,
    cro_cta: {
      phone: cleanText(phone),
      sticky_bar_enabled: true,
      primary_label: 'Call for Inspection',
      secondary_label: 'Text Photos',
    },
  };
}
