// Harness Wave 4 — Key scoping, finished (HARNESS_KEYS). A key may carry a toolkit
// allowlist in its existing scopes JSON (entries `toolkit:<key>` / `tool:<toolkit>/<slug>`,
// alongside the `profile:<name>` / `role:<id>` / `label:<text>` conventions the earlier
// waves established). Dispatch refuses out-of-toolkit tools with the same 404 an unknown
// tool gets (existence never leaked) and the refusal lands in the Wave 2 work log.
// The key screens (Classic + ROS) manage the allowlist, the read-only AI preset, the
// Wave 1 scaffolding-profile override and the owner-set agent label; the key list shows
// month spend + last activity read from the work log.
// Run with its own database: TEST_DATABASE_URL=... node --test test/harness.keys.test.js
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w4';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const K = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const B = await import('../src/harness/brief.js');
const W = await import('../src/harness/worklog.js');
const { can, permissionFor, parseScopes } = await import('../src/security.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `w4-${seq}@example.com`, password: 'longenough123', workspaceName: `W4 Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `w4-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const keyAuth = async (t, scopes) => {
  const k = await K.createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'w4 test', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: parseScopes(row.scopes), apiKeyId: k.id, apiKey: row }, keyId: k.id, row };
};
const V = { verified: ['test harness check'], not_checked: ['nothing else'] };

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

// ---------------- scope-entry parsing + composition (pure) ----------------

test('scope entries parse: toolkits, tool-level grants, profile, label, role ride the scopes JSON', () => {
  const raw = JSON.stringify(['read', 'run', 'toolkit:field', 'toolkit:crm', 'tool:books/alerts', 'profile:lean', 'role:estimator', 'label:External User’s Claude — read-only']);
  const p = K.parseKeyScopes(raw);
  assert.deepEqual(p.capabilities, ['read', 'run']);
  assert.deepEqual(p.toolkits, ['field', 'crm']);
  assert.deepEqual(p.tools, ['books/alerts']);
  assert.equal(p.profile, 'lean');
  assert.equal(p.role, 'estimator');
  assert.equal(p.label, 'External User’s Claude — read-only');
  // no allowlist entries = no allowlist (null, not empty)
  assert.equal(K.parseKeyScopes(['read', 'write']).toolkits, null);
  assert.equal(K.parseKeyScopes(null).toolkits, null);
  // the capability view of the same JSON is untouched by the extra entries
  assert.deepEqual(parseScopes(raw), ['read', 'run']);
});

test('keyAllowsTool: toolkit grant, tool-level grant, and no-allowlist = allow all', () => {
  const scoped = ['read', 'toolkit:field', 'toolkit:crm', 'tool:books/alerts'];
  assert.equal(K.keyAllowsTool(scoped, 'field/board'), true);
  assert.equal(K.keyAllowsTool(scoped, 'crm/contacts'), true);
  assert.equal(K.keyAllowsTool(scoped, 'books/alerts'), true, 'a tool-level entry grants that one tool');
  assert.equal(K.keyAllowsTool(scoped, 'books/home'), false, 'a tool-level entry does not grant its toolkit');
  assert.equal(K.keyAllowsTool(scoped, 'seo/audit'), false);
  assert.equal(K.keyAllowsTool(['read', 'run'], 'books/home'), true, 'no allowlist entries = unrestricted, as today');
  assert.equal(K.keyAllowsTool(null, 'books/home'), true);
});

test('composeKeyScopes: builds the stored array and preserves entries it does not own', () => {
  const out = K.composeKeyScopes({ scopes: ['read', 'run'], profile: 'lean', label: 'Field Claude', toolkits: ['field', 'crm'] });
  assert.ok(out.includes('profile:lean') && out.includes('label:Field Claude'));
  assert.ok(out.includes('toolkit:field') && out.includes('toolkit:crm'));
  assert.deepEqual(parseScopes(out), ['read', 'run'], 'capabilities survive composition');
  const kept = K.composeKeyScopes({ existing: ['read', 'role:estimator', 'profile:guided', 'toolkit:seo'], profile: 'standard', label: null, toolkits: null });
  assert.ok(kept.includes('role:estimator'), 'role entries are preserved');
  assert.ok(kept.includes('profile:standard') && !kept.includes('profile:guided'), 'profile is replaced, not stacked');
  assert.ok(!kept.some((s) => String(s).startsWith('toolkit:')), 'toolkits:null clears the allowlist back to unrestricted');
  assert.throws(() => K.composeKeyScopes({ scopes: ['read'], profile: 'wizard' }), /profile/i, 'unknown profiles are refused');
  assert.throws(() => K.composeKeyScopes({ scopes: ['read'], toolkits: ['nope'] }), /toolkit/i, 'unknown toolkits are refused');
});

// ---------------- dispatch: the 404 discipline + the logged refusal ----------------

test('a Field+CRM key gets the unknown-tool 404 on a Books tool, and the refusal is logged', async () => {
  const t = await tenant();
  const { auth, keyId } = await keyAuth(t, ['read', 'run', 'write', 'toolkit:field', 'toolkit:crm']);
  const denied = await runTool({ auth, toolkit: 'books', slug: 'home', args: { project: t.projectId } });
  assert.equal(denied.status, 404);
  assert.equal(denied.body.error, 'unknown_tool', 'same shape as an unknown tool — existence is not leaked');
  const allowed = await runTool({ auth, toolkit: 'crm', slug: 'contacts', args: { project: t.projectId } });
  assert.notEqual(allowed.body.error, 'unknown_tool');
  assert.equal(allowed.status, 200);
  const entries = await W.listEntries(t.workspaceId, { projectId: t.projectId, state: 'refused' });
  const refusal = entries.find((e) => e.tool === 'books/home');
  assert.ok(refusal, 'the out-of-toolkit refusal is written to the work log as refused');
  assert.equal(refusal.actor?.key_id, keyId, 'the refusal names the key that was refused (actor.key_id — api_key_id is blanked by the Wave 2 redactor)');
});

test('a key without an allowlist behaves exactly as today (Books included)', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t, ['read', 'run', 'write']);
  const res = await runTool({ auth, toolkit: 'books', slug: 'home', args: { project: t.projectId } });
  assert.equal(res.status, 200);
  assert.notEqual(res.body.error, 'unknown_tool');
});

test('updateKeyHarness: the owner narrows an existing key after creation', async () => {
  const t = await tenant();
  const { auth, keyId } = await keyAuth(t, ['read', 'run', 'write']);
  const before = await runTool({ auth, toolkit: 'books', slug: 'home', args: { project: t.projectId } });
  assert.equal(before.status, 200);
  const updated = await K.updateKeyHarness(t.workspaceId, keyId, { label: 'Narrowed Claude', profile: 'standard', toolkits: ['field'] });
  assert.ok(updated, 'the update lands on the workspace’s own key');
  const row = await one('SELECT * FROM api_keys WHERE id=?', [keyId]);
  const p = K.parseKeyScopes(row.scopes);
  assert.deepEqual(p.toolkits, ['field']); assert.equal(p.label, 'Narrowed Claude'); assert.equal(p.profile, 'standard');
  assert.deepEqual(parseScopes(row.scopes), ['read', 'run', 'write'], 'capability scopes are preserved by the harness update');
  const freshAuth = { ...auth, apiKey: row, scopes: parseScopes(row.scopes) };
  const after = await runTool({ auth: freshAuth, toolkit: 'books', slug: 'home', args: { project: t.projectId } });
  assert.equal(after.status, 404, 'the narrowed key is refused out-of-toolkit');
  // another workspace cannot touch this key
  const other = await tenant();
  assert.equal(await K.updateKeyHarness(other.workspaceId, keyId, { label: 'hijack' }), null);
});

// ---------------- the read-only AI preset ----------------

test('the read-only AI preset creates a read-scope-only key; a write attempt is refused at the scope gate', async () => {
  const t = await tenant();
  assert.deepEqual(K.presetScopes('read-only-ai'), ['read']);
  assert.equal(K.presetScopes('custom'), null, 'unknown presets fall back to the explicit scope checkboxes');
  const { auth } = await keyAuth(t, K.presetScopes('read-only-ai'));
  assert.deepEqual(auth.scopes, ['read']);
  assert.equal(can(auth, 'read'), true);
  assert.equal(can(auth, 'run'), false);
  assert.equal(can(auth, 'write'), false);
  // the exact gate the HTTP layer applies to a tool write (src/security.js permissionFor + can)
  const perm = permissionFor({ url: '/api/v1/tools/crm/tasks', method: 'POST', body: { run: true }, routeOptions: {} });
  assert.equal(perm, 'write');
  assert.equal(can(auth, perm), false, 'a write attempt with the preset key is refused before dispatch');
  // reads still work through dispatch
  const read = await runTool({ auth, toolkit: 'crm', slug: 'contacts', args: { project: t.projectId } });
  assert.equal(read.status, 200);
});

// ---------------- label + profile round-trip: brief + work log ----------------

test('profile override + agent label round-trip into the brief and the work-log actor identity', async () => {
  const t = await tenant();
  const scopes = K.composeKeyScopes({ scopes: ['read', 'run'], profile: 'lean', label: 'External User’s Claude — read-only', toolkits: ['field', 'crm', 'harness'] });
  const { auth, keyId } = await keyAuth(t, scopes);
  const brief = await B.assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth });
  assert.equal(brief.snapshot.profile, 'lean', 'the brief resolves the key’s profile override');
  assert.equal(brief.snapshot.profile_source, 'key');
  assert.equal(brief.policy_meter.key.agent_label, 'External User’s Claude — read-only', 'the brief names the agent the owner labelled');
  assert.deepEqual(brief.policy_meter.key.toolkits, ['field', 'crm', 'harness'], 'the brief discloses the key’s toolkit allowlist');
  const res = await runTool({ auth, toolkit: 'harness', slug: 'worklog', args: { project: t.projectId } });
  assert.equal(res.status, 200);
  const entries = await W.listEntries(t.workspaceId, { projectId: t.projectId });
  const mine = entries.find((e) => e.tool === 'harness/worklog' && e.actor?.key_id === keyId);
  assert.ok(mine, 'the call was logged under the key');
  assert.equal(mine.actor.agent_label, 'External User’s Claude — read-only', 'the work-log actor identity carries the owner-set label');
  assert.equal(mine.actor.profile, 'lean', 'the work-log actor identity carries the profile override');
});

// ---------------- key list: work-log spend + activity, tenant-isolated ----------------

test('listKeys carries month spend + last activity from the work log; another workspace sees none of it', async () => {
  const t = await tenant();
  const { keyId } = await keyAuth(t, ['read', 'run']);
  await W.writeEntry({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'seo/audit', actor: { key_id: keyId, kind: 'api-key' }, request: {}, response: {}, approver: { kind: 'auto' }, resultState: { state: 'spent' }, state: 'spent', summary: 'seeded paid call', costUsd: 1.25, verified: V });
  await W.writeEntry({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'crm/contacts', actor: { key_id: keyId, kind: 'api-key' }, request: {}, response: {}, approver: { kind: 'auto' }, resultState: { state: 'read' }, state: 'read', summary: 'seeded read', costUsd: 0.5, verified: V });
  const rows = await K.listKeys(t.workspaceId);
  const row = rows.find((r) => Number(r.id) === keyId);
  assert.ok(row, 'the key is listed');
  assert.equal(Number(row.log_month_spend_usd), 1.75, 'month spend is read from the work log, per key');
  assert.equal(Number(row.log_entries_month), 2);
  assert.ok(row.log_last_activity_at, 'last activity comes from the work log');
  assert.deepEqual(row.harness?.toolkits ?? null, null, 'no allowlist on this key');
  const other = await tenant();
  const otherRows = await K.listKeys(other.workspaceId);
  assert.ok(!otherRows.some((r) => Number(r.id) === keyId), 'workspace B never lists workspace A’s key');
  assert.ok(otherRows.every((r) => r.log_month_spend_usd == null || Number(r.log_month_spend_usd) === 0), 'no cross-tenant activity leaks');
});
