// Public notice and print suppression: pure rules and the page template. No database. Fixture sentences are
// made-up text used only to prove escaping. No price is introduced here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ejs from 'ejs';
import { decide } from '../src/field/estimator-core.js';
import { cssContent, printSuppressionCss } from '../src/field/estimator-pages.js';
import { EMBED_CSP, SANDBOX } from '../src/field/estimator-embed.js';

const PRICE = { low_cents_per_sq: 45000, high_cents_per_sq: 55000 };
const AREA = { area_sqft: 2000 };

test('decide() gate outcomes stay the same as the existing gate tests', () => {
  assert.deepEqual(decide({ gate: false, price: PRICE, area: AREA, material: 'tpo', band: 'low' }), { show: false, reason: 'gate' });
  assert.deepEqual(decide({ gate: true, price: null, area: AREA, material: 'tpo', band: 'low' }), { show: false, reason: 'no_price' });
  assert.deepEqual(decide({ gate: true, price: PRICE, area: null, material: 'tpo', band: 'low' }), { show: false, reason: 'no_area' });
  assert.deepEqual(decide({ gate: true, price: PRICE, area: { area_sqft: 0 }, material: 'tpo', band: 'low' }), { show: false, reason: 'no_area' });
  assert.deepEqual(decide({ gate: true, price: PRICE, area: AREA, material: '', band: 'low' }), { show: false, reason: 'no_choice' });
  const shown = decide({ gate: true, price: PRICE, area: AREA, material: 'tpo', band: 'low' });
  assert.equal(shown.show, true);
  assert.deepEqual(shown.range, { squares: 20, low_cents: 900000, high_cents: 1100000 });
});

test('print CSS is a quoted string and cannot break out of the style tag', () => {
  assert.equal(printSuppressionCss(false, 'FIXTURE PRINT'), '');
  const css = printSuppressionCss(true, 'Say "hello"\n</style><script>alert(1)</script>');
  assert.match(css, /@media print \{ body \* \{display:none\} body::after \{content: /);
  assert.doesNotMatch(css, /<script|<style/i);
  assert.match(css, /Say \\"hello\\"/);
  assert.equal(cssContent(''), '""');
});

test('the public template shows a notice only when one is typed, and print CSS only when the switch is on', () => {
  const pub = fs.readFileSync(new URL('../views/public/estimate.ejs', import.meta.url), 'utf8');
  const own = fs.readFileSync(new URL('../views/tools/field-estimator.ejs', import.meta.url), 'utf8');
  const render = ejs.compile(pub);
  const base = {
    title: 'Get your roof estimate', brand: 'Fixture Roofing', materials: {}, bands: {}, questions: [],
    requestKey: '00000000-0000-4000-8000-000000000001', error: null, result: null, chosenDone: null, values: {},
    embed: true, owner: true, bandLabels: { flat: 'Flat' }, bandKeys: [], typedQuestions: [],
    blocks: {}, asset: (p) => p, printCss: '',
    flow: { typed_footprint: false, terms_url: '', require_phone: false, sms_consent_on: false, notice_text: '', pending_text: '' },
  };
  const empty = render(base);
  assert.doesNotMatch(empty, /class="est-notice"/);
  assert.doesNotMatch(empty, /@media print/);
  const nasty = 'FIXTURE <script>alert(1)</script> & "quotes"';
  const shown = render({ ...base, flow: { ...base.flow, notice_text: nasty }, printCss: printSuppressionCss(true, nasty) });
  assert.match(shown, /class="est-notice"/);
  assert.match(shown, /font-size:1\.5rem/);
  assert.match(shown, /FIXTURE &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(shown, /<script>alert/);
  assert.match(shown, /@media print/);
  assert.doesNotMatch(shown, /<script>alert/);
  assert.match(own, /name="notice_text"/);
  assert.match(own, /name="no_print"/);
  assert.match(own, /name="print_text"/);
  assert.match(own, /name="auto_measure"/);
  assert.match(own, /name="pending_text"/);
  assert.match(own, /name="auto_daily_cap"/);
  assert.equal(EMBED_CSP.includes('script-src'), false);
});

test('migration 497 is additive, replay-safe, and seeds nothing', () => {
  const sql = fs.readFileSync(new URL('../migrations/497_estimator_notice.sql', import.meta.url), 'utf8');
  assert.match(sql, /^-- resumable/);
  assert.match(sql, /notice_text TEXT NULL/);
  assert.match(sql, /no_print TINYINT\(1\) NOT NULL DEFAULT 0/);
  assert.match(sql, /auto_measure TINYINT\(1\) NOT NULL DEFAULT 0/);
  assert.doesNotMatch(sql, /INSERT|charset|collat/i);
  assert.doesNotMatch(sql, /\$\s?\d/);
});

test('rails on the CRR page and estimator sources: no license wording, no 50-year lifetime phrase, no green, no real token', () => {
  const page = fs.readFileSync(new URL('../docs/crr-roof-estimator-page/page.html', import.meta.url), 'utf8');
  assert.match(page, /Free Roof Estimator/);
  assert.match(page, /not a bid/);
  assert.match(page, /\[\[DISCLAIMER: Compliance Desk to supply\]\]/);
  assert.match(page, /src="https:\/\/centraltree\.pro\/widgets\/estimate\.js"/);
  assert.match(page, /data-token="\[\[TOKEN\]\]"/);
  assert.match(page, new RegExp(`sandbox="${SANDBOX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
  assert.match(page, /What happens next: we come out, measure, and match the specs before any price is final\./);
  assert.match(page, /tel:\+15550100100/);
  assert.match(page, /\(555) 010-0100/);
  assert.match(page, />Insured</);
  assert.match(page, /<!--\s*\[\[GAF_CONTENT_BUILDER_IFRAME\]\]\s*-->/);
  assert.match(page, /\[\[GAF_COLOR_PICKER\]\]/);
  assert.match(page, /<iframe src="https:\/\/widgets\.gaf\.com\/hdz-widget" style="display: block; margin: auto; width: 100%; height: 1000px;"><\/iframe>/);
  assert.equal((page.match(/widgets\.gaf\.com\/hdz-widget/g) || []).length, 2);
  const ops = fs.readFileSync(new URL('../docs/crr-roof-estimator-page/OPS-CHECKLIST.md', import.meta.url), 'utf8');
  const pages = fs.readFileSync(new URL('../src/field/estimator-pages.js', import.meta.url), 'utf8');
  assert.match(ops, /"GAF Timberline HDZ"/);
  assert.match(pages, /export const CRR_SHINGLE_NAME = 'GAF Timberline HDZ'/);
  assert.doesNotMatch(pages, /Golden Pledge|Silver Pledge|Timberline NS|Timberline UHD|layerlock/i);
  assert.match(page, /one-year craftsmanship warranty/);
  assert.match(page, /System Plus Limited Warranty on a Lifetime Roofing System/);
  assert.match(page, /System Plus Limited Warranty on a Lifetime Roofing System with a 50-year Smart Choice Protection Period/);
  assert.match(page, /GAF Certified/);
  assert.doesNotMatch(page, /authorized dealer/i);
  assert.match(page, /GAF, the manufacturer/);
  assert.equal((page.match(/<h1/g) || []).length, 1);
  assert.doesNotMatch(page, /tear-off|decking|permit|upcharge/i);
  assert.doesNotMatch(page, /licens/i);
  assert.doesNotMatch(page, /50-year lifetime/i);
  assert.doesNotMatch(page, /Silver Pledge|Golden Pledge/);
  assert.doesNotMatch(page, /green|#(?:0f0|00ff00|008000|22c55e|0f6b5c)\b/i);
  assert.match(page, /crr-home-og-job-roof-replacement-1200x630-1\.jpg/);
  assert.doesNotMatch(page, /data-token="(?!\[\[TOKEN\]\])[^"]+"/);
  assert.doesNotMatch(page, /\/estimate\/(?!\[\[TOKEN\]\])[A-Za-z0-9_-]{43}\//);
  const pdf = fs.readFileSync(new URL('../src/field/estimator-pdf.js', import.meta.url), 'utf8');
  const est = fs.readFileSync(new URL('../src/field/estimator.js', import.meta.url), 'utf8');
  assert.match(est, /one-year craftsmanship warranty/);
  assert.match(est, /System Plus Limited Warranty on a Lifetime Roofing System/);
  assert.match(pdf, /GAF, the manufacturer/);
  assert.match(pdf, /Acme Roofing/);
  assert.doesNotMatch(pdf + est, /50-year lifetime|tear-off|decking|permit|Silver Pledge|Golden Pledge/i);
  for (const f of ['src/field/estimator.js', 'src/field/estimator-pages.js', 'src/field/estimator-core.js', 'src/field/estimator-embed.js', 'src/routes/estimator.js', 'src/tools/field-estimator.js', 'src/field/estimator-pdf.js']) {
    const text = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /licens/i, f);
    assert.doesNotMatch(text, /50-year lifetime/i, f);
    assert.doesNotMatch(text, /\$\s?\d/, f);
  }
});
