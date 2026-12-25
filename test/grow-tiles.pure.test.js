// Gap #8 (2026-12-20): named Grow tiles for the buried tools. Insights and
// Industry Intelligence live on the Company profiles page (company trends /
// comparison and the evidence-backed profiles + permits), Expansion on the
// Territory board, Forecast on the Hiring forecast page, and Concierge on
// /ros/concierge/referrals. Each gets a tile under its real name in the Grow
// hub cards and the Classic owner directory, gated exactly like the surface
// it links to. Business Day has no Grow route (Jobs Home workday alignment)
// and is deliberately NOT tiled.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = 'mysql://test:test@127.0.0.1:3306/rankhub_test_tiles';
process.env.NODE_ENV = 'test';

const { strategyCards, ownerDirectory, growSections } = await import('../src/ros/strategy-navigation.js');

const PROJECT = 2;
const req = (apps, over = {}) => ({
  auth: { kind: 'session', user: { role: 'owner' }, workspace: { id: 1 } },
  ros: { access: { grow: 'full', jobs: 'full', money: 'full' }, role: {} },
  apps: new Set(apps), packScope: { canMoney: true }, canOpenRelated: () => true,
  ...over,
});
const FULL = ['seo', 'field', 'crm', 'concierge'];
const byKey = (cards, key) => cards.find(c => c.key === key);

test('named tiles link to the real existing routes', () => {
  const cards = strategyCards(req(FULL), PROJECT);
  const ii = byKey(cards, 'industry-intelligence');
  assert.ok(ii, 'industry-intelligence tile present');
  assert.equal(ii.title, 'Industry Intelligence');
  assert.equal(ii.href, '/ros/grow/companies?project=' + PROJECT);
  const ins = byKey(cards, 'insights');
  assert.ok(ins, 'insights tile present');
  assert.equal(ins.title, 'Insights');
  assert.equal(ins.href, '/ros/grow/companies?project=' + PROJECT + '#cp-trends');
  const exp = byKey(cards, 'expansion');
  assert.ok(exp, 'expansion tile present');
  assert.equal(exp.title, 'Expansion');
  assert.equal(exp.href, '/ros/grow/territories?project=' + PROJECT);
  const fc = byKey(cards, 'forecast');
  assert.ok(fc, 'forecast tile present');
  assert.equal(fc.title, 'Forecast');
  assert.equal(fc.href, '/ros/grow/hiring?project=' + PROJECT);
  const con = byKey(cards, 'concierge');
  assert.ok(con, 'concierge tile present');
  assert.equal(con.title, 'Concierge');
  assert.equal(con.href, '/ros/concierge/referrals?project=' + PROJECT);
  for (const c of [ii, ins, exp, fc, con]) {
    assert.ok(c.description.length > 10, c.key + ' carries a real description');
    assert.ok(c.label, c.key + ' carries a label');
  }
});

test('tiles follow the gates of the surfaces they link to', () => {
  const noSeo = strategyCards(req(['field', 'crm', 'concierge']), PROJECT);
  assert.equal(byKey(noSeo, 'insights'), undefined);
  assert.equal(byKey(noSeo, 'industry-intelligence'), undefined);
  assert.equal(byKey(noSeo, 'expansion'), undefined);
  assert.ok(byKey(noSeo, 'concierge'), 'concierge is not seo-gated');
  const noConcierge = strategyCards(req(['seo', 'field', 'crm']), PROJECT);
  assert.equal(byKey(noConcierge, 'concierge'), undefined);
  assert.ok(byKey(noConcierge, 'insights'), 'insights unaffected by concierge app');
  const noCrm = strategyCards(req(['seo', 'field', 'concierge']), PROJECT);
  assert.equal(byKey(noCrm, 'forecast'), undefined, 'forecast shares the hiring gates');
  const notOwner = strategyCards(req(FULL, { auth: { kind: 'session', user: { role: 'manager' }, workspace: { id: 1 } } }), PROJECT);
  assert.deepEqual(notOwner, [], 'owner-only hub: no tiles for non-owners');
});

test('Classic owner directory carries the same named tiles', () => {
  const dir = ownerDirectory(req(FULL), PROJECT);
  const want = {
    'business-industry-intelligence': ['Industry Intelligence', '/ros/grow/companies?project=' + PROJECT],
    'business-insights': ['Insights', '/ros/grow/companies?project=' + PROJECT + '#cp-trends'],
    'business-expansion': ['Expansion', '/ros/grow/territories?project=' + PROJECT],
    'business-forecast': ['Forecast', '/ros/grow/hiring?project=' + PROJECT],
    'business-concierge': ['Concierge', '/ros/concierge/referrals?project=' + PROJECT],
  };
  for (const [id, [name, route]] of Object.entries(want)) {
    const entry = dir.find(d => d.id === id);
    assert.ok(entry, id + ' in directory');
    assert.equal(entry.name, name);
    assert.equal(entry.route, route);
  }
});

test('hub sections bucket the new tiles with their surfaces', () => {
  const cards = strategyCards(req(FULL), PROJECT);
  const sections = growSections({ strategyCards: cards, primary_doors: [] }, PROJECT, { launch: false, canTrack: false });
  const keysIn = title => (sections.find(s => s.title === title)?.cards || []).map(c => c.key);
  const visibility = keysIn('Search and leads');
  for (const k of ['industry-intelligence', 'insights', 'expansion', 'concierge']) {
    assert.ok(visibility.includes(k), k + ' in Search and leads');
  }
  assert.ok(keysIn('Team and finances').includes('forecast'), 'forecast in Team and finances');
});
