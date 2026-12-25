import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzeAnswerVisibility, analyzeLinkableAssets, MAX_ANSWER_PHRASES, MAX_RAW_HTML_BYTES,
} from '../src/seo/aiseo-site-evidence.js';

test('linkable asset audit distinguishes no inventory from a reviewed empty site', () => {
  const notChecked = analyzeLinkableAssets({});
  assert.equal(notChecked.status, 'insufficient');
  assert.equal(notChecked.score, null);
  assert.deepEqual(notChecked.categories.map(c => c.status), ['unknown', 'unknown', 'unknown']);
  const empty = analyzeLinkableAssets({ assets: [] });
  assert.equal(empty.score, 0);
  assert.equal(empty.status, 'scored');
  assert.deepEqual(empty.categories.map(c => c.status), ['missing', 'missing', 'missing']);
  assert.match(empty.nextAction, /sample size.+methodology/);
});

test('linkable asset audit scores data/tools/guides once each and prescribes the missing category', () => {
  const assets = Object.freeze([
    Object.freeze({ kind: 'data', title: 'Roof repair records', url: '/local-roof-data?source=nav#samples', evidence: 'Dated original survey and methodology.' }),
    Object.freeze({ kind: 'tool', title: 'Storm prep calculator', url: 'https://example.test/calculator', evidence: 'Inputs and right-sized recommendations are shown.' }),
  ]);
  const result = analyzeLinkableAssets({ assets });
  assert.equal(result.status, 'scored');
  assert.equal(result.score, 67);
  assert.equal(result.covered, 2);
  assert.equal(result.categories[0].assets[0].url, '/local-roof-data');
  assert.equal(result.categories[2].status, 'missing');
  assert.match(result.nextAction, /step-by-step guide/);
  const withGuide = analyzeLinkableAssets({ assets: [...assets, { kind: 'guide', title: 'Storm prep guide', url: '/storm-guide', evidence: 'Includes a practical checklist.' }] });
  assert.equal(withGuide.score, 100);
  assert.match(withGuide.basis, /not measured/);
});

test('asset audit rejects unsafe and incomplete records, refuses to count a duplicate page', () => {
  const result = analyzeLinkableAssets({ assets: [
    { kind: 'data', title: 'Survey', url: 'https://example.test/a/', evidence: 'One report.' },
    { kind: 'tool', title: 'Report reuse', url: 'https://example.test/a?utm_source=menu', evidence: 'Duplicate.' },
    { kind: 'guide', title: 'Unsafe scheme', url: 'javascript:void(0)', evidence: 'Fake.' },
    { kind: 'guide', title: 'Credential URL', url: 'https://u:p@example.test/a', evidence: 'Fake.' },
    { kind: 'guide', title: 'No evidence', url: '/not-reviewed' },
    { kind: 'guide', title: 'Protocol-relative URL', url: '//example.test', evidence: 'Fake.' },
  ] });
  assert.equal(result.status, 'incomplete');
  assert.equal(result.score, 33);
  assert.equal(result.issues.length, 5);
  assert.deepEqual(result.categories.map(c => c.assets.length), [1, 0, 0]);
  assert.equal(analyzeLinkableAssets({ assets: new Array(81).fill(null) }).score, null);
});

test('answer visibility finds complete visible main-content phrases across inline markup and entities', () => {
  const r = analyzeAnswerVisibility({
    html: '<!doctype html><html><head><title>Price Index</title></head><body><header>Site navigation</header><main><p>We repair <strong>shingle</strong> roofs &amp; flashing.</p><p>Visita de<br>evaluación disponible.</p></main></body></html>',
    expected: ['Shingle roofs & flashing', 'visita de evaluación disponible'],
  });
  assert.equal(r.status, 'present');
  assert.equal(r.region, 'main');
  assert.equal(r.matched, 2);
  assert.equal(r.total, 2);
  assert.ok(r.checks.every(c => c.status === 'present'));
});

test('answer visibility ignores script, template, metadata, noscript, hidden trees, closed details and non-main text', () => {
  const r = analyzeAnswerVisibility({
    html: `<!doctype html><html><head><title>head answer</title></head><body>
      <section>outside answer</section><main>
      <script>const proof = 'script answer';</script>
      <script type="application/ld+json">{"name":"schema answer"}</script>
      <template><p>template answer</p></template><noscript>noscript answer</noscript>
      <section hidden><p>hidden answer</p></section>
      <section aria-hidden="TrUe"><p>aria answer</p></section>
      <div style="color:#000;display: /* comment */ none !important"><p>style answer</p></div>
      <div style="visibility:collapse">visibility answer</div>
      <div style="opacity:.0">opacity answer</div>
      <details><summary>visible summary</summary><p>closed answer</p></details>
      <details open><summary>Open</summary><p>open answer</p></details>
      <nav>nav answer</nav>
      <!-- commented answer -->
      </main></body></html>`,
    expected: ['head answer', 'outside answer', 'script answer', 'schema answer', 'template answer',
      'noscript answer', 'hidden answer', 'aria answer', 'style answer', 'visibility answer', 'opacity answer',
      'closed answer', 'nav answer', 'commented answer', 'open answer'],
  });
  assert.equal(r.status, 'missing');
  assert.equal(r.matched, 1);
  assert.equal(r.checks.find(c => c.status === 'present')?.phrase, 'open answer');
  assert.match(r.nextAction, /View Page Source/);
});

test('plain body fallback excludes chrome; neither neighboring blocks nor substring tokens count', () => {
  const r = analyzeAnswerVisibility({
    html: '<header><p>Site headline</p></header><div><p>Excellent roofers</p><p>central Kentucky</p><p>Repair estimate available</p></div><footer>Footer answer</footer>',
    expected: ['excellent roof', 'roofers central', 'Site headline', 'footer answer', 'Repair estimate'],
  });
  assert.equal(r.region, 'body');
  assert.deepEqual(r.checks.map(c => c.status), ['missing', 'missing', 'missing', 'missing', 'present']);
});

test('missing inputs and oversize or duplicate expectations fail closed, never rewarding a passing subset', () => {
  for (const args of [
    {}, { html: 'this is not HTML', expected: ['not HTML'] }, { html: '<p>one answer</p>', expected: [] },
    { html: '<p>one answer</p>', expected: ['one answer', 'singleword'] },
    { html: '<p>one answer</p>', expected: ['one answer', 'ONE ANSWER'] },
    { html: '<p>one answer</p>', expected: new Array(MAX_ANSWER_PHRASES + 1).fill('one answer') },
    { html: '<p>one answer</p>' + 'é'.repeat(MAX_RAW_HTML_BYTES / 2), expected: ['one answer'] },
    { html: '<div>'.repeat(200) + 'one answer' + '</div>'.repeat(200), expected: ['one answer'] },
  ]) {
    const r = analyzeAnswerVisibility(args);
    assert.equal(r.status, 'insufficient');
    assert.equal(r.matched, 0);
    assert.ok(r.issues.length);
  }
});
