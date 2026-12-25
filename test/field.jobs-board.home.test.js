// Pure tests for src/field/home-widgets.js (lane E, RX-w1-01..06). No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as h from '../src/field/home-widgets.js';

test('follow-up cards: counts, deep links, dollars only with money.view', () => {
  const counts = { leads: 3, sent: { count: 2, cents: 1250000 }, viewed: { count: 0, cents: 0 }, overdue: { count: 1, cents: 48000 } };
  const m = h.followUpCards(counts, { projectId: 5, moneyView: true });
  assert.deepEqual(m.map(c => c.key), ['leads', 'sent', 'viewed', 'overdue']);
  assert.equal(m[1].amount, '$12,500'); assert.equal(m[1].tone, 'attention'); assert.equal(m[2].tone, 'calm');
  assert.match(m[1].href, /^\/field\/proposals\?project=5&status=sent$/);
  const n = h.followUpCards(counts, { projectId: 5, moneyView: false, leadsHidden: true });
  assert.deepEqual(n.map(c => c.key), ['sent', 'viewed']);
  assert.ok(n.every(c => c.cents === null && c.amount === ''), 'no amount reaches a role without money.view');
});

test('New menu: job, measurement, proposal, contact, task', () => {
  assert.deepEqual(h.homeNewMenu(2).map(i => i.key), ['job', 'report', 'proposal', 'contact', 'task']);
  assert.deepEqual(h.homeNewMenu(2, { jobs_edit: false }).map(i => i.key), ['contact', 'task']);
});

test('this-week card: seven days Sunday first, counts, first three events, today flag', () => {
  const evs = [1, 2, 3, 4, 5].map(i => ({ date: '2026-10-30', title: `E${i}` })).concat([{ date: '2026-10-26', title: 'Mon' }, { date: '2026-11-08', title: 'later' }]);
  const w = h.weekCard(evs, '2026-10-30');
  assert.equal(w.length, 7); assert.equal(w[0].date, '2026-10-25'); assert.equal(w[6].date, '2026-10-31');
  assert.equal(w[5].today, true); assert.equal(w[5].count, 5); assert.equal(w[5].events.length, 3); assert.equal(w[5].more, 2);
  assert.equal(w[1].events[0].title, 'Mon');
});

test('task buckets: overdue and due today vs upcoming, with search', () => {
  const t = [
    { id: 1, title: 'Call Pat', due_at: '2026-10-28T09:00:00Z' }, { id: 2, title: 'Order shingles', due_at: '2026-10-30T09:00:00Z', job_code: '26-4' },
    { id: 3, title: 'Permit', due_at: '2026-11-03T09:00:00Z' }, { id: 4, title: 'Done', due_at: '2026-10-29T09:00:00Z', completed_at: 'x' }, { id: 5, title: 'No date' },
  ];
  const b = h.taskBuckets(t, '2026-10-30');
  assert.deepEqual(b.due.map(x => [x.id, x.overdue]), [[1, true], [2, false]]);
  assert.deepEqual(b.upcoming.map(x => x.id), [3]);
  assert.deepEqual(h.taskBuckets(t, '2026-10-30', { q: '26-4' }).due.map(x => x.id), [2]);
  assert.deepEqual(h.taskBuckets(t, '2026-10-30', { q: 'permit' }).upcoming.map(x => x.id), [3]);
});


test('task buckets use the New York business date for UTC instants through DST changes and New Year', () => {
  for (const [today, midnight] of [
    ['2026-03-08', '2026-03-09T04:00:00Z'],
    ['2026-11-01', '2026-11-02T05:00:00Z'],
    ['2026-12-31', '2027-01-01T05:00:00Z'],
  ]) {
    const tasks = [
      { id: 1, due_at: new Date(Date.parse(midnight) - 1000) },
      { id: 2, due_at: midnight },
      { id: 3, due_at: today },
    ];
    const b = h.taskBuckets(tasks, today);
    assert.deepEqual(b.due.map(t => [t.id, t.overdue]), [[1, false], [3, false]]);
    assert.deepEqual(b.upcoming.map(t => t.id), [2]);
    const next = h.taskBuckets(tasks, midnight.slice(0, 10));
    assert.deepEqual(next.due.map(t => [t.id, t.overdue]), [[1, true], [3, true], [2, false]]);
    assert.deepEqual(next.upcoming, []);
  }
});

test('view as: only a manager can look at another person, and only a real member', () => {
  const mem = [{ id: 1, name: 'Marcos' }, { id: 2, name: 'Ana' }, { id: 3, email: 'x@y.z' }];
  assert.deepEqual(h.asUserOf('2', mem, { me: 1, canSwitch: true }), { id: 2, name: 'Ana', switched: true });
  assert.deepEqual(h.asUserOf('3', mem, { me: 1, canSwitch: true }), { id: 3, name: 'x@y.z', switched: true });
  assert.deepEqual(h.asUserOf('2', mem, { me: 1, canSwitch: false }), { id: 1, name: '', switched: false });
  assert.deepEqual(h.asUserOf('99', mem, { me: 1, canSwitch: true }), { id: 1, name: '', switched: false });
  assert.deepEqual(h.asUserOf('1', mem, { me: 1, canSwitch: true }), { id: 1, name: '', switched: false });
  assert.deepEqual(h.asUserOf('abc', mem, { me: 1, canSwitch: true }), { id: 1, name: '', switched: false });
});

test('recent job updates feed: kinds map to quick filters', () => {
  assert.equal(h.feedGroupOf('status'), 'stage'); assert.equal(h.feedGroupOf('note'), 'notes'); assert.equal(h.feedGroupOf('proposal_sent'), 'proposals');
  assert.equal(h.feedGroupOf('work_order'), 'orders'); assert.equal(h.feedGroupOf('email'), 'messages'); assert.equal(h.feedGroupOf('photo_comment'), 'photos'); assert.equal(h.feedGroupOf('zzz'), 'other');
  const log = [{ kind: 'status' }, { kind: 'note' }, { kind: 'photo' }, { kind: 'zzz' }];
  assert.equal(h.filterFeed(log, []).length, 4);
  assert.deepEqual(h.filterFeed(log, 'stage,photos').map(e => e.kind), ['status', 'photo']);
  assert.equal(h.filterFeed(log, 'bogus').length, 4);
  assert.equal(Object.keys(h.FEED_GROUPS).length, 7);
});
