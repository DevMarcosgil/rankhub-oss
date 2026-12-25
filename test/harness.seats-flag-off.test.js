// Harness Wave 8c — flag-off parity (HARNESS_SEATS unset). With the flag off
// the wave does not exist: the seat store refuses writes and reads as empty,
// a `seat:` entry in a key's scopes JSON is inert data (parsed by nobody on
// the dispatch path), a planted seat profile narrows nothing, the work-log
// actor carries no seat_user_id, and the brief has no seat layer — dispatch
// and the brief are byte-identical to the Wave 8a state.
// Run with its own database: TEST_DATABASE_URL=mysql://.../rankhub_test_<name>
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_BRAIN = '1';
process.env.HARNESS_TAB = '1';
delete process.env.HARNESS_SEATS;
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w8c-off';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const K = await import('../src/api/keys.js');
const S = await import('../src/harness/seats.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const B = await import('../src/harness/brief.js');
const W = await import('../src/harness/worklog.js');
const { parseScopes } = await import('../src/security.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `w8coff-${seq}@example.com`, password: 'longenough123', workspaceName: `W8C Off ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `w8coff-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('flag off: the seat store is inert — writes refused, reads empty', async () => {
  assert.equal(S.seatsEnabled(), false);
  const t = await tenant();
  await assert.rejects(() => S.saveSeatProfile(t.workspaceId, t.userId, { note: 'x' }, { user_id: t.userId, role: 'owner', kind: 'session' }), (e) => e.code === 'seats_disabled');
  assert.equal(await S.getSeatProfile(t.workspaceId, t.userId), null);
  assert.deepEqual(await S.listSeats(t.workspaceId), []);
});

test('flag off: a seat-bound key with a planted posture row behaves exactly as a Wave 4 key', async () => {
  const t = await tenant();
  seq += 1;
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())',
    [t.workspaceId, `w8coff-seat-${seq}@example.com`, hashPassword('longenough123'), 'Seat', 'member']);
  const seatId = Number(u.insertId);
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [seatId, t.workspaceId, 'member']);
  // a profile row planted directly (as if written while the flag was on elsewhere):
  // with the flag off it must narrow nothing and stamp nothing.
  await q(`INSERT INTO harness_seat_profiles (workspace_id, user_id, posture_json, profile_name, note) VALUES (?,?,?,?,?)`,
    [t.workspaceId, seatId, JSON.stringify(['toolkit:crm']), 'lean', 'planted']).catch(() => {});
  const k = await K.createKey({ workspaceId: t.workspaceId, userId: seatId, name: 'off test', scopes: ['read', 'run', 'write', `seat:${seatId}`] });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const seatUser = await one('SELECT * FROM users WHERE id=?', [seatId]);
  const auth = { user: seatUser, workspace: t.workspace, kind: 'api-key', scopes: parseScopes(row.scopes), apiKeyId: k.id, apiKey: row };
  const books = await runTool({ auth, toolkit: 'books', slug: 'home', args: { project: t.projectId } });
  assert.equal(books.status, 200, 'the planted posture narrows nothing while the flag is off');
  const entries = await W.listEntries(t.workspaceId, { projectId: t.projectId });
  const e = entries.find((x) => x.tool === 'books/home');
  assert.ok(e);
  assert.equal(e.actor?.seat_user_id, undefined, 'no seat stamp while the flag is off');
  const brief = await B.assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth });
  assert.equal(brief.seat, undefined);
  assert.notEqual(brief.snapshot.profile_source, 'seat');
});
