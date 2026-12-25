// test/field.dashboard.test.js — /field/dashboard: activity by user/day, photos per job, jobs with no photos in 7 days,
// checklist progress (lane 3). Every figure is checked against rows the test inserted.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const photos = await import('../src/field/photos.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
async function tenant(email = 'a@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'brand.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  return { scope, b, pid: p.insertId };
}
const add = (scope, o = {}) => photos.insertPhoto(scope, { client_uuid: crypto.randomUUID(), thumb: JPEG, created_by: scope.userId, ...o });

test('dashboard: totals, photos per job, stale jobs and checklist progress match the data', async () => {
  const t = await tenant();
  const busy = await field.createJobTx(t.scope, { customer_name: 'Busy Customer' });
  const quiet = await field.createJobTx(t.scope, { customer_name: 'Quiet Customer' });
  await add(t.scope, { job_id: busy.id });
  await add(t.scope, { job_id: busy.id });
  await add(t.scope, { job_id: busy.id, kind: 'video' });
  await field.addChecklistToJob(t.scope, { job_id: busy.id, name: 'Close-out', item_text: ['One', 'Two'] });
  const r = await t.b.get(`/field/dashboard?project=${t.pid}`);
  assert.equal(r.statusCode, 200);
  const vm = (await t.b.get(`/field/dashboard?project=${t.pid}&format=json`)).json();
  const kp = Object.fromEntries(vm.kpis.map(k => [k.label, k.value]));
  assert.equal(kp['Photos (14 days)'], 2);
  assert.equal(kp['Videos (14 days)'], 1);
  assert.equal(kp['Jobs with no photos in 7 days'], 1);
  const d = vm.extra.dash;
  assert.equal(d.per_job[0].job_code, busy.job_code);
  assert.equal(d.per_job[0].photos, 3);
  assert.deepEqual(d.stale.map(j => j.job_code), [quiet.job_code]);
  assert.equal(d.days.length, 14);
  assert.equal(d.by_user.length, 1);
  assert.equal(d.by_user[0].photos, 2);
  assert.equal(d.checklists.length, 1);
  assert.equal(d.checklists[0].job_code, busy.job_code);
  assert.equal(d.checklists[0].label, '0/2');
  assert.ok(vm.charts.length === 1 && vm.charts[0].labels.length === 14);
  assert.match(r.body, /id="dash-stale"/);
  assert.match(r.body, /id="dash-perjob"/);
});

test('dashboard: a job whose only photo is old shows as stale; a trashed photo does not count', async () => {
  const t = await tenant();
  const old = await field.createJobTx(t.scope, { customer_name: 'Old Photo' });
  const trashed = await field.createJobTx(t.scope, { customer_name: 'Trashed Photo' });
  const p = await add(t.scope, { job_id: old.id });
  await q('UPDATE field_photos SET created_at=DATE_SUB(NOW(), INTERVAL 10 DAY) WHERE id=?', [p.id]);
  const tp = await add(t.scope, { job_id: trashed.id });
  await photos.trashPhoto(t.scope, { id: tp.id });
  const d = (await t.b.get(`/field/dashboard?project=${t.pid}&format=json`)).json().extra.dash;
  assert.deepEqual(d.stale.map(j => j.job_code).sort(), [old.job_code, trashed.job_code].sort());
  assert.equal(d.per_job.find(j => j.job_code === trashed.job_code), undefined);
});

test('dashboard: empty workspace renders without numbers invented', async () => {
  const t = await tenant();
  const r = await t.b.get(`/field/dashboard?project=${t.pid}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /No activity yet/);
  const kp = Object.fromEntries((await t.b.get(`/field/dashboard?project=${t.pid}&format=json`)).json().kpis.map(k => [k.label, k.value]));
  assert.equal(kp['Photos (14 days)'], 0);
});

test('dashboard: a photo taken at 23:30 ET counts on that Eastern day, not the next UTC day', async () => {
  const t = await tenant();
  const j = await field.createJobTx(t.scope, { customer_name: 'Late Shot' });
  const day = field.businessDay(new Date(Date.now() - 3 * 86400000)).date; // ET day three days back
  const [y, m, d] = day.split('-').map(Number);
  // 23:30 ET is 03:30 UTC next day in EDT (UTC-4) and 04:30 in EST; pick the EDT/EST offset from the day itself.
  const probe = new Date(Date.UTC(y, m - 1, d, 12));
  const offsetH = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(probe)) - 12;
  const takenAt = new Date(Date.UTC(y, m - 1, d, 23 - offsetH, 30));
  await add(t.scope, { job_id: j.id, taken_at: takenAt });
  const dash = (await t.b.get(`/field/dashboard?project=${t.pid}&format=json`)).json().extra.dash;
  const row = dash.days.find(x => x.day === day);
  assert.equal(row.photos, 1, `expected the ET day ${day}`);
  assert.equal(dash.days.filter(x => x.photos).length, 1);
});
