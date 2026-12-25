// Rename sweep (Dec 23, 2026): the launched product is HarnessBiz.
// Marcos picked the name Dec 23, 2026 ("a name that is about the business
// as a harness"). These tests pin the LAUNCH-FACING surfaces only:
// marketing catalog + renderer + llms.txt, the founding pre-sell page, the
// public views (landing / vertical-agent / founding-apply / paid-signup),
// the built-in /terms body, the Pack D landing title, the Phase-1 pilot
// brand model, the iOS legal/support pages, and the mobile app display
// names (Capacitor appName, Android app_name, iOS CFBundleDisplayName).
// Internal identifiers are pinned UNCHANGED on purpose: the app bundle id
// pro.centraltree.rankhub, the RankHubApp user-agent, and config.appName's
// 'RankHub' default (Marcos's own ops brand) must NOT follow the rename.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { PRODUCT_NAME } from '../src/marketing/product.js';
import { MARKETING_PAGES, MARKETING_PAGES_ES } from '../src/marketing/catalog.js';
import { renderMarketingPage, renderLlmsTxt } from '../src/marketing/render.js';
import { renderFoundingPresale } from '../src/marketing/founding-presale.js';
import { DEFAULT_TERMS_BODY } from '../src/agency/default-terms.js';
import { renderAppleLegalPage } from '../src/routes/ios-public.js';
import { config } from '../src/config.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const OPTS = { origin: 'https://ops.example.com', signupEnabled: false, member: false };
const OLD_NAMES = ['RankHub', 'Vertical Agent'];

test('product name: PRODUCT_NAME resolves to HarnessBiz with no env override', () => {
  assert.equal(PRODUCT_NAME, 'HarnessBiz');
});

test('founding pre-sell page renders HarnessBiz, never the placeholder or old brand', () => {
  const html = renderFoundingPresale({ origin: 'https://verticalagent.app', priceUsd: 37 });
  assert.ok(html.includes('HarnessBiz'), 'page names HarnessBiz');
  assert.ok(!html.includes('[PRODUCT]'), 'no placeholder left');
  for (const old of OLD_NAMES) assert.ok(!html.includes(old), `page must not say ${old}`);
});

test('every marketing page (EN + ES) renders HarnessBiz; RankHub appears only as the open-source project on its launch surfaces', () => {
  // Dec 25, 2026 OSS launch: RankHub is the open-source project's name and
  // is named on /self-hosted-vs-hosted and /faq (and in the llms.txt index
  // of those pages). HarnessBiz stays the hosted brand everywhere;
  // "Vertical Agent" stays banned on every page.
  const RANKHUB_OK = new Set(['/self-hosted-vs-hosted', '/faq']);
  for (const p of [...MARKETING_PAGES, ...MARKETING_PAGES_ES]) {
    const html = renderMarketingPage(p, OPTS);
    assert.ok(html.includes('HarnessBiz'), `${p.path}: HarnessBiz missing`);
    assert.ok(!html.includes('Vertical Agent'), `${p.path}: still says Vertical Agent`);
    if (!RANKHUB_OK.has(p.path)) assert.ok(!html.includes('RankHub'), `${p.path}: RankHub outside its launch surfaces`);
  }
});

test('llms.txt leads with HarnessBiz; RankHub appears only in the launch-surface index entries', () => {
  const txt = renderLlmsTxt('https://ops.example.com');
  assert.ok(txt.startsWith('# HarnessBiz'), 'llms.txt header is the new name');
  assert.ok(!txt.includes('Vertical Agent'), 'llms.txt still says Vertical Agent');
  assert.ok(txt.includes('RankHub'), 'llms.txt indexes the RankHub self-hosted page');
});

test('public views name HarnessBiz; the landing may name RankHub as the open-source project', () => {
  for (const rel of ['../views/public/vertical-agent.ejs', '../views/public/founding-apply.ejs', '../views/public/paid-signup.ejs', '../views/public/landing.ejs']) {
    const src = read(rel);
    assert.ok(src.includes('HarnessBiz'), `${rel}: HarnessBiz missing`);
    assert.ok(!src.includes('Vertical Agent'), `${rel}: still says Vertical Agent`);
    if (!rel.endsWith('landing.ejs')) assert.ok(!src.includes('RankHub'), `${rel}: still says RankHub`);
  }
  const landing = read('../views/public/landing.ejs');
  assert.ok(landing.includes('github.com/DevMarcosgil/rankhub-oss'), 'landing links the public RankHub repo');
});

test('built-in /terms body names HarnessBiz as the Service', () => {
  assert.ok(DEFAULT_TERMS_BODY.includes('Terms of Service — HarnessBiz'), 'terms title renamed');
  assert.ok(DEFAULT_TERMS_BODY.includes('HarnessBiz business harness'), 'terms body renamed');
  assert.ok(!DEFAULT_TERMS_BODY.includes('RankHub'), 'terms body carries no RankHub');
});

test('Pack D landing + Phase-1 pilot brand model use HarnessBiz', () => {
  assert.match(read('../src/launch/mount-pack-d.js'), /title: 'HarnessBiz'/, 'pack-d landing title');
  assert.match(read('../src/launch/phase1-pilot.js'), /brand_name: 'HarnessBiz'/, 'pilot brand_name');
});

test('iOS legal/support pages default to the HarnessBiz brand', () => {
  const html = renderAppleLegalPage({ title: 'Privacy Policy', subtitle: 'Effective today', supportEmail: 'support@verticalagent.app', sections: [{ heading: 'Data', body: 'We collect what the workspace needs.' }] });
  assert.ok(html.includes('HarnessBiz'), 'legal page names HarnessBiz');
  assert.ok(!html.includes('Vertical Agent (RankHub OS)'), 'old default brand gone');
});

test('mobile display names are HarnessBiz; bundle id and UA are untouched', () => {
  const cap = JSON.parse(read('../mobile/capacitor.config.json'));
  assert.equal(cap.appName, 'HarnessBiz', 'Capacitor appName');
  assert.equal(cap.appId, 'pro.centraltree.rankhub', 'bundle id must NOT change');
  assert.equal(cap.ios.appendUserAgent, 'RankHubApp/0.2.0', 'user-agent identifier must NOT change');
  const strings = read('../mobile/android/app/src/main/res/values/strings.xml');
  assert.match(strings, /<string name="app_name">HarnessBiz<\/string>/, 'Android app_name');
  assert.match(strings, /<string name="title_activity_main">HarnessBiz<\/string>/, 'Android activity title');
  const plist = read('../mobile/ios/App/App/Info.plist');
  assert.match(plist, /<key>CFBundleDisplayName<\/key>\s*<string>HarnessBiz<\/string>/, 'iOS display name');
});

test('internal ops brand is NOT renamed: config.appName default stays RankHub', () => {
  assert.equal(config.appName, 'RankHub');
});

// Public chrome flip (Dec 23, 2026, Marcos's ruling): "Flip the public chrome
// to HarnessBiz, keep my installed app as RankHub." The shared public layout
// (layout-public.ejs) must present the PUBLIC brand (PRODUCT_NAME) whenever
// the effective appName is still the internal default — the home page title,
// header wordmark and footer included — while a white-label brand override
// (an agency's own brand_name in appName) still wins, and the installed-app
// identity cluster (PWA manifests, /download, apple-mobile-web-app-title,
// config.appName) stays RankHub.
import ejs from 'ejs';
const layoutPublic = read('../views/layout-public.ejs');
const renderPublicLayout = (locals = {}) => ejs.render(layoutPublic, {
  title: 'Sign in', body: '<p>page</p>',
  appName: 'RankHub', internalAppName: 'RankHub', productName: 'HarnessBiz',
  asset: (p) => p, tr: (s) => s, ...locals,
});

test('public layout chrome presents HarnessBiz when appName is the internal default', () => {
  const html = renderPublicLayout();
  assert.ok(html.includes('<title>Sign in · HarnessBiz</title>'), 'title suffix is the public brand');
  assert.ok(html.includes('<a class="brand" href="/"><span class="mark"></span><span>HarnessBiz</span></a>'), 'header wordmark is the public brand');
  assert.ok(html.includes('<footer class="pub-foot">HarnessBiz ·'), 'footer brand is the public brand');
  assert.ok(!html.includes('RankHub</title>'), 'title never ends in the internal name');
});

test('public layout does not duplicate the brand when the page title IS the brand', () => {
  const html = renderPublicLayout({ title: 'HarnessBiz' });
  assert.ok(html.includes('<title>HarnessBiz</title>'), 'bare brand title, no "HarnessBiz · HarnessBiz"');
});

test('public layout keeps a white-label brand override (agency brand_name wins)', () => {
  const html = renderPublicLayout({ appName: 'Acme Roofing Co' });
  assert.ok(html.includes('<title>Sign in · Acme Roofing Co</title>'), 'title suffix is the override brand');
  assert.ok(html.includes('<span>Acme Roofing Co</span>'), 'header wordmark is the override brand');
  assert.ok(!html.includes('HarnessBiz'), 'public brand does not leak onto a white-label page');
});

test('installed-app identity stays RankHub inside the flipped public layout', () => {
  const html = renderPublicLayout();
  assert.ok(html.includes('<meta name="apple-mobile-web-app-title" content="RankHub">'), 'web-app title stays RankHub');
  assert.ok(html.includes('href="/static/manifest.webmanifest"'), 'manifest link unchanged');
});

test('PWA manifests and the /download page keep the installed-app name', () => {
  const m1 = JSON.parse(read('../public/manifest.webmanifest'));
  assert.equal(m1.name, 'RankHub', 'field manifest name');
  assert.equal(m1.short_name, 'RankHub', 'field manifest short_name');
  const m2 = JSON.parse(read('../public/rankhub.webmanifest'));
  assert.equal(m2.name, 'RankHub Business', 'business manifest name');
  assert.equal(m2.short_name, 'RankHub', 'business manifest short_name');
  assert.ok(read('../views/public/install.ejs').includes('RankHub Business'), '/download keeps RankHub Business');
});

test('platform trust pages and /terms eyebrow take the public brand, not config.appName', () => {
  const trust = read('../src/launch/public-trust.js');
  assert.match(trust, /PRODUCT_NAME/, 'trust pages brand from PRODUCT_NAME');
  assert.ok(!trust.includes('brand:config.appName'), 'trust pages no longer brand from config.appName');
  const launch = read('../src/routes/agency-launch.js');
  assert.match(launch, /PRODUCT_NAME/, '/terms route maps the default name to PRODUCT_NAME');
});
