import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { createBrowser, ensureTestDb, resetTables } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
await ensureTestDb();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { q, one, closePool } = await import('../src/db.js');
const { getWizard, STEP_KEYS } = await import('../src/saas/onboarding-wizard.js');
let app;
before(async () => {
  await resetTables();
  config.contractorOnboarding = false;
  app = await buildApp({ logger: false });
});
after(async () => { await app?.close(); await closePool(); });

const client = (wid, uid) => createBrowser(app, { cookie: 'rh_session=' + signSession({ uid, wid, sv: 0, exp: Date.now() + 360000 }) });
async function office(tag, plan = 'free') {
  const owner = await createWorkspaceWithOwner({ email: tag + '@example.org', password: 'test-setup-only!', workspaceName: tag, plan });
  const browser = client(owner.workspaceId, owner.userId);
  return { ...owner, ...browser };
}
const business = { action: 'save', name: 'Demo & Co', trade: 'roofing', email: 'demo@example.org', phone: '555-0100', areas: 'North' };
async function status(promise, code) {
  const res = await promise;
  assert.equal(res.statusCode, code);
  return res;
}
async function start(b, base = '/setup', extra = {}) {
  const res = await status(b.post(base + '/business', { ...business, ...extra }), 303);
  const target = new URL(res.headers.location, 'https://example.org');
  assert.equal(target.pathname, base + '/account');
  const id = Number(target.searchParams.get('project'));
  assert.ok(id > 0);
  return id;
}
async function screen(b, path, code = 200) {
  const res = await status(b.get(path), code);
  assert.match(res.headers['cache-control'], /no-store/);
  const $ = load(res.body);
  assert.equal($('h1').length, 1);
  assert.equal($('body[data-shell="ros"]').length, path.startsWith('/ros/') ? 1 : 0);
  return $;
}

for (const base of ['/setup', '/ros/setup']) {
  test(base + ' creates one optional-site business from an empty workspace and keeps every step reachable', async () => {
    const b = await office(base === '/setup' ? 'firstclassic' : 'firstros');
    const home = load((await status(b.get('/onboarding'), 200)).body);
    assert.equal(home('a[href="' + base + '"]').length, 1);
    const page = await screen(b, base + '/business');
    assert.equal(page('form[action="' + base + '/business"]').length, 1);
    assert.doesNotMatch(page.html(), /project=(null|undefined)/);
    await status(b.post(base + '/business', { action: 'skip' }), 303);
    await status(b.post(base + '/business', { ...business, name: ' ' }), 400);
    await status(b.post(base + '/business', { ...business, domain: '127.0.0.1' }), 400);
    const id = await start(b, base);
    const projects = await q('SELECT id, name, domain, settings FROM projects WHERE workspace_id=?', [b.workspaceId]);
    assert.equal(projects.length, 1);
    assert.equal(projects[0].id, id);
    assert.equal(projects[0].name, business.name);
    assert.equal(projects[0].domain, '');
    const settings = projects[0].settings;
    assert.equal((typeof settings === 'string' ? JSON.parse(settings) : settings).rank_schedule, 'off');
    await status(b.post(base + '/business', { ...business, name: 'Stale tab' }), 409);
    const qs = '?project=' + id;
    const list = await screen(b, base + qs);
    for (const key of STEP_KEYS) {
      const url = base + '/' + key + qs;
      assert.equal(list('a[href="' + url + '"]').length >= 1, true, key);
      const $ = await screen(b, url);
      assert.equal($('form[action="' + url + '"] button[value="skip"]').length, 1);
      assert.equal($('a[href^="/onboarding/contractor"],a[href^="/field/"],a[href^="/crm/"]').filter((i, e) => $(e).closest('.setup-wizard').length > 0).length, 0);
    }
    // Day 1 follow-up (Dec 20, 2026): the first_job step branches on whether the
    // project already has a job. Zero jobs -> the inline creation form; a job on
    // the board -> the confirm state. Both branches pinned here, both shells.
    const fjForm = await screen(b, base + '/first_job' + qs);
    assert.equal(fjForm('input[name="customer_name"]').length, 1, 'zero-job tenant gets the inline creation form');
    assert.doesNotMatch(fjForm.html(), /A job is on the board/, 'zero-job tenant does not get the confirm state');
    const post = (key, data) => b.post(base + '/' + key + qs, { project: id, action: 'save', ...data });
    await status(post('first_job', {}), 400);
    await status(post('first_job', { customer_name: 'First Customer', job_title: 'Roof repair' }), 303);
    assert.equal(Number((await one('SELECT COUNT(*) n FROM field_jobs WHERE workspace_id=? AND project_id=?', [b.workspaceId, id])).n), 1);
    const fjDone = await screen(b, base + '/first_job' + qs);
    assert.match(fjDone.html(), /A job is on the board/, 'existing-job tenant gets the confirm state');
    assert.equal(fjDone('input[name="customer_name"]').length, 0, 'existing-job tenant gets no creation form');
    assert.ok(Number((await one('SELECT COUNT(*) n FROM onboarding_wizard_events WHERE workspace_id=? AND project_id=?', [b.workspaceId, id])).n) > 0);
    for (const key of STEP_KEYS.slice(1)) await status(post(key, { action: 'skip' }), 303);
    const state = await getWizard({ workspaceId: b.workspaceId, projectId: id });
    assert.equal(state.steps.business.data.email, business.email);
    assert.equal(state.steps.business.status, 'done');
    assert.ok(state.completed_at);
    assert.equal((await status(b.post(base + '/dismiss', { project: id }), 303)).headers.location.includes(qs), true);
  });
}

test('both shells restore edits and validation errors, and concurrent updates keep other steps intact', async () => {
  const b = await office('saved');
  const id = await start(b, '/setup', { domain: 'https://www.example.org/test' });
  const qs = '?project=' + id;
  const save = (path, data) => b.post(path + qs, { project: id, action: 'save', ...data });
  await Promise.all([
    status(save('/setup/services', { services: 'Metal\nShingles', greeting: 'Hello' }), 303),
    status(save('/ros/setup/money', { invoice_note: 'Due on receipt', pay_card: '1', pay_cash: '1' }), 303),
  ]);
  for (const base of ['/setup', '/ros/setup']) {
    const org = await screen(b, base + '/business' + qs);
    assert.equal(org('[name="phone"]').val(), business.phone);
    assert.equal(org('[name="email"]').val(), business.email);
    assert.equal(org('[name="trade"]:checked').val(), 'roofing');
    assert.equal(org('[name="domain"]').val(), 'example.org');
    const invalid = await status(save(base + '/business', { ...business, name:'A & B', email:'bad' }), 400);
    const $ = load(invalid.body);
    assert.equal($('[name="name"]').val(), 'A & B');
    assert.match($('[role="alert"]').text(), /email/);
    const services = await screen(b, base + '/services' + qs);
    assert.equal(services('[name="services"]').val(), 'Metal\nShingles');
    const money = await screen(b, base + '/money' + qs);
    assert.equal(money('[name="pay_card"]:checked,[name="pay_cash"]:checked').length, 2);
    assert.equal(money('[name="invoice_note"]').val(), 'Due on receipt');
    await status(save(base + '/services', { action: 'skip' }), 303);
  }
  assert.equal((await getWizard({ workspaceId: b.workspaceId, projectId: id })).steps.services.data.greeting, 'Hello');
});

test('invalid project scope never falls back, and first business creation is serialized', async () => {
  const a = await office('a-office');
  const b = await office('b-office');
  const foreign = await start(b);
  const results = await Promise.all(['/setup','/ros/setup'].map(base => a.post(base + '/business', business)));
  assert.deepEqual(results.map(r => r.statusCode).sort(), [303,409]);
  const [{ id }] = await q('SELECT id FROM projects WHERE workspace_id=?', [a.workspaceId]);
  const attempt = { ...business, name: 'Must not replace' };
  for (const base of ['/setup', '/ros/setup']) {
    await status(a.get(base + '?project=' + foreign), 404);
    await status(a.post(base + '/business?project=' + foreign, { ...attempt, project: foreign }), 404);
    // The global ROS project guard can reject the foreign body before the form mismatch check.
    assert.ok([400,404].includes((await a.post(base + '/business?project=' + id, { ...attempt, project: foreign })).statusCode));
    await status(a.post(base + '/dismiss', { project: foreign }), 404);
    await status(a.post(base + '/business', { ...attempt, project: id, action: 'typo' }), 400);
    await status(a.get(base + '?project=0'), 400);
  }
  const rows = await q('SELECT name FROM projects WHERE workspace_id=?', [a.workspaceId]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, business.name);
});

test('team drafts do not send invitations, and an admin cannot grant admin access through setup', async () => {
  const b = await office('roles', 'internal');
  const id = await start(b);
  const invite = { action:'save', emails:'new@example.org, NEW@example.org', role:'member', project:id };
  await status(b.post('/setup/team', invite), 303);
  const $ = await screen(b, '/ros/setup/team?project=' + id);
  assert.equal($('[name="emails"]').val(), 'new@example.org');
  for (const role of ['member','admin']) {
    const user = await q('INSERT INTO users(workspace_id,email,role,password_hash) VALUES (?,?,?,?)', [b.workspaceId, role + '@example.org', role, 'disabled']);
    const c = client(b.workspaceId, user.insertId);
    if (role === 'member') await status(c.get('/setup?project=' + id), 403);
    await status(c.post('/ros/setup/team', { ...invite, role:'admin', send_invites:'yes' }), 403);
  }
  assert.equal(Number((await one('SELECT COUNT(*) n FROM workspace_invitations WHERE workspace_id=?', [b.workspaceId])).n),0);
});

test('stale saves cannot rewrite another tab and explicit invite delivery shows an outcome without retrying it', async () => {
  const b = await office('two-tabs', 'internal');
  const id = await start(b);
  const qs = '?project=' + id;
  const path = '/setup/team' + qs;
  const other = '/ros/setup/team' + qs;
  const post = (where, changes) => b.post(where, { action:'save', project:id, revision:'pending', ...changes });
  await status(post(path, { role:'viewer' }), 303);
  const page = await screen(b, other);
  assert.equal(page('input[name="role"]:checked').val(), 'viewer');
  await status(post(path, { emails:'two-tabs@example.org', role:'member', send_invites:'yes' }), 409);
  const revision = page('input[name="revision"]').val();
  const explicit = { revision, emails:'two-tabs@example.org', role:'viewer', send_invites:'yes' };
  const sent = await status(post(other, explicit), 303);
  assert.equal(sent.headers.location, other + '&saved=1#delivery');
  const result = await screen(b, path);
  assert.match(result('#delivery').text(), /already have a login/);
  assert.equal(result('[name="send_invites"]:checked').length, 0);
  await status(post(other, explicit), 409);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM workspace_invitations WHERE workspace_id=?', [b.workspaceId])).n), 0);
});
