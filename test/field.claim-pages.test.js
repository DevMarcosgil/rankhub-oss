// Claim pages: policy dates, coverages A-D, assignments, milestones, forms, timeline and the documents list.
// Copying a coverage reads the stored cents. A posted limit is ignored. The first delete press removes nothing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-claim-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';
import { toRestCall, MCP_TOOLS, CLAIM_TOOLS } from '../src/api/mcp-tools.js';
import { createKey } from '../src/api/keys.js';
import crypto from 'node:crypto';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const layoutOf = async (id) => { const raw = (await q('SELECT layout FROM field_estimates WHERE id=?', [id]))[0].layout; return typeof raw === 'string' ? JSON.parse(raw) : raw; };

test('a delete tool without confirm_delete removes nothing, and a write without confirm is refused', () => {
  assert.ok(toRestCall('field_claim_coverage_delete', { job_id: 1, coverage_id: 2 }).local?.isError);
  const first = toRestCall('field_claim_coverage_delete', { confirm: true, job_id: 1, coverage_id: 2 });
  assert.equal(first.body.params.confirm_delete, undefined);
  const second = toRestCall('field_claim_coverages_use', { confirm: true, job_id: 1, keys: ['A', 'B'], estimate_id: 4, revision: 2, replace: true });
  assert.equal(second.body.action, 'use-coverages');
  assert.equal(second.body.params.keys, 'A,B');
  assert.equal(second.body.params.estimate, '4:2');
  assert.equal(second.body.params.replace, '1');
});

test('saving policy dates does not create a claim, and it does not mark one filed', async () => {
  const t = await H.tenant('claim-policy-side@example.com');
  const f = await seedRoofr(t);
  const job = f.job.id;
  const open = await t.read('claim', `&job=${job}&tab=loss`);
  assert.equal(open.extra.revision, 0);
  assert.equal(open.extra.claim.claim_status, '');
  const missing = await t.act('claim', { action: 'save-policy', job_id: job, revision: '0', policy_effective_on: '2026-01-01', policy_expires_on: '2026-12-31' });
  assert.equal(missing.statusCode, 409);
  assert.match(missing.body, /claim/);
  assert.equal((await q('SELECT id, claim_status FROM field_job_insurance WHERE job_id=?', [job])).length, 0);
  await t.must('job', { action: 'save-insurance', job_id: job, revision: '0', carrier: 'Fake Mutual', claim_number: 'CLM-1', claim_status: 'approved' });
  const page = await t.read('claim', `&job=${job}&tab=policy`);
  const dates = await t.must('claim', { action: 'save-policy', job_id: job, revision: page.extra.revision, policy_effective_on: '2026-01-01', policy_expires_on: '2026-12-31' });
  assert.equal(dates.policy_effective_on, '2026-01-01');
  const row = (await q('SELECT claim_status FROM field_job_insurance WHERE job_id=?', [job]))[0];
  assert.equal(row.claim_status, 'approved');
  const after = await t.read('claim', `&job=${job}&tab=loss`);
  assert.equal(after.extra.claim.claim_status, 'approved');
  assert.equal(after.extra.claim.policy_effective_on, '2026-01-01');
});

test('policy, coverages, copy onto an estimate, and a second press to remove', async () => {
  const t = await H.tenant('claim-pages@example.com');
  const f = await seedRoofr(t);
  const job = f.job.id;
  const made = await t.must('estimates', { action: 'create', job_id: job, name: 'Storm', kind: 'structure' });
  await t.must('job', { action: 'save-insurance', job_id: job, revision: '0', carrier: 'Fake Mutual', claim_number: 'CLM-9', claim_status: 'inspected' });
  let page = await t.read('claim', `&job=${job}&tab=policy`);
  assert.equal(page.extra.job.id, job);
  assert.ok(page.extra.vocabulary.coverage_keys.includes('A'));

  const dates = await t.must('claim', { action: 'save-policy', job_id: job, revision: page.extra.revision, policy_effective_on: '2026-01-01', policy_expires_on: '2026-12-31', tab: 'policy' });
  assert.equal(dates.policy_effective_on, '2026-01-01');
  const backwards = await t.act('claim', { action: 'save-policy', job_id: job, revision: dates.revision, policy_effective_on: '2026-06-01', policy_expires_on: '2026-01-01' });
  assert.equal(backwards.statusCode, 400);
  assert.match(backwards.body, /after the end date/);

  const cov = await t.must('claim', { action: 'save-coverage', job_id: job, coverage_key: 'A', name: 'Dwelling', limit: '250000', deductible: '1000', tab: 'policy' });
  assert.equal(cov.limit_cents, 25000000);
  assert.equal(cov.deductible_cents, 100000);
  const unnamed = await t.must('claim', { action: 'save-coverage', job_id: job, coverage_key: 'B', name: '', tab: 'policy' });
  const refused = await t.act('claim', { action: 'use-coverages', job_id: job, keys: 'B', estimate: `${made.id}:${(await q('SELECT revision FROM field_estimates WHERE id=?', [made.id]))[0].revision}` });
  assert.equal(refused.statusCode, 400);
  assert.match(refused.body, /name|deductible/);
  assert.equal((await layoutOf(made.id)).coverages.length, 0, 'a refused copy changes nothing');

  const rev = (await q('SELECT revision FROM field_estimates WHERE id=?', [made.id]))[0].revision;
  const used = await t.must('claim', { action: 'use-coverages', job_id: job, keys: 'A', estimate: `${made.id}:${rev}`, limit: '1', deductible: '1' });
  assert.deepEqual(used.added, ['A']);
  const copied = (await layoutOf(made.id)).coverages.find((c) => c.key === 'A');
  assert.equal(copied.limit_cents, 25000000, 'the stored limit is copied, not the posted one');
  assert.equal(copied.deductible_cents, 100000);
  assert.equal(copied.name, 'Dwelling');
  const again = await t.act('claim', { action: 'use-coverages', job_id: job, keys: 'A', estimate: `${made.id}:${used.revision}` });
  assert.equal(again.statusCode, 409);
  assert.match(again.body, /already on the estimate/);
  assert.equal((await layoutOf(made.id)).coverages.find((c) => c.key === 'A').limit_cents, 25000000);

  await t.must('claim', { action: 'save-coverage', job_id: job, coverage_key: 'A', name: 'Dwelling', limit: '260000', deductible: '1000' });
  const replaced = await t.must('claim', { action: 'use-coverages', job_id: job, keys: 'A', estimate: `${made.id}:${(await q('SELECT revision FROM field_estimates WHERE id=?', [made.id]))[0].revision}`, replace: '1' });
  assert.deepEqual(replaced.replaced, ['A']);
  assert.equal((await layoutOf(made.id)).coverages.find((c) => c.key === 'A').limit_cents, 26000000);

  const lockedRev = (await q('SELECT revision FROM field_estimates WHERE id=?', [made.id]))[0].revision;
  await t.must('estimate', { action: 'lock', id: made.id, revision: lockedRev });
  const locked = await t.act('claim', { action: 'use-coverages', job_id: job, keys: 'A', estimate: `${made.id}:${lockedRev + 1}`, replace: '1' });
  assert.equal(locked.statusCode, 409);

  const first = await t.must('claim', { action: 'delete-coverage', job_id: job, coverage_id: cov.id, tab: 'policy' });
  assert.equal(first.pending_delete.table, 'coverage');
  assert.equal((await q('SELECT id FROM field_claim_coverages WHERE id=?', [cov.id])).length, 1);
  const html = await t.html(`/field/claim?project=${t.projectId}&job=${job}&tab=policy`);
  assert.match(html, /Use these coverages/);
  const second = await t.act('claim', { action: 'delete-coverage', job_id: job, coverage_id: cov.id, confirm_delete: '1' });
  assert.equal(second.statusCode, 200, second.body.slice(0, 300));
  assert.equal((await q('SELECT id FROM field_claim_coverages WHERE id=?', [cov.id])).length, 0);
  assert.equal(unnamed.coverage_key, 'B');
});

test('assignment, milestone, form, note and the documents list stay on this job', async () => {
  const t = await H.tenant('claim-pages-2@example.com');
  const other = await H.tenant('claim-pages-other@example.com');
  const f = await seedRoofr(t);
  const job = f.job.id;
  const asg = await t.must('claim', { action: 'save-assignment', job_id: job, originator: 'Desk', firm: 'North Firm', sent_on: '2026-02-01', received_on: '2026-02-03', status: 'In hand' });
  assert.ok(asg.id);
  const empty = await t.act('claim', { action: 'save-assignment', job_id: job, originator: '', firm: '' });
  assert.equal(empty.statusCode, 400);
  const stone = await t.must('claim', { action: 'save-milestone', job_id: job, name: 'Inspected', happened_on: '2026-02-04', note: 'Walked the roof' });
  assert.equal(stone.name, 'Inspected');
  const form = await t.must('claim', { action: 'save-form', job_id: job, kind: 'authorization', title: '', body: 'I agree to the work described here.', signed_name: 'Pat Example', signed_on: '2026-02-05' });
  assert.equal(form.title, 'Authorization');
  await t.must('claim', { action: 'add-note', job_id: job, said: 'Called the desk about the deductible.' });
  const page = await t.read('claim', `&job=${job}&tab=documents&doc_q=auth`);
  assert.ok(page.extra.documents.some((r) => r.kind === 'form' && r.title === 'Authorization'));
  const timeline = await t.read('claim', `&job=${job}&tab=timeline&q=deductible`);
  assert.ok(timeline.extra.timeline.some((r) => r.kind === 'claim' && /deductible/.test(r.said)));
  const foreign = await other.act('claim', { action: 'save-assignment', job_id: job, originator: 'Nope', firm: 'Nope' });
  assert.equal(foreign.statusCode, 404);
  const html = await t.html(`/field/claim?project=${t.projectId}&job=${job}&tab=forms`);
  assert.match(html, /I agree to the work described here/);
  assert.match(html, /Click again to remove|Remove/);
  const pending = await t.must('claim', { action: 'delete-form', job_id: job, form_id: form.id });
  assert.equal(pending.pending_delete.table, 'form');
  assert.equal((await q('SELECT id FROM field_claim_forms WHERE id=?', [form.id])).length, 1);
});

test('saving a coverage leaves a limit or deductible alone when it is not sent', async () => {
  const t = await H.tenant('claim-coverage-omit@example.com');
  const f = await seedRoofr(t);
  const job = f.job.id;
  const first = await t.must('claim', { action: 'save-coverage', job_id: job, coverage_key: 'A', name: 'Dwelling', limit: '250000', deductible: '1000' });
  assert.equal(first.limit_cents, 25000000);
  assert.equal(first.deductible_cents, 100000);
  const kept = await t.must('claim', { action: 'save-coverage', job_id: job, coverage_key: 'A', name: 'Home' });
  assert.equal(kept.name, 'Home');
  assert.equal(kept.limit_cents, 25000000, 'a limit that was not sent stays');
  assert.equal(kept.deductible_cents, 100000, 'a deductible that was not sent stays');
  const limitOnly = await t.must('claim', { action: 'save-coverage', job_id: job, coverage_key: 'A', name: 'Home', limit: '260000' });
  assert.equal(limitOnly.limit_cents, 26000000);
  assert.equal(limitOnly.deductible_cents, 100000);
  const blank = await t.must('claim', { action: 'save-coverage', job_id: job, coverage_key: 'A', name: 'Home', limit: '', deductible: '0' });
  assert.equal(blank.limit_cents, null, 'a blank limit clears it');
  assert.equal(blank.deductible_cents, 0);
});

test('a role without money.view does not see a dollar amount in the timeline or a document note', async () => {
  const t = await H.tenant('claim-money-text@example.com');
  const f = await seedRoofr(t);
  const said = 'Adjuster quoted $1,500.00 for the deductible.';
  await t.must('claim', { action: 'add-note', job_id: f.job.id, said });
  const owner = await t.read('claim', `&job=${f.job.id}&tab=documents`);
  assert.ok(owner.extra.timeline.some((r) => r.said === said));
  assert.ok(owner.extra.documents.some((r) => r.kind === 'note' && r.title === said));
  const viewer = await H.withRole(t, 'claim-no-money@example.com', ['jobs.view'], 'No Money');
  const page = await viewer.read('claim', `&job=${f.job.id}&tab=documents`);
  const line = page.extra.timeline.find((r) => r.kind === 'claim');
  const note = page.extra.documents.find((r) => r.kind === 'note');
  assert.equal(line.said, 'Adjuster quoted $*** for the deductible.');
  assert.equal(note.title, 'Adjuster quoted $*** for the deductible.');
  assert.equal(JSON.stringify(page).includes('1,500'), false);
  const html = await viewer.html(`/field/claim?project=${t.projectId}&job=${f.job.id}&tab=timeline`);
  assert.match(html, /\$\*\*\*/);
  assert.equal(html.includes('1,500'), false);
});

test('a role without money.view does not see an amount typed without a dollar sign in a claim note', async () => {
  const t = await H.tenant('claim-bare-money@example.com');
  const f = await seedRoofr(t);
  const said = 'Deductible is 2,750 and the carrier paid 913.40 on 11/12/2026.';
  await t.must('claim', { action: 'add-note', job_id: f.job.id, said });
  const owner = await t.read('claim', `&job=${f.job.id}&tab=documents`);
  assert.ok(owner.extra.timeline.some((r) => r.said === said), 'a caller with money.view reads the note as typed');
  const viewer = await H.withRole(t, 'claim-bare-nomoney@example.com', ['jobs.view'], 'Bare No Money');
  const page = await viewer.read('claim', `&job=${f.job.id}&tab=documents`);
  const want = 'Deductible is *** and the carrier paid *** on 11/12/2026.';
  assert.equal(page.extra.timeline.find((r) => r.kind === 'claim').said, want);
  assert.equal(page.extra.documents.find((r) => r.kind === 'note').title, want);
  const body = JSON.stringify(page);
  assert.equal(body.includes('2,750'), false);
  assert.equal(body.includes('913.40'), false);
  const html = await viewer.html(`/field/claim?project=${t.projectId}&job=${f.job.id}&tab=timeline`);
  assert.equal(html.includes('2,750'), false);
  assert.equal(html.includes('913.40'), false);
  const found = await viewer.read('claim', `&job=${f.job.id}&tab=timeline&q=${encodeURIComponent('913.40')}`);
  assert.equal(found.extra.timeline.length, 0, 'the hidden amount cannot be searched by its digits');
});

test('a role without money.view does not see a coverage amount', async () => {
  const t = await H.tenant('claim-pages-3@example.com');
  const f = await seedRoofr(t);
  await t.must('claim', { action: 'save-coverage', job_id: f.job.id, coverage_key: 'C', name: 'Contents', limit: '5000', deductible: '500' });
  const viewer = await H.withRole(t, 'viewer-claim@example.com', ['jobs.view'], 'Viewer Claim');
  const page = await viewer.read('claim', `&job=${f.job.id}&tab=policy`);
  assert.equal(page.extra.money_hidden, true);
  assert.equal(page.extra.coverages[0].limit_label, 'hidden');
  assert.equal(page.extra.coverages[0].limit_cents, null);
  assert.equal(page.extra.math, null);
  const blocked = await viewer.act('claim', { action: 'save-coverage', job_id: f.job.id, coverage_key: 'D', name: 'Loss of use', limit: '1', deductible: '0' });
  assert.equal(blocked.statusCode, 403);
});

test('an assigned-only login does not see a job it is not on', async () => {
  const t = await H.tenant('claim-assigned@example.com');
  const f = await seedRoofr(t);
  const crew = await H.withRole(t, 'claim-crew@example.com', ['jobs.view', 'jobs.edit', 'jobs.assigned_only'], 'Crew');
  const hidden = await crew.get('claim', `&job=${f.job.id}`);
  assert.equal(hidden.statusCode, 404);
  const list = await crew.read('claim', '');
  assert.equal(list.extra.jobs.some((j) => j.id === f.job.id), false);
  const write = await crew.act('claim', { action: 'add-note', job_id: f.job.id, said: 'Not my job' });
  assert.equal(write.statusCode, 404);
  assert.equal((await q('SELECT id FROM field_log WHERE job_id=? AND said=?', [f.job.id, 'Not my job'])).length, 0);
  await team.assign(t.scope, { job_id: f.job.id, user_id: crew.userId, role_label: 'crew' });
  const seen = await crew.read('claim', `&job=${f.job.id}`);
  assert.equal(seen.extra.job.id, f.job.id);
  await crew.must('claim', { action: 'add-note', job_id: f.job.id, said: 'On my job' });
  const again = await crew.read('claim', `&job=${f.job.id}&tab=timeline&q=${encodeURIComponent('On my job')}`);
  assert.ok(again.extra.timeline.some((r) => r.said === 'On my job'));
});

test('a second project in the same workspace does not see this project\'s claim', async () => {
  const t = await H.tenant('claim-proj@example.com');
  const f = await seedRoofr(t);
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second brand', `claim-b-${f.job.id}.example`]);
  const other = H.client(t.userId, t.workspaceId, p2.insertId);
  const cross = await other.get('claim', `&job=${f.job.id}`);
  assert.equal(cross.statusCode, 404);
  const write = await other.act('claim', { action: 'save-coverage', job_id: f.job.id, coverage_key: 'A', name: 'Nope', limit: '1', deductible: '0' });
  assert.equal(write.statusCode, 404);
  assert.equal((await q('SELECT id FROM field_claim_coverages WHERE job_id=?', [f.job.id])).length, 0);
  const list = await other.read('claim', '');
  assert.equal(list.extra.jobs.some((j) => j.id === f.job.id), false);
  const home = await t.read('claim', `&job=${f.job.id}`);
  assert.equal(home.extra.job.id, f.job.id);
});

test('a read-only key can open a claim and cannot add a note', async () => {
  const t = await H.tenant('claim-key@example.com');
  const f = await seedRoofr(t);
  const { raw } = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'read only', scopes: ['read'], expiresDays: 30 });
  const headers = { authorization: `Bearer ${raw}` };
  const read = toRestCall('field_claim', { project: t.projectId, job: f.job.id });
  const got = await app.inject({ method: read.method, url: read.path, payload: read.body, headers });
  assert.equal(got.statusCode, 200, got.body.slice(0, 400));
  assert.equal(got.json().extra.job.id, f.job.id);
  const write = toRestCall('field_claim_note', { confirm: true, project: t.projectId, job_id: f.job.id, said: 'From a read-only key' });
  assert.equal(write.local, undefined);
  const denied = await app.inject({ method: write.method, url: write.path, payload: write.body, headers });
  assert.equal(denied.statusCode, 403, denied.body.slice(0, 400));
  assert.equal(denied.json().error, 'permission_denied');
  assert.equal((await q('SELECT id FROM field_log WHERE job_id=? AND said=?', [f.job.id, 'From a read-only key'])).length, 0);
});

test('a login without jobs.edit can read a claim and cannot change it', async () => {
  const t = await H.tenant('claim-noedit@example.com');
  const f = await seedRoofr(t);
  await t.must('job', { action: 'save-insurance', job_id: f.job.id, revision: '0', carrier: 'Fake Mutual', claim_number: 'CLM-2', claim_status: 'approved' });
  const viewer = await H.withRole(t, 'claim-view@example.com', ['jobs.view', 'money.view'], 'View Only');
  const page = await viewer.read('claim', `&job=${f.job.id}&tab=policy`);
  assert.equal(page.extra.can_edit, false);
  assert.equal(page.extra.job.id, f.job.id);
  const dates = await viewer.act('claim', { action: 'save-policy', job_id: f.job.id, revision: page.extra.revision, policy_effective_on: '2026-03-01', policy_expires_on: '2026-12-31' });
  assert.equal(dates.statusCode, 403);
  assert.match(dates.body, /jobs\.edit/);
  const note = await viewer.act('claim', { action: 'add-note', job_id: f.job.id, said: 'Should not land' });
  assert.equal(note.statusCode, 403);
  assert.equal((await q('SELECT id FROM field_log WHERE job_id=? AND said=?', [f.job.id, 'Should not land'])).length, 0);
  assert.equal((await q('SELECT policy_effective_on FROM field_job_insurance WHERE job_id=?', [f.job.id]))[0].policy_effective_on, null);
});

test('a timeline search cannot find a hidden amount by its digits', async () => {
  const t = await H.tenant('claim-search-money@example.com');
  const f = await seedRoofr(t);
  await t.must('claim', { action: 'add-note', job_id: f.job.id, said: 'Adjuster quoted $1,500.00 for the deductible.' });
  const viewer = await H.withRole(t, 'claim-search-nomoney@example.com', ['jobs.view'], 'Search No Money');
  const digits = `&job=${f.job.id}&tab=timeline&q=${encodeURIComponent('1,500')}`;
  const hidden = await viewer.read('claim', digits);
  assert.equal(hidden.extra.timeline.length, 0, 'a caller without money.view finds nothing by the amount');
  const owner = await t.read('claim', digits);
  assert.ok(owner.extra.timeline.some((r) => /1,500/.test(r.said)), 'a caller with money.view still searches the stored text');
  const word = await viewer.read('claim', `&job=${f.job.id}&tab=timeline&q=deductible`);
  assert.ok(word.extra.timeline.some((r) => r.said === 'Adjuster quoted $*** for the deductible.'));
});

test('photos and files need documents.view, and an owner-only file needs admin, also over an API key', async () => {
  const t = await H.tenant('claim-docs@example.com');
  const f = await seedRoofr(t);
  const job = f.job.id;
  await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, original_name, storage_path, bytes, caption) VALUES (?,?,?,?,?,?,?,?)', [t.workspaceId, t.projectId, job, crypto.randomUUID(), 'roof.jpg', 'photos/roof.jpg', 16, 'Roof photo']);
  const addFile = (name, access) => q("INSERT INTO field_documents (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key, access) VALUES (?,?,?,?,'application/pdf',1,?,?,?)", [t.workspaceId, t.projectId, job, name, 'a'.repeat(64), `docs/${name}`, access]);
  await addFile('Estimate sheet.pdf', 'team');
  await addFile('Adjuster private.pdf', 'owner');
  const listed = (page) => page.extra.documents.filter((r) => r.kind === 'photo' || r.kind === 'document').map((r) => r.title).sort();
  assert.deepEqual(listed(await t.read('claim', `&job=${job}&tab=documents`)), ['Adjuster private.pdf', 'Estimate sheet.pdf', 'Roof photo']);
  const noDocs = await H.withRole(t, 'claim-nodocs@example.com', ['jobs.view', 'money.view'], 'No Docs');
  assert.deepEqual(listed(await noDocs.read('claim', `&job=${job}&tab=documents`)), [], 'jobs.view alone lists no photo or file');
  const docsOnly = await H.withRole(t, 'claim-docs-only@example.com', ['jobs.view', 'money.view', 'documents.view'], 'Docs Only');
  assert.deepEqual(listed(await docsOnly.read('claim', `&job=${job}&tab=documents`)), ['Estimate sheet.pdf', 'Roof photo'], 'an owner-only file stays out without admin');
  const { raw } = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'claim docs', scopes: ['read'], expiresDays: 30 });
  const read = toRestCall('field_claim', { project: t.projectId, job, tab: 'documents' });
  const got = await app.inject({ method: read.method, url: read.path, payload: read.body, headers: { authorization: `Bearer ${raw}` } });
  assert.equal(got.statusCode, 200, got.body.slice(0, 300));
  assert.deepEqual(listed(got.json()), ['Estimate sheet.pdf', 'Roof photo']);
  assert.equal(got.body.includes('Adjuster private'), false, 'an API key never sees an owner-only file name');
});

test('an API key reads a claim only for a role with jobs.view and money.view', async () => {
  const t = await H.tenant('claim-gate@example.com');
  const f = await seedRoofr(t);
  const viewer = await H.withRole(t, 'claim-gate-viewer@example.com', ['jobs.view', 'documents.view'], 'Gate Viewer');
  const read = toRestCall('field_claim', { project: t.projectId, job: f.job.id });
  const viewerKey = await createKey({ workspaceId: t.workspaceId, userId: viewer.userId, name: 'gate viewer', scopes: ['read'], expiresDays: 30 });
  // A read over the API answers 200 with the refusal in the body (state error); no claim data is in it.
  const refused = await app.inject({ method: read.method, url: read.path, payload: read.body, headers: { authorization: `Bearer ${viewerKey.raw}` } });
  assert.equal(refused.json().state, 'error', refused.body.slice(0, 300));
  assert.match(refused.json().message, /jobs\.view and money\.view/);
  assert.equal(refused.json().extra, undefined, 'no claim data in the refusal');
  const ownerKey = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'gate owner', scopes: ['read'], expiresDays: 30 });
  const allowed = await app.inject({ method: read.method, url: read.path, payload: read.body, headers: { authorization: `Bearer ${ownerKey.raw}` } });
  assert.equal(allowed.json().state, 'ok', allowed.body.slice(0, 300));
  assert.equal((await viewer.read('claim', `&job=${f.job.id}`)).extra.job.id, f.job.id, 'a browser login is not limited by the API gate');
});

test('the job log keeps no names, firms or form titles', async () => {
  const t = await H.tenant('claim-log-privacy@example.com');
  const f = await seedRoofr(t);
  const job = f.job.id;
  await t.must('claim', { action: 'save-coverage', job_id: job, coverage_key: 'A', name: 'Secret Coverage Name', limit: '1', deductible: '0' });
  await t.must('claim', { action: 'save-assignment', job_id: job, originator: 'Secret Originator', firm: 'Secret Firm' });
  await t.must('claim', { action: 'save-milestone', job_id: job, name: 'Secret Milestone' });
  await t.must('claim', { action: 'save-form', job_id: job, kind: 'other', title: 'Secret Form Title', body: 'Body' });
  const logs = await q("SELECT said FROM field_log WHERE job_id=? AND kind='claim'", [job]);
  assert.ok(logs.length >= 4);
  for (const r of logs) assert.doesNotMatch(r.said, /Secret/);
});

test('every claim write tool is listed as a write and refuses without confirm=true', () => {
  const writes = Object.keys(CLAIM_TOOLS).filter((n) => CLAIM_TOOLS[n][3].readOnlyHint === false).sort();
  assert.deepEqual(writes, ['field_claim_assignment_delete', 'field_claim_assignment_save', 'field_claim_coverage_delete', 'field_claim_coverage_save', 'field_claim_coverages_use', 'field_claim_form_delete', 'field_claim_form_save', 'field_claim_milestone_delete', 'field_claim_milestone_save', 'field_claim_note', 'field_claim_policy_save']);
  const args = { job_id: 1, revision: 0, policy_effective_on: '2026-01-01', policy_expires_on: '2026-12-31', coverage_key: 'A', coverage_id: 2, name: 'X', assignment_id: 3, originator: 'X', firm: 'Y', milestone_id: 4, form_id: 5, kind: 'other', title: 'X', keys: ['A'], estimate: '6:1', said: 'x' };
  for (const n of writes) {
    const tool = MCP_TOOLS.find((x) => x.name === n);
    assert.ok(tool.inputSchema.required.includes('confirm'), `${n} lists confirm as required`);
    for (const confirm of [undefined, false, 'true', 1]) {
      const r = toRestCall(n, { ...args, confirm });
      assert.equal(r.local?.isError, true, `${n} confirm=${String(confirm)} is refused`);
      assert.equal(JSON.parse(r.local.content[0].text).error, 'confirm_required');
    }
    assert.equal(toRestCall(n, { ...args, confirm: true }).body.confirm, true, n);
  }
});

test('every claim read and write refuses another workspace and another project of the same workspace', async () => {
  const t = await H.tenant('claim-matrix@example.com');
  const f = await seedRoofr(t);
  const job = f.job.id;
  const made = await t.must('estimates', { action: 'create', job_id: job, name: 'Matrix', kind: 'structure' });
  const cov = await t.must('claim', { action: 'save-coverage', job_id: job, coverage_key: 'A', name: 'Dwelling', limit: '1000', deductible: '100' });
  const asg = await t.must('claim', { action: 'save-assignment', job_id: job, originator: 'Desk', firm: 'North' });
  const stone = await t.must('claim', { action: 'save-milestone', job_id: job, name: 'Inspected' });
  const frm = await t.must('claim', { action: 'save-form', job_id: job, kind: 'other', title: 'Keep', body: 'Keep body' });
  const otherWs = await H.tenant('claim-matrix-other-ws@example.com');
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Matrix second', `claim-matrix-${job}.example`]);
  const sameWsOtherProject = H.client(t.userId, t.workspaceId, p2.insertId);
  const outsiders = [['another workspace', otherWs], ['another project', sameWsOtherProject]];
  const estRev = (await q('SELECT revision FROM field_estimates WHERE id=?', [made.id]))[0].revision;
  const writes = [
    ['save-policy', { job_id: job, revision: '1', policy_effective_on: '2026-02-01', policy_expires_on: '' }],
    ['save-coverage', { job_id: job, coverage_key: 'A', name: 'Hijack', limit: '1', deductible: '0' }],
    ['delete-coverage', { job_id: job, coverage_id: cov.id, confirm_delete: '1' }],
    ['use-coverages', { job_id: job, keys: 'A', estimate: `${made.id}:${estRev}`, replace: '1' }],
    ['save-assignment', { job_id: job, assignment_id: asg.id, originator: 'Hijack', firm: 'Hijack' }],
    ['delete-assignment', { job_id: job, assignment_id: asg.id, confirm_delete: '1' }],
    ['save-milestone', { job_id: job, milestone_id: stone.id, name: 'Hijack' }],
    ['delete-milestone', { job_id: job, milestone_id: stone.id, confirm_delete: '1' }],
    ['save-form', { job_id: job, form_id: frm.id, kind: 'other', title: 'Hijack' }],
    ['delete-form', { job_id: job, form_id: frm.id, confirm_delete: '1' }],
    ['add-note', { job_id: job, said: 'Hijack note' }],
  ];
  for (const [label, client] of outsiders) {
    const page = await client.get('claim', `&job=${job}&tab=documents`);
    assert.equal(page.statusCode, 404, `${label}: read ${page.body.slice(0, 200)}`);
    for (const tab of ['loss', 'policy', 'timeline', 'forms']) assert.equal((await client.get('claim', `&job=${job}&tab=${tab}`)).statusCode, 404, `${label}: read ${tab}`);
    for (const [action, payload] of writes) {
      const r = await client.act('claim', { action, ...payload });
      assert.equal(r.statusCode, 404, `${label}: ${action} ${r.body.slice(0, 200)}`);
    }
  }
  for (const project of [otherWs.projectId, p2.insertId]) {
    const read = toRestCall('field_claim', { project, job });
    const { raw } = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: `matrix ${project}`, scopes: ['read'], expiresDays: 30 });
    const got = await app.inject({ method: read.method, url: read.path, payload: read.body, headers: { authorization: `Bearer ${raw}` } });
    // A project outside this key's workspace is unknown (404); a project of the same workspace answers the read as an error.
    if (project === otherWs.projectId) assert.equal(got.statusCode, 404, got.body.slice(0, 200));
    else assert.equal(got.json().state, 'error', `API key read on project ${project}: ${got.body.slice(0, 200)}`);
    assert.equal(got.json().extra, undefined, `API key read on project ${project} returns no claim`);
  }
  assert.equal((await q('SELECT name FROM field_claim_coverages WHERE id=?', [cov.id]))[0].name, 'Dwelling');
  assert.equal((await q('SELECT originator FROM field_claim_assignments WHERE id=?', [asg.id]))[0].originator, 'Desk');
  assert.equal((await q('SELECT name FROM field_claim_milestones WHERE id=?', [stone.id]))[0].name, 'Inspected');
  assert.equal((await q('SELECT title FROM field_claim_forms WHERE id=?', [frm.id]))[0].title, 'Keep');
  assert.equal(((await layoutOf(made.id)).coverages || []).length, 0, 'a refused copy changes no estimate');
  assert.equal((await q("SELECT id FROM field_log WHERE job_id=? AND said LIKE 'Hijack%'", [job])).length, 0);
});
