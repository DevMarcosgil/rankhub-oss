// test/crm.lane-j.test.js - lane J (W10.9): usage scenarios for the developer log and project lists, one end to end test each. Needs MariaDB.
//   1 Office manager logs a customer's reply that came in on her own phone (the "Log as received" button on the thread, D-A6-081).
//   2 Marcos checks which webhook deliveries failed and filters the log on Connections (GHL-246; read only, no resend).
//   3 Office manager starts an offer timer from a ready-made preset (D-A6-085).
//   4 Estimator runs "Johnson roof tear-off" as a list; the crew lead sees what is on his plate and moves cards on a phone (D-A1-063);
//     a private list is hidden from members, and no other workspace or project can read it.
// Names and addresses are fixtures. Nothing here sends a message.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { config } = await import('../src/config.js');
Object.assign(config.crm, { projectLists: true, webhookLogFilter: true, countdownTemplates: true });
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { tx, createContact } = await import('../src/crm/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { for (const k of ['projectLists', 'webhookLogFilter', 'countdownTemplates']) config.crm[k] = false; await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `lj${seq}@example.com`, password: 'longenough123', workspaceName: `LaneJ ${seq}` });
  const p1 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Roofing', `ljone${seq}.example`])).insertId);
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Realty', `ljtwo${seq}.example`])).insertId);
  const mk = (uid) => createBrowser(app, { cookie: `rh_session=${session(uid, workspaceId)}` });
  return { workspaceId, userId, p1, p2, owner: mk(userId), mk };
}
async function login(t, role) {
  seq += 1;
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `${role}${seq}@example.com`, `${role} ${seq}`, hashPassword('longenough123'), role]);
  const id = Number(r.insertId);
  return { id, b: t.mk(id) };
}
const url = (path, pid, extra = '') => `${path}?format=json&project=${pid}${extra}`;

test('scenario 1: logging a reply that came in on another phone puts it on the thread and sends nothing', async () => {
  const t = await tenant();
  const scope = { workspaceId: t.workspaceId, projectId: t.p1, userId: t.userId, role: 'owner' };
  const c = await tx((db) => createContact(db, scope, { name: 'Dana Fixture', phone: '+15555550142' }));
  const open = await t.owner.post(url('/crm/conversations', t.p1), { action: 'open', contact_id: c.id, channel: 'sms' });
  assert.equal(open.statusCode, 200, open.body.slice(0, 300));
  const convId = open.json().result.id;
  const before = Number((await one("SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=? AND direction='outbound'", [t.workspaceId])).n);
  const page = await t.owner.get(url('/crm/conversations', t.p1, `&c=${convId}`));
  assert.equal(page.statusCode, 200);
  const html = await t.owner.get(`/crm/conversations?project=${t.p1}&c=${convId}`);
  assert.match(html.body, /value="log-inbound"/, 'the Log as received button is on the thread');
  const log = await t.owner.post(url('/crm/conversations', t.p1), { action: 'log-inbound', conversation_id: convId, body: 'Can you come Thursday instead?' });
  assert.equal(log.statusCode, 200, log.body.slice(0, 300));
  const thread = (await t.owner.get(url('/crm/conversations', t.p1, `&c=${convId}`))).json().extra.thread;
  const m = thread.messages.find((x) => x.body === 'Can you come Thursday instead?');
  assert.ok(m && m.direction === 'inbound');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=? AND direction='outbound'", [t.workspaceId])).n), before, 'nothing was sent');
});

test('scenario 2: Connections shows how many deliveries failed and filters to them; another project stays out', async () => {
  const t = await tenant();
  const ep = Number((await q("INSERT INTO crm_webhook_endpoints (workspace_id, project_id, name, url, secret) VALUES (?,?,'Zap One','https://hooks.example.com/a','s')", [t.workspaceId, t.p1])).insertId);
  const other = Number((await q("INSERT INTO crm_webhook_endpoints (workspace_id, project_id, name, url, secret) VALUES (?,?,'Realty hook','https://hooks.example.com/b','s')", [t.workspaceId, t.p2])).insertId);
  const add = (pid, e, key, event, status, code) => q('INSERT INTO crm_webhook_deliveries (workspace_id, project_id, endpoint_id, delivery_key, event, attempt, status, status_code, ms, error) VALUES (?,?,?,?,?,1,?,?,12,?)', [t.workspaceId, pid, e, key, event, status, code, status === 'ok' ? '' : 'HTTP 500']);
  await add(t.p1, ep, 'k1', 'contact.created', 'ok', 200);
  await add(t.p1, ep, 'k2', 'job.won', 'failed', 500);
  await add(t.p1, ep, 'k3', 'job.won', 'failed', 502);
  await add(t.p2, other, 'k4', 'listing.sold', 'failed', 500);
  const all = (await t.owner.get(url('/crm/workflows', t.p1, '&tab=connections'))).json().extra;
  assert.equal(all.deliveryFilter.counts.failed, 2, 'the count is for this project only');
  assert.equal(all.deliveries.length, 3);
  const failed = (await t.owner.get(url('/crm/workflows', t.p1, '&tab=connections&dstatus=failed'))).json().extra;
  assert.deepEqual(failed.deliveries.map((d) => d.status), ['failed', 'failed']);
  assert.equal(failed.deliveryFilter.total, 2);
  const byEvent = (await t.owner.get(url('/crm/workflows', t.p1, '&tab=connections&devent=created'))).json().extra;
  assert.equal(byEvent.deliveries.length, 1);
  const foreign = (await t.owner.get(url('/crm/workflows', t.p1, `&tab=connections&dendpoint=${other}`))).json().extra;
  assert.equal(foreign.deliveries.length, 0, 'an endpoint of another project matches nothing');
  const junk = await t.owner.get(url('/crm/workflows', t.p1, "&tab=connections&dstatus=x'%20OR%201=1&dendpoint=abc"));
  assert.equal(junk.statusCode, 200);
  const html = await t.owner.get(`/crm/workflows?project=${t.p1}&tab=connections&dstatus=failed`);
  assert.match(html.body, /data-delivery-filter/);
});

test('scenario 3: a ready-made timer fills the form, and saving it makes a real timer', async () => {
  const t = await tenant();
  const page = (await t.owner.get(url('/crm/countdown-timers', t.p1, '&add=1&template=offer-24h'))).json().extra;
  assert.ok(page.templates.length >= 4);
  assert.equal(page.prefill.kind, 'duration');
  assert.equal(page.prefill.duration_min, 1440);
  const blank = (await t.owner.get(url('/crm/countdown-timers', t.p1, '&add=1&template=nope'))).json().extra;
  assert.equal(blank.prefill, null, 'an unknown preset opens the blank form');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_countdown_timers WHERE workspace_id=?', [t.workspaceId])).n), 0, 'opening a preset saves nothing');
  const saved = await t.owner.post(url('/crm/countdown-timers', t.p1), { action: 'save-timer', ...page.prefill });
  assert.equal(saved.statusCode, 200, saved.body.slice(0, 300));
  const row = await one('SELECT * FROM crm_countdown_timers WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.p1]);
  assert.equal(row.kind, 'duration');
  assert.equal(Number(row.duration_min), 1440);
});

test('scenario 4: a roof job as a project list, from estimator to crew lead on a phone', async () => {
  const t = await tenant();
  const crew = await login(t, 'member');
  const other = await login(t, 'member');
  const viewer = await login(t, 'viewer');
  const empty = (await t.owner.get(url('/crm/project-lists', t.p1))).json().extra;
  assert.deepEqual(empty.lists, [], 'the default screen with no lists');
  const made = await t.owner.post(url('/crm/project-lists', t.p1), { action: 'save-list', name: 'Johnson roof tear-off' });
  assert.equal(made.statusCode, 200, made.body.slice(0, 300));
  const listId = made.json().result.id;
  const add = (title, extra = {}) => t.owner.post(url('/crm/project-lists', t.p1), { action: 'save-item', list_id: listId, title, ...extra });
  assert.equal((await add('Order shingles', { assignee_id: crew.id, due_date: '2020-01-02' })).statusCode, 200);
  assert.equal((await add('Book dumpster', { assignee_id: other.id })).statusCode, 200);
  assert.equal((await add('<script>alert(1)</script>', { assignee_id: crew.id })).statusCode, 200);
  assert.equal((await add('Bad', { due_date: '2026-02-31' })).statusCode, 400);
  assert.equal((await add('Bad', { status: 'bogus' })).statusCode, 400);
  // The crew lead opens the page: his own items come first, the other member's item is not in that list.
  const mine = (await crew.b.get(url('/crm/project-lists', t.p1))).json().extra;
  assert.equal(mine.mine.length, 2);
  assert.ok(mine.mine[0].overdue && mine.mine[0].title === 'Order shingles', 'soonest due first, marked overdue');
  assert.equal(mine.lists[0].open_items, 3);
  // He moves a card with one tap.
  const card = mine.mine[0].id;
  assert.equal((await crew.b.post(url('/crm/project-lists', t.p1), { action: 'move-item', item_id: card, status: 'doing' })).statusCode, 200);
  assert.equal((await crew.b.post(url('/crm/project-lists', t.p1), { action: 'move-item', item_id: card, status: 'done' })).statusCode, 200);
  const board = (await crew.b.get(url('/crm/project-lists', t.p1, `&list=${listId}`))).json().extra.board;
  assert.deepEqual(board.columns.map((c) => c.items.length), [2, 0, 0, 1]);
  assert.ok((await one('SELECT done_at FROM crm_project_items WHERE id=?', [card])).done_at, 'done_at is stamped');
  assert.equal((await crew.b.post(url('/crm/project-lists', t.p1), { action: 'move-item', item_id: card, status: 'todo' })).statusCode, 200);
  assert.equal((await one('SELECT done_at FROM crm_project_items WHERE id=?', [card])).done_at, null, 'reopening clears done_at');
  // Escaping: the page holds the script text only escaped.
  const html = await crew.b.get(`/crm/project-lists?project=${t.p1}&list=${listId}`);

  assert.ok(!html.body.includes('<script>alert(1)</script>') && html.body.includes('&lt;script&gt;alert(1)'));
  const lp = await crew.b.get(`/crm/project-lists?project=${t.p1}`);
  assert.equal(lp.statusCode, 200);
  assert.match(lp.body, /data-my-items/);
  // Removing an item hides it and keeps the row.
  assert.equal((await crew.b.post(url('/crm/project-lists', t.p1), { action: 'archive-item', item_id: card })).statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_project_items WHERE id=?', [card])).n), 1);
  // A viewer reads but cannot change anything.
  assert.equal((await viewer.b.get(url('/crm/project-lists', t.p1))).statusCode, 200);
  assert.equal((await viewer.b.post(url('/crm/project-lists', t.p1), { action: 'save-list', name: 'Nope' })).statusCode, 403);
  // Private list: the maker and the owner see it, another member does not (404 by id).
  const priv = (await crew.b.post(url('/crm/project-lists', t.p1), { action: 'save-list', name: 'Crew pay notes', private: '1' })).json().result.id;
  assert.equal((await other.b.get(url('/crm/project-lists', t.p1, `&list=${priv}`))).json().extra.notFound, true);
  assert.equal((await other.b.get(url('/crm/project-lists', t.p1))).json().extra.lists.some((l) => l.id === priv), false);
  assert.equal((await other.b.post(url('/crm/project-lists', t.p1), { action: 'save-item', list_id: priv, title: 'x' })).statusCode, 404);
  assert.equal((await t.owner.get(url('/crm/project-lists', t.p1, `&list=${priv}`))).json().extra.board.list.name, 'Crew pay notes');
  // Another project of the same workspace, and another workspace, cannot read or move these rows.
  assert.equal((await t.owner.get(url('/crm/project-lists', t.p2, `&list=${listId}`))).json().extra.notFound, true);
  assert.equal((await t.owner.post(url('/crm/project-lists', t.p2), { action: 'move-item', item_id: card, status: 'doing' })).statusCode, 404);
  const x = await tenant();
  assert.equal((await x.owner.get(url('/crm/project-lists', x.p1, `&list=${listId}`))).json().extra.notFound, true);
  assert.equal((await x.owner.post(url('/crm/project-lists', x.p1), { action: 'save-item', list_id: listId, title: 'x' })).statusCode, 404);
  // An assignee from another workspace is refused.
  assert.equal((await add('Cross', { assignee_id: x.userId })).statusCode, 404);
  // Archiving a list moves it to the Archived tab, items kept.
  assert.equal((await t.owner.post(url('/crm/project-lists', t.p1), { action: 'archive-list', list_id: listId })).statusCode, 200);
  assert.equal((await t.owner.get(url('/crm/project-lists', t.p1, '&tab=archived'))).json().extra.lists.length, 1);
});

test('review fixes: a private list never shows in the activity feed; restricted logins and contacts; edit, restore, mine, retry counts', async () => {
  const t = await tenant();
  const crew = await login(t, 'member');
  const other = await login(t, 'member');
  const P = (b, body) => b.post(url('/crm/project-lists', t.p1), body);
  // 1 privacy of the activity feed
  const priv = (await P(crew.b, { action: 'save-list', name: 'Crew pay notes', private: '1' })).json().result.id;
  const it = (await P(crew.b, { action: 'save-item', list_id: priv, title: 'Raise for Jose' })).json().result.id;
  await P(crew.b, { action: 'move-item', item_id: it, status: 'doing' });
  await P(crew.b, { action: 'archive-item', item_id: it });
  const feed = JSON.stringify((await other.b.get(url('/crm/contacts', t.p1))).json());
  assert.ok(!feed.includes('Crew pay notes') && !feed.includes('Raise for Jose'), 'private names stay out of the activity feed');
  const pub = (await P(crew.b, { action: 'save-list', name: 'Open houses' })).json().result.id;
  await P(crew.b, { action: 'save-item', list_id: pub, title: 'Print flyers' });
  assert.ok(JSON.stringify((await other.b.get(url('/crm/contacts', t.p1))).json()).includes('Print flyers'), 'public lists still log');
  // rename keeps private
  assert.equal((await P(crew.b, { action: 'save-list', list_id: priv, name: 'Crew notes 2' })).statusCode, 200);
  assert.equal(Number((await one('SELECT private FROM crm_project_lists WHERE id=?', [priv])).private), 1, 'a rename keeps the list private');
  // 3 restore
  assert.equal((await crew.b.get(url('/crm/project-lists', t.p1, `&list=${priv}&removed=1`))).json().extra.removed.length, 1);
  assert.equal((await P(crew.b, { action: 'archive-item', item_id: it, archived: '0' })).statusCode, 200);
  assert.equal((await crew.b.get(url('/crm/project-lists', t.p1, `&list=${priv}`))).json().extra.board.total, 1);
  assert.equal((await one("SELECT COUNT(*) AS n FROM crm_activity WHERE workspace_id=? AND action='project_item.archived'", [t.workspaceId])).n > 0, true);
  // 2 contact scoping for a login limited to its own contacts
  const sc = { workspaceId: t.workspaceId, projectId: t.p1, userId: t.userId, role: 'owner' };
  const mine = await tx((db) => createContact(db, sc, { name: 'Mine Mary', email: 'mary@example.com' }));
  const theirs = await tx((db) => createContact(db, sc, { name: 'Hidden Hank', email: 'hank@example.com' }));
  const mid = Number(mine.id ?? mine.contact?.id); const hid = Number(theirs.id ?? theirs.contact?.id);
  const role = (await q("INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)", [t.workspaceId, 'Own only', JSON.stringify(['crm.assigned_only'])])).insertId;
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, other.id, role]);
  await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [other.id, mid]);
  assert.equal((await P(other.b, { action: 'save-item', list_id: pub, title: 'x', contact_id: hid })).statusCode, 404, 'a contact outside the set is a 404');
  assert.equal((await P(other.b, { action: 'save-item', list_id: pub, title: 'ok', contact_id: mid })).statusCode, 200);
  await P(t.owner, { action: 'save-item', list_id: pub, title: 'Owner linked', contact_id: hid });
  const cards = (await other.b.get(url('/crm/project-lists', t.p1, `&list=${pub}`))).json().extra.board.columns.flatMap((c) => c.items);
  assert.equal(cards.find((c) => c.title === 'Owner linked').contact_name, '', 'the name of a contact outside the set stays blank');
  assert.equal(cards.find((c) => c.title === 'ok').contact_name, 'Mine Mary');
  // 4 editing keeps what is not sent
  const e = (await P(t.owner, { action: 'save-item', list_id: pub, title: 'Order shingles', assignee_id: crew.id, due_date: '2030-01-02', notes: 'n1' })).json().result.id;
  await P(t.owner, { action: 'save-item', item_id: e, title: 'Order shingles now' });
  let row = await one('SELECT * FROM crm_project_items WHERE id=?', [e]);
  assert.equal(row.title, 'Order shingles now'); assert.equal(Number(row.assignee_id), crew.id); assert.equal(row.notes, 'n1'); assert.ok(row.due_date);
  await P(t.owner, { action: 'save-item', item_id: e, title: 'Order shingles now', assignee_id: other.id, due_date: '', notes: '' });
  row = await one('SELECT * FROM crm_project_items WHERE id=?', [e]);
  assert.equal(Number(row.assignee_id), other.id); assert.equal(row.due_date, null); assert.equal(row.notes, null);
  // 5 mine=1 survives a move
  const mv = await t.owner.post(`/crm/project-lists?project=${t.p1}&action=move-item&list=${pub}&mine=1`, { item_id: e, status: 'doing' });
  assert.match(String(mv.headers.location || ''), /mine=1/);
});

test('review fixes: the Connections header counts the latest attempt of each delivery', async () => {
  const t = await tenant();
  const ep = Number((await q("INSERT INTO crm_webhook_endpoints (workspace_id, project_id, name, url, secret) VALUES (?,?,'Zap','https://hooks.example.com/a','s')", [t.workspaceId, t.p1])).insertId);
  const add = (key, attempt, status) => q('INSERT INTO crm_webhook_deliveries (workspace_id, project_id, endpoint_id, delivery_key, event, attempt, status, status_code, ms, error) VALUES (?,?,?,?,?,?,?,?,12,?)', [t.workspaceId, t.p1, ep, key, 'job.won', attempt, status, status === 'ok' ? 200 : 500, '']);
  await add('a', 1, 'retrying'); await add('a', 2, 'retrying'); await add('a', 3, 'ok');
  await add('b', 1, 'retrying');
  const c = (await t.owner.get(url('/crm/workflows', t.p1, '&tab=connections'))).json().extra.deliveryFilter.counts;
  assert.deepEqual([c.ok, c.retrying, c.failed], [1, 1, 0]);
});
