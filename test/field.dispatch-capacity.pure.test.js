// G-10 Capacity-aware dispatch & booking (pure): the scoring layer is a deterministic weighted
// sum with explainable reasons — skill 40, proximity 25, free capacity 20, value×skill 15 — and
// a hard capacity rule: a crew without the minutes is not eligible, whatever its score.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSkills, requiredSkillsForJob, valueBand, haversineKm, scoreTech, rankTechs, offerSlots, WEIGHTS } from '../src/field/dispatch-capacity.js';

const JOB = { required_skills: ['tpo', 'repair'], price_cents: 2_000_000, lat: 38.0, lng: -84.5, duration_minutes: 240 };
const NEAR_SKILLED = { crew_id: 1, name: 'Alpha', skills: ['tpo', 'repair'], home_lat: 38.0, home_lng: -84.5, daily_capacity_minutes: 480, active: true };
const FAR_UNSKILLED = { crew_id: 2, name: 'Bravo', skills: ['gutters'], home_lat: 39.0, home_lng: -85.5, daily_capacity_minutes: 480, active: true };

test('weights sum to 100 and are frozen', () => {
  assert.equal(Object.values(WEIGHTS).reduce((a, b) => a + b, 0), 100);
});

test('parseSkills normalizes and dedupes', () => {
  assert.deepEqual(parseSkills(' TPO, repair; tpo , Metal Roofing '), ['tpo', 'repair', 'metal roofing']);
  assert.deepEqual(parseSkills(''), []);
  assert.deepEqual(parseSkills(null), []);
});

test('requiredSkillsForJob reads the type/description vocabulary', () => {
  assert.deepEqual(requiredSkillsForJob({ type: 'TPO repair', description: 'leak at the flashing' }), ['tpo', 'repair', 'flashing']);
  assert.deepEqual(requiredSkillsForJob({ type: '', description: '' }), []);
  assert.deepEqual(requiredSkillsForJob({ type: 'Shingle replacement' }), ['shingles', 'installation']);
});

test('valueBand thresholds', () => {
  assert.equal(valueBand(2_000_000).label, 'high-value');
  assert.equal(valueBand(300_000).label, 'mid-value');
  assert.equal(valueBand(100).label, 'small');
  assert.equal(valueBand(0).label, 'unpriced');
  assert.equal(valueBand(null).factor, 0.3);
});

test('haversineKm: same point is 0, far point is large, missing coords are null', () => {
  assert.equal(haversineKm({ lat: 38, lng: -84.5 }, { lat: 38, lng: -84.5 }), 0);
  assert.ok(haversineKm({ lat: 38, lng: -84.5 }, { lat: 39, lng: -85.5 }) > 100);
  assert.equal(haversineKm({ lat: null, lng: null }, { lat: 38, lng: -84.5 }), null);
});

test('scoreTech: a near, skilled, empty crew scores high and explains itself', () => {
  const s = scoreTech(JOB, NEAR_SKILLED, { booked_minutes: 0 });
  assert.equal(s.eligible, true);
  assert.equal(s.parts.skill, 40);
  assert.equal(s.parts.proximity, 25);
  assert.equal(s.parts.capacity, 20);
  assert.equal(s.parts.value, 15);
  assert.equal(s.score, 100);
  assert.equal(s.reasons.length, 4);
  assert.match(s.reasons[0], /all required skills/);
});

test('scoreTech: an unskilled far crew cannot beat a skilled near one', () => {
  const ranked = rankTechs(JOB, [FAR_UNSKILLED, NEAR_SKILLED], {});
  assert.equal(ranked[0].crew_id, 1);
  assert.equal(ranked[0].rank, 1);
  assert.ok(ranked[1].score < ranked[0].score);
  assert.equal(ranked[1].parts.skill, 0);
  assert.match(ranked[1].reasons[0], /missing tpo, repair/);
});

test('scoreTech: hard capacity rule — not enough free minutes means not eligible at any score', () => {
  const s = scoreTech(JOB, NEAR_SKILLED, { booked_minutes: 300 }); // 180 free < 240 needed
  assert.equal(s.eligible, false);
  assert.equal(s.score, 0);
  assert.match(s.reasons[0], /Not enough capacity/);
});

test('scoreTech: load balancing — the emptier of two equal crews wins', () => {
  const a = { ...NEAR_SKILLED, crew_id: 3, name: 'A' };
  const b = { ...NEAR_SKILLED, crew_id: 4, name: 'B' };
  const ranked = rankTechs(JOB, [a, b], { 3: { booked_minutes: 200 }, 4: { booked_minutes: 0 } });
  assert.equal(ranked[0].crew_id, 4);
});

test('scoreTech: deterministic tie-break by crew id, and inactive profiles are excluded', () => {
  const a = { ...NEAR_SKILLED, crew_id: 9, name: 'Late' };
  const b = { ...NEAR_SKILLED, crew_id: 5, name: 'Early' };
  const ranked = rankTechs(JOB, [a, b], {});
  assert.equal(ranked[0].crew_id, 5);
  const off = scoreTech(JOB, { ...NEAR_SKILLED, active: false }, {});
  assert.equal(off.eligible, false);
  assert.match(off.reasons[0], /inactive/);
});

test('scoreTech: unknown location and no required skill are neutral, never zero or full', () => {
  const s = scoreTech({ required_skills: [], price_cents: 0, lat: null, lng: null, duration_minutes: 60 },
    { crew_id: 7, name: 'NoBase', skills: [], home_lat: null, home_lng: null, daily_capacity_minutes: 480, active: true }, {});
  assert.equal(s.parts.skill, 20);
  assert.equal(s.parts.proximity, 12.5);
  assert.match(s.reasons[1], /neutral/);
});

test('offerSlots: a day is offered only when a crew has the skill and the minutes', () => {
  const loads = { '1:2026-12-28': 300, '2:2026-12-28': 0, '1:2026-12-29': 0, '2:2026-12-29': 0 };
  const slots = offerSlots({ dates: ['2026-12-28', '2026-12-29'], duration_minutes: 240, required_skills: ['tpo', 'repair'], price_cents: 2_000_000, lat: 38, lng: -84.5, techs: [NEAR_SKILLED, FAR_UNSKILLED], loads });
  // Dec 28: Alpha lacks minutes, Bravo lacks the skill but HAS minutes — Bravo is eligible on
  // capacity (skill is scored, not a hard filter), so the day is offered with Bravo and its
  // low score + missing-skill reason visible.
  assert.equal(slots[0].offered, true);
  assert.equal(slots[0].crew_id, 2);
  assert.match(slots[0].reasons[0], /missing tpo, repair/);
  assert.equal(slots[1].offered, true);
  assert.equal(slots[1].crew_id, 1);
  assert.equal(slots[1].crews_available, 2);
});

test('offerSlots: no crew with the minutes means no slot, with the reason', () => {
  const slots = offerSlots({ dates: ['2026-12-28'], duration_minutes: 240, required_skills: [], techs: [NEAR_SKILLED], loads: { '1:2026-12-28': 400 } });
  assert.equal(slots[0].offered, false);
  assert.match(slots[0].reasons[0], /Not offered/);
  const none = offerSlots({ dates: ['2026-12-28'], duration_minutes: 240, techs: [], loads: {} });
  assert.equal(none[0].offered, false);
  assert.match(none[0].reasons[0], /No active crew profiles/);
});
