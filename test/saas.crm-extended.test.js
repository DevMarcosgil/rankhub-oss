// CRM extended behaviours, ported from the ghl-clone starter's test/crm-extended.test.js (3 tests).
// Companies are a text column here and custom contact fields are not ported yet (see docs/CRM-MERGE-PLAN.md).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json().extra; };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, projectId, b, read, act, must };
}

test('contact import previews without changes, handles quoted CSV, preserves originals and applies once', async () => {
  const a = await tenant('alpha@example.com'); const other = await tenant('beta@example.com');
  await a.must('contacts', { action: 'create', name: 'Original', email: 'existing@rankhub-fixtures.com' });
  const preview = await a.must('contacts', { action: 'import-preview', csv: 'name,email,phone\r\n"Doe, Jane",jane@rankhub-fixtures.com,"555-0100"\r\nReplacement,existing@rankhub-fixtures.com,\r\nDuplicate,jane@rankhub-fixtures.com,\r\nBad,bad-email,\r\n"=SUM(1,2)",formula@rankhub-fixtures.com,' });
  assert.deepEqual(preview.counts, { create: 2, duplicate: 2, rejected: 1 });
  assert.equal((await a.read('contacts')).total, 1, 'preview saved nothing');
  assert.equal((await other.act('contacts', { action: 'import-apply', batch_id: preview.id, confirm: true })).statusCode, 404);
  const applied = await a.must('contacts', { action: 'import-apply', batch_id: preview.id, confirm: true });
  assert.deepEqual(applied, { created: 2, duplicate: 2, rejected: 1 });
  assert.deepEqual(await a.must('contacts', { action: 'import-apply', batch_id: preview.id, confirm: true }), applied, 'replay returns the saved result');
  assert.equal((await a.read('contacts')).total, 3);
  assert.equal((await a.read('contacts', '&search=existing')).contacts[0].name, 'Original');
  const csv = (await a.b.get(`/crm/export/contacts.csv?project=${a.projectId}`)).body;
  assert.match(csv, /"Doe, Jane"/); assert.match(csv, /"'=SUM\(1,2\)"/);
  assert.equal((await a.act('contacts', { action: 'import-preview', csv: 'name,email\n"Unclosed,b@rankhub-fixtures.com' })).statusCode, 400);
});

test('contact edits enforce revision, tags and archive filters', async () => {
  const a = await tenant('alpha@example.com'); const other = await tenant('beta@example.com');
  const contact = await a.must('contacts', { action: 'create', name: 'Jane', email: 'jane@rankhub-fixtures.com' });
  await a.must('contacts', { action: 'create', name: 'Taken', email: 'taken@rankhub-fixtures.com' });
  assert.equal((await a.act('contacts', { action: 'update', contact_id: contact.id, name: 'Jane', revision: 1, email: 'taken@rankhub-fixtures.com' })).statusCode, 409);
  const edited = await a.must('contacts', { action: 'update', contact_id: contact.id, name: 'Jane Doe', revision: 1, company: 'Doe Roofing' });
  assert.equal(edited.revision, 2); assert.equal(edited.company, 'Doe Roofing');
  assert.equal((await a.act('contacts', { action: 'update', contact_id: contact.id, name: 'Stale', revision: 1 })).statusCode, 409);
  assert.deepEqual((await a.must('contacts', { action: 'save-tags', contact_id: contact.id, tags: ['Priority', 'priority', 'Customer'] })).tags, ['priority', 'customer']);
  assert.equal((await a.read('contacts', '&tag=priority')).total, 1);
  assert.equal((await other.read('contacts', `&contact=${contact.id}`)).selected, null);
  assert.equal((await other.act('contacts', { action: 'update', contact_id: contact.id, name: 'X', revision: 2 })).statusCode, 404);
  await a.must('contacts', { action: 'archive', contact_id: contact.id, archived: true });
  assert.equal((await a.read('contacts')).total, 1);
  assert.equal((await a.read('contacts', '&archived=true')).total, 1);
  await a.must('contacts', { action: 'archive', contact_id: contact.id, archived: false });
  assert.equal((await a.read('contacts')).total, 2);
});

test('configurable pipelines preserve destinations and custom form answers validate and replay', async () => {
  const a = await tenant('alpha@example.com'); const other = await tenant('beta@example.com');
  const pipeline = await a.must('pipelines', { action: 'create-pipeline', name: 'Service jobs' });
  const stages = (await a.read('pipelines', `&pipeline_id=${pipeline.id}`)).stages;
  const form = await a.must('lead-forms', { action: 'create', title: 'Service request', stage_id: stages[0].id });
  const fields = [{ key: 'service', label: 'Service', type: 'select', required: true, options: ['Roof', 'Repair'] }, { key: 'approved', label: 'Approval', type: 'checkbox', required: true }, { key: 'visit', label: 'Visit', type: 'date', required: false }];
  await a.must('lead-forms', { action: 'update', form_id: form.id, title: 'Service request', stage_id: stages[0].id, locale: 'es', thank_you: 'Gracias', fields });
  assert.equal((await a.act('lead-forms', { action: 'update', form_id: form.id, title: 'x', stage_id: stages[0].id, locale: 'en', thank_you: 'ok', fields: [{ key: 'email', label: 'Dup', type: 'text' }] })).statusCode, 400);
  assert.equal((await a.act('pipelines', { action: 'delete-stage', stage_id: stages[0].id })).statusCode, 409, 'a form destination blocks deletion');
  const settings = (await app.inject({ url: `/f/${form.token}`, headers: { accept: 'application/json' } })).json();
  assert.equal(settings.locale, 'es'); assert.equal(settings.workspace_id, undefined); assert.equal(settings.project_id, undefined);
  const html = await app.inject({ url: `/f/${form.token}` });
  assert.match(html.body, /Nombre/); assert.match(html.body, /name="q_service"/);
  const visitor = createBrowser(app);
  const payload = { name: 'Lead', email: 'lead@rankhub-fixtures.com', request_key: randomUUID(), answers: { service: 'Roof', approved: true, visit: '2026-11-04' } };
  const capture = body => visitor.post(`/f/${form.token}`, body, { accept: 'application/json' });
  assert.equal((await capture({ ...payload, answers: { service: 'Other', approved: true } })).statusCode, 400);
  assert.equal((await capture({ ...payload, answers: { service: 'Roof', approved: false } })).statusCode, 400);
  assert.equal((await capture(payload)).statusCode, 200); assert.equal((await capture(payload)).statusCode, 200);
  assert.equal((await capture({ ...payload, answers: { ...payload.answers, service: 'Repair' } })).statusCode, 409);
  const saved = (await a.read('lead-forms')).submissions;
  assert.equal(saved.length, 1); assert.deepEqual(saved[0].answers, payload.answers);
  assert.equal((await other.read('lead-forms')).submissions.length, 0);
  assert.equal((await a.read('pipelines', `&pipeline_id=${pipeline.id}`)).items.length, 1);
  // A browser form post (urlencoded q_* fields) goes through the same capture path.
  const browserPost = await visitor.post(`/f/${form.token}`, `name=Web&email=web%40example.com&request_key=${randomUUID()}&q_service=Repair&q_approved=on`, { 'content-type': 'application/x-www-form-urlencoded' });
  assert.equal(browserPost.statusCode, 200, browserPost.body); assert.match(browserPost.body, /Gracias/);
});
