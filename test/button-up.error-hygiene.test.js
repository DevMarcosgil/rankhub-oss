// Button-up Class F (§6-F): root Fastify app must redact internal 5xx errors
// (SQL messages, filesystem paths, stack traces) while preserving < 500 client errors.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const { buildApp } = await import('../src/app.js');
const { closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');

const ok = await dbAvailable();
let app;
let browser;

before(async () => {
  assert.ok(ok, 'MariaDB test database must be available');
  app = await buildApp({ logger: false });
  app.get('/__test_err_sql', async () => {
    const err = new Error("Unknown column 'secret_col' in 'SELECT secret_col FROM users'");
    err.code = 'ER_BAD_FIELD_ERROR';
    err.sql = 'SELECT secret_col FROM users WHERE id = 1';
    throw err;
  });
  app.get('/__test_err_fs', async () => {
    const err = new Error("ENOENT: no such file or directory, open '/home/antigravity/private/secret.key'");
    err.code = 'ENOENT';
    throw err;
  });
  app.get('/__test_err_400', async () => {
    const err = new Error('Missing project parameter');
    err.statusCode = 400;
    err.code = 'project_required';
    throw err;
  });
  await app.ready();
});

beforeEach(async () => {
  await resetTables();
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email: 'err-hygiene@example.com',
    password: 'longenoughpassword123',
    workspaceName: 'Error Hygiene Co',
    plan: 'agency',
  });
  const token = signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  browser = createBrowser(app, { cookie: `rh_session=${token}` });
});

after(async () => {
  await app?.close();
  await closePool();
});

test('root app redacts 5xx SQL and filesystem errors for JSON and HTML callers', async () => {
  const sqlJson = await browser.get('/__test_err_sql', { accept: 'application/json' });
  assert.equal(sqlJson.statusCode, 500);
  assert.deepEqual(sqlJson.json(), { error: 'internal_error' });
  assert.doesNotMatch(sqlJson.body, /secret_col|SELECT|ER_BAD_FIELD_ERROR/i);

  const fsJson = await browser.get('/__test_err_fs', { accept: 'application/json' });
  assert.equal(fsJson.statusCode, 500);
  assert.deepEqual(fsJson.json(), { error: 'internal_error' });
  assert.doesNotMatch(fsJson.body, /ENOENT|\/home\/|secret\.key/i);

  const sqlHtml = await browser.get('/__test_err_sql', { accept: 'text/html' });
  assert.equal(sqlHtml.statusCode, 500);
  assert.equal(sqlHtml.body, 'Internal Server Error');
  assert.match(String(sqlHtml.headers['content-type'] || ''), /^text\/plain\b/i);
  assert.doesNotMatch(sqlHtml.body, /secret_col|SELECT|ER_BAD_FIELD_ERROR/i);
});

test('root app preserves < 500 client error status, code, and message', async () => {
  const res = await browser.get('/__test_err_400', { accept: 'application/json' });
  assert.equal(res.statusCode, 400);
  const body = res.json();
  assert.equal(body.statusCode, 400);
  assert.equal(body.code, 'project_required');
  assert.equal(body.message, 'Missing project parameter');
});
