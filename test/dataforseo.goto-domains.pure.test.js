// Google goto rollout (2026-10-30): SERP results wrapped in https://google.com/goto?url=... arrive with domain
// "google.com". extractResult takes the real site from the breadcrumb so rank checks find our pages again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractResult, breadcrumbHost, resolveGotoItem } from '../src/data/dataforseo.js';
import { parsePositions } from '../src/engines/ranktrack.js';

const goto = (crumb, extra = {}) => ({ type: 'organic', domain: 'google.com', url: 'https://google.com/goto?url=CAESWgHEIkXX&gsessionid=abc', breadcrumb: crumb, ...extra });

test('breadcrumbHost reads the site from a DataForSEO breadcrumb', () => {
  assert.equal(breadcrumbHost('https://acmeroofing.example › roof-repair-lexington-ky'), 'acmeroofing.example');
  assert.equal(breadcrumbHost('https://www.Example.com › a › b'), 'example.com');
  assert.equal(breadcrumbHost('example.org'), 'example.org');
  assert.equal(breadcrumbHost('https://www.google.com › maps'), null);
  assert.equal(breadcrumbHost('Roofing › Lexington'), null);
  assert.equal(breadcrumbHost(''), null);
  assert.equal(breadcrumbHost(null), null);
});

test('only goto-wrapped items are rewritten, and the goto link is kept', () => {
  const plain = { type: 'organic', domain: 'aleroofingky.com', url: 'https://aleroofingky.com/', breadcrumb: 'https://other.com' };
  assert.deepEqual(resolveGotoItem({ ...plain }), plain);
  const g = resolveGotoItem(goto('https://acmeroofing.example › roof-inspection'));
  assert.equal(g.domain, 'acmeroofing.example');
  assert.equal(g.goto_domain, 'google.com');
  assert.match(g.goto_url, /google\.com\/goto/);
  // D-473: with no site known the domain is null, never google.com (Google is not a competitor), and the goto
  // link is never left in url.
  const noCrumb = resolveGotoItem(goto(undefined));
  assert.equal(noCrumb.domain, null);
  assert.equal(noCrumb.url, null);
  assert.equal(noCrumb.goto_domain, 'google.com');
});

test('a rank check finds our page again when Google wraps the results', () => {
  const raw = { tasks: [{ result: [{ keyword: 'roof repair lexington ky', item_types: ['organic'], items: [
    goto('https://aleroofingky.com › roof-repair', { rank_group: 1, rank_absolute: 1 }),
    goto('https://pinnacleroofingteam.com', { rank_group: 2, rank_absolute: 2 }),
    goto('https://acmeroofing.example › roof-repair-lexington-ky', { rank_group: 3, rank_absolute: 4 }),
  ] }] }] };
  const [result] = extractResult(raw);
  const parsed = parsePositions(result, 'acmeroofing.example');
  assert.equal(parsed.position, 3);
  assert.equal(parsed.rankAbsolute, 4);
  assert.deepEqual(parsed.top10.map((r) => r.domain), ['aleroofingky.com', 'pinnacleroofingteam.com', 'acmeroofing.example']);
  assert.equal(parsed.rows.find((r) => r.rank === 3).own, true);
});

test('without the fix the same answer would read as not ranked (guards the regression)', () => {
  const result = { items: [goto('https://acmeroofing.example', { rank_group: 1 })] };
  assert.equal(parsePositions(result, 'acmeroofing.example').position, null);
});
