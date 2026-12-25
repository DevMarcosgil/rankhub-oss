// Notes retention (2026-12-15): one notebook truth, draft survival, job notes via API.
// 1) The Notes UI and the API share ONE default notebook: the native RankHub one.
//    Polymath/Zettle stays reachable only through an explicit ?source=polymath, and
//    existing Polymath notes are never moved or deleted by the default change.
// 2) An open note's draft survives a killed tab: it is kept in local storage keyed by
//    workspace/user/notebook/note, restored on reopen, and cleared on a confirmed save.
// 3) Job create and update through the API accept and persist notes/city/state/zip,
//    verified by reading the job row back (the fields used to be dropped silently).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { draftKey, saveDraft, loadDraft, clearDraft } from '../public/notes.js';

const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const calls = [];
let app, upstream;

before(async () => {
  assert.ok(await dbAvailable(), 'a private test database is required');
  upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ url: new URL(req.url, 'http://localhost'), headers: req.headers, method: req.method });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ notes: [], total: 0 }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  config.polymath = { url: 'http://127.0.0.1:' + upstream.address().port, token: 'test-bridge-token' };
  app = await buildApp({ logger: false });
});
after(async () => {
  await app?.close();
  if (upstream) await new Promise(resolve => upstream.close(resolve));
  await closePool();
});
beforeEach(async () => { calls.length = 0; await resetTables(); });

function browser(userId, workspaceId) {
  const session = signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  return createBrowser(app, { cookie: 'rh_session=' + session });
}
async function tenant() {
  const { userId, workspaceId } = await createWorkspaceWithOwner({
    email: 'retention@example.com', password: 'local-fixture-only', workspaceName: 'Retention fixture', plan: 'internal',
  });
  return { userId, workspaceId, b: browser(userId, workspaceId) };
}

test('API default source is the native RankHub notebook the UI uses, even when Polymath is configured', async () => {
  const { b } = await tenant();
  const saved = await b.post('/api/v1/notes', { body: 'Sinks in everywhere', tags: ['retention'], request_id: '00000000-0000-4000-8000-000000000101' });
  assert.equal(saved.statusCode, 201, saved.body);
  assert.equal(saved.json().body, 'Sinks in everywhere');
  assert.equal(calls.length, 0, 'a default write must not go to Polymath');
  const list = await b.get('/api/v1/notes');
  assert.equal(list.statusCode, 200, list.body);
  assert.equal(list.json().total, 1);
  assert.equal(list.json().notes[0].body, 'Sinks in everywhere');
  assert.equal(calls.length, 0, 'a default read must not go to Polymath');
  const explicit = await b.get('/api/v1/notes?source=rankhub');
  assert.equal(explicit.json().total, 1, 'the explicit RankHub source reads the same notebook');
});

test('explicit ?source=polymath still reaches Polymath and leaves native notes untouched', async () => {
  const { b } = await tenant();
  await b.post('/api/v1/notes', { body: 'Native only', request_id: '00000000-0000-4000-8000-000000000102' });
  const poly = await b.get('/api/v1/notes?source=polymath');
  assert.equal(poly.statusCode, 200, poly.body);
  assert.deepEqual(poly.json(), { notes: [], total: 0 });
  assert.equal(calls.length, 1, 'the explicit Polymath read reaches the bridge');
  assert.equal((await b.get('/api/v1/notes')).json().total, 1, 'the native note is still there');
  assert.equal((await b.get('/api/v1/notes?source=bogus')).statusCode, 400);
});

test('job notes share the same default: native notebook, no Polymath call', async () => {
  const { workspaceId, b } = await tenant();
  const { insertId: projectId } = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [workspaceId, 'Field', 'retention.example']);
  const { insertId: job } = await q('INSERT INTO field_jobs (workspace_id,project_id,job_code) VALUES (?,?,?)', [workspaceId, projectId, 'note-job']);
  const url = '/api/v1/field/jobs/' + job + '/notes?project=' + projectId;
  const saved = await b.post(url, { body: 'Gate code 4417', request_id: '00000000-0000-4000-8000-000000000103' });
  assert.equal(saved.statusCode, 201, saved.body);
  assert.equal(calls.length, 0);
  const list = await b.get(url);
  assert.equal(list.json().total, 1);
  assert.equal(list.json().notes[0].body, 'Gate code 4417');
  assert.equal(calls.length, 0);
});

test('draft storage round-trips per workspace/user/notebook/note and clears cleanly', () => {
  const store = new Map();
  const storage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  };
  const scope = { workspace: '3', user: '6', api: '/api/v1/notes' };
  const key = draftKey(scope, 'note-1');
  assert.notEqual(key, draftKey(scope, 'note-2'));
  assert.notEqual(key, draftKey({ ...scope, user: '7' }, 'note-1'));
  assert.notEqual(key, draftKey({ ...scope, api: '/api/v1/field/jobs/9/notes?project=2' }, 'note-1'));
  assert.equal(loadDraft(storage, key), null);
  const draft = { title: 'Roof', body: 'Check flashing', tags: 'a, b', pinned: true, archived: false, baseRevision: 'rev-1' };
  assert.equal(saveDraft(storage, key, draft), true);
  assert.deepEqual(loadDraft(storage, key), draft);
  clearDraft(storage, key);
  assert.equal(loadDraft(storage, key), null);
  // A new (unsaved) note has its own key, distinct from any saved note.
  assert.notEqual(draftKey(scope, null), key);
  // Broken storage never throws: the editor must keep working without it.
  const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => { throw new Error('denied'); } };
  assert.equal(saveDraft(broken, key, draft), false);
  assert.equal(loadDraft(broken, key), null);
  clearDraft(broken, key);
});

test('job create and update via the API persist notes, city, state and zip (reread-verified)', async () => {
  const { userId, workspaceId, b } = await tenant();
  const { insertId: projectId } = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [workspaceId, 'Field', 'jobnotes.example']);
  await setWorkspaceApps(workspaceId, ['field'], { status: 'active', source: 'owner' });
  const key = await createKey({ workspaceId, userId, scopes: ['read', 'run', 'write'] });
  const H = { authorization: 'Bearer ' + key.raw };
  const create = await app.inject({
    method: 'POST', url: '/api/v1/tools/field/board', headers: H,
    payload: {
      project: projectId, action: 'create', run: true,
      params: {
        customer_name: 'Notes Customer', address: '12 Main St', type: 'Repair',
        notes: 'Dog on site, gate code 4417', city: 'Richmond', state: 'KY', zip: '40475',
      },
    },
  });
  assert.equal(create.statusCode, 200, create.body);
  const row = await one('SELECT * FROM field_jobs WHERE workspace_id=? AND project_id=?', [workspaceId, projectId]);
  assert.ok(row, 'the job was created');
  assert.equal(row.notes, 'Dog on site, gate code 4417');
  assert.equal(row.city, 'Richmond');
  assert.equal(row.state, 'KY');
  assert.equal(row.zip, '40475');
  const update = await app.inject({
    method: 'POST', url: '/api/v1/tools/field/job', headers: H,
    payload: {
      project: projectId, action: 'update', run: true,
      params: { job_id: row.id, revision: row.revision, notes: 'Updated: crew of two', city: 'Lexington', state: 'KY', zip: '40502' },
    },
  });
  assert.equal(update.statusCode, 200, update.body);
  const after2 = await one('SELECT * FROM field_jobs WHERE id=?', [row.id]);
  assert.equal(after2.notes, 'Updated: crew of two');
  assert.equal(after2.city, 'Lexington');
  assert.equal(after2.zip, '40502');
  // An update that does not send the fields keeps what is stored.
  const keep = await app.inject({
    method: 'POST', url: '/api/v1/tools/field/job', headers: H,
    payload: { project: projectId, action: 'update', run: true, params: { job_id: row.id, revision: after2.revision, address: '99 Other St' } },
  });
  assert.equal(keep.statusCode, 200, keep.body);
  const after3 = await one('SELECT * FROM field_jobs WHERE id=?', [row.id]);
  assert.equal(after3.notes, 'Updated: crew of two');
  assert.equal(after3.city, 'Lexington');
  void b;
});
