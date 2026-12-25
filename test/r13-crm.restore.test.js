// test/r13-crm.restore.test.js — r13 CRM track (2026-10-06), GHL #19: the Contacts Restore tab for soft-deleted contacts
// (deleted_at from 132). Owner/admin see the tab and restore; member and viewer get 403; another workspace's id is a
// 404. A restored contact reappears in the list, the CSV export, REST and MCP, and an activity row names who restored it.
// Names are fake fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/crm/contacts?format=json&project=${projectId}${extra}`;
  return {
    b, userId,
    read: async (extra = '') => { const r = await b.get(url(extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); },
    act: (payload) => b.post(url(), payload),
    must: async (payload) => { const r = await b.post(url(), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; },
  };
}
let n = 0;
async function tenant() {
  n++;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `owner${n}@example.com`, password: 'longenough123', workspaceName: `WS restore ${n}` });
  await q('UPDATE users SET name=? WHERE id=?', [`Olive Owner${n}`, userId]);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `crm-restore-${n}.example`]);
  const owner = client(userId, workspaceId, p.insertId);
  const mint = await owner.b.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'API key minted');
  return { workspaceId, projectId: p.insertId, owner, key };
}
async function addUser(t, role) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `${role}${t.workspaceId}-${++n}@example.com`, hashPassword('longenough123'), `${role} person`, role]);
  return client(r.insertId, t.workspaceId, t.projectId);
}
const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
// Where does the marker show for the owner: page, JSON, CSV, REST and MCP.
async function surfaces(t, marker) {
  const page = await t.owner.b.get(`/crm/contacts?project=${t.projectId}`);
  const json = await t.owner.b.get(`/crm/contacts?format=json&project=${t.projectId}`);
  const csv = await t.owner.b.get(`/crm/export/contacts.csv?status=all&project=${t.projectId}`);
  const auth = { authorization: `Bearer ${t.key}` };
  const rest = await app.inject({ method: 'GET', url: `/api/v1/tools/crm/contacts?project=${t.projectId}`, headers: auth });
  const mcp = await app.inject({ method: 'POST', url: '/mcp', headers: { ...auth, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_tool', arguments: { tool: 'crm/contacts', args: { project: t.projectId } } } } });
  for (const r of [page, json, csv, rest, mcp]) assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  return { page: page.body.includes(marker), json: json.body.includes(marker), csv: csv.body.includes(marker), rest: rest.body.includes(marker), mcp: mcp.body.includes(marker) };
}
const all = (o, v) => Object.fromEntries(Object.keys(o).map(k => [k, v]));

test('GHL #19: deleted contact listed on the Restore tab, restored by owner/admin, back on every surface', async () => {
  const t = await tenant();
  // The marker is the company: the page's activity feed names a deleted contact on purpose, the company it never does.
  const mark = 'ZqRestoreCo';
  const c = await t.owner.must({ action: 'create', name: 'Rhea Restore', email: 'rhea@example.com', company: mark, phone: '859-555-0177' });
  const before = await surfaces(t, mark);
  assert.deepEqual(before, all(before, true), 'shows everywhere first');
  await t.owner.must({ action: 'delete-contact', contact_id: c.id, confirm: '1' });
  const gone = await surfaces(t, mark);
  assert.deepEqual(gone, all(gone, false), 'gone after the delete');
  // The Restore tab: owner sees it in the header and the deleted contact in the list.
  const tab = await t.owner.read('&tab=restore');
  assert.equal(tab.extra.tab, 'restore');
  assert.deepEqual(tab.extra.deleted.map(x => x.id), [c.id]);
  assert.equal(tab.extra.deleted[0].deleted_by_name, 'Olive Owner1');
  assert.ok(tab.head.tabs.some(x => x.label === 'Restore' && x.active));
  const page = await t.owner.b.get(`/crm/contacts?project=${t.projectId}&tab=restore`);
  assert.match(page.body, /data-restore-tab/);
  assert.match(page.body, /Rhea Restore/);
  assert.match(page.body, /name="action" value="restore-contact"/);
  // Member and viewer: no tab, no list, 403 on the action. Another workspace: 404.
  const member = await addUser(t, 'member');
  const mTab = await member.read('&tab=restore');
  assert.ok(!mTab.head.tabs.some(x => x.label === 'Restore'), 'no Restore tab for a member');
  assert.deepEqual(mTab.extra.deleted, []);
  assert.equal((await member.act({ action: 'restore-contact', contact_id: c.id })).statusCode, 403);
  const viewer = await addUser(t, 'viewer');
  assert.equal((await viewer.act({ action: 'restore-contact', contact_id: c.id })).statusCode, 403);
  const other = await tenant();
  assert.equal((await other.owner.act({ action: 'restore-contact', contact_id: c.id })).statusCode, 404);
  assert.deepEqual((await other.owner.read('&tab=restore')).extra.deleted, [], "another workspace never lists it");
  // Owner restores: back on every surface, activity row, and a second restore is a 404 (nothing deleted any more).
  assert.deepEqual(await t.owner.must({ action: 'restore-contact', contact_id: c.id }), { restored: true, id: c.id });
  const back = await surfaces(t, mark);
  assert.deepEqual(back, all(back, true), 'back in list, CSV, REST and MCP');
  const row = await one('SELECT deleted_at, deleted_by, archived_at, phone FROM crm_contacts WHERE id=?', [c.id]);
  assert.equal(row.deleted_at, null); assert.equal(row.deleted_by, null); assert.equal(row.archived_at, null);
  const act = await one("SELECT actor_id, detail FROM crm_activity WHERE action='contact.restored' AND entity_id=?", [c.id]);
  assert.equal(act.actor_id, t.owner.userId);
  assert.match(act.detail, /Rhea Restore/);
  assert.equal((await t.owner.act({ action: 'restore-contact', contact_id: c.id })).statusCode, 404);
  assert.deepEqual((await t.owner.read('&tab=restore')).extra.deleted, []);
  // An admin may restore too.
  const admin = await addUser(t, 'admin');
  await t.owner.must({ action: 'delete-contact', contact_id: c.id, confirm: '1' });
  assert.deepEqual(await admin.must({ action: 'restore-contact', contact_id: c.id }), { restored: true, id: c.id });
});
