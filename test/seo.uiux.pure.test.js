// UI/UX audit (2026-11-30): pure fixture tests — a deliberately broken page must fire the
// declared-evidence checks, a well-built page must come back clean, and the score math must
// move the right way. No DB, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { analyzeUiuxPage, summarizeUiux, contrastRatio, parseCssRules } = await import('../src/seo/uiux-audit.js');

const BAD = `<!doctype html><html><head><title>Bad</title>
<script src="https://example.com/a.js"></script>
<script src="https://example.com/b.js"></script>
<style>
  body { font-size: 14px; }
  .btn { height: 32px; }
  .promo { color: #999999; background-color: #ffffff; }
  * { outline: none; }
  input { font-size: 13px; }
</style></head>
<body>
<div class="wrap">
  <div class="top"><a href="/">Home</a></div>
  <div class="hero">
    <h1>Roofing</h1><h1>More roofing</h1>
    <h3>Subhead that skipped H2</h3>
    <p>We do roofs. Call 555-010-0100 today.</p>
    <img src="roof.jpg">
    <img src="crew.jpg" alt="">
  </div>
  <div id="x">one</div><div id="x">two</div>
  <form>
    <input name="a" placeholder="Name"><input name="b" placeholder="Phone"><input name="c" placeholder="Email">
    <input name="d" placeholder="Address"><input name="e" placeholder="City"><input name="f" placeholder="Zip">
    <input name="g" placeholder="Service"><input name="h" placeholder="Date"><textarea name="i" placeholder="Notes"></textarea>
  </form>
  <a href="/social" style="height: 20px"><img src="icon.png"></a>
</div>
</body></html>`;

const GOOD = `<!doctype html><html lang="en"><head><title>Good</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body { font-size: 16px; } .btn { min-height: 48px; } input { font-size: 16px; }</style>
</head><body>
<header>
  <nav aria-label="Main"><a href="/services">Services</a></nav>
  <a href="tel:+15550100100">Call (555) 010-0100</a>
  <a class="btn" href="/free-estimate">Get a Free Estimate</a>
</header>
<main>
  <section class="hero">
    <h1>Roof Repair in Richmond, KY</h1>
    <p>Licensed &amp; insured · 5.0 stars from 24 reviews · workmanship guarantee</p>
    <img src="crew.jpg" alt="Crew repairing a shingle roof" width="1200" height="800">
    <a class="btn" href="/free-estimate">Get My Free Estimate</a>
  </section>
  <section>
    <h2>Services</h2>
    <form>
      <label for="n">Name</label><input id="n" name="n">
      <label for="p">Phone</label><input id="p" name="p" type="tel">
      <label for="m">What happened?</label><textarea id="m" name="m"></textarea>
      <button type="submit">Request my estimate</button>
    </form>
  </section>
</main>
<footer><a href="tel:+15550100100">(555) 010-0100</a></footer>
</body></html>`;

const types = (r) => new Set(r.issues.map((i) => i.type));

test('bad page: the declared-evidence checks fire', () => {
  const r = analyzeUiuxPage({ url: 'https://bad.example/', html: BAD });
  const t = types(r);
  for (const want of ['viewport-missing', 'base-font-too-small', 'input-font-too-small', 'tap-target-too-small',
    'h1-multiple', 'heading-order-skips', 'no-cta-above-fold', 'no-click-to-call', 'no-quote-cta',
    'form-too-long', 'input-no-label', 'no-trust-above-fold', 'img-missing-alt', 'img-no-dimensions',
    'icon-link-no-label', 'contrast-too-low', 'html-lang-missing', 'focus-outline-removed',
    'render-blocking-scripts', 'duplicate-ids', 'landmarks-missing']) {
    assert.ok(t.has(want), `expected ${want}; got ${[...t].join(', ')}`);
  }
  // every issue carries measured evidence and a fix object
  for (const i of r.issues) {
    assert.ok(i.evidence && i.evidence.length > 3, `${i.type} evidence`);
    assert.ok(i.fix && typeof i.fix.snippet === 'string', `${i.type} fix`);
    assert.ok(i.deduction > 0, `${i.type} deduction`);
  }
});

test('good page: no criticals, no warnings, high score', () => {
  const r = analyzeUiuxPage({ url: 'https://good.example/', html: GOOD });
  assert.equal(r.issues.filter((i) => i.severity === 'critical').length, 0, JSON.stringify(r.issues, null, 1));
  assert.equal(r.issues.length, 0, JSON.stringify(r.issues.map((i) => i.type)));
  const s = summarizeUiux([{ url: r.url, issues: r.issues, weight: 2 }]);
  assert.equal(s.score, 100);
});

test('score: the bad page scores far below the good page, categories bounded', () => {
  const bad = analyzeUiuxPage({ url: 'https://bad.example/', html: BAD });
  const s = summarizeUiux([{ url: bad.url, issues: bad.issues, weight: 2 }]);
  assert.ok(s.score < 45, `bad score ${s.score}`);
  assert.equal(s.pagesChecked, 1);
  assert.ok(s.critical >= 3, `criticals ${s.critical}`);
  for (const c of Object.values(s.byCategory)) {
    assert.ok(c.score >= 0 && c.score <= 100, 'category score in range');
    assert.ok(c.deduction <= c.max + 12, 'deductions cannot run away');
  }
  assert.equal(s.byCategory.mobile.score <= 10, true, `mobile score ${s.byCategory.mobile.score}`);
  assert.equal(s.byCategory.conversion.score <= 10, true, 'conversion is equally wrecked on the bad fixture');
});

test('unreachable page: one honest issue, no invented findings', () => {
  const r = analyzeUiuxPage({ url: 'https://down.example/', html: null });
  assert.equal(r.issues.length, 1);
  assert.equal(r.issues[0].type, 'page-unreachable');
});

test('contrast math: known pairs', () => {
  assert.equal(contrastRatio('#000000', '#ffffff'), 21);
  assert.ok(contrastRatio('#999999', '#ffffff') < 4.5);
  assert.ok(contrastRatio('#0b1f3a', '#ffffff') > 10);
  assert.equal(contrastRatio('not-a-color', '#ffffff'), null);
  const rules = parseCssRules('a { color: red; } /* x */ .b{margin:0}');
  assert.equal(rules.length, 2);
  assert.equal(rules[0].decls.color, 'red');
});

test('viewport zoom lock is caught when the tag exists but disables scaling', () => {
  const html = GOOD.replace('width=device-width, initial-scale=1', 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no');
  const r = analyzeUiuxPage({ url: 'https://good.example/', html });
  assert.ok(types(r).has('viewport-zoom-disabled'));
  assert.ok(!types(r).has('viewport-missing'));
});
