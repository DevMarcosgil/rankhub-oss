// test/office.documents.db.test.js — Office v1 store over a real database (migration 886):
// create blank, create from template, update with job/contact links (validated against the same
// project), save-as-template, soft delete, and cross-workspace isolation. Run it alone with your
// own TEST_DATABASE_URL (repo AGENTS.md rule 12).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables } from './helpers.js';

await ensureTestDb();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const O = await import('../src/office/documents.js');

let a, b, jobId, contactId;
const scopeA = () => ({ workspaceId: a.workspaceId, projectId: a.projectId, userId: a.userId });
const scopeB = () => ({ workspaceId: b.workspaceId, projectId: b.projectId, userId: b.userId });

before(async () => {
  await resetTables();
  const mk = async (email, name) => {
    const acct = await createWorkspaceWithOwner({ email, password: 'temporary1!test', workspaceName: name, plan: 'internal' });
    const p = await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,?,'')", [acct.workspaceId, name]);
    return { ...acct, projectId: p.insertId };
  };
  a = await mk('office-a@example.org', 'OfficeA');
  b = await mk('office-b@example.org', 'OfficeB');
  const contact = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [a.workspaceId, a.projectId, 'Pat Customer', 'pat@example.com']);
  contactId = contact.insertId;
  const job = await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, contact_id) VALUES (?,?,?,?)', [a.workspaceId, a.projectId, '26-9-Test', contactId]);
  jobId = job.insertId;
});
after(async () => { await closePool(); });

test('create blank, read back, list and search', async () => {
  const doc = await O.createDocument(scopeA(), { title: 'Welcome letter', content: '# Hello\n\nWelcome aboard.' });
  assert.equal(doc.title, 'Welcome letter');
  assert.equal(doc.is_template, false);
  assert.equal(doc.status, 'draft');
  const rows = await O.listDocuments(scopeA(), {});
  assert.ok(rows.some((r) => r.id === doc.id));
  const found = await O.listDocuments(scopeA(), { search: 'Welcome' });
  assert.equal(found.length, 1);
  const missed = await O.listDocuments(scopeA(), { search: 'no such title' });
  assert.equal(missed.length, 0);
});

test('templates: save-as-template copies, create-from-template copies the body and keeps the link', async () => {
  const doc = await O.createDocument(scopeA(), { title: 'Scope of work', content: '## Scope\n\n- Item one' });
  const tpl = await O.saveAsTemplate(scopeA(), doc.id);
  assert.equal(tpl.is_template, true);
  assert.equal(tpl.content, doc.content);
  const original = await O.readDocument(scopeA(), doc.id);
  assert.equal(original.is_template, false, 'the original stays a document');
  const fromTpl = await O.createDocument(scopeA(), { template_id: tpl.id });
  assert.equal(fromTpl.content, tpl.content);
  assert.equal(fromTpl.title, 'Scope of work');
  assert.equal(fromTpl.template_id, tpl.id);
  const shelf = await O.listDocuments(scopeA(), { templates: true });
  assert.ok(shelf.some((r) => r.id === tpl.id));
  const library = await O.listDocuments(scopeA(), {});
  assert.ok(!library.some((r) => r.id === tpl.id), 'templates stay off the document list');
});

test('update links a job and a contact of the same project; a foreign job is refused', async () => {
  const doc = await O.createDocument(scopeA(), { title: 'Linked doc' });
  const saved = await O.updateDocument(scopeA(), doc.id, { job_id: jobId, contact_id: contactId });
  assert.equal(saved.job_label, '26-9-Test · Pat Customer');
  assert.equal(saved.contact_label, 'Pat Customer');
  await assert.rejects(() => O.updateDocument(scopeA(), doc.id, { job_id: 999999 }), /not in this project/);
  const unlinked = await O.updateDocument(scopeA(), doc.id, { job_id: '', contact_id: '' });
  assert.equal(unlinked.job_id, null);
  assert.equal(unlinked.contact_id, null);
});

test('archive is a soft delete and other workspaces cannot see the record', async () => {
  const doc = await O.createDocument(scopeA(), { title: 'To delete' });
  await assert.rejects(() => O.readDocument(scopeB(), doc.id), /not found/i);
  await O.archiveDocument(scopeA(), doc.id);
  await assert.rejects(() => O.readDocument(scopeA(), doc.id), /not found/i);
  const rows = await O.listDocuments(scopeA(), {});
  assert.ok(!rows.some((r) => r.id === doc.id));
  const raw = await q('SELECT archived_at FROM office_documents WHERE id = ?', [doc.id]);
  assert.ok(raw[0].archived_at, 'the row is kept with archived_at set');
});
