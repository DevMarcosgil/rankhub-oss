// The publish gate: prePublishQA blocks on the rules named in the brief and shows the failing rule ids.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prePublishQA, loadFacts } from '../src/harvest/qa.js';

const facts = { phones: ['555-010-0100'], licences: ['900100'], domains: ['acmeproperty.example', 'acmeroofing.example'], mustAppear: [] };
const run = (d, ctx = {}) => prePublishQA(d, { facts, ...ctx });

test('a clean post passes', () => {
  const r = run({ channel: 'facebook', text: 'Fresh listing walkthrough this weekend in Richmond.', mediaUrl: 'https://acmeproperty.example/a.jpg' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.failing, []);
});

test('empty draft is blocked: nothing readable is never a pass', () => {
  const r = run({ channel: 'facebook', text: '   ' });
  assert.equal(r.ok, false);
  assert.deepEqual(r.failing, ['PQ-12']);
});

test('phone number in GBP post text blocks with SPL-G1', () => {
  const r = run({ channel: 'gbp', text: 'Call us today at (555) 010-0100 for a free quote on gutters.' });
  assert.ok(r.failing.includes('SPL-G1'));
  const ok = run({ channel: 'gbp', text: 'Ask about gutter repair in Richmond this week.' });
  assert.ok(!ok.failing.includes('SPL-G1'));
});

test('Facebook group post needs an image or a reshare', () => {
  assert.ok(run({ channel: 'fb_group', text: 'Just listed in Lexington.' }).failing.includes('SPL-F1'));
  assert.ok(!run({ channel: 'fb_group', text: 'Just listed in Lexington.', mediaUrl: 'https://x.test/a.jpg' }).failing.includes('SPL-F1'));
  assert.ok(!run({ channel: 'fb_group', text: 'Just listed in Lexington.', shareOf: 'https://facebook.com/post/1' }).failing.includes('SPL-F1'));
});

test('profanity, religion and politics lists block; street names are not religion', () => {
  const r = run({ channel: 'facebook', text: 'Damn good deal, God bless, vote for the best roof.', mediaUrl: 'https://x.test/a.jpg' });
  assert.ok(r.failing.includes('SPL-B1'));
  assert.ok(r.failing.includes('SPL-B2'));
  assert.ok(r.failing.includes('SPL-B3'));
  const street = run({ channel: 'facebook', text: 'Open house at 12 Church Street this Saturday.', mediaUrl: 'https://x.test/a.jpg' });
  assert.ok(!street.failing.includes('SPL-B2'));
  const hello = run({ channel: 'facebook', text: 'Hello neighbors, this is a classic assessment of shell shock.', mediaUrl: 'https://x.test/a.jpg' });
  assert.ok(!hello.failing.includes('SPL-B1'), 'whole words only: hello/class/assess');
});

test('identical text across profiles blocks (SPL-G2), the same profile does not', () => {
  const text = 'Roof inspection season is here in Central Kentucky, book yours early.';
  const ctx = { siblings: [{ channel: 'gbp', profile: 'project:2', text: 'Roof inspection season is here in Central Kentucky, BOOK YOURS early!' }] };
  assert.ok(run({ channel: 'facebook', text, profile: 'project:1', mediaUrl: 'https://x.test/a.jpg' }, ctx).failing.includes('SPL-G2'));
  assert.ok(!run({ channel: 'facebook', text, profile: 'project:2', mediaUrl: 'https://x.test/a.jpg' }, { siblings: [{ channel: 'facebook', profile: 'project:2', text }] }).failing.includes('SPL-G2'));
});

test('unverified phone, URL, licence and price claims block; the owner ack releases them', () => {
  const text = 'Roof repair from $4,500. Call 859-555-0142 or visit example-roofs.com. KY licence 111111.';
  const blocked = run({ channel: 'facebook', text, mediaUrl: 'https://x.test/a.jpg' });
  for (const id of ['PQ-01', 'PQ-02', 'PQ-03', 'PQ-06']) assert.ok(blocked.failing.includes(id), id);
  const released = run({ channel: 'facebook', text, mediaUrl: 'https://x.test/a.jpg', verified: { claims: true } });
  assert.equal(released.ok, true);
  assert.deepEqual(released.released.sort(), ['PQ-01', 'PQ-02', 'PQ-03', 'PQ-06']);
  const good = run({ channel: 'facebook', text: 'Call 555.010.0100 or see acmeproperty.example. License No. 900100.', mediaUrl: 'https://x.test/a.jpg' });
  assert.equal(good.ok, true, JSON.stringify(good.blocks));
});

test('regulated phrases block, warn-level phrases only warn', () => {
  assert.ok(run({ channel: 'facebook', text: 'We will waive your deductible on every claim.', mediaUrl: 'https://x.test/a.jpg' }).failing.includes('PQ-04'));
  const w = run({ channel: 'facebook', text: 'Now with a lifetime warranty on select systems.', mediaUrl: 'https://x.test/a.jpg' });
  assert.equal(w.ok, true);
  assert.ok(w.warnings.some((x) => x.id === 'PQ-04'));
});

test('video needs a clean trending sound; fenced pages are blocked', () => {
  assert.ok(run({ channel: 'tiktok', text: 'Roof walk', mediaType: 'video', mediaUrl: 'https://x.test/a.mp4' }).failing.includes('SPL-V1'));
  assert.ok(run({ channel: 'tiktok', text: 'Roof walk', mediaType: 'video', mediaUrl: 'https://x.test/a.mp4', audio: 'Worship Anthem' }).failing.includes('SPL-V2'));
  assert.ok(run({ channel: 'tiktok', text: 'Roof walk', mediaType: 'video', mediaUrl: 'https://x.test/a.mp4', audio: 'Sunny Day Beat' }).ok);
  assert.ok(run({ channel: 'facebook', profile: 'Affordable Property Repairs', text: 'Hi', mediaUrl: 'https://x.test/a.jpg' }).failing.includes('SPL-F3'));
});

test('GBP offer posts need title and dates; tel mismatch and template tokens block', () => {
  assert.ok(run({ channel: 'gbp', postType: 'offer', text: 'Spring gutter offer for homeowners.' }).failing.includes('BIBLE:B1.3'));
  assert.ok(!run({ channel: 'gbp', postType: 'offer', offer: { title: 'Spring', start: '2026-04-01', end: '2026-04-30' }, text: 'Spring gutter offer for homeowners.' }).failing.includes('BIBLE:B1.3'));
  const html = '<p><a href="tel:8595550143">(555) 010-0100</a></p>';
  assert.ok(run({ channel: 'facebook', html, text: 'page' }).failing.includes('PQ-07'));
  assert.ok(run({ channel: 'facebook', text: 'Call [[CPS-PHONE]] today', mediaUrl: 'https://x.test/a.jpg' }).failing.includes('PQ-08'));
});

test('cadence overruns warn, they do not block', () => {
  const r = run({ channel: 'instagram', text: 'One more reel for the day.', mediaUrl: 'https://x.test/a.jpg' }, { todayCounts: { instagram: 1 } });
  assert.equal(r.ok, true);
  assert.ok(r.warnings.some((w) => w.id === 'SPL-C2'));
});

test('default facts file is public-values only and loads', () => {
  const f = loadFacts();
  assert.ok(f.phones.length >= 1);
  assert.ok(f.domains.includes('ops.example.com'));
  assert.ok(!JSON.stringify(f).match(/password|token|secret/i));
});
