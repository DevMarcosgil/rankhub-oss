// /api/v1/field/measures* resource routes (src/api/field-measures.js): create (draw / manual / plan), list, read, CSV, PDF,
// workspace scoping, a login without jobs.view, openapi.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-api-measures-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const skip = ok ? {} : { skip: 'test database unavailable' };
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { hashPassword } = await import('../src/auth.js');
const { resetRateLimits, createKey } = await import('../src/api/keys.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { ALL_MEASURES_LIMIT } = await import('../src/field/measure.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');
const documents = await import('../src/field/documents.js');
const { runPlanRaster } = await import('../src/jobs/plan-raster.js');

const TWO = fs.readFileSync(new URL('./fixtures/plan/two-pages.pdf', import.meta.url));
let app;
before(async () => { if (!ok) return; app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(async () => { if (!ok) return; await resetTables(); resetRateLimits(); });

async function account(email, domain) {
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: email.split('@')[0], workspace: `${email} co` });
  await browser.post('/projects/new', { domain, name: domain, location_code: '2840' });
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'key shown once');
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  await setWorkspaceApps(user.workspace_id, ['field'], { source: 'owner' });
  const project = await one('SELECT * FROM projects WHERE workspace_id = ?', [user.workspace_id]);
  const scope = { workspaceId: user.workspace_id, projectId: project.id, userId: user.id, role: 'owner' };
  const job = await field.createJobTx(scope, { customer_name: 'API measures' });
  const up = await documents.uploadDocument(scope, { job_id: job.id, access: 'team', file: { upload: true, filename: 'plans.pdf', mimetype: 'application/pdf', buffer: TWO } });
  const H = { authorization: `Bearer ${key}` };
  const call = (method, url, payload) => app.inject({ method, url, headers: H, ...(payload ? { payload } : {}) });
  return { H, user, project, scope, job, document_id: up.ids[0], call };
}

// A second login in the workspace whose role lacks jobs.view (a custom field role holding documents.view only);
// the account's API key is re-pointed at it, so the key acts as that login.
async function restrictKey(a) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.scope.workspaceId, 'nojobs@example.com', hashPassword('longenough123'), 'No Jobs', 'member']);
  const role = await team.createRole(a.scope, { name: 'No jobs view', permissions: ['documents.view'] });
  await team.setUserRole(a.scope, { user_id: u.insertId, role_id: role.id });
  await q('UPDATE api_keys SET created_by=? WHERE workspace_id=?', [u.insertId, a.scope.workspaceId]);
}

// A second login in the account's workspace with its own key that acts as that login. permissions = a custom field role;
// crew = the default assigned-only Crew role (sees only the jobs assigned to it, and nothing is assigned here).
async function loginKey(a, email, { permissions = null, crew = false, scopes = ['read', 'run', 'write'] } = {}) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.scope.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], 'member']);
  let role;
  if (crew) { await team.seedDefaultRoles(a.scope); role = (await team.listRoles(a.scope)).find((r) => r.name === 'Crew'); assert.ok(role, 'default Crew role'); }
  else role = await team.createRole(a.scope, { name: `Role of ${email}`, permissions });
  await team.setUserRole(a.scope, { user_id: u.insertId, role_id: role.id });
  const k = await createKey({ workspaceId: a.scope.workspaceId, userId: u.insertId, name: email, scopes, expiresDays: 30 });
  const H = { authorization: `Bearer ${k.raw}` };
  return Object.assign((method, url, payload) => app.inject({ method, url, headers: H, ...(payload ? { payload } : {}) }), { userId: u.insertId });
}

// Runs the queued raster job until both sheets are done (one sheet per run).
const rasterAll = async (measureId) => {
  const rows = await q("SELECT payload FROM jobs WHERE type='field/plan-raster'");
  const payload = typeof rows[0].payload === 'string' ? JSON.parse(rows[0].payload) : rows[0].payload;
  assert.equal(payload.measure_id, measureId);
  await runPlanRaster({ id: 1, type: 'field/plan-raster', payload });
  await runPlanRaster({ id: 1, type: 'field/plan-raster', payload });
};

// A roof draft and a ready two-page plan takeoff on account a.
async function seed(a) {
  const roof = await a.call('POST', `/api/v1/field/jobs/${a.job.id}/measures`, { source: 'draw' });
  assert.equal(roof.statusCode, 201, roof.body);
  const plan = await a.call('POST', `/api/v1/field/jobs/${a.job.id}/measures`, { source: 'plan', document_id: a.document_id });
  assert.equal(plan.statusCode, 201, plan.body);
  await rasterAll(plan.json().measure_id);
  return { roofId: roof.json().measure_id, planId: plan.json().measure_id };
}

test('create: draw/manual return measure_id and revision 1; plan needs document_id (page 400 passes through) and queues', skip, async () => {
  const a = await account('apim1@example.com', 'apim1.example');
  const roof = await a.call('POST', `/api/v1/field/jobs/${a.job.id}/measures`, { source: 'draw' });
  assert.equal(roof.statusCode, 201, roof.body);
  assert.ok(roof.json().measure_id > 0); assert.equal(roof.json().revision, 1); assert.equal(roof.json().source, 'draw');
  const manual = await a.call('POST', `/api/v1/field/jobs/${a.job.id}/measures`, { source: 'manual' });
  assert.equal(manual.statusCode, 201, manual.body); assert.equal(manual.json().source, 'manual');
  const dflt = await a.call('POST', `/api/v1/field/jobs/${a.job.id}/measures`, {});
  assert.equal(dflt.statusCode, 201, dflt.body); assert.equal(dflt.json().source, 'draw');
  const noDoc = await a.call('POST', `/api/v1/field/jobs/${a.job.id}/measures`, { source: 'plan' });
  assert.equal(noDoc.statusCode, 400, noDoc.body); assert.equal(noDoc.json().error, 'bad_request'); assert.ok(noDoc.json().message);
  const bad = await a.call('POST', `/api/v1/field/jobs/${a.job.id}/measures`, { source: 'nope' });
  assert.equal(bad.statusCode, 400); assert.equal(bad.json().error, 'bad_request');
  const plan = await a.call('POST', `/api/v1/field/jobs/${a.job.id}/measures`, { source: 'plan', document_id: a.document_id });
  assert.equal(plan.statusCode, 201, plan.body);
  assert.equal(plan.json().queued, true); assert.ok(plan.json().measure_id > 0);
  await rasterAll(plan.json().measure_id);
  const st = await a.call('GET', `/api/v1/field/measures/${plan.json().measure_id}`);
  assert.deepEqual(st.json().pages.map(p => p.status), ['ready', 'ready']);
});

test('read: list has both sources; get returns kind roof and kind plan with two ready pages', skip, async () => {
  const a = await account('apim3@example.com', 'apim3.example');
  const { roofId, planId } = await seed(a);
  const list = await a.call('GET', `/api/v1/field/measures?project=${a.project.id}`);
  assert.equal(list.statusCode, 200, list.body);
  assert.equal(list.json().measures.length, 2);
  assert.deepEqual(list.json().measures.map(m => m.source).sort(), ['draw', 'plan']);
  assert.deepEqual(list.json().kpis.map((k) => [k.label, k.value]), [['Measures', 2], ['Final', 0], ['Drafts', 2]]);
  assert.equal(list.json().limit, ALL_MEASURES_LIMIT);
  const r = await a.call('GET', `/api/v1/field/measures/${roofId}`);
  assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().kind, 'roof'); assert.equal(r.json().measure.id, roofId);
  const p = await a.call('GET', `/api/v1/field/measures/${planId}`);
  assert.equal(p.statusCode, 200, p.body); assert.equal(p.json().kind, 'plan');
  assert.equal(p.json().pages.length, 2); assert.ok(p.json().pages.every(x => x.status === 'ready')); assert.deepEqual(p.json().markups, []);
});

test('export: CSV for both kinds, plan PDF is 400 plan_takeoff, roof PDF is a PDF', skip, async () => {
  const a = await account('apim4@example.com', 'apim4.example');
  const { roofId, planId } = await seed(a);
  const pc = await a.call('GET', `/api/v1/field/measures/${planId}/export.csv`);
  assert.equal(pc.statusCode, 200, pc.body); assert.match(pc.headers['content-type'], /^text\/csv/);
  assert.equal(pc.body.split(/\r?\n/)[0], 'page,subject,label,type,value,unit,color');
  const rc = await a.call('GET', `/api/v1/field/measures/${roofId}/export.csv`);
  assert.equal(rc.statusCode, 200, rc.body); assert.match(rc.headers['content-type'], /^text\/csv/);
  const pp = await a.call('GET', `/api/v1/field/measures/${planId}/export.pdf`);
  assert.equal(pp.statusCode, 400); assert.equal(pp.json().error, 'plan_takeoff');
  const rp = await a.call('GET', `/api/v1/field/measures/${roofId}/export.pdf`);
  assert.equal(rp.statusCode, 200, rp.body.slice(0, 300)); assert.equal(rp.headers['content-type'], 'application/pdf');
  assert.equal(rp.rawPayload.subarray(0, 4).toString(), '%PDF');
});

test('scoping: a second workspace gets 404 on every id route and lists only its own; no key is 401', skip, async () => {
  const a = await account('apim5@example.com', 'apim5.example');
  const { roofId, planId } = await seed(a);
  const b = await account('apim6@example.com', 'apim6.example');
  for (const [m, url, body] of [['GET', `/api/v1/field/measures/${planId}`], ['GET', `/api/v1/field/measures/${roofId}`], ['GET', `/api/v1/field/measures/${planId}/export.csv`], ['GET', `/api/v1/field/measures/${roofId}/export.csv`], ['GET', `/api/v1/field/measures/${planId}/export.pdf`], ['GET', `/api/v1/field/measures/${roofId}/export.pdf`], ['POST', `/api/v1/field/jobs/${a.job.id}/measures`, { source: 'draw' }]]) {
    const x = await b.call(m, url, body);
    assert.equal(x.statusCode, 404, `${m} ${url}: ${x.body}`);
  }
  assert.equal((await b.call('GET', '/api/v1/field/measures/999999')).statusCode, 404);
  const mine = await b.call('GET', `/api/v1/field/measures?project=${b.project.id}`);
  assert.equal(mine.statusCode, 200, mine.body); assert.equal(mine.json().measures.length, 0);
  const foreign = await b.call('GET', `/api/v1/field/measures?project=${a.project.id}`);
  assert.equal(foreign.statusCode, 404, 'a project of another workspace is unknown');
  // a plan create on b's own job with a document that belongs to a's job: the page's 404 passes through
  const cross = await b.call('POST', `/api/v1/field/jobs/${b.job.id}/measures`, { source: 'plan', document_id: a.document_id });
  assert.equal(cross.statusCode, 404, cross.body); assert.equal(cross.json().error, 'not_found'); assert.ok(cross.json().message);
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/field/measures/${planId}` })).statusCode, 401);
});

test('a login without jobs.view gets 403 forbidden on the list, the reads and the CSV', skip, async () => {
  const a = await account('apim7@example.com', 'apim7.example');
  const { roofId, planId } = await seed(a);
  await restrictKey(a);
  // The generic tools surface conceals hidden pages. Measure resources have their own 403 contract.
  const tool = await a.call('GET', `/api/v1/tools/field/measure?project=${a.project.id}`);
  assert.equal(tool.statusCode, 404, tool.body);
  assert.equal(tool.json().error, 'unknown_tool');
  for (const url of [`/api/v1/field/measures?project=${a.project.id}`, `/api/v1/field/measures/${roofId}`, `/api/v1/field/measures/${planId}`, `/api/v1/field/measures/${planId}/export.csv`]) {
    const x = await a.call('GET', url);
    assert.equal(x.statusCode, 403, `${url}: ${x.body}`); assert.equal(x.json().error, 'forbidden', `${url}: ${x.body}`); assert.ok(x.json().message);
  }
});

test('reopen: a second plan POST for the same document answers 200 with created false and the same measure', skip, async () => {
  const a = await account('apim8@example.com', 'apim8.example');
  const first = await a.call('POST', `/api/v1/field/jobs/${a.job.id}/measures`, { source: 'plan', document_id: a.document_id });
  assert.equal(first.statusCode, 201, first.body); assert.equal(first.json().created, true);
  const again = await a.call('POST', `/api/v1/field/jobs/${a.job.id}/measures`, { source: 'plan', document_id: a.document_id });
  assert.equal(again.statusCode, 200, again.body);
  assert.equal(again.json().created, false); assert.equal(again.json().measure_id, first.json().measure_id);
  // src/field/plan.js openPlan answers pages as a count of sheets on both paths (not an array).
  assert.equal(again.json().pages, 2); assert.equal(first.json().pages, 2);
  assert.deepEqual(Object.keys(again.json()).sort(), ['created', 'measure_id', 'pages', 'queued', 'raster_job']);
});

test('the Field app off: both exports answer 403 app_not_enabled', skip, async () => {
  const a = await account('apim9@example.com', 'apim9.example');
  const { roofId, planId } = await seed(a);
  await setWorkspaceApps(a.scope.workspaceId, ['field'], { status: 'canceled', source: 'owner' });
  for (const url of [`/api/v1/field/measures/${roofId}/export.csv`, `/api/v1/field/measures/${roofId}/export.pdf`, `/api/v1/field/measures/${planId}/export.csv`]) {
    const x = await a.call('GET', url);
    assert.equal(x.statusCode, 403, `${url}: ${x.body}`); assert.equal(x.json().error, 'app_not_enabled', `${url}: ${x.body}`);
  }
});

test('writes: a login with jobs.view but not jobs.edit gets 403 on draw and plan; a key without the write scope is refused', skip, async () => {
  const a = await account('apim10@example.com', 'apim10.example');
  const viewer = await loginKey(a, 'viewonly@example.com', { permissions: ['jobs.view', 'documents.view'] });
  const draw = await viewer('POST', `/api/v1/field/jobs/${a.job.id}/measures`, { source: 'draw' });
  assert.equal(draw.statusCode, 403, draw.body); assert.equal(draw.json().error, 'forbidden'); assert.ok(draw.json().message);
  const plan = await viewer('POST', `/api/v1/field/jobs/${a.job.id}/measures`, { source: 'plan', document_id: a.document_id });
  assert.equal(plan.statusCode, 403, plan.body); assert.equal(plan.json().error, 'forbidden');
  assert.equal((await viewer('GET', `/api/v1/field/measures?project=${a.project.id}`)).statusCode, 200, 'the same login still reads');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_measures')).n), 0, 'nothing was created');
  // a read-only key held by the owner
  const ro = await createKey({ workspaceId: a.scope.workspaceId, userId: a.user.id, name: 'read only', scopes: ['read'], expiresDays: 30 });
  const R = { authorization: `Bearer ${ro.raw}` };
  const denied = await app.inject({ method: 'POST', url: `/api/v1/field/jobs/${a.job.id}/measures`, headers: R, payload: { source: 'draw' } });
  assert.equal(denied.statusCode, 403, denied.body); assert.equal(denied.json().error, 'permission_denied');
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/field/measures?project=${a.project.id}`, headers: R })).statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_measures')).n), 0, 'nothing was created');
});

test('measure creation needs both job permissions and unassigned jobs stay hidden from crew', skip, async () => {
  const a = await account('apim12@example.com', 'apim12.example');
  const editor = await loginKey(a, 'editonly@example.com', { permissions: ['jobs.edit', 'documents.view'] });
  const crew = await loginKey(a, 'crew12@example.com', { crew: true });
  const url = `/api/v1/field/jobs/${a.job.id}/measures`;
  for (const body of [{ source: 'draw' }, { source: 'plan', document_id: a.document_id }]) {
    const denied = await editor('POST', url, body);
    assert.equal(denied.statusCode, 403, denied.body);
    assert.equal(denied.json().error, 'forbidden');
    const missing = await crew('POST', url, body);
    assert.equal(missing.statusCode, 404, missing.body);
    assert.equal(missing.json().error, 'not_found');
  }
  const count = await one('SELECT COUNT(*) AS n FROM field_measures WHERE workspace_id=? AND project_id=?', [a.scope.workspaceId, a.scope.projectId]);
  assert.equal(Number(count.n), 0);
});

test('an assigned-only Crew login gets 404 on the reads and exports of a measure on a job it is not assigned to', skip, async () => {
  const a = await account('apim11@example.com', 'apim11.example');
  const { roofId, planId } = await seed(a);
  const crew = await loginKey(a, 'crew@example.com', { crew: true });
  for (const url of [`/api/v1/field/measures/${roofId}`, `/api/v1/field/measures/${roofId}/export.csv`, `/api/v1/field/measures/${roofId}/export.pdf`, `/api/v1/field/measures/${planId}`, `/api/v1/field/measures/${planId}/export.csv`]) {
    const x = await crew('GET', url);
    assert.equal(x.statusCode, 404, `${url}: ${x.body}`); assert.equal(x.json().error, 'not_found', `${url}: ${x.body}`);
  }
  const list = await crew('GET', `/api/v1/field/measures?project=${a.project.id}`);
  assert.equal(list.statusCode, 200, list.body); assert.equal(list.json().measures.length, 0, 'the list leaves out unassigned jobs');
  // once assigned, the same login reads it
  await team.assign(a.scope, { job_id: a.job.id, user_id: crew.userId, role_label: 'crew' });
  assert.equal((await crew('GET', `/api/v1/field/measures/${roofId}/export.csv`)).statusCode, 200);
});

test('openapi.json carries the five measure paths', skip, async () => {
  const spec = (await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).json();
  for (const [p, m] of [['/api/v1/field/measures', 'get'], ['/api/v1/field/measures/{id}', 'get'], ['/api/v1/field/measures/{id}/export.csv', 'get'], ['/api/v1/field/measures/{id}/export.pdf', 'get'], ['/api/v1/field/jobs/{id}/measures', 'post']]) {
    assert.ok(spec.paths[p]?.[m], `openapi misses ${m} ${p}`);
    assert.deepEqual(spec.paths[p][m].tags, ['field']);
  }
});
