// Website Builder — Study-First stage (STUDY_FIRST): pure engine tests.
// The distiller turns normalized corpus records into a pattern brief
// (measured counts + canonical section order + rules), and applyBrief
// reorders/inserts/stamps a template snapshot. Pattern-level borrowing
// ONLY — the hard rule: no headline or copy from a studied site may ever
// reach a generated draft.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const SF = await import('../src/webbuilder/study-first.js');
const { snapshotFromTemplate, getTemplate } = await import('../src/webbuilder/templates.js');

const rec = (over = {}) => ({
  company: 'Example Roofing', domain: 'example.com', url: 'https://example.com/',
  signals: { phone: true, cta: true, reviews: true, credentials: true, local: true, financing: false, years: true, warranty: false, process: false, projects: false, insurance: true },
  ctaCategories: ['free estimate'], fonts: ['Montserrat'], primaryColor: '#123456', ...over,
});

test('distillBrief: measured counts, CTA ranking and the canonical section order', () => {
  const records = [rec(), rec({ signals: { phone: false, cta: true, reviews: true, credentials: false, local: true, financing: true, years: false, warranty: true, process: true, projects: false, insurance: false }, ctaCategories: ['free quote', 'free estimate'] }), rec({ ctaCategories: ['free estimate', 'schedule/book'] })];
  const { briefJson, briefMd } = SF.distillBrief(records, { category: 'roofing', label: 'Roofing', studiedAt: '2026-12-23' });
  assert.equal(briefJson.siteCount, 3);
  assert.equal(briefJson.counts.phone.n, 2);
  assert.equal(briefJson.counts.phone.total, 3);
  assert.equal(briefJson.counts.reviews.n, 3);
  assert.equal(briefJson.ctaRanking[0][0], 'free estimate');
  assert.equal(briefJson.ctaRanking[0][1], 3);
  const kinds = briefJson.sectionOrder.map((s) => s.kind);
  assert.deepEqual(kinds, ['hero', 'proof', 'triage', 'why', 'process', 'work', 'reviews', 'cost', 'final', 'contact']);
  const proof = briefJson.sectionOrder.find((s) => s.kind === 'proof');
  assert.ok(proof.types.includes('stats'));
  assert.match(briefMd, /3 live/);
  assert.match(briefMd, /phone/i);
});

test('distillBrief: the hard rule ships inside every brief (pattern-level only, never copy)', () => {
  const { briefJson, briefMd } = SF.distillBrief([rec()], { category: 'roofing', label: 'Roofing', studiedAt: '2026-12-23' });
  assert.ok(briefJson.rules.some((r) => /pattern/i.test(r) && /never/i.test(r) && /headline|copy|wording/i.test(r)), 'rules carry the no-copy rule');
  assert.match(briefMd, /never/i);
  assert.equal(briefJson.rule, SF.STUDY_FIRST_RULE);
});

test('extractSignals + normalizeScrape: signals and CTA categories from scraped markdown', () => {
  const md = '# Acme Roofing\nCall (859) 555-0134 for a [Free Estimate](https://example.com/est) or [Schedule an Inspection](https://example.com/book).\nLicensed & insured. Since 2009. 4.9 stars from 210 reviews. Financing available. Our process: inspect, quote, build. We help with insurance claims and storm damage. Warranty on every job.';
  const { signals: s } = SF.extractSignals(md);
  assert.equal(s.phone, true); assert.equal(s.cta, true); assert.equal(s.reviews, true);
  assert.equal(s.credentials, true); assert.equal(s.years, true); assert.equal(s.financing, true);
  assert.equal(s.process, true); assert.equal(s.insurance, true); assert.equal(s.warranty, true);
  const r = SF.normalizeScrape({ url: 'https://example.com/', markdown: md, branding: { colors: { primary: '#0b1f3a' }, fonts: [{ family: 'Oswald' }] }, metadata: { title: 'Acme Roofing | Home' } });
  assert.equal(r.domain, 'example.com');
  assert.ok(r.ctaCategories.includes('free estimate'));
  assert.equal(r.primaryColor, '#0b1f3a');
  assert.deepEqual(r.fonts, ['Oswald']);
});

test('applyBriefToSnapshot: brief section order, pattern inserts, stamp — and no studied copy', () => {
  const tpl = getTemplate('trade-pro');
  const snap = snapshotFromTemplate(tpl, { businessName: 'Acme Roofing' });
  const heroBefore = snap.pages[0].sections.find((s) => s.type === 'hero').props.heading;
  const { briefJson } = SF.distillBrief([rec(), rec(), rec()], { category: 'roofing', label: 'Roofing', studiedAt: '2026-12-23' });
  const out = SF.applyBriefToSnapshot(snap, briefJson, { briefMd: '# brief', source: 'seed' });
  const types = out.pages[0].sections.map((s) => s.type);
  assert.equal(types[0], 'hero', 'hero stays first');
  assert.equal(types[1], 'stats', 'proof strip lands directly under the hero (brief step 2)');
  assert.ok(types.indexOf('services') > types.indexOf('stats'), 'services after proof');
  assert.ok(types.includes('process'), 'process section inserted (the brief differentiator)');
  assert.ok(types.indexOf('process') < types.indexOf('testimonials'), 'process before reviews');
  assert.equal(types[types.length - 1], 'contact', 'contact stays last');
  assert.equal(out.studyFirst.category, 'roofing');
  assert.equal(out.studyFirst.siteCount, 3);
  assert.deepEqual(out.studyFirst.sectionOrder, types, 'the stamp records the exact order the draft carries');
  const heroAfter = out.pages[0].sections.find((s) => s.type === 'hero').props.heading;
  assert.equal(heroAfter, heroBefore, 'the template headline is untouched — the brief moves sections, never words');
  assert.equal(snap.studyFirst, undefined, 'input snapshot not mutated');
});

test('applyBriefToSnapshot: a template that already has the pattern sections is only reordered', () => {
  const tpl = getTemplate('summit-lead');
  const snap = snapshotFromTemplate(tpl, { businessName: 'Acme' });
  const { briefJson } = SF.distillBrief([rec()], { category: 'roofing', label: 'Roofing', studiedAt: '2026-12-23' });
  const out = SF.applyBriefToSnapshot(snap, briefJson, { briefMd: '', source: 'seed' });
  const types = out.pages[0].sections.map((s) => s.type);
  assert.equal(types.filter((t) => t === 'faq').length, 1, 'no duplicate faq inserted');
  assert.ok(types.indexOf('faq') > types.indexOf('testimonials'), 'faq/cost objections sit after reviews, per the brief');
});
