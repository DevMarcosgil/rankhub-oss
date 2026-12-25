// Pure tests for src/field/job-drawer.js (lane E, RX-w1-26..45, 54, 56). No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as d from '../src/field/job-drawer.js';

test('directions and copy items (header menu)', () => {
  const l = d.directionsLinks('12 Elm St, Richmond, KY 40475');
  assert.match(l.google, /destination=12%20Elm%20St%2C%20Richmond%2C%20KY%2040475$/);
  assert.match(l.apple, /^https:\/\/maps\.apple\.com\/\?daddr=12%20Elm/);
  assert.equal(d.directionsLinks('  '), null);
  assert.deepEqual(d.copyItems({ address: '1 A St', job_code: '26-4' }).map(i => i.text), ['1 A St', '26-4']);
  assert.deepEqual(d.copyItems({ address: '', job_code: '26-4' }).map(i => i.key), ['job_id']);
});

test('job name: optional, trimmed, 160 max; title falls back to the address', () => {
  assert.deepEqual(d.jobNameOf('  Smith   roof \n'), { value: 'Smith roof' });
  assert.deepEqual(d.jobNameOf('   '), { value: null });
  assert.match(d.jobNameOf('x'.repeat(161)).error, /160/);
  assert.deepEqual(d.headerOf({ id: 1, job_name: 'Smith roof', address: '1 A St' }), { title: 'Smith roof', subtitle: '1 A St' });
  assert.deepEqual(d.headerOf({ id: 1, address: '1 A St' }), { title: '1 A St', subtitle: '' });
});

test('close date: a real day or blank', () => {
  assert.deepEqual(d.closeDateOf('2026-11-15'), { value: '2026-11-15' });
  assert.deepEqual(d.closeDateOf(''), { value: null });
  assert.ok(d.closeDateOf('2026-02-30').error);
  assert.ok(d.closeDateOf('11/15/2026').error);
});

test('value suggestion: signed beats sent beats draft, newest wins ties, nothing when equal or none', () => {
  const docs = [
    { id: 1, kind: 'proposal', status: 'draft', total_cents: 100000 },
    { id: 2, kind: 'proposal', status: 'sent', total_cents: 314857 },
    { id: 3, kind: 'proposal', status: 'sent', total_cents: 320000 },
    { id: 4, kind: 'invoice', status: 'open', total_cents: 999 },
    { id: 5, kind: 'proposal', status: 'declined', total_cents: 888888 },
  ];
  const s = d.valueSuggestion({ price_cents: null }, docs);
  assert.deepEqual(s, { source: 'proposal', document_id: 3, status: 'sent', value_cents: 320000, current_cents: null });
  assert.equal(d.valueSuggestion({ price_cents: 320000 }, docs), null);
  assert.equal(d.valueSuggestion({ price_cents: 1 }, [{ id: 9, kind: 'proposal', status: 'signed', total_cents: 5 }, ...docs]).document_id, 9);
  assert.equal(d.valueSuggestion({}, []), null);
});

test('activity filter groups', () => {
  assert.equal(d.logGroupOf('note'), 'notes'); assert.equal(d.logGroupOf('task_assigned'), 'tasks'); assert.equal(d.logGroupOf('tasks_done'), 'tasks');
  assert.equal(d.logGroupOf('email'), 'messages'); assert.equal(d.logGroupOf('contact_tag'), 'contacts'); assert.equal(d.logGroupOf('status'), 'updates'); assert.equal(d.logGroupOf(''), 'updates');
  const log = [{ kind: 'note' }, { kind: 'status' }, { kind: 'task' }, { kind: 'email' }, { kind: 'update_job' }];
  assert.equal(d.filterLog(log, []).length, 5);
  assert.deepEqual(d.filterLog(log, ['notes', 'tasks']).map(e => e.kind), ['note', 'task']);
  assert.deepEqual(d.filterLog(log, 'updates,messages').map(e => e.kind), ['status', 'email', 'update_job']);
  assert.equal(d.filterLog(log, ['bogus']).length, 5, 'unknown groups filter nothing');
  assert.deepEqual(d.logGroupCounts(log), { updates: 2, tasks: 1, notes: 1, messages: 1, contacts: 0 });
});

test('files: type classes, search, sort', () => {
  const f = [
    { id: 1, name: 'roof.jpg', mime: 'image/jpeg', size_bytes: 500, created_at: '2026-10-01 10:00:00' },
    { id: 2, name: 'Contract.PDF', mime: 'application/pdf', size_bytes: 9000, created_at: '2026-10-03 10:00:00' },
    { id: 3, name: 'costs.xlsx', mime: '', size_bytes: 100, created_at: '2026-10-02 10:00:00' },
    { id: 4, name: 'scope.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size_bytes: 300, created_at: '2026-10-04 10:00:00' },
    { id: 5, name: 'deck.pptx', mime: '', size_bytes: 50, created_at: '2026-09-01 10:00:00' },
    { id: 6, name: 'notes.bin', mime: 'application/octet-stream', size_bytes: 1, created_at: new Date('2026-10-05T10:00:00Z') },
  ];
  assert.deepEqual(f.map(x => d.fileTypeOf(x)), ['images', 'pdfs', 'spreadsheets', 'documents', 'presentations', 'other']);
  assert.deepEqual(d.filterFiles(f, { type: 'pdfs' }).map(x => x.id), [2]);
  assert.deepEqual(d.filterFiles(f, { q: 'COST' }).map(x => x.id), [3]);
  assert.deepEqual(d.filterFiles(f).map(x => x.id), [6, 4, 2, 3, 1, 5], 'newest first by default');
  assert.deepEqual(d.filterFiles(f, { sort: 'size_desc' }).map(x => x.id).slice(0, 2), [2, 1]);
  assert.deepEqual(d.filterFiles(f, { sort: 'name_asc' }).map(x => x.id).slice(0, 2), [2, 3]);
  assert.equal(d.filterFiles(f, { type: 'bogus' }).length, 6);
});

test('notes: markup is escaped first, then formatted; mentions; cap', () => {
  assert.equal(d.noteToHtml('<script>x</script>'), '&lt;script&gt;x&lt;/script&gt;');
  assert.equal(d.noteToHtml('a **b** *i* __u__'), 'a <strong>b</strong> <em>i</em> <u>u</u>');
  assert.equal(d.noteToHtml('see [site](https://example.com/a?b=1&c=2)'), 'see <a href="https://example.com/a?b=1&amp;c=2" rel="noopener noreferrer" target="_blank">site</a>');
  assert.match(d.noteToHtml('go https://example.com now'), /go <a href="https:\/\/example\.com"/);
  assert.equal(d.noteToHtml('[x](javascript:alert(1))'), '[x](javascript:alert(1))', 'only http(s) links become links');
  assert.equal(d.noteToHtml('line1\nline2'), 'line1<br>line2');
  assert.equal(d.noteToHtml('hi @Ana Ruiz!', { mentionNames: ['Ana Ruiz'] }), 'hi <span class="mention">@Ana Ruiz</span>!');
  assert.equal(d.noteToHtml('x'.repeat(6000)).length, 5000);
  assert.ok(d.noteCheck('').error); assert.ok(d.noteCheck('x'.repeat(5001)).error); assert.deepEqual(d.noteCheck('ok'), { value: 'ok' });
  assert.deepEqual(d.mentionedUsers('ping @ana ruiz and @Bob', [{ id: 1, name: 'Ana Ruiz' }, { id: 2, name: 'Bob' }, { id: 3, name: 'Cy' }]), [1, 2]);
});

test('New menu: everything a job can make, gated by permissions', () => {
  const all = d.jobNewMenu(3, 9, {});
  assert.deepEqual(all.map(i => i.key), ['measure', 'proposal', 'task', 'event', 'note', 'photo', 'file', 'invoice', 'order', 'work_order']);
  assert.ok(all.every(i => i.href.startsWith('/field/') && i.href.includes('project=3') && i.href.includes('job=9')));
  assert.deepEqual(d.jobNewMenu(3, 9, { jobs_edit: false }).map(i => i.key), ['file']);
  assert.ok(!d.jobNewMenu(3, 9, { money_edit: false }).some(i => i.key === 'invoice'));
});

test('job calendar section: upcoming soonest first, past newest first, find-a-time hand-off', () => {
  const ev = [{ date: '2026-11-02', time: '09:00' }, { date: '2026-10-30', time: '' }, { date: '2026-10-01', time: '08:00' }, { date: '2026-10-20' }, { date: '2026-10-30', time: '07:00' }];
  const s = d.splitEvents(ev, '2026-10-30');
  assert.deepEqual(s.upcoming.map(e => `${e.date} ${e.time || ''}`.trim()), ['2026-10-30', '2026-10-30 07:00', '2026-11-02 09:00']);
  assert.deepEqual(s.past.map(e => e.date), ['2026-10-20', '2026-10-01']);
  assert.equal(d.findTimeHref(3, 9, '2026-11-02'), '/field/calendar?project=3&view=week&job=9&date=2026-11-02#new-event');
});

test('measurement summary: latest final report drives the numbers, canceled are not counted', () => {
  const r = [
    { id: 1, status: 'final', squares: 17.26, flat_sqft: 0, pitched_sqft: 1726, pitch: '6/12' },
    { id: 2, status: 'draft', squares: 18, pitched_sqft: 1800, pitch: '8/12' },
    { id: 3, status: 'canceled', squares: 99, pitch: '12/12' },
  ];
  assert.deepEqual(d.measurementSummary(r), { total_reports: 2, final_reports: 1, draft_reports: 1, canceled_reports: 1, squares: 17.3, flat_sqft: 0, pitched_sqft: 1726, predominant_pitch: '6/12', based_on: 'latest final report' });
  const none = d.measurementSummary([]);
  assert.equal(none.based_on, 'no reports'); assert.equal(none.total_reports, 0);
  assert.equal(d.measurementSummary([{ id: 4, status: 'draft', squares: 5 }]).based_on, 'latest draft (not final)');
});

test('job costing: projected comes from signed proposals only', () => {
  const docs = [{ id: 1, kind: 'proposal', status: 'signed', total_cents: 500000 }, { id: 2, kind: 'proposal', status: 'sent', total_cents: 9 }, { id: 3, kind: 'proposal', status: 'accepted', total_cents: 100000 }];
  assert.deepEqual(d.projectedFromProposals(docs), { proposals: 2, projected_cents: 600000, ids: [1, 3] });
  assert.deepEqual(d.projectedVsActual({ projected_cents: 600000, actual_cents: 450000 }), { projected_cents: 600000, actual_cents: 450000, left_cents: 150000, over: false, pct_used: 75 });
  assert.equal(d.projectedVsActual({ projected_cents: 100, actual_cents: 150 }).over, true);
  assert.equal(d.projectedVsActual({}).pct_used, null);
});
