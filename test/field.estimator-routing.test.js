// Public Instant Estimator routing. A link is a server-issued form key whose
// destination project is the unique project in the same workspace whose domain
// matches the link name, when that name is a domain. That is the production
// Acme Roofing case: the only public link is named acmeroofing.example
// but its row was saved on the Realty project. A key in workspace A can never
// create a contact, deal, job or submission in workspace B.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-route-'));
process.env.FILE_STORAGE_DIR = STORE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const E = await import('../src/field/estimator.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

const ADDRESS = '1427 Maple Lane, Richmond, KY 40475';
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });

async function workspace(email, workspaceName) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName });
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, userId, b };
}

async function project(ws, name, domain) {
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [ws.workspaceId, name, domain]);
  return { id: p.insertId, scope: { workspaceId: ws.workspaceId, projectId: p.insertId, userId: ws.userId } };
}

const anon = () => createBrowser(app);
const lead = (over = {}) => ({ request_key: crypto.randomUUID(), name: 'Hannah Homeowner', email: `h${crypto.randomBytes(3).toString('hex')}@homes.example`, phone: '555-0100', address: ADDRESS, material: 'tpo', pitch_band: 'low', stories: '1', ...over });
const post = (token, payload) => anon().post(`/estimate/${token}`, payload);

async function counts(projectId) {
  const n = async (sql) => Number((await one(sql, [projectId])).n);
  return {
    contacts: await n('SELECT COUNT(*) AS n FROM crm_contacts WHERE project_id=?'),
    estimatorContacts: await n("SELECT COUNT(*) AS n FROM crm_contacts WHERE project_id=? AND source='instant estimator'"),
    deals: await n('SELECT COUNT(*) AS n FROM crm_opportunities WHERE project_id=?'),
    jobs: await n('SELECT COUNT(*) AS n FROM field_jobs WHERE project_id=?'),
    submissions: await n('SELECT COUNT(*) AS n FROM field_estimator_submissions WHERE project_id=?'),
  };
}

test('a CRR-named Instant Estimator link saved on the Realty project still creates the lead on Acme Roofing', async () => {
  const ws = await workspace('route-crr@est.test', 'RankHub Workspace');
  const realty = await project(ws, 'Acme Property Group', 'acmeproperty.example');
  const crr = await project(ws, 'Acme Roofing', 'acmeroofing.example');
  const l = await E.createEstimator(realty.scope, { name: 'acmeroofing.example' });
  const row = await one('SELECT project_id, name FROM field_estimators WHERE id=?', [l.id]);
  assert.equal(Number(row.project_id), realty.id, 'the fixture matches production: the row sits on Realty');
  assert.equal(row.name, 'acmeroofing.example');

  const body = lead();
  const r = await post(l.token, body);
  assert.equal(r.statusCode, 200, r.body);

  const onCrr = await counts(crr.id);
  const onRealty = await counts(realty.id);
  assert.equal(onCrr.estimatorContacts, 1, 'the contact is on Acme Roofing');
  assert.equal(onCrr.deals, 1, 'the deal is on Acme Roofing');
  assert.equal(onCrr.submissions, 1, 'the submission is on Acme Roofing');
  assert.equal(onCrr.jobs, 1, 'the job card is on Acme Roofing');
  assert.equal(onRealty.estimatorContacts, 0, 'Realty does not receive the CRR lead');
  assert.equal(onRealty.deals, 0);
  assert.equal(onRealty.submissions, 0);
  assert.equal(onRealty.jobs, 0);

  const contact = await one('SELECT email, workspace_id, project_id, source FROM crm_contacts WHERE project_id=?', [crr.id]);
  assert.equal(contact.email, body.email);
  assert.equal(contact.source, 'instant estimator');
  assert.equal(Number(contact.workspace_id), ws.workspaceId);
  const sub = await one('SELECT workspace_id, project_id, estimator_id FROM field_estimator_submissions WHERE estimator_id=?', [l.id]);
  assert.equal(Number(sub.project_id), crr.id);
  assert.equal(Number(sub.workspace_id), ws.workspaceId);
});

test('www-prefixed CRR domain names resolve the same way; a Realty-named or ordinary Realty link stays on Realty', async () => {
  const ws = await workspace('route-realty@est.test', 'RankHub Workspace');
  const realty = await project(ws, 'Acme Property Group', 'acmeproperty.example');
  const crr = await project(ws, 'Acme Roofing', 'acmeroofing.example');

  const www = await E.createEstimator(realty.scope, { name: 'www.acmeroofing.example' });
  assert.equal((await post(www.token, lead())).statusCode, 200);
  assert.equal((await counts(crr.id)).estimatorContacts, 1);
  assert.equal((await counts(realty.id)).estimatorContacts, 0);

  const named = await E.createEstimator(realty.scope, { name: 'acmeproperty.example' });
  assert.equal((await post(named.token, lead())).statusCode, 200);
  const ordinary = await E.createEstimator(realty.scope, { name: 'Website estimate' });
  assert.equal((await post(ordinary.token, lead())).statusCode, 200);
  const onCrr = await E.createEstimator(crr.scope, { name: 'Website estimate' });
  assert.equal((await post(onCrr.token, lead())).statusCode, 200);

  assert.equal((await counts(realty.id)).estimatorContacts, 2, 'Realty-named and ordinary Realty links stay on Realty');
  assert.equal((await counts(crr.id)).estimatorContacts, 2, 'the www CRR-named lead plus a link created on CRR');
});

test('a CRR-named link in one workspace never creates data in another workspace that owns the same domain', async () => {
  const a = await workspace('route-a@est.test', 'Workspace A');
  const b = await workspace('route-b@est.test', 'Workspace B');
  const aRealty = await project(a, 'Acme Property Group', 'acmeproperty.example');
  const aCrr = await project(a, 'Acme Roofing', 'acmeroofing.example');
  const bCrr = await project(b, 'Acme Roofing', 'acmeroofing.example');
  const l = await E.createEstimator(aRealty.scope, { name: 'acmeroofing.example' });
  assert.equal((await post(l.token, lead())).statusCode, 200);
  assert.equal((await counts(aCrr.id)).estimatorContacts, 1);
  assert.equal((await counts(aRealty.id)).estimatorContacts, 0);
  assert.equal((await counts(bCrr.id)).estimatorContacts, 0, 'nothing lands in the other workspace');
  assert.equal((await counts(bCrr.id)).deals, 0);
  assert.equal((await counts(bCrr.id)).jobs, 0);
  assert.equal((await counts(bCrr.id)).submissions, 0);
});

test('a failing routing lookup keeps the project stored on the link, so the lead is never dropped', async () => {
  const boom = async () => { throw new Error('db hiccup'); };
  assert.equal(await E.destinationProjectId(1, 'acmeroofing.example', 7, boom), 7);
  const rows = async () => [{ id: 2, domain: 'acmeroofing.example' }];
  assert.equal(await E.destinationProjectId(1, 'acmeroofing.example', 7, rows), 2, 'the same name still routes when the lookup works');
  const twice = async () => [{ id: 2, domain: 'acmeroofing.example' }, { id: 3, domain: 'www.acmeroofing.example' }];
  assert.equal(await E.destinationProjectId(1, 'acmeroofing.example', 7, twice), 7, 'two projects with the same domain: no guess');
});
