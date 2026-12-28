// G-10 Capacity-aware dispatch & booking (db): profiles persist per crew, booked minutes come
// from the crew's scheduled work orders (the same rows the dispatch calendar reads), and the
// ranking/slot surfaces combine the two. Fixtures are example data only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const cap = await import('../src/field/dispatch-capacity.js');

before(() => { assert.ok(ok, 'test database must be available'); });
beforeEach(async () => { await resetTables(); });
after(async () => { await closePool(); });

async function setup(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Book', `${email.split('@')[0]}.example`])).insertId);
  return { workspaceId, projectId, userId };
}
const crew = (s, name) => q('INSERT INTO field_crews (workspace_id, project_id, name) VALUES (?,?,?)', [s.workspaceId, s.projectId, name]).then(r => Number(r.insertId));
const workOrder = (s, jobId, crewId, start, end, status = 'sent') =>
  q('INSERT INTO field_work_orders (workspace_id, project_id, job_id, crew_id, title, scheduled_start, scheduled_end, status) VALUES (?,?,?,?,?,?,?,?)',
    [s.workspaceId, s.projectId, jobId, crewId, 'Fixture work', start, end, status]).then(r => Number(r.insertId));
const job = (s, over = {}) => q('INSERT INTO field_jobs (workspace_id, project_id, job_code, type, description, price_cents, lat, lng, estimated_minutes, date_build_start) VALUES (?,?,?,?,?,?,?,?,?,?)',
  [s.workspaceId, s.projectId, over.code || '26-10-Cap', over.type || 'TPO repair', over.description || 'leak repair', over.price ?? 2_000_000, over.lat ?? 38.0, over.lng ?? -84.5, over.minutes ?? 240, over.date || '2026-12-29']).then(r => Number(r.insertId));

test('saveProfile persists skills/base/capacity and listTechs reads them back; a crew without a profile keeps defaults', async () => {
  const s = await setup('cap-profile@example.com');
  const a = await crew(s, 'Alpha Crew');
  await crew(s, 'Bravo Crew');
  const saved = await cap.saveProfile(s, { crew_id: a, skills: 'TPO, Repair', home_label: 'North yard', home_lat: '38.0', home_lng: '-84.5', daily_capacity_minutes: 600 });
  assert.deepEqual(saved.skills, ['tpo', 'repair']);
  assert.equal(saved.daily_capacity_minutes, 600);
  assert.equal(saved.home_lat, 38);
  const techs = await cap.listTechs(s);
  assert.equal(techs.length, 2);
  const bravo = techs.find(t => t.name === 'Bravo Crew');
  assert.equal(bravo.has_profile, false);
  assert.equal(bravo.daily_capacity_minutes, 480);
  assert.equal(bravo.active, true);
  // Saving again updates the same row (idempotent upsert).
  await cap.saveProfile(s, { crew_id: a, skills: 'tpo', daily_capacity_minutes: 480 });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_dispatch_profiles WHERE workspace_id=?', [s.workspaceId])).n), 1);
});

test('saveProfile validates crew, capacity and coordinate pairs', async () => {
  const s = await setup('cap-valid@example.com');
  const a = await crew(s, 'Alpha Crew');
  await assert.rejects(() => cap.saveProfile(s, { crew_id: 99999, skills: 'tpo' }), /Crew not found/);
  await assert.rejects(() => cap.saveProfile(s, { crew_id: a, daily_capacity_minutes: 10 }), /between 30 and 1440/);
  await assert.rejects(() => cap.saveProfile(s, { crew_id: a, home_lat: '38' }), /both home latitude and longitude/);
});

test('loadBookedMinutes counts scheduled work orders per crew per ET day, skipping canceled and crewless', async () => {
  const s = await setup('cap-loads@example.com');
  const a = await crew(s, 'Alpha Crew');
  const j = await job(s);
  await workOrder(s, j, a, '2026-12-29 13:00:00', '2026-12-29 17:00:00'); // 240 min, 08:00 ET
  await workOrder(s, j, a, '2026-12-29 18:00:00', '2026-12-29 19:00:00', 'canceled'); // skipped
  await workOrder(s, j, null, '2026-12-29 13:00:00', '2026-12-29 15:00:00'); // crewless: holds nobody
  await workOrder(s, j, a, '2026-12-30 13:00:00', null); // no end → default duration, next day
  const loads = await cap.loadBookedMinutes(s, { from: '2026-12-29', to: '2026-12-31' });
  assert.equal(loads[`${a}:2026-12-29`], 240);
  assert.equal(loads[`${a}:2026-12-30`], cap.DEFAULT_DURATION_MINUTES);
});

test('rankForJob ranks the skilled near crew first with reasons, and capacitySlots refuses a full day', async () => {
  const s = await setup('cap-rank@example.com');
  const alpha = await crew(s, 'Alpha Crew');
  const bravo = await crew(s, 'Bravo Crew');
  await cap.saveProfile(s, { crew_id: alpha, skills: 'tpo, repair', home_lat: 38.0, home_lng: -84.5, daily_capacity_minutes: 480 });
  await cap.saveProfile(s, { crew_id: bravo, skills: 'gutters', home_lat: 39.5, home_lng: -86.0, daily_capacity_minutes: 480 });
  const j = await job(s);
  const out = await cap.rankForJob(s, await one('SELECT * FROM field_jobs WHERE id=?', [j]));
  assert.equal(out.date, '2026-12-29');
  assert.deepEqual(out.job.required_skills, ['tpo', 'repair']);
  assert.equal(out.ranked[0].crew_id, alpha);
  assert.equal(out.ranked[0].rank, 1);
  assert.ok(out.ranked[0].reasons.length >= 4);
  // Fill Alpha's whole day and half of Bravo's: the slot is still offered (Bravo), then fill
  // Bravo too and the day is refused with a reason.
  await workOrder(s, j, alpha, '2026-12-29 12:00:00', '2026-12-29 20:00:00');
  let slots = await cap.capacitySlots(s, { from: '2026-12-29', days: 1, duration_minutes: 240, required_skills: ['tpo', 'repair'] });
  assert.equal(slots.slots[0].offered, true);
  assert.equal(slots.slots[0].crew_id, bravo);
  await workOrder(s, j, bravo, '2026-12-29 12:00:00', '2026-12-29 20:00:00');
  slots = await cap.capacitySlots(s, { from: '2026-12-29', days: 1, duration_minutes: 240, required_skills: ['tpo', 'repair'] });
  assert.equal(slots.slots[0].offered, false);
  assert.match(slots.slots[0].reasons[0], /Not offered/);
  const day = await cap.dayCapacity(s, '2026-12-29');
  assert.equal(day.crews_with_capacity, 0);
  assert.equal(day.configured, true);
});

test('profiles and loads are scoped: another workspace sees none of it', async () => {
  const s1 = await setup('cap-scope1@example.com');
  const s2 = await setup('cap-scope2@example.com');
  const a = await crew(s1, 'Alpha Crew');
  await cap.saveProfile(s1, { crew_id: a, skills: 'tpo', daily_capacity_minutes: 600 });
  assert.equal((await cap.listTechs(s2)).length, 0);
  assert.equal((await cap.dayCapacity(s2, '2026-12-29')).configured, false);
});
