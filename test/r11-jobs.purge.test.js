// test/r11-jobs.purge.test.js — r11 track A (jobs), BUG-015: permanently deleting a job leaves no row that points at
// it. The fixture finds every table with a job id column in information_schema and inserts one row per table for the
// job, so a table added later is caught without editing this test. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-r11-purge-'));
process.env.FILE_STORAGE_DIR = STORE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

// Job-id columns that do not name a field job: the worker queue (jobs table), the SEO crawl job, and
// crm_bulk_job_items.job_id which is crm_bulk_jobs.id (src/crm/bulk-jobs-w48.js), not field_jobs.id.
const NOT_FIELD_JOBS = new Set(['field_measures.pitch_job_id', 'local_rival_reviews.job_id', 'crm_bulk_job_items.job_id']);
async function jobColumns() {
  const rows = await q(`SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema=DATABASE() AND (column_name LIKE '%job\\_id' OR (table_name='field_jobs' AND column_name='merged_into_id')) ORDER BY 1, 2`);
  return rows.map(r => ({ t: r.t || r.TABLE_NAME, c: r.c || r.COLUMN_NAME })).filter(r => !NOT_FIELD_JOBS.has(`${r.t}.${r.c}`));
}
// One row in `table` that names the job, with a placeholder for every NOT NULL column without a default.
async function insertFor(table, jobCol, ids) {
  if (table === 'field_job_codes') {
    const args = [ids.workspaceId, ids.projectId, ids.job];
    const existing = await one('SELECT id FROM field_job_codes WHERE workspace_id=? AND project_id=? AND field_job_id=?', args);
    if (!existing) await q('INSERT INTO field_job_codes (workspace_id, project_id, field_job_id, job_code) VALUES (?,?,?,?)', [...args, `FIXTURE-${ids.job}`]);
    return;
  }
  const cols = await q(`SELECT column_name AS c, data_type AS d, column_type AS ct, is_nullable AS n, column_default AS def, extra AS x, character_maximum_length AS len
    FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=? ORDER BY ordinal_position`, [table]);
  const names = []; const vals = [];
  for (const raw of cols) {
    const col = { c: raw.c || raw.COLUMN_NAME, d: String(raw.d || raw.DATA_TYPE).toLowerCase(), ct: String(raw.ct || raw.COLUMN_TYPE), n: raw.n || raw.IS_NULLABLE, def: raw.def ?? raw.COLUMN_DEFAULT, x: String(raw.x || raw.EXTRA || ''), len: raw.len ?? raw.CHARACTER_MAXIMUM_LENGTH };
    if (/auto_increment|generated/i.test(col.x)) continue;
    let v;
    if (col.c === jobCol) v = ids.job;
    else if (col.c === 'workspace_id') v = ids.workspaceId;
    else if (col.c === 'project_id') v = ids.projectId;
    else if (/job_id$/.test(col.c)) v = col.n === 'YES' ? null : ids.job;
    else if (col.n === 'YES' || (col.def !== null && col.def !== undefined)) continue;
    else if (col.d === 'enum') v = /enum\('([^']*)'/.exec(col.ct)[1];
    else if (/int|decimal|float|double|bit/.test(col.d)) v = /^(created_by|user_id|uploaded_by)$/.test(col.c) ? ids.userId : 1;
    else if (col.d === 'json' || /text/.test(col.d)) v = '[]'; // MariaDB JSON is LONGTEXT + json_valid()
    else if (col.d === 'date') v = '2026-10-01';
    else if (/datetime|timestamp/.test(col.d)) v = '2026-10-01 08:00:00';
    else if (col.d === 'time') v = '08:00:00';
    else if (/blob|binary/.test(col.d)) v = Buffer.from('x');
    else v = `r11${Math.random().toString(36).slice(2)}`.slice(0, Math.max(1, Number(col.len) || 12));
    names.push(`\`${col.c}\``); vals.push(v);
  }
  await q(`INSERT INTO \`${table}\` (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`, vals);
}

test('BUG-015: purging a fully populated job leaves 0 rows referencing its id in every table with a job id column, and its files are gone', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS purge' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'purge.example']);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const must = async (tool, payload) => { const r = await b.post(`/field/${tool}?format=json&project=${projectId}`, payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  const job = await must('board', { action: 'create', customer_name: 'Quince Quill', address: '9 Fake Rd, Testville, KY', price: '5000' });
  const keep = await must('board', { action: 'create', customer_name: 'Keeper Kay', address: '8 Fake Rd, Testville, KY' });
  const cols = await jobColumns();
  assert.ok(cols.length >= 25, `found ${cols.length} job id columns`);
  const ids = { job: job.id, workspaceId, projectId, userId };
  const failures = [];
  for (const { t, c } of cols) {
    try { await insertFor(t, c, ids); } catch (e) { failures.push(`${t}.${c}: ${e.message}`); }
  }
  assert.deepEqual(failures, [], 'every job-keyed table took a fixture row');
  const event = await one('SELECT id FROM field_calendar_events WHERE workspace_id=? AND project_id=? AND job_id=?', [workspaceId, projectId, job.id]);
  const keepEvent = await q("INSERT INTO field_calendar_events (workspace_id, project_id, job_id, type, title, start_at) VALUES (?,?,?,'visit','Keep event',NOW())", [workspaceId, projectId, keep.id]);
  await q('INSERT INTO field_calendar_recurrences (workspace_id, project_id, source_event_id) VALUES (?,?,?),(?,?,?)',
    [workspaceId, projectId, event.id, workspaceId, projectId, keepEvent.insertId]);
  await insertFor('field_job_codes', 'field_job_id', { ...ids, job: keep.id });
  await q('INSERT INTO field_blocking_tasks (workspace_id, project_id, field_job_id, title) VALUES (?,?,?,?)', [workspaceId, projectId, keep.id, 'Keep task']);
  const proposal = await one('SELECT id FROM field_proposals WHERE job_id=? AND workspace_id=? AND project_id=?', [job.id, workspaceId, projectId]);
  const reminder = await q(`INSERT INTO field_quote_followup_log (workspace_id, project_id, proposal_id, step_number, dedupe_key, scheduled_for)
    VALUES (?,?,?,1,'fixture-quote-reminder',NOW())`, [workspaceId, projectId, proposal.id]);
  const change = await q(`INSERT INTO field_quote_change_requests (workspace_id, project_id, proposal_id, message)
    VALUES (?,?,?,'Legacy request without a job id')`, [workspaceId, projectId, proposal.id]);
  // Stored files: a photo original, a measure PDF and a proposal PDF on disk.
  const photoFile = path.join(STORE, 'photo-orig.jpg'); fs.writeFileSync(photoFile, 'x');
  await q('UPDATE field_photos SET storage_path=? WHERE job_id=?', [photoFile, job.id]);
  fs.mkdirSync(path.join(STORE, String(workspaceId), 'job'), { recursive: true });
  fs.writeFileSync(path.join(STORE, String(workspaceId), 'job', 'Measure-1.pdf'), 'x');
  fs.writeFileSync(path.join(STORE, String(workspaceId), 'job', 'Proposal-1.pdf'), 'x');
  await q('UPDATE field_measures SET pdf_path=? WHERE job_id=?', [`${workspaceId}/job/Measure-1.pdf`, job.id]);
  await q('UPDATE field_proposals SET pdf_path=? WHERE job_id=?', [`${workspaceId}/job/Proposal-1.pdf`, job.id]);
  // The other job's rows stay.
  await must('job', { action: 'add-note', job_id: keep.id, said: 'Keep me' });

  // RF4: a job with an open turnover cannot go to the trash (refuseOpenTurnover); the fixture's turnover row takes the
  // first enum value (notice, open), so close it (Leased) the way a user must before trashing. The row stays for the purge.
  await q("UPDATE pm_turnovers SET status='leased' WHERE job_id=?", [job.id]);
  await must('job', { action: 'trash', job_id: job.id });
  const res = await must('trash', { action: 'purge', job_id: job.id });
  assert.equal(res.deleted, true);

  const left = [];
  for (const { t, c } of cols) {
    const n = Number((await one(`SELECT COUNT(*) AS n FROM \`${t}\` WHERE \`${c}\`=?`, [job.id])).n);
    if (n) left.push(`${t}.${c}=${n}`);
  }
  assert.deepEqual(left, [], 'no row references the purged job');
  const reminderRow = await one('SELECT active, job_id FROM ros_service_followups WHERE workspace_id=? AND project_id=?', [workspaceId, projectId]);
  assert.equal(reminderRow.active, 0, 'an assigned reminder must not become visible as an unrestricted contact reminder');
  assert.equal(reminderRow.job_id, null);
  assert.equal(Number((await one('SELECT job_id FROM ros_call_jobs WHERE workspace_id=? AND project_id=?', [workspaceId, projectId])).job_id), 0, 'a purged job must not reopen its originating call for a second conversion');
  const recurrences = await q('SELECT source_event_id FROM field_calendar_recurrences WHERE workspace_id=? AND project_id=?', [workspaceId, projectId]);
  assert.deepEqual(recurrences.map(r => Number(r.source_event_id)), [Number(keepEvent.insertId)], 'only the surviving event keeps its recurrence');
  assert.equal(await one('SELECT id FROM field_quote_followup_log WHERE id=?', [reminder.insertId]), null);
  assert.equal(await one('SELECT id FROM field_quote_change_requests WHERE id=?', [change.insertId]), null);
  for (const table of ['field_job_codes', 'field_blocking_tasks']) {
    assert.equal(Number((await one(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id=? AND project_id=? AND field_job_id=?`, [workspaceId, projectId, keep.id])).n), 1);
  }
  for (const table of ['field_stock_locations', 'field_stock_transfers']) {
    const stock = await one(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id=? AND project_id=? AND job_id IS NULL`, [workspaceId, projectId]);
    assert.equal(Number(stock.n), 1, `${table} retains the detached inventory history`);
  }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_jobs WHERE id=?', [job.id])).n), 0);
  assert.ok(!fs.existsSync(photoFile), 'photo original unlinked');
  assert.ok(!fs.existsSync(path.join(STORE, String(workspaceId), 'job', 'Measure-1.pdf')), 'measure PDF unlinked');
  assert.ok(!fs.existsSync(path.join(STORE, String(workspaceId), 'job', 'Proposal-1.pdf')), 'proposal PDF unlinked');
  assert.ok(Number((await one("SELECT COUNT(*) AS n FROM field_log WHERE job_id=? AND said='Keep me'", [keep.id])).n) === 1, 'other job untouched');
  // The purge leaves one log line (job_id NULL) that names the deleted job.
  assert.ok((await one("SELECT said FROM field_log WHERE job_id IS NULL AND said LIKE 'Permanently deleted%' ORDER BY id DESC LIMIT 1")).said.includes(job.job_code));
});

test('purging a job detaches the jobs that were merged into it (merged_into_id is set back to NULL)', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner2@example.com', password: 'longenough123', workspaceName: 'WS merge purge' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'mergepurge.example']);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const must = async (tool, payload) => { const r = await b.post(`/field/${tool}?format=json&project=${projectId}`, payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  const survivor = await must('board', { action: 'create', customer_name: 'Ruth Rowan', address: '1 Fake Rd, Testville, KY' });
  const merged = await must('board', { action: 'create', customer_name: 'Ruth Rowan', address: '1 Fake Rd, Testville, KY' });
  await must('job', { action: 'merge', job_id: survivor.id, merge_job_id: merged.id });
  assert.equal(Number((await one('SELECT merged_into_id FROM field_jobs WHERE id=?', [merged.id])).merged_into_id), survivor.id);
  await must('job', { action: 'trash', job_id: survivor.id });
  await must('trash', { action: 'purge', job_id: survivor.id });
  const row = await one('SELECT id, merged_into_id FROM field_jobs WHERE id=?', [merged.id]);
  assert.ok(row, 'the merged job itself is kept');
  assert.equal(row.merged_into_id, null, 'merged_into_id no longer points at the purged job');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_jobs WHERE merged_into_id=?', [survivor.id])).n), 0);
});

test('purge preserves funded loans and signed records and never follows a different project or workspace', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'purgeguard@example.com', password: 'longenough123', workspaceName: 'Purge guard' });
  const projectId = (await q("INSERT INTO projects (workspace_id, name, domain) VALUES (?, 'Brand', 'guard.example')", [workspaceId])).insertId;
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const act = (tool, payload) => b.post(`/field/${tool}?format=json&project=${projectId}`, payload);
  const create = async name => {
    const res = await act('board', { action: 'create', customer_name: name });
    assert.equal(res.statusCode, 200);
    return { workspaceId, projectId, userId, job: res.json().result.id };
  };
  const trash = async row => assert.equal((await act('job', { action: 'trash', job_id: row.job })).statusCode, 200);
  const purge = row => act('trash', { action: 'purge', job_id: row.job });
  const loan = await create('Funded job');
  const signed = await create('Signed job');
  const ids = await create('Clean job');
  const loanKey = [workspaceId, projectId, loan.job];
  const signedKey = [workspaceId, projectId, signed.job];
  await insertFor('field_job_loans', 'field_job_id', loan);
  await insertFor('va_cover_proposals', 'job_id', signed);
  await q("UPDATE field_job_loans SET status='funded_final', final_draw_cents=27500 WHERE workspace_id=? AND project_id=? AND field_job_id=?", loanKey);
  await q("UPDATE va_cover_proposals SET status='signed', signed_at=NOW() WHERE workspace_id=? AND project_id=? AND job_id=?", signedKey);
  for (const row of [loan, signed, ids]) await trash(row);
  assert.equal((await purge(loan)).statusCode, 409);
  assert.equal((await purge(signed)).statusCode, 409);
  const scopedTables = ['field_photo_checklists', 'clay_growth_draft_queues', 'rankhub_native_notes',
    'rankhub_note_history', 'ros_job_brief_revisions'];
  for (const table of scopedTables) {
    await insertFor(table, 'job_id', ids);
    await insertFor(table, 'job_id', { ...ids, projectId: projectId + 1 });
    await insertFor(table, 'job_id', { ...ids, workspaceId: workspaceId + 1 });
  }
  const { nativeNotes } = await import('../src/integrations/rankhub-notes.js');
  const write = { workspaceId, userId, method:'POST', input:{ request_id:randomUUID(), body:'Personal notebook' } };
  const privateNote = await nativeNotes(write);
  assert.equal((await purge(ids)).statusCode, 200);
  for (const table of scopedTables) {
    assert.equal(Number((await one(`SELECT COUNT(*) AS n FROM \`${table}\` WHERE job_id=?`, [ids.job])).n), 2, table);
    assert.equal(await one(`SELECT 1 FROM \`${table}\` WHERE workspace_id=? AND project_id=? AND job_id=?`, [workspaceId, projectId, ids.job]), null, table);
  }
  // A request could have passed route authorization immediately before the purge.
  await assert.rejects(nativeNotes({ ...write, projectId, jobId:ids.job }), { statusCode:404 });
  const kept = await nativeNotes({ workspaceId, userId, id:privateNote.data.id, method:'GET' });
  assert.equal(kept.data.body, 'Personal notebook');
  assert.equal(Number((await one('SELECT final_draw_cents FROM field_job_loans WHERE workspace_id=? AND project_id=? AND field_job_id=?', loanKey)).final_draw_cents), 27500);
  assert.equal((await one('SELECT status FROM va_cover_proposals WHERE workspace_id=? AND project_id=? AND job_id=?', signedKey)).status, 'signed');
});
