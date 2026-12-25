import test from 'node:test';
import assert from 'node:assert/strict';
import { services } from '../src/learn/challenges/services.js';

const seeds = [0, 1, 2, 3, 8, 17, 59, 92, 144, 211, 999, 4294967295];
const play = (game, seed, choose) => {
  let state = game.start(seed);
  assert.equal(state.feedback, '');
  for (let i = 0; i <= 16; i++) {
    const copy = structuredClone(state);
    const view = game.view(state);
    assert.deepEqual(state, copy);
    assert.deepEqual(view, JSON.parse(JSON.stringify(view)));
    assert.ok(view.title && view.brief && view.evidence.length && view.metrics.length);
    for (const {label, value} of view.metrics) assert.ok(label && typeof value === 'string');
    assert.ok(view.round >= 1 && view.round <= view.total);
    if (view.result) {
      assert.equal(view.choices.length, 0);
      assert.ok(Number.isInteger(view.result.score) && view.result.score >= 0 && view.result.score <= 100);
      assert.ok(view.result.summary && view.result.lesson);
      assert.throws(() => game.step(state, 'wait'));
      return {state, result: view.result};
    }
    assert.equal(view.round, i + 1);
    const ids = view.choices.map(c => c.id);
    assert.equal(ids.length, new Set(ids).size);
    assert.ok(ids.every(id => /^[a-z0-9-]+$/.test(id)));
    const pick = choose(view, i, ids);
    assert.ok(ids.includes(pick), 'Choice '+pick+' missing on round '+view.round+' of '+view.title);
    const next = game.step(state, pick);
    assert.deepEqual(state, copy);
    assert.deepEqual(next, game.step(JSON.parse(JSON.stringify(state)), pick));
    assert.deepEqual(next, JSON.parse(JSON.stringify(next)));
    assert.ok(next.feedback);
    state = next;
  }
  assert.fail('Round limit exceeded');
};

test('Each service game rejects forged orders and ends under varied play without changing its inputs', () => {
  for (const game of Object.values(services)) {
    assert.notDeepEqual(game.start(0), game.start(17));
    assert.throws(() => game.step(game.start(17), 'not-a-choice'));
    for (const seed of seeds) play(game, seed, (_, i, ids) => ids[(seed + i) % ids.length]);
  }
});

test('Before the Freeze rewards reserving for the forecast and always accounts for all ten bookings', () => {
  const game = services.freeze;
  for (const seed of seeds) {
    const {state, result} = play(game, seed, (_, i) => ['keep', 'cover-two', 'cover-three', 'release-one', 'keep'][i]);
    assert.equal(result.won, true);
    assert.equal(state.repaired, state.calls);
    assert.equal(state.kept, 8);
    assert.equal(state.shifts, 0);
    assert.equal(play(game, seed, () => 'keep').result.won, false);
    assert.equal(play(game, seed, () => 'release-two').result.won, false);
  }
});

test('Sealed Bids rewards two surveyed jobs while low bids can win every contract and still lose', () => {
  for (const seed of seeds) {
    const {state, result} = play(services.bids, seed, (v, i, ids) =>
      i % 2 ? (ids.includes('quote') ? 'quote' : 'pass') : (v.evidence[0].includes('Restricted') ? 'skip' : 'survey'));
    assert.equal(result.won, true);
    assert.equal(state.awards, 2);
    assert.equal(state.fees, 60000);
    assert.ok(state.gross * 5 >= state.sales);
    const low = play(services.bids, seed, (_, i) => i % 2 ? 'lean' : 'skip');
    assert.equal(low.state.awards, 3);
    assert.equal(low.result.won, false);
  }
});

test('Permit Queue enforces approval before crews start, a new review after a correction and inspection capacity', () => {
  const game = services.permits;
  for (const seed of seeds) {
    assert.throws(() => game.step(game.start(seed), 'build-0'));
    const {result, state} = play(game, seed, (_, i, ids) => {
      if (i < 2) return ['north', 'south'][i];
      return ['correct', 'inspect-', 'build-'].map(prefix => ids.find(id => id.startsWith(prefix))).find(Boolean) || 'wait';
    });
    assert.equal(result.won, true);
    assert.ok(state.jobs.every(j => j.phase === 'passed'));
    assert.equal(new Set(state.jobs.map(j => j.week)).size, 4);
    assert.equal(play(game, seed, () => 'wait').result.won, false);
  }
});

test('The Last Part charges only for stock actually bought and accounts for each of twenty appointments', () => {
  for (const seed of seeds) {
    const {state, result} = play(services.shelf, seed, (v, i) => {
      if (i % 2) return 'north-'+v.brief.match(/North needs (\d)/)[1];
      if (i === 0) return 'eight';
      return i < 6 ? 'four' : 'skip';
    });
    assert.ok(result.won);
    assert.equal(state.filled, 20);
    assert.equal(state.stock + state.filled, state.bought + state.initial);
    // A rush shipment can rescue today's work but cannot erase yesterday's shortage.
    const catchup = play(services.shelf, seed, (v, i) => {
      if (i % 2) return 'north-'+v.brief.match(/North needs (\d)/)[1];
      if (i < 6) return 'four';
      return Number(v.metrics[0].value) < 5 ? 'rush' : 'skip';
    });
    assert.equal(catchup.result.won, true);
    assert.equal(catchup.state.filled, catchup.state.initial === 6 ? 19 : 20);
    assert.equal(catchup.state.rushFees, catchup.state.initial === 8 ? 0 : 9500);
    const surplus = play(services.shelf, seed, (v, i) =>
      i % 2 ? 'north-'+v.brief.match(/North needs (\d)/)[1] : i < 6 ? 'eight' : 'skip');
    assert.equal(surplus.result.won, false);
    assert.equal(surplus.state.filled, 20);
    assert.equal(play(services.shelf, seed, (_, i) => i % 2 ? 'north-0' : 'skip').result.won, false);
  }
});

test('Renewal Season charges every promised visit, even if the contract oversells capacity', () => {
  for (const seed of seeds) {
    const {state, result} = play(services.renewals, seed, (_, i) => ['basic', 'basic', 'plus', 'plus', 'discount'][i]);
    assert.equal(result.won, true);
    assert.ok(state.members >= 80 && state.members <= 100 && state.visits <= 144 && state.margin > 0);
    assert.ok(Number.isInteger(state.margin));
    const loss = play(services.renewals, seed, () => 'discount');
    assert.equal(loss.result.won, false);
    assert.equal(loss.state.members, 100);
    assert.equal(loss.state.visits, 200);
    assert.ok(loss.state.margin < 0);
    assert.equal(play(services.renewals, seed, () => 'basic').result.won, false);
  }
});
