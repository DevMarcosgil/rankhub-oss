// test/ios.score-alert.test.js — Monday 09:00 Eastern: "Local Rank Score 40 (up 10)" to the owners/admins of each Simple
// project who turned the kind on (it is off by default), once per week; nothing when the score is unknown. Fake data.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const notes = await import('../src/crm/notifications.js');
const alert = await import('../src/simple/score-alert.js');

before(() => assert.ok(ok, 'test database must be available'));
after(async () => { notes.setNotificationMailer(null); await closePool(); });
beforeEach(async () => { await resetTables(); notes.setNotificationMailer(async () => ({ sent: true }), { configured: false }); alert.setScoreSource(null); alert.resetScoreAlertGuard(); });

test('clock helpers: ISO week and Eastern weekday/hour', () => {
  assert.equal(alert.isoWeek(new Date('2026-10-05T14:00:00Z')), '2026-W41');
  assert.equal(alert.isoWeek(new Date('2027-01-01T12:00:00Z')), '2026-W53');
  assert.deepEqual(alert.easternClock(new Date('2026-10-05T13:30:00Z')), { weekday: 'Mon', hour: 9 });
  assert.deepEqual(alert.easternClock(new Date('2026-10-05T12:59:00Z')), { weekday: 'Mon', hour: 8 });
});

async function setup() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS score' });
  const a = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Roofing', 'a.example'])).insertId;
  const b = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'New site', 'b.example'])).insertId;
  const c = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Not simple', 'c.example'])).insertId;
  for (const p of [a, b]) await q("INSERT INTO simple_profiles (project_id, services, towns, rivals) VALUES (?, '[]', '[]', '[]')", [p]);
  alert.setScoreSource(async (projectId, { weeksBack }) => {
    if (projectId === a) return weeksBack ? { score: 30, top3: 3, checked: 10 } : { score: 40, top3: 4, checked: 10 };
    return { score: null, top3: 0, checked: 0 };
  });
  return { workspaceId, userId, a, b, c };
}

test('Monday 09:00 Eastern: one alert per Simple project per week, with the change; unknown score sends nothing', async () => {
  const { workspaceId, userId, a, c } = await setup();
  await notes.savePrefs({ workspaceId, userId }, { prefs_push: '1', in_app_rank_score: '1', push_rank_score: '1' });
  const sunday = await alert.weeklyScoreAlerts({ now: new Date('2026-10-04T15:00:00Z') });
  assert.equal(sunday.notified, 0);
  const mon = await alert.weeklyScoreAlerts({ now: new Date('2026-10-05T13:05:00Z') });
  assert.equal(mon.notified, 1);
  const again = await alert.weeklyScoreAlerts({ now: new Date('2026-10-05T18:00:00Z') });
  assert.equal(again.notified, 0);
  alert.resetScoreAlertGuard(); // a restarted process: the per-URL dedupe alone must still hold
  assert.equal((await alert.weeklyScoreAlerts({ now: new Date('2026-10-05T19:00:00Z') })).notified, 0);
  const rows = await q("SELECT user_id, title, body, url FROM crm_notifications WHERE kind = 'rank_score'");
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].user_id), userId);
  assert.equal(rows[0].title, 'Local Rank Score 40 (up 10)');
  assert.equal(rows[0].body, '4 of 10 checked searches are in the top 3.');
  assert.equal(rows[0].url, `/seo/dashboard?project=${a}&week=2026-W41`);
  assert.ok(c);
});

test('off by default: nobody ticked the kind, so a Monday sends nothing and reads no rank data', async () => {
  const { workspaceId } = await setup();
  let reads = 0;
  alert.setScoreSource(async () => { reads++; return { score: 50, top3: 5, checked: 10 }; });
  const mon = await alert.weeklyScoreAlerts({ now: new Date('2026-10-05T13:05:00Z') });
  assert.equal(mon.notified, 0);
  assert.equal(reads, 0);
  assert.equal(Number((await q("SELECT COUNT(*) AS n FROM crm_notifications WHERE workspace_id = ?", [workspaceId]))[0].n), 0);
});
