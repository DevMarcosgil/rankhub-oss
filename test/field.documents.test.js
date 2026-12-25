// test/field.documents.test.js — documents, folders, access, templates and the Drive mirror (migration 094) through the
// HTTP tool pages, the download route, the job queue and the store. Same harness as test/field.checklists.test.js.
// Storage goes to a throwaway FILE_STORAGE_DIR; the Drive calls go to an in-memory fake through docs.deps.http.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORAGE = path.join(os.tmpdir(), `rh-docs-test-${process.pid}`);
process.env.FILE_STORAGE_DIR = STORAGE;
process.env.FILE_MAX_MB = '25';
delete process.env.FILE_DRIVE_PARENT_ID;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const docs = await import('../src/field/documents.js');
const files = await import('../src/field/files.js');
const { tick } = await import('../src/jobs.js');
const google = await import('../src/integrations/google.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); await fs.rm(STORAGE, { recursive: true, force: true }); });
beforeEach(async () => { await resetTables(); await fs.rm(STORAGE, { recursive: true, force: true }); docs.deps.http = undefined; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function multipart(fields, fileList = []) {
  const b = `----rhdocs${Math.random().toString(16).slice(2)}`;
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of fileList) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${f.field || 'file'}"; filename="${f.name}"\r\nContent-Type: ${f.type || 'application/octet-stream'}\r\n\r\n`), f.bytes, Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${b}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${b}` } };
}
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  // r10 drive (BUG-001): Drive copies are per-project opt-in (default off); these tests exercise the mirror, so opt in.
  await q('INSERT INTO field_workspace_kv (workspace_id, k, v) VALUES (?,?,?)', [workspaceId, `drive_mirror.project.${projectId}`, '1']);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  // Multipart upload to the job page (job_id set) or the project page (no job_id).
  const upload = async (fields, fileList, { tool = 'job', expect = 200 } = {}) => {
    const m = multipart({ project: String(projectId), action: 'upload-document', ...fields }, fileList);
    const r = await b.post(url(tool), m.payload, m.headers);
    assert.equal(r.statusCode, expect, r.body);
    return expect === 200 ? r.json().result : r.json();
  };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId, role: 'owner' }, b, read, act, must, upload };
}
async function member(t, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role) VALUES (?,?,?,?,?)', [t.workspaceId, email, 'x', 'Crew Member', 'member']);
  return createBrowser(app, { cookie: `rh_session=${session(r.insertId, t.workspaceId)}` });
}
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
const logOf = jobId => q(jobId == null ? "SELECT kind, said FROM field_log WHERE job_id IS NULL AND kind='document' ORDER BY id" : "SELECT kind, said FROM field_log WHERE job_id=? AND kind='document' ORDER BY id", jobId == null ? [] : [jobId]);
const storedPath = (t, sha) => path.join(STORAGE, String(t.workspaceId), String(t.projectId), sha.slice(0, 2), sha);

// An in-memory Drive: folder search/create, multipart upload, media download. Records every call.
function fakeDrive() {
  const store = new Map(); const calls = []; let n = 0;
  const res = (status, body, raw) => ({ ok: status < 300, status, json: async () => body, arrayBuffer: async () => (raw ? raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) : new ArrayBuffer(0)) });
  const http = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET' });
    if (url === 'https://oauth2.googleapis.com/token') return res(200, { access_token: 'tok', expires_in: 3600 });
    if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files')) {
      const boundary = /boundary=(.+)$/.exec(init.headers['Content-Type'])[1]; const body = init.body; const bnd = Buffer.from(`--${boundary}`);
      const first = body.indexOf(bnd); const second = body.indexOf(bnd, first + bnd.length); const third = body.indexOf(bnd, second + bnd.length);
      const meta = JSON.parse(body.subarray(first, second).toString().split('\r\n\r\n')[1].trim());
      const seg = body.subarray(second + bnd.length, third); const bytes = Buffer.from(seg.subarray(seg.indexOf('\r\n\r\n') + 4, seg.length - 2));
      const id = `drv-file-${++n}`; store.set(id, { meta, bytes }); return res(200, { id });
    }
    if (url.startsWith('https://www.googleapis.com/drive/v3/files?')) {
      if (init.method === 'POST') { const meta = JSON.parse(init.body); const id = `drv-folder-${++n}`; store.set(id, { meta }); return res(200, { id }); }
      const m = /name = '([^']+)'/.exec(new URL(url).searchParams.get('q') || ''); const parent = /'([^']+)' in parents/.exec(new URL(url).searchParams.get('q') || '')?.[1];
      const hit = [...store.entries()].find(([, v]) => v.meta?.mimeType?.endsWith('folder') && v.meta.name === m?.[1] && (v.meta.parents || ['root'])[0] === parent);
      return res(200, { files: hit ? [{ id: hit[0], name: m[1] }] : [] });
    }
    const media = /\/drive\/v3\/files\/([^?]+)\?alt=media/.exec(url);
    if (media) { const f = store.get(decodeURIComponent(media[1])); return f ? res(200, {}, f.bytes) : res(404, {}); }
    return res(500, { error: { message: `unexpected ${url}` } });
  };
  return { http, calls, store, folderNames: () => [...store.values()].filter(v => v.meta?.mimeType?.endsWith('folder')).map(v => v.meta.name) };
}
async function runJobs(max = 6) { for (let i = 0; i < max; i++) { await tick({ budgetMs: 20000 }); if (!(await one('SELECT id FROM jobs WHERE state IN ("queued","running") LIMIT 1'))) return; } }

test('migration 094 creates the four document tables; files are content-addressed and owner access is an enum', async () => {
  const tables = (await q("SELECT table_name AS t FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name LIKE 'field_document%'")).map(r => r.t || r.TABLE_NAME).sort();
  assert.deepEqual(tables, ['field_document_folders', 'field_document_sign_requests', 'field_document_templates', 'field_documents']);
  const cols = Object.fromEntries((await q("SELECT column_name AS c, is_nullable AS n, column_type AS ty, column_default AS d FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='field_documents'")).map(r => [r.c, r]));
  assert.equal(cols.job_id.n, 'YES', 'project-level documents have no job');
  assert.equal(cols.folder_id.n, 'YES');
  assert.match(cols.sha256.ty, /^char\(64\)$/i);
  assert.match(cols.access.ty, /^enum\('team','owner','customer'\)$/i);
  assert.equal(String(cols.access.d).replace(/^'|'$/g, ''), 'team', 'MariaDB quotes column_default, MySQL does not');
  assert.equal(cols.drive_file_id.n, 'YES');
  for (const c of ['name', 'mime', 'size_bytes', 'storage_key', 'uploaded_by', 'template_id', 'created_at', 'archived_at', 'drive_synced_at', 'drive_error']) assert.ok(cols[c], c);
  const folders = Object.fromEntries((await q("SELECT column_name AS c, is_nullable AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='field_document_folders'")).map(r => [r.c, r.n]));
  assert.deepEqual([folders.job_id, folders.parent_id, folders.name], ['YES', 'YES', 'NO']);
  const tpl = Object.fromEntries((await q("SELECT column_name AS c FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='field_document_templates'")).map(r => [r.c, 1]));
  for (const c of ['workspace_id', 'project_id', 'name', 'body_markdown', 'created_at', 'archived_at']) assert.ok(tpl[c], c);
  assert.ok(await one("SELECT name FROM schema_migrations WHERE name LIKE '094_field_documents%'"));
  assert.equal(config.files.dir, STORAGE, 'FILE_STORAGE_DIR is honoured as an absolute path');
  assert.equal(config.files.maxMb, 25);
});

test('upload stores by hash under <ws>/<project>/<xx>/<sha>, dedupes identical bytes, refuses bad types, logs kind document', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross' });
  const made = await a.upload({ job_id: job.id }, [{ name: 'Contract signed.pdf', bytes: PDF, type: 'application/pdf' }]);
  assert.equal(made.count, 1); assert.equal(made.deduped, 0);
  const row = await one('SELECT * FROM field_documents WHERE id=?', [made.ids[0]]);
  const sha = files.sha256(PDF);
  assert.equal(row.sha256, sha);
  assert.equal(row.storage_key, `${a.workspaceId}/${a.projectId}/${sha.slice(0, 2)}/${sha}`);
  assert.equal(row.name, 'Contract signed.pdf', 'the original name lives only in the database');
  assert.equal(row.mime, 'application/pdf');
  assert.equal(Number(row.size_bytes), PDF.length);
  assert.equal(row.uploaded_by, a.userId);
  assert.equal(row.access, 'team');
  assert.equal(Number(row.job_id), job.id);
  assert.deepEqual(await fs.readFile(storedPath(a, sha)), PDF);
  assert.ok(!(await fs.stat(path.join(config.root, 'public', 'storage')).catch(() => null)), 'nothing under public/');

  const again = await a.upload({ job_id: job.id }, [{ name: 'copy of contract.PDF', bytes: PDF }]);
  assert.equal(again.deduped, 1, 'same bytes are recognised');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_documents WHERE sha256=?', [sha])).n), 2, 'two rows');
  assert.equal(Number((await one('SELECT COUNT(DISTINCT storage_key) AS n FROM field_documents WHERE sha256=?', [sha])).n), 1, 'one file');
  const shard = await fs.readdir(path.join(STORAGE, String(a.workspaceId), String(a.projectId), sha.slice(0, 2)));
  assert.deepEqual(shard, [sha], 'no second copy and no temp file left behind');

  const refused = await a.upload({ job_id: job.id }, [{ name: 'tool.exe', bytes: PDF }], { expect: 400 });
  assert.match(refused.error, /File type not allowed/);
  const lying = await a.upload({ job_id: job.id }, [{ name: 'notes.txt', bytes: PDF, type: 'application/pdf' }], { expect: 400 });
  assert.match(lying.error, /says it is application\/pdf/);
  const empty = await a.upload({ job_id: job.id }, [{ name: 'empty.txt', bytes: Buffer.alloc(0), type: 'text/plain' }], { expect: 400 });
  assert.match(empty.error, /empty/);
  assert.equal((await a.act('job', { action: 'upload-document', job_id: job.id })).statusCode, 400, 'no file field');
  const archivedJob = await a.must('board', { action: 'create', customer_name: 'Gone Soon' });
  await a.must('job', { action: 'archive', job_id: archivedJob.id });
  await a.upload({ job_id: archivedJob.id }, [{ name: 'late.pdf', bytes: PDF }], { expect: 409 });

  const rec = (await a.read('job', `&job=${job.id}&tab=documents`)).extra;
  assert.equal(rec.documents.count, 2);
  assert.equal(rec.documents.documents.length, 2);
  assert.equal(rec.documents.documents[0].download_url, `/field/documents/${again.ids[0]}/download`);
  assert.equal(rec.documents.documents[0].drive, 'pending');
  const said = (await logOf(job.id)).map(l => l.said);
  assert.match(said[0], /^Uploaded "Contract signed\.pdf" \(\d+ B\)$/);
  assert.match(said[1], /^Uploaded "copy of contract\.PDF" \(\d+ B, same bytes already stored\)$/);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='field_document_mirror'")).n), 2, 'each document queues its Drive mirror');
});

test('download needs a session, checks the workspace, and owner-only documents are hidden from and refused to members', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Ann Lee' });
  const made = await a.upload({ job_id: job.id }, [{ name: 'scope.pdf', bytes: PDF }]);
  const url = `/field/documents/${made.ids[0]}/download`;
  const anon = await app.inject({ method: 'GET', url });
  assert.equal(anon.statusCode, 302, 'no session: sent to login');
  assert.match(anon.headers.location, /^\/login/);
  assert.equal((await app.inject({ method: 'GET', url, headers: { accept: 'application/json' } })).statusCode, 401);
  const got = await a.b.get(url);
  assert.equal(got.statusCode, 200);
  assert.equal(got.headers['content-type'], 'application/pdf');
  assert.equal(got.headers['content-disposition'], 'attachment; filename="scope.pdf"');
  assert.equal(got.headers['x-content-type-options'], 'nosniff');
  assert.deepEqual(got.rawPayload, PDF);
  assert.match((await a.b.get(`${url}?inline=1`)).headers['content-disposition'], /^inline/);
  assert.equal((await b.b.get(url)).statusCode, 404, 'another workspace never learns the document exists');

  const crew = await member(a, 'crew-a@example.com');
  assert.equal((await crew.get(url)).statusCode, 200, 'team access: any member');
  assert.equal((await crew.post(`/field/job?format=json&project=${a.projectId}`, { action: 'set-access', job_id: job.id, document_id: made.ids[0], access: 'owner' })).statusCode, 403, 'a member cannot make a document owner-only');
  assert.equal((await a.act('job', { action: 'set-access', job_id: job.id, document_id: made.ids[0], access: 'secret' })).statusCode, 400);
  await a.must('job', { action: 'set-access', job_id: job.id, document_id: made.ids[0], access: 'owner' });
  assert.equal((await crew.get(url)).statusCode, 403, 'owner-only: refused to a member');
  assert.equal((await a.b.get(url)).statusCode, 200, 'owner still opens it');
  const crewView = await crew.get(`/field/job?format=json&project=${a.projectId}&job=${job.id}&tab=documents`);
  assert.equal(crewView.json().extra.documents.documents.length, 0, 'hidden from the member\'s list');
  assert.equal(crewView.json().extra.documents.count, 0);
  assert.equal((await crew.post(`/field/job?format=json&project=${a.projectId}`, { action: 'rename-document', job_id: job.id, document_id: made.ids[0], name: 'x.pdf' })).statusCode, 403, 'members cannot touch an owner-only document');
  assert.equal((await a.read('job', `&job=${job.id}&tab=documents`)).extra.documents.documents.length, 1);
  const crewProject = await crew.get(`/field/documents?format=json&project=${a.projectId}`);
  assert.equal(crewProject.json().kpis[0].value, 0, 'the report hides it too');
  await a.must('job', { action: 'set-access', job_id: job.id, document_id: made.ids[0], access: 'customer' });
  assert.equal((await crew.get(url)).statusCode, 200);
  const said = (await logOf(job.id)).map(l => l.said);
  assert.match(said[1], /^Access on "scope\.pdf": team → owner$/);
  assert.match(said[2], /^Access on "scope\.pdf": owner → customer$/);

  // The file is not there and Drive has no copy yet: the route says so instead of 500.
  await fs.rm(STORAGE, { recursive: true, force: true });
  const gone = await a.b.get(url);
  assert.equal(gone.statusCode, 404);
  assert.match(gone.json().message, /has not reached Drive yet/);
});

test('folders nest per job, documents move between them, archive hides and restore brings back, rename keeps the type', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Pruitt' });
  const other = await a.must('board', { action: 'create', customer_name: 'Elsewhere' });
  const permits = await a.must('job', { action: 'create-folder', job_id: job.id, name: 'Permits' });
  const sub = await a.must('job', { action: 'create-folder', job_id: job.id, name: '2026', parent_id: permits.id });
  const deep = await a.must('job', { action: 'create-folder', job_id: job.id, name: 'Q4', parent_id: sub.id });
  assert.equal((await a.act('job', { action: 'create-folder', job_id: job.id, name: 'Too deep', parent_id: deep.id })).statusCode, 400);
  const otherFolder = await a.must('job', { action: 'create-folder', job_id: other.id, name: 'Other job' });
  assert.equal((await a.act('job', { action: 'create-folder', job_id: job.id, name: 'Cross', parent_id: otherFolder.id })).statusCode, 400, 'a parent must be on the same job');

  const made = await a.upload({ job_id: job.id, folder_id: String(permits.id) }, [{ name: 'permit.pdf', bytes: PDF }]);
  const id = made.ids[0];
  let tab = (await a.read('job', `&job=${job.id}&tab=documents`)).extra.documents;
  assert.deepEqual(tab.folders.map(f => [f.path, f.depth, f.files]), [['Permits', 0, 1], ['Permits / 2026', 1, 0], ['Permits / 2026 / Q4', 2, 0]]);
  assert.equal(Number(tab.documents[0].folder_id), permits.id);
  assert.equal(tab.documents[0].folder_name, 'Permits');
  await a.must('job', { action: 'move-document', job_id: job.id, document_id: id, folder_id: sub.id });
  assert.equal(Number((await one('SELECT folder_id FROM field_documents WHERE id=?', [id])).folder_id), sub.id);
  assert.equal((await a.act('job', { action: 'move-document', job_id: job.id, document_id: id, folder_id: otherFolder.id })).statusCode, 400, 'never into another job\'s folder');
  assert.equal((await a.read('job', `&job=${job.id}&tab=documents&folder=${sub.id}`)).extra.documents.documents.length, 1, '?folder= filters');
  assert.equal((await a.read('job', `&job=${job.id}&tab=documents&folder=${permits.id}`)).extra.documents.documents.length, 0);
  assert.equal((await a.act('job', { action: 'remove-folder', job_id: job.id, folder_id: sub.id })).statusCode, 409, 'a folder with a live document stays');
  assert.equal((await a.act('job', { action: 'remove-folder', job_id: job.id, folder_id: permits.id })).statusCode, 409, 'a folder with subfolders stays');
  await a.must('job', { action: 'move-document', job_id: job.id, document_id: id, folder_id: '' });
  assert.equal((await one('SELECT folder_id FROM field_documents WHERE id=?', [id])).folder_id, null);
  await a.must('job', { action: 'remove-folder', job_id: job.id, folder_id: deep.id });
  await a.must('job', { action: 'rename-folder', job_id: job.id, folder_id: sub.id, name: '2027' });
  await a.must('job', { action: 'remove-folder', job_id: job.id, folder_id: sub.id });
  tab = (await a.read('job', `&job=${job.id}&tab=documents`)).extra.documents;
  assert.deepEqual(tab.folders.map(f => f.path), ['Permits']);

  const renamed = await a.must('job', { action: 'rename-document', job_id: job.id, document_id: id, name: 'Building permit.docx' });
  assert.equal(renamed.name, 'Building permit.pdf', 'a rename never changes the stored type');
  await a.must('job', { action: 'archive-document', job_id: job.id, document_id: id });
  tab = (await a.read('job', `&job=${job.id}&tab=documents`)).extra.documents;
  assert.equal(tab.documents.length, 0); assert.equal(tab.count, 0);
  assert.equal((await a.read('job', `&job=${job.id}&tab=documents&archived=1`)).extra.documents.documents.length, 1);
  assert.equal((await a.b.get(`/field/documents/${id}/download`)).statusCode, 200, 'the bytes stay and the link still works');
  assert.ok(await fs.stat(storedPath(a, files.sha256(PDF))));
  await a.must('job', { action: 'restore-document', job_id: job.id, document_id: id });
  assert.equal((await a.read('job', `&job=${job.id}&tab=documents`)).extra.documents.count, 1);
  const said = (await logOf(job.id)).map(l => l.said);
  assert.match(said[0], /^Folder "Permits" created$/);
  assert.match(said[1], /^Folder "Permits \/ 2026" created$/);
  assert.match(said[2], /^Folder "2026 \/ Q4" created$/);
  assert.match(said[3], /^Uploaded "permit\.pdf" \(\d+ B, in Permits\)$/);
  assert.match(said[4], /^Moved "permit\.pdf" to "2026"$/);
  assert.match(said[5], /^Moved "permit\.pdf" to the top level$/);
  assert.match(said[6], /^Folder "Q4" removed$/);
  assert.match(said[7], /^Folder "2026" renamed to "2027"$/);
  assert.match(said[9], /^Renamed "permit\.pdf" to "Building permit\.pdf"$/);
  assert.match(said[10], /^Archived "Building permit\.pdf"$/);
  assert.match(said[11], /^Restored "Building permit\.pdf"$/);
  assert.equal(said.length, 12, 'the other job\'s folder is in its own log');
  await a.must('job', { action: 'archive', job_id: job.id });
  assert.equal((await a.act('job', { action: 'rename-document', job_id: job.id, document_id: id, name: 'x.pdf' })).statusCode, 409, 'archived jobs are read-only');
});

test('project page: every job plus project-level files, search, KPIs; another project or workspace sees and touches nothing', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Marigold' });
  const JPG = Buffer.from('\xff\xd8\xff\xe0 fake jpeg bytes', 'latin1');
  const onJob = await a.upload({ job_id: job.id }, [{ name: 'roof.jpg', bytes: JPG, type: 'image/jpeg' }]);
  const insurance = await a.must('documents', { action: 'create-folder', name: 'Insurance' });
  const onProject = await a.upload({ folder_id: String(insurance.id) }, [{ name: 'policy.txt', bytes: Buffer.from('policy text'), type: 'text/plain' }], { tool: 'documents' });
  assert.equal((await one('SELECT job_id FROM field_documents WHERE id=?', [onProject.ids[0]])).job_id, null);
  let page = await a.read('documents');
  assert.deepEqual(page.kpis.map(k => [k.label, k.value]), [['Files', 2], ['Size', docs.sizeLabel(JPG.length + 11)], ['This week', 2], ['On Drive', '0/2']]);
  assert.equal(page.kpis[0].sub, '1 at project level');
  assert.equal(page.extra.documents.length, 2);
  assert.deepEqual(page.extra.documents.map(d => [d.name, d.job_code || null, d.folder_name || null]), [['policy.txt', null, 'Insurance'], ['roof.jpg', job.job_code, null]]);
  assert.deepEqual(page.extra.folders.map(f => [f.path, f.files]), [['Insurance', 1]]);
  assert.equal(page.tables[0].rows.length, 2);
  assert.equal((await a.read('documents', `&search=${encodeURIComponent(job.job_code)}`)).extra.documents.length, 1, 'search by Job ID');
  assert.equal((await a.read('documents', '&search=policy')).extra.documents.length, 1);
  assert.equal((await a.read('documents', '&search=Insurance')).extra.documents.length, 1, 'search by folder');
  assert.equal((await a.read('documents', '&job=project')).extra.documents.length, 1);
  assert.equal((await a.read('documents', `&job=${job.id}`)).extra.documents.length, 1);
  assert.equal((await a.read('documents', `&folder=${insurance.id}`)).extra.documents.length, 1);
  assert.deepEqual((await logOf(null)).map(l => l.said), ['Folder "Insurance" created', 'Uploaded "policy.txt" (11 B, in Insurance)']);

  assert.equal((await b.read('documents')).extra.documents.length, 0);
  assert.equal((await b.read('documents')).kpis[0].value, 0);
  for (const action of ['rename-document', 'move-document', 'archive-document', 'set-access', 'retry-drive']) {
    assert.equal((await b.act('documents', { action, document_id: onJob.ids[0], name: 'x.jpg', access: 'team' })).statusCode, 404, action);
  }
  assert.equal((await b.act('documents', { action: 'rename-folder', folder_id: insurance.id, name: 'Taken' })).statusCode, 404);
  assert.equal((await b.act('documents', { action: 'remove-folder', folder_id: insurance.id })).statusCode, 404);
  assert.equal((await b.b.get(`/field/documents/${onJob.ids[0]}/download`)).statusCode, 404);
  assert.equal((await one('SELECT name FROM field_documents WHERE id=?', [onJob.ids[0]])).name, 'roof.jpg');

  const p2 = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Brand 2', 'second.example'])).insertId;
  const r = await a.b.get(`/field/documents?format=json&project=${p2}`);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().extra.documents.length, 0, 'a second project in the same workspace is fenced');
  assert.equal((await a.b.post(`/field/documents?format=json&project=${p2}`, { action: 'archive-document', document_id: onJob.ids[0] })).statusCode, 404);
  const m = multipart({ project: String(p2), action: 'upload-document', folder_id: String(insurance.id) }, [{ name: 'x.txt', bytes: Buffer.from('x'), type: 'text/plain' }]);
  assert.equal((await a.b.post(`/field/documents?format=json&project=${p2}`, m.payload, m.headers)).statusCode, 404, 'another project\'s folder is invisible');
  page = await a.read('documents');
  assert.equal(page.extra.documents.length, 2, 'project A still has exactly its two documents');
});

test('template questions prompt by list and visibility, validate typed answers and include only referenced answers', async () => {
  const a = await tenant('doc-prompts@example.com');
  const form = await a.must('job-forms', { action: 'form-save', name: 'Inspection questions',
    label: ['Units', 'Slope', 'Ready', 'Reason', 'Internal'], kind: ['whole', 'decimal', 'yesno', 'text', 'text'],
    question_visibility: ['visible', 'hidden', 'visible', 'visible', 'hidden'] });
  const fields = await q('SELECT id FROM field_form_fields WHERE template_id=? ORDER BY sort_order', [form.id]);
  const [units, slope, ready, reason, internal] = fields.map(f => f.id);
  const template = await a.must('documents', { action: 'create-doc-template', name: 'Inspection', body_markdown: `{{question.${units}}} at {{question.${slope}}}: {{question.${ready}}}` });
  const page = await a.b.get(`/field/documents?project=${a.projectId}`);
  for (const id of [units, slope, ready, reason]) assert.match(page.body, new RegExp('name="answer_' + template.id + '_' + id + '"'));
  assert.doesNotMatch(page.body, new RegExp('name="answer_' + template.id + '_' + internal + '"'));
  const key = id => `answer_${template.id}_${id}`;
  const input = { action: 'generate-document', template_id: template.id, [key(units)]: '2', [key(slope)]: '4.25', [key(ready)]: 'no', [key(reason)]: 'Keep internal' };
  const doc = await a.must('documents', input);
  assert.equal((await a.b.get(`/field/documents/${doc.id}/download`)).payload, '2 at 4.25: no\n');
  for (const [id, invalid] of [[units, '1.5'], [slope, 'NaN'], [ready, 'sometimes']]) {
    assert.equal((await a.act('documents', { ...input, [key(id)]: invalid })).statusCode, 400);
  }
  const b = await tenant('other-doc-prompts@example.com');
  const foreign = await b.must('documents', { action: 'create-doc-template', name: 'Other', body_markdown: `{{question.${units}}}` });
  assert.equal((await b.act('documents', { action: 'generate-document', template_id: foreign.id })).statusCode, 400);
  await a.must('settings', { action: 'set-feature', key: 'jobs.document_questions', on: '0' });
  const disabled = await a.b.get(`/field/documents?project=${a.projectId}`);
  assert.doesNotMatch(disabled.body, new RegExp('name="answer_' + template.id + '_'));
  assert.equal((await a.act('documents', input)).statusCode, 409);
});

test('a job document can use answers from one submitted form on the same job', async () => {
  const a = await tenant('forms-doc@example.com');
  const makeJob = name => a.must('board', { action: 'create', customer_name: name, address: '12 Elm St' });
  const job = await makeJob('Inspection');
  const other = await makeJob('Other job');
  const form = await a.must('job-forms', { action: 'form-save', name: 'Roof check', label: 'Damage', kind: 'text' });
  const field = await one('SELECT id FROM field_form_fields WHERE template_id=?', [form.id]);
  const fill = await a.must('job-forms', { action: 'form-fill', job_id: job.id, template_id: form.id, [`f_${field.id}`]: 'Two loose shingles' });
  const tpl = await a.must('documents', { action: 'create-doc-template', name: 'Inspection result', body_markdown: `{{form.name}}: {{form.field.${field.id}}}\n{{form.answers}}` });
  const payload = { action: 'generate-document', job_id: job.id, template_id: tpl.id, form_fill_id: fill.id };
  const page = await a.b.get(`/field/job?project=${a.projectId}&job=${job.id}&tab=documents`);
  assert.match(page.body, /name="form_fill_id"/);
  const doc = await a.must('job', payload);
  assert.deepEqual(doc.missing, []);
  assert.equal((await a.b.get(`/field/documents/${doc.id}/download`)).payload, 'Roof check: Two loose shingles\nDamage: Two loose shingles\n');
  assert.equal((await a.act('job', { ...payload, job_id: other.id })).statusCode, 404);
  assert.equal((await a.act('job', { ...payload, form_fill_id: '' })).statusCode, 400);
});

test('templates: merge fields render for a job into a stored .md or .html document; archived templates refuse', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross', address: '12 Elm St, Richmond KY' });
  const tpl = await a.must('documents', { action: 'create-doc-template', name: 'Welcome letter', body_markdown: '# Welcome, {{customer.name}}\n\nJob **{{job.code}}** at {{job.address}}.\nPrepared {{today}} by {{project.name}}. {{nope.field}}\n\n- Keep this\n- And this' });
  assert.equal((await a.act('documents', { action: 'create-doc-template', name: 'Empty', body_markdown: '' })).statusCode, 400);
  const made = await a.must('job', { action: 'generate-document', job_id: job.id, template_id: tpl.id });
  const { date: today } = (await import('../src/field/store.js')).businessDay();
  assert.equal(made.name, `Welcome letter - ${job.job_code} - ${today}.md`);
  assert.equal(made.format, 'md');
  assert.deepEqual(made.missing, ['nope.field'], 'unknown fields are reported, not invented');
  const row = await one('SELECT * FROM field_documents WHERE id=?', [made.id]);
  assert.equal(row.mime, 'text/markdown');
  assert.equal(Number(row.template_id), tpl.id);
  const text = (await a.b.get(`/field/documents/${made.id}/download`)).payload;
  assert.equal(text, `# Welcome, Dana Ross\n\nJob **${job.job_code}** at 12 Elm St, Richmond KY.\nPrepared ${today} by Brand. \n\n- Keep this\n- And this\n`);

  const html = await a.must('job', { action: 'generate-document', job_id: job.id, template_id: tpl.id, output: 'html' });
  assert.equal(html.name, `Welcome letter - ${job.job_code} - ${today}.html`);
  const body = (await a.b.get(`/field/documents/${html.id}/download`)).payload;
  assert.match(body, /^<!doctype html>/);
  assert.match(body, /<h1>Welcome, Dana Ross<\/h1>/);
  assert.match(body, new RegExp(`<p>Job <strong>${job.job_code}</strong> at 12 Elm St, Richmond KY\\.<br>Prepared ${today} by Brand\\.</p>`));
  assert.match(body, /<ul>\n<li>Keep this<\/li>\n<li>And this<\/li>\n<\/ul>/);
  assert.equal((await one('SELECT mime FROM field_documents WHERE id=?', [html.id])).mime, 'text/html');
  assert.match((await a.b.get(`/field/documents/${html.id}/download?inline=1`)).headers['content-disposition'], /^attachment/, 'HTML is never rendered inline');

  const project = await a.must('documents', { action: 'generate-document', template_id: tpl.id });
  assert.equal((await one('SELECT job_id FROM field_documents WHERE id=?', [project.id])).job_id, null);
  assert.match((await a.b.get(`/field/documents/${project.id}/download`)).payload, /^# Welcome, \n/);
  assert.equal((await a.read('documents')).extra.templates[0].used, 3);

  await a.must('documents', { action: 'update-doc-template', template_id: tpl.id, name: 'Welcome v2', body_markdown: 'Hello {{customer.name}}' });
  assert.equal((await a.read('documents', `&template=${tpl.id}`)).extra.editing.body_markdown, 'Hello {{customer.name}}');
  const editor = await a.b.get(`/field/documents?project=${a.projectId}&template=${tpl.id}`);
  assert.equal(editor.statusCode, 200, editor.body);
  assert.match(editor.body, /Edit template: Welcome v2/);
  assert.match(editor.body, /name="action" value="update-doc-template"/);
  assert.match(editor.body, /Hello \{\{customer\.name\}\}<\/textarea>/);
  assert.equal((await a.b.get(`/field/documents?project=${a.projectId}&template=999999`)).statusCode, 404);
  await a.must('documents', { action: 'archive-doc-template', template_id: tpl.id });
  assert.equal((await a.read('documents')).extra.templates.length, 0);
  assert.equal((await a.read('documents', '&templates=archived')).extra.templates.length, 1);
  assert.equal((await a.act('job', { action: 'generate-document', job_id: job.id, template_id: tpl.id })).statusCode, 409);
  assert.equal((await a.act('documents', { action: 'update-doc-template', template_id: tpl.id, name: 'x', body_markdown: 'y' })).statusCode, 409);
  await a.must('documents', { action: 'restore-doc-template', template_id: tpl.id });
  assert.equal((await a.read('documents')).extra.templates.length, 1);
  const said = (await logOf(job.id)).map(l => l.said);
  assert.match(said[0], new RegExp(`^Generated "Welcome letter - ${job.job_code} - ${today}\\.md" \\(\\d+ B\\)$`));
  assert.equal(docs.renderTemplate('{{ a }} and {{b}}', { a: 1 }).text, '1 and ');
  assert.equal(docs.mdToHtml('## T\n\n1. one\n2. two\n\n*x* <b>').replace(/\n/g, ''), '<h2>T</h2><ol><li>one</li><li>two</li></ol><p><em>x</em> &lt;b&gt;</p>');
});

test('pages render (job tab, project page) and the API tool is read-only', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Pruitt' });
  const made = await a.upload({ job_id: job.id }, [{ name: 'scope.pdf', bytes: PDF }]);
  await a.must('job', { action: 'create-folder', job_id: job.id, name: 'Permits' });
  const page = await a.b.get(`/field/job?project=${a.projectId}&job=${job.id}&tab=documents`);
  assert.equal(page.statusCode, 200, page.body);
  assert.match(page.body, /Documents 1<\/a>/, 'tab label carries the count');
  assert.match(page.body, /enctype="multipart\/form-data"/);
  assert.match(page.body, /name="action" value="upload-document"/);
  assert.match(page.body, /name="_csrf"/, 'the multipart form carries the CSRF field too');
  assert.match(page.body, new RegExp(`href="/field/documents/${made.ids[0]}/download"`));
  assert.match(page.body, /Permits \(0\)/);
  assert.match(page.body, /name="action" value="set-access"/);
  assert.match(page.body, /name="action" value="generate-document"|Create one on Documents/);
  assert.doesNotMatch((await a.b.get(`/field/job?project=${a.projectId}&job=${job.id}`)).body, /name="action" value="upload-document"/, 'the section lives on its own tab');

  const list = await a.b.get(`/field/documents?project=${a.projectId}`);
  assert.equal(list.statusCode, 200, list.body);
  assert.match(list.body, /scope\.pdf/);
  assert.match(list.body, /name="action" value="create-doc-template"/);
  assert.match(list.body, /\{\{job\.code\}\}/);
  assert.match(list.body, /href="\/field\/documents/, 'linked from the Jobs nav');
  assert.match(list.body, new RegExp(`job=${job.id}&(amp;)?tab=documents`), 'job files link back to the job');

  const { toolList, runTool } = await import('../src/api/tools.js');
  assert.ok(toolList().find(x => x.key === 'field/documents')?.handler, 'exposed over REST/MCP like every ia.js tool');
  const ws = await one('SELECT * FROM workspaces WHERE id=?', [a.workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [a.userId]);
  const auth = { user, workspace: ws };
  const r = await runTool({ auth, toolkit: 'field', slug: 'documents', args: { project: a.projectId } });
  assert.equal(r.status, 200);
  assert.equal(r.body.extra.documents.length, 1);
  assert.equal(r.body.extra.documents[0].name, 'scope.pdf');
  assert.equal(r.body.kpis[0].value, 1);
  assert.equal(r.body.spend.run, false);
  const refused = await runTool({ auth, toolkit: 'field', slug: 'documents', args: { project: a.projectId, action: 'archive-document', params: { document_id: made.ids[0] } } });
  assert.equal(refused.status, 200);
  assert.equal((await one('SELECT archived_at FROM field_documents WHERE id=?', [made.ids[0]])).archived_at, null, 'without run:true the API never writes');
});

test('a 26 MB upload is refused with 413 and nothing is stored', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Big File' });
  const big = Buffer.alloc(26 * 1024 * 1024, 0x61);
  const m = multipart({ project: String(a.projectId), action: 'upload-document', job_id: String(job.id) }, [{ name: 'huge.pdf', bytes: big, type: 'application/pdf' }]);
  const r = await a.b.post(`/field/job?format=json&project=${a.projectId}`, m.payload, m.headers);
  assert.equal(r.statusCode, 413, r.body.slice(0, 200));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_documents')).n), 0);
  assert.equal(await fs.stat(STORAGE).catch(() => null), null, 'no byte reached the disk');
  await assert.rejects(files.putBytes(a.scope, big), { statusCode: 413 });
  const fine = await a.upload({ job_id: job.id }, [{ name: 'ok.pdf', bytes: Buffer.alloc(1024 * 1024, 0x62), type: 'application/pdf' }]);
  assert.equal(fine.count, 1, 'a 1 MB file still goes through (not the Fastify 2 MB default body limit either)');
});

test('Drive mirror: the job copies each file to <JobID>/Documents, a download falls back to Drive, no connector is reported on the row', async () => {
  const a = await tenant('owner-a@example.com');
  await google.saveConnector(a.workspaceId, { refresh_token: 'r', access_token: 'a', expires_at: Date.now() + 3600000 });
  const drive = fakeDrive(); docs.deps.http = drive.http;
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross' });
  const made = await a.upload({ job_id: job.id }, [{ name: 'contract.pdf', bytes: PDF }]);
  const queued = await one("SELECT * FROM jobs WHERE type='field_document_mirror'");
  assert.equal(queued.state, 'queued');
  assert.equal(Number(queued.workspace_id), a.workspaceId);
  await runJobs();
  const row = await one('SELECT * FROM field_documents WHERE id=?', [made.ids[0]]);
  assert.equal(row.drive_file_id, 'drv-file-3');
  assert.ok(row.drive_synced_at instanceof Date);
  assert.equal(row.drive_error, null);
  assert.deepEqual(drive.folderNames(), [job.job_code, 'Documents'], 'folders <JobID>/Documents, created once');
  const uploaded = drive.store.get('drv-file-3');
  assert.equal(uploaded.meta.name, 'contract.pdf');
  assert.deepEqual(uploaded.meta.parents, ['drv-folder-2']);
  assert.deepEqual(uploaded.bytes, PDF);
  assert.equal((await one("SELECT state FROM jobs WHERE type='field_document_mirror'")).state, 'done');
  assert.equal((await a.read('job', `&job=${job.id}&tab=documents`)).extra.documents.documents[0].drive, 'synced');

  // A second document on the same job reuses the folders; identical bytes still get their own Drive file.
  const second = await a.upload({ job_id: job.id }, [{ name: 'contract-copy.pdf', bytes: PDF }]);
  await runJobs();
  assert.equal((await one('SELECT drive_file_id FROM field_documents WHERE id=?', [second.ids[0]])).drive_file_id, 'drv-file-4');
  assert.deepEqual(drive.folderNames(), [job.job_code, 'Documents']);

  // Deploy wiped the local cache: the download fetches from Drive by id, verifies the hash and refills the cache.
  await fs.rm(STORAGE, { recursive: true, force: true });
  const got = await a.b.get(`/field/documents/${made.ids[0]}/download`);
  assert.equal(got.statusCode, 200);
  assert.deepEqual(got.rawPayload, PDF);
  assert.ok(drive.calls.some(c => /drv-file-3\?alt=media/.test(c.url)));
  assert.deepEqual(await fs.readFile(storedPath(a, files.sha256(PDF))), PDF, 'cache refilled');

  // No Google connector: the row says so, the job completes (no endless retry), Retry re-queues once reconnected.
  const b = await tenant('owner-b@example.com');
  const jobB = await b.must('board', { action: 'create', customer_name: 'No Drive' });
  const madeB = await b.upload({ job_id: jobB.id }, [{ name: 'notes.txt', bytes: Buffer.from('hello'), type: 'text/plain' }]);
  await runJobs();
  const rowB = await one('SELECT * FROM field_documents WHERE id=?', [madeB.ids[0]]);
  assert.equal(rowB.drive_file_id, null);
  assert.match(rowB.drive_error, /Google is not connected/);
  assert.equal((await b.read('job', `&job=${jobB.id}&tab=documents`)).extra.documents.documents[0].drive, 'failed');
  assert.equal((await b.read('documents')).kpis[3].sub, '1 failed');
  const retry = await b.must('job', { action: 'retry-drive', job_id: jobB.id, document_id: madeB.ids[0] });
  assert.equal(retry.queued, true);
  assert.equal((await one('SELECT drive_error FROM field_documents WHERE id=?', [madeB.ids[0]])).drive_error, null);
  await google.saveConnector(b.workspaceId, { refresh_token: 'r', access_token: 'a', expires_at: Date.now() + 3600000 });
  await runJobs();
  assert.equal((await one('SELECT drive_file_id FROM field_documents WHERE id=?', [madeB.ids[0]])).drive_file_id, 'drv-file-7');
  assert.ok(drive.folderNames().includes(jobB.job_code));
  const all = await b.must('documents', { action: 'retry-drive-all' });
  assert.equal(all.queued, 0, 'nothing left unsynced');
});
