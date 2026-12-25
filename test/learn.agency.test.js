import test from 'node:test';
import assert from 'node:assert/strict';
import { agency } from '../src/learn/agency.js';

const copy = s => JSON.parse(JSON.stringify(s));
const advance = (s, id) => agency.act(s, id).state;
const play = (seed, ids) => ids.reduce(advance, agency.start(seed));
const investment = s => s.moves.reduce((n,row) => n + row.costCents, 0);
const best = state => state.markets.find(row => row.rivals <= 3);
const policy = seed => {
  const market = best(agency.start(seed));
  return ['homes', 'hire', market.id, market.gap, 'check', 'profile', 'slots', 'repeat'];
};

test('eight decisions render as plain data, save and replay from JSON, never mutate inputs', () => {
  assert.equal(agency.id, 'agency');
  assert.equal(agency.rounds, 8);
  const seed = 17, ids = policy(seed);
  let s = agency.start(seed);
  assert.deepEqual(agency.start(seed), s);
  assert.notDeepEqual(agency.start(seed + 1).markets, s.markets);
  assert.throws(() => agency.finish(s));
  for (const bad of [-1, 0.1, Infinity, 4294967296, '17']) assert.throws(() => agency.start(bad));
  for (const [i,id] of ids.entries()) {
    const original = copy(s);
    const card = agency.view(s);
    assert.equal(card.round, i + 1);
    assert.equal(card.progress, Math.round(i * 100 / agency.rounds));
    assert.equal(card.metrics.length, 4);
    assert.ok(card.heading && card.prompt && card.lesson && card.goal);
    assert.equal(new Set(card.choices.map(c => c.id)).size, card.choices.length);
    assert.ok(card.choices.length <= 4);
    for (const item of [...card.metrics,...card.detail]) assert.ok(item.label && typeof item.value === 'string');
    for (const c of card.choices) {
      assert.ok(c.label && c.detail);
      if (c.disabled) assert.throws(() => agency.act(s,c.id));
    }
    for (const bad of [undefined, null, 'constructor', {}, [id]]) assert.throws(() => agency.act(s,bad));
    const update = agency.act(s,id);
    assert.deepEqual(s,original);
    assert.deepEqual(agency.act(copy(s),id),update);
    assert.deepEqual(copy(update),update);
    assert.ok(update.feedback.title && update.feedback.text && update.feedback.lesson);
    s = update.state;
  }
  assert.equal(agency.view(s).progress,100);
  assert.deepEqual(agency.view(s).choices,[]);
  assert.throws(() => agency.act(s,'repeat'));
  assert.deepEqual(s,play(seed,ids));
  assert.equal(agency.finish(s).won,true);
});

test('public proof, address privacy and release checks cannot be skipped by posting a disabled action', () => {
  const route = policy(17);
  const draft = play(17,route.slice(0,4));
  assert.match(agency.view(draft).prompt,/noindex/);
  assert.throws(() => agency.act(draft,'skip'));
  const proof = advance(draft,'check');
  assert.match(agency.view(proof).prompt,/Google Business Profile/);
  assert.throws(() => agency.act(proof,'fabricate'));
  assert.equal(proof.periods.length,0);
});

test('lower intent can increase visits while reducing completed work', () => {
  const ids = policy(17);
  const targeted = play(17,ids);
  ids[1]='tips';
  const readers = play(17,ids);
  assert.ok(readers.periods[0].visits>targeted.periods[0].visits);
  assert.ok(readers.periods[0].paid<targeted.periods[0].paid);
  assert.equal(agency.finish(readers).won,false);
});

function checkPeriod(p) {
  assert.equal(p.calls+p.forms,p.inquiries);
  assert.equal(p.inquiries-p.duplicates-p.outside,p.qualified);
  assert.ok(p.impressions>=p.visits && p.visits>=p.inquiries);
  assert.ok(p.qualified>=p.quotes && p.quotes>=p.accepted && p.accepted>=p.paid);
  assert.equal(p.paid,Math.min(p.accepted,p.capacity));
  assert.equal(p.waitlisted,p.accepted-p.paid);
  assert.equal(p.revenueCents,p.paid*p.priceCents);
  assert.equal(p.contributionCents,p.revenueCents-p.directCents);
  assert.ok(p.directCents>=0);
  for(const value of Object.values(p))assert.ok(Number.isSafeInteger(value));
}

test('all reachable choices remain funded, every path ends, invoices never include waiting customers', () => {
  let endings=0, winners=0, denied=0, excess=0;
  function walk(s) {
    assert.equal(s.spentCents,investment(s));
    assert.ok(s.spentCents<=s.budgetCents);
    const card=agency.view(s);
    assert.doesNotMatch(JSON.stringify(card),/NaN|undefined|Infinity|\[object Object\]/);
    if(s.moves.length===8) {
      assert.equal(card.choices.length,0);
      const result=agency.finish(s);
      assert.equal(s.periods.length,2);
      assert.ok(Number.isInteger(result.score) && result.score>=0 && result.score<=100);
      assert.ok(result.title && result.text && result.lessons.length>=3);
      for (const p of s.periods) {
        checkPeriod(p);
        if(p.waitlisted>0) excess++;
      }
      const net=s.periods[0].contributionCents+s.periods[1].contributionCents-s.spentCents;
      assert.equal(result.won,net>=s.targetCents && s.periods.every(p=>p.paid>=2));
      if(result.won)winners++;
      endings++;
      return;
    }
    assert.ok(card.choices.some(c=>!c.disabled));
    for(const c of card.choices) {
      if(c.disabled) { assert.throws(()=>advance(s,c.id)); if(c.disabled.includes('budget'))denied++; }
      else walk(advance(s,c.id));
    }
  }
  walk(agency.start(17));
  assert.ok(endings>1000 && winners>0 && winners<endings && denied>0 && excess>0);
});

test('a controlled change keeps the first month locked and compares against the same second month', () => {
  const base = play(17,policy(17).slice(0,7));
  const hold = advance(base,'repeat'), promote = advance(base,'reach');
  assert.deepEqual(hold.periods[0],promote.periods[0]);
  assert.deepEqual(hold.periods[1],promote.baseline);
  assert.equal(promote.periods[1].capacity,hold.periods[1].capacity);
  assert.ok(promote.periods[1].visits>hold.periods[1].visits);
  assert.equal(promote.liftCents,promote.periods[1].contributionCents-hold.periods[1].contributionCents-(promote.spentCents-hold.spentCents));
  assert.match(agency.finish(promote).text,/return/i);
});

test('search gaps vary across seeds and a measured launch is viable even at the seed bounds', () => {
  const gaps = new Set(), areas = new Set();
  for(const seed of [0,1,2,3,4,5,6,7,8,9,10,42,334,578,0x7fffffff,0xffffffff]) {
    const ids = policy(seed);
    gaps.add(ids[3]); areas.add(ids[2]);
    const final=play(seed,ids);
    assert.equal(agency.finish(final).won,true,'seed '+seed);
    assert.deepEqual(final.periods[1],final.baseline);
    assert.equal(final.liftCents,0);
  }
  assert.equal(gaps.size,3);
  assert.equal(areas.size,3);
});

test('workshop case 17 rewards added earnings over extra visits without staffing', () => {
  const s = play(17,['homes','hire','river','process','check','profile','slots']);
  const repeat = advance(s,'repeat');
  const booked = advance(s,'capacity');
  const ads = advance(s,'reach');
  const p = booked.periods[1];
  assert.equal(p.paid,7);
  assert.equal(p.directCents,7*9800+2*3500);
  assert.equal(booked.liftCents,12300);
  assert.equal(ads.liftCents,-12500);
  assert.ok(agency.finish(booked).score>agency.finish(repeat).score);
  assert.ok(agency.finish(repeat).score>agency.finish(ads).score);
  assert.match(agency.finish(booked).text,/\$1,163.+234\.9%/);
  assert.match(agency.finish(repeat).text,/\$1,040.+260\.0%/);
  assert.ok(agency.finish(ads).lessons.some(line=>line.includes('$248')));
});

test('the offer and chosen evidence appear in the site preview, with trade name, place and action', () => {
  const team = play(17,['homes','hire','river']);
  const site = advance(team,'prices');
  const preview = agency.view(site).detail.find(x=>x.label==='Page preview');
  assert.match(preview.value,/Elm Window Care/);
  assert.match(preview.value,/River Square/);
  assert.match(preview.value,/\$242/);
  assert.match(preview.value,/estimate/);
  assert.doesNotMatch(agency.view(advance(team,'process')).detail.find(x=>x.label==='Page preview').value,/\$242/);
  assert.equal(team.moves.length,3);
});
