// Lane 5 (Reputation) pure rules: review links + balancing, spam rules, negative rating, widget option clamping.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLinks, pickLink, classifySpam, isNegative, widgetOptions, cleanWidgetSettings, linkListText } from '../src/crm/reputation-rules.js';

test('parseLinks: label | url per line, source guessed, bad address refused, duplicates dropped, max 5', () => {
  const ok = parseLinks('Google | https://g.page/r/abc/review\nhttps://www.facebook.com/x/reviews\n\nYelp | https://www.yelp.com/biz/x\nhttps://g.page/r/abc/review');
  assert.equal(ok.error, '');
  assert.deepEqual(ok.links.map((l) => [l.key, l.label, l.source]), [['l1', 'Google', 'google'], ['l2', 'Facebook', 'facebook'], ['l3', 'Yelp', 'yelp']]);
  assert.match(parseLinks('Google | not a link').error, /not a full web address/);
  assert.match(parseLinks('x | javascript:alert(1)').error, /not a full web address/);
  assert.match(parseLinks(Array.from({ length: 6 }, (_, i) => `https://e${i}.example/r`).join('\n')).error, /up to 5/);
  assert.equal(linkListText(ok.links).split('\n').length, 3);
});

test('pickLink: single keeps the first; rotate evens the split; fewest_reviews goes to the thinnest platform', () => {
  const links = parseLinks('Google | https://g.page/r/a\nFacebook | https://www.facebook.com/p/reviews\nYelp | https://www.yelp.com/biz/p').links;
  assert.equal(pickLink(links, 'single', { l1: 9 }).key, 'l1');
  assert.equal(pickLink([], 'rotate'), null);
  const given = {}; const order = [];
  for (let i = 0; i < 6; i++) { const l = pickLink(links, 'rotate', given); given[l.key] = (given[l.key] || 0) + 1; order.push(l.key); }
  assert.deepEqual(order, ['l1', 'l2', 'l3', 'l1', 'l2', 'l3']);
  assert.equal(pickLink(links, 'fewest_reviews', {}, { google: 40, facebook: 3, yelp: 9 }).key, 'l2');
  assert.equal(pickLink(links, 'fewest_reviews', { l2: 5, l3: 0 }, { google: 40, facebook: 3, yelp: 3 }).key, 'l3', 'tie on reviews goes to the one handed out least');
});

test('classifySpam: flags junk, leaves ordinary reviews alone', () => {
  const spam = (body, extra) => classifySpam({ body, ...extra });
  assert.equal(spam('Great crew, fixed our leak in one day.').spam, false);
  assert.equal(spam('Paid $4,500 on 10-12-2024 and 2024-10-12, happy.').spam, false, 'prices and dates are not phone numbers');
  assert.equal(spam('').spam, false);
  assert.match(spam('Visit www.cheap-seo.biz now').reason, /web address/);
  assert.match(spam('see https://x.example').reason, /web address/);
  assert.match(spam('call 859-555-0142 for a deal').reason, /phone/);
  assert.match(spam('mail me at a@b.co').reason, /email/);
  assert.match(spam('Buy now! Limited offer').reason, /advertisement/);
  assert.match(spam('aaaaaaaaaaaaaaaaaaaa').reason, /repeated/);
  assert.match(spam('THIS COMPANY IS THE WORST AND NOBODY SHOULD HIRE THEM EVER').reason, /capital/);
  assert.equal(spam('Short ok text here to compare!!', { sameBodyOtherAuthor: true }).spam, true);
  assert.equal(spam('Fine', { sameBodyOtherAuthor: true }).spam, false, 'short texts are not duplicate-checked');
});

test('isNegative uses the owner threshold', () => {
  assert.equal(isNegative(2, 2), true); assert.equal(isNegative(3, 2), false); assert.equal(isNegative(1, 3), true); assert.equal(isNegative(0, 3), false);
});

test('widgetOptions: the owner sets layout/sources/max/min; a visitor can narrow, never widen', () => {
  const s = { widget_layout: 'grid', widget_sources: 'google,facebook', widget_max: 8, widget_min_rating: 4 };
  assert.deepEqual(widgetOptions(s, {}), { layout: 'grid', sources: ['google', 'facebook'], sourcesNarrowedToNothing: false, max: 8, min: 4 });
  const o = widgetOptions(s, { layout: 'badge', source: 'google,yelp', max: '50', min: '1' });
  assert.equal(o.layout, 'badge'); assert.deepEqual(o.sources, ['google']); assert.equal(o.max, 8); assert.equal(o.min, 4);
  assert.equal(widgetOptions(s, { source: 'yelp' }).sourcesNarrowedToNothing, true, 'asking for a source the owner excluded shows nothing');
  const n = widgetOptions(s, { max: '3', min: '5' }); assert.equal(n.max, 3); assert.equal(n.min, 5);
  assert.equal(widgetOptions(s, { layout: '<script>' }).layout, 'grid');
  assert.deepEqual(widgetOptions({ widget_layout: 'list', widget_sources: '', widget_max: 12, widget_min_rating: 1 }, { source: 'yelp' }).sources, ['yelp']);
  assert.deepEqual(cleanWidgetSettings({ widget_layout: 'zzz', widget_sources: ['google', 'x'], widget_max: 99 }), { widget_layout: 'list', widget_sources: 'google', widget_max: 30 });
});
