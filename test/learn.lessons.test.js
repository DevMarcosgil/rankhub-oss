import test from 'node:test';
import assert from 'node:assert/strict';
import { lessons } from '../src/learn/lessons.js';

const tracks = ['runway', 'roof', 'studio', 'realty', 'shop', 'agency', 'dispatch', 'districts'];
const all = Object.values(lessons).flat();

function plain(value, field) {
  assert.equal(typeof value, 'string', field);
  assert.ok(value.length && value.trim() === value && !/[<>\r\n]/.test(value), field);
}

test('each track has short, uniquely addressable worked lessons with a task', () => {
  assert.deepEqual(Object.keys(lessons).sort(), [...tracks].sort());
  assert.equal(new Set(all.map(item => item.id)).size, all.length);
  for (const track of tracks) {
    assert.ok(lessons[track].length >= 2 && lessons[track].length <= 3, track);
    for (const item of lessons[track]) {
      assert.match(item.id, /^[a-z]+(?:-[a-z]+)+$/);
      for (const field of ['title', 'objective', 'explanation', 'example', 'question', 'task']) {
        plain(item[field], item.id + ' ' + field);
      }
      assert.match(item.question, /\?$/);
      assert.notEqual(item.example, item.explanation);
    }
  }
});

test('every check has three distinct choices, individual feedback and one valid key', () => {
  for (const group of Object.values(lessons)) {
    assert.ok(new Set(group.map(item => item.answer)).size > 1, 'vary correct answer positions');
    for (const { id, choices, answer } of group) {
      assert.deepEqual(choices.map(c => c.id), ['a', 'b', 'c'], id);
      assert.equal(choices.filter(c => c.id === answer).length, 1, id);
      for (const field of ['label', 'why']) {
        choices.forEach(c => plain(c[field], id + ' ' + field));
        assert.equal(new Set(choices.map(c => c[field])).size, 3, id);
      }
    }
  }
});

function correct(id) {
  const item = all.find(lesson => lesson.id === id);
  assert.ok(item, id);
  return item.choices.find(choice => choice.id === item.answer).label;
}

test('the keyed choices agree with the worked cash, pricing, hiring and sales calculations', () => {
  assert.equal(correct('monthly-gap'), 'A $' + (3200 - (4200 - 900 - 500)) + ' shortfall');
  assert.equal(correct('reserve-floor'), (8000 - 2000 - 1200) / 600 + ' months');
  assert.equal(correct('income-shock'), '$' + ((3200 - (4000 - 1500)) * 3).toLocaleString('en-US'));
  const bundles = Math.ceil(20 * 110 * 3 / 100);
  const bid = (bundles * 40 + 1860) * 100 / 75;
  assert.equal(correct('roof-bid'), bundles + ' bundles and $' + bid.toLocaleString('en-US'));
  assert.equal(correct('invoice-balance'), '$' + (3400 + 300 - 1200 - 100).toLocaleString('en-US'));
  assert.equal(correct('lead-conversion'), 'A by ' + (600 / 40 - 800 / 80) + ' percentage points');
  assert.equal(correct('hiring-capacity'), (4 * 5 + 4 - 16 - 4) + ' extra units and ' + Math.ceil(3000 / 450) + ' jobs');
  assert.equal(correct('sale-readiness'), '$' + (90000 + 6000 - 36000).toLocaleString('en-US'));
  assert.equal(correct('market-shares'), (30 * 100 / 500) + '% turnover and ' + (10 * 100 / 25) + '% office share');
  assert.equal(correct('printable-costs'), Math.ceil(4500 / (800 - 140 - 60 - 100)) + ' sales');
  assert.equal(correct('listing-test'), 'B at ' + (900 / 150) + '%, worth another test');
});

test('safety, permissions, fair access and product quality are required by the keyed actions', () => {
  assert.match(correct('storm-stop'), /20 more minutes.*clearance/i);
  assert.match(correct('office-permission'), /aggregates.*omit names/i);
  assert.match(correct('fair-service'), /same.*criteria/i);
  assert.match(correct('download-check'), /export.*print.*both/i);
});

test('all nine search, operations and expansion checks use the correct quantities and decisions', () => {
  assert.equal(correct('search-source'), (13 - 3 - 2 - 1) + ' qualified organic leads');
  assert.equal(correct('page-path'), (28 * 100 / 700) + '% qualified and ' + (7 * 100 / 28) + '% paid');
  assert.equal(correct('search-payback'), Math.ceil(1200 / (740 - 480)) + ' jobs');
  assert.match(correct('crew-clearance'), /hold.*verify.*coverage/i);
  assert.equal(correct('kit-order'), (9 + 2 - (10 - 4 + 1)) + ' kits');
  assert.equal(correct('van-downtime'), Math.min(9, 10 - 4, 8) + ' jobs and ' + (8 - 6) + ' to reschedule');
  assert.equal(correct('observed-share'), (12 * 100 / 60) + '% to ' + ((12 + 9) * 100 / 60) + '% of the observed jobs');
  assert.equal(correct('district-margin'), '$' + (Math.min(8, 5) * (195 - 35) - 500) + ' after the trial cost');
  assert.equal(correct('district-test'), ((19 - 12) - (15 - 11)) + ' additional jobs, worth another test');
});
