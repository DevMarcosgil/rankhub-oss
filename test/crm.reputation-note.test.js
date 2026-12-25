// test/crm.reputation-note.test.js — Field quick wins: the Reviews Settings note says what the outbound email switch
// and the mailbox really are, instead of the stale "off by default: a Marcos decision".
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const emailOut = await import('../src/crm/email-out.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { emailOut.setTransport(null); await app?.close(); await closePool(); });
beforeEach(resetTables);

test('Reviews settings note follows the switch and the mailbox, never "a Marcos decision"', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner-a@example.com', password: 'longenough123', workspaceName: 'WS rep' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'rep.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const page = async () => { const r = await b.get(`/crm/reputation?project=${p.insertId}&tab=settings`); assert.equal(r.statusCode, 200); return r.body; };

  emailOut.setTransport(null, { configured: false });
  let html = await page();
  assert.doesNotMatch(html, /a Marcos decision/);
  assert.match(html, /data-outbound="off"/);
  assert.match(html, /Outbound email is <strong>off<\/strong>/);

  await emailOut.saveEmailSettings(scope, { outbound_email: '1' });
  html = await page();
  assert.match(html, /data-outbound="no-smtp"/);

  emailOut.setTransport(async () => ({ sent: true }), { configured: true });
  html = await page();
  assert.match(html, /data-outbound="on"/);
  assert.match(html, /Outbound email is <strong>on<\/strong>/);
});
