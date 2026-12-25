import test from 'node:test';
import assert from 'node:assert/strict';
import { runway } from '../src/learn/runway.js';

const steady = ['neighbors', 'cottages', 'referrals', 'repair', 'cluster', 'renew', 'bundle', 'hold'];
const bank = ['neighbors', 'extra', 'extra', 'release', 'extra', 'release', 'extra', 'hold'];

function play(seed, ids) {
  let state = runway.start(seed);
  for (const id of ids) {
    const before = structuredClone(state);
    const page = runway.view(state);
    const choice = page.choices.find(c => c.id === id);
    assert.ok(choice && !choice.disabled, JSON.stringify({ seed, id, choice, round: page.round }));
    const result = runway.act(state, id);
    assert.deepEqual(state, before);
    assert.deepEqual(result, runway.act(JSON.parse(JSON.stringify(state)), id));
    for (const field of ['text', 'title', 'lesson']) assert.ok(result.feedback[field]?.length > 10);
    state = result.state;
  }
  return state;
}

test('eight distinct monthly briefs, stable replays, final report and closed decision window', () => {
  assert.equal(runway.rounds, 8);
  const headings = new Set();
  const a = runway.start(0);
  assert.deepEqual(a, runway.start(0));
  assert.notDeepEqual(runway.view(a), runway.view(runway.start(0xffffffff)));
  for (let i = 0; i <= 8; i++) {
    const state = play(17, steady.slice(0, i));
    const view = runway.view(state);
    assert.equal(view.round, Math.min(i + 1, 8));
    assert.ok(view.progress >= 0 && view.progress <= 100);
    assert.ok(view.metrics.length >= 3 && view.lesson && view.goal && view.prompt);
    assert.equal(view.choices.length === 0, i === 8);
    assert.equal(new Set(view.choices.map(c => c.id)).size, view.choices.length);
    for (const c of view.choices) {
      assert.match(c.id, /^[a-z][a-z-]{0,49}$/);
      assert.ok(c.detail && c.label);
    }
    if (i < 8) headings.add(view.heading);
    else {
      assert.equal(view.progress, 100);
      assert.throws(() => runway.act(state, 'hold'));
      assert.ok(runway.finish(state).lessons.length >= 3);
    }
  }
  assert.equal(headings.size, 8);
});

test('reserved cash cannot be spent twice and invalid, stale or disabled choices have no effects', () => {
  const state = play(3, ['neighbors']);
  const broke = { ...state, cash: 100 };
  const before = structuredClone(broke);
  assert.ok(runway.view(broke).choices.find(c => c.id === 'cash').disabled);
  for (const id of ['cash', 'neighbors', 'toString', '', null, {}, ['loan']]) {
    assert.throws(() => runway.act(broke, id));
    assert.deepEqual(broke, before);
  }
});

test('the same contract costs the same at signing, borrowing preserves cash and earns no instant margin', () => {
  const start = play(89, ['extra']);
  const cash = runway.act(start, 'cash').state;
  const debt = runway.act(start, 'loan').state;
  const entry = debt.ledger.at(-1);
  assert.equal(debt.principal, entry.investment);
  assert.equal(debt.cash - cash.cash, debt.principal);
  assert.equal(debt.margin, cash.margin);
  assert.ok(debt.margin > start.margin);
  assert.equal(entry.margin, start.margin);
  assert.equal(entry.interest + entry.repaid, 0);
  assert.match(runway.view(start).choices.find(c => c.id === 'loan').detail, /1%/);
  let next = debt;
  for (const id of ['referrals', 'repair', 'cluster', 'renew']) {
    const prev = next;
    next = runway.act(prev, id).state;
    const row = next.ledger.at(-1);
    assert.equal(row.interest, Math.round(prev.principal / 100));
    assert.equal(row.repaid, debt.principal / 10);
    assert.equal(next.principal, prev.principal - row.repaid);
    assert.match(runway.view(next).metrics.map(m => m.hint).join(' '), /principal/i);
  }
  const repaid = runway.act(next, 'payoff').state;
  assert.equal(repaid.principal, 0);
  assert.equal(repaid.ledger.at(-1).repaid, next.principal);
  assert.equal(repaid.ledger.at(-1).interest, Math.round(next.principal / 100));
  assert.equal(runway.act(repaid, 'hold').state.ledger.at(-1).interest, 0);
});

test('every month balances in cents across varied choices and both risk outcomes occur', () => {
  const outcomes = new Set();
  for (let i = 0; i < 96; i++) {
    let state = runway.start(i);
    for (let j = 0; j < 8; j++) {
      const options = runway.view(state).choices.filter(c => !c.disabled);
      const choice = j === 0 ? 'ads' : options[(i + j * 7) % options.length].id;
      const previous = state;
      state = runway.act(state, choice).state;
      const row = state.ledger.at(-1);
      for (const v of Object.values(row)) if (typeof v === 'number') assert.ok(Number.isSafeInteger(v));
      assert.equal(row.opening, previous.cash);
      assert.equal(row.closing, state.cash);
      assert.equal(row.margin, previous.margin);
      assert.equal(state.principal, previous.principal + row.borrowed - row.repaid);
      assert.equal(row.closing, row.opening + row.margin + row.calls + row.borrowed
        - row.interest - row.repaid - row.investment - row.shock - row.draw - row.overhead);
      if (j === 0) outcomes.add(state.margin > previous.margin);
      if (j === 7) assert.equal(row.calls, 0);
    }
    const result = runway.finish(state);
    assert.ok(Number.isInteger(result.score) && result.score <= 100 && result.score >= 0);
  }
  assert.equal(outcomes.size, 2);
});

test('steady reinvestment can win across seeds, cash alone falls short and borrowing cannot inflate the reserve', () => {
  for (const seed of [0, 1, 2, 3, 4, 11, 195, 0xffffffff]) {
    const state = play(seed, steady);
    const win = runway.finish(state);
    assert.equal(win.won, true, JSON.stringify({ seed, win }));
    const saving = play(seed, bank);
    assert.ok(saving.cash > (saving.draw + saving.overhead) * 2);
    assert.equal(runway.finish(saving).won, false);
    assert.ok(runway.finish(saving).score < win.score);
    const target = (state.draw + state.overhead) * 2;
    const boundary = { ...state, margin: target, cash: target + 49999, principal: 50000, installment: 5000 };
    assert.equal(runway.finish(boundary).won, false);
    assert.equal(runway.finish({ ...boundary, cash: boundary.cash + 1 }).won, true);
  }
});

test('financed route discloses full interest, allows early settlement and can win without a lucky draw', () => {
  const financed = [...steady];
  financed[1] = 'loan';
  for (const seed of [0, 1, 7, 882, 0x80000000]) {
    const atSigning = play(seed, ['neighbors']);
    const loan = runway.view(atSigning).choices.find(c => c.id === 'loan');
    const state = play(seed, financed);
    assert.equal(runway.finish(state).won, true);
    const principal = state.ledger[1].borrowed;
    const totalInterest = Array.from({ length: 10 }, (_, i) =>
      Math.round((principal - i * principal / 10) / 100)).reduce((a, b) => a + b, 0);
    assert.ok(loan.detail.includes((totalInterest / 100).toLocaleString('en-US', {
      style: 'currency', currency: 'USD', minimumFractionDigits: totalInterest % 100 ? 2 : 0,
    })));
    const payoff = play(seed, [...financed.slice(0, -1), 'payoff']);
    assert.equal(payoff.principal, 0);
    assert.equal(state.cash - state.principal, payoff.cash);
    assert.equal(state.ledger[7].interest, payoff.ledger[7].interest);
  }
});

test('the slow month includes the surprise repair, then the lease cut starts next month', () => {
  const before = play(42, steady.slice(0, -1));
  const { state: lease } = runway.act(before, 'lease');
  const { state: hold } = runway.act(before, 'hold');
  const row = lease.ledger.at(-1);
  assert.ok(row.shock > 0 && row.shock === hold.ledger.at(-1).shock);
  assert.equal(hold.cash - lease.cash, row.investment);
  assert.equal(row.overhead, before.overhead);
  assert.equal(lease.overhead, before.overhead - 18500);
  const gap = { ...lease, margin: lease.draw + lease.overhead - 1 };
  assert.equal(runway.finish(gap).won, false);
  assert.equal(runway.finish({ ...gap, margin: gap.margin + 1 }).won, true);
  const deficit = { ...lease, ledger: lease.ledger.map((r, i) => i === 4 ? { ...r, closing: -1 } : r) };
  assert.equal(runway.finish(deficit).won, false);
});
