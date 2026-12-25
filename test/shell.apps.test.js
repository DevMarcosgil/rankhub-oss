import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function tenant(email, extraCookie = '') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const session = signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  const b = createBrowser(app, { cookie: `rh_session=${session}; rh_project=${p.insertId}${extraCookie ? '; ' + extraCookie : ''}` });
  return { b, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId } };
}

function appOfHtml(html) {
  const m = html.match(/<body class="app[^"]*" data-app="([a-z]+)"/);
  return m ? m[1] : null;
}
function skinLinks(html) {
  return [...html.matchAll(/href="\/static\/skin-([a-z-]+)\.css\?v=[^"]+"/g)].map((m) => m[1]);
}

test('each app page carries data-app and exactly one skin', async () => {
  const { b } = await tenant('apps1@test.local');
  for (const [url, app] of [['/seo/dashboard', 'seo'], ['/crm/dashboard', 'crm'], ['/field/board', 'field'], ['/local/gbp-audit', 'seo']]) {
    const r = await b.get(url);
    assert.equal(r.statusCode, 200, `${url}: ${r.statusCode}`);
    assert.equal(appOfHtml(r.body), app, url);
    assert.deepEqual(skinLinks(r.body), [app], url);
    assert.ok(r.body.includes(`<html lang="en" data-app="${app}" data-shell="classic">`), url);
  }
});

test('toolkit pages set the rh_app cookie; settings and overview follow it; garbage is ignored', async () => {
  const { b } = await tenant('apps2@test.local');
  const r1 = await b.get('/field/board');
  assert.match(String(r1.headers['set-cookie']), /rh_app=field/);
  const { b: bField } = await tenant('apps3@test.local', 'rh_app=field');
  assert.equal(appOfHtml((await bField.get('/settings/workspace')).body), 'field');
  assert.equal(appOfHtml((await bField.get('/overview')).body), 'seo', 'overview is always seo');
  const { b: bBad } = await tenant('apps4@test.local', 'rh_app=..%2F..%2Fetc');
  const r = await bBad.get('/settings/workspace');
  assert.equal(appOfHtml(r.body), 'seo');
  assert.ok(!r.body.includes('..%2F'), 'cookie value never echoed');
  assert.deepEqual(skinLinks(r.body), ['seo']);
});

test('the switcher lists the three apps and marks the current one; the rail shows only this app', async () => {
  const { b } = await tenant('apps5@test.local');
  const crm = (await b.get('/crm/dashboard')).body;
  assert.match(crm, /<nav class="app-switcher"/);
  assert.match(crm, /href="\/seo\/dashboard"[^>]*>SEO</);
  assert.match(crm, /class="[^"]*\bactive\b[^"]*" href="\/crm\/dashboard"[^>]*>CRM</);
  assert.match(crm, /href="\/field\/board"[^>]*>Field</);
  assert.ok(!/class="tk[^"]*" href="\/seo"/.test(crm), 'seo toolkit not in the crm rail');
  assert.ok(!/class="tk[^"]*" href="\/field"/.test(crm), 'field toolkit not in the crm rail');
  const seo = (await b.get('/seo/dashboard')).body;
  assert.ok(!/class="tk[^"]*" href="\/assets"/.test(seo), 'assets hidden for non-internal plans');
  assert.ok(!/class="tk[^"]*" href="\/crm"/.test(seo), 'crm toolkit not in the seo rail');
});

test('embed layout keeps data-app and one skin, no switcher', async () => {
  const { b } = await tenant('apps6@test.local', 'rh_embed=1');
  const r = await b.get('/crm/dashboard?embed=1');
  assert.equal(r.statusCode, 200);
  assert.equal(appOfHtml(r.body), 'crm');
  assert.deepEqual(skinLinks(r.body), ['crm']);
  assert.ok(!r.body.includes('class="app-switcher"'));
});

test('print/PDF layout carries the skin and data-app', async () => {
  const { b, projectId } = await tenant('print1@test.local');
  const seo = await b.get(`/seo/site-audit?format=print&project=${projectId}`);
  assert.equal(seo.statusCode, 200);
  assert.match(seo.body, /href="\/static\/skin-seo\.css\?v=[^"]+"/);
  assert.match(seo.body, /<html lang="en" data-app="seo">/);
  const fld = await b.get(`/field/board?format=print&project=${projectId}`);
  assert.equal(fld.statusCode, 200);
  assert.match(fld.body, /skin-field\.css/);
  assert.match(fld.body, /<html lang="en" data-app="field">/);
});

test('+ New job opens the new-job panel; plain board keeps it closed when jobs exist', async () => {
  const { b, projectId, scope } = await tenant('newjob1@test.local');
  await field.createJobTx(scope, { customer_name: 'Pat Moore' });
  const closed = await b.get(`/field/board?project=${projectId}`);
  assert.match(closed.body, /<details class="panel" id="new-job" ><summary>/);
  const open = await b.get(`/field/board?project=${projectId}&new=1`);
  assert.match(open.body, /<details class="panel" id="new-job" open><summary>/);
  assert.match(open.body, /href="\/field\/board\?project=\d+&amp;new=1#new-job"|href="#new-job"/);
});
