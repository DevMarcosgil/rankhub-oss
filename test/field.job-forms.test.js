import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.UI_APP_LIBRARY = '1';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-forms-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

test('a blank form is filled on a job and a blank answer stays blank', async () => {
  const t = await H.tenant('forms@example.com');
  await t.b.post('/library/view', { view: 'classic', next: '/field/job-forms' });
  const f = await seedRoofr(t);
  const page = await t.html(`/field/job-forms?project=${t.projectId}&job=${f.job.id}`);
  assert.match(page, /id="job-forms"/);
  assert.match(page, /Nothing is copied from a carrier/);
  const saved = await t.must('job-forms', { action: 'form-save', name: 'Site note', label: 'Arrived', kind: 'yesno', job: f.job.id });
  assert.equal(saved.fields, 1);
  const fields = await q('SELECT id FROM field_form_fields WHERE template_id=? AND workspace_id=? AND project_id=?', [saved.id, t.workspaceId, t.projectId]);
  const filled = await t.must('job-forms', { action: 'form-fill', job_id: f.job.id, template_id: saved.id, [`f_${fields[0].id}`]: '' });
  assert.equal(filled.answers[fields[0].id], '');
  const other = await H.tenant('forms-other@example.com');
  const denied = await other.b.post(`/field/job-forms?project=${other.projectId}`, { action: 'form-fill', job_id: f.job.id, template_id: saved.id });
  assert.equal(denied.statusCode, 404);
});

test('duplicating a job form copies only its ordered fields within the current project', async () => {
  const t = await H.tenant('forms-copy@example.com');
  await t.b.post('/library/view', { view: 'classic', next: '/field/job-forms' });
  const f = await seedRoofr(t);
  const original = await t.must('job-forms', {
    action: 'form-save', name: 'Site inspection',
    label: ['Arrival date', 'Gate locked', 'Crew notes'], kind: ['date', 'yesno', 'note'],
  });
  const fields = async (id) => q('SELECT id, label, kind, sort_order FROM field_form_fields WHERE workspace_id=? AND project_id=? AND template_id=? ORDER BY sort_order, id', [t.workspaceId, t.projectId, id]);
  const originalFields = await fields(original.id);
  await t.must('job-forms', { action: 'form-fill', job_id: f.job.id, template_id: original.id, [`f_${originalFields[0].id}`]: '2026-11-30' });

  const payload = { action: 'form-duplicate', template_id: original.id, job: f.job.id };
  const page = await t.html(`/field/job-forms?project=${t.projectId}&job=${f.job.id}`);
  assert.match(page, /name="action" value="form-duplicate"/);
  const [a, b] = await Promise.all([t.must('job-forms', payload), t.must('job-forms', payload)]);
  assert.deepEqual([a.name, b.name].sort(), ['Site inspection (copy 2)', 'Site inspection (copy)']);
  for (const copy of [a, b]) {
    assert.notEqual(copy.id, original.id);
    assert.equal(copy.fields, originalFields.length);
    const copied = await fields(copy.id);
    assert.deepEqual(copied.map(({ label, kind, sort_order }) => ({ label, kind, sort_order })),
      originalFields.map(({ label, kind, sort_order }) => ({ label, kind, sort_order })));
    assert.ok(copied.every(row => !originalFields.some(originalRow => originalRow.id === row.id)));
  }
  assert.deepEqual(await fields(original.id), originalFields);
  const fills = await q('SELECT template_id FROM field_form_fills WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId]);
  assert.deepEqual(fills.map(row => Number(row.template_id)), [original.id]);

  const other = await H.tenant('forms-copy-other@example.com');
  assert.equal((await other.act('job-forms', payload)).statusCode, 404);
  const project = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Other project', 'forms-copy-project.example']);
  assert.equal((await H.client(t.userId, t.workspaceId, project.insertId).act('job-forms', payload)).statusCode, 404);
  const viewer = await H.withRole(t, 'forms-copy-view@example.com', ['jobs.view']);
  assert.equal((await viewer.act('job-forms', payload)).statusCode, 403);
  const viewerPage = await viewer.html(`/field/job-forms?project=${t.projectId}`);
  assert.doesNotMatch(viewerPage, /name="action" value="form-duplicate"/);
});

test('ROS starters save actual job answers, isolate projects and reuse one matching definition', async () => {
  const t = await H.tenant('forms-starter@example.com');
  const { job } = await seedRoofr(t);
  const args = [t.workspaceId, t.projectId];
  const count = async () => (await q('SELECT id FROM field_form_templates WHERE workspace_id=? AND project_id=?', args)).length;
  const page = await t.read('job-forms');
  const starter = page.extra.starters.find(s => s.key === 'roof-leak-intake');
  assert.ok(starter);
  assert.equal(await count(), 0);
  const payload = { action: 'form-fill', starter: starter.key, job_id: job.id, s_0: 'Rear bedroom' };
  const other = await H.tenant('forms-starter-other@example.com');
  assert.equal((await other.act('job-forms', payload)).statusCode, 404);
  const viewer = await H.withRole(t, 'forms-starter-view@example.com', ['jobs.view']);
  assert.equal((await viewer.act('job-forms', payload)).statusCode, 403);
  const restricted = await H.withRole(t, 'forms-starter-crew@example.com', ['jobs.view', 'jobs.edit', 'jobs.assigned_only']);
  assert.equal((await restricted.act('job-forms', payload)).statusCode, 404);
  assert.equal((await t.act('job-forms', { ...payload, starter: 'missing' })).statusCode, 404);
  assert.equal(await count(), 0);
  const custom = await t.must('job-forms', { action: 'form-save', name: starter.name, label: ['Keep this field', '', 'Inspection date'], kind: ['text', 'note', 'date'] });
  const [a, b] = await Promise.all([t.must('job-forms', payload), t.must('job-forms', payload)]);
  assert.equal(a.template_id, b.template_id);
  assert.notEqual(a.template_id, custom.id);
  assert.equal(await count(), 2);
  const vm = await t.read('job-forms', '&job=' + job.id);
  const fields = vm.extra.templates.find(f => f.id === a.template_id).fields;
  assert.deepEqual(fields.map(f => f.label), starter.fields.map(f => f.label));
  assert.equal(vm.extra.templates.find(f => f.id === custom.id).fields[1].kind, 'date');
  assert.equal(vm.extra.fills.length, 2);
  assert.equal(vm.extra.fills[0].answers[fields[0].id], 'Rear bedroom');
  assert.equal(vm.extra.fills[0].answers[fields[1].id], '');
});

test('the ROS tile opens a populated library, names the job, and shows the filed answers to an allowed reader', async () => {
  const t = await H.tenant('forms-ros@example.com');
  const base = '/field/job-forms?project=' + t.projectId;
  const home = await t.html(base);
  assert.match(home, /Browse by task or trade/);
  assert.match(home, /Warranty handoff card/);
  assert.doesNotMatch(home, /No forms yet/);
  const starter = base + '&panel=fill&starter=work-order';
  assert.match(await t.html(starter), /Open the Jobs board/);
  const { job } = await seedRoofr(t);
  assert.match(await t.html(starter + '&job_search=Richmond'), /Choose ›/);
  assert.match(await t.html(starter + '&job=' + job.id), /Save to this job/);
  const params = { action: 'form-fill', panel: 'fill', starter: 'work-order', job_id: job.id, s_0: 'Gutter crew' };
  const response = await t.b.post(base, params);
  assert.match(response.headers.location, /panel=records.*record=/);
  const saved = await t.html(response.headers.location);
  assert.match(saved, /Form saved to this job/);
  assert.match(saved, /<dd>Gutter crew<\/dd>/);
  assert.match(saved, /12 Test Ln/);
  const reader = await H.withRole(t, 'forms-ros-read@example.com', ['jobs.view']);
  assert.match(await reader.html(response.headers.location), /Gutter crew/);
  assert.doesNotMatch(await reader.html(starter + '&job=' + job.id), /Save to this job|Customize a copy|Create a form/);
});
