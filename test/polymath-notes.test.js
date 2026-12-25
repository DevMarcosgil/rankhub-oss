import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const { captureRequest, MAX_IMPORT_BYTES } = await import('../src/integrations/polymath.js');
const team = await import('../src/field/team.js');
const calls = [];
const id = '20261129140000-1234567890abcdef12345678';
const media = Buffer.from([0x50, 0x00, 0xff, 0x73]);
const attachment = 'f'.repeat(64) + '.png';
let app, upstream, responseStatus, upstreamData;

before(async () => {
  assert.ok(await dbAvailable(), 'a private test database is required');
  upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ url: new URL(req.url, 'http://localhost'), headers: req.headers, bytes: Buffer.concat(chunks), method: req.method });
    if (req.url.includes('/attachments/') && responseStatus === 200) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="keep-picture.png"' });
      return res.end(media);
    }
    res.writeHead(responseStatus, { 'content-type': 'application/json' });
    res.end(JSON.stringify(upstreamData ? upstreamData(calls.at(-1)) :
      responseStatus === 409 ? { detail: 'revision conflict' } : { notes: [], total: 0 }));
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
beforeEach(async () => { calls.length = 0; responseStatus = 200; upstreamData = null; await resetTables(); });

function browser(userId, workspaceId) {
  const session = signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  return createBrowser(app, { cookie: 'rh_session=' + session });
}
async function tenant(plan = 'internal') {
  const { userId, workspaceId } = await createWorkspaceWithOwner({
    email: 'notes@example.com', password: 'local-fixture-only', workspaceName: 'Notes fixture', plan,
  });
  return { userId, workspaceId, b: browser(userId, workspaceId) };
}

test('daily scope comes from the real login, preserves revision conflicts, and forwards only the capture contract', async () => {
  const { userId, workspaceId, b } = await tenant();
  const result = await b.get('/api/v1/notes?source=polymath&folder=other&vault=main&q=todo&limit=7');
  assert.equal(result.statusCode, 200, result.body);
  assert.deepEqual(result.json(), { notes: [], total: 0 });
  const call = calls[0];
  assert.equal(call.url.pathname, '/api/capture');
  assert.deepEqual(Object.fromEntries(call.url.searchParams), { folder: 'Daily/' + workspaceId + '/' + userId, q: 'todo', limit: '7' });
  assert.equal(call.headers['x-polymath-vault'], 'notes');
  assert.equal(call.headers.authorization, 'Bearer test-bridge-token');
  assert.equal(call.headers.cookie, undefined);
  assert.equal((await b.get('/api/v1/notes?source=polymath', { 'x-notes-workspace': String(workspaceId + 1) })).statusCode, 403);
  assert.equal((await b.get('/api/v1/notes?source=polymath', { 'x-notes-user': String(userId + 1) })).statusCode, 403);
  assert.equal(calls.length, 1);
  const content = { body: 'original', request_id: '00000000-0000-4000-8000-000000000001' };
  assert.equal((await b.post('/api/v1/notes?source=polymath', content)).statusCode, 200);
  assert.deepEqual(JSON.parse(calls.at(-1).bytes), content);
  assert.equal((await b.request({ method: 'PATCH', url: '/api/v1/notes/' + id + '?source=polymath', payload: { body: 'changed' } })).statusCode, 400);
  responseStatus = 409;
  assert.equal((await b.request({ method: 'PATCH', url: '/api/v1/notes/' + id + '?source=polymath', payload: { body: 'changed', revision: 'opaque' } })).statusCode, 409);
  assert.equal(calls.at(-1).method, 'PATCH');
  assert.equal(calls.at(-1).url.pathname, '/api/capture/' + id);
  assert.equal((await b.get('/api/v1/notes/import-keep')).statusCode, 404);
});

test('Keep import requires CSRF and uploads only to the authenticated personal folder', async () => {
  const { userId, workspaceId, b } = await tenant();
  const url = '/api/v1/notes/import-keep?source=polymath';
  const payload = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff]);
  const headers = { 'content-type': 'application/zip' };
  const denied = await app.inject({ method: 'POST', url, headers: { ...headers, cookie: b.cookie() }, payload });
  assert.equal(denied.statusCode, 403);
  assert.equal(calls.length, 0);
  const imported = await b.post(url, payload, headers);
  assert.equal(imported.statusCode, 200, imported.body);
  assert.deepEqual(calls[0].bytes, payload);
  assert.equal(calls[0].url.pathname, '/api/capture/import-keep');
  assert.equal(calls[0].url.searchParams.get('folder'), 'Daily/' + workspaceId + '/' + userId);
  assert.equal((await b.post(url, { wrong: 'content type' })).statusCode, 415);
  assert.equal((await b.post(url, payload, { ...headers, 'content-length': String(128 * 1024 * 1024 + 1) })).statusCode, 413);
  assert.equal(calls.length, 1);
});

test('attachment download is scoped to the active login and note; unsupported or redirected names never reach Polymath', async () => {
  const { workspaceId, userId, b } = await tenant();
  const base = '/api/v1/notes/' + id + '/attachments/';
  const url = base + attachment + '?source=polymath&workspace=' + workspaceId + '&user=' + userId;
  const saved = await b.get(url);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(saved.rawPayload, media);
  assert.equal(saved.headers['content-type'], 'application/octet-stream');
  assert.equal(saved.headers['x-content-type-options'], 'nosniff');
  assert.match(saved.headers['content-disposition'], /^attachment;.*keep-picture\.png/);
  assert.equal(calls[0].url.pathname, '/api/capture/' + id + '/attachments/' + attachment);
  assert.deepEqual([...calls[0].url.searchParams], [['folder', 'Daily/' + workspaceId + '/' + userId]]);
  assert.equal(calls[0].headers['x-polymath-vault'], 'notes');
  assert.equal((await app.inject(url)).statusCode, 401);
  assert.equal((await b.get(url + '8')).statusCode, 403);
  assert.equal((await b.get(base + 'invoice.html')).statusCode, 404);
  assert.equal((await b.get(base + 'e'.repeat(64) + '.js')).statusCode, 404);
  assert.equal(calls.length, 1);
  responseStatus = 404;
  assert.equal((await b.get(url)).statusCode, 404);
});

test('public, commercial, delegated and impersonated credentials cannot access the private bridge', async () => {
  const { workspaceId, userId, b } = await tenant('free');
  assert.equal((await app.inject('/api/v1/notes')).statusCode, 401);
  assert.equal((await b.get('/api/v1/notes')).statusCode, 403);
  assert.equal((await b.get('/notes')).statusCode, 403);
  await q("UPDATE workspaces SET plan='internal' WHERE id=?", [workspaceId]);
  const key = await createKey({ workspaceId, userId, scopes: ['read', 'write'] });
  const headers = { authorization: 'Bearer ' + key.raw };
  assert.equal((await app.inject({ url: '/api/v1/notes', headers })).statusCode, 403);
  assert.equal((await app.inject({ url: '/notes', headers })).statusCode, 401);
  const { canUseNotes } = await import('../src/routes/notes.js');
  const login = { workspace: { id: workspaceId, plan: 'internal' }, kind: 'session', user: { id: userId } };
  assert.equal(canUseNotes({ ...login, impersonator: { id: 1 } }), false);
  assert.equal(canUseNotes({ ...login, support: { level: 'admin' } }), false);
  assert.equal(canUseNotes({ ...login, internal: true }), false);
  assert.equal(calls.length, 0);
});

test('Field notebook requires an active scoped job, assignment, permission and Field entitlement on every request', async () => {
  const { workspaceId, userId, b } = await tenant();
  const { insertId: projectId } = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [workspaceId,'Field','notes.example']);
  const { insertId: job } = await q('INSERT INTO field_jobs (workspace_id,project_id,job_code) VALUES (?,?,?)', [workspaceId,projectId,'note-1']);
  const url = '/api/v1/field/jobs/' + job + '/notes?project=' + projectId + '&source=polymath';
  const scope = { workspaceId, projectId, userId };
  assert.equal((await b.get(url)).statusCode, 200);
  assert.equal(calls[0].headers['x-polymath-vault'], 'rankhub');
  assert.equal(calls[0].url.searchParams.get('folder'), ['RankHub', workspaceId, projectId, 'Jobs', job].join('/'));
  assert.equal((await b.get(url.replace('project=' + projectId, 'project=' + projectId + '9'))).statusCode, 404);
  const { insertId: member } = await q("INSERT INTO users (workspace_id, email, password_hash, role) VALUES (?,?,'unused','member')", [workspaceId,'crew@example.com']);
  const crew = browser(member, workspaceId);
  const role = await team.createRole(scope, { name: 'Assigned view', permissions: ['jobs.view', 'jobs.assigned_only'] });
  await team.setUserRole(scope, { user_id: member, role_id: role.id });
  assert.equal((await crew.get(url)).statusCode, 404);
  assert.equal((await crew.get(url.replace('/api/v1', ''))).statusCode, 404);
  await q('INSERT INTO field_job_assignments (workspace_id,project_id,job_id,user_id) VALUES (?,?,?,?)', [workspaceId,projectId,job,member]);
  assert.equal((await crew.get(url)).statusCode, 200);
  assert.equal((await crew.post(url, { body: 'no permission' })).statusCode, 403);
  await q('UPDATE field_jobs SET archived_at=NOW() WHERE id=? AND workspace_id=? AND project_id=?', [job,workspaceId,projectId]);
  assert.equal((await b.post(url, { body: 'archived' })).statusCode, 403);
  await q('UPDATE field_jobs SET deleted_at=NOW() WHERE id=? AND workspace_id=? AND project_id=?', [job,workspaceId,projectId]);
  assert.equal((await b.get(url)).statusCode, 404);
  await q("UPDATE workspace_apps SET status='canceled' WHERE workspace_id=? AND app='field'", [workspaceId]);
  assert.equal((await b.get(url)).statusCode, 403);
  assert.equal(calls.length, 2);
});

test('a field editor without money.view searches visible text and cannot replace concealed amounts', async () => {
  const { workspaceId, userId, b: owner } = await tenant();
  const { insertId: projectId } = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [workspaceId,'Field','crew.example']);
  const { insertId: job } = await q('INSERT INTO field_jobs (workspace_id,project_id,job_code) VALUES (?,?,?)', [workspaceId,projectId,'job']);
  const { insertId: member } = await q("INSERT INTO users (workspace_id,email,password_hash,role) VALUES (?,?,'unused','member')", [workspaceId,'field-editor@example.com']);
  const scope = { workspaceId, projectId, userId };
  const role = await team.createRole(scope, { name: 'Assigned editor', permissions: ['jobs.view', 'jobs.edit', 'jobs.assigned_only'] });
  await team.setUserRole(scope, { user_id: member, role_id: role.id });
  await q('INSERT INTO field_job_assignments (workspace_id,project_id,job_id,user_id) VALUES (?,?,?,?)', [workspaceId,projectId,job,member]);
  const crew = browser(member, workspaceId);
  const base = '/api/v1/field/jobs/' + job + '/notes';
  const project = '?project=' + projectId + '&source=polymath';
  const detail = base + '/' + id + project;
  const note = { id, title: 'Roof visit', body: 'Supplier total $674.25', tags: ['extra $42'], links: [],
    pinned: false, archived: false, status: 'inbox', revision: 'original-revision', created: '2026-11-28', updated: '2026-11-29', attachments: [] };
  const sign = { ...note, id: '20261129140100-1234567890abcdef12345678', title: 'Unit 32', body: 'Use side entrance', tags: [] };
  upstreamData = call => {
    if (call.method === 'PATCH') {
      const { revision, ...patch } = JSON.parse(call.bytes);
      assert.equal(revision, note.revision);
      Object.assign(note, patch, { revision: note.revision + '-v' });
    }
    if (call.method !== 'GET' || call.url.pathname.endsWith('/' + id)) return note;
    const all = [note, sign];
    const offset = Number(call.url.searchParams.get('offset') || 0);
    return { notes: all.slice(offset, offset + Number(call.url.searchParams.get('limit') || 40)), total: all.length };
  };
  assert.equal((await owner.get(detail)).json().body, note.body);
  assert.equal((await crew.get('/api/v1/notes/' + id + '?source=polymath')).json().body, note.body);
  const masked = (await crew.get(detail)).json();
  assert.equal(masked.body, 'Supplier total $***');
  assert.deepEqual(masked.tags, ['extra $***']);
  assert.notEqual(masked.revision, note.revision);
  assert.equal((await crew.get(base + project)).json().notes[0].body, masked.body);
  assert.deepEqual((await crew.get(base + project + '&q=674')).json(), { notes: [], total: 0 });
  const visible = (await crew.get(base + project + '&q=32&limit=1')).json();
  assert.equal(visible.total, 1);
  assert.equal(visible.notes[0].id, sign.id);
  assert.deepEqual((await crew.get(base + project + '&q=32&offset=1')).json(), { notes: [], total: 1 });
  const patch = payload => crew.request({ method: 'PATCH', url: detail, payload });
  assert.equal((await patch({ revision: masked.revision, body: 'Edited $***' })).statusCode, 403);
  assert.equal((await patch({ revision: masked.revision, tags: [] })).statusCode, 403);
  const updated = (await patch({ revision: masked.revision, title: 'Checked siding' })).json();
  assert.equal(updated.title, 'Checked siding');
  assert.equal(updated.body, masked.body);
  assert.equal(note.body, 'Supplier total $674.25');
  assert.equal((await patch({ revision: masked.revision, title: 'Stale edit' })).statusCode, 409);
  // An idempotent create retry may return an existing note edited by another role.
  assert.equal((await crew.post(base + project, { body: 'Initial draft' })).json().body, masked.body);
});

test('misconfiguration and redirects fail closed; chunked uploads enforce the declared-file limit', async (t) => {
  const opts = { vault: 'notes', folder: 'Daily/1/1', method: 'GET' };
  t.mock.method(globalThis, 'fetch', async () => { assert.fail('No request should leave without a trusted URL'); });
  const configured = config.polymath;
  try {
    config.polymath = { url: 'http://example.invalid', token: 'fixture' };
    await assert.rejects(captureRequest(opts), { statusCode: 503 });
    assert.equal(globalThis.fetch.mock.callCount(), 0);
  } finally { config.polymath = configured; }
  globalThis.fetch.mock.mockImplementation(async (_url, options) => {
    assert.equal(options.redirect, 'error');
    throw new TypeError('provider redirect');
  });
  await assert.rejects(captureRequest(opts), { statusCode: 502 });
  globalThis.fetch.mock.mockImplementation(async (_url, options) => {
    let received = 0;
    for await (const chunk of options.body) received += chunk.length;
    assert.fail('Expected the upload to stop after ' + received + ' bytes');
  });
  const chunk = Buffer.alloc(1024 * 1024);
  async function* chunks() {
    for (let n = 0; n <= MAX_IMPORT_BYTES / chunk.length; n++) yield chunk;
  }
  await assert.rejects(captureRequest({ ...opts, method: 'POST', archive: Readable.from(chunks()) }), { statusCode: 413 });
});

test('a configured bridge stays separate until the owner approves a specific personal revision', async () => {
  const { userId, workspaceId, b } = await tenant();
  const home = await b.get('/notes');
  assert.match(home.body,/data-source="rankhub"/);
  assert.match(home.body,/Open Polymath notebook/);
  assert.match((await b.get('/notes?source=polymath')).body,/data-source="polymath"/);
  const local = '/api/v1/notes?source=rankhub';
  const saved = (await b.post(local,{body:'Owner draft',tags:['goal'],request_id:'00000000-0000-4000-8000-000000000037'})).json();
  assert.equal(saved.body,'Owner draft');
  assert.equal((await b.get(local)).json().total,1);
  const copy = '/api/v1/notes/'+saved.id+'/copy-to-polymath';
  const approval = {revision:saved.revision,consent:'copy-current-version'};
  assert.equal((await b.post(copy,{revision:saved.revision})).statusCode,400);
  assert.equal((await b.post(copy,{...approval,revision:'stale'})).statusCode,409);
  assert.equal((await b.post(copy,approval,{'x-notes-user':String(userId+1)})).statusCode,403);
  assert.equal(calls.length,0);
  upstreamData = () => ({id,title:'',body:'Owner draft',tags:['goal']});
  const result = await b.post(copy,approval);
  assert.equal(result.statusCode,200,result.body);
  assert.deepEqual(result.json(),{id});
  const call = calls[0];
  assert.equal(call.url.searchParams.get('folder'),'Daily/'+workspaceId+'/'+userId);
  assert.deepEqual(JSON.parse(call.bytes),{request_id:saved.revision,title:'',body:'Owner draft',tags:['goal']});
  responseStatus = 503;
  assert.equal((await b.post(copy,approval)).statusCode,502);
  assert.equal((await b.get(local)).json().total,1);
  assert.equal(JSON.parse(calls[1].bytes).request_id,saved.revision);
});
