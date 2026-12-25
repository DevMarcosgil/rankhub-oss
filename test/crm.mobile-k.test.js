// test/crm.mobile-k.test.js: lane K phone screens. Each scenario walks one person's use end to end (route level, MariaDB):
//   1. Office manager opens the phone home first thing: sees the next 24 hours, money tiles, pins her own tiles.
//   2. Estimator checks unpaid invoices from the truck; a crew lead without money.view gets no amounts and no invoice screen.
//   3. Crew lead at a roof visit: opens the appointment (series, service, answers, attendees), adds a photo to the customer's files.
//   4. Anyone whose alerts stopped runs the notification checker and gets plain advice.
// Plus: flags off change nothing (404), another workspace and another project cannot read anything.
// TEST_DATABASE_URL=.../rankhub_test_x node --test --test-concurrency=1 test/crm.mobile-k.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const K = await import('../src/crm/mobile-k.js');
const team = await import('../src/field/team.js');

const FLAGS = ['mobileHome', 'mobileInvoices', 'mobileAppointment', 'mobileContactFiles', 'mobileNotifyCheck'];
let app; let seq = 0;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); for (const f of FLAGS) config.crm[f] = false; });

const cookieFor = (userId, workspaceId) => `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}`;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `k${seq}@example.com`, password: 'longenough123', workspaceName: `K ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `k-${seq}.example`]);
  const t = { workspaceId, projectId: Number(p.insertId), userId, scope: { workspaceId, projectId: Number(p.insertId), userId, role: 'owner' } };
  t.b = createBrowser(app, { cookie: cookieFor(userId, workspaceId) });
  return t;
}
async function crewUser(t, email, perms) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'Crew Lead', 'member']);
  const userId = Number(r.insertId);
  const role = await team.createRole(t.scope, { name: `Crew ${seq}-${email}`, permissions: perms });
  await team.setUserRole(t.scope, { user_id: userId, role_id: role.id });
  return { userId, b: createBrowser(app, { cookie: cookieFor(userId, t.workspaceId) }), scope: { workspaceId: t.workspaceId, projectId: t.projectId, userId, role: 'member' } };
}
const url = (t, path, extra = '') => `${path}${path.includes('?') ? '&' : '?'}project=${t.projectId}&format=json${extra}`;
const get = async (who, t, path, extra) => who.b.get(url(t, path, extra));
async function contact(t, name = 'Dana Whitaker', phone = '859-555-0142') {
  return Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name, phone) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, name, phone])).insertId);
}
async function calendar(t) {
  return Number((await q("INSERT INTO crm_calendars (workspace_id, project_id, token, name, timezone, availability, booking_secret) VALUES (?,?,?,?,?,?,?)", [t.workspaceId, t.projectId, `tok${seq}${Math.random().toString(36).slice(2, 10)}`.padEnd(32, '0'), 'Roof inspections', 'America/New_York', '{}', 'x'.repeat(64)])).insertId);
}
let reqN = 0;
async function appointment(t, { calId, contactId, startMs, title = 'Roof inspection', extra = {} }) {
  reqN += 1;
  const cols = { workspace_id: t.workspaceId, project_id: t.projectId, calendar_id: calId, contact_id: contactId, title, notes: 'Gate code 1234', start_ms: startMs, end_ms: startMs + 3600000, reserved_start_ms: startMs, reserved_end_ms: startMs + 3600000, request_key: `00000000-0000-4000-8000-${String(reqN).padStart(12, '0')}`, payload_hash: 'h'.repeat(64), manage_hash: 'm'.repeat(64), ...extra };
  const keys = Object.keys(cols);
  return Number((await q(`INSERT INTO crm_appointments (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, keys.map((k) => cols[k]))).insertId);
}
async function invoice(t, contactId, { total, paid = 0, status = 'issued', number }) {
  return Number((await q("INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, total_cents, paid_cents, public_token, due_date) VALUES (?,?,'invoice',?,?,?,?,?,?, '2026-01-05')", [t.workspaceId, t.projectId, number, status, contactId, total, paid, `${number}${Math.random().toString(36).slice(2)}`.padEnd(32, '0').slice(0, 32)])).insertId);
}

// ---------------- pure ----------------
test('pickTiles: default four, pins in order, money and switched-off tiles never show', () => {
  const flags = { mobileInvoices: true, mobileNotifyCheck: false };
  assert.deepEqual(K.pickTiles([], { moneyView: true, flags }).map((t) => t.key), ['add-lead', 'appointments', 'invoices', 'tasks']);
  assert.deepEqual(K.pickTiles([], { moneyView: false, flags }).map((t) => t.key), ['add-lead', 'appointments', 'tasks']);
  assert.deepEqual(K.pickTiles(['deals', 'nonsense', 'notifications', 'inbox'], { moneyView: true, flags }).map((t) => t.key), ['deals', 'inbox']);
});
test('notifyChecks: plain advice, in the order to fix', () => {
  const good = K.notifyChecks({ permission: 'granted', online: true, serviceWorker: true, pushManager: true }, { devices: 1, appDevices: 0, quiet: false, lastError: '' });
  assert.ok(good.every((c) => c.ok));
  const bad = K.notifyChecks({ permission: 'denied', online: false, ios: true, standalone: false, serviceWorker: true, pushManager: false }, { devices: 0, appDevices: 0, quiet: true, lastError: '410 gone' });
  assert.deepEqual(bad.filter((c) => !c.ok).map((c) => c.key), ['network', 'support', 'permission', 'device', 'quiet', 'lastError']);
  assert.match(bad.find((c) => c.key === 'support').advice, /Add to Home Screen/);
  assert.match(bad.find((c) => c.key === 'permission').advice, /blocked/);
});

// ---------------- flags off ----------------
test('every flag off: every phone route answers 404 and no row is written', async () => {
  const t = await tenant(); const c = await contact(t);
  for (const path of ['/crm/mobile', '/crm/mobile/invoices', '/crm/mobile/appointments/1', `/crm/mobile/contacts/${c}/files`, '/crm/mobile/notifications']) assert.equal((await get(t, t, path)).statusCode, 404, path);
  assert.equal((await t.b.post(url(t, '/crm/mobile/pins'), { tiles: ['deals'] })).statusCode, 404);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_mobile_pins'))[0].n), 0);
});

// ---------------- scenario 1: office manager, phone home ----------------
test('scenario 1: office manager opens the phone home, sees the day and the money, pins her tiles', async () => {
  config.crm.mobileHome = true; config.crm.mobileInvoices = true; config.crm.mobileAppointment = true;
  const t = await tenant(); const cal = await calendar(t);
  const dana = await contact(t); const lee = await contact(t, 'Lee Ortiz', '859-555-0188');
  const now = Date.now();
  await appointment(t, { calId: cal, contactId: dana, startMs: now + 2 * 3600000 });
  await appointment(t, { calId: cal, contactId: lee, startMs: now + 3 * 86400000, title: 'Later this week' });
  await appointment(t, { calId: cal, contactId: lee, startMs: now + 3600000, title: 'Cancelled one', extra: { status: 'cancelled' } });
  await invoice(t, dana, { total: 120000, paid: 20000, status: 'partial', number: 'INV-1' });
  await invoice(t, lee, { total: 50000, status: 'paid', number: 'INV-2', paid: 50000 });
  const pipe = Number((await q('SELECT id FROM crm_pipelines LIMIT 1'))[0]?.id || (await q('INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, 'Sales'])).insertId);
  const stage = Number((await q("INSERT INTO crm_stages (workspace_id, pipeline_id, name, kind) VALUES (?,?,?,'open')", [t.workspaceId, pipe, 'Bid sent'])).insertId);
  await q('INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, amount_cents) VALUES (?,?,?,?,?,?)', [t.workspaceId, t.projectId, dana, stage, 'Roof repair', 840000]);

  const home = await (await get(t, t, '/crm/mobile')).json();
  assert.deepEqual(home.appointments.map((a) => a.title), ['Roof inspection'], 'only the next 24 hours, cancelled hidden');
  assert.equal(home.appointments[0].contact_name, 'Dana Whitaker');
  assert.deepEqual(home.pipeline, { open_deals: 1, value_cents: 840000 });
  assert.deepEqual(home.unpaid, { invoices: 1, balance_cents: 100000 }, 'paid invoice is not owed');
  assert.deepEqual(home.tiles.map((x) => x.key), ['add-lead', 'appointments', 'invoices', 'tasks'], 'useful default with no setup');

  const saved = await t.b.post(url(t, '/crm/mobile/pins'), { tiles: ['deals', 'invoices', 'bogus'] });
  assert.equal(saved.statusCode, 200); assert.deepEqual(saved.json().pins, ['deals', 'invoices']);
  assert.deepEqual((await (await get(t, t, '/crm/mobile')).json()).tiles.map((x) => x.key), ['deals', 'invoices']);
  const html = await t.b.get(`/crm/mobile?project=${t.projectId}`);
  assert.equal(html.statusCode, 200); assert.match(html.body, /Next 24 hours/); assert.match(html.body, /Roof inspection with Dana Whitaker/);

  // another workspace sees none of it
  const other = await tenant();
  const oh = await (await get(other, other, '/crm/mobile')).json();
  assert.equal(oh.appointments.length, 0); assert.equal(oh.unpaid.balance_cents, 0);
});

// ---------------- scenario 2: invoices on the phone, money hidden from crew ----------------
test('scenario 2: estimator lists unpaid invoices; crew without money.view gets no amounts and no invoice screen', async () => {
  config.crm.mobileHome = true; config.crm.mobileInvoices = true;
  const t = await tenant(); const dana = await contact(t);
  await invoice(t, dana, { total: 120000, paid: 20000, status: 'partial', number: 'INV-10' });
  await invoice(t, dana, { total: 30000, status: 'draft', number: 'INV-11' });
  const unpaid = await (await get(t, t, '/crm/mobile/invoices')).json();
  assert.equal(unpaid.invoices.length, 1);
  assert.equal(unpaid.invoices[0].balance_cents, 100000); assert.equal(unpaid.invoices[0].overdue, true); assert.equal(unpaid.invoices[0].tel, '859-555-0142'.replace(/-/g, ''));
  assert.equal((await (await get(t, t, '/crm/mobile/invoices', '&view=draft')).json()).invoices.length, 1);
  const page = await t.b.get(`/crm/mobile/invoices?project=${t.projectId}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /INV-10/);

  const crew = await crewUser(t, 'crew@example.com', ['jobs.view']);
  assert.equal((await get(crew, t, '/crm/mobile/invoices')).statusCode, 403);
  const home = await (await get(crew, t, '/crm/mobile')).json();
  assert.equal('unpaid' in home, false); assert.equal('pipeline' in home, false);
  assert.ok(!home.tiles.some((x) => x.key === 'invoices'), 'no invoices tile for crew');
});

// ---------------- scenario 3: crew lead at a roof visit ----------------
test('scenario 3: crew lead opens the appointment, reads the tabs, and adds a photo to the customer files', async () => {
  config.crm.mobileAppointment = true; config.crm.mobileContactFiles = true;
  const t = await tenant(); const cal = await calendar(t); const dana = await contact(t);
  const series = Number((await q("INSERT INTO crm_appointment_series (workspace_id, project_id, calendar_id, contact_id, freq, interval_n, occurrences) VALUES (?,?,?,?, 'weekly', 1, 4)", [t.workspaceId, t.projectId, cal, dana])).insertId);
  const crew = await crewUser(t, 'lead@example.com', ['jobs.view']);
  const a = await appointment(t, { calId: cal, contactId: dana, startMs: Date.now() + 3600000, extra: { series_id: series, series_index: 2, answers: JSON.stringify({ 'Where is the leak?': 'Over the kitchen' }), assigned_user_id: crew.userId } });
  await q('INSERT INTO crm_appointment_attendees (appointment_id, user_id, workspace_id) VALUES (?,?,?)', [a, t.userId, t.workspaceId]);
  await q("INSERT INTO crm_notes (workspace_id, contact_id, body, actor_id) VALUES (?,?,'Dog in back yard',?)", [t.workspaceId, dana, t.userId]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'appointment.created',?,'booked')", [t.workspaceId, t.projectId, t.userId, a]);
  await invoice(t, dana, { total: 90000, status: 'issued', number: 'INV-20' });

  const v = await (await get(crew, t, `/crm/mobile/appointments/${a}`)).json();
  assert.equal(v.contact.name, 'Dana Whitaker'); assert.deepEqual(v.series, { id: series, freq: 'weekly', every: 1, occurrences: 4, index: 2 });
  assert.deepEqual(v.answers, [{ question: 'Where is the leak?', answer: 'Over the kitchen' }]);
  assert.equal(v.attendees.assigned.id, crew.userId); assert.equal(v.attendees.staff.length, 1);
  assert.equal(v.notes[0].body, 'Dog in back yard'); assert.equal(v.activity[0].action, 'appointment.created');
  assert.equal('payments' in v, false, 'crew without money.view sees no payments tab');
  const own = await (await get(t, t, `/crm/mobile/appointments/${a}`)).json();
  assert.equal(own.payments[0].balance_cents, 90000);
  const html = await crew.b.get(`/crm/mobile/appointments/${a}?project=${t.projectId}&tab=answers`);
  assert.equal(html.statusCode, 200); assert.match(html.body, /Over the kitchen/);
  assert.equal((await get(crew, t, '/crm/mobile/appointments/999999')).statusCode, 404);

  // the files tab: one list, the crew lead adds a photo, anyone on the team can open it
  const none = await (await get(crew, t, `/crm/mobile/contacts/${dana}/files`)).json();
  assert.equal(none.files.length, 0);
  const up = await crew.b.post(url(t, `/crm/mobile/contacts/${dana}/files`), { filename: 'roof.png', content_base64: Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64'), mimetype: 'image/png' });
  assert.equal(up.statusCode, 200, up.body.slice(0, 300));
  const list = await (await get(t, t, `/crm/mobile/contacts/${dana}/files`)).json();
  assert.equal(list.files.length, 1); assert.equal(list.files[0].source, 'contact'); assert.equal(list.files[0].filename, 'roof.png');
  const dl = await t.b.get(list.files[0].href);
  assert.equal(dl.statusCode, 200); assert.match(String(dl.headers['content-disposition']), /attachment/);
  // a deal file for the same contact joins the list
  const pipe = Number((await q('INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, 'Sales'])).insertId);
  const stage = Number((await q("INSERT INTO crm_stages (workspace_id, pipeline_id, name, kind) VALUES (?,?,?,'open')", [t.workspaceId, pipe, 'Bid'])).insertId);
  const opp = Number((await q('INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, dana, stage, 'Roof'])).insertId);
  await q("INSERT INTO crm_opportunity_files (workspace_id, project_id, opportunity_id, filename, mime, bytes, sha256, storage_key) VALUES (?,?,?,'estimate.pdf','application/pdf',10,?,?)", [t.workspaceId, t.projectId, opp, 'a'.repeat(64), 'k']);
  assert.deepEqual((await (await get(t, t, `/crm/mobile/contacts/${dana}/files`)).json()).files.map((f) => f.source).sort(), ['contact', 'deal']);
  // isolation: another workspace and another project of this workspace
  const other = await tenant();
  assert.equal((await get(other, other, `/crm/mobile/contacts/${dana}/files`)).statusCode, 404);
  assert.equal((await get(other, other, `/crm/mobile/appointments/${a}`)).statusCode, 404);
  assert.equal((await other.b.get(list.files[0].href.replace(/project=\d+/, `project=${other.projectId}`))).statusCode, 404);
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Realty', `k2-${seq}.example`])).insertId);
  assert.equal((await t.b.get(`/crm/mobile/contacts/${dana}/files?project=${p2}&format=json`)).statusCode, 404, 'same contact id in another project');
  assert.equal((await t.b.get(`/crm/mobile/appointments/${a}?project=${p2}&format=json`)).statusCode, 404);
});

// ---------------- scenario 4: notification checker ----------------
test('scenario 4: a person whose alerts stopped runs the checker and gets plain advice', async () => {
  config.crm.mobileNotifyCheck = true;
  const t = await tenant();
  const none = await (await get(t, t, '/crm/mobile/notifications', `&browser=${encodeURIComponent(JSON.stringify({ permission: 'granted', online: true, serviceWorker: true, pushManager: true }))}`)).json();
  assert.deepEqual(none.checks.filter((c) => !c.ok).map((c) => c.key), ['device']);
  assert.match(none.checks.find((c) => c.key === 'device').advice, /Account page/);
  await q("INSERT INTO push_subscriptions (workspace_id, user_id, endpoint, endpoint_hash, p256dh, auth) VALUES (?,?,?,?,?,?)", [t.workspaceId, t.userId, 'https://fcm.googleapis.com/x', 'e'.repeat(64), 'p', 'a']);
  await q("INSERT INTO push_prefs (user_id, workspace_id, quiet) VALUES (?,?,1)", [t.userId, t.workspaceId]);
  const fixed = await (await get(t, t, '/crm/mobile/notifications', `&browser=${encodeURIComponent(JSON.stringify({ permission: 'denied', online: true }))}`)).json();
  assert.deepEqual(fixed.checks.filter((c) => !c.ok).map((c) => c.key), ['permission', 'quiet']);
  const html = await t.b.get(`/crm/mobile/notifications?project=${t.projectId}`);
  assert.equal(html.statusCode, 200); assert.match(html.body, /Send a test to my devices/);
});

// ---------------- review fixes ----------------
test('appointment notes: a private note never reaches another login; appointment notes come first; money text is masked for crew', async () => {
  config.crm.mobileAppointment = true;
  const t = await tenant(); const cal = await calendar(t); const dana = await contact(t);
  const a = await appointment(t, { calId: cal, contactId: dana, startMs: Date.now() + 3600000, title: 'Re-roof $14,500 signed' });
  await q("INSERT INTO crm_notes (workspace_id, contact_id, body, actor_id, is_private) VALUES (?,?,'Credit dispute, private',?,1)", [t.workspaceId, dana, t.userId]);
  await q("INSERT INTO crm_notes (workspace_id, contact_id, body, actor_id) VALUES (?,?,'Quoted $9,800 for the garage',?)", [t.workspaceId, dana, t.userId]);
  await q("INSERT INTO crm_appointment_notes (workspace_id, project_id, appointment_id, author_id, source, body) VALUES (?,?,?,?,'person','Bring the 40 ft ladder')", [t.workspaceId, t.projectId, a, t.userId]);
  const crew = await crewUser(t, 'crew-notes@example.com', ['jobs.view']);
  const seen = await (await get(crew, t, `/crm/mobile/appointments/${a}`)).json();
  assert.ok(!seen.notes.some((x) => /Credit dispute/.test(x.body)), 'private note hidden from crew');
  assert.equal(seen.notes[0].body, 'Bring the 40 ft ladder'); assert.equal(seen.notes[0].kind, 'appointment');
  assert.ok(seen.notes.some((x) => x.body === 'Quoted $*** for the garage'), JSON.stringify(seen.notes));
  assert.equal(seen.title, 'Re-roof $*** signed', 'amount masked without money.view');
  const html = await crew.b.get(`/crm/mobile/appointments/${a}?project=${t.projectId}&tab=notes`);
  assert.doesNotMatch(html.body, /Credit dispute/);
  const own = await (await get(t, t, `/crm/mobile/appointments/${a}`)).json();
  assert.ok(own.notes.some((x) => /Credit dispute/.test(x.body)), 'owner sees it'); assert.match(own.title, /\$14,500/);
});

test('jobs.assigned_only crew sees only visits on their own jobs (home list and the appointment itself)', async () => {
  config.crm.mobileHome = true; config.crm.mobileAppointment = true;
  const t = await tenant(); const cal = await calendar(t); const dana = await contact(t);
  const crew = await crewUser(t, 'assigned@example.com', ['jobs.view', 'jobs.assigned_only']);
  const jobA = Number((await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, address, contact_id) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, '26-01-A', '1 A St', dana])).insertId);
  const jobB = Number((await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, address, contact_id) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, '26-01-B', '2 B St', dana])).insertId);
  await q('INSERT INTO field_job_assignments (workspace_id, project_id, job_id, user_id) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, jobA, crew.userId]);
  const now = Date.now();
  const mine = await appointment(t, { calId: cal, contactId: dana, startMs: now + 3600000, title: 'Mine', extra: { job_id: jobA } });
  const theirs = await appointment(t, { calId: cal, contactId: dana, startMs: now + 7200000, title: 'Theirs', extra: { job_id: jobB } });
  const home = await (await get(crew, t, '/crm/mobile')).json();
  assert.deepEqual(home.appointments.map((x) => x.title), ['Mine']);
  assert.equal((await get(crew, t, `/crm/mobile/appointments/${mine}`)).statusCode, 200);
  assert.equal((await get(crew, t, `/crm/mobile/appointments/${theirs}`)).statusCode, 404);
  assert.deepEqual((await (await get(t, t, '/crm/mobile')).json()).appointments.map((x) => x.title), ['Mine', 'Theirs'], 'the owner sees both');
});

test('phone home money: own-records login sees only its invoices; won deals and denied rows are not open pipeline', async () => {
  config.crm.mobileHome = true;
  const t = await tenant(); const mineC = await contact(t, 'Mine Co'); const otherC = await contact(t, 'Other Co');
  const rep = await crewUser(t, 'rep@example.com', ['money.view', 'crm.assigned_only']);
  await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [rep.userId, mineC]);
  await invoice(t, mineC, { total: 10000, status: 'issued', number: 'INV-M' });
  await invoice(t, otherC, { total: 99900, status: 'issued', number: 'INV-O' });
  const pipe = Number((await q('INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, 'Sales'])).insertId);
  const stage = Number((await q("INSERT INTO crm_stages (workspace_id, pipeline_id, name, kind) VALUES (?,?,?,'open')", [t.workspaceId, pipe, 'Bid sent'])).insertId);
  await q("INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, amount_cents, status) VALUES (?,?,?,?,'Open one',100000,'open')", [t.workspaceId, t.projectId, mineC, stage]);
  await q("INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, amount_cents, status) VALUES (?,?,?,?,'Won one',840000,'won')", [t.workspaceId, t.projectId, mineC, stage]);
  const own = await (await get(rep, t, '/crm/mobile')).json();
  assert.deepEqual(own.unpaid, { invoices: 1, balance_cents: 10000 }, 'only the invoice on its own contact');
  assert.deepEqual(own.pipeline, { open_deals: 1, value_cents: 100000 }, 'the won deal is not open pipeline');
  const all = await (await get(t, t, '/crm/mobile')).json();
  assert.deepEqual(all.unpaid, { invoices: 2, balance_cents: 109900 }); assert.deepEqual(all.pipeline, { open_deals: 1, value_cents: 100000 });
});

test('files tab: browser multipart upload works, a document list needs documents.view, the uploader or an owner removes a file, a deleted contact is gone', async () => {
  config.crm.mobileContactFiles = true;
  const t = await tenant(); const dana = await contact(t);
  const crew = await crewUser(t, 'files@example.com', ['jobs.view']);
  const boundary = '----ktest';
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('latin1');
  const payload = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="roof.png"\r\nContent-Type: image/png\r\n\r\n${png}\r\n--${boundary}--\r\n`;
  const up = await crew.b.request({ method: 'POST', url: `/crm/mobile/contacts/${dana}/files?project=${t.projectId}&format=json`, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: Buffer.from(payload, 'latin1') });
  assert.equal(up.statusCode, 200, up.body.slice(0, 300));
  const list = await (await get(crew, t, `/crm/mobile/contacts/${dana}/files`)).json();
  assert.equal(list.files.length, 1); assert.equal(list.files[0].can_delete, true);
  // a job document: hidden without documents.view, listed for the owner
  const job = Number((await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, address, contact_id) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, '26-01-D', '3 D St', dana])).insertId);
  await q("INSERT INTO field_documents (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key) VALUES (?,?,?,'plans.pdf','application/pdf',10,?,'fixture/plans.pdf')", [t.workspaceId, t.projectId, job, 'b'.repeat(64)]);
  const jobDocs = (r) => r.files.filter((f) => f.source === 'job').length;
  assert.equal(jobDocs(await (await get(crew, t, `/crm/mobile/contacts/${dana}/files`)).json()), 0, 'crew without documents.view');
  assert.equal(jobDocs(await (await get(t, t, `/crm/mobile/contacts/${dana}/files`)).json()), 1, 'owner sees the job document');
  // the other crew member cannot remove it; the owner can
  const other = await crewUser(t, 'files2@example.com', ['jobs.view']);
  assert.equal((await other.b.post(url(t, `/crm/mobile/contact-files/${list.files[0].id}/delete`), {})).statusCode, 403);
  assert.equal((await t.b.post(url(t, `/crm/mobile/contact-files/${list.files[0].id}/delete`), {})).statusCode, 200);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_contact_files'))[0].n), 0);
  // a soft-deleted contact's files page is gone
  await q('UPDATE crm_contacts SET deleted_at=NOW() WHERE id=?', [dana]);
  assert.equal((await get(t, t, `/crm/mobile/contacts/${dana}/files`)).statusCode, 404);
});

test('notification check: the iPhone app skips browser checks and reports an APNs error; a browser without Notification is "unsupported"', async () => {
  const native = K.notifyChecks({ native: true, permission: 'unsupported', ios: true, standalone: false }, { devices: 0, appDevices: 1, quiet: false, lastError: 'APNs key not set' });
  assert.deepEqual(native.filter((c) => !c.ok).map((c) => c.key), ['lastError']);
  assert.ok(!native.some((c) => c.key === 'support' || c.key === 'permission'));
  const web = K.notifyChecks({ permission: 'unsupported' }, { devices: 1, appDevices: 0, quiet: false, lastError: '' });
  assert.doesNotMatch(web.find((c) => c.key === 'permission').advice, /blocked/);
  config.crm.mobileNotifyCheck = true;
  const t = await tenant();
  await q("INSERT INTO push_devices (workspace_id, user_id, token, last_error) VALUES (?,?,?,'APNs key not set')", [t.workspaceId, t.userId, 'ab'.repeat(32)]);
  assert.equal((await K.notifyServerFacts(t.scope)).lastError, 'APNs key not set');
});

test('phone nav: the CRM More sheet links the phone home only while CRM_MOBILE_HOME is on', async () => {
  const { mobileNav } = await import('../src/ui/mobile-nav.js');
  const has = () => mobileNav({ app: 'crm', currentPath: '/crm' }).groups.some((g) => g.links.some((l) => l.href === '/crm/mobile'));
  assert.equal(has(), false); config.crm.mobileHome = true; assert.equal(has(), true);
});

test('merging contacts moves the dropped contact\'s files to the kept one', async () => {
  const t = await tenant(); const keep = await contact(t, 'Dana Whitaker', '859-555-0142'); const drop = await contact(t, 'Dana W', '859-555-0199');
  await q("INSERT INTO crm_contact_files (workspace_id, project_id, contact_id, filename, mime, bytes, sha256, storage_key) VALUES (?,?,?,'roof.png','image/png',10,?,'k')", [t.workspaceId, t.projectId, drop, 'c'.repeat(64)]);
  const { mergeContacts } = await import('../src/crm/contact-dupes.js');
  await mergeContacts(t.scope, { keep_id: keep, merge_ids: [drop], choices: {} });
  assert.equal(Number((await q('SELECT contact_id FROM crm_contact_files'))[0].contact_id), keep);
});
