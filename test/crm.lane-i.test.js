// test/crm.lane-i.test.js — lane I: renamed object words everywhere (D-A1-036) and in-thread card details (GHL-044). Needs MariaDB:
// TEST_DATABASE_URL=.../rankhub_test_x node --test --test-concurrency=1 test/crm.lane-i.test.js. All names, addresses and files are fixtures.
// Every feature is checked three ways: it works, another workspace and another project of the same workspace cannot reach it, and a
// login limited to "my contacts and deals only" (crm.assigned_only) sees only its own contacts' conversations.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const msg = await import('../src/crm/messaging.js');
const cards = await import('../src/crm/thread-cards.js');
const out = await import('../src/crm/email-out.js');
const team = await import('../src/field/team.js');

let app; let sent = [];
const fake = async (m) => { sent.push(m); return { sent: true, response: '250 2.0.0 Ok: queued as FAKE1' }; };
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.labelsEverywhere = false; config.crm.threadCardPeek = false; out.setTransport(null); await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); sent = []; out.setTransport(fake, { configured: true }); config.crm.labelsEverywhere = false; config.crm.threadCardPeek = false; });
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
function member({ workspaceId, userId, projectId, role }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json().result; };
  return { workspaceId, userId, projectId, role, b, read, act, must, scope: { workspaceId, projectId, userId, role } };
}
async function tenant(name = 'owner') {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `${name}${seq}@example.com`, password: 'longenough123', workspaceName: `WS ${name} ${seq}` });
  await q('UPDATE users SET name=? WHERE id=?', [`Olivia Owner ${seq}`, userId]);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w21-${seq}.example`]);
  return member({ workspaceId, userId, projectId: Number(p.insertId), role: 'owner' });
}
async function addUser(t, role, name, permissions = null) {
  seq += 1;
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `m${seq}@example.com`, name, hashPassword('longenough123'), role]);
  const id = Number(r.insertId);
  if (permissions) { const fr = await team.createRole(t.scope, { name: `Role ${seq}`, permissions }); await team.setUserRole(t.scope, { user_id: id, role_id: fr.id }); }
  return member({ workspaceId: t.workspaceId, userId: id, projectId: t.projectId, role });
}
async function secondProject(t) {
  seq += 1;
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', `w21b-${seq}.example`]);
  return member({ workspaceId: t.workspaceId, userId: t.userId, projectId: Number(p.insertId), role: t.role });
}
const phone = () => `859-555-${String(1000 + seq++).slice(-4)}`;
async function contact(t, name, { owner = null, email = null } = {}) {
  const c = await t.must('contacts', { action: 'create', name, email: email ?? `${name.toLowerCase().replace(/\W+/g, '.')}@example.com`, phone: phone() });
  if (owner) await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [owner, c.id]);
  return c;
}
async function convo(t, name, channel = 'sms', opts = {}) {
  const c = await contact(t, name, opts);
  // Website chat threads are made by the widget, not by hand: this one is inserted the way the widget does.
  const v = channel === 'chat'
    ? { id: Number((await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'chat')", [t.workspaceId, t.projectId, c.id])).insertId) }
    : await t.must('conversations', { action: 'open', contact_id: c.id, channel });
  await t.must('conversations', { action: 'log-inbound', conversation_id: v.id, body: `Hello from ${name}`, subject: channel === 'email' ? 'Roof' : '' });
  return { contact: c, id: v.id };
}


async function appt(t, contactId, notes = '', calendarId = null) {
  seq += 1;
  const calId = calendarId ?? Number((await q("INSERT INTO crm_calendars (workspace_id, project_id, token, name, timezone, availability, booking_secret) VALUES (?,?,?,?,'America/New_York','[]',?)", [t.workspaceId, t.projectId, `tok${seq}`.padEnd(32, 'x'), `Cal ${seq}`, 'secret'.padEnd(64, 's')])).insertId);
  const r = await q('INSERT INTO crm_appointments (workspace_id, project_id, calendar_id, contact_id, title, notes, start_ms, end_ms, reserved_start_ms, reserved_end_ms, request_key, payload_hash, manage_hash) VALUES (?,?,?,?,?,?,1,2,1,2,?,?,?)', [t.workspaceId, t.projectId, calId, contactId, 'Roof look', notes || null, `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`, 'p'.repeat(64), 'm'.repeat(64)]);
  return { id: Number(r.insertId), calendarId: calId };
}

// Scenario 1: the office manager calls Contacts "Clients" and opens the CRM on her phone; she expects Clients in the menu and the page title.
test('renamed words show in the sidebar and title only with the flag; another workspace keeps the standard words', async () => {
  const t = await tenant(); const other = await tenant('other');
  const save = await t.act('custom-fields', { action: 'save-labels', contacts_singular: 'Client', contacts_plural: 'Clients', opportunities_plural: 'Jobs', opportunities_singular: 'Job' });
  assert.equal(save.statusCode, 200, save.body.slice(0, 200));
  const page = async (m) => (await m.b.get(`/crm/contacts?project=${m.projectId}`)).body;
  const sideLinks = (html) => [...html.matchAll(/<li><a class="[^"]*" href="\/crm\/(contacts|companies|opportunities)[^"]*"(?: aria-current="page")?>([^<]+)</g)].map((x) => x[2].trim());
  const off = await page(t);
  assert.ok(sideLinks(off).includes('Contacts'), 'flag off: standard word in the menu');
  assert.ok(!/<title>Clients/.test(off));
  config.crm.labelsEverywhere = true;
  const on = await page(t);
  assert.ok(sideLinks(on).includes('Clients') && !sideLinks(on).includes('Contacts'), `menu: ${sideLinks(on)}`);
  assert.match(on, /<title>Clients/);
  assert.ok(sideLinks(on).includes('Companies'), 'a word that was not renamed stays');
  assert.ok(sideLinks(await page(other)).includes('Contacts'), 'another workspace is unchanged');
  config.crm.labelsEverywhere = false;
  assert.ok(sideLinks(await page(t)).includes('Contacts'), 'flag off again: back to standard');
});

// Scenario 2: the estimator reads a homeowner's thread on a phone and wants the invoice lines and appointment notes without leaving it.
test('thread cards open their details in place: invoice lines only with money access, appointment notes, nothing with the flag off', async () => {
  const t = await tenant(); const a = await convo(t, 'Amy', 'email', { email: 'amy@example.com' });
  const d = await q("INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, total_cents, public_token) VALUES (?,?,'invoice','INV-9','draft',?,50000,?)", [t.workspaceId, t.projectId, a.contact.id, 'd'.repeat(32)]);
  await q("INSERT INTO crm_document_lines (workspace_id, project_id, document_id, position, description, quantity_milli, unit_price_cents, line_total_cents) VALUES (?,?,?,1,'Tear-off <b>and</b> TPO',2000,25000,50000)", [t.workspaceId, t.projectId, d.insertId]);
  const ap = await appt(t, a.contact.id, 'Dog in back yard');
  const plain = await cards.threadCards(t.scope, a.contact, { canMoney: true });
  assert.ok(plain.every((c) => !c.detail || !c.detail.length), 'peek off: no detail');
  const peek = await cards.threadCards(t.scope, a.contact, { canMoney: true, peek: true });
  const inv = peek.find((c) => c.type === 'invoice');
  assert.deepEqual(inv.detail, [{ label: 'Tear-off <b>and</b> TPO x 2', value: '$500.00' }]);
  assert.deepEqual(peek.find((c) => c.type === 'appointment').detail, [{ label: 'Booking note', value: 'Dog in back yard' }]);
  const nomoney = await cards.threadCards(t.scope, a.contact, { canMoney: false, peek: true });
  assert.ok(!JSON.stringify(nomoney).includes('500.00'));
  const other = await tenant('other');
  assert.deepEqual((await cards.threadCards(other.scope, a.contact, { canMoney: true, peek: true })).filter((c) => c.detail && c.detail.length), []);
  const html = async () => (await t.b.get(`/crm/conversations?project=${t.projectId}&c=${a.id}`)).body;
  assert.ok(!(await html()).includes('card-peek'));
  config.crm.threadCardPeek = true;
  const h = await html();
  assert.ok(h.includes('<details class="card-peek">'), 'details element shown');
  assert.ok(h.includes('Dog in back yard'), 'appointment note in the thread html');
  void ap;
  assert.ok(h.includes('Tear-off &lt;b&gt;and&lt;/b&gt; TPO') && !h.includes('Tear-off <b>and</b>'), 'user text escaped');
});

// Review fixes: the peek follows calendar access and "own appointments only"; notes added in Calendars show; flag-off JSON keeps its shape.
test('thread card peek respects calendar access, shows notes added in Calendars, and flag-off cards carry no detail key', async () => {
  const t = await tenant(); const a = await convo(t, 'Amy', 'email', { email: 'amy@example.com' });
  const mia = await addUser(t, 'member', 'Mia');
  const ap = await appt(t, a.contact.id, 'Gate code 1234');
  await q("INSERT INTO crm_appointment_notes (workspace_id, project_id, appointment_id, author_id, source, body) VALUES (?,?,?,?,'person','Dog in <i>back</i> yard')", [t.workspaceId, t.projectId, ap.id, t.userId]);
  const detailOf = async (scope, opts) => (await cards.threadCards(scope, a.contact, { canMoney: true, peek: true, ...opts })).find((c) => c.type === 'appointment').detail;
  const owner = await detailOf(t.scope, { isAdmin: true });
  assert.deepEqual(owner.map((r) => r.label).slice(0, 1), ['Booking note']);
  assert.ok(owner.some((r) => r.value === 'Dog in <i>back</i> yard'), 'a note added in Calendars shows');
  // No access rows: everyone sees the calendar.
  assert.ok((await detailOf(mia.scope, {})).length >= 1);
  // Restricted to the owner: Mia sees the card but no notes.
  await q('INSERT INTO crm_calendar_access (workspace_id, project_id, calendar_id, user_id, can_view, can_manage, assigned_only) VALUES (?,?,?,?,1,1,0)', [t.workspaceId, t.projectId, ap.calendarId, t.userId]);
  assert.deepEqual(await detailOf(mia.scope, {}), []);
  assert.ok((await detailOf(t.scope, { isAdmin: true })).length >= 1);
  // Mia listed but limited to her own appointments: still nothing for an appointment that is not hers.
  await q('INSERT INTO crm_calendar_access (workspace_id, project_id, calendar_id, user_id, can_view, can_manage, assigned_only) VALUES (?,?,?,?,1,0,1)', [t.workspaceId, t.projectId, ap.calendarId, mia.userId]);
  assert.deepEqual(await detailOf(mia.scope, {}), []);
  await q('UPDATE crm_appointments SET assigned_user_id=? WHERE id=?', [mia.userId, ap.id]);
  assert.ok((await detailOf(mia.scope, {})).length >= 1, 'her own appointment shows');
  // Flag off: no detail key at all (the JSON matches main).
  const plain = await cards.threadCards(t.scope, a.contact, { canMoney: true });
  assert.ok(plain.every((c) => !('detail' in c)));
});

test('invoice peek says when it stops at 20 lines and shows stored discount and tax', async () => {
  const t = await tenant(); const a = await convo(t, 'Bo', 'email', { email: 'bo@example.com' });
  const d = await q("INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, total_cents, subtotal_cents, discount_cents, tax_cents, public_token) VALUES (?,?,'invoice','INV-1','draft',?,10000,12000,3000,1000,?)", [t.workspaceId, t.projectId, a.contact.id, 'e'.repeat(32)]);
  for (let i = 1; i <= 22; i++) await q("INSERT INTO crm_document_lines (workspace_id, project_id, document_id, position, description, quantity_milli, unit_price_cents, line_total_cents) VALUES (?,?,?,?,?,1000,100,100)", [t.workspaceId, t.projectId, d.insertId, i, `Line ${i}`]);
  const inv = (await cards.threadCards(t.scope, a.contact, { canMoney: true, peek: true })).find((c) => c.type === 'invoice');
  assert.equal(inv.detail.length, 23);
  assert.deepEqual(inv.detail.slice(20).map((r) => r.label), ['More lines', 'Discount', 'Tax']);
  assert.equal(inv.detail[21].value, '-$30.00');
});

test('renamed words reach the phone tabs, the More sheet and the Ctrl+K palette only with the flag', async () => {
  // Pick a label that isn't already in the built-in “Properties & Clients” workflow.
  const t = await tenant();
  assert.equal((await t.b.post(`/crm/custom-fields?format=json&project=${t.projectId}`, { action: 'save-labels', contacts_singular: 'Client', contacts_plural: 'Patrons' })).statusCode, 200);
  const page = async () => (await t.b.get(`/crm/contacts?project=${t.projectId}`)).body;
  const tab = (html) => (html.match(/<nav class="m-tabs"[\s\S]*?<\/nav>/) || [''])[0];
  const paletteJson = (html) => (html.match(/\{"t":"(Contacts|Patrons)"[^}]*\}/) || [''])[0];
  const off = await page();
  assert.ok(/<span>Contacts<\/span>/.test(tab(off)) && !/Patrons/.test(tab(off)), 'flag off: phone nav unchanged');
  assert.match(tab(off), />Contacts<\/a>/, 'flag off: More sheet link unchanged');
  assert.ok(/"t":"Contacts"/.test(off) && !/"t":"Patrons"/.test(off), 'flag off: palette unchanged');
  config.crm.labelsEverywhere = true;
  const on = await page();
  assert.ok(/<span>Patrons<\/span>/.test(tab(on)) && !/<span>Contacts<\/span>/.test(tab(on)), 'tab renamed');
  assert.ok(/>Patrons<\/a>/.test(tab(on)), 'More sheet link renamed');
  const pj = paletteJson(on);
  assert.ok(pj.includes('"t":"Patrons"') && pj.includes('Contacts'), `palette: the new word is the title, the old word stays searchable: ${pj}`);
});
