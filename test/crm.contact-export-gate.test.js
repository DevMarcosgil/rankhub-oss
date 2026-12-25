// test/crm.contact-export-gate.test.js — the contact, company and call exports hold names, emails and phones, so a field role
// without jobs.view ("See jobs, board, job pages, customers") gets a 403 and no rows. The owner and a jobs.view role
// still download. Fixture names are fake.
// Run alone: node --test --test-concurrency=1 test/crm.contact-export-gate.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const { createContactTx } = await import('../src/crm/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const PATHS = ['/crm/export/contacts.csv', '/crm/export/contacts-typed.csv', '/crm/export/contacts.xls'];
const COMPANIES = '/crm/export/companies.csv';
const MARK = 'gate-fixture@example.com';

test('contact exports: no jobs.view gets 403 and no rows; the owner and a jobs.view role download', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'owner-x@example.com', password: 'longenough123', workspaceName: 'WS export' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'owner-x.example']);
  const projectId = p.insertId;
  const scope = { workspaceId, projectId, userId };
  await createContactTx(scope, { name: 'Gate Fixture', email: MARK });
  const mk = async (name, permissions) => {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [workspaceId, `${name}@example.com`, await hashPassword('longenough123'), 'member']);
    const role = await team.createRole(scope, { name: `Role ${name}`, permissions });
    await team.setUserRole(scope, { user_id: r.insertId, role_id: role.id });
    return r.insertId;
  };
  const browser = id => createBrowser(app, { cookie: `rh_session=${signSession({ uid: id, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const none = browser(await mk('books', ['books.view']));
  const jobs = browser(await mk('jobs', ['jobs.view']));
  const owner = browser(userId);
  for (const path of PATHS) {
    const url = `${path}?project=${projectId}`;
    const refused = await none.get(url);
    assert.equal(refused.statusCode, 403, `${path}: ${refused.body.slice(0, 120)}`);
    assert.ok(!refused.body.includes(MARK), `${path} leaked a contact`);
    for (const who of [owner, jobs]) {
      const r = await who.get(url);
      assert.equal(r.statusCode, 200, `${path}: ${r.body.slice(0, 120)}`);
      assert.ok(r.body.includes(MARK), `${path} lost the contact`);
    }
  }
});

test('import error list: it holds names and emails, so no jobs.view gets 403 and no rows', async () => {
  const { previewImport } = await import('../src/crm/import-w14.js');
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'owner-e@example.com', password: 'longenough123', workspaceName: 'WS import errors' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'owner-e.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const batch = await previewImport(scope, { csv: 'name,email\nGate Fixture,gate-bad-address\n', verify_emails: 'reject' });
  assert.equal(batch.errors.length, 1);
  const mk = async (name, permissions) => {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [workspaceId, `${name}@example.com`, await hashPassword('longenough123'), 'member']);
    const role = await team.createRole(scope, { name: `Role ${name}`, permissions });
    await team.setUserRole(scope, { user_id: r.insertId, role_id: role.id });
    return r.insertId;
  };
  const browser = id => createBrowser(app, { cookie: `rh_session=${signSession({ uid: id, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const url = `/crm/export/import-errors.csv?project=${scope.projectId}&batch=${batch.id}`;
  const refused = await browser(await mk('books', ['books.view'])).get(url);
  assert.equal(refused.statusCode, 403, refused.body.slice(0, 120));
  assert.ok(!refused.body.includes('gate-bad-address'), 'leaked an import row');
  for (const who of [browser(userId), browser(await mk('jobs', ['jobs.view']))]) {
    const r = await who.get(url);
    assert.equal(r.statusCode, 200, r.body.slice(0, 120));
    assert.ok(r.body.includes('gate-bad-address'), 'lost the error row');
  }
});
