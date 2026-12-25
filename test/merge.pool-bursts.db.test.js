// Merge of main into the L5a review branch (2026-11-27): three write paths that run a job-access or catalog read inside an
// open transaction now read through that transaction. The pool has 6 connections and no wait timeout, so a pooled read
// inside a transaction hangs once 6 or more run at once. Each test fires 12 at once; before the fix each one hung.
// Needs the test database. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { dbAvailable, resetTables } from './helpers.js';

process.env.FILE_STORAGE_DIR = path.join(os.tmpdir(), `rh-pool-bursts-${process.pid}`);
delete process.env.FILE_DRIVE_PARENT_ID;
delete process.env.GEOCODE_ENABLED;
const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { PDFDocument } = await import('@cantoo/pdf-lib');
const docs = await import('../src/field/documents.js');
const field = await import('../src/field/store.js');
const signer = await import('../src/field/pdf-signer.js');
const batches = await import('../src/field/catalog-batches.js');
const est = await import('../src/field/estimating.js');

const N = 12;
before(() => assert.ok(ok, 'test database must be available'));
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); docs.deps.http = async () => { throw new Error('drive refused'); }; });

// A hang leaves pool connections stuck, so the failure exits instead of waiting on closePool.
const settle = async (what, promises) => {
  const timer = new Promise((r) => setTimeout(() => r('HUNG'), 20000).unref());
  const res = await Promise.race([Promise.allSettled(promises), timer]);
  if (res === 'HUNG') { console.error(`${what}: ${N} at once hung`); process.exit(1); }
  return res;
};
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, projectId: Number(p.insertId), userId }; // each call below gets a fresh copy, as scopeOf(ctx) builds one per request
}
const jobsFor = async (base, n) => { const out = []; for (let i = 0; i < n; i++) out.push(await field.createJobTx({ ...base }, { customer_name: `Lee ${i}`, address: `${i} Elm St` })); return out; };

test('PDF Signer: 12 "Use on a job" at once with a project-level template all finish', async () => {
  const base = await tenant('burst-signer@example.com');
  const pdf = await PDFDocument.create(); pdf.addPage([612, 792]);
  const up = await docs.uploadDocument({ ...base, role: 'owner' }, { file: { upload: true, filename: 'Auth.pdf', mimetype: 'application/pdf', buffer: Buffer.from(await pdf.save()) } });
  const t = await signer.saveSignTemplate({ ...base, role: 'owner' }, { name: 'Auth', document_id: String(up.ids[0]), fields: 'merge 1 72 700 customer.name\nsignature 1 72 120' });
  const jobs = await jobsFor(base, N);
  const res = await settle('useOnJob', jobs.map((j) => signer.useOnJob({ ...base }, { template_id: t.id, job_id: j.id })));
  assert.deepEqual(res.map((r) => r.status), Array(N).fill('fulfilled'), res.map((r) => r.reason?.message).join(' | '));
});

test('Catalog batches: 12 edits at once that name new items all finish and keep only the named items', async () => {
  const base = await tenant('burst-batch@example.com');
  const a = await q('INSERT INTO field_catalog (workspace_id, project_id, name, active) VALUES (?,?,?,1)', [base.workspaceId, base.projectId, 'Ridge cap']);
  const b = await q('INSERT INTO field_catalog (workspace_id, project_id, name, active) VALUES (?,?,?,1)', [base.workspaceId, base.projectId, 'Starter']);
  const ids = [];
  for (let i = 0; i < N; i++) ids.push((await batches.saveBatch({ ...base }, { name: `Kit ${i}`, catalog_id: [a.insertId, b.insertId] })).id);
  const res = await settle('saveBatch', ids.map((id, i) => batches.saveBatch({ ...base }, { id, name: `Kit ${i} v2`, catalog_id: [a.insertId] })));
  assert.deepEqual(res.map((r) => r.status), Array(N).fill('fulfilled'), res.map((r) => r.reason?.message).join(' | '));
  for (const r of res) assert.deepEqual(r.value.catalog_ids, [Number(a.insertId)]);
  // An edit that names no items keeps the batch's own list.
  const kept = await batches.saveBatch({ ...base }, { id: ids[0], name: 'Kit 0 v3' });
  assert.deepEqual(kept.catalog_ids, [Number(a.insertId)]);
});

test('Estimates: 12 scan-draft saves at once on separate estimates all finish', async () => {
  const base = await tenant('burst-scan@example.com');
  const wall = (id) => ({ id, dims: [4, 2.5, 0.1], t: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 1.25, 0, 1] });
  const draft = { id: 'draft-a', name: 'Kitchen', scan: { units: 'meters', walls: [wall('n')], doors: [], windows: [], openings: [] }, status: 'complete' };
  const first = [];
  for (const j of await jobsFor(base, N)) {
    const e = await est.createEstimate({ ...base }, { job_id: j.id, name: 'D', kind: 'structure' });
    first.push(await est.saveScanDraft({ ...base }, { id: e.id, revision: e.revision, draft }));
  }
  const res = await settle('saveScanDraft', first.map((f) => est.saveScanDraft({ ...base }, { id: f.id, revision: f.revision, plan_id: f.plan_id, draft: { ...draft, name: 'Renamed' } })));
  assert.deepEqual(res.map((r) => r.status), Array(N).fill('fulfilled'), res.map((r) => r.reason?.message).join(' | '));
});
