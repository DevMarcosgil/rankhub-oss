// GTM Executors Phase 3 — signals, pure half: the taxonomy, the score
// table, the heat bands, the exactly-once key, and event normalization.
// No DB. Run:
//   node scripts/quiet.mjs -- node --test test/gtm-signals.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TAXONOMY, scoreSignal, heatFor, signalKeyFor, normalizeEvent } from '../src/gtm/signals.js';

const NOW = new Date('2026-12-23T12:00:00Z');
const daysAgo = (n) => new Date(NOW.getTime() - n * 86400000).toISOString().slice(0, 10);
const ev = (over = {}) => normalizeEvent({ type: 'funding', title: 'Acme raises a round', source: 'news', observed_at: daysAgo(0), ...over });

test('TAXONOMY: the five types carry the design-doc base scores', () => {
  assert.equal(TAXONOMY.funding.base, 90);
  assert.equal(TAXONOMY['leadership-change'].base, 80);
  assert.equal(TAXONOMY['job-post'].base, 70);
  assert.equal(TAXONOMY['tech-install'].base, 60);
  assert.equal(TAXONOMY.other.base, 40);
  for (const t of Object.values(TAXONOMY)) {
    assert.equal(typeof t.firstMove, 'string');
    assert.ok(t.firstMove.length > 0 && !t.firstMove.includes('\n'), 'first move is one line');
  }
});

test('scoreSignal: base + recency bands + mapped bonus, clamped 0..100', () => {
  // funding today, mapped: 90 + 0 + 10 = 100 (clamp keeps it at 100, not 110 for hotter bases)
  assert.equal(scoreSignal(ev({ contact_id: 5 }), NOW), 100);
  // funding today, unmapped: 90
  assert.equal(scoreSignal(ev(), NOW), 90);
  // leadership-change 45d ago, mapped by email-resolved id: 80 - 10 + 10 = 80
  assert.equal(scoreSignal(ev({ type: 'leadership-change', observed_at: daysAgo(45), contact_id: 9 }), NOW), 80);
  // job-post at the 31-day edge: 70 - 10 = 60
  assert.equal(scoreSignal(ev({ type: 'job-post', observed_at: daysAgo(31) }), NOW), 60);
  // tech-install at the 90-day edge: 60 - 10 = 50
  assert.equal(scoreSignal(ev({ type: 'tech-install', observed_at: daysAgo(90) }), NOW), 50);
  // other at 91 days, mapped: 40 - 25 + 10 = 25
  assert.equal(scoreSignal(ev({ type: 'other', observed_at: daysAgo(91), contact_id: 3 }), NOW), 25);
  // funding 100 days old, unmapped: 90 - 25 = 65
  assert.equal(scoreSignal(ev({ observed_at: daysAgo(100) }), NOW), 65);
  // a future observation is fresh, never negative-aged: 70 + 0 = 70
  assert.equal(scoreSignal(ev({ type: 'job-post', observed_at: daysAgo(-5) }), NOW), 70);
});

test('heatFor: >=75 hot, >=45 warm, else cool', () => {
  assert.equal(heatFor(100), 'hot');
  assert.equal(heatFor(75), 'hot');
  assert.equal(heatFor(74), 'warm');
  assert.equal(heatFor(45), 'warm');
  assert.equal(heatFor(44), 'cool');
  assert.equal(heatFor(0), 'cool');
});

test('signalKeyFor: sig: + 40 hex, stable across calls, distinct across events', () => {
  const a = ev({ external_id: 'ext-1', contact_id: 5 });
  const k1 = signalKeyFor(a);
  assert.match(k1, /^sig:[0-9a-f]{40}$/);
  assert.equal(signalKeyFor(ev({ external_id: 'ext-1', contact_id: 5 })), k1, 'same event, same key');
  assert.notEqual(signalKeyFor(ev({ external_id: 'ext-2', contact_id: 5 })), k1, 'external id distinguishes');
  assert.notEqual(signalKeyFor(ev({ external_id: 'ext-1', contact_id: 6 })), k1, 'contact distinguishes');
  assert.notEqual(signalKeyFor(ev({ external_id: 'ext-1', contact_id: 5, title: 'Different headline' })), k1, 'title distinguishes');
  assert.notEqual(signalKeyFor(ev({ external_id: 'ext-1', contact_id: 5, type: 'job-post' })), k1, 'type distinguishes');
  assert.notEqual(signalKeyFor(ev({ external_id: 'ext-1', contact_id: 5, observed_at: daysAgo(3) })), k1, 'observed date distinguishes');
});

test('normalizeEvent: coerces an unknown type to other and keeps the original in detail', () => {
  const n = normalizeEvent({ type: 'office-move', title: 'Acme moved HQ', source: 'blog', observed_at: '2026-12-20' });
  assert.equal(n.type, 'other');
  assert.equal(n.detail.originalType, 'office-move');
  const known = ev({ type: 'job-post' });
  assert.equal(known.type, 'job-post');
  assert.equal(known.detail.originalType, undefined);
});

test('normalizeEvent: title, source and observed_at are required, with reasons', () => {
  assert.throws(() => normalizeEvent({ source: 'x', observed_at: '2026-12-20' }), /title/i);
  assert.throws(() => normalizeEvent({ title: 'x', observed_at: '2026-12-20' }), /source/i);
  assert.throws(() => normalizeEvent({ title: 'x', source: 'y' }), /observed/i);
  assert.throws(() => normalizeEvent({ title: 'x', source: 'y', observed_at: 'not-a-date' }), /observed/i);
  assert.throws(() => normalizeEvent(null), /./);
});

test('normalizeEvent: carries the mapping + dedupe fields through', () => {
  const n = ev({ external_id: 'abc', contact_id: 42, email: 'A@Example.com', phone: '859-555-0134' });
  assert.equal(n.externalId, 'abc');
  assert.equal(n.contactId, 42);
  assert.equal(n.email, 'a@example.com');
  assert.equal(n.phone, '859-555-0134');
  assert.equal(n.observedDate, daysAgo(0));
});
