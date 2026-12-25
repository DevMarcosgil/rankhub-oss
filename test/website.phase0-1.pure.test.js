// Website Phase 0 + Phase 1 (Dec 20, 2026; model updated Dec 23, 2026 and
// Dec 25, 2026): the public site must sell the app-only model — the paid
// HarnessBiz app, hosted $37/mo, bring your own AI, no per-seat pricing,
// no AI credit meter, marketplace 5% — and must never again render the
// dead $0/$49/$149 or $49/$149/$299 ladders, or the dead Dec 16 rental
// terms ($300/$500 rents, Founding 20, 24-month lock). The Dec 25, 2026
// open-source launch superseded the Dec 22 hold on the designated
// surfaces only (/self-hosted-vs-hosted, /faq, the public landing); the
// territory cap still exists in enforcement code and legal terms but is
// no longer pitched in marketing copy. The buy path while PAID_SIGNUP is
// dark is an honest hosted application that stores the lead; /terms must
// serve real terms, not the empty shell.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

import { ALL_MARKETING_PAGES, pageByPath } from '../src/marketing/catalog.js';
import { renderMarketingPage, renderLlmsTxt } from '../src/marketing/render.js';
import { isPublicPath } from '../src/security.js';

const OPTS = { origin: 'https://verticalagent.app', signupEnabled: false, member: false };
const render = (path) => renderMarketingPage(pageByPath(path), OPTS);
const DEAD = /\$49|\$149|\$299|\$0\/month|Free plan|free tier/i;

test('pricing page (EN + ES) states the app-only model and no dead ladder', () => {
  for (const path of ['/pricing', '/es/pricing']) {
    const html = render(path);
    assert.ok(html.includes('$37'), `${path}: hosted $37 stated`);
    assert.ok(!/self[ -]?host|autohosped|AGPL|open[ -]source|código abierto|donat|donaci/i.test(html), `${path}: no held open-source offer`);
    assert.ok(!html.includes('$300'), `${path}: dead $300 rent absent`);
    assert.ok(!DEAD.test(html), `${path}: no dead ladder pricing`);
  }
});

test('pricing page carries the seat-math comparison from the teardown', () => {
  const html = render('/pricing');
  assert.ok(html.includes('718'), 'JobNimbus ~$718/mo for a 5-person shop');
  assert.ok(html.includes('228'), 'Housecall Pro ~$228/mo after add-ons');
  assert.ok(/17,?000|17K/.test(html) && /40,?000|40K/.test(html), 'ServiceTitan $17K-$40K first year');
  assert.ok(/444/.test(html), 'our $444/yr hosted anchor');
});

test('decision-core pages exist, are public, and are in the sitemap set', () => {
  for (const path of ['/how-it-works', '/territory', '/founding', '/self-hosted-vs-hosted', '/sell']) {
    assert.ok(pageByPath(path), `${path} in catalog`);
    assert.ok(isPublicPath(path), `${path} in the PUBLIC set`);
  }
  const llms = renderLlmsTxt('https://verticalagent.app');
  for (const path of ['/how-it-works', '/territory', '/founding', '/sell']) {
    assert.ok(llms.includes(path), `llms.txt indexes ${path}`);
  }
});

test('model page (/founding path) states the app-only model in full', () => {
  const html = render('/founding');
  assert.ok(!/AGPL|donation|donaci/i.test(html), 'no AGPL, no donation ask');
  assert.ok(!/self[ -]?host|open[ -]source/i.test(html), 'no self-host door');
  assert.ok(html.includes('$37'), 'hosted $37 stated');
  assert.ok(/30 days/.test(html) && /refund/i.test(html), 'hosted first-month refund within 30 days of first review');
  assert.ok(/month-to-month/.test(html), 'hosted is month-to-month');
  assert.ok(!/Founding/.test(html), 'no Founding cohort terms');
  assert.ok(!/24-month|24 months/.test(html), 'no 24-month rent lock');
});

test('territory page explains hosted areas without pitching the cap (de-pitched Dec 25, 2026)', () => {
  const html = render('/territory');
  assert.ok(/How Hosted Areas Work/.test(html), 'retitled to how hosted areas work');
  assert.ok(/trade/i.test(html) && /area you serve/i.test(html), 'application records trade + area');
  assert.ok(/Availability can be limited/.test(html), 'availability stated neutrally');
  assert.ok(!/3 (businesses|companies|shops)|three per trade|holds your territory|door closes/i.test(html), 'no scarcity pitch of the cap in marketing copy');
  assert.ok(!/radius|county lines|ZIP code list/i.test(html), 'no boundary definition promised (Marcos ruling, Dec 16)');
});

test('sell page states 5% and the Stripe Connect payout caveat', () => {
  const html = render('/sell');
  assert.ok(/5%/.test(html), 'marketplace take is 5%');
  assert.ok(/Stripe Connect/.test(html), 'payouts activate with Stripe Connect — no promise sellers are paid today');
});

test('BYO-AI page explains the harness and the approval fence', () => {
  const html = render('/how-it-works');
  assert.ok(/MCP/.test(html), 'connects over MCP');
  assert.ok(/approval/i.test(html), 'approval tiers named');
  assert.ok(/Hermes/.test(html), 'works with Hermes/OpenClaw-class agents');
});

test('marketing CTA for a signed-out visitor lands on the application, not a dead end', () => {
  const html = render('/pricing');
  assert.ok(html.includes('href="/signup"'), 'CTA points at /signup (the hosted application while signup is dark)');
  assert.ok(/Hosted/.test(html), 'CTA names the hosted application');
});

test('/for/roofing redirects to the roofing vertical page', () => {
  const routes = readFileSync(new URL('../src/routes/marketing-pages.js', import.meta.url), 'utf8');
  assert.match(routes, /\/for\/roofing/, 'redirect registered');
  assert.match(routes, /\/for\/roofers/, 'target is /for/roofers');
});

test('terms: a built-in default serves real terms when no revision is published', () => {
  const file = new URL('../src/agency/default-terms.js', import.meta.url);
  assert.ok(existsSync(file), 'src/agency/default-terms.js exists');
  return import('../src/agency/default-terms.js').then((m) => {
    const body = m.DEFAULT_TERMS_BODY || '';
    assert.ok(body.length > 1500, 'terms body is substantive');
    for (const needle of ['$37', '30 days', '5%', 'Platform Support Access', '3 businesses']) {
      assert.ok(body.includes(needle), `terms cover: ${needle}`);
    }
    assert.ok(!/AGPL|self-host/i.test(body), 'terms carry no held open-source offer');
    const route = readFileSync(new URL('../src/routes/agency-launch.js', import.meta.url), 'utf8');
    assert.match(route, /default-terms/, 'the public terms route falls back to the built-in terms');
  });
});

test('signup: closed signup renders the hosted application and the apply POST stores the lead', () => {
  const app = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
  assert.match(app, /founding-apply\.ejs/, 'GET /signup renders the application view while enrollment is by application');
  assert.match(app, /app\.post\('\/founding\/apply'/, 'POST /founding/apply handler exists');
  assert.match(app, /crm_contacts/, 'application stored as a CRM contact');
  assert.match(app, /founding-application/, 'stored with the founding-application source');
  assert.ok(isPublicPath('/founding/apply'), 'apply endpoint is public');
  assert.ok(existsSync(new URL('../views/public/founding-apply.ejs', import.meta.url)), 'application view exists');
});

test('home landing sells the app-only model, not the old SEO-agency pitch', () => {
  const ejs = readFileSync(new URL('../views/public/vertical-agent.ejs', import.meta.url), 'utf8');
  assert.ok(!/Be your own/.test(ejs), 'old headline gone');
  assert.ok(!/open source|AGPL|self-host/i.test(ejs), 'no held open-source offer on the home');
  assert.ok(ejs.includes('$37'), 'hosted $37 on the home');
  assert.ok(/3 hosted businesses|three hosted businesses/i.test(ejs), 'hosted exclusivity on the home');
  assert.ok(!DEAD.test(ejs), 'no dead ladder on the home');
});

test('no catalog page renders dead pricing anywhere', () => {
  for (const p of ALL_MARKETING_PAGES) {
    const html = renderMarketingPage(p, OPTS);
    assert.ok(!DEAD.test(html), `${p.path} renders dead pricing`);
  }
});
