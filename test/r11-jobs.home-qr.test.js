// test/r11-jobs.home-qr.test.js — r11 track A (jobs):
//   BQ-32: /field/home shows today's tasks, today's events, the newest photos, new leads and unpaid invoices; a Crew
//          (assigned-only) login sees only its own jobs there, no leads, and no invoice amounts without money.view.
//   BQ-31: a new job takes a pin from "Use my location" (manual, not geocoded); the Job page sets or clears the pin and
//          carries an inline SVG QR code of its own link (src/field/qr.js, no dependency).
// Fixture names are fake. Nothing is geocoded or fetched.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.GEOCODE_ENABLED = '0';
delete process.env.GOOGLE_MAPS_API_KEY;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const { businessDay, fromBusinessTime } = await import('../src/field/store.js');
const { upcomingTasks } = await import('../src/field/home-widgets.js');
const { qrMatrix, qrSvg } = await import('../src/field/qr.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  return { b, read, act, must, scope: { workspaceId, projectId, userId } };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS home' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'home.example']);
  return { workspaceId, userId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}

test('BQ-32: Jobs home lists today\'s tasks, events, photos, new leads and unpaid invoices; a Crew login sees only its jobs', async (clock) => {
  // Saturday at 19:37 in New York, already Sunday on the UTC database clock.
  clock.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-13T00:37:00Z') });
  const today = businessDay().date;
  assert.equal(today, '2026-12-12');
  const evening = fromBusinessTime(today, '19:37');
  const midnight = new Date('2026-12-13T05:00:00Z');
  const t = await tenant();
  await team.seedDefaultRoles(t.scope);
  const crewRole = (await team.listRoles(t.scope)).find(r => r.name === 'Crew');
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Casey Crew', 'member']);
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: crewRole.id });
  const crew = client(u.insertId, t.workspaceId, t.projectId);
  const a = await t.must('board', { action: 'create', customer_name: 'Ada Assigned', address: '1 Fake St' });
  const b = await t.must('board', { action: 'create', customer_name: 'Bo Other', address: '2 Fake St' });
  await t.must('job', { action: 'assign', job_id: a.id, user_id: u.insertId, role_label: 'crew' });
  await q('UPDATE field_jobs SET date_build_start=? WHERE workspace_id=? AND project_id=? AND id IN (?,?)', [today, t.workspaceId, t.projectId, a.id, b.id]);
  for (const j of [a, b]) {
    const c = await one('SELECT contact_id FROM field_jobs WHERE id=?', [j.id]);
    await q('INSERT INTO crm_tasks (workspace_id, project_id, contact_id, job_id, title, due_at) VALUES ?', [[
      [t.workspaceId, t.projectId, c.contact_id, j.id, `Call about ${j.job_code}`, evening],
      [t.workspaceId, t.projectId, c.contact_id, j.id, `Order $970 of kits for ${j.job_code}`, midnight],
    ]]);
    await q("INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, stage, caption) VALUES (?,?,?,UUID(),'before',?)", [t.workspaceId, t.projectId, j.id, `Before ${j.job_code}`]);
    await q("INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, title, total_cents, paid_cents, public_token, field_job_id) VALUES (?,?, 'invoice', ?, 'sent', ?, 'Roof', 120000, 20000, ?, ?)",
      [t.workspaceId, t.projectId, `INV-${j.id}`, c.contact_id, `${j.id}`.padEnd(32, 'a'), j.id]);
  }
  await q("INSERT INTO crm_contacts (workspace_id, project_id, name, source) VALUES (?,?, 'Lena Lead', 'website')", [t.workspaceId, t.projectId]);
  // Owner: all five sections filled.
  const own = (await t.read('home')).extra;
  assert.equal(own.today, today);
  assert.equal(own.tasks.length, 2);
  assert.deepEqual(own.task_buckets.due.map(k => Number(k.id)).sort(), own.tasks.map(k => Number(k.id)).sort(), 'each evening task appears once');
  assert.ok(own.task_buckets.due.every(k => !k.overdue && k.due_day === today));
  assert.equal(own.task_buckets.upcoming.length, 2);
  assert.ok(own.task_buckets.upcoming.every(k => k.due_day === '2026-12-13' && k.title.includes('$970')));
  assert.ok(own.events.some(e => Number(e.job_id) === b.id), 'today\'s job dates are events');
  assert.equal(own.photos.length, 2);
  assert.deepEqual(own.leads.map(l => l.name), ['Lena Lead'], 'a contact with no job yet is a new lead');
  assert.equal(own.invoices.length, 2);
  assert.equal(own.invoices[0].balance_cents, 100000);
  // Crew: job A only, no leads, no invoice amounts.
  const body = await crew.read('home');
  const x = body.extra;
  assert.deepEqual(x.tasks.map(k => Number(k.job_id)), [a.id]);
  assert.deepEqual(x.task_buckets.due.map(k => Number(k.job_id)), [a.id]);
  assert.deepEqual(x.task_buckets.upcoming.map(k => k.title), [`Order $*** of kits for ${a.job_code}`]);
  assert.deepEqual(x.photos.map(p => Number(p.job_id)), [a.id]);
  assert.ok(x.events.every(e => e.job_id == null || Number(e.job_id) === a.id));
  assert.equal(x.leads.length, 0); assert.equal(x.leads_hidden, true);
  assert.equal(x.invoices, null, 'Crew has no money.view: no invoices section data');
  const text = JSON.stringify(body);
  assert.ok(!text.includes(b.job_code) && !text.includes('Bo Other') && !text.includes('Lena Lead'), 'nothing of job B or the leads');
  assert.ok(!/"[^"]*_cents":\s*\d/.test(text), 'no amounts');
  assert.ok(!text.includes('$970'), 'upcoming amounts also stay hidden');
  // HTML renders for both, phone-first lists (no table).
  const html = await t.b.get(`/field/home?project=${t.projectId}`);
  assert.equal(html.statusCode, 200);
  for (const k of ['tasks', 'events', 'photos', 'leads', 'invoices']) assert.match(html.body, new RegExp(`data-home="${k}"`));
  assert.ok(!/<table/.test(html.body.split('data-home="tasks"')[1].split('tool-foot')[0] || ''), 'lists, not tables');
  const crewHtml = await crew.b.get(`/field/home?project=${t.projectId}`);
  assert.equal(crewHtml.statusCode, 200);
  const daily = crewHtml.body.split('data-home="tasks"')[1].split('</div>')[0];
  assert.match(daily, /2026-12-12/);
  assert.doesNotMatch(daily, /2026-12-13/);
  assert.doesNotMatch(crewHtml.body, /data-home="leads"/);
  assert.match(crewHtml.body, /hidden for your role/);
  // An owner with money.view on the Production home view omits the invoices list because
  // of the view, not the role — they must not see the hidden-for-role message.
  const prod = await t.b.get(`/field/home?project=${t.projectId}&view=production`);
  assert.equal(prod.statusCode, 200);
  assert.doesNotMatch(prod.body, /hidden for your role/);
  assert.doesNotMatch(prod.body, /data-home="invoices"/);
});


test('Jobs Home keeps the same tech visibility for personal tasks and job tasks before and after midnight', async (clock) => {
  clock.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-13T04:59:59Z') });
  const t = await tenant();
  await team.seedDefaultRoles(t.scope);
  const role = (await team.listRoles(t.scope)).find(r => r.name === 'Crew');
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())',
    [t.workspaceId, 'tech@example.com', hashPassword('longenough123'), 'City Tech', 'member']);
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  const crew = client(u.insertId, t.workspaceId, t.projectId);
  const a = await t.must('board', { action: 'create', customer_name: 'Ada Assigned', address: '1 Fake St' });
  const b = await t.must('board', { action: 'create', customer_name: 'Bo Other', address: '2 Fake St' });
  await t.must('job', { action: 'assign', job_id: a.id, user_id: u.insertId, role_label: 'crew' });
  const c = await one('SELECT contact_id FROM field_jobs WHERE id=?', [a.id]);
  const records = [
    [a.id, c.contact_id, null, 'Crew task'],
    [a.id, c.contact_id, t.userId, 'Owner job task'],
    [b.id, null, u.insertId, 'Different job'],
    [null, null, u.insertId, 'My reminder $505'],
    [null, null, t.userId, 'Owner reminder'],
    [null, null, null, 'Unclaimed reminder'],
  ];
  for (const at of ['2026-12-13T04:59:59Z', '2026-12-13T05:00:00Z']) {
    await q('INSERT INTO crm_tasks (workspace_id,project_id,job_id,contact_id,assignee_id,title,due_at) VALUES ?',
      [records.map(r => [t.workspaceId, t.projectId, ...r, new Date(at)])]);
  }
  const titles = rows => rows.map(r => r.title).sort();
  const expected = ['Crew task', 'My reminder $***'];
  const before = (await crew.read('home', '&view=tech')).extra;
  assert.deepEqual(titles(before.tasks), expected);
  assert.deepEqual(titles(before.task_buckets.due), expected);
  assert.deepEqual(titles(before.task_buckets.upcoming), expected);
  const taskNames = entries => titles(entries.filter(e => e.kind === 'task'));
  assert.deepEqual(taskNames(before.events), expected);
  assert.deepEqual(taskNames(before.week.find(d => d.today).events), expected);
  assert.doesNotMatch(JSON.stringify(before.week), /Owner job task|Owner reminder|\$505/);
  const mine = (await t.read('home', '&view=tech')).extra;
  assert.deepEqual(titles(mine.task_buckets.due), ['Owner reminder']);
  assert.deepEqual(titles(mine.task_buckets.upcoming), ['Owner reminder']);
  const switched = (await t.read('home', '&view=manager&as=' + u.insertId)).extra;
  assert.deepEqual(titles(switched.task_buckets.due), ['Different job', 'My reminder $505']);
  assert.deepEqual(titles(switched.task_buckets.upcoming), ['Different job', 'My reminder $505']);
  clock.mock.timers.tick(1000);
  const after = (await crew.read('home')).extra;
  assert.equal(after.today, '2026-12-13');
  assert.equal(after.task_buckets.upcoming.length, 0);
  assert.deepEqual(titles(after.task_buckets.due.filter(r => r.overdue)), expected);
  assert.deepEqual(titles(after.task_buckets.due.filter(r => !r.overdue)), expected);
});

test('upcoming tasks apply the Eastern midnight cutoff before the result limit across both clock changes', async () => {
  const t = await tenant();
  for (const [today, boundary] of [['2026-03-08', '2026-03-09T04:00:00Z'], ['2026-11-01', '2026-11-02T05:00:00Z']]) {
    const midnight = new Date(boundary);
    await q('INSERT INTO crm_tasks (workspace_id,project_id,title,due_at,assignee_id) VALUES ?', [[
      [t.workspaceId, t.projectId, 'Evening', new Date(midnight.getTime() - 1000), t.userId],
      [t.workspaceId, t.projectId, 'Midnight ' + today, midnight, t.userId],
    ]]);
    const upcoming = await upcomingTasks(t.scope, { today, limit: 1 });
    assert.deepEqual(upcoming.map(r => r.title), ['Midnight ' + today]);
  }
});

test('BQ-31: new job pin from "Use my location", set and clear on the Job page; the Job page has a QR code of its link', async () => {
  const t = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Pip Pin', address: '0 Test St', lat: '37.747001', lng: '-84.294502' });
  let row = await one('SELECT lat, lng, geocode_precision FROM field_jobs WHERE id=?', [job.id]);
  assert.deepEqual([Number(row.lat), Number(row.lng), row.geocode_precision], [37.747001, -84.294502, 'manual']);
  assert.equal((await t.act('board', { action: 'create', customer_name: 'Bad Pin', lat: '137', lng: '0' })).statusCode, 400);
  await t.must('job', { action: 'set-pin', job_id: job.id, lat: '37.5', lng: '-84.25' });
  row = await one('SELECT lat, lng, geocode_precision FROM field_jobs WHERE id=?', [job.id]);
  assert.deepEqual([Number(row.lat), Number(row.lng)], [37.5, -84.25]);
  assert.ok(await one("SELECT id FROM field_log WHERE job_id=? AND said='Location set by hand: 37.5, -84.25'", [job.id]));
  await t.must('job', { action: 'set-pin', job_id: job.id, clear: '1' });
  assert.equal((await one('SELECT lat FROM field_jobs WHERE id=?', [job.id])).lat, null);
  // The map shows a manual pin.
  await t.must('job', { action: 'set-pin', job_id: job.id, lat: '37.5', lng: '-84.25' });
  assert.ok((await t.read('map')).extra.pins.some(p => Number(p.id) === job.id));
  // QR on the Job page.
  const page = await t.read('job', `&job=${job.id}`);
  assert.equal(page.extra.qr_url, `http://localhost:3000/field/job?project=${t.projectId}&job=${job.id}`);
  assert.match(page.extra.qr_svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  const html = await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}`);
  assert.match(html.body, /id="job-location"/);
  assert.match(html.body, /<svg xmlns/);
  assert.match(html.body, /data-use-location/);
  const board = await t.b.get(`/field/board?project=${t.projectId}`);
  assert.match(board.body, /data-use-location/);
});

test('BQ-31: the QR encoder: size per version, the three finder patterns, valid format bits (checked against a decoder when built)', () => {
  // Version 1 holds 14 bytes at level M; a job link (~55 bytes) needs version 4.
  assert.equal(qrMatrix('hello').length, 21);
  assert.equal(qrMatrix('x'.repeat(20)).length, 25);
  assert.equal(qrMatrix('https://ops.example.com/field/job?project=2&job=1234').length, 33);
  const m = qrMatrix('https://ops.example.com/field/job?project=2&job=1234');
  const n = m.length;
  const finderAt = (x0, y0) => {
    for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) {
      const d = Math.max(Math.abs(x - 3), Math.abs(y - 3));
      if (m[y0 + y][x0 + x] !== (d !== 2)) return false;
    }
    return true;
  };
  assert.ok(finderAt(0, 0) && finderAt(n - 7, 0) && finderAt(0, n - 7), 'three finder patterns');
  // Format bits (top-left copy) must be a valid BCH(15,5) word with the 0x5412 mask and level M.
  const bits = [0, 1, 2, 3, 4, 5, 7, 8].map(y => m[y][8]).concat([7, 5, 4, 3, 2, 1, 0].map(x => m[8][x]));
  const word = bits.reduce((a, bit, i) => a | ((bit ? 1 : 0) << i), 0) ^ 0x5412;
  let rem = word >>> 10; const data = rem;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  assert.equal(((data << 10) | (rem & 0x3FF)), word, 'format BCH check');
  assert.equal(data >>> 3, 0, 'error correction level M');
  assert.equal(m[n - 8][8], true, 'the dark module');
  assert.match(qrSvg('a<b', { title: 'x"y' }), /aria-label="x&quot;y"/);
  assert.throws(() => qrMatrix('x'.repeat(3000)), /too long/);
});

test('#83: Jobs home masks amounts in task titles and photo captions for a role without money.view (JSON and page)', async () => {
  const t = await tenant();
  await team.seedDefaultRoles(t.scope);
  const crewRole = (await team.listRoles(t.scope)).find(r => r.name === 'Crew');
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Casey Crew', 'member']);
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: crewRole.id });
  const crew = client(u.insertId, t.workspaceId, t.projectId);
  const a = await t.must('board', { action: 'create', customer_name: 'Ada Assigned', address: '1 Fake St' });
  await t.must('job', { action: 'assign', job_id: a.id, user_id: u.insertId, role_label: 'crew' });
  const c = await one('SELECT contact_id FROM field_jobs WHERE id=?', [a.id]);
  await q('INSERT INTO crm_tasks (workspace_id, project_id, contact_id, job_id, title, due_at) VALUES (?,?,?,?,?, NOW())', [t.workspaceId, t.projectId, c.contact_id, a.id, 'Collect $4,250.00 deposit']);
  await q("INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, stage, caption) VALUES (?,?,?,UUID(),'before',?)", [t.workspaceId, t.projectId, a.id, 'Decking extra $780']);
  // Owner (money.view) sees the amounts.
  const own = (await t.read('home')).extra;
  assert.equal(own.tasks[0].title, 'Collect $4,250.00 deposit');
  assert.equal(own.photos[0].caption, 'Decking extra $780');
  // Crew (no money.view): masked in the JSON and in the page.
  const body = await crew.read('home');
  assert.equal(body.extra.perms.money_view, false);
  assert.equal(body.extra.tasks[0].title, 'Collect $*** deposit');
  assert.equal(body.extra.photos[0].caption, 'Decking extra $***');
  const text = JSON.stringify(body);
  assert.ok(!text.includes('4,250') && !text.includes('$780'), 'no amount in the JSON');
  const html = await crew.b.get(`/field/home?project=${t.projectId}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Collect \$\*\*\* deposit/);
  assert.ok(!html.body.includes('4,250') && !html.body.includes('$780'), 'no amount in the page');
});
