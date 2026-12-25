// App-only model sweep (Dec 23, 2026, Marcos's ratified call; updated for
// the Dec 25, 2026 open-source launch): the public site sells the paid
// HarnessBiz app, $37/mo hosted (web, phone, desktop), "Turn your files
// into your own brain", Brain local-first on the user's device. The
// open-source door is now live ONLY on the designated launch surfaces
// (/self-hosted-vs-hosted and the EN /faq, plus the llms.txt index of
// those pages): free self-hosting under AGPL-3.0 with the public repo
// link. Every other rendered page and public view stays app-only — no
// self-host offer, no AGPL mention, no repo link, no donation ask.
// Internal code (PLANS keys, comments, the parked release branches) is
// out of scope; rendered public copy and the public views are the
// surface pinned here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { ALL_MARKETING_PAGES, pageByPath } from '../src/marketing/catalog.js';
import { renderMarketingPage, renderLlmsTxt } from '../src/marketing/render.js';
import { renderFoundingPresale } from '../src/marketing/founding-presale.js';
import { DEFAULT_TERMS_BODY } from '../src/agency/default-terms.js';
import { buildBlueprintLandingModel } from '../src/launch/phase1-pilot.js';

const OPTS = { origin: 'https://verticalagent.app', signupEnabled: false, member: false };
const STALE = /self[ -]?host|autohosped|\bAGPL\b|open[ -]source|código abierto|donaci|donat|github/i;

test('open-source model renders only on the designated launch surfaces', () => {
  const OSS_SURFACES = new Set(['/self-hosted-vs-hosted', '/faq']);
  for (const p of ALL_MARKETING_PAGES) {
    // The /self-hosted-vs-hosted PATH is a live URL kept as-is (route rename
    // is a separate decision); strip it so the check targets copy claims.
    const html = renderMarketingPage(p, OPTS).replaceAll('/self-hosted-vs-hosted', '');
    if (OSS_SURFACES.has(p.path)) {
      assert.ok(STALE.test(html), `${p.path}: designated surface must carry the launched open-source model`);
    } else {
      assert.ok(!STALE.test(html), `${p.path}: open-source claim outside the designated launch surfaces`);
    }
  }
});

test('llms.txt indexes the designated launch surfaces and still states $37 hosted', () => {
  const txt = renderLlmsTxt('https://verticalagent.app');
  assert.ok(txt.includes('AGPL-3.0'), 'llms.txt: self-hosted page index carries the AGPL-3.0 path');
  assert.ok(txt.includes('$37'), 'llms.txt: $37 stated');
});

test('pricing pages state the app-only offer: $37, billing and cancel terms', () => {
  for (const path of ['/pricing', '/es/pricing']) {
    const html = renderMarketingPage(pageByPath(path), OPTS);
    assert.ok(html.includes('$37'), `${path}: $37 stated`);
    assert.ok(/cancel/i.test(html) || /cancela/i.test(html), `${path}: cancel terms stated`);
    assert.ok(/suspend/i.test(html) || /suspende/i.test(html), `${path}: cancel suspends, never deletes`);
  }
});

test('public views carry no self-host door', () => {
  for (const view of ['vertical-agent.ejs', 'founding-apply.ejs', 'paid-signup.ejs']) {
    const src = readFileSync(new URL(`../views/public/${view}`, import.meta.url), 'utf8');
    assert.ok(!STALE.test(src), `${view}: stale open-source/self-host claim`);
  }
  const apply = readFileSync(new URL('../views/public/founding-apply.ejs', import.meta.url), 'utf8');
  assert.ok(!apply.includes('value="self"'), 'founding application offers no self-hosted tier');
});

test('homepage tiers display is hosted only', () => {
  const mount = readFileSync(new URL('../src/launch/mount-pack-d.js', import.meta.url), 'utf8');
  assert.ok(!mount.includes("code: 'self'"), 'landing render passes no self tier');
  assert.ok(!STALE.test(mount.slice(mount.indexOf('renderVerticalLanding'), mount.indexOf('renderVerticalLanding') + 2500)), 'landing render block is app-only');
  const model = buildBlueprintLandingModel();
  assert.deepEqual(model.plans.map((p) => p.monthly_price_cents), [3700], 'fallback model: hosted $37 only');
  assert.ok(!STALE.test(JSON.stringify(model)), 'fallback landing model is app-only');
});

test('terms body is app-only and still covers the operative terms', () => {
  assert.ok(!STALE.test(DEFAULT_TERMS_BODY), 'terms: stale open-source/self-host claim');
  for (const needle of ['$37', '30 days', '5%', 'Platform Support Access', '3 businesses']) {
    assert.ok(DEFAULT_TERMS_BODY.includes(needle), `terms cover: ${needle}`);
  }
});

test('founding presale page (staged) carries no self-host door', () => {
  const html = renderFoundingPresale({ origin: 'https://verticalagent.app', priceUsd: 37 });
  assert.ok(!STALE.test(html), 'presale: stale open-source/self-host claim');
  const waitlist = renderFoundingPresale({ origin: 'https://verticalagent.app', priceUsd: 37, waitlist: true });
  assert.ok(!STALE.test(waitlist), 'presale waitlist: stale open-source/self-host claim');
});
