import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.ONE_WAVE_CLOSURE = '1';
process.env.CRR_2048_LIVE_ENABLED = '1';
process.env.PROPOSAL_NUDGE_SEND_ENABLED = '1';
const available = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { closePool, q, one } = await import('../src/db.js');
const { signSession, createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { createJobTx } = await import('../src/field/store.js');
const { computeUnitPriceCents } = await import('../src/proposals/pack-f-store.js');

const root = '/api/closure/';
let app, user, p, other, foreign, job;
const get = (route, id = p.projectId) => user.get(root + route + '?project=' + id);
const post = (route, body = {}, id = p.projectId) => user.post(root + route, { project: id, ...body });
async function addProject(id, name) {
  return (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [id, name, name + '.example'])).insertId;
}
async function account(name) {
  const t = await createWorkspaceWithOwner({ email: name + '@example.com', workspaceName: name, password: 'longenough123' });
  const session = signSession({ uid: t.userId, wid: t.workspaceId, sv: 0, exp: Date.now() + 3600000 });
  return { ...t, projectId: await addProject(t.workspaceId, name), cookie: 'rh_session=' + session };
}

before(async () => {
  assert.ok(available);
  await resetTables();
  p = await account('closure-demo');
  foreign = await account('independent-demo');
  other = await addProject(p.workspaceId, 'second-demo');
  await q("UPDATE workspaces SET plan='pro' WHERE id=?", [p.workspaceId]);
  await setWorkspaceApps(p.workspaceId, APP_KEYS);
  job = await createJobTx({ ...p, role: 'owner' }, { customer_name: 'Example Client', description: 'Check gutter', address: 'Test Street' });
  app = await buildApp({ logger: false });
  user = createBrowser(app, { cookie: p.cookie });
});
after(async () => { await app?.close(); await closePool(); });

test('off removes the whole group without affecting ordinary routes', async () => {
  config.oneWaveClosure = false;
  const old = await buildApp({ logger: false });
  try {
    await old.ready();
    for (const url of [root + 'plans/effective', '/trust/status', '/facility/p/:slug', '/p/cover/:token', '/hx/closure/board/filter']) {
      assert.equal(old.hasRoute({ method: 'GET', url }), false, url);
    }
    assert.equal(old.hasRoute({ method: 'POST', url: root + 'proposals/create' }), false);
    assert.equal((await old.inject({ method: 'GET', url: '/healthz' })).statusCode, 200);
  } finally { config.oneWaveClosure = true; await old.close(); }
});

test('plan, quota and health use the real workspace, grants, project count and schema', async () => {
  const plan = await user.get(root + 'plans/effective?project=' + p.projectId + '&plan=agency&usedProjects=0');
  assert.equal(plan.statusCode, 200);
  assert.equal(plan.json().plan.key, 'pro');
  assert.equal(plan.json().projectQuota.used, 2);
  assert.equal(plan.json().projectQuota.limit, 5);
  assert.equal(plan.json().plan.monthlyCents, 4900);
  const trust = await user.get('/trust/status?project=' + p.projectId);
  assert.equal(trust.statusCode, 200);
  assert.equal(trust.json().migrations, Number((await one('SELECT COUNT(*) AS n FROM schema_migrations')).n));
  assert.doesNotMatch(trust.body, /NEEDS YOUR WORDING|migrationsAppliedThrough/);
});

test('the mount refuses anonymous, forged, cross-project, unentitled and missing CSRF requests', async () => {
  assert.equal((await app.inject({ url: root + 'plans/effective' })).statusCode, 401);
  assert.equal((await get('zettle/notes', foreign.projectId)).statusCode, 404);
  assert.equal((await post('proposals/settings', { workspaceId: foreign.workspaceId, projectId: foreign.projectId })).statusCode, 404);
  const anon = createBrowser(app, { cookie: foreign.cookie });
  assert.equal((await anon.get(root + 'proposals/settings?project=' + foreign.projectId)).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: root + 'zettle/notes', headers: { cookie: p.cookie },
    payload: { project: p.projectId, slug: 'bad', title: 'bad' } })).statusCode, 403);
  await q("UPDATE users SET role='member' WHERE workspace_id=? AND id=?", [p.workspaceId, p.userId]);
  try {
    // A workspace member without a Field role inherits money and Books. Assign an actual crew role.
    const role = await q('INSERT INTO field_roles (workspace_id,name,permissions) VALUES (?,?,?)',
      [p.workspaceId, 'Closure crew', JSON.stringify(['jobs.view', 'documents.view', 'jobs.assigned_only'])]);
    await q('INSERT INTO field_user_roles (workspace_id,user_id,role_id) VALUES (?,?,?)', [p.workspaceId, p.userId, role.insertId]);
    assert.equal((await get('ops/cfo-forecast')).statusCode, 403);
    assert.equal((await post('proposals/settings', { marginRateBps: 1000 })).statusCode, 403);
  } finally { await q("UPDATE users SET role='owner' WHERE workspace_id=? AND id=?", [p.workspaceId, p.userId]); }
});

test('mounted notes, code sets and sync receipts persist and stay in their own business', async () => {
  const note = await post('zettle/notes', { slug: 'demo-note', title: 'First', bodyText: 'Local only' });
  assert.equal(note.statusCode, 201);
  assert.equal((await one('SELECT body_text FROM va_zettle_notes WHERE workspace_id=? AND project_id=? AND id=?',
    [p.workspaceId, p.projectId, note.json().note.id])).body_text, 'Local only');
  assert.equal((await get('zettle/notes', other)).json().notes.length, 0);
  assert.equal((await post('zettle/notes', { slug: 'demo-note', title: 'Overwrite' }, other)).statusCode, 409);
  assert.equal((await get('zettle/notes')).json().notes[0].title, 'First');
  const set = await post('code-library/sets', { setKey: 'demo', standardFamily: 'Test', jurisdiction: 'Local', title: 'Sample' });
  assert.equal(set.statusCode, 201);
  assert.equal(set.json().set.project_id, p.projectId);
  const push = await post('sync/push', { items: [{ clientUuid: 'local-uuid', entityType: 'job', operation: 'create' }] });
  assert.equal(push.statusCode, 200);
  assert.equal((await get('sync/status')).json().syncedCount, 1);
  assert.equal((await get('sync/status', other)).json().syncedCount, 0);
});

test('only scoped jobs can get covers, prices require whole cents and signing never trusts a posted total', async () => {
  assert.equal(computeUnitPriceCents(1.5, 1000), null);
  assert.equal(computeUnitPriceCents(6500, 3500), 10000);
  assert.equal((await post('proposals/settings', { marginRateBps: 23.5 })).statusCode, 400);
  assert.equal((await post('proposals/settings', { marginRateBps: 2300 })).statusCode, 200);
  const settings = (await get('proposals/settings')).json();
  assert.equal(settings.settings.margin_rate_bps, 2300);
  assert.equal(settings.nudgeSendLive, false);
  assert.equal((await post('proposals/create', { jobId: job.id }, other)).statusCode, 404);
  const res = await post('proposals/create', { jobId: job.id });
  assert.equal(res.statusCode, 201);
  const { proposal, publicUrl } = res.json();
  assert.equal((await get('proposals/' + proposal.id, other)).statusCode, 404);
  assert.equal((await get('proposals/' + proposal.id)).json().proposal.job_id, job.id);
  assert.equal((await user.get(publicUrl + '?project=' + other)).statusCode, 404);
  const preview = await user.get(publicUrl + '?project=' + p.projectId);
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.json().signingAvailable, false);
  assert.doesNotMatch(preview.body, /margin|customer_token|workspace_id/);
  const sign = await user.post(publicUrl + '/sign', { project: p.projectId, selectedTier: 'best', signedByName: 'Test', signedTotalCents: 1 });
  assert.equal(sign.statusCode, 409);
  assert.equal((await one('SELECT status FROM va_cover_proposals WHERE workspace_id=? AND project_id=? AND id=?', [p.workspaceId, p.projectId, proposal.id])).status, 'draft');
});

test('real facility cards omit cost fields, protect keys, and cannot be replaced from another business', async () => {
  const fields = { facilitySlug: 'demo-only', buildingName: 'Example', elderKey: 'test-elder-local-0123456789', volunteerKey: 'test-visitor-local-9876543210' };
  const created = await post('facility/pages', fields);
  assert.equal(created.statusCode, 201);
  assert.doesNotMatch(created.body, /key_hash|test-elder|test-visitor/);
  assert.equal((await post('facility/pages', { ...fields, buildingName: 'Second' }, other)).statusCode, 409);
  await q("INSERT INTO field_maintenance_rules (workspace_id,project_id,job_template_id,title,assignee_name) VALUES (?,?,1,'Check filters','Volunteer')", [p.workspaceId, p.projectId]);
  const url = '/facility/p/demo-only?project=' + p.projectId;
  assert.equal((await user.get(url + '&key=invalid')).statusCode, 403);
  const page = await user.get(url + '&key=' + fields.volunteerKey + '&volunteer=Volunteer');
  assert.equal(page.json().cards[0].title, 'Check filters');
  assert.doesNotMatch(page.body, /key_hash|cost_cents|margin|contact_id/);
  assert.equal((await user.post('/facility/p/demo-only/report-issue', { project: p.projectId, key: fields.volunteerKey, reporterName: 'Example', notesText: 'Filter dirty' })).statusCode, 201);
  assert.equal((await get('facility/portfolio')).statusCode, 200);
});

test('storm data is scoped, SEO approvals remain drafts, and Books supplies the forecast', async () => {
  const prop = await q('INSERT INTO pm_properties (workspace_id,project_id,name) VALUES (?,?,?)', [p.workspaceId, p.projectId, 'Demo Home']);
  const fields = { propertyId: prop.insertId, stormEventKey: 'example-storm', summary: { observed: true } };
  assert.equal((await post('crr2048/storm-receipts', fields, other)).statusCode, 404);
  const storm = await post('crr2048/storm-receipts', fields);
  assert.equal(storm.statusCode, 201);
  assert.equal(storm.json().liveMode, false);
  assert.equal((await post('crr2048/leak-detective', { stainLocation: 'Hall' })).json().liveMode, false);
  const seo = await post('ops/seo-queue', { actionType: 'review', pageUrl: 'https://local.example/', diagnosisText: 'Review title', draftFixText: 'Example' });
  assert.equal(seo.statusCode, 201);
  const approve = 'ops/seo-queue/' + seo.json().item.id + '/approve';
  assert.equal((await post(approve, {}, other)).statusCode, 404);
  const approved = await post(approve);
  assert.equal(approved.json().item.status, 'approved_draft');
  assert.equal(approved.json().item.auto_publish, 0);
  const forecast = await get('ops/cfo-forecast');
  assert.equal(forecast.statusCode, 200);
  assert.equal(forecast.json().forecast.weekly.length, 13);
  assert.equal(forecast.json().forecast.source, 'Books');
});

test('the two HTML fragments escape user text and stay behind session permissions', async () => {
  const board = await user.get('/hx/closure/board/filter?project=' + p.projectId + '&stage=%3Cscript%3E');
  assert.equal(board.statusCode, 200);
  assert.doesNotMatch(board.body, /<script>/);
  assert.match(board.headers['content-type'], /text\/html/);
  const badge = await user.post('/hx/closure/payments/status', { project: p.projectId, status: '<strong>draft</strong>' });
  assert.equal(badge.statusCode, 200);
  assert.doesNotMatch(badge.body, /<strong>/);
  assert.match(badge.body, /draft/);
});
