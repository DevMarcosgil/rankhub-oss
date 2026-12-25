// Public Instant Estimator embed: the name shown above the form, the font request, and the sandbox the loader builds.
// No database. Fixture names are labels used only to prove what a homeowner is allowed to see.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EMBED_CSP, DOWNLOAD_CSP, PAGE_CSP, SANDBOX, loaderJs, iframeSnippet } from '../src/field/estimator-embed.js';
import { publicBusinessName } from '../src/field/estimator-pages.js';
import { newUrlToken } from '../src/util/token-hash.js';

test('a public estimator name is the business name in full, and an internal workspace name is never one', () => {
  const internal = { workspaceName: 'RankHub Workspace', workspacePlan: 'internal' };
  assert.equal(publicBusinessName(internal), '');
  assert.equal(publicBusinessName({ ...internal, businessName: 'RankHub Workspace' }), '');
  assert.equal(publicBusinessName({ ...internal, tradeName: 'RankHub Workspace' }), '');
  assert.equal(publicBusinessName({ ...internal, businessName: 'Acme Property Services' }), 'Acme Property Services');
  assert.equal(publicBusinessName({ ...internal, tradeName: 'Acme Property Services' }), 'Acme Property Services');
  assert.equal(publicBusinessName({ ...internal, legalName: 'Acme Property Services' }), 'Acme Property Services');
  assert.equal(publicBusinessName({ ...internal, businessName: 'Acme Property Services', tradeName: 'Shorter Trade' }), 'Acme Property Services');
  assert.equal(publicBusinessName({ ...internal, businessName: '  Acme Property Services  ' }), 'Acme Property Services');
  assert.equal(publicBusinessName({ ...internal, businessName: 'CPS' }), 'CPS', 'the stored name is shown as stored; this function does not abbreviate or expand it');
  assert.equal(publicBusinessName({ workspaceName: 'Fixture Roofing', workspacePlan: 'free' }), 'Fixture Roofing');
  assert.equal(publicBusinessName({ workspaceName: 'Fixture Roofing', workspacePlan: 'free', businessName: 'Acme Property Services' }), 'Acme Property Services');
});

test('the embed policy stays tight and does not allow Google Fonts; a download is not a framed page', () => {
  assert.equal(EMBED_CSP, "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors *");
  assert.doesNotMatch(EMBED_CSP, /fonts\.googleapis|fonts\.gstatic|script-src|unsafe-eval/);
  assert.equal(DOWNLOAD_CSP, "default-src 'none'");
  assert.doesNotMatch(DOWNLOAD_CSP, /frame-ancestors/);
  assert.equal(PAGE_CSP, "frame-ancestors 'self'");
});

test('the loader sandbox allows the embed form, scripts, downloads and popups, and does not allow top-window navigation', () => {
  assert.equal(SANDBOX, 'allow-forms allow-same-origin allow-scripts allow-downloads allow-popups allow-popups-to-escape-sandbox');
  assert.doesNotMatch(SANDBOX, /allow-top-navigation/);
  const token = newUrlToken();
  const frame = iframeSnippet('https://ops.example.com', token);
  assert.ok(frame.includes(`sandbox="${SANDBOX}"`));
  const js = loaderJs();
  assert.ok(js.includes(JSON.stringify(SANDBOX)));
  assert.doesNotMatch(js, /allow-top-navigation|_top|window\.top/);
});

test('public estimate templates do not navigate the top window, and the PDF is an anchor download', () => {
  const estimate = fs.readFileSync(new URL('../views/public/estimate.ejs', import.meta.url), 'utf8');
  const manual = fs.readFileSync(new URL('../views/public/estimate-manual.ejs', import.meta.url), 'utf8');
  const layout = fs.readFileSync(new URL('../views/layout-public.ejs', import.meta.url), 'utf8');
  for (const text of [estimate, manual]) {
    assert.doesNotMatch(text, /target\s*=\s*["']_top["']|window\.top|target\s*=\s*["']_parent["']/);
  }
  assert.match(estimate, /download="roof-estimate\.pdf"/);
  assert.match(estimate, /if \(brand\)/);
  assert.match(manual, /if \(brand\)/);
  assert.match(layout, /fonts\.googleapis\.com/);
  assert.match(layout, /embed/);
});
