// Failing-first pure math, PII firewall, attribution, readiness & protocol tests
// for the 2029 Field-to-Search & Agentic Bridge (zero DB, zero personal data).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  MIN_K_ANONYMITY,
  MIN_CITY_PROOF_JOBS,
  roundDiv,
  sha256Hex,
  containsPii,
  scrubEvidenceText,
  computeFieldPriceBand,
  scalePriceBandForQuantity,
  computeCityWorkProof,
  detectSnapshotDrift,
  classifyAcquisitionSurface,
  computeSurfaceAttribution,
  scoreAgenticReadiness,
  buildFieldEvidenceJsonLd,
  buildCombinedEvidenceJsonLd,
  buildPublicProofFeed,
  buildVerifiedAnswerBlockHtml,
  buildProjectLlmsTxt,
  buildProjectAgentCard,
} from '../src/seo/field-evidence-math.js';
import { auditLlmsTxt } from '../src/seo/aiseo-agentic-readiness.js';

test('sha256Hex matches node:crypto byte-for-byte (including UTF-8)', () => {
  for (const s of ['', 'abc', 'Lexington|Roofing|SQ|5|123456', 'Techo residencial — 555']) {
    assert.equal(sha256Hex(s), createHash('sha256').update(s, 'utf8').digest('hex'));
  }
});

test('roundDiv performs exact half-up BigInt rounding', () => {
  assert.equal(roundDiv(5n, 2n), 3n); // 2.5 -> 3
  assert.equal(roundDiv(3n, 2n), 2n); // 1.5 -> 2
  assert.equal(roundDiv(100001n, 2n), 50001n);
  assert.equal(roundDiv(100000n, 3n), 33333n);
  assert.equal(roundDiv(-5n, 2n), -3n);
});

test('containsPii and scrubEvidenceText block emails, phones, and street house numbers while keeping clean trade copy', () => {
  assert.equal(containsPii('Architectural Shingle Replacement in Lexington, KY'), false);
  assert.equal(containsPii('Contact owner@acmeroofing.example for details'), true);
  assert.equal(containsPii('Call (555) 010-0100 today'), true);
  assert.equal(containsPii('Call 555.010.0100 or 5550100100'), true);
  assert.equal(containsPii('Job completed at 1428 Oak Ridge Dr'), true);
  assert.equal(containsPii('742 Evergreen Ter tear-off'), true);
  assert.equal(scrubEvidenceText('Roof at 742 Evergreen Ter, call 555-010-0100, owner@acmeroofing.example'), 'Roof at [redacted-address], call [redacted-phone], [redacted-email]');
  assert.equal(containsPii(scrubEvidenceText('742 Evergreen Ter — 555-010-0100 — a@b.example')), false);
});

test('computeFieldPriceBand enforces k-anonymity floor (n >= 5) and returns exact cent quartiles + hash', () => {
  assert.equal(MIN_K_ANONYMITY, 5);
  const four = [
    { estimateId: 1, totalCents: 400000n, quantityMilli: 10000n, periodDay: '2026-10-01' },
    { estimateId: 2, totalCents: 450000n, quantityMilli: 10000n, periodDay: '2026-10-05' },
    { estimateId: 3, totalCents: 500000n, quantityMilli: 10000n, periodDay: '2026-10-10' },
    { estimateId: 4, totalCents: 550000n, quantityMilli: 10000n, periodDay: '2026-10-15' },
  ];
  const small = computeFieldPriceBand(four, { unitCode: 'SQ', city: 'Lexington', state: 'KY', serviceLabel: 'Shingle Replacement' });
  assert.equal(small.status, 'insufficient_sample');
  assert.equal(small.count, 4);
  assert.equal(small.required, 5);
  assert.equal(small.band, null);

  // 5 samples: unit rates = 40000, 45000, 50000, 55000, 60000 cents/SQ
  // nearest-rank Q1 = ceil(5*0.25)=2 -> 45000; Median = 50000; Q3 = ceil(5*0.75)=4 -> 55000
  const five = [...four, { estimateId: 5, totalCents: 600000n, quantityMilli: 10000n, periodDay: '2026-10-20' }];
  const ok5 = computeFieldPriceBand(five, { unitCode: 'SQ', city: 'Lexington', state: 'KY', serviceLabel: 'Shingle Replacement' });
  assert.equal(ok5.status, 'ok');
  assert.equal(ok5.count, 5);
  assert.equal(ok5.band.minUnitCents, 40000n);
  assert.equal(ok5.band.q1UnitCents, 45000n);
  assert.equal(ok5.band.medianUnitCents, 50000n);
  assert.equal(ok5.band.q3UnitCents, 55000n);
  assert.equal(ok5.band.maxUnitCents, 60000n);
  assert.equal(ok5.band.totalQuantityMilli, 50000n);
  assert.equal(ok5.periodStart, '2026-10-01');
  assert.equal(ok5.periodEnd, '2026-10-20');
  assert.match(ok5.provenanceHash, /^[0-9a-f]{64}$/);
  // Deterministic hash regardless of input ordering
  const reordered = computeFieldPriceBand([...five].reverse(), { unitCode: 'SQ', city: 'Lexington', state: 'KY', serviceLabel: 'Shingle Replacement' });
  assert.equal(reordered.provenanceHash, ok5.provenanceHash);

  // 6 samples with half-cent median rounding: sorted rates = [100, 100, 100, 101, 200, 300]
  // median = roundDiv(100 + 101, 2) = 101 (half-up from 100.5!)
  // Q1 = ceil(6*0.25)=2 -> 100; Q3 = ceil(6*0.75)=5 -> 200
  const six = [
    { estimateId: 10, totalCents: 100n, quantityMilli: 1000n, periodDay: '2026-11-01' },
    { estimateId: 11, totalCents: 100n, quantityMilli: 1000n, periodDay: '2026-11-02' },
    { estimateId: 12, totalCents: 100n, quantityMilli: 1000n, periodDay: '2026-11-03' },
    { estimateId: 13, totalCents: 101n, quantityMilli: 1000n, periodDay: '2026-11-04' },
    { estimateId: 14, totalCents: 200n, quantityMilli: 1000n, periodDay: '2026-11-05' },
    { estimateId: 15, totalCents: 300n, quantityMilli: 1000n, periodDay: '2026-11-06' },
  ];
  const ok6 = computeFieldPriceBand(six, { unitCode: 'EA', city: 'Richmond', state: 'KY', serviceLabel: 'Pipe Boot' });
  assert.equal(ok6.status, 'ok');
  assert.equal(ok6.band.q1UnitCents, 100n);
  assert.equal(ok6.band.medianUnitCents, 101n);
  assert.equal(ok6.band.q3UnitCents, 200n);
});

test('classifyAcquisitionSurface maps all 13 canonical 2029 surfaces', () => {
  assert.equal(classifyAcquisitionSurface('ChatGPT Search'), 'ai_chatgpt');
  assert.equal(classifyAcquisitionSurface('Perplexity AI'), 'ai_perplexity');
  assert.equal(classifyAcquisitionSurface('Google AI Mode'), 'ai_google_mode');
  assert.equal(classifyAcquisitionSurface('Claude Search'), 'ai_claude');
  assert.equal(classifyAcquisitionSurface('Microsoft Copilot'), 'ai_copilot');
  assert.equal(classifyAcquisitionSurface('Agent Card /pros/'), 'pros_agent_card');
  assert.equal(classifyAcquisitionSurface('Instant Estimator'), 'public_estimator');
  assert.equal(classifyAcquisitionSurface('Google Maps GBP'), 'google_local_pack');
  assert.equal(classifyAcquisitionSurface('Google Organic SEO'), 'google_organic');
  assert.equal(classifyAcquisitionSurface('Bing Organic'), 'bing_organic');
  assert.equal(classifyAcquisitionSurface('Google Ads LSA'), 'paid_ads');
  assert.equal(classifyAcquisitionSurface('Customer Referral'), 'direct_referral');
  assert.equal(classifyAcquisitionSurface('yard sign'), 'unclassified');
  assert.equal(classifyAcquisitionSurface(''), 'unclassified');
});

test('computeSurfaceAttribution reconciles BigInt cents and basis points exactly', () => {
  const report = computeSurfaceAttribution({
    jobs: [
      { id: 1, leadSource: 'Perplexity AI', estimatedRcvCents: 1200000n, signedProposalCents: 1100000n, postedRevenueCents: 1000000n, isWon: true },
      { id: 2, leadSource: 'Perplexity AI', estimatedRcvCents: 800000n, signedProposalCents: 0n, postedRevenueCents: 0n, isWon: false },
      { id: 3, leadSource: 'Google Maps', estimatedRcvCents: 500000n, signedProposalCents: 500000n, postedRevenueCents: 400000n, isWon: true },
    ],
    spend: [
      { channel: 'Perplexity AI', spendCents: 200000n },
      { channel: 'Google Maps', spendCents: 0n },
    ],
  });
  const perp = report.surfaces.find((s) => s.surface === 'ai_perplexity');
  assert.ok(perp);
  assert.equal(perp.leads, 2);
  assert.equal(perp.won, 1);
  assert.equal(perp.estimatedRcvCents, 2000000n);
  assert.equal(perp.signedProposalCents, 1100000n);
  assert.equal(perp.postedRevenueCents, 1000000n);
  assert.equal(perp.spendCents, 200000n);
  assert.equal(perp.closeRateBp, 5000); // 1/2 = 50.00%
  assert.equal(perp.realizationBp, 9091); // 1000000/1100000 = 90.909% -> 9091 bp
  assert.equal(perp.costPerLeadCents, 100000n); // $1,000/lead
  assert.equal(perp.netRoiBp, 40000); // (1000000-200000)/200000 = 400% = 40000 bp

  const gbp = report.surfaces.find((s) => s.surface === 'google_local_pack');
  assert.equal(gbp.spendCents, 0n);
  assert.equal(gbp.netRoiBp, null); // zero spend -> ROI undefined, never Infinity
  assert.equal(report.totals.estimatedRcvCents, 2500000n);
  assert.equal(report.totals.signedProposalCents, 1600000n);
  assert.equal(report.totals.postedRevenueCents, 1400000n);
  assert.equal(report.totals.spendCents, 200000n);

  // Negative ROI case
  const neg = computeSurfaceAttribution({
    jobs: [{ id: 9, leadSource: 'Google Ads', estimatedRcvCents: 0n, signedProposalCents: 0n, postedRevenueCents: 50000n, isWon: true }],
    spend: [{ channel: 'Google Ads', spendCents: 200000n }],
  });
  const ads = neg.surfaces.find((s) => s.surface === 'paid_ads');
  assert.equal(ads.netRoiBp, -7500); // (50000 - 200000) / 200000 = -75%
});

test('scoreAgenticReadiness yields exact 0..100 breakdown and remediation list', () => {
  const empty = scoreAgenticReadiness({
    searchBotsReady: false,
    profilePublic: false,
    profileComplete: false,
    llmsValid: false,
    agentCardEnabled: false,
    approvedSnapshotCount: 0,
    hasEstimatorOrBookingUrl: false,
  });
  assert.equal(empty.score, 0);
  assert.equal(empty.maxScore, 100);
  assert.ok(empty.gaps.length >= 5);

  const full = scoreAgenticReadiness({
    searchBotsReady: true,
    profilePublic: true,
    profileComplete: true,
    llmsValid: true,
    agentCardEnabled: true,
    approvedSnapshotCount: 2,
    hasEstimatorOrBookingUrl: true,
  });
  assert.equal(full.score, 100);
  assert.equal(full.dimensions.aiCrawlerAccess.points, 20);
  assert.equal(full.dimensions.entityProfile.points, 20);
  assert.equal(full.dimensions.machineDiscovery.points, 20);
  assert.equal(full.dimensions.verifiedPriceProof.points, 25);
  assert.equal(full.dimensions.quoteIntake.points, 15);
  assert.deepEqual(full.gaps, []);
});

test('buildFieldEvidenceJsonLd, buildProjectLlmsTxt (passes auditLlmsTxt), and buildProjectAgentCard', () => {
  const snapshot = {
    id: 7,
    city: 'Lexington',
    state: 'KY',
    service_label: 'Architectural Shingle Replacement',
    unit_code: 'SQ',
    sample_count: 6,
    period_start: '2026-09-01',
    period_end: '2026-12-01',
    min_unit_cents: 40000,
    q1_unit_cents: 45000,
    median_unit_cents: 50000,
    q3_unit_cents: 55000,
    max_unit_cents: 60000,
    provenance_sha256: 'a'.repeat(64),
  };
  const profile = {
    name: 'Acme Roofing',
    domain: 'acmeroofing.example',
    tagline: 'Roof replacement and storm repair',
    service_area: 'Lexington, KY',
    phone: '555-010-0100',
    services: ['Shingle Replacement', 'Metal Roofing'],
  };
  const jsonLd = buildFieldEvidenceJsonLd({ profile, snapshot, appUrl: 'https://ops.example.com' });
  assert.equal(jsonLd['@context'], 'https://schema.org');
  const offerNode = jsonLd['@graph'].find((n) => n['@type'] === 'Offer');
  assert.equal(offerNode.priceSpecification['@type'], 'UnitPriceSpecification');
  assert.equal(offerNode.priceSpecification.minPrice, '450.00');
  assert.equal(offerNode.priceSpecification.maxPrice, '550.00');
  assert.equal(offerNode.priceSpecification.price, '500.00');
  assert.equal(offerNode.priceSpecification.priceCurrency, 'USD');

  const llmsTxt = buildProjectLlmsTxt({
    profile,
    snapshots: [snapshot],
    estimatorUrl: 'https://ops.example.com/estimate/' + 'A'.repeat(43),
    bookingUrl: '',
    appUrl: 'https://ops.example.com',
  });
  const check = auditLlmsTxt(llmsTxt);
  assert.equal(check.valid, true, JSON.stringify(check));
  assert.match(llmsTxt, /\$450\.00–\$550\.00/);
  assert.match(llmsTxt, /median \$500\.00/);

  const card = buildProjectAgentCard({
    profile,
    snapshots: [snapshot],
    estimatorUrl: 'https://ops.example.com/estimate/' + 'A'.repeat(43),
    bookingUrl: '',
    appUrl: 'https://ops.example.com',
  });
  assert.equal(card.schema_version, 'a2a-agent-card-v1');
  assert.equal(card.name, 'Acme Roofing');
  assert.equal(card.endpoints.llms_txt, 'https://ops.example.com/pros/acmeroofing.example/llms.txt');
  assert.equal(card.verified_price_bands[0].provenance_sha256, 'a'.repeat(64));
  assert.equal(card.verified_price_bands[0].q1_unit_cents, 45000);
  assert.equal(card.verified_price_bands[0].q3_unit_cents, 55000);
  assert.equal(card.booking_policy.autonomous_commit, false);
  assert.equal(card.booking_policy.approval_tier, 3);
});

test('classifyAcquisitionSurface maps 15 canonical surfaces including ai_booking and ai_voice_receptionist', () => {
  assert.equal(classifyAcquisitionSurface('AI Booking ReserveAction'), 'ai_booking');
  assert.equal(classifyAcquisitionSurface('/api/ai-booking/abc/book'), 'ai_booking');
  assert.equal(classifyAcquisitionSurface('phone_receptionist'), 'ai_voice_receptionist');
  assert.equal(classifyAcquisitionSurface('AI Voice Intake'), 'ai_voice_receptionist');
  const report = computeSurfaceAttribution({
    jobs: [
      { id: 1, leadSource: 'phone_receptionist', estimatedRcvCents: 0n, signedProposalCents: 0n, postedRevenueCents: 500000n, isWon: true, countLead: false },
      { id: 2, leadSource: 'AI Booking', estimatedRcvCents: 600000n, signedProposalCents: 600000n, postedRevenueCents: 0n, isWon: true, countLead: true },
    ],
    spend: [],
  });
  const voice = report.surfaces.find((s) => s.surface === 'ai_voice_receptionist');
  assert.equal(voice.leads, 0);
  assert.equal(voice.won, 0);
  assert.equal(voice.postedRevenueCents, 500000n);
  const booking = report.surfaces.find((s) => s.surface === 'ai_booking');
  assert.equal(booking.leads, 1);
  assert.equal(booking.won, 1);
  assert.equal(booking.signedProposalCents, 600000n);
});

test('scalePriceBandForQuantity computes exact BigInt half-up bands and rejects invalid inputs', () => {
  const snap = { unit_code: 'SQ', q1_unit_cents: 45001, median_unit_cents: 50003, q3_unit_cents: 55005 };
  assert.equal(scalePriceBandForQuantity(snap, 0n), null);
  assert.equal(scalePriceBandForQuantity(snap, -1000n), null);
  const scaled = scalePriceBandForQuantity(snap, 24500n); // 24.5 SQ
  assert.equal(scaled.quantityMilli, 24500n);
  assert.equal(scaled.lowCents, 1102525n); // 45001 * 24.5 = 1102524.5 -> 1102525
  assert.equal(scaled.medianCents, 1225074n); // 50003 * 24.5 = 1225073.5 -> 1225074
  assert.equal(scaled.highCents, 1347623n); // 55005 * 24.5 = 1347622.5 -> 1347623
});

test('computeCityWorkProof enforces MIN_CITY_PROOF_JOBS=3 and builds deterministic PII-free provenance hash', () => {
  assert.equal(MIN_CITY_PROOF_JOBS, 3);
  const two = [
    { jobId: 1, periodDay: '2026-10-01', lockedEstimateId: 10, photoHashes: ['a'.repeat(64)], stages: ['before', 'after'], verifiedMeasureCount: 1 },
    { jobId: 2, periodDay: '2026-10-05', lockedEstimateId: 11, photoHashes: [], stages: ['during'], verifiedMeasureCount: 0 },
  ];
  const small = computeCityWorkProof(two, { city: 'Lexington', state: 'KY', serviceLabel: 'Roof Replacement' });
  assert.equal(small.status, 'insufficient_sample');
  assert.equal(small.jobCount, 2);

  const three = [
    ...two,
    { jobId: 3, periodDay: '2026-10-12', lockedEstimateId: null, photoHashes: ['b'.repeat(64), 'c'.repeat(64)], stages: ['before', 'after', 'damage'], verifiedMeasureCount: 1 },
  ];
  const ok = computeCityWorkProof(three, { city: 'Lexington at 123 Main St', state: 'KY', serviceLabel: 'Roof Replacement call 555-010-0100', gateVerified: true });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.jobCount, 3);
  assert.equal(ok.lockedEstimateCount, 2);
  assert.equal(ok.photoCount, 3);
  assert.equal(ok.beforeAfterCount, 2);
  assert.equal(ok.verifiedMeasureCount, 2);
  assert.equal(ok.gateVerified, true);
  assert.equal(containsPii(ok.city), false);
  assert.equal(containsPii(ok.serviceLabel), false);
  assert.match(ok.provenanceHash, /^[0-9a-f]{64}$/);
  const reversed = computeCityWorkProof([...three].reverse(), { city: 'Lexington at 123 Main St', state: 'KY', serviceLabel: 'Roof Replacement call 555-010-0100', gateVerified: true });
  assert.equal(reversed.provenanceHash, ok.provenanceHash);
});

test('detectSnapshotDrift flags >180-day age staleness and >=10% median price drift', () => {
  const snap = { period_end: '2026-06-01', median_unit_cents: 50000 };
  const drift = detectSnapshotDrift({ snapshot: snap, liveBand: { status: 'ok', band: { medianUnitCents: 55000n } }, asOfDay: '2026-12-27' });
  assert.equal(drift.ageDays, 209);
  assert.equal(drift.staleAge, true);
  assert.equal(drift.driftBp, 1000); // +10.00%
  assert.equal(drift.priceDrift, true);
  const fresh = detectSnapshotDrift({ snapshot: { period_end: '2026-12-01', median_unit_cents: 50000 }, liveBand: { status: 'ok', band: { medianUnitCents: 51000n } }, asOfDay: '2026-12-27' });
  assert.equal(fresh.staleAge, false);
  assert.equal(fresh.driftBp, 200);
  assert.equal(fresh.priceDrift, false);
});

test('buildVerifiedAnswerBlockHtml, buildCombinedEvidenceJsonLd, buildPublicProofFeed & AI Booking discovery stay PII-free', () => {
  const profile = { name: 'Acme Roofing', domain: 'acmeroofing.example', tagline: 'Roof replacement', service_area: 'Lexington, KY', phone: '555-010-0100', services: ['Shingle Replacement'] };
  const snapshot = { id: 7, city: 'Lexington', state: 'KY', service_label: 'Shingle Replacement', unit_code: 'SQ', sample_count: 6, period_start: '2026-09-01', period_end: '2026-12-01', q1_unit_cents: 45000, median_unit_cents: 50000, q3_unit_cents: 55000, provenance_sha256: 'a'.repeat(64) };
  const cityProof = { id: 3, city: 'Lexington', state: 'KY', service_label: 'Roof Replacement', job_count: 4, locked_estimate_count: 3, photo_count: 8, before_after_count: 2, verified_measure_count: 2, gate_verified: true, period_start: '2026-09-01', period_end: '2026-12-01', provenance_sha256: 'b'.repeat(64) };
  const aiBookingFeed = { feed_url: 'https://ops.example.com/api/ai-booking/KEY123/feed', availability_url_template: 'https://ops.example.com/api/ai-booking/KEY123/availability?calendar={slug}', quote_url: 'https://ops.example.com/api/ai-booking/KEY123/quote' };

  const html = buildVerifiedAnswerBlockHtml({ profile, snapshot, cityProof, estimatorUrl: 'https://ops.example.com/estimate/' + 'A'.repeat(43), appUrl: 'https://ops.example.com' });
  assert.match(html, /\$450\.00–\$550\.00/);
  assert.match(html, /4 completed jobs/);
  assert.match(html, /application\/ld\+json/);
  assert.equal(containsPii(html.replace('555-010-0100', '')), false);

  const combined = buildCombinedEvidenceJsonLd({ profile, snapshots: [snapshot], cityProofs: [cityProof], appUrl: 'https://ops.example.com' });
  assert.equal(combined['@context'], 'https://schema.org');
  assert.ok(combined['@graph'].some((n) => n['@type'] === 'Offer'));

  const feed = buildPublicProofFeed({ profile, snapshots: [snapshot], cityProofs: [cityProof], gateSummary: { gate_pass: true, passed_count: 4, required: 4 }, aiBookingFeed, appUrl: 'https://ops.example.com' });
  assert.equal(feed.schema_version, 'rankhub-proof-feed-v1');
  assert.equal(feed.city_proofs.length, 1);
  assert.equal(feed.ai_booking.feed_url, aiBookingFeed.feed_url);

  const llms = buildProjectLlmsTxt({ profile, snapshots: [snapshot], cityProofs: [cityProof], aiBookingFeed, appUrl: 'https://ops.example.com' });
  assert.equal(auditLlmsTxt(llms).valid, true);
  assert.match(llms, /proof\.json/);
  assert.match(llms, /ai-booking\/KEY123\/feed/);

  const card = buildProjectAgentCard({ profile, snapshots: [snapshot], cityProofs: [cityProof], gateSummary: { gate_pass: true, passed_count: 4, required: 4 }, aiBookingFeed, appUrl: 'https://ops.example.com' });
  assert.equal(card.endpoints.proof_feed, 'https://ops.example.com/pros/acmeroofing.example/proof.json');
  assert.equal(card.endpoints.evidence_jsonld, 'https://ops.example.com/pros/acmeroofing.example/evidence.jsonld');
  assert.equal(card.endpoints.ai_booking_feed, aiBookingFeed.feed_url);
  assert.equal(card.city_proofs[0].job_count, 4);
});
