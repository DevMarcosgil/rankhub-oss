// Harness Wave 4 flag-off parity (HARNESS_KEYS unset): allowlist / label / profile
// entries may exist in a key's scopes JSON (written while the flag was on, or by hand),
// but with the flag off keys behave exactly as they did before Wave 4 — no dispatch
// refusal, no work-log actor additions, no key-list additions, no brief additions.
// Run with its own database (repo AGENTS.md rule 12).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
delete process.env.HARNESS_KEYS;
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w4-off';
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
const { parseScopes } = await import('../src/security.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `w4off-${seq}@example.com`, password: 'longenough123', workspaceName: `W4 Off ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `w4off-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('flag off: a key carrying allowlist data still reaches every toolkit, exactly as today', async () => {
  const t = await tenant();
  const k = await K.createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'off test', scopes: ['read', 'run', 'toolkit:field', 'label:Dark Claude', 'profile:lean'] });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const auth = { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: parseScopes(row.scopes), apiKeyId: k.id, apiKey: row };
  const res = await runTool({ auth, toolkit: 'books', slug: 'home', args: { project: t.projectId } });
  assert.equal(res.status, 200, 'no toolkit refusal with the flag off');
  const entries = await W.listEntries(t.workspaceId, { projectId: t.projectId });
  const mine = entries.find((e) => e.tool === 'books/home');
  assert.ok(mine, 'the call still logs (Wave 2 is on)');
  assert.equal(mine.actor.agent_label, undefined, 'no Wave 4 actor additions with the flag off');
  const brief = await B.assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth });
  assert.equal(brief.policy_meter.key.agent_label, undefined, 'the brief gains no label field with the flag off');
  const rows = await K.listKeys(t.workspaceId);
  const listed = rows.find((r) => Number(r.id) === k.id);
  assert.equal(listed.log_month_spend_usd, undefined, 'the key list gains no work-log fields with the flag off');
  assert.equal(listed.harness, undefined);
});
