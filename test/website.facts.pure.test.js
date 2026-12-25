// Website facts consistency (Dec 20, 2026): the live census found the
// marketing catalog stating three different tool counts (366 on the
// ai-harness page, 394 on pricing/how-it-works/self-hosted) while
// production /healthz reported a 438-tool catalog, and four /for/ cost
// answers deflecting to the pricing page (two implying nonexistent
// "depth" tiers) instead of stating the locked flat rent the way the
// build plan's Phase 3.1 repair requires. The sitemap also omitted the
// live public /verticalagent, /terms, /privacy and /download routes.
import test from 'node:test';
import assert from 'node:assert/strict';

import { ALL_MARKETING_PAGES, pageByPath } from '../src/marketing/catalog.js';
import { renderMarketingPage } from '../src/marketing/render.js';
import { publicUrls } from '../src/engines/research-loop.js';

const OPTS = { origin: 'https://verticalagent.app', signupEnabled: false, member: false };
const render = (path) => renderMarketingPage(pageByPath(path), OPTS);

test('no page states a stale tool count; every stated count agrees', () => {
  const counts = new Set();
  for (const p of ALL_MARKETING_PAGES) {
    const html = renderMarketingPage(p, OPTS);
    assert.ok(!/366 (tools|herramientas)/.test(html), `${p.path}: stale 366 tool count`);
    assert.ok(!/394 (tools|herramientas)/.test(html), `${p.path}: stale 394 tool count`);
    for (const m of html.matchAll(/(\d+) (?:tools|herramientas)/g)) counts.add(m[1]);
  }
  assert.equal(counts.size, 1, `tool count must be one consistent figure, got: ${[...counts].join(', ')}`);
});

test('/for/ cost answers state the flat price instead of deflecting', () => {
  for (const path of ['/for/roofers', '/for/property-managers', '/for/facilities', '/for/remodelers']) {
    const html = render(path);
    assert.ok(!/numbers are on the pricing page/i.test(html), `${path}: deflects price to the pricing page`);
    assert.ok(!/see the pricing page for the numbers/i.test(html), `${path}: deflects price to the pricing page`);
    assert.ok(!/how deep you run the harness/i.test(html), `${path}: implies depth tiers that do not exist`);
    assert.ok(!/what each depth adds/i.test(html), `${path}: implies depth tiers that do not exist`);
    assert.ok(html.includes('$37'), `${path}: states the $37 hosted price`);
    assert.ok(!/self[ -]?host|autohosped|AGPL|open[ -]source|donat/i.test(html), `${path}: no held open-source offer`);
  }
});

test('sitemap set includes the live public content routes', () => {
  const urls = publicUrls('https://verticalagent.app');
  for (const p of ['/verticalagent', '/terms', '/privacy', '/download']) {
    assert.ok(urls.includes(`https://verticalagent.app${p}`), `sitemap includes ${p}`);
  }
});
