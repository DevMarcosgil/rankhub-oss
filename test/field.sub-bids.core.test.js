// test/field.sub-bids.core.test.js — sub bidding pure logic (migration 246): token hashing and redaction, money parsing, distance,
// the compliance badge and the leveling math. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { newBidToken, hashBidToken, redactBidPath, TOKEN_RE, centsOf, moneyText, haversineMiles, tradesOf, tradeMatches, complianceOf, levelBids, inviteEmail } from '../src/field/sub-bids-core.js';

test('a bid token is 32 hex and only its SHA-256 identifies it', () => {
  const a = newBidToken(); const b = newBidToken();
  assert.match(a, TOKEN_RE); assert.notEqual(a, b);
  const h = hashBidToken(a);
  assert.match(h, /^[a-f0-9]{64}$/);
  assert.notEqual(h, a); assert.ok(!h.includes(a));
  assert.equal(hashBidToken(a), h, 'stable');
  assert.notEqual(hashBidToken(b), h);
});

test('a bid path is masked for logs (the request-log redactor is checked in field.sub-bids.test.js)', () => {
  const t = newBidToken();
  assert.equal(redactBidPath(`/share/bid/${t}/photo/4`), '/share/bid/[redacted]/photo/4');
});

test('the migration stores no token column and no float money', () => {
  const sql = fs.readFileSync(path.resolve(import.meta.dirname, '../migrations/246_field_sub_bidding.sql'), 'utf8').replace(/^\s*--.*$/gm, '');
  assert.match(sql, /token_hash CHAR\(64\)/);
  assert.doesNotMatch(sql, /\btoken\s+(VARCHAR|CHAR)/i);
  for (const m of sql.matchAll(/(\w*cents)\s+(\w+)/g)) assert.equal(m[2].toUpperCase(), 'BIGINT', m[1]);
  assert.doesNotMatch(sql, /CHARACTER\s+SET|COLLATE|CHARSET/i);
});

test('centsOf parses dollar text into integer cents without floats', () => {
  assert.equal(centsOf('12500'), 1250000);
  assert.equal(centsOf('$12,500.5'), 1250050);
  assert.equal(centsOf('0.07'), 7);
  assert.equal(centsOf('19.99'), 1999);
  assert.equal(centsOf('1,250.00'), 125000);
  assert.equal(centsOf(300), 30000);
  assert.equal(centsOf('-300'), null, 'a base bid is never negative');
  assert.equal(centsOf('-300', { signed: true }), -30000);
  assert.equal(centsOf('-$1,500.25', { signed: true }), -150025);
  for (const bad of ['', 'abc', '1.234', '1e5', '12 000', '$', '--5', null, undefined, NaN]) assert.equal(centsOf(bad), null, String(bad));
  assert.equal(centsOf('9999999999999'), null, 'more than twelve digits is refused');
  assert.equal(moneyText(125050), '$1,250.50'); assert.equal(moneyText(-30000), '-$300.00'); assert.equal(moneyText(5), '$0.05');
});

test('haversine, trades and radius matching', () => {
  const richmond = { lat: 37.7479, lng: -84.2947 }; const lexington = { lat: 38.0406, lng: -84.5037 };
  const d = haversineMiles(richmond, lexington);
  assert.ok(d > 20 && d < 26, `Richmond to Lexington is about 23 miles, got ${d}`);
  assert.equal(haversineMiles(richmond, richmond), 0);
  assert.equal(haversineMiles(richmond, { lat: null, lng: null }), null);
  assert.equal(haversineMiles(richmond, {}), null);
  assert.deepEqual(tradesOf(' Roofing, gutters ,ROOFING;Sheet  Metal'), ['gutters', 'roofing', 'sheet metal']);
  assert.ok(tradeMatches('roofing, gutters', 'Roofing'));
  assert.ok(!tradeMatches('gutters', 'roofing'));
  assert.ok(tradeMatches('gutters', ''), 'a package with no trade matches everyone');
});

test('compliance badge: unlinked, missing, expired, expiring and clear', () => {
  const today = '2026-10-17';
  assert.equal(complianceOf(null, today).level, 'unknown'); assert.equal(complianceOf(null, today).ok, false);
  const good = { coi_expires_on: '2027-03-01', license_expires_on: null, w9_on_file: true };
  assert.deepEqual([complianceOf(good, today).ok, complianceOf(good, today).level], [true, 'ok']);
  const exp = complianceOf({ ...good, coi_expires_on: '2026-10-01' }, today);
  assert.equal(exp.ok, false); assert.ok(exp.flags.some((f) => f.key === 'coi_expired'));
  assert.equal(complianceOf({ ...good, coi_expires_on: '' }, today).flags[0].key, 'coi_missing');
  const soon = complianceOf({ ...good, coi_expires_on: '2026-11-10' }, today);
  assert.equal(soon.ok, true); assert.equal(soon.level, 'warn');
  assert.equal(complianceOf({ ...good, coi_expires_on: new Date('2026-10-17T00:00:00Z') }, today).level, 'warn', 'a DATE value from the driver is a Date');
  const noW9 = complianceOf({ ...good, w9_on_file: false }, today);
  assert.equal(noW9.ok, false); assert.ok(noW9.flags.some((f) => f.key === 'w9_missing'));
  assert.equal(complianceOf({ ...good, license_expires_on: '2026-01-01' }, today).ok, false);
});

const ITEMS = [{ id: 1, kind: 'base', label: 'Tear off' }, { id: 2, kind: 'base', label: 'Install membrane' }, { id: 3, kind: 'base', label: 'Flashing' }, { id: 4, kind: 'alternate', label: '80 mil' }];
const full = (over = {}) => [{ item_id: 1, included: 1, price_cents: 0 }, { item_id: 2, included: 1, price_cents: 0 }, { item_id: 3, included: 1, price_cents: 0 }, { item_id: 4, included: 1, price_cents: 150000 }].map((l) => ({ ...l, ...(over[l.item_id] || {}) }));
const ok = { ok: true }; const bad = { ok: false };

test('leveling: gaps are flagged, never priced in; the lowest cleared bid with full scope is highlighted', () => {
  const bids = [
    { id: 10, sub: 'Cheap but short', base_bid_cents: 800000, compliance: ok, submitted_at: '2026-10-10', lines: full({ 3: { included: 0 } }) },
    { id: 11, sub: 'Full scope', base_bid_cents: 1000000, compliance: ok, submitted_at: '2026-10-11', lines: full() },
    { id: 12, sub: 'Uninsured', base_bid_cents: 700000, compliance: bad, submitted_at: '2026-10-09', lines: full() },
    { id: 13, sub: 'Dearer', base_bid_cents: 1200000, compliance: ok, submitted_at: '2026-10-12', lines: full() },
  ];
  const L = levelBids(ITEMS, bids);
  const by = (id) => L.rows.find((r) => r.bid_id === id);
  assert.deepEqual(by(10).gaps, [3]); assert.equal(by(10).complete, false);
  assert.equal(by(10).base_bid_cents, 800000, 'the short bid is not adjusted');
  assert.equal(L.lowest_bid_id, 11); assert.equal(L.lowest_has_gaps, false);
  assert.equal(L.lowest_overall_bid_id, 12, 'cheapest overall is shown for context even though it is not cleared');
  assert.equal(by(11).is_lowest, true); assert.equal(by(13).is_lowest, false);
  assert.equal(by(13).over_lowest_cents, 200000); assert.equal(by(10).over_lowest_cents, -200000);
  const alt = by(11).cells.find((c) => c.item_id === 4);
  assert.equal(alt.offered, true); assert.equal(alt.price_cents, 150000);
  assert.equal(by(11).base_bid_cents, 1000000, 'alternates never change the base bid');
  assert.deepEqual(L.base_items.map((i) => i.id), [1, 2, 3]); assert.deepEqual(L.alternate_items.map((i) => i.id), [4]);
});

test('leveling: a missing line counts as a gap; no cleared bid -> none highlighted; only gappy cleared bids -> lowest with has_gaps', () => {
  const noLine = levelBids(ITEMS, [{ id: 1, sub: 'A', base_bid_cents: 500000, compliance: ok, lines: [{ item_id: 1, included: 1 }] }]);
  assert.deepEqual(noLine.rows[0].gaps, [2, 3]);
  assert.equal(noLine.lowest_bid_id, 1); assert.equal(noLine.lowest_has_gaps, true);
  const none = levelBids(ITEMS, [{ id: 1, sub: 'A', base_bid_cents: 500000, compliance: bad, lines: full() }]);
  assert.equal(none.lowest_bid_id, null); assert.equal(none.lowest_overall_bid_id, 1);
  assert.equal(none.rows[0].over_lowest_cents, null);
  const empty = levelBids(ITEMS, []);
  assert.deepEqual([empty.rows.length, empty.lowest_bid_id, empty.lowest_overall_bid_id], [0, null, null]);
});

test('leveling: a tie goes to the earlier bid; an unticked alternate is not offered', () => {
  const L = levelBids(ITEMS, [
    { id: 2, sub: 'Later', base_bid_cents: 900000, compliance: ok, submitted_at: '2026-10-12', lines: full() },
    { id: 1, sub: 'Earlier', base_bid_cents: 900000, compliance: ok, submitted_at: '2026-10-11', lines: full({ 4: { included: 0, price_cents: 0 } }) },
  ]);
  assert.equal(L.lowest_bid_id, 1);
  assert.equal(L.rows.find((r) => r.bid_id === 1).cells.find((c) => c.item_id === 4).offered, false);
});

test('invite email names the sub, the package and the link, and says nothing about price', () => {
  const m = inviteEmail({ business: 'Acme Roofing', sub: { name: 'Dana Smith' }, pkg: { title: 'Flat roof', trade: 'roofing', due_at: '2026-10-24T13:00:00Z' }, link: 'https://x.test/share/bid/' + 'a'.repeat(32) });
  assert.match(m.subject, /Invitation to bid: Flat roof/); assert.match(m.text, /Hello Dana,/); assert.match(m.text, /share\/bid\/a{32}/); assert.match(m.text, /2026-10-24/);
  assert.doesNotMatch(m.text, /\$/);
});
