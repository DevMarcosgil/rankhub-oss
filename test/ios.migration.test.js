// test/ios.migration.test.js — migration 262 (iOS app): columns, tables, engine, resumable header, and the
// magic-link guard (a device or handoff row in login_tokens is never a magic link). Fixture emails are fake.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool, isResumable } = await import('../src/db.js');
const ghl = await import('../src/integrations/ghl.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const root = path.resolve(import.meta.dirname, '..');

before(() => assert.ok(ok, 'test database must be available'));
after(async () => { await closePool(); });

const cols = async (t) => new Set((await q('SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [t])).map((r) => r.c || r.COLUMN_NAME));

test('262: login_tokens, push_devices, prefs.push, apns_config, workspace deletion columns', async () => {
  const lt = await cols('login_tokens');
  for (const c of ['kind', 'device_name', 'revoked_at', 'workspace_id', 'session_version', 'mfa', 'parent_id', 'last_used_at']) assert.ok(lt.has(c), `login_tokens.${c}`);
  const pd = await cols('push_devices');
  for (const c of ['id', 'workspace_id', 'user_id', 'platform', 'token', 'environment', 'app_version', 'device_token_id', 'last_seen_at', 'last_sent_at', 'last_error', 'failures', 'created_at']) assert.ok(pd.has(c), `push_devices.${c}`);
  assert.ok((await cols('crm_notification_prefs')).has('push'));
  const ac = await cols('apns_config');
  for (const c of ['id', 'team_id', 'key_id', 'bundle_id', 'key_sealed', 'updated_by', 'updated_at']) assert.ok(ac.has(c), `apns_config.${c}`);
  const ws = await cols('workspaces');
  assert.ok(ws.has('delete_requested_at') && ws.has('delete_requested_by'));
  for (const t of ['push_devices', 'apns_config']) {
    const r = await one('SELECT ENGINE AS e FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [t]);
    assert.equal(r.e || r.ENGINE, 'InnoDB', t);
  }
});

test('262 file: one migration named *_ios_app.sql, resumable, no CHARSET or COLLATE clause', () => {
  const files = fs.readdirSync(path.join(root, 'migrations')).filter((f) => /_ios_app\.sql$/.test(f));
  assert.equal(files.length, 1);
  const sql = fs.readFileSync(path.join(root, 'migrations', files[0]), 'utf8');
  assert.ok(isResumable(sql, files[0]));
  const code = sql.split(/\r?\n/).filter((l) => !l.trim().startsWith('--')).join('\n');
  assert.doesNotMatch(code, /CHARSET|COLLATE|CHARACTER SET/i);
});

test('a device or handoff row is never accepted as a magic link', async () => {
  await resetTables();
  const { userId } = await createWorkspaceWithOwner({ email: 'magic@example.com', password: 'longenough123', workspaceName: 'WS magic' });
  const m = await ghl.createMagicLink(userId, { days: 1 });
  assert.equal((await one('SELECT kind FROM login_tokens WHERE user_id = ?', [userId])).kind, 'magic');
  for (const kind of ['device', 'handoff']) {
    await q('UPDATE login_tokens SET kind = ? WHERE user_id = ?', [kind, userId]);
    assert.equal(await ghl.consumeMagicLink(m.token), null, kind);
  }
  await q("UPDATE login_tokens SET kind = 'magic' WHERE user_id = ?", [userId]);
  assert.equal((await ghl.consumeMagicLink(m.token)).id, userId);
});
