// test/account.export.core.test.js - R5b: the pure rules of the whole-account export (no database): which tables and columns are
// ever read, the JSON secret scrub, and the ZIP it writes. MUST-FAIL fixtures: each secret-shaped column, a denied table, a table
// with no workspace key, a path that climbs out of the archive.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planTable, scrubText, DENY_TABLES, SECRET_COLUMN } from '../src/account-export.js';
import { zipBuffer, zipEntries } from '../src/util/zip.js';

const cols = (names, over = {}) => names.map((name) => ({ name, type: over[name] || 'varchar', key: name === 'id' ? 'PRI' : '' }));

test('planTable: a workspace table is scoped by workspace_id and loses every secret-shaped and binary column', () => {
  const p = planTable('crm_contacts', cols(['id', 'workspace_id', 'name', 'email', 'password_hash', 'api_key', 'share_token', 'token_hash', 'booking_secret', 'totp_secret', 'recovery_code', 'client_secret', 'thumb'], { thumb: 'mediumblob' }));
  assert.deepEqual(p.columns, ['id', 'workspace_id', 'name', 'email']);
  assert.equal(p.where, 'workspace_id=?'); assert.equal(p.paged, true);
  assert.equal(p.excluded.length, 9);
  for (const bad of ['password_hash', 'api_key', 'share_token', 'token_hash', 'booking_secret', 'totp_secret', 'recovery_code', 'client_secret']) assert.ok(p.excluded.some((e) => e.startsWith(bad)), bad);
  assert.ok(p.excluded.includes('thumb (binary)'));
});

test('planTable: a project-only table is scoped through projects.workspace_id; a table with neither key, a denied table and a bad name are skipped', () => {
  assert.equal(planTable('keywords', cols(['id', 'project_id', 'keyword'])).where, 'project_id IN (SELECT id FROM projects WHERE workspace_id=?)');
  assert.match(planTable('report_snapshots', cols(['id', 'report_id'])).skip, /no workspace/);
  for (const t of ['api_keys', 'account_tokens', 'connectors', 'project_connections', 'login_tokens', 'public_link_tokens', 'jobs', 'security_rate_limits', 'workspace_invitations', 'crm_webhook_endpoints', 'field_webhooks', 'field_webhook_deliveries', 'audit_webhook_endpoints', 'push_subscriptions', 'push_vapid', 'crm_ics_tokens']) {
    assert.ok(DENY_TABLES.test(t), t);
    assert.ok(planTable(t, cols(['workspace_id', 'id'])).skip, `${t} is skipped`);
  }
  assert.ok(planTable('bad name;drop', cols(['workspace_id'])).skip);
  assert.ok(planTable('only_secrets', cols(['workspace_id', 'token_hash', 'secret'])).skip, 'nothing exportable left: skipped');
});

test('planTable: users export a fixed short list only, never the password hash, 2FA or session columns', () => {
  const p = planTable('users', cols(['id', 'workspace_id', 'email', 'password_hash', 'name', 'role', 'totp_secret', 'totp_pending', 'session_version', 'created_at']));
  assert.deepEqual(p.columns, ['id', 'email', 'name', 'role', 'created_at']);
  for (const c of ['password_hash', 'totp_secret', 'totp_pending', 'session_version']) assert.ok(p.excluded.includes(c), c);
  assert.equal(p.where, 'workspace_id=?');
  assert.deepEqual(planTable('workspaces', cols(['id', 'name', 'slug', 'plan', 'settings', 'stripe_customer_id'])).columns, ['id', 'name', 'slug', 'plan']);
});

test('secret column names that are not secrets stay exportable', () => {
  for (const ok of ['sha256', 'name', 'passed', 'bypass_note', 'status', 'request_key', 'external_id']) assert.ok(!SECRET_COLUMN.test(ok), ok);
  for (const bad of ['password', 'pass', 'user_password', 'passcode', 'public_token', 'token', 'secret', 'api_key', 'apikey', 'cipher_text', 'encrypted_config', 'credentials', 'salt', 'totp_secret']) assert.ok(SECRET_COLUMN.test(bad), bad);
});

test('scrubText: JSON text keeps its shape but a value under a secret-named key is replaced; plain text is untouched', () => {
  const out = scrubText('{"a":1,"api_key":"sk-live-123","nested":{"Bearer_Token":"x\\"y"},"password":"hunter2","name":"ok"}');
  assert.equal(out, '{"a":1,"api_key":"[left out]","nested":{"Bearer_Token":"[left out]"},"password":"[left out]","name":"ok"}');
  assert.doesNotMatch(out, /sk-live|hunter2/);
  assert.equal(scrubText('my token is abc'), 'my token is abc');
  assert.equal(scrubText(12), 12);
  JSON.parse(out);
});

test('the ZIP writer the export uses round-trips, and a name that climbs out of the archive is refused', () => {
  const buf = zipBuffer([{ name: 'a.csv', data: 'x,y\r\n1,2\r\n'.repeat(300) }, { name: 'files/manifest.csv', data: 'k\r\n' }, { name: 'ünï.json', data: '{}' }]);
  const names = zipEntries(buf).map((e) => e.name);
  assert.deepEqual(names, ['a.csv', 'files/manifest.csv', 'ünï.json']);
  assert.equal(zipEntries(buf)[0].data.toString().startsWith('x,y'), true);
  assert.throws(() => zipBuffer([{ name: '../evil.csv', data: 'x' }]), /Invalid zip entry/);
  assert.throws(() => zipBuffer([{ name: '/abs.csv', data: 'x' }]), /Invalid zip entry/);
});

test('personal learning journals and Drive bookmarks are excluded from the workspace archive', () => {
  const plan = planTable('ros_learning_records', cols(['workspace_id','project_id','user_id','track','progress','sharing']));
  assert.match(plan.skip || '', /personal training/);
});
