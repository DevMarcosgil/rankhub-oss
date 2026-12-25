// test/realty-field-turnovers.test.js — realty field RF4 (spec "Tests", realty-field-turnovers, the manual open): staff
// open a turnover from the unit page, which makes a Turn job on the Turn board; the card's moves carry the turnover and
// the unit status; Ready is refused for a role the board does not allow; deductions keep their photos. The notice-to-
// turnover hook lands with RF5. Every name, address and email is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const crm = await import('../src/crm/store.js');
const team = await import('../src/field/team.js');
const store = await import('../src/field/store.js');
const boards = await import('../src/field/boards.js');
const photos = await import('../src/field/photos.js');
const pm = await import('../src/pm/properties.js');
const seeds = await import('../src/pm/seeds.js');
const ins = await import('../src/pm/inspections.js');
const tv = await import('../src/pm/turnovers.js');
const ls = await import('../src/pm/leases.js'); // realty field RF5: notice opens the turnover

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email = 'pm-turn@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  await setWorkspaceApps(workspaceId, ['pm'], { source: 'owner' }); // Property Management is its own app (2026-10-12)
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Rentals', `rentals-${email.split('@')[0]}.example`])).insertId;
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
async function member(t, email, permissions) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'Pat Example', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  return { userId: u.insertId, roleId: role.id, scope: () => ({ workspaceId: t.workspaceId, projectId: t.projectId, userId: u.insertId }), b: createBrowser(app, { cookie: `rh_session=${session(u.insertId, t.workspaceId)}` }) };
}
const contact = (t, name) => crm.createContactTx(t.scope, { name, email: `${name.toLowerCase().replace(/\s+/g, '.')}@example.com` });
async function duplex(t, { seed = true } = {}) {
  if (seed) await seeds.seedPropertyManagement(t.scope);
  const p = await pm.createProperty(t.scope, { name: 'Sample Duplex', unit_labels: 'A\nB', address_line1: '40 Sample Ct', city: 'Richmond', state: 'KY' });
  const owner = await contact(t, 'Olive Owner');
  await pm.addOwner(t.scope, { property_id: p.id, contact_id: owner.id, pct: '100' });
  return { p, owner, units: (await pm.readProperty(t.scope, p.id)).units };
}
const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const photo = async (t, jobId, itemId, stage) => (await photos.insertPhoto(t.scope, { client_uuid: crypto.randomUUID(), job_id: jobId, checklist_item_id: itemId || undefined, stage, caption: `Sample ${stage}`, thumb: JPEG, mime: 'image/jpeg', taken_at: '2026-10-01T15:00:00Z' })).id;
const day = (v) => store.fmtDate(v);
const unitStatus = async (id) => (await one('SELECT status FROM pm_units WHERE id=?', [id])).status;
const turnState = (id) => one('SELECT t.status, t.ready_at, j.status AS job_status FROM pm_turnovers t JOIN field_jobs j ON j.id=t.job_id WHERE t.id=?', [id]);

test('statuses and labels match the Turn board the setup seeds; the unit status each one sets is a unit status; labels map back case-insensitively', () => {
  assert.deepEqual(tv.TURN_STATUSES, ['notice', 'vacant', 'make_ready', 'ready', 'leased']);
  const board = seeds.PM_BOARDS.find((b) => b.name === 'Turn').statuses.map((s) => s[0]);
  assert.deepEqual(tv.TURN_STATUSES.map((k) => tv.TURN_LABELS[k]), board, 'one label per Turn board status, in board order');
  assert.deepEqual(tv.UNIT_STATUS_OF, { notice: 'notice', vacant: 'turn', make_ready: 'turn', ready: 'vacant', leased: 'occupied' });
  for (const v of Object.values(tv.UNIT_STATUS_OF)) assert.ok(pm.UNIT_STATUSES.includes(v), v);
  assert.deepEqual(tv.OPEN_TURN, ['notice', 'vacant', 'make_ready', 'ready']);
  assert.equal(tv.turnStatusOfLabel('Make-ready'), 'make_ready');
  assert.equal(tv.turnStatusOfLabel(' ready '), 'ready');
  assert.equal(tv.turnStatusOfLabel('Canceled'), null);
  assert.equal(tv.turnStatusOfLabel(null), null);
});

test('open by hand: a Turn job on the Turn board in Notice, the unit on notice; one open turnover per unit; dates checked; no Turn board or no owner is refused', async () => {
  const t = await tenant();
  const { p, units } = await duplex(t);
  const a = await tv.openTurnover(t.scope, { unit_id: units[0].id, move_out_on: '2026-10-31', target_ready_on: '2026-11-14' });
  assert.deepEqual([a.status, a.unit_status, a.move_out_on, a.target_ready_on], ['notice', 'notice', '2026-10-31', '2026-11-14']);
  const job = await one('SELECT j.type, j.status, j.property_id, j.unit_id, w.name AS board FROM field_jobs j JOIN field_workflows w ON w.id=j.workflow_id WHERE j.id=?', [a.job_id]);
  assert.deepEqual([job.type, job.status, job.board, Number(job.property_id), Number(job.unit_id)], ['Turn', 'Notice', 'Turn', p.id, units[0].id]);
  assert.equal(await unitStatus(units[0].id), 'notice');
  const row = await one('SELECT move_out_on, target_ready_on, lease_id, ready_at, status FROM pm_turnovers WHERE id=?', [a.id]);
  assert.deepEqual([day(row.move_out_on), day(row.target_ready_on), Number(row.lease_id), row.ready_at, row.status], ['2026-10-31', '2026-11-14', 0, null, 'notice']);
  await assert.rejects(tv.openTurnover(t.scope, { unit_id: units[0].id, move_out_on: '2026-12-31' }), { statusCode: 409, message: /already has an open turnover/ });
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_jobs WHERE project_id=? AND type='Turn'", [t.projectId])).n), 1, 'no second Turn job');
  await assert.rejects(tv.openTurnover(t.scope, { unit_id: units[1].id, move_out_on: '2026-10-31', target_ready_on: '2026-10-30' }), { statusCode: 400, message: /before the move-out/ });
  await assert.rejects(tv.openTurnover(t.scope, { unit_id: units[1].id }), { statusCode: 400, message: /Move-out date is required/ });
  const u = await tv.updateTurnover(t.scope, { turnover_id: a.id, target_ready_on: '2026-11-20' });
  assert.deepEqual([u.move_out_on, u.target_ready_on], ['2026-10-31', '2026-11-20']);
  await assert.rejects(tv.updateTurnover(t.scope, { turnover_id: a.id, target_ready_on: '2026-10-01' }), { statusCode: 400 });
  await assert.rejects(tv.updateTurnover(t.scope, { turnover_id: a.id, target_ready_on: '2026-11-21', revision: '1' }), { statusCode: 409 }, 'a stale revision');
  const lot = await pm.createProperty(t.scope, { name: 'Sample Lot' });
  const lu = (await pm.readProperty(t.scope, lot.id)).units[0];
  await assert.rejects(tv.openTurnover(t.scope, { unit_id: lu.id, move_out_on: '2026-10-31' }), { statusCode: 400, message: /Add an owner/ });
  const t2 = await tenant('pm-turn-2@example.com');
  const d2 = await duplex(t2, { seed: false });
  await assert.rejects(tv.openTurnover(t2.scope, { unit_id: d2.units[0].id, move_out_on: '2026-10-31' }), { statusCode: 409, message: /no Turn board/ });
  const listed = await member(t, 'listed-turn@example.com', ['properties.view', 'properties.edit', 'jobs.view', 'jobs.edit', 'properties.assigned_only']);
  await assert.rejects(tv.openTurnover(listed.scope(), { unit_id: units[1].id, move_out_on: '2026-10-31' }), { statusCode: 404, message: 'Unit not found' });
  await assert.rejects(tv.readTurnover(listed.scope(), a.id), { statusCode: 404, message: 'Turnover not found' });
  assert.deepEqual((await tv.listTurnovers(t.scope)).map((r) => [r.id, r.status_label, r.deductions, r.deductions_total_cents]), [[a.id, 'Notice', 0, 0]]);
});

test('moves: the turnover follows its Turn card both ways; the unit status follows; Ready stamps ready_at; a non-Turn label changes nothing; Leased ends it and a new one may open', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const a = await tv.openTurnover(t.scope, { unit_id: units[0].id, move_out_on: '2026-10-31' });
  await tv.setTurnoverStatus(t.scope, { turnover_id: a.id, status: 'vacant' });
  let s = await turnState(a.id);
  assert.deepEqual([s.status, s.job_status, await unitStatus(units[0].id)], ['vacant', 'Vacant', 'turn']);
  await store.moveJob(t.scope, { job_id: a.job_id, status: 'Canceled', expected_status: 'Vacant' }); // a hidden built-in: still a valid target
  s = await turnState(a.id);
  assert.deepEqual([s.status, s.job_status, await unitStatus(units[0].id)], ['vacant', 'Canceled', 'turn'], 'a label outside the five moves nothing');
  await tv.setTurnoverStatus(t.scope, { turnover_id: a.id, status: 'ready' });
  s = await turnState(a.id);
  assert.deepEqual([s.status, s.job_status, await unitStatus(units[0].id)], ['ready', 'Ready', 'vacant']);
  assert.ok(s.ready_at, 'Ready stamps ready_at');
  await store.moveJob(t.scope, { job_id: a.job_id, status: 'Make-ready', expected_status: 'Ready' });
  s = await turnState(a.id);
  assert.deepEqual([s.status, s.ready_at, await unitStatus(units[0].id)], ['make_ready', null, 'turn'], 'a board move moves the turnover');
  await assert.rejects(tv.setTurnoverStatus(t.scope, { turnover_id: a.id, status: 'ready', expected_status: 'vacant' }), { statusCode: 409 });
  await assert.rejects(tv.setTurnoverStatus(t.scope, { turnover_id: a.id, status: 'gone' }), { statusCode: 400 });
  await tv.setTurnoverStatus(t.scope, { turnover_id: a.id, status: 'ready' });
  await tv.setTurnoverStatus(t.scope, { turnover_id: a.id, status: 'leased' });
  s = await turnState(a.id);
  assert.deepEqual([s.status, s.job_status, await unitStatus(units[0].id)], ['leased', 'Leased', 'occupied']);
  assert.ok(s.ready_at, 'Leased keeps the ready time');
  assert.deepEqual(await tv.listTurnovers(t.scope), [], 'open only by default');
  assert.equal((await tv.listTurnovers(t.scope, { status: 'all' })).length, 1);
  const b = await tv.openTurnover(t.scope, { unit_id: units[0].id, move_out_on: '2027-06-30' });
  assert.notEqual(b.id, a.id);
  // A Leased turnover is closed: its old card dragged back on the board leaves it, and the unit, alone.
  for (const [label, from] of [['Ready', 'Leased'], ['Vacant', 'Ready'], ['Notice', 'Vacant']]) {
    await store.moveJob(t.scope, { job_id: a.job_id, status: label, expected_status: from });
    s = await turnState(a.id);
    assert.deepEqual([s.status, s.job_status, await unitStatus(units[0].id)], ['leased', label, 'notice'], `the old card to ${label} reopens nothing`);
  }
  assert.deepEqual((await tv.listTurnovers(t.scope)).map((x) => x.id), [b.id], 'one open turnover on the unit');
  await assert.rejects(tv.setTurnoverStatus(t.scope, { turnover_id: a.id, status: 'ready' }), { statusCode: 409, message: /leased/ });
  const said = (await q("SELECT said FROM field_log WHERE job_id=? AND kind='turn' ORDER BY id", [a.job_id])).map((x) => x.said);
  assert.ok(said.some((x) => /Turnover #\d+: Ready → Make-ready; unit status turn/.test(x)), said.join(' | '));
});

test('Ready is refused for a role the Turn board does not allow; nothing moves; an allowed role and the owner may', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const a = await tv.openTurnover(t.scope, { unit_id: units[0].id, move_out_on: '2026-10-31' });
  const lead = await member(t, 'turn-lead@example.com', ['properties.view', 'properties.edit', 'jobs.view', 'jobs.edit']);
  const crew = await member(t, 'turn-crew@example.com', ['properties.view', 'properties.edit', 'jobs.view', 'jobs.edit']);
  const ready = await one("SELECT s.id FROM field_statuses s JOIN field_workflows w ON w.id=s.workflow_id WHERE w.project_id=? AND w.name='Turn' AND s.label='Ready'", [t.projectId]);
  await boards.updateStatus(t.scope, { status_id: ready.id, allowed_roles: String(lead.roleId) });
  await tv.setTurnoverStatus(crew.scope(), { turnover_id: a.id, status: 'make_ready' });
  await assert.rejects(tv.setTurnoverStatus(crew.scope(), { turnover_id: a.id, status: 'ready' }), { statusCode: 403, message: 'Your role cannot move a job into Ready.' });
  await assert.rejects(store.moveJob(crew.scope(), { job_id: a.job_id, status: 'Ready', expected_status: 'Make-ready' }), { statusCode: 403 });
  let s = await turnState(a.id);
  assert.deepEqual([s.status, s.ready_at, s.job_status, await unitStatus(units[0].id)], ['make_ready', null, 'Make-ready', 'turn'], 'nothing moved');
  await tv.setTurnoverStatus(lead.scope(), { turnover_id: a.id, status: 'ready' });
  assert.equal((await turnState(a.id)).status, 'ready', 'the allowed role may');
  await tv.setTurnoverStatus(crew.scope(), { turnover_id: a.id, status: 'make_ready' });
  await tv.setTurnoverStatus(t.scope, { turnover_id: a.id, status: 'ready' });
  s = await turnState(a.id);
  assert.deepEqual([s.status, await unitStatus(units[0].id)], ['ready', 'vacant'], 'the workspace owner always may');
});

test('deductions keep photos: a photo on the unit, or the first photo of a move-out item; another unit\'s photo or item is 404; a trashed photo stays linked; amounts are whole cents and sum as BigInt; nothing is posted', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const a = await tv.openTurnover(t.scope, { unit_id: units[0].id, move_out_on: '2026-10-31' });
  const mo = await ins.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'move_out', performed_on: '2026-11-01' });
  const moItems = (await ins.readInspection(t.scope, mo.id)).items;
  const burn = await photo(t, mo.job_id, moItems[2].id, 'damage');
  const wall = await photo(t, a.job_id, null, 'damage');
  const d1 = await tv.addDeduction(t.scope, { turnover_id: a.id, text: 'Burn mark on the counter', amount: '125.50', inspection_item_id: moItems[2].id });
  assert.deepEqual([d1.amount_cents, d1.photo_id, d1.inspection_item_id], [12550, burn, moItems[2].id], "the item's photo is kept with the deduction");
  const d2 = await tv.addDeduction(t.scope, { turnover_id: a.id, text: 'Hole in the bedroom wall', amount: '1,200', photo_id: wall });
  const b = await tv.openTurnover(t.scope, { unit_id: units[1].id, move_out_on: '2026-10-31' });
  const other = await photo(t, b.job_id, null, 'damage');
  await assert.rejects(tv.addDeduction(t.scope, { turnover_id: a.id, text: 'Not here', amount: '5', photo_id: other }), { statusCode: 404, message: /Photo not found on this unit/ });
  const bmo = await ins.scheduleInspection(t.scope, { unit_id: units[1].id, kind: 'move_out' });
  const bItem = (await ins.readInspection(t.scope, bmo.id)).items[0];
  await assert.rejects(tv.addDeduction(t.scope, { turnover_id: a.id, text: 'Not here', amount: '5', inspection_item_id: bItem.id }), { statusCode: 404, message: /item not found on this unit/ });
  for (const bad of ['12.345', '-5', 'ten', '', '0']) await assert.rejects(tv.addDeduction(t.scope, { turnover_id: a.id, text: 'Bad amount', amount: bad }), { statusCode: 400 }, `amount ${JSON.stringify(bad)}`);
  await assert.rejects(tv.addDeduction(t.scope, { turnover_id: a.id, text: '', amount: '5' }), { statusCode: 400 });
  await photos.trashPhoto(t.scope, { id: wall });
  const r = await tv.readTurnover(t.scope, a.id);
  assert.deepEqual(r.deductions.map((d) => [d.text, d.amount_cents, d.photo_id, d.photo_trashed, d.item_text]), [
    ['Burn mark on the counter', 12550, burn, false, moItems[2].text], ['Hole in the bedroom wall', 120000, wall, true, null],
  ]);
  assert.equal(r.deductions_total_cents, 132550);
  assert.equal(r.deductions[0].thumb_url, `/api/v1/field/photos/${burn}/thumb?project=${t.projectId}`);
  assert.deepEqual([r.move_out_inspection_id, r.move_out_items.length], [mo.id, 8]);
  assert.equal((await tv.listTurnovers(t.scope)).find((x) => x.id === a.id).deductions_total_cents, 132550);
  assert.deepEqual(await tv.removeDeduction(t.scope, { deduction_id: d2.id }), { id: d2.id, turnover_id: a.id });
  assert.equal((await tv.readTurnover(t.scope, a.id)).deductions_total_cents, 12550);
  const said = (await q("SELECT said FROM field_log WHERE job_id=? AND kind='turn'", [a.job_id])).map((x) => x.said).join('\n');
  assert.match(said, /Deduction added on turnover #\d+: "Burn mark on the counter" with photo #\d+/);
  assert.match(said, /Deduction removed from turnover #\d+: "Hole in the bedroom wall"/);
  assert.doesNotMatch(said, /\$|125\.5|1,200/, 'no amount in the Job Log');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_documents WHERE workspace_id=?', [t.workspaceId])).n), 0, 'no invoice is made');
});

test('pages: the unit page opens a turnover; Turns shows the board and one turnover with its deductions; amounts need money.edit to type and money.view to see; a viewer cannot move or open', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  let r = await t.b.post(`/pm/unit?format=json&project=${t.projectId}`, { action: 'open-turnover', id: String(units[0].id), move_out_on: '2026-10-31', target_ready_on: '2026-11-14' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const a = await one('SELECT * FROM pm_turnovers WHERE unit_id=?', [units[0].id]);
  assert.ok(a, 'opened from the unit page');
  r = await t.b.get(`/pm/turns?project=${t.projectId}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Notice/);
  assert.match(r.body, /Sample Duplex/);
  assert.match(r.body, /2026-11-14/);
  r = await t.b.post(`/pm/turns?format=json&project=${t.projectId}`, { action: 'add-deduction', id: String(a.id), text: 'Carpet stain', amount: '80' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  r = await t.b.post(`/pm/turns?format=json&project=${t.projectId}`, { action: 'move', id: String(a.id), status: 'vacant', expected_status: 'notice' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.equal((await turnState(a.id)).status, 'vacant');
  const x = (await t.b.get(`/pm/turns?format=json&project=${t.projectId}&id=${a.id}`)).json();
  assert.deepEqual([x.extra.turnover.deductions_total_cents, x.extra.turnover.status, x.extra.columns.map((c) => c.status)], [8000, 'vacant', ['notice', 'vacant', 'make_ready', 'ready']]);
  assert.match((await t.b.get(`/pm/turns?project=${t.projectId}&id=${a.id}`)).body, /Carpet stain/);
  const nm = await member(t, 'no-money-turn@example.com', ['properties.view', 'properties.edit', 'jobs.view', 'jobs.edit']);
  const y = (await nm.b.get(`/pm/turns?format=json&project=${t.projectId}&id=${a.id}`)).json();
  assert.deepEqual([y.extra.turnover.deductions_total_cents, y.extra.turnover.deductions[0].amount_cents, y.extra.turnover.deductions[0].text], [null, null, 'Carpet stain']);
  assert.ok(!y.tables[0].columns.some((c) => c.key === 'deductions_total'), 'the Deductions ($) column is dropped');
  r = await nm.b.post(`/pm/turns?format=json&project=${t.projectId}`, { action: 'add-deduction', id: String(a.id), text: 'Blinds', amount: '5' });
  assert.equal(r.statusCode, 403, 'typing an amount needs money.edit');
  const v = await member(t, 'viewer-turn@example.com', ['properties.view']);
  r = await v.b.post(`/pm/turns?format=json&project=${t.projectId}`, { action: 'move', id: String(a.id), status: 'make_ready' });
  assert.equal(r.statusCode, 403);
  r = await v.b.post(`/pm/unit?format=json&project=${t.projectId}`, { action: 'open-turnover', id: String(units[1].id), move_out_on: '2026-10-31' });
  assert.equal(r.statusCode, 403);
  const unitJson = (await t.b.get(`/pm/unit?format=json&project=${t.projectId}&id=${units[0].id}`)).json();
  assert.ok(unitJson.tables.some((tb) => tb.title === 'Turnovers' && tb.rows.length === 1));
  assert.ok(unitJson.tables.some((tb) => tb.title === 'Inspections'));
  assert.equal(unitJson.extra.open_turnover.id, Number(a.id));
});

test('a Turn job carrying an open turnover cannot be archived, trashed or merged away, so the unit never gets stuck; once Leased the job may go', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const org = await import('../src/field/jobs-org.js');
  const a = await tv.openTurnover(t.scope, { unit_id: units[0].id, move_out_on: '2026-10-31' });
  await tv.setTurnoverStatus(t.scope, { turnover_id: a.id, status: 'make_ready' });
  await assert.rejects(store.archiveJob(t.scope, { job_id: a.job_id }), { statusCode: 409, message: new RegExp(`open turnover #${a.id}`) });
  await assert.rejects(org.trashJob(t.scope, { job_id: a.job_id }), { statusCode: 409, message: new RegExp(`open turnover #${a.id}`) });
  const b = await tv.openTurnover(t.scope, { unit_id: units[1].id, move_out_on: '2026-10-31' });
  await assert.rejects(org.mergeJobs(t.scope, { job_id: b.job_id, merge_job_id: a.job_id }), { statusCode: 409, message: new RegExp(`open turnover #${a.id}`) });
  const j = await one('SELECT archived_at, deleted_at FROM field_jobs WHERE id=?', [a.job_id]);
  assert.deepEqual([j.archived_at, j.deleted_at], [null, null], 'the job stays live');
  await tv.setTurnoverStatus(t.scope, { turnover_id: a.id, status: 'ready' });
  await tv.setTurnoverStatus(t.scope, { turnover_id: a.id, status: 'leased' });
  assert.equal((await turnState(a.id)).status, 'leased', 'the turnover still moves to Leased');
  await store.archiveJob(t.scope, { job_id: a.job_id });
  const c = await tv.openTurnover(t.scope, { unit_id: units[0].id, move_out_on: '2027-06-30' });
  assert.equal(c.status, 'notice', 'the unit opens its next turnover');
  await org.trashJob(t.scope, { job_id: a.job_id });
  assert.ok((await one('SELECT deleted_at FROM field_jobs WHERE id=?', [a.job_id])).deleted_at, 'a closed Turn job may go to the trash');
});

test('the five Turn board statuses keep their names and stay on the board: a rename or removal is refused, so the card keeps carrying the turnover; color and roles still change', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const a = await tv.openTurnover(t.scope, { unit_id: units[0].id, move_out_on: '2026-10-31' });
  const st = await q("SELECT s.id, s.label FROM field_statuses s JOIN field_workflows w ON w.id=s.workflow_id WHERE w.project_id=? AND w.name='Turn' AND s.archived_at IS NULL", [t.projectId]);
  const mk = st.find((s) => s.label === 'Make-ready');
  await assert.rejects(boards.updateStatus(t.scope, { status_id: mk.id, label: 'Make ready' }), { statusCode: 409, message: /Turn board/ });
  await assert.rejects(boards.removeStatus(t.scope, { status_id: mk.id }), { statusCode: 409, message: /Turn board/ });
  const done = await boards.updateStatus(t.scope, { status_id: mk.id, color: '#123456' });
  assert.equal(done.label, 'Make-ready', 'a recolor keeps the name');
  await tv.setTurnoverStatus(t.scope, { turnover_id: a.id, status: 'make_ready' });
  const s = await turnState(a.id);
  assert.deepEqual([s.status, s.job_status, await unitStatus(units[0].id)], ['make_ready', 'Make-ready', 'turn']);
  const extra = await boards.addStatus(t.scope, { workflow_id: (await one("SELECT id FROM field_workflows WHERE project_id=? AND name='Turn'", [t.projectId])).id, label: 'On hold', kind: 'won', journey_step: 'in_progress' });
  const renamed = await boards.updateStatus(t.scope, { status_id: extra.id, label: 'Paused' });
  assert.equal(renamed.label, 'Paused', 'a status of its own on the Turn board still renames');
  await boards.removeStatus(t.scope, { status_id: extra.id });
});

test('a Turn job carrying an open turnover stays on the Turn board: moving it to another workflow is refused, so an ungated Ready elsewhere cannot skip the board gate', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const a = await tv.openTurnover(t.scope, { unit_id: units[0].id, move_out_on: '2026-10-31' });
  const lead = await member(t, 'wf-lead@example.com', ['properties.view', 'properties.edit', 'jobs.view', 'jobs.edit']);
  const crew = await member(t, 'wf-crew@example.com', ['properties.view', 'properties.edit', 'jobs.view', 'jobs.edit']);
  const ready = await one("SELECT s.id FROM field_statuses s JOIN field_workflows w ON w.id=s.workflow_id WHERE w.project_id=? AND w.name='Turn' AND s.label='Ready'", [t.projectId]);
  await boards.updateStatus(t.scope, { status_id: ready.id, allowed_roles: String(lead.roleId) });
  await tv.setTurnoverStatus(crew.scope(), { turnover_id: a.id, status: 'make_ready' });
  const other = await boards.createWorkflow(t.scope, { name: 'Side board', job_type: 'Repair' });
  await boards.addStatus(t.scope, { workflow_id: other.id, label: 'Ready', kind: 'won', journey_step: 'done' });
  const job = await one('SELECT revision FROM field_jobs WHERE id=?', [a.job_id]);
  await assert.rejects(store.updateJob(crew.scope(), { job_id: a.job_id, revision: job.revision, workflow_id: String(other.id), status: 'Ready' }), { statusCode: 409, message: new RegExp(`open turnover #${a.id}`) });
  await assert.rejects(store.updateJob(t.scope, { job_id: a.job_id, revision: job.revision, workflow_id: String(other.id), status: 'Completed' }), { statusCode: 409 }, 'not even the owner moves it off the Turn board');
  const s = await turnState(a.id);
  assert.deepEqual([s.status, s.ready_at, s.job_status, await unitStatus(units[0].id)], ['make_ready', null, 'Make-ready', 'turn'], 'nothing moved');
  // A job on another board never moves a turnover, even one whose job was put there before this rule.
  await q('UPDATE field_jobs SET workflow_id=? WHERE id=?', [other.id, a.job_id]);
  const r2 = await one('SELECT revision FROM field_jobs WHERE id=?', [a.job_id]);
  await store.updateJob(crew.scope(), { job_id: a.job_id, revision: r2.revision, status: 'Ready' });
  const s2 = await turnState(a.id);
  assert.deepEqual([s2.status, s2.ready_at, await unitStatus(units[0].id)], ['make_ready', null, 'turn'], 'an ungated Ready on another board leaves the turnover alone');
});

test("deductions cite this turnover's own move-out: the previous tenancy's move-out and a move-in or periodic item are refused, and the form does not offer the old move-out", async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const u = units[0].id;
  const first = await tv.openTurnover(t.scope, { unit_id: u, move_out_on: '2025-06-30' });
  const oldMo = await ins.scheduleInspection(t.scope, { unit_id: u, kind: 'move_out', performed_on: '2025-07-01' });
  const oldItem = (await ins.readInspection(t.scope, oldMo.id)).items[2];
  const oldPic = await photo(t, oldMo.job_id, oldItem.id, 'damage');
  const mi = await ins.scheduleInspection(t.scope, { unit_id: u, kind: 'move_in', performed_on: '2025-08-01' });
  const miItem = (await ins.readInspection(t.scope, mi.id)).items[5];
  await photo(t, mi.job_id, miItem.id, 'damage');
  const d0 = await tv.addDeduction(t.scope, { turnover_id: first.id, text: 'Burn mark', amount: '40', inspection_item_id: oldItem.id });
  assert.equal(d0.photo_id, oldPic, 'the first turnover cites its own move-out item');
  await assert.rejects(tv.addDeduction(t.scope, { turnover_id: first.id, text: 'Move-in wear', amount: '5', inspection_item_id: miItem.id }), { statusCode: 404, message: /item not found on this unit/ }, 'a move-in item is not move-out evidence');
  for (const s of ['vacant', 'make_ready', 'ready', 'leased']) await tv.setTurnoverStatus(t.scope, { turnover_id: first.id, status: s });
  const second = await tv.openTurnover(t.scope, { unit_id: u, move_out_on: '2026-06-30' });
  let r = await tv.readTurnover(t.scope, second.id);
  assert.deepEqual([r.move_out_inspection_id, r.move_out_items], [null, []], "the previous tenancy's move-out is not offered");
  await assert.rejects(tv.addDeduction(t.scope, { turnover_id: second.id, text: 'Old burn', amount: '40', inspection_item_id: oldItem.id }), { statusCode: 404, message: /item not found on this unit/ });
  const newMo = await ins.scheduleInspection(t.scope, { unit_id: u, kind: 'move_out', performed_on: '2026-07-02' });
  r = await tv.readTurnover(t.scope, second.id);
  assert.equal(r.move_out_inspection_id, newMo.id, "the second turnover offers its own move-out");
  const newItem = (await ins.readInspection(t.scope, newMo.id)).items[2];
  const d = await tv.addDeduction(t.scope, { turnover_id: second.id, text: 'New burn', amount: '40', inspection_item_id: newItem.id });
  assert.equal(d.inspection_item_id, newItem.id);
  assert.equal((await tv.readTurnover(t.scope, first.id)).move_out_inspection_id, oldMo.id, 'the first turnover keeps its own move-out');
});

test('notice: a lease moved to notice opens the unit turnover with the lease on it and a Turn job in Notice; a turnover opened by hand is taken over; an end date passing does it too, once', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const rita = await contact(t, 'Rita Renter');
  const live = async (unit, extra = {}) => {
    const l = await ls.createLease(t.scope, { unit_id: unit.id, tenant_contact_id: rita.id, start_on: '2026-01-01', end_on: '2026-12-31', rent: '1000', ...extra });
    await ls.activateLease(t.scope, { lease_id: l.id });
    return l;
  };
  const a = await live(units[0]);
  await assert.rejects(ls.giveNotice(t.scope, { lease_id: a.id, move_out_on: '2025-12-01' }), { statusCode: 400, message: /before the lease start/ });
  const n = await ls.giveNotice(t.scope, { lease_id: a.id, move_out_on: '2026-11-30' });
  assert.deepEqual([n.status, n.move_out_on, n.unit_status], ['notice', '2026-11-30', 'notice']);
  const turn = await one('SELECT t.lease_id, t.move_out_on, t.status, j.type, j.status AS job_status FROM pm_turnovers t JOIN field_jobs j ON j.id=t.job_id WHERE t.id=?', [n.turnover_id]);
  assert.deepEqual([Number(turn.lease_id), day(turn.move_out_on), turn.status, turn.type, turn.job_status], [a.id, '2026-11-30', 'notice', 'Turn', 'Notice']);
  assert.equal(await unitStatus(units[0].id), 'notice');
  assert.equal((await ls.readLease(t.scope, a.id)).turnover.id, n.turnover_id);
  await assert.rejects(ls.giveNotice(t.scope, { lease_id: a.id }), { statusCode: 409, message: /already given/ });
  // Unit B: a turnover opened by hand first; notice takes it over instead of opening a second one.
  const hand = await tv.openTurnover(t.scope, { unit_id: units[1].id, move_out_on: '2026-12-31' });
  const b = await live(units[1], { rent: '900' });
  assert.equal(await unitStatus(units[1].id), 'notice', 'an open turnover keeps the unit status on its card');
  const nb = await ls.giveNotice(t.scope, { lease_id: b.id });
  assert.deepEqual([nb.turnover_id, nb.move_out_on], [hand.id, '2026-12-31'], 'no move-out typed: the lease end');
  assert.equal(Number((await one('SELECT lease_id FROM pm_turnovers WHERE id=?', [hand.id])).lease_id), b.id);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pm_turnovers WHERE unit_id=?', [units[1].id])).n), 1, 'no second turnover');
  // An end date passing: the daily run gives notice on an active lease past its end with no turnover yet, once.
  const cottage = await pm.createProperty(t.scope, { name: 'Sample Cottage', address_line1: '7 Sample Way', city: 'Richmond', state: 'KY' });
  await pm.addOwner(t.scope, { property_id: cottage.id, contact_id: (await contact(t, 'Cal Cottageowner')).id, pct: '100' });
  const cu = (await pm.readProperty(t.scope, cottage.id)).units[0];
  const c = await live(cu, { end_on: '2026-09-30' });
  assert.deepEqual(await ls.runEndDates({ today: '2026-09-30', projectId: t.projectId }), { noticed: 0, errors: [] }, 'not past yet');
  assert.deepEqual(await ls.runEndDates({ today: '2026-10-01', projectId: t.projectId }), { noticed: 1, errors: [] });
  assert.deepEqual(await ls.runEndDates({ today: '2026-10-02', projectId: t.projectId }), { noticed: 0, errors: [] }, 'once');
  const ct = await one('SELECT lease_id, move_out_on FROM pm_turnovers WHERE unit_id=?', [cu.id]);
  assert.deepEqual([Number(ct.lease_id), day(ct.move_out_on), (await ls.readLease(t.scope, c.id)).status], [c.id, '2026-09-30', 'notice']);
});
