// Roofr L5 (2026-11-23): default job folders, card title, speed to lead. Pure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { folderList, MAX_JOB_FOLDERS } from '../src/field/job-folder-rules.js';
import { preferenceFields } from '../src/field/settings-core.js';
import { cardTitle, cardTitleFrom, cardChips } from '../src/field/board-view.js';
import { speedToLead, startStatus, isLeadStatus } from '../src/field/performance-rules.js';

test('folderList trims, drops blanks and repeats, keeps at most 20', () => {
  assert.deepEqual(folderList(' Before photos \n\nAfter  photos\nbefore photos\r\nInsurance'), ['Before photos', 'After photos', 'Insurance']);
  assert.deepEqual(folderList(null), []);
  const many = Array.from({ length: 30 }, (_, i) => `F${i}`).join('\n');
  assert.equal(folderList(many).length, MAX_JOB_FOLDERS);
});

test('preferenceFields: card title and default folders', () => {
  const f = preferenceFields({ job_card_title: 'Customer', default_job_folders: 'A\nB\nA' }, {});
  assert.equal(f.job_card_title, 'customer');
  assert.equal(f.default_job_folders, '["A","B"]');
  assert.equal(preferenceFields({ default_job_folders: '  ' }, {}).default_job_folders, null);
  // Untouched fields keep the saved value.
  const kept = preferenceFields({}, { job_card_title: 'customer', default_job_folders: ['X', 'Y'] });
  assert.equal(kept.job_card_title, 'customer');
  assert.equal(kept.default_job_folders, '["X","Y"]');
  assert.deepEqual(folderList('["P","Q"]'), ['P', 'Q']);
  assert.deepEqual(folderList(['P', 'p', 'R']), ['P', 'R']);
  assert.throws(() => preferenceFields({ job_card_title: 'address' }, {}), /job or customer/);
  assert.throws(() => preferenceFields({ default_job_folders: Array.from({ length: 21 }, (_, i) => `F${i}`).join('\n') }, {}), /At most 20/);
  assert.throws(() => preferenceFields({ default_job_folders: 'x'.repeat(121) }, {}), /120 characters/);
});

test('cardTitle: customer mode falls back to the job title when there is no customer', () => {
  const j = { id: 7, job_name: 'Smith reroof', address: '1 Main St', customer_name: 'Pat Smith' };
  assert.equal(cardTitle(j), 'Smith reroof');
  assert.equal(cardTitle(j, 'customer'), 'Pat Smith');
  assert.equal(cardTitle({ ...j, customer_name: ' ' }, 'customer'), 'Smith reroof');
  assert.equal(cardChips(j, { titleMode: 'customer' }).title, 'Pat Smith');
  assert.equal(cardChips(j).title, 'Smith reroof');
});

test('speedToLead averages hours to first move and counts jobs still waiting', () => {
  const r = speedToLead([
    { created_at: '2026-11-01T10:00:00Z', first_move_at: '2026-11-01T12:00:00Z' },
    { created_at: '2026-11-02T10:00:00Z', first_move_at: '2026-11-02T15:00:00Z' },
    { created_at: '2026-11-03T10:00:00Z', first_move_at: null },
    { created_at: null },
  ]);
  assert.deepEqual(r, { avg_hours: 3.5, jobs: 2, waiting: 1 });
  assert.deepEqual(speedToLead([]), { avg_hours: null, jobs: 0, waiting: 0 });
});

test('review fix: waiting counts only leads; a job that never was a lead is in neither count', () => {
  const r = speedToLead([
    { created_at: '2026-11-03T10:00:00Z', first_move_at: null, lead: true },
    { created_at: '2026-11-03T10:00:00Z', first_move_at: null, lead: false }, // made in Sold, or imported finished
  ]);
  assert.deepEqual(r, { avg_hours: null, jobs: 0, waiting: 1 });
});

test('round 2: a job that did not start as a lead stays out of the average too', () => {
  const r = speedToLead([
    { created_at: '2026-11-01T10:00:00Z', first_move_at: '2026-11-01T12:00:00Z', lead: true },
    { created_at: '2026-11-01T10:00:00Z', first_move_at: '2026-11-03T10:00:00Z', lead: false }, // won deal, Sold → Scheduled
  ]);
  assert.deepEqual(r, { avg_hours: 2, jobs: 1, waiting: 0 });
});

test('round 2: the starting status is the from side of the first status line, else the current status', () => {
  assert.equal(startStatus('Status: Needs Bid → Bid Submitted', 'Sold'), 'Needs Bid');
  assert.equal(startStatus('From the Roofing Books: Status: Sold → Scheduled', 'Paid'), 'Sold');
  assert.equal(startStatus('Status: New lead → Needs Bid (from the CRM: "Roof" moved to Visit scheduled)', 'Sold'), 'New lead');
  assert.equal(startStatus('Status: (blank) → Needs Bid', 'Needs Bid'), '');
  assert.equal(startStatus(null, 'Needs Bid'), 'Needs Bid', 'never moved');
  assert.equal(startStatus('Moved by hand', 'Sold'), 'Sold', 'a line that cannot be read keeps the current status');
  // Lead status: kind open; with no status row, the quote statuses passed in.
  const quote = ['Needs Bid', 'Bid Submitted'];
  assert.equal(isLeadStatus('New lead', 'open', quote), true);
  assert.equal(isLeadStatus('Sold', 'won', quote), false);
  assert.equal(isLeadStatus('Needs Bid', 'lost', quote), false, 'the status row wins over the fallback');
  assert.equal(isLeadStatus('Bid Submitted', undefined, quote), true);
  assert.equal(isLeadStatus('Sold', undefined, quote), false);
  assert.equal(isLeadStatus('', undefined, quote), false, 'a blank start is not a lead');
});

test('review fix: cardChips reports the title mode so the board can drop the repeated customer line', () => {
  const j = { id: 7, job_name: 'Smith reroof', customer_name: 'Pat Smith' };
  assert.equal(cardChips(j, { titleMode: 'customer' }).title_mode, 'customer');
  assert.equal(cardChips(j).title_mode, 'job');
});

test('review fix: cardChips says where the title came from, so the card does not print the address twice', () => {
  const j = { id: 7, job_code: '26-7', job_name: 'Smith reroof', address: '1 Main St', customer_name: 'Pat Smith' };
  assert.equal(cardChips(j).title_from, 'name');
  assert.equal(cardChips({ ...j, job_name: '  ' }).title_from, 'address');
  assert.equal(cardChips({ ...j, job_name: '', address: '' }).title_from, 'code');
  assert.equal(cardChips({ ...j, job_name: '', address: '', job_code: '' }).title_from, 'code');
  assert.equal(cardChips(j, { titleMode: 'customer' }).title_from, 'customer');
  // Customer mode with no customer falls back like job mode.
  assert.equal(cardChips({ ...j, customer_name: ' ' }, { titleMode: 'customer' }).title_from, 'name');
  assert.equal(cardChips({ ...j, customer_name: null, job_name: null }, { titleMode: 'customer' }).title_from, 'address');
  // title_from always names the field cardTitle used.
  for (const mode of ['job', 'customer']) for (const k of [j, { ...j, job_name: '' }, { ...j, customer_name: '' }, { id: 8 }]) {
    const from = cardTitleFrom(k, mode); const field = { customer: 'customer_name', name: 'job_name', address: 'address' }[from];
    if (field) assert.equal(cardTitle(k, mode), String(k[field]).trim(), `${mode} ${from}`);
    else assert.ok(cardTitle(k, mode) === String(k.job_code || '').trim() || cardTitle(k, mode) === `Job ${k.id}`, `${mode} code`);
  }
});

test('review fix 7: default folders are checked on the same list that is saved', () => {
  const save = (v) => preferenceFields({ default_job_folders: v }, {}).default_job_folders;
  // A JSON array of ten 15-character names is fine (150 characters in all, each name short).
  const ten = Array.from({ length: 10 }, (_, i) => `Folder name ${String(i).padStart(2, '0')}`);
  assert.equal(save(ten), JSON.stringify(ten));
  // 25 names is an error, not a silent cut to 20.
  assert.throws(() => save(Array.from({ length: 25 }, (_, i) => `F${i}`)), /At most 20/);
  // A lone folder typed as [2026] stays [2026]; typed text is not parsed as JSON.
  assert.equal(save('[2026]'), '["[2026]"]');
  assert.equal(save(['[2026]']), '["[2026]"]');
  // One long name in an array is still too long.
  assert.throws(() => save(['x'.repeat(121)]), /120 characters/);
  // Reading the stored value still accepts JSON text.
  assert.deepEqual(folderList('["P","Q"]'), ['P', 'Q']);
});
