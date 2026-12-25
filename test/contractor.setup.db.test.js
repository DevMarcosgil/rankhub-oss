import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, ensureTestDb, resetTables } from './helpers.js';

await ensureTestDb();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { q, one, closePool } = await import('../src/db.js');
const { saveProjectConnection } = await import('../src/connections.js');
const { getSettings } = await import('../src/field/receptionist.js');

let app;
const base = '/onboarding/contractor';
async function business(tag, plan = 'pro') {
  const owner = await createWorkspaceWithOwner({ email: tag + '@example.com', password: 'setup-test-fixture', workspaceName: tag, plan });
  const cookie = 'rh_session=' + signSession({ uid: owner.userId, wid: owner.workspaceId, sv: 0, exp: Date.now() + 360000 });
  return { ...owner, ...createBrowser(app, { cookie }) };
}
const start = { name: 'Elm & Oak', trade: 'roofing', areas: 'Northside, River Heights' };
const settings = {
  greeting: 'Hello, this is Elm & Oak. This call may be recorded.',
  services: 'Flashing\nGutters', transfer_number: '+15025550155', mon_open: '09:00', mon_close: '17:30',
  tue_closed: '1', wed_closed: '1', thu_closed: '1', fri_closed: '1', sat_closed: '1', sun_closed: '1',
};
async function begin(b, body = start) {
  const res = await b.post(base + '/start', body);
  assert.equal(res.statusCode, 303, res.body.slice(0, 300));
  return Number(new URL(res.headers.location, 'https://example.com').searchParams.get('project'));
}
before(async () => {
  await resetTables();
  config.contractorOnboarding = false;
  app = await buildApp({ logger: false });
});
after(async () => { await app?.close(); await closePool(); });

test('disabled routes preserve website onboarding and reject writes', async () => {
  const b = await business('classic');
  const page = await b.get('/onboarding');
  assert.match(page.body, /Add a website/);
  assert.doesNotMatch(page.body, /onboarding\/contractor/);
  assert.equal((await b.get(base)).statusCode, 404);
  assert.equal((await b.post(base + '/start', start)).statusCode, 404);
});

test('new contractor can start without a domain, preview the roofing kit and resume', async () => {
  config.contractorOnboarding = true;
  const b = await business('roof');
  assert.match((await b.get('/onboarding')).body, /Start with a trade/);
  assert.match((await b.get('/onboarding?mode=website')).body, /Add a website/);
  const project = await begin(b);
  assert.ok(project);
  assert.equal((await b.post(base + '/start', start)).statusCode, 409);
  const page = await b.get('/onboarding?project=' + project);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Elm &amp; Oak/);
  assert.match(page.body, /Gutter &amp; Downspout Service/);
  assert.match(page.body, /River Heights/);
  assert.match(page.body, /Roof inspection/);
  const broken = [];
  const panel = page.body.split('<div class="contract-setup">')[1].split('Receptionist and trial')[0];
  for (const match of panel.matchAll(/href="(\/(?:field|crm)\/[^"]+)"/g)) {
    const path = match[1].replaceAll('&amp;', '&');
    const next = await b.get(path);
    if (next.statusCode >= 400) broken.push([path, next.statusCode]);
  }
  assert.deepEqual(broken, []);
  const scope = { ...b, projectId: project };
  assert.equal(await getSettings(scope), null);
  assert.equal((await b.post(base + '/receptionist', { ...settings, project, version:'new', mon_close:'08:00' })).statusCode, 400);
  assert.equal(await getSettings(scope), null);
  assert.equal((await b.post(base + '/receptionist', { ...settings, project, version:'new' })).statusCode, 303);
  const saved = await getSettings(scope);
  assert.equal(saved.transfer_number, settings.transfer_number);
  assert.deepEqual(saved.services, ['Flashing', 'Gutters']);
  assert.equal(saved.hours.mon.close, '17:30');
  assert.equal(saved.plan_status, 'not_started');
  assert.equal((await b.post(base + '/receptionist', { ...settings, project, greeting:'Stale update', version:'new' })).statusCode, 409);
  const readback = (await b.get(base + '?project=' + project)).body;
  assert.ok(!readback.includes(saved.webhook_token));
  assert.match(readback, /Flashing\s+Gutters/);
  assert.match(readback, /Phone setup/);
  assert.equal((await one('SELECT COUNT(*) n FROM crm_messages WHERE workspace_id=? AND project_id=?', [b.workspaceId, project])).n, 0);
});

test('facility kit, first job, optional owner follow-ups and live Field checklist are atomic and retry safe', async () => {
  config.contractorOnboarding = true;
  const b = await business('facility');
  const project = await begin(b, { ...start, trade: 'property_maintenance' });
  const scope = [b.workspaceId, project];
  assert.match((await b.get(base + '?project=' + project)).body, /Preventive Maintenance Check/);
  assert.equal((await b.post(base + '/job', { project, customer_name: 'Acme' })).statusCode, 400);
  assert.equal((await one('SELECT COUNT(*) n FROM field_jobs WHERE workspace_id=? AND project_id=?', scope)).n, 0);
  assert.equal((await b.post(base + '/job', { project, customer_name: 'Acme', description: 'Missing address' })).statusCode, 400);
  const job = { project, customer_name: 'Acme', description:'Inspect lobby lighting', address:'1 Example Lane', followups:'1', checklist:'1' };
  const attempts = await Promise.all([b.post(base + '/job', job), b.post(base + '/job', job)]);
  assert.deepEqual(attempts.map(r => r.statusCode).sort(), [303,409]);
  const jobs = await q('SELECT * FROM field_jobs WHERE workspace_id=? AND project_id=?', scope);
  assert.equal(jobs.length, 1);
  assert.ok(jobs[0].opportunity_id);
  assert.equal(jobs[0].price_cents, null);
  assert.equal((await one('SELECT COUNT(*) n FROM crm_tasks WHERE workspace_id=? AND project_id=? AND contact_id=?', [...scope, jobs[0].contact_id])).n, 2);
  assert.equal((await one('SELECT COUNT(*) n FROM field_checklist_items i JOIN field_checklists c ON c.id=i.checklist_id WHERE c.workspace_id=? AND c.project_id=? AND c.job_id=?', [...scope, jobs[0].id])).n, 7);
  assert.ok((await b.get(base + '?project=' + project)).body.includes(jobs[0].job_code));
});

test('requires owner, both entitlements, explicit owned project and CSRF', async () => {
  config.contractorOnboarding = true;
  const a = await business('owned'), other = await business('different'), free = await business('starter', 'free');
  const project = await begin(a);
  assert.equal((await other.get(base + '?project=' + project)).statusCode, 404);
  assert.equal((await other.post(base + '/receptionist', { project, ...settings, version:'new' })).statusCode, 404);
  assert.equal((await free.post(base + '/start', start)).statusCode, 403);
  assert.equal((await a.post(base + '/job', {})).statusCode, 400);
  const noToken = await app.inject({ url: base + '/job', method:'POST', headers:{ cookie:a.cookie() }, payload:{ project } });
  assert.equal(noToken.statusCode, 403);
  await q("UPDATE users SET role='member' WHERE workspace_id=? AND id=?", [a.workspaceId, a.userId]);
  assert.equal((await a.get(base + '?project=' + project)).statusCode, 403);
  assert.equal((await a.post(base + '/job', { project })).statusCode, 403);
});

test('phone checklist uses sealed project credentials, binds owner confirmation to account and never enables sending', async () => {
  config.contractorOnboarding = true;
  const b = await business('phones');
  const project = await begin(b);
  const url = base + '?project=' + project;
  const confirm = () => b.post(base + '/phone', { project, confirmed:'1' });
  assert.equal((await confirm()).statusCode, 409);
  const sid = 'AC' + 'a'.repeat(32);
  await saveProjectConnection(b.workspaceId, project, 'twilio', { account_sid: sid, auth_token:'private-fixture' });
  assert.equal((await confirm()).statusCode, 303);
  const page = await b.get(url);
  assert.match(page.body, /Confirmed by owner/);
  assert.ok(!page.body.includes(sid));
  assert.doesNotMatch(page.body, /private-fixture/);
  await saveProjectConnection(b.workspaceId, project, 'twilio', { account_sid: 'AC' + 'b'.repeat(32), auth_token:'private-fixture' });
  assert.doesNotMatch((await b.get(url)).body, /Confirmed by owner/);
  assert.equal(await one('SELECT * FROM crm_phone_switches WHERE workspace_id=?', [b.workspaceId]), null);
});

test('one consent round-trip is limited to the business owner, Calendar and optional Business Profile', async () => {
  config.contractorOnboarding = true;
  config.contractorGoogleProfile = true;
  config.google.clientId = 'fixture-id';
  config.google.clientSecret = 'fixture-only';
  const b = await business('google'), other = await business('other-google');
  await q('UPDATE users SET email_verified_at=NOW() WHERE workspace_id=? AND id=?', [b.workspaceId,b.userId]);
  const project = await begin(b);
  const launch = await b.post(base + '/google', { project, profile:'1' });
  assert.equal(launch.statusCode, 303);
  const auth = new URL(launch.headers.location);
  assert.equal(auth.origin, 'https://accounts.google.com');
  const scopes = auth.searchParams.get('scope');
  assert.match(scopes, /calendar.events/);
  assert.match(scopes, /business.manage/);
  assert.doesNotMatch(scopes, /analytics|webmasters|drive|gmail/);
  assert.equal(auth.searchParams.get('include_granted_scopes'), 'false');
  const callback = '/connect/google/callback?state=' + encodeURIComponent(auth.searchParams.get('state'));
  assert.equal((await other.get(callback + '&code=any')).statusCode, 400);
  assert.match((await b.get(callback + '&error=access_denied')).headers.location, /google=denied/);
  const { contractorGoogle } = await import('../src/saas/contractor-google.js');
  const seen = [];
  const real = contractorGoogle.http;
  try {
    contractorGoogle.http = async (url, opts) => {
      seen.push([new URL(url).hostname, opts.method]);
      if (url.includes('oauth2.googleapis.com')) return Response.json({ access_token:'sample-access', refresh_token:'sample-refresh', scope:scopes, expires_in:3600 });
      if (url.includes('calendarList')) return Response.json({ items:[{ id:'demo@example.com', summary:'Work', primary:true }] });
      if (url.includes('mybusinessaccountmanagement')) return Response.json({ accounts:[{ name:'accounts/100' }] });
      throw new Error('Unexpected provider request');
    };
    // A denial consumes the first consent, even when the same browser retries.
    assert.equal((await b.get(callback + '&code=reused')).statusCode, 400);
    const again = await b.post(base + '/google', { project, profile:'1' });
    assert.equal(again.statusCode, 303);
    const state = new URL(again.headers.location).searchParams.get('state');
    assert.notEqual(state, auth.searchParams.get('state'));
    const res = await b.get('/connect/google/callback?state=' + encodeURIComponent(state) + '&code=demo');
    assert.match(res.headers.location, /google=connected/);
    assert.equal(seen.length, 3);
    const stored = await one('SELECT * FROM field_gcal_accounts WHERE workspace_id=? AND project_id=? AND user_id=?', [b.workspaceId, project, b.userId]);
    assert.equal(stored.sync_enabled, 0);
    assert.ok(!JSON.stringify(stored).includes('sample-refresh'));
    const page = await b.get(base + '?project=' + project);
    assert.match(page.body, /Calendar connected/);
    assert.match(page.body, /Business Profile access verified/);
    assert.doesNotMatch(page.body, /sample-refresh|sample-access/);
    assert.equal((await one('SELECT COUNT(*) n FROM connectors WHERE workspace_id=? AND kind="google"', [b.workspaceId])).n, 0);
  } finally {
    contractorGoogle.http = real;
    config.contractorGoogleProfile = false;
  }
});

test('a new free owner can start with no website and resume after an upgrade, without getting CRM data', async () => {
  config.contractorOnboarding = true;
  const b = await business('no-site', 'free');
  assert.match((await b.get('/onboarding')).body, /Start without a website/);
  const seo = await b.get('/onboarding?mode=website');
  assert.match(seo.body, /Start without a website/);
  assert.doesNotMatch(seo.body, /Choose a plan with Jobs and CRM/);
  const created = await b.post(base + '/business', { name: 'Park Services' });
  assert.equal(created.statusCode, 303);
  const row = await one('SELECT id, name, domain FROM projects WHERE workspace_id=?', [b.workspaceId]);
  assert.equal(row.name, 'Park Services');
  assert.equal(row.domain, '');
  assert.equal((await b.post(base + '/business', { name: 'Again' })).statusCode, 409);
  assert.equal(await one('SELECT * FROM crm_pipelines WHERE workspace_id=? AND project_id=?', [b.workspaceId, row.id]), null);
  assert.equal((await b.post(base + '/start', { ...start, project: row.id })).statusCode, 403);
  const { setWorkspaceApps } = await import('../src/entitlements.js');
  await setWorkspaceApps(b.workspaceId, ['crm', 'field']);
  assert.match((await b.get('/onboarding')).body, /Start with a trade/);
  assert.equal(await begin(b, { ...start, project: row.id }), row.id);
});

test('website acquired later attaches to the original domainless project once', async () => {
  config.contractorOnboarding = true;
  const b = await business('later', 'free');
  await b.post(base + '/business', { name: 'Later' });
  const project = (await one('SELECT id FROM projects WHERE workspace_id=?', [b.workspaceId])).id;
  const link = domain => b.post(base + '/website', { project, domain });
  assert.equal((await link('http://127.0.0.1')).statusCode, 400);
  assert.equal((await link('https://www.later.example.com/')).statusCode, 303);
  assert.equal((await link('wrong.example.com')).statusCode, 409);
  assert.equal((await one('SELECT domain FROM projects WHERE workspace_id=? AND id=?', [b.workspaceId, project])).domain, 'later.example.com');
});

test('trade stage labels keep the Field journey even for domains containing homes and preserve an existing board', async () => {
  config.contractorOnboarding = true;
  const cases = [
    ['property_maintenance', 'Walkthrough', 'Facility walkthrough'],
    ['interior_remodel', 'Site measure', 'Remodel walkthrough'],
    ['hvac', 'Diagnostic visit', 'Equipment intake'],
    ['plumbing', 'Service visit', 'Plumbing intake'],
  ];
  for (const [trade, stage, list] of cases) {
    const b = await business('trade-' + trade);
    const project = await begin(b, { ...start, trade, domain:'examplehomes.com' });
    const page = await b.get(base + '?project=' + project);
    assert.ok(page.body.includes(list));
    const row = await one(`SELECT p.book, s.name FROM crm_pipelines p JOIN crm_stages s ON s.workspace_id=p.workspace_id
      AND s.pipeline_id=p.id WHERE p.workspace_id=? AND p.project_id=? AND p.is_default=1 AND s.journey_step='visit_scheduled'`,
      [b.workspaceId, project]);
    assert.equal(row?.book, 'roofing');
    assert.equal(row?.name, stage);
  }
  const owner = await business('custom-stage');
  const { tx } = await import('../src/crm/store.js');
  const { journeyPipelineIn } = await import('../src/journey-sync.js');
  const project = (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?, 'Custom', 'example.com')", [owner.workspaceId])).insertId;
  const pipe = await tx(db => journeyPipelineIn(db, { ...owner, projectId:project }));
  const ids = [owner.workspaceId, pipe.id];
  await q("UPDATE crm_stages SET name='My visit' WHERE workspace_id=? AND pipeline_id=? AND journey_step='visit_scheduled'", ids);
  await begin(owner, { ...start, project });
  assert.equal((await one("SELECT name FROM crm_stages WHERE workspace_id=? AND pipeline_id=? AND journey_step='visit_scheduled'", ids)).name, 'My visit');
});
