import test from 'node:test';
import assert from 'node:assert/strict';
import { periods, metrics, target, compare, compute, streak } from '../src/ros/weekly-metrics.js';

test('thirteen completed Monday weeks stay separate from the current partial week, including New Year', () => {
  const { weeks, current } = periods('2027-01-03');
  assert.equal(weeks.length,13);
  assert.equal(current.start,'2026-12-28');
  assert.equal(weeks[0].start,'2026-12-21');
  assert.equal(weeks.at(-1).start,'2026-09-28');
  assert.equal(weeks[0].end,'2026-12-27');
  assert.equal(periods('2027-01-04').weeks[0].start,'2026-12-28');
});

test('zero is a measurement, unknown stays unknown and the current week cannot fail', () => {
  const cap = { threshold:0, direction:'at_most' };
  assert.equal(compare(0,cap),'hit');
  assert.equal(compare(null,cap),'missing');
  assert.equal(compare(1,cap),'miss');
  assert.equal(compare(1,cap,true),'tracking');
  assert.equal(compare(1,null),'unset');
  assert.equal(compare(9,{ threshold:9,direction:'at_least' }),'hit');
  assert.equal(streak(['miss','miss','missing','miss']),2);
  assert.equal(streak(['hit','miss']),0);
});

test('inputs use integer cents and basis points with type-specific validation', () => {
  assert.equal(target('booked','500.05'),50005);
  assert.equal(target('five_star','99.99'),9999);
  assert.equal(target('margin','-2.02'),-202);
  for (const [key,value] of [['booked','1.005'],['five_star','101'],['completed','3.1'],['contacts','-4'],['hours',''],['won','1e3'],['won',[1]]]) {
    assert.throws(() => target(key,value), e => e.statusCode === 400);
  }
  assert.ok(Object.keys(metrics).length >= 5 && Object.keys(metrics).length <= 15);
});

test('incomplete data never turns into a perfect score or a zero denominator', () => {
  const activity = compute({ deals:{ won:2,lost:1,amount:5100,unpriced:0 }, jobs:{ completed:2, cycle:9, paired:2, priced:2, price:10000,cost:8000 },
    reviews:{ count:3, stars:1 }, time:{ minutes:121, extra:0 } });
  assert.equal(activity.booked.value,5100);
  assert.equal(activity.close_rate.value,6667);
  assert.equal(activity.margin.value,2000);
  assert.equal(activity.cycle.value,450);
  assert.equal(activity.five_star.value,3333);
  assert.equal(activity.hours.value,202);
  const partial = compute({ deals:{ won:1,lost:0,amount:0,unpriced:1 }, jobs:{ completed:2, paired:1, priced:1,price:10000,cost:5000 } });
  for (const key of ['booked','cycle','margin','hours','five_star']) assert.equal(partial[key].value,null,key);
  const empty = compute({ deals:{ won:0,lost:0 }, jobs:{ completed:0 }, reviews:{ count:0 } });
  assert.equal(empty.booked.value,0);
  assert.equal(empty.close_rate.value,null);
  assert.equal(empty.margin.value,null);
  assert.equal(empty.five_star.value,null);
});
