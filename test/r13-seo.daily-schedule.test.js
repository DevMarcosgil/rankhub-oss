// r13-seo item 8 (Semrush #96 P3): report schedules gain a daily cadence. Saving it (POST only) re-queues the
// report_email job one day out; the job re-queues itself daily; nothing is sent without SMTP and a recipient.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { tenant, member } = await import('./r13-seo.fixture.js');
const { nextRunFor, SCHEDULE_CADENCES } = await import('../src/tools/reports.js');
const reportJob = await import('../src/jobs/report_email.js');
const { tick } = await import('../src/jobs.js');

let app;
before(async () => { assert.ok(ok, 'test DB required'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

test('pure: daily is +1 day; the cadence list has none/daily/weekly/monthly/quarterly', () => {
  const from = new Date('2026-10-06T08:00:00Z');
  assert.equal(nextRunFor('daily', from).toISOString(), '2026-10-07T08:00:00.000Z');
  assert.equal(nextRunFor('weekly', from).toISOString(), '2026-10-13T08:00:00.000Z');
  assert.equal(nextRunFor('none', from), null);
  assert.deepEqual(SCHEDULE_CADENCES, ['none', 'daily', 'weekly', 'monthly', 'quarterly']);
});

test('daily cadence saved from the Schedules page (POST only) queues the next send a day out and re-queues daily', async () => {
  const t = await tenant(app, 'daily@example.com');
  const r = await q('INSERT INTO reports (workspace_id, project_id, name, widgets, share_token, schedule, recipient) VALUES (?, ?, "CRR daily", "[]", ?, "none", NULL)', [t.workspaceId, t.projectId, 'a'.repeat(32)]);
  const page = await t.b.get('/reports/schedules');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /<option value="daily"/, 'the schedule menu offers daily');
  // GET with the fields changes nothing.
  await t.b.get(`/reports/schedules?action=cadence&report_id=${r.insertId}&schedule=daily`);
  assert.equal((await one('SELECT schedule FROM reports')).schedule, 'none');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs')).n), 0);
  // A member cannot change a schedule (sending is a publish action).
  const m = await member(app, t, 'daily-member@example.com', 'member');
  assert.equal((await m.b.post('/reports/schedules', { action: 'cadence', report_id: r.insertId, schedule: 'daily', recipient: 'x@example.com' })).statusCode, 403);
  const saved = await t.b.post('/reports/schedules?format=json', { action: 'cadence', report_id: r.insertId, schedule: 'daily', recipient: 'owner@example.com' });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.match(JSON.parse(saved.body).flash, /scheduled daily/);
  assert.equal((await one('SELECT schedule, recipient FROM reports')).schedule, 'daily');
  const job = await one('SELECT state, run_after FROM jobs WHERE type = "report_email"');
  const ahead = new Date(job.run_after).getTime() - Date.now();
  assert.ok(ahead > 23 * 3600000 && ahead < 25 * 3600000, `next send about a day out (${ahead} ms)`);
  // Without SMTP the job records why and re-queues itself one day later (nothing faked, nothing sent).
  reportJob.deps.mail = { isConfigured: () => false, sendMail: async () => { throw new Error('must not send'); } };
  try {
    await q('UPDATE jobs SET run_after = NOW() WHERE type = "report_email"');
    await tick();
  } finally { reportJob.deps.mail = undefined; }
  const after = await one('SELECT state, payload, run_after FROM jobs WHERE type = "report_email"');
  assert.equal(after.state, 'queued');
  assert.match(JSON.stringify(after.payload), /needs SMTP/);
  const next = new Date(after.run_after).getTime() - Date.now();
  assert.ok(next > 23 * 3600000 && next < 25 * 3600000, 'daily re-queue');
  // Back to none removes the queued send.
  await t.b.post('/reports/schedules', { action: 'cadence', report_id: r.insertId, schedule: 'none' });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs WHERE type = "report_email" AND state = "queued"')).n), 0);
  // Another workspace's report is not found.
  const o = await tenant(app, 'daily-other@example.com');
  const res = JSON.parse((await o.b.post('/reports/schedules?format=json', { action: 'cadence', report_id: r.insertId, schedule: 'daily' })).body);
  assert.match(res.flash, /not found/);
});
