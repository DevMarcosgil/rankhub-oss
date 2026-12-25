// test/ios.delete-account.test.js — App Review 5.1.1(v): every account holder can delete their account in the app.
// Owner: the whole workspace, after a 7-day grace, cancellable; the internal workspace is refused. Anyone else: their
// own login (anonymised, signed out everywhere, phones removed); their work stays with the workspace. Fake data only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-ios-delete-'));
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const del = await import('../src/account-delete.js');
const devices = await import('../src/devices.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

const browser = (userId, workspaceId) => createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
async function world(plan = 'free') {
  const a = await createWorkspaceWithOwner({ email: 'owner@example.com', password: 'longenough123', workspaceName: 'Doomed Roofing', plan });
  const other = await createWorkspaceWithOwner({ email: 'other@example.com', password: 'longenough123', workspaceName: 'Other Co' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Brand', 'doomed.example'])).insertId;
  await q("INSERT INTO field_jobs (workspace_id, project_id, job_code, address, status) VALUES (?,?,?,?, 'Lead')", [a.workspaceId, projectId, '26-90-A', '90 Fake St']);
  const crewId = (await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Casey Crew', 'member'])).insertId;
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [crewId, a.workspaceId, 'member']);
  // A member whose home is Other Co but who also belongs to the doomed workspace.
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [other.userId, a.workspaceId, 'member']);
  const dir = path.join(process.env.FILE_STORAGE_DIR, String(a.workspaceId), String(projectId));
  fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'abc.jpg'), 'x');
  return { ...a, other, projectId, crewId, file: path.join(dir, 'abc.jpg') };
}
const post = (b, url, payload) => b.request({ method: 'POST', url, payload });

test('owner: wrong password or name refused; request sets the grace; cancel clears it', async () => {
  const w = await world();
  const b = browser(w.userId, w.workspaceId);
  const page = await b.get('/account/delete');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Delete this workspace/);
  assert.match(page.body, /2 other people/);
  assert.equal((await post(b, '/account/delete/workspace', { password: 'wrong-password!', confirm_name: 'Doomed Roofing' })).statusCode, 400);
  assert.equal((await post(b, '/account/delete/workspace', { password: 'longenough123', confirm_name: 'Doomed' })).statusCode, 400);
  assert.equal((await post(b, '/account/delete/workspace', { password: 'longenough123', confirm_name: 'Doomed Roofing' })).statusCode, 303);
  assert.ok((await one('SELECT delete_requested_at FROM workspaces WHERE id = ?', [w.workspaceId])).delete_requested_at);
  assert.match((await b.get('/account/delete')).body, /will be deleted on/);
  assert.match((await b.get('/account')).body, /is set to be deleted on/);
  assert.equal((await post(b, '/account/delete/cancel', {})).statusCode, 303);
  assert.equal((await one('SELECT delete_requested_at FROM workspaces WHERE id = ?', [w.workspaceId])).delete_requested_at, null);
});

test('purge waits 7 days, then removes the workspace, its rows, logins and files; keeps other workspaces and visiting members (Review Focus 5)', async () => {
  const w = await world();
  await q('UPDATE workspaces SET delete_requested_at = ?, delete_requested_by = ? WHERE id = ?', [new Date('2026-10-01T12:00:00Z'), w.userId, w.workspaceId]);
  assert.deepEqual((await del.purgeDueWorkspaces({ now: new Date('2026-10-07T12:00:00Z') })).purged, []);
  assert.deepEqual((await del.purgeDueWorkspaces({ now: new Date('2026-10-08T12:01:00Z') })).purged, [w.workspaceId]);
  assert.equal(await one('SELECT id FROM workspaces WHERE id = ?', [w.workspaceId]), null);
  assert.equal(await one('SELECT id FROM projects WHERE workspace_id = ?', [w.workspaceId]), null);
  assert.equal(await one('SELECT id FROM field_jobs WHERE workspace_id = ?', [w.workspaceId]), null);
  assert.equal(await one('SELECT id FROM users WHERE id IN (?, ?)', [w.userId, w.crewId]), null);
  assert.equal(await one('SELECT user_id FROM workspace_members WHERE workspace_id = ?', [w.workspaceId]), null);
  assert.equal(fs.existsSync(w.file), false);
  assert.ok(await one('SELECT id FROM users WHERE id = ?', [w.other.userId]), 'visiting member keeps their login');
  assert.ok(await one('SELECT id FROM workspaces WHERE id = ?', [w.other.workspaceId]));
});

test('the internal workspace is refused', async () => {
  const w = await world('internal');
  const b = browser(w.userId, w.workspaceId);
  assert.match((await b.get('/account/delete')).body, /cannot be deleted from here/);
  assert.equal((await post(b, '/account/delete/workspace', { password: 'longenough123', confirm_name: 'Doomed Roofing' })).statusCode, 409);
});

test('non-owner deletes their own login: anonymised, deactivated, signed out, phones gone, email free again', async () => {
  const w = await world();
  const tok = await devices.issueDeviceToken({ user: { id: w.crewId, session_version: 0 }, workspaceId: w.workspaceId });
  await q('INSERT INTO push_devices (workspace_id, user_id, token) VALUES (?, ?, ?)', [w.workspaceId, w.crewId, 'ab'.repeat(32)]);
  const b = browser(w.crewId, w.workspaceId);
  assert.match((await b.get('/account/delete')).body, /Delete my login/);
  assert.equal((await post(b, '/account/delete/login', { password: 'nope-nope-nope' })).statusCode, 400);
  const r = await post(b, '/account/delete/login', { password: 'longenough123' });
  assert.equal(r.statusCode, 303); assert.equal(r.headers.location, '/login?deleted=1');
  const u = await one('SELECT email, name, deactivated_at FROM users WHERE id = ?', [w.crewId]);
  assert.match(u.email, /^deleted-\d+@deleted\.invalid$/); assert.equal(u.name, 'Deleted user'); assert.ok(u.deactivated_at);
  assert.equal(await one('SELECT id FROM push_devices WHERE user_id = ?', [w.crewId]), null);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${tok.token}` } })).statusCode, 401);
  assert.equal((await b.get('/account')).statusCode === 200, false);
  const again = await createWorkspaceWithOwner({ email: 'crew@example.com', password: 'longenough123', workspaceName: 'Fresh' });
  assert.ok(again.userId);
});

test('an owner cannot delete only their login (the workspace would be ownerless)', async () => {
  const w = await world();
  const b = browser(w.userId, w.workspaceId);
  assert.equal((await post(b, '/account/delete/login', { password: 'longenough123' })).statusCode, 409);
  // Owner of Other Co, currently switched into the doomed workspace as a member: still refused.
  await q("UPDATE users SET workspace_id = ?, role = 'member', home_workspace_id = ? WHERE id = ?", [w.workspaceId, w.other.workspaceId, w.other.userId]);
  const visitor = browser(w.other.userId, w.workspaceId);
  assert.equal((await post(visitor, '/account/delete/login', { password: 'longenough123' })).statusCode, 409);
  assert.ok((await one('SELECT id FROM users WHERE id = ? AND deactivated_at IS NULL', [w.other.userId])));
});
