// test/crm.events.test.js — GHL parity D-A5-103 (flag CRM_EVENTS on for this file): events over /api/v1/events and the public page
// /ev/<token>. Drafts are invisible to the public; a sign-up makes or matches a contact, respects capacity and the honeypot; two
// sign-ups for the last seat cannot both succeed; a repeat sign-up adds no row; every accepted sign-up gets the same answer, also when
// the address belongs to a deleted or merged contact; the public token is stored only as its hash; the sign-up list (names and emails)
// goes only to an owner or admin in a session; a viewer and a read-only key cannot write; another workspace and another project
// cannot read or change an event; a duplicate copies the setup but no sign-ups. Needs MariaDB:
// TEST_DATABASE_URL=.../rankhub_test_x node --test test/crm.events.test.js. Names and emails are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
// The flag is read when the app and its tools load (src/tools/index.js, src/api/v1.js), so it is set before either is imported.
const { config } = await import('../src/config.js');
config.crm.events = true;
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const team = await import('../src/field/team.js');
const { hashToken } = await import('../src/util/token-hash.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); config.crm.events = true; app = await buildApp({ logger: false }); });
after(async () => { config.crm.events = false; await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function tenant({ plan = 'pro' } = {}) {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `ev${seq}@example.com`, password: 'longenough123', workspaceName: `Ev ${seq}`, plan });
  const p1 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand one', `evone${seq}.example`])).insertId);
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand two', `evtwo${seq}.example`])).insertId);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, userId, p1, p2, b };
}
async function roleBrowser(t, role) {
  seq += 1;
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `${role}${seq}@example.com`, role, hashPassword('longenough123'), role]);
  return createBrowser(app, { cookie: `rh_session=${session(Number(r.insertId), t.workspaceId)}` });
}
const EVENT = { title: 'Spring open house', starts_at: '2030-05-04T18:30', ends_at: '2030-05-04T19:30', time_zone: 'America/New_York', location: 'Richmond, KY', tickets: 'Free', speakers: 'Marco Example', notices: 'Parking behind the building' };
const api = (t, path) => `/api/v1/events${path}?project=${t.p1}`;
// Creating returns the public token once. Every test keeps it from there.
async function createEvent(t, extra = {}) {
  const r = await t.b.post(api(t, ''), { ...EVENT, ...extra });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  return r.json();
}
const publish = (t, id) => t.b.post(api(t, '/status'), { event_id: id, status: 'published' });
const publicOf = async (token) => app.inject({ method: 'GET', url: `/ev/${token}` });
const signup = (token, body) => app.inject({ method: 'POST', url: `/ev/${token}/register`, payload: body, headers: { 'user-agent': 'TestBrowser/1' } });
const countOf = async (sql, p = []) => Number((await q(sql, p))[0].n);

test('an owner creates an event: the token comes back once, the list shows only its hint, the database holds only its hash', async () => {
  const t = await tenant({ plan: 'pro' });
  const made = await createEvent(t);
  assert.ok(made.id);
  assert.match(made.token, /^[a-f0-9]{32}$/, 'the public token is returned on create');
  assert.match(made.public_url, /\/ev\/[a-f0-9]{32}$/);
  assert.match(made.embed, /^<iframe src=/);
  const one = (await t.b.get(api(t, `/${made.id}`))).json();
  assert.equal(one.status, 'draft');
  assert.equal(one.slug, 'spring-open-house');
  assert.equal(one.tickets[0].name, 'Free');
  assert.equal(one.token, undefined, 'a later read never returns the token');
  assert.equal(one.token_hash, undefined, 'nor its hash');
  assert.equal(one.public_url, undefined, 'nor an address built from it');
  assert.equal(one.token_hint, made.token.slice(-6));
  assert.equal(one.state, 'upcoming');
  const row = (await q('SELECT token_hash FROM crm_events WHERE id=?', [made.id]))[0];
  assert.equal(row.token_hash, hashToken(made.token), 'the stored value is the SHA-256 of the token');
  assert.equal(await countOf('SELECT COUNT(*) n FROM crm_events WHERE token_hash=?', [made.token]), 0, 'the raw token is not stored');
  assert.equal(await countOf("SELECT COUNT(*) n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='crm_events' AND column_name='token'"), 0, 'there is no token column');
  const list = (await t.b.get(api(t, ''))).json();
  assert.deepEqual(list.map((e) => e.id), [made.id]);
  assert.equal(list[0].token_hash, undefined);
  const page = await t.b.get(`/crm/events?project=${t.p1}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Source: <strong>own CRM records/);
});

test('a draft is invisible to the public; publishing shows the page with its tickets and speakers', async () => {
  const t = await tenant();
  const made = await createEvent(t);
  assert.equal((await publicOf(made.token)).statusCode, 404, 'a draft page is not found');
  const pub = await publish(t, made.id);
  assert.equal(pub.statusCode, 200, pub.body.slice(0, 200));
  const page = await publicOf(made.token);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Spring open house/);
  assert.match(page.body, /Marco Example/);
  assert.match(page.body, /name="website"/, 'the honeypot is on the form');
  assert.match(page.body, new RegExp(`action="/ev/${made.token}/register"`), 'the form posts to the token the visitor used');
  assert.equal(/<script/i.test(page.body), false, 'the page carries no script');
  assert.equal((await publicOf('0'.repeat(32))).statusCode, 404);
});

test('a free sign-up makes a contact once, counts attendees, and is refused past the event capacity and a sold-out ticket', async () => {
  const t = await tenant();
  const made = await createEvent(t, { capacity: '3', tickets: 'General | 2\nBalcony' });
  await publish(t, made.id);
  const tickets = (await t.b.get(api(t, `/${made.id}`))).json().tickets;
  const general = String(tickets.find((x) => x.name === 'General').id);
  const balcony = String(tickets.find((x) => x.name === 'Balcony').id);
  const ok1 = await signup(made.token, { name: 'Dana Guest', email: 'Dana@Example.com', attendees: '2', ticket_id: general });
  assert.equal(ok1.statusCode, 303, ok1.body.slice(0, 200));
  assert.match(ok1.headers.location, /done=1/);
  const again = await signup(made.token, { name: 'Dana Guest', email: 'dana@example.com', attendees: '1', ticket_id: balcony });
  assert.match(again.headers.location, /done=1/, 'the second sign-up of the same person is accepted');
  assert.equal(await countOf("SELECT COUNT(*) n FROM crm_contacts WHERE email='dana@example.com'"), 1, 'one contact for one email');
  const refused = await signup(made.token, { name: 'Eli Guest', email: 'eli@example.com', attendees: '1', ticket_id: general });
  assert.match(refused.headers.location, /err=soldout/, 'the General ticket has 2 seats and both are taken');
  const full = await signup(made.token, { name: 'Fay Guest', email: 'fay@example.com', attendees: '2', ticket_id: balcony });
  assert.match(full.headers.location, /err=full/, 'the event has 3 seats, 2 are taken, a party of 2 does not fit');
  assert.equal(await countOf('SELECT COUNT(*) n FROM crm_event_registrations'), 1, 'only the first sign-up is a row (the repeat adds none)');
  assert.equal(await countOf('SELECT COALESCE(SUM(attendees),0) n FROM crm_event_registrations'), 2);
  assert.equal(await countOf("SELECT COUNT(*) n FROM crm_contacts WHERE email IN ('eli@example.com','fay@example.com')"), 0, 'a refused sign-up makes no contact');
  assert.equal((await q("SELECT source FROM crm_contacts WHERE email='dana@example.com'"))[0].source, 'event');
});

test('two sign-ups for the last seat at the same time: exactly one succeeds', async () => {
  const t = await tenant();
  const made = await createEvent(t, { capacity: '1' });
  await publish(t, made.id);
  const [a, b] = await Promise.all([
    signup(made.token, { name: 'Ana One', email: 'ana1@example.com', attendees: '1' }),
    signup(made.token, { name: 'Ben Two', email: 'ben2@example.com', attendees: '1' }),
  ]);
  const answers = [a.headers.location, b.headers.location].sort();
  assert.equal(answers.filter((l) => /done=1/.test(l)).length, 1, `exactly one sign-up succeeds: ${answers.join(' | ')}`);
  assert.equal(answers.filter((l) => /err=full/.test(l)).length, 1, 'the other is refused as full');
  assert.equal(await countOf('SELECT COUNT(*) n FROM crm_event_registrations'), 1, 'one seat, one row');
});

test('a repeat sign-up of the same person adds no second row and no second event', async () => {
  const t = await tenant();
  const made = await createEvent(t, { capacity: '5' });
  await publish(t, made.id);
  for (let i = 0; i < 3; i++) {
    const r = await signup(made.token, { name: 'Rae Repeat', email: 'rae@example.com', attendees: '1' });
    assert.match(r.headers.location, /done=1/);
  }
  assert.equal(await countOf('SELECT COUNT(*) n FROM crm_event_registrations'), 1);
});

test('the same answer for a new email, a known email, a deleted contact\'s email and a merged contact\'s email', async () => {
  const t = await tenant();
  const made = await createEvent(t, { capacity: '50' });
  await publish(t, made.id);
  await q("INSERT INTO crm_contacts (workspace_id, project_id, name, email, source) VALUES (?,?,?,?,?)", [t.workspaceId, t.p1, 'Known Kim', 'known@example.com', 'manual']);
  await q("INSERT INTO crm_contacts (workspace_id, project_id, name, email, deleted_at) VALUES (?,?,?,?,NOW())", [t.workspaceId, t.p1, 'Gone Gil', 'gone@example.com']);
  const keep = await q("INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)", [t.workspaceId, t.p1, 'Kept Kay', 'kept@example.com']);
  await q("INSERT INTO crm_contacts (workspace_id, project_id, name, email, merged_into_id) VALUES (?,?,?,?,?)", [t.workspaceId, t.p1, 'Merged Mo', 'merged@example.com', Number(keep.insertId)]);
  const answers = [];
  for (const email of ['brand-new@example.com', 'known@example.com', 'gone@example.com', 'merged@example.com']) {
    const r = await signup(made.token, { name: 'Same Shape', email, attendees: '1' });
    answers.push({ status: r.statusCode, location: r.headers.location, body: r.body });
  }
  for (const a of answers) {
    assert.equal(a.status, 303);
    assert.equal(a.location, answers[0].location, 'every accepted sign-up gets the same address back');
    assert.equal(a.body, answers[0].body);
  }
  assert.equal(await countOf("SELECT COUNT(*) n FROM crm_contacts WHERE email='gone@example.com'"), 1, 'the deleted contact is still the only one with that address (no new contact)');
  assert.equal(await countOf("SELECT COUNT(*) n FROM crm_contacts WHERE email='merged@example.com'"), 1);
  assert.equal(await countOf('SELECT COUNT(*) n FROM crm_event_registrations'), 2, 'the new address and the known one are registered; the deleted and merged ones are not');
});

test('the public page shows only its fixed messages, chosen by code; any other text in err is ignored', async () => {
  const t = await tenant();
  const made = await createEvent(t);
  await publish(t, made.id);
  const full = await app.inject({ method: 'GET', url: `/ev/${made.token}?err=full` });
  assert.match(full.body, /This event is full\./);
  const evil = await app.inject({ method: 'GET', url: `/ev/${made.token}?err=${encodeURIComponent('<img src=x onerror=alert(1)>')}` });
  assert.equal(evil.body.includes('onerror'), false, 'raw text is never reflected');
  assert.equal(evil.body.includes('class="err"'), false, 'an unknown code shows no message');
  const bad = await signup(made.token, { name: '', email: 'x@example.com', attendees: '1' });
  assert.match(bad.headers.location, /err=name$/, 'the refused sign-up carries a code, not text');
  assert.equal(bad.headers.location.includes(' '), false);
});

test('a per-email limit: the sixth sign-up for one address in an hour is refused, the others are not', async () => {
  const t = await tenant();
  const made = await createEvent(t, { capacity: '50' });
  await publish(t, made.id);
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await signup(made.token, { name: 'Limited', email: 'limit-me@example.com', attendees: '1' })).statusCode);
  assert.deepEqual(codes.slice(0, 5), [303, 303, 303, 303, 303]);
  assert.equal(codes[5], 429, 'the sixth is refused');
});

test('a ticket with seats is sold out on its own, even when the event has room', async () => {
  const t = await tenant();
  const made = await createEvent(t, { tickets: 'General | 2' });
  await publish(t, made.id);
  const general = String((await t.b.get(api(t, `/${made.id}`))).json().tickets[0].id);
  const big = await signup(made.token, { name: 'Hal Guest', email: 'hal@example.com', attendees: '3', ticket_id: general });
  assert.match(big.headers.location, /err=(attendees|soldout)/, 'three people do not fit a two-seat ticket');
  const two = await signup(made.token, { name: 'Hal Guest', email: 'hal@example.com', attendees: '2', ticket_id: general });
  assert.match(two.headers.location, /done=1/);
});

test('the honeypot answers as a success and records nothing', async () => {
  const t = await tenant();
  const made = await createEvent(t);
  await publish(t, made.id);
  const r = await signup(made.token, { name: 'Bot', email: 'bot@example.com', attendees: '1', website: 'http://spam.example' });
  assert.equal(r.statusCode, 303);
  assert.equal(await countOf('SELECT COUNT(*) n FROM crm_event_registrations'), 0);
  assert.equal(await countOf("SELECT COUNT(*) n FROM crm_contacts WHERE email='bot@example.com'"), 0);
});

test('a token rotated by save is the only one that works afterwards', async () => {
  const t = await tenant();
  const made = await createEvent(t);
  await publish(t, made.id);
  // A save without a status makes the event a draft (existing behaviour), so the rotation keeps it published on purpose.
  const rot = await t.b.post(api(t, ''), { event_id: made.id, ...EVENT, status: 'published', rotate_token: true });
  assert.equal(rot.statusCode, 200, rot.body.slice(0, 200));
  const fresh = rot.json().token;
  assert.match(fresh, /^[a-f0-9]{32}$/);
  assert.notEqual(fresh, made.token);
  assert.equal((await publicOf(made.token)).statusCode, 404, 'the old address stops working');
  assert.equal((await publicOf(fresh)).statusCode, 200);
});

test('the sign-up list (names and emails) goes to an owner or admin in a session; a read key gets counts only', async () => {
  const t = await tenant();
  const made = await createEvent(t, { capacity: '50' });
  await publish(t, made.id);
  await signup(made.token, { name: 'Nia Private', email: 'nia@example.com', attendees: '2' });
  const owner = (await t.b.get(api(t, `/${made.id}`))).json();
  assert.equal(owner.registrations.length, 1, 'an owner sees the sign-up');
  assert.equal(owner.registrations[0].contact_email, 'nia@example.com');
  const { raw } = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'read only', scopes: ['read'] });
  const key = await app.inject({ method: 'GET', url: api(t, `/${made.id}`), headers: { authorization: `Bearer ${raw}` } });
  assert.equal(key.statusCode, 200, key.body.slice(0, 200));
  const body = key.json();
  assert.equal(body.registrations, undefined, 'a read key gets no list');
  assert.equal(body.signups.count, 1, 'it gets the count');
  assert.equal(body.signups.attendees, 2);
  assert.equal(key.body.includes('nia@example.com'), false, 'no email reaches a read key');
  assert.equal(key.body.includes('Nia Private'), false, 'no name reaches a read key');
});

test('a viewer reads but cannot change an event; a read-only key cannot write', async () => {
  const t = await tenant();
  const made = await createEvent(t);
  const v = await roleBrowser(t, 'viewer');
  assert.equal((await v.get(api(t, ''))).statusCode, 200, 'a viewer may read');
  const denied = await v.post(api(t, ''), { ...EVENT, title: 'Sneaky' });
  assert.equal(denied.statusCode, 403, denied.body.slice(0, 200));
  assert.equal(await countOf("SELECT COUNT(*) n FROM crm_events WHERE title='Sneaky'"), 0);
  const { raw } = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'read only', scopes: ['read'] });
  const ro = await app.inject({ method: 'POST', url: api(t, '/status'), headers: { authorization: `Bearer ${raw}` }, payload: { event_id: made.id, status: 'published' } });
  assert.equal(ro.statusCode, 403, ro.body.slice(0, 200));
  assert.equal((await q('SELECT status FROM crm_events WHERE id=?', [made.id]))[0].status, 'draft');
});

test('another workspace and another project of the same workspace cannot read or change an event', async () => {
  const a = await tenant();
  const b = await tenant();
  const made = await createEvent(a);
  assert.equal((await b.b.get(`/api/v1/events/${made.id}?project=${b.p1}`)).statusCode, 404);
  assert.equal((await b.b.post(`/api/v1/events/status?project=${b.p1}`, { event_id: made.id, status: 'published' })).statusCode, 404);
  assert.equal((await a.b.get(`/api/v1/events/${made.id}?project=${a.p2}`)).statusCode, 404, 'the second project of the same workspace');
  assert.equal((await a.b.post(`/api/v1/events/status?project=${a.p2}`, { event_id: made.id, status: 'published' })).statusCode, 404);
  assert.equal((await q('SELECT status FROM crm_events WHERE id=?', [made.id]))[0].status, 'draft');
  assert.equal((await b.b.get(`/api/v1/events?project=${b.p1}`)).json().length, 0);
});

test('a duplicate is a new draft with its own address and token, the same tickets, and no sign-ups', async () => {
  const t = await tenant();
  const made = await createEvent(t, { tickets: 'General | 40' });
  await publish(t, made.id);
  const general = String((await t.b.get(api(t, `/${made.id}`))).json().tickets[0].id);
  await signup(made.token, { name: 'Gus Guest', email: 'gus@example.com', attendees: '1', ticket_id: general });
  const copy = await t.b.post(api(t, '/duplicate'), { event_id: made.id });
  assert.equal(copy.statusCode, 200, copy.body.slice(0, 200));
  assert.match(copy.json().token, /^[a-f0-9]{32}$/, 'the copy gets its own token, returned once');
  assert.notEqual(copy.json().token, made.token);
  const c = (await t.b.get(api(t, `/${copy.json().id}`))).json();
  assert.equal(c.status, 'draft');
  assert.equal(c.slug, 'spring-open-house-copy');
  assert.equal(c.token, undefined);
  assert.equal(c.token_hint, copy.json().token.slice(-6));
  assert.equal(c.tickets[0].name, 'General');
  assert.equal(c.signups.count, 0, 'no sign-ups are copied');
});

test('bad input is refused with the reason, and nothing is saved', async () => {
  const t = await tenant();
  const r = await t.b.post(api(t, ''), { ...EVENT, ends_at: '2030-05-04T17:00' });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().message, /after the start/);
  assert.equal(await countOf('SELECT COUNT(*) n FROM crm_events'), 0);
});

test('the registrations table keeps one row per event and contact, and an index on the ticket', async () => {
  const idx = await q("SELECT index_name, non_unique, column_name FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='crm_event_registrations' AND index_name<>'PRIMARY'");
  const uniq = idx.filter((r) => Number(r.non_unique) === 0).map((r) => r.column_name);
  assert.deepEqual(uniq.sort(), ['contact_id', 'event_id'].sort(), 'a unique key on (event_id, contact_id)');
  assert.ok(idx.some((r) => r.column_name === 'ticket_id'), 'an index on ticket_id');
});

test('an owner\'s write-scope API key is refused on every event write, and reads still work for it', async () => {
  const t = await tenant();
  const made = await createEvent(t);
  const { raw } = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'owner write', scopes: ['read', 'write'] });
  const auth = { authorization: `Bearer ${raw}` };
  const keyCreate = await app.inject({ method: 'POST', url: api(t, ''), headers: auth, payload: { ...EVENT, title: 'Key made' } });
  assert.equal(keyCreate.statusCode, 403, keyCreate.body.slice(0, 200));
  const keyStatus = await app.inject({ method: 'POST', url: api(t, '/status'), headers: auth, payload: { event_id: made.id, status: 'published' } });
  assert.equal(keyStatus.statusCode, 403, keyStatus.body.slice(0, 200));
  const keyCopy = await app.inject({ method: 'POST', url: api(t, '/duplicate'), headers: auth, payload: { event_id: made.id } });
  assert.equal(keyCopy.statusCode, 403, keyCopy.body.slice(0, 200));
  const keyRotate = await app.inject({ method: 'POST', url: api(t, ''), headers: auth, payload: { event_id: made.id, ...EVENT, status: 'published', rotate_token: true } });
  assert.equal(keyRotate.statusCode, 403, keyRotate.body.slice(0, 200));
  assert.equal(await countOf("SELECT COUNT(*) n FROM crm_events WHERE title='Key made'"), 0, 'no event was made by the key');
  assert.equal((await q('SELECT status FROM crm_events WHERE id=?', [made.id]))[0].status, 'draft', 'the key did not publish it');
  const read = await app.inject({ method: 'GET', url: api(t, `/${made.id}`), headers: auth });
  assert.equal(read.statusCode, 200, 'a key still reads');
  const owner = await t.b.post(api(t, '/status'), { event_id: made.id, status: 'published' });
  assert.equal(owner.statusCode, 200, 'the owner signed in still can');
});

test('two sign-ups for one new email at the same moment make one contact and one registration', async () => {
  const t = await tenant();
  const made = await createEvent(t, { capacity: '50' });
  await publish(t, made.id);
  const body = { name: 'Nora New', email: 'nora-new@example.com', attendees: '1' };
  const [a, b] = await Promise.all([signup(made.token, body), signup(made.token, body)]);
  assert.match(a.headers.location, /done=1/, a.headers.location);
  assert.match(b.headers.location, /done=1/, b.headers.location);
  assert.equal(await countOf("SELECT COUNT(*) n FROM crm_contacts WHERE email='nora-new@example.com'"), 1, 'one contact for the address');
  assert.equal(await countOf('SELECT COUNT(*) n FROM crm_event_registrations'), 1, 'one registration');
});

test('a login limited to its own contacts sees the count of sign-ups, but not the names of contacts it does not own', async () => {
  const t = await tenant();
  const made = await createEvent(t, { capacity: '50' });
  await publish(t, made.id);
  await signup(made.token, { name: 'Open Olive', email: 'olive@example.com', attendees: '1' });
  await signup(made.token, { name: 'Owned Oscar', email: 'oscar@example.com', attendees: '2' });
  const scope = { workspaceId: t.workspaceId, projectId: t.p1, userId: t.userId, role: 'owner', admin: true };
  const role = await team.createRole(scope, { name: 'Own contacts only', permissions: ['jobs.view', 'crm.assigned_only'] });
  seq += 1;
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `limited${seq}@example.com`, 'Lia Limited', hashPassword('longenough123'), 'member']);
  const limitedId = Number(r.insertId);
  await team.setUserRole(scope, { user_id: limitedId, role_id: role.id });
  await q("UPDATE crm_contacts SET owner_id=? WHERE email='oscar@example.com'", [limitedId]);
  const lim = createBrowser(app, { cookie: `rh_session=${session(limitedId, t.workspaceId)}` });
  const page = await lim.get(`/crm/events?format=json&project=${t.p1}&event=${made.id}`);
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.ok(page.body.includes('Owned Oscar'), 'the owned contact is shown');
  assert.equal(page.body.includes('Open Olive'), false, 'a contact the login does not own is not shown');
  assert.equal(page.body.includes('olive@example.com'), false, 'nor its email');
  const owner = await t.b.get(`/crm/events?format=json&project=${t.p1}&event=${made.id}`);
  assert.ok(owner.body.includes('Open Olive'), 'control: an owner sees every sign-up');
  const counts = await readCounts(made.id, scope);
  assert.equal(counts.count, 2, 'the total count is the whole event');
  assert.equal(counts.attendees, 3);
});

async function readCounts(id, scope) {
  const { readEvent } = await import('../src/crm/event-pages.js');
  const e = await readEvent(scope, id);
  return e.signups;
}
