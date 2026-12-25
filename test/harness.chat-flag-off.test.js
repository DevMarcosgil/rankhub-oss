// Harness Stage 1 — flag-off parity (HARNESS_RUNTIME unset): the chat panel
// does not exist in either shell and both chat POST routes answer the plain
// 404, while the Harness tab itself renders exactly as before. Run with its
// own database:
// TEST_DATABASE_URL=mysql://.../rankhub_test_chatfo node --test test/harness.chat-flag-off.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
for (const flag of ['TAB', 'GOALS', 'BRIEF', 'WORKLOG', 'POLICY', 'KEYS', 'ORG', 'DELEGATE', 'SOPS']) process.env['HARNESS_' + flag] = '1';
delete process.env.HARNESS_RUNTIME;
process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_SIGNING_KEY = 'chat-flag-off-test';
process.env.VAULT_MASTER_KEY = randomUUID();
const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { chatEnabled } = await import('../src/harness/chat.js');
let app;
before(async () => { assert.ok(await dbAvailable()); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

test('flag off: no chat surface in either shell, both chat POSTs 404, tab unchanged', async () => {
  assert.equal(chatEnabled(), false);
  const { workspaceId: ws, userId: uid } = await createWorkspaceWithOwner({ email: 'w' + randomUUID() + '@example.com', password: 'longenough123', workspaceName: 'Contractor', plan: 'agency' });
  await setWorkspaceApps(ws, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const pid = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Bluegrass Test Services','bts.example')", [ws])).insertId);
  const browser = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid, wid: ws, sv: 0, exp: Date.now() + 600000 }) });
  for (const prefix of ['', '/ros']) {
    const page = await browser.get(prefix + '/harness?project=' + pid);
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /Harness/);
    assert.ok(!page.body.includes('Chat with your AI'), prefix + ' must not render the chat panel');
    assert.ok(!page.body.includes('/harness/chat'), prefix + ' must not reference the chat route');
    const post = await browser.post(prefix + '/harness/chat?project=' + pid, { message: 'hello', transcript: '' });
    assert.equal(post.statusCode, 404, prefix + ' chat POST must 404 with HARNESS_RUNTIME off');
  }
});
