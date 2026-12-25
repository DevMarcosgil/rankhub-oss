import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureHomepage } from '../src/seo/market-render.js';

const domain = 'cedarroofing.com';
const root = 'https://www.cedarroofing.com/';
const json = value => '<script type="application/ld+json">' + JSON.stringify(value) + '</script>';
const metadata = {
  '@context': 'https://schema.org', '@graph': [
    { '@type': 'Person', name: 'Hidden Sample', sameAs: ['https://www.linkedin.com/in/personal'] },
    { '@type': 'Organization', name: 'Unrelated Builders LLC', url: 'https://notours.example.org/' },
    {
      '@type': ['LocalBusiness', 'RoofingContractor'], '@id': root + '#organization', url: root,
      name: 'Cedar Roofing', legalName: 'Cedar Roofing LLC', foundingDate: '2009-05-06',
      founder: { '@type': 'Person', name: 'Hidden Sample' }, taxID: 'secret-marker', telephone: '555-555-9901',
      email: 'hidden@example.org', numberOfEmployees: { '@type': 'QuantitativeValue', value: 22 },
      address: {
        '@type': 'PostalAddress', streetAddress: '77 Private Street', postalCode: '10001',
        addressLocality: 'Boulder', addressRegion: 'CO', addressCountry: 'US'
      },
      areaServed: [{ '@type': 'City', name: 'Longmont' }, { '@type': 'Person', name: 'Hidden Sample' }],
      aggregateRating: { '@type': 'AggregateRating', ratingValue: '4.8', reviewCount: 93, bestRating: 5 },
      review: [{ author: 'Hidden Sample', reviewBody: 'secret-marker' }],
      sameAs: ['https://www.linkedin.com/company/cedar-roofing/?trk=secret-marker',
        'https://www.linkedin.com/in/hidden-sample', 'https://instagram.com/cedarroofing/?igsh=secret-marker'],
    }
  ]
};

async function capture(html) {
  const calls = [];
  const page = await captureHomepage(domain, {
    env: { FIRECRAWL_API_KEY: 'fixture' }, authorized: async () => true,
    request: async url => new Response(url.endsWith('/robots.txt') ? '' : '<title>Public</title>'),
    http: async (url, opts) => {
      calls.push(url); assert.equal(JSON.parse(opts.body).url, 'https://' + domain + '/');
      return Response.json({ success: true, data: { html: '<title>Cedar Roofing</title>' + html, metadata: { sourceURL: root } } });
    },
  });
  assert.equal(calls.length, 1);
  return page;
}

test('Firecrawl capture keeps only declared company facts and first-party business links, with no extra provider request', async () => {
  const page = await capture(json(metadata) + '<a href="https://www.facebook.com/cedarroofing?ref=secret-marker">Facebook</a>' +
    '<a href="https://instagram.com/cedarroofing/">Follow us</a><a href="/team/hidden-sample">Hidden Sample</a>');
  assert.equal(page.url, root);
  assert.doesNotMatch(JSON.stringify(page), /Hidden Sample|secret-marker|555-555|hidden@|Private Street|10001|Unrelated Builders|hidden-sample/);
  const { companySiteSignals } = await import('../src/seo/company-site-signals.js');
  const facts = companySiteSignals(domain, page);
  assert.ok(facts.some(s => s.kind === 'identity' && s.value === 'Cedar Roofing LLC' && s.url === root));
  assert.ok(facts.some(s => s.kind === 'identity' && s.value === '2009'));
  assert.ok(facts.some(s => s.kind === 'team' && s.value === '22'));
  assert.ok(facts.some(s => s.kind === 'offices' && s.value === 'Boulder, CO, US'));
  assert.ok(facts.some(s => s.kind === 'offices' && s.value === 'Longmont'));
  assert.ok(facts.some(s => s.kind === 'reviews' && s.value.includes('4.8') && s.value.includes('93')));
  const profiles = facts.filter(s => s.kind === 'social');
  assert.equal(profiles.length, 3);
  assert.ok(profiles.some(s => s.url === 'https://www.linkedin.com/company/cedar-roofing/'));
  for (const fact of facts) {
    assert.deepEqual(Object.keys(fact).sort(), ['kind', 'label', 'observedOn', 'source', 'url', 'value']);
    assert.ok(Object.values(fact).every(v => typeof v === 'string' && v.length));
    assert.equal(fact.observedOn, page.observedAt.slice(0, 10));
    assert.match(fact.source, /Firecrawl/);
  }
});

test('malformed JSON, outsider profiles, lookalike hosts and contact records are excluded', async () => {
  const { companySiteSignals } = await import('../src/seo/company-site-signals.js');
  const unsafe = [
    'javascript:alert(1)', 'https://instagram.com.attacker.org/cedarroofing', 'https://linkedin.com/in/person',
    'https://facebook.com/share.php?profile=cedarroofing', 'https://x.com/intent/tweet', 'https://example.org/sales',
    'https://viewer:secret@facebook.com/cedarroofing', 'https://facebook.com/hidden-sample',
    'https://www.youtube.com/watch?v=private', 'https://instagram.com/p/cedarroofing',
    'https://tiktok.com/@random-person', 'https://www.linkedin.com/company/unrelated-corp',
  ];
  const body = unsafe.map(url => '<a href="' + url + '">Unknown</a>').join('');
  const raw = {
    '@type': 'Organization', url: root, legalName: 'Hidden Sample', name: 'owner@example.org',
    foundingDate: '2200-12-12', address: { streetAddress: 'Hidden Sample' }, sameAs: unsafe.slice(0, -1),
    numberOfEmployees: -2, aggregateRating: { ratingValue: 8, bestRating: 5, reviewCount: -1 }
  };
  const page = await capture('<script type="application/ld+json">{bad</script>' + json(raw) + body);
  assert.deepEqual(companySiteSignals(domain, page), []);
  assert.deepEqual(companySiteSignals(domain, { ...page, url: 'https://www.cedarroofing.com.evil.org/' }), []);
  assert.deepEqual(companySiteSignals(domain, { ...page, observedAt: '2025-02-31' }), []);
  assert.deepEqual(companySiteSignals(domain, { ...page, status: 'restricted' }), []);
});

test('legacy captures yield only dated same-site service changes and never trust external labels', async () => {
  const { companySiteSignals } = await import('../src/seo/company-site-signals.js');
  const page = {
    status: 'observed', observedAt: '2026-02-10T11:00:00.000Z', url: root,
    links: [{ url: root + 'services/gutter-repair/?auth=secret', label: 'Hidden Sample' },
    { url: root + 'roof-repair/' }, { url: root + 'people/roofing' }, { url: 'https://fake.cedarroofing.com/services/roofing' }]
  };
  const changes = { previousDate: '2026-01-12T11:00:00.000Z', added: [page.links[0]], missing: [{ url: root + 'services/siding' }] };
  const signals = companySiteSignals(domain, page, changes);
  assert.equal(signals.length, 3);
  assert.ok(signals.some(s => s.kind === 'content' && /new/i.test(s.label) && s.url === root + 'services/gutter-repair/'));
  assert.ok(signals.some(s => /missing|absent/i.test(s.label) && s.value.includes('siding') && s.url === root));
  assert.doesNotMatch(JSON.stringify(signals), /secret|Hidden Sample|fake|people/);
});

test('high confidence profiles, regulator and map links remain references rather than a license or verified listing', async () => {
  const { companySiteSignals } = await import('../src/seo/company-site-signals.js');
  const page = await capture(json({ '@type': 'Organization', legalName: 'Cedar Roofing LLC', foundingDate: '2012' }) +
    '<a href="https://www.cslb.ca.gov/">Board</a><a href="https://www.google.com/maps/place/Cedar+Roofing">Map</a>' +
    '<a href="https://www.trustpilot.com/review/cedarroofing.com">Ratings</a>' +
    '<a href="https://instagram.com/cedarroofing_unofficial">Fan account</a><a href="https://x.com/notcedarroofing">Unrelated</a>');
  const facts = companySiteSignals(domain, page);
  assert.ok(facts.some(s => s.kind === 'identity' && s.value === 'Cedar Roofing LLC'));
  assert.ok(facts.some(s => s.kind === 'maps' && s.url.endsWith('/maps/place/Cedar+Roofing')));
  assert.ok(facts.some(s => s.kind === 'permits' && s.label.includes('Agency')));
  assert.ok(facts.some(s => s.kind === 'reviews' && s.label.includes('Trustpilot')));
  assert.doesNotMatch(JSON.stringify(facts), /unofficial|notcedarroofing/);
});

test('sensitive titles and bylines are discarded while the declared company survives', async () => {
  const page = await captureHomepage(domain, {
    env: { FIRECRAWL_API_KEY: 'fixture' }, authorized: async () => true,
    request: async () => new Response('<title>Available</title>'),
    http: async () => Response.json({
      success: true, data: {
        html:
          '<title>Call 555-555-1212</title><h1>Owner · Hidden Sample</h1><a href="/news">By Hidden Sample</a>' + json(metadata)
      }
    }),
  });
  assert.equal(page.status, 'observed');
  assert.doesNotMatch(JSON.stringify(page), /555-555|Hidden Sample/);
  assert.equal(page.business.companies[0].legalName, 'Cedar Roofing LLC');
});
