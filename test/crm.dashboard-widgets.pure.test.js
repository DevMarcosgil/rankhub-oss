// GHL parity lane 8: the dashboard widget math, the appointment report and the attribution roll-up on fixture rows.
// No database: these are the pure functions the handlers call after loading rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const dw = await import('../src/crm/dashboard-widgets.js');
const { appointmentReport } = await import('../src/crm/appointment-report.js');
const { attributionDetail } = await import('../src/crm/attribution-report.js');

const DAY = 86400000;
const NOW = Date.parse('2026-06-30T12:00:00Z');
const at = (daysAgo) => NOW - daysAgo * DAY;
const WIN = { from: new Date(NOW - 30 * DAY), to: null };
const deal = (o) => ({ id: 1, contact_id: 1, status: 'open', cents: 0, created: at(5), closed: null, closedSource: '', assignee: null, stage_id: 1, pipeline_id: 1, ...o });

test('layout: only known widgets, no repeats; add, remove, move; the last widget cannot be removed', () => {
  assert.deepEqual(dw.normalizeWidgets(['funnel', 'nope', 'funnel', 'tasks']), ['funnel', 'tasks']);
  assert.deepEqual(dw.normalizeWidgets('["tasks","funnel"]'), ['tasks', 'funnel']);
  assert.deepEqual(dw.normalizeWidgets('tasks, funnel'), ['tasks', 'funnel']);
  assert.deepEqual(dw.normalizeWidgets(null), []);
  const base = ['funnel', 'tasks', 'sales_efficiency'];
  assert.deepEqual(dw.editWidgets(base, 'add', 'conversion_rate'), ['funnel', 'tasks', 'sales_efficiency', 'conversion_rate']);
  assert.deepEqual(dw.editWidgets(base, 'add', 'tasks'), base, 'adding twice is a no-op');
  assert.deepEqual(dw.editWidgets(base, 'remove', 'tasks'), ['funnel', 'sales_efficiency']);
  assert.deepEqual(dw.editWidgets(base, 'up', 'tasks'), ['tasks', 'funnel', 'sales_efficiency']);
  assert.deepEqual(dw.editWidgets(base, 'down', 'tasks'), ['funnel', 'sales_efficiency', 'tasks']);
  assert.deepEqual(dw.editWidgets(base, 'up', 'funnel'), base, 'the first widget cannot move up');
  assert.throws(() => dw.editWidgets(['tasks'], 'remove', 'tasks'), /at least one widget/);
  assert.throws(() => dw.editWidgets(base, 'add', 'made_up'), /Unknown widget/);
  assert.throws(() => dw.editWidgets(base, 'up', 'conversion_rate'), /not on the dashboard/);
  assert.equal(dw.DEFAULT_ORDER[0], 'key_numbers');
  assert.equal(new Set(dw.DEFAULT_ORDER).size, dw.DEFAULT_ORDER.length);
});

test('window: presets look back from now with no end; custom days include both end days; a backwards range is refused', () => {
  const w = dw.resolveWindow({ range: '1m' }, NOW);
  assert.equal(w.from.getTime(), NOW - 30 * DAY); assert.equal(w.to, null); assert.equal(w.custom, false);
  assert.equal(dw.resolveWindow({ range: 'bogus' }, NOW).range, '6m');
  const c = dw.resolveWindow({ from: '2026-06-01', to: '2026-06-10' }, NOW);
  assert.equal(c.from.toISOString(), '2026-06-01T00:00:00.000Z'); assert.equal(c.to.toISOString(), '2026-06-10T23:59:59.999Z'); assert.equal(c.custom, true);
  assert.equal(dw.resolveWindow({ from: '2026-06-01' }, NOW).to, null);
  assert.throws(() => dw.resolveWindow({ from: '2026-06-10', to: '2026-06-01' }, NOW), /before the start/);
  assert.equal(dw.resolveWindow({ from: 'junk', range: '1y' }, NOW).range, '1y', 'a malformed date is ignored');
});

test('opportunity status and value: open dated by creation, closed by closing date, counted once; empty window is zeros', () => {
  const deals = [
    deal({ id: 1, status: 'open', cents: 100000, created: at(3) }),
    deal({ id: 2, status: 'open', cents: 50000, created: at(90) }), // created before the window: not in it
    deal({ id: 3, status: 'won', cents: 300000, created: at(60), closed: at(10) }), // created long ago, won inside the window
    deal({ id: 4, status: 'lost', cents: 70000, created: at(20), closed: at(2) }),
    deal({ id: 5, status: 'abandoned', cents: 10000, created: at(25), closed: at(1) }),
    deal({ id: 6, status: 'won', cents: 999, created: at(100), closed: at(45) }), // won before the window
  ];
  const s = dw.opportunityStatus(deals, WIN);
  assert.deepEqual(s.rows.map((r) => [r.status, r.deals, r.cents]), [['Open', 1, 100000], ['Won', 1, 300000], ['Lost', 1, 70000], ['Abandoned', 1, 10000]]);
  assert.equal(s.total, 4); assert.equal(s.totalCents, 480000);
  assert.equal(s.rows[1].share, '25%'); assert.equal(s.rows[1].shareCents, '62.5%');
  const none = dw.opportunityStatus([], WIN);
  assert.equal(none.total, 0); assert.equal(none.rows[0].share, '—');
  const f = dw.dealFigures(deals, WIN);
  assert.deepEqual(f.open, { count: 2, cents: 150000 }); assert.equal(f.won.count, 1); assert.equal(f.won.cents, 300000); assert.equal(f.lost, 2); assert.equal(f.winRate, 33.3);
});

test('conversion: lead to opportunity, opportunity to won, win rate on closed', () => {
  const contacts = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }];
  const deals = [
    deal({ id: 1, contact_id: 1, status: 'won', created: at(10), closed: at(2), cents: 100 }),
    deal({ id: 2, contact_id: 1, status: 'open', created: at(8) }),
    deal({ id: 3, contact_id: 2, status: 'lost', created: at(9), closed: at(3) }),
    deal({ id: 4, contact_id: 99, status: 'open', created: at(400) }),
  ];
  const c = dw.conversion(contacts, deals, WIN);
  assert.equal(c.leads, 4); assert.equal(c.leadsWithOpp, 2); assert.equal(c.leadToOpp, 50);
  assert.equal(c.created, 3); assert.equal(c.createdWon, 1); assert.equal(c.oppToWon, 33.3);
  assert.equal(c.closed, 2); assert.equal(c.won, 1); assert.equal(c.winRate, 50);
  const empty = dw.conversion([], [], WIN);
  assert.equal(empty.leadToOpp, null); assert.equal(empty.winRate, null);
  assert.equal(dw.fmtPct(empty.leadToOpp), '—');
});

test('funnel counts contacts of the window by what is true now, never inferring stages', () => {
  const contacts = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }];
  const deals = [deal({ contact_id: 1, status: 'won' }), deal({ id: 2, contact_id: 2, status: 'open' }), deal({ id: 3, contact_id: 2, status: 'won' }), deal({ id: 4, contact_id: 50, status: 'won' })];
  const rows = dw.funnel(contacts, deals);
  assert.deepEqual(rows.map((r) => [r.step, r.count, r.ofLeads, r.ofPrevious]), [['Leads', 4, '100%', '—'], ['With an opportunity', 2, '50%', '50%'], ['Won', 2, '50%', '100%']]);
  assert.equal(dw.funnel([], deals)[0].ofLeads, '—');
});

test('stages distribution shares sum the open deals; tasks split open, overdue, due today, done and by assignee', () => {
  const d = dw.stagesDistribution([{ pipeline: 'P', stage: 'New', deals: 3, cents: 30000 }, { pipeline: 'P', stage: 'Bid', deals: 1, cents: 90000 }, { pipeline: 'P', stage: 'Empty', deals: 0, cents: 0 }]);
  assert.equal(d.deals, 4); assert.equal(d.rows[0].share, '75%'); assert.equal(d.rows[2].share, '0%');
  const names = new Map([[7, 'Ana'], [8, 'Bo']]);
  const t = dw.tasksSummary([
    { assignee: 7, due: NOW - DAY, completed: null, skipped: null }, // overdue
    { assignee: 7, due: NOW + 3600000, completed: null, skipped: null }, // due later today
    { assignee: 8, due: NOW + 5 * DAY, completed: null, skipped: null },
    { assignee: 8, due: null, completed: at(2), skipped: null }, // done in the window
    { assignee: 8, due: null, completed: at(3), skipped: at(3) }, // skipped
    { assignee: null, due: null, completed: at(100), skipped: null }, // done before the window
  ], WIN, NOW, names);
  assert.equal(t.open, 3); assert.equal(t.overdue, 1); assert.equal(t.dueToday, 1); assert.equal(t.done, 1); assert.equal(t.skipped, 1);
  assert.deepEqual(t.rows.map((r) => [r.assignee, r.open, r.overdue, r.done]), [['Ana', 2, 1, 0], ['Bo', 1, 0, 1]]);
  assert.deepEqual(dw.tasksSummary([], WIN, NOW).rows, []);
  const m = dw.manualActionsSummary([
    { kind: 'call', status: 'open', due: NOW - DAY, doneAt: null }, { kind: 'call', status: 'done', due: NOW, doneAt: at(1) },
    { kind: 'sms', status: 'skipped', due: NOW, doneAt: at(2) }, { kind: 'sms', status: 'done', due: NOW, doneAt: at(200) },
  ], WIN, NOW);
  assert.equal(m.open, 1); assert.equal(m.overdue, 1); assert.equal(m.done, 1); assert.equal(m.skipped, 1);
  assert.deepEqual(m.rows.map((r) => [r.kind, r.open, r.done, r.skipped]), [['call', 1, 1, 0], ['sms', 0, 0, 1]]);
});

test('lead sources: leads, opportunities, won and won value per source; sales efficiency leaves assumed closing dates out of days', () => {
  const contacts = [{ id: 1, source: 'google' }, { id: 2, source: 'google' }, { id: 3, source: 'referral' }];
  const deals = [deal({ id: 1, contact_id: 1, status: 'won', cents: 500 }), deal({ id: 2, contact_id: 2, status: 'open', cents: 90 }), deal({ id: 3, contact_id: 77, status: 'won', cents: 9999 })];
  const rows = dw.leadSources(contacts, deals);
  assert.deepEqual(rows.map((r) => [r.source, r.leads, r.opportunities, r.won, r.cents, r.conversion]), [['google', 2, 2, 1, 500, '50%'], ['referral', 1, 0, 0, 0, '0%']]);
  const eff = dw.salesEfficiency([
    deal({ id: 1, status: 'won', cents: 100000, created: at(20), closed: at(10), closedSource: 'event', assignee: 7 }), // 10 days
    deal({ id: 2, status: 'won', cents: 300000, created: at(24), closed: at(4), closedSource: 'event', assignee: 7 }), // 20 days
    deal({ id: 3, status: 'won', cents: 200000, created: at(29), closed: at(5), closedSource: 'backfill', assignee: null }), // assumed
    deal({ id: 4, status: 'open', created: at(10) }), deal({ id: 5, status: 'open', created: at(20) }),
  ], WIN, NOW, new Map([[7, 'Ana']]));
  assert.equal(eff.won, 3); assert.equal(eff.avgDeal, 200000); assert.equal(eff.avgDays, 15); assert.equal(eff.medianDays, 15); assert.equal(eff.assumed, 1);
  assert.equal(eff.openCount, 2); assert.equal(eff.openAgeDays, 15);
  assert.deepEqual(eff.rows.map((r) => [r.assignee, r.won, r.avgDays]), [['Ana', 2, 15], ['Unassigned', 1, null]]);
  const none = dw.salesEfficiency([], WIN, NOW);
  assert.equal(none.avgDeal, null); assert.equal(none.avgDays, null); assert.equal(none.openAgeDays, null);
});

test('appointment report: statuses, show rate, by calendar and owner, cancellations, days and sources', () => {
  const R = (o) => ({ id: 1, calendarId: 1, calendar: 'Estimates', tz: 'America/New_York', userId: 7, user: 'Ana', status: 'confirmed', source: 'booking', start: Date.parse('2026-06-01T15:00:00Z'), ...o }); // a Monday
  const rows = [
    R({ id: 1, status: 'showed' }), R({ id: 2, status: 'showed', start: Date.parse('2026-06-02T15:00:00Z') }), R({ id: 3, status: 'noshow' }),
    R({ id: 4, status: 'cancelled', calendarId: 2, calendar: 'Repairs', userId: null, user: 'Unassigned', source: 'manual' }), R({ id: 5, status: 'confirmed', calendarId: 2, calendar: 'Repairs', userId: 8, user: 'Bo' }),
    R({ id: 6, status: 'cancelled', calendarId: 2, calendar: 'Repairs', userId: 8, user: 'Bo', start: Date.parse('2026-06-01T01:00:00Z') }), // 9pm Sunday in New York
  ];
  const r = appointmentReport(rows);
  assert.deepEqual([r.total.booked, r.total.confirmed, r.total.showed, r.total.noshow, r.total.cancelled], [6, 1, 2, 1, 2]);
  assert.equal(r.total.showRate, 66.7); assert.equal(r.total.cancelRate, 33.3);
  assert.deepEqual(r.outcomes.map((o) => [o.outcome, o.count]), [['Confirmed', 1], ['Showed', 2], ['No-show', 1], ['Cancelled', 2]]);
  const cal = Object.fromEntries(r.byCalendar.map((c) => [c.calendar, c]));
  assert.equal(cal.Estimates.booked, 3); assert.equal(cal.Estimates.showRate, '66.7%'); assert.equal(cal.Repairs.booked, 3); assert.equal(cal.Repairs.showRate, '—');
  assert.deepEqual(r.byUser.map((u) => [u.user, u.booked]), [['Ana', 3], ['Bo', 2], ['Unassigned', 1]]);
  assert.deepEqual(r.cancellations.map((c) => [c.calendar, c.cancelled, c.cancelRate]), [['Repairs', 2, '66.7%']]);
  assert.deepEqual(r.days.map((d) => [d.day, d.booked]), [['Monday', 4], ['Sunday', 1], ['Tuesday', 1]]);
  assert.equal(r.days.find((d) => d.day === 'Sunday').booked, 1, 'the day follows the calendar time zone');
  assert.deepEqual(r.sources, [{ source: 'booking', count: 5 }, { source: 'manual', count: 1 }]);
  const empty = appointmentReport([]);
  assert.equal(empty.total.booked, 0); assert.equal(empty.total.showRate, null); assert.deepEqual(empty.byCalendar, []); assert.equal(empty.outcomes[0].share, '—');
});

test('attribution detail: first touch, latest touch, campaigns and fallbacks from the same rows', () => {
  const contacts = [{ id: 1, source: 'form' }, { id: 2, source: 'form' }, { id: 3, source: 'manual' }];
  const subs = [
    { contact_id: 1, id: 1, utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'fall', referrer_host: '' },
    { contact_id: 1, id: 4, utm_source: 'facebook', utm_medium: 'social', utm_campaign: '', referrer_host: '' },
    { contact_id: 2, id: 2, utm_source: '', utm_medium: '', utm_campaign: '', referrer_host: 'nextdoor.com' },
  ];
  const deals = [{ contact_id: 1, status: 'won', cents: 1500 }, { contact_id: 2, status: 'open', cents: 10 }, { contact_id: 3, status: 'lost', cents: 5 }];
  const a = attributionDetail(contacts, subs, deals);
  const first = Object.fromEntries(a.first.map((r) => [r.channel, r])); const latest = Object.fromEntries(a.latest.map((r) => [r.channel, r]));
  assert.equal(first['google / cpc'].leads, 1); assert.equal(first['google / cpc'].won, 1); assert.equal(first['google / cpc'].wonCents, 1500);
  assert.equal(first['referral: nextdoor.com'].opportunities, 1); assert.equal(first['manual (no form)'].leads, 1);
  assert.equal(latest['facebook / social'].won, 1); assert.equal(latest['google / cpc'], undefined);
  assert.deepEqual(a.compare.find((r) => r.channel === 'google / cpc'), { channel: 'google / cpc', first: 1, latest: 0, shift: -1 });
  assert.equal(a.withForm, 2); assert.equal(a.changed, 1);
  assert.deepEqual(a.campaigns.map((c) => [c.campaign, c.leads, c.won, c.conversion]), [['fall', 1, 1, '100%']]);
  const empty = attributionDetail([], [], []);
  assert.deepEqual(empty.first, []); assert.deepEqual(empty.campaigns, []);
});
