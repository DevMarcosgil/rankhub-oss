import test from 'node:test';
import assert from 'node:assert/strict';
import { roof } from '../src/learn/roof.js';

const route = ['verify', 'takeoff', 'margin', 'priority', 'relief', 'window', 'sign', 'express', 'bank'];
const advance = (s, id) => roof.act(s, id).state;
const play = (s, ids) => ids.reduce(advance, s);
const sum = s => Object.values(s.costs).reduce((a, b) => a + b, 0);
const price = s => s.contract + s.amendment;
const freeze = value => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
};

test('the nine decisions are deterministic, serializable and immutable through closeout', () => {
  assert.equal(roof.id, 'roof');
  assert.equal(roof.unit, 'Stage');
  assert.equal(roof.rounds, 9);
  assert.notDeepEqual(roof.start(0).job, roof.start(1).job);
  for (const seed of [0, 17, 37711, 0xffffffff]) {
    let state = roof.start(seed);
    assert.deepEqual(state, roof.start(seed));
    assert.equal(roof.finish(state).won, false);
    for (let i = 0; i <= route.length; i++) {
      freeze(state);
      const view = roof.view(state);
      assert.equal(view.round, Math.min(roof.rounds, i + 1));
      assert.equal(view.progress, Math.round(i * 100 / roof.rounds));
      for (const k of ['heading', 'prompt', 'lesson', 'goal']) assert.ok(view[k]?.length);
      for (const m of [...view.metrics, ...(view.detail || [])]) assert.ok(m.label && String(m.value));
      assert.doesNotMatch(JSON.stringify(view), /undefined|NaN|Infinity/);
      assert.equal(new Set(view.choices.map(c => c.id)).size, view.choices.length);
      for (const id of ['__proto__', null, 'invalid', 1, ...view.choices.filter(c => c.disabled).map(c => c.id)]) {
        assert.throws(() => roof.act(state, id));
      }
      assert.equal(Object.values(state.costs).every(v => Number.isSafeInteger(v) && v >= 0), true);
      assert.deepEqual(state, JSON.parse(JSON.stringify(state)));
      if (i === route.length) {
        assert.deepEqual(view.choices, []);
        assert.throws(() => roof.act(state, 'bank'));
        break;
      }
      const choice = route[i];
      assert.ok(view.choices.some(c => c.id === choice && !c.disabled));
      const next = roof.act(state, choice);
      assert.deepEqual(next, roof.act(JSON.parse(JSON.stringify(state)), choice));
      assert.ok(next.feedback.title && next.feedback.text && next.feedback.lesson);
      assert.notEqual(next.state, state);
      state = next.state;
    }
    const outcome = roof.finish(state);
    assert.equal(outcome.won, true);
    assert.ok(outcome.score > 0 && outcome.score <= 100);
    assert.ok(outcome.title && outcome.text && outcome.lessons.length);
  }
});

test('bundle quantities round up once, margin differs from markup, one signed ceiling limits billing', () => {
  const s = advance(roof.start(36), 'verify');
  const a = advance(s, 'takeoff');
  const j = s.job;
  const expected = Math.ceil(j.area * (100 + j.waste) * 3 / 10000);
  assert.equal(a.bundles, expected);
  const estimate = expected * j.bundleCents + Math.ceil(j.area * j.laborCents / 100) + j.permitCents + j.disposalCents + a.costs.review;
  assert.equal(a.estimate, estimate);
  const markup = advance(a, 'markup');
  const margin = advance(a, 'margin');
  assert.equal(markup.offer, Math.ceil(estimate * 130 / 100));
  assert.equal(margin.offer, Math.ceil(estimate * 100 / 70));
  assert.ok(markup.offer < margin.offer);
  assert.equal(margin.contract, Math.min(margin.offer, j.ceiling));
  assert.equal(margin.shortage, 0);
  const cheap = play(roof.start(36), ['desk', 'net', 'markup']);
  assert.ok(cheap.shortage > 0);
  assert.ok(cheap.costs.freight > 0);
  assert.equal(cheap.costs.materials, cheap.bundles * cheap.unitCents + cheap.shortage * j.bundleCents);
  assert.ok(cheap.costs.labor === margin.costs.labor);
});

test('permit, qualified coverage and weather stops cannot be bypassed', () => {
  let state = play(roof.start(31), route.slice(0, 3));
  for (const [blocked, safe] of [['unapproved', 'standard'], ['unverified', 'wait'], ['override', 'defer'], ['verbal', 'absorb']]) {
    const entry = roof.view(state).choices.find(c => c.id === blocked);
    assert.ok(entry.disabled);
    assert.throws(() => roof.act(state, blocked));
    state = advance(state, safe);
  }
  assert.ok(state.approved && state.qualified && state.released && state.inspected);
  assert.equal(state.amendment, 0);
  assert.ok(state.costs.change > 0);
  assert.equal(state.collected, Math.floor(state.contract / 5));
});

test('no duplicate progress payment, customer balance and card fees reconcile separately', () => {
  const s = play(roof.start(2), route.slice(0, 7));
  assert.ok(s.amendment > s.costs.change);
  const invoiced = advance(s, 'complete');
  assert.equal(invoiced.invoice, price(s) - s.collected);
  const bank = advance(invoiced, 'bank');
  const card = advance(invoiced, 'card');
  const waiting = advance(invoiced, 'later');
  assert.equal(card.collected, price(s));
  assert.equal(bank.collected, price(s));
  assert.equal(card.costs.fee, Math.round(invoiced.invoice * 29 / 1000) + 30);
  assert.equal(sum(card) - sum(bank), card.costs.fee);
  assert.ok(bank.day > card.day);
  assert.equal(waiting.collected, s.collected);
  assert.equal(roof.finish(waiting).won, false);
  assert.match(roof.finish(waiting).text, /unpaid|open|outstanding/i);
});

test('every sampled seed can clear the deadline and 20 percent job margin while low bids and delays have consequences', () => {
  const outcomes = new Set();
  for (let seed = 0; seed < 512; seed++) {
    const start = roof.start(Math.imul(seed, 2654435761) >>> 0);
    const close = play(start, route);
    const result = roof.finish(close);
    assert.ok(result.won, JSON.stringify({ seed, close, result }));
    assert.ok(close.day <= start.job.deadline);
    assert.ok(sum(close) * 100 <= price(close) * 80);
    const loss = play(start, ['desk', 'net', 'markup', 'standard', 'wait', 'defer', 'absorb', 'incomplete', 'bank']);
    const failed = roof.finish(loss);
    assert.equal(failed.won, false);
    assert.ok(failed.score >= 0 && failed.score < result.score);
    outcomes.add(close.offer > start.job.ceiling);
  }
  assert.equal(outcomes.size, 2);
});

test('every available branch closes with reconciled cents and the published conditions decide the result', () => {
  const modes = new Set();
  let completed = 0;
  function explore(s) {
    const v = roof.view(s);
    assert.equal(v.choices.length === 0, s.step === roof.rounds);
    if (s.step === roof.rounds) {
      const result = roof.finish(s);
      const onTime = s.day <= s.job.deadline;
      const paid = s.collected === price(s);
      const marginOK = 100 * (price(s) - sum(s)) >= 20 * price(s);
      assert.equal(result.won, onTime && paid && marginOK);
      assert.equal(s.invoice + Math.floor(s.contract / 5), price(s));
      assert.ok(s.collected <= price(s));
      assert.ok(Number.isInteger(result.score) && result.score >= 0 && result.score <= 100);
      modes.add([onTime, paid, marginOK].join(','));
      completed++;
      return;
    }
    for (const choice of v.choices) {
      if (choice.disabled) continue;
      const next = advance(s, choice.id);
      assert.equal(next.step, s.step + 1);
      assert.ok(Number.isSafeInteger(next.day) && next.day >= s.day);
      assert.ok(Number.isSafeInteger(sum(next)) && sum(next) >= sum(s));
      if (choice.id === 'lot') {
        assert.equal(next.bundles % next.job.lot, 0);
        assert.equal(next.unitCents, Math.round(next.job.bundleCents * 96 / 100));
      }
      explore(next);
    }
  }
  explore(roof.start(8927));
  assert.equal(completed, 3888);
  assert.ok(modes.has('true,true,true') && modes.has('true,true,false') && modes.has('false,true,true'));
});

test('the job exposes remaining spending room for each schedule and collection decision', () => {
  let s = play(roof.start(19), route.slice(0, 3));
  for (const id of route.slice(3)) {
    const field = roof.view(s).detail.find(d => d.label === 'Room above 20% margin');
    assert.equal(field?.value, new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format((Math.floor(price(s) * 80 / 100) - sum(s)) / 100));
    s = advance(s, id);
  }
});
