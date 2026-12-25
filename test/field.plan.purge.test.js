// test/field.plan.purge.test.js - a permanent job delete (jobs-org purgeJob) removes the job's plan takeoff: the sheets, the
// markups and the sheet JPEGs on disk (migration 335 tables carry measure_id, not job_id).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-plan-purge-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const org = await import('../src/field/jobs-org.js');
const P = await import('../src/field/plan.js');
const documents = await import('../src/field/documents.js');
const files = await import('../src/field/files.js');
const { runPlanRaster } = await import('../src/jobs/plan-raster.js');

const TWO = fs.readFileSync(new URL('./fixtures/plan/two-pages.pdf', import.meta.url));

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const n = async (sql, args) => Number((await q(sql, args))[0].n);

test('purgeJob deletes the plan sheets, the markups and the sheet JPEGs of the job', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'purge@example.com', password: 'longenough123', workspaceName: 'WS purge' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'purge.example']);
  const scope = { workspaceId, projectId: p.insertId, userId, role: 'owner' };
  const job = await field.createJobTx(scope, { customer_name: 'Purge Job' });
  const up = await documents.uploadDocument(scope, { job_id: job.id, file: { upload: true, filename: 'plans.pdf', mimetype: 'application/pdf', buffer: TWO } });
  const o = await P.openPlan(scope, { job_id: job.id, document_id: up.ids[0] });
  const jobFor = { id: 1, type: 'field/plan-raster', payload: { measure_id: o.measure_id, workspace_id: workspaceId, project_id: p.insertId, key: `plan-raster:${o.measure_id}` } };
  await runPlanRaster(jobFor);
  await runPlanRaster(jobFor);
  const pages = await q('SELECT * FROM field_plan_pages WHERE measure_id=? ORDER BY page_no', [o.measure_id]);
  assert.deepEqual(pages.map(x => x.status), ['ready', 'ready']);
  const keys = pages.flatMap(x => [x.raster_key, x.thumb_key]);
  for (const k of keys) assert.ok(await files.hasLocal(k), `JPEG ${k} on disk before the purge`);
  const st = await P.planStatus(scope, { measure_id: o.measure_id });
  await P.savePageMarkups(scope, { measure_id: o.measure_id, page_id: pages[0].id, revision: st.revision, markups: [{ type: 'count', subject: 'Vents', vertices_pt: [[1, 1]] }] });
  assert.equal(await n('SELECT COUNT(*) AS n FROM field_plan_markups WHERE measure_id=?', [o.measure_id]), 1);

  await org.trashJob(scope, { job_id: job.id });
  const out = await org.purgeJob(scope, { job_id: job.id });
  assert.equal(out.deleted, true);

  assert.equal(await n('SELECT COUNT(*) AS n FROM field_measures WHERE id=?', [o.measure_id]), 0);
  assert.equal(await n('SELECT COUNT(*) AS n FROM field_plan_pages WHERE measure_id=?', [o.measure_id]), 0, 'plan sheets went with the job');
  assert.equal(await n('SELECT COUNT(*) AS n FROM field_plan_markups WHERE measure_id=?', [o.measure_id]), 0, 'plan markups went with the job');
  for (const k of keys) assert.equal(await files.hasLocal(k), false, `JPEG ${k} unlinked after the purge`);
});
