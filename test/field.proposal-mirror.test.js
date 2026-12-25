// test/field.proposal-mirror.test.js — the signed proposal Drive mirror (r6 photoai, 2026-10-05). A signed proposal's
// PDF goes to Drive as <JobID>/Proposal-<id>-signed.pdf in the shared folder (FIELD_DRIVE_ROOT_ID), through the Drive
// helpers in src/field/files.js (supportsAllDrives on every call), on the job queue. Drive is a stub: no network.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-prop-mirror-'));
process.env.FILE_STORAGE_DIR = STORE;
process.env.FIELD_DRIVE_ROOT_ID = 'ROOT-SHARED-123';
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const proposals = await import('../src/field/proposals.js');
const mirror = await import('../src/jobs/field_proposal_mirror.js');

before(() => assert.ok(ok, 'test database must be available'));
after(async () => { await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

const PDF = Buffer.from('%PDF-1.7\n% signed test\n%%EOF\n');
async function signedProposal({ status = 'signed', folder = null, withFile = true } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `owner${Math.random()}@example.com`, password: 'longenough123', workspaceName: 'WS mirror' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'mirror.example']);
  // r10 drive (BUG-001): Drive copies are per-project opt-in (default off); these tests exercise the mirror, so opt in.
  await q('INSERT INTO field_workspace_kv (workspace_id, k, v) VALUES (?,?,?)', [workspaceId, `drive_mirror.project.${p.insertId}`, '1']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const job = await field.createJobTx(scope, { customer_name: 'Zinnia Zelda' });
  if (folder) await q('UPDATE field_jobs SET drive_folder_id=? WHERE id=?', [folder, job.id]);
  const jobRow = await one('SELECT job_code FROM field_jobs WHERE id=?', [job.id]);
  const r = await q("INSERT INTO field_proposals (workspace_id, project_id, document_id, job_id, options, status) VALUES (?,?,?,?,'[]',?)", [workspaceId, p.insertId, 1, job.id, status]);
  const rel = proposals.pdfRel(workspaceId, jobRow.job_code, `Proposal-${r.insertId}-signed.pdf`);
  if (withFile) await proposals.writeStored(rel, PDF);
  await q('UPDATE field_proposals SET signed_pdf_path=? WHERE id=?', [rel, r.insertId]);
  return { scope, id: r.insertId, job, jobCode: jobRow.job_code };
}
// Drive stub: folder search finds nothing, folder create returns fold-1, upload returns file-1.
function stubDrive({ status = 200, error } = {}) {
  const seen = [];
  mirror.proposalMirrorDeps.token = async () => 'tok';
  mirror.proposalMirrorDeps.http = async (url, init = {}) => {
    seen.push({ url: String(url), method: init.method || 'GET', body: init.body });
    if (status !== 200) return new Response(JSON.stringify({ error: { message: error || 'boom' } }), { status });
    if (String(url).includes('/upload/')) return new Response(JSON.stringify({ id: 'file-1' }), { status: 200 });
    if ((init.method || 'GET') === 'POST') return new Response(JSON.stringify({ id: 'fold-1' }), { status: 200 });
    return new Response(JSON.stringify({ files: [] }), { status: 200 });
  };
  return seen;
}
const run = (pr) => mirror.mirrorSignedProposal({ workspace_id: pr.scope.workspaceId, payload: { proposal_id: pr.id } });

test('a signed proposal is uploaded as <JobID>/Proposal-<id>-signed.pdf in the shared folder, then never twice', async () => {
  const pr = await signedProposal();
  const seen = stubDrive();
  const out = await run(pr);
  assert.deepEqual(out, { done: true, result: { drive_file_id: 'file-1', folder: 'fold-1' } });
  assert.ok(seen.every(s => s.url.includes('supportsAllDrives=true')), 'every Drive call supports shared drives');
  const search = new URL(seen[0].url).searchParams.get('q');
  assert.ok(search.includes(`name = '${pr.jobCode}'`) && search.includes("'ROOT-SHARED-123' in parents"), search);
  assert.ok(seen[0].url.includes('includeItemsFromAllDrives=true'));
  assert.deepEqual(JSON.parse(seen[1].body), { name: pr.jobCode, mimeType: 'application/vnd.google-apps.folder', parents: ['ROOT-SHARED-123'] });
  const upload = seen[2];
  assert.ok(upload.url.startsWith('https://www.googleapis.com/upload/drive/v3/files'));
  const body = Buffer.from(upload.body).toString('latin1');
  assert.ok(body.includes(`"name":"Proposal-${pr.id}-signed.pdf"`) && body.includes('"parents":["fold-1"]'), 'file name and job folder');
  assert.ok(body.includes('Content-Type: application/pdf') && body.includes('% signed test'), 'the stored signed bytes');
  assert.equal((await one('SELECT drive_file_id FROM field_proposals WHERE id=?', [pr.id])).drive_file_id, 'file-1');
  assert.equal((await one('SELECT drive_folder_id FROM field_jobs WHERE id=?', [pr.job.id])).drive_folder_id, 'fold-1', 'the job remembers its folder');
  const again = stubDrive();
  assert.deepEqual(await run(pr), { done: true, result: { skipped: 'already_mirrored', drive_file_id: 'file-1' } });
  assert.equal(again.length, 0);
});

test('a job that already has a Drive folder uploads straight into it', async () => {
  const pr = await signedProposal({ folder: 'JOB-FOLDER-9' });
  const seen = stubDrive();
  await run(pr);
  assert.equal(seen.length, 1, 'no folder search');
  assert.ok(Buffer.from(seen[0].body).toString('latin1').includes('"parents":["JOB-FOLDER-9"]'));
});

test('clean skips: not signed, no local file, no Google, no Drive scope; other Drive errors throw so the queue retries (must-fail fixtures)', async () => {
  const draft = await signedProposal({ status: 'sent' });
  stubDrive();
  assert.deepEqual(await run(draft), { done: true, result: { skipped: 'not_signed' } });
  const gone = await signedProposal({ withFile: false });
  assert.deepEqual(await run(gone), { done: true, result: { skipped: 'no_local_file' } });
  const pr = await signedProposal();
  mirror.proposalMirrorDeps.token = async () => null;
  assert.deepEqual(await run(pr), { done: true, result: { skipped: 'no_google' } });
  stubDrive({ status: 403, error: 'Request had insufficient authentication scopes.' });
  assert.deepEqual(await run(pr), { done: true, result: { skipped: 'needs_drive_scope' } });
  stubDrive({ status: 500, error: 'backend error' });
  await assert.rejects(run(pr), /Drive 500/);
  assert.equal((await one('SELECT drive_file_id FROM field_proposals WHERE id=?', [pr.id])).drive_file_id, null);
  const other = await signedProposal();
  assert.deepEqual(await mirror.mirrorSignedProposal({ workspace_id: other.scope.workspaceId + 999, payload: { proposal_id: other.id } }), { done: true, result: { skipped: 'wrong_workspace' } });
});

test('queueing is one job per proposal (dedupe key proposal-signed:<id>)', async () => {
  const pr = await signedProposal();
  await proposals.enqueueProposalMirror(pr.scope, pr.id);
  await proposals.enqueueProposalMirror(pr.scope, pr.id);
  const jobs = await q("SELECT * FROM jobs WHERE type='field/proposal-mirror'");
  assert.equal(jobs.length, 1);
  const payload = typeof jobs[0].payload === 'string' ? JSON.parse(jobs[0].payload) : jobs[0].payload;
  assert.equal(payload.proposal_id, pr.id); assert.equal(payload.key, `proposal-signed:${pr.id}`);
  assert.equal(Number(jobs[0].workspace_id), pr.scope.workspaceId);
});
