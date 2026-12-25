// Roofr L5 RX-w1-43: Compose from the job. Real database, real app. Needs the test database (npm test provides it); not run on the
// laptop. Fixture names are fake. The send path is the CRM inbox's own: these tests check the job-side gate, the link to the job
// and that nothing new can send.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const team = await import('../src/field/team.js');

let app; let seq = 0;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const cookie = (userId, workspaceId) => `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}`;
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = Number(p.insertId);
  const b = createBrowser(app, { cookie: cookie(userId, workspaceId) });
  const must = async (tool, payload) => { const r = await b.post(`/crm/${tool}?format=json&project=${projectId}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const open = (payload, client = b) => client.post(`/crm/conversations?format=json&project=${projectId}`, { action: 'open', ...payload });
  const jobJson = async (jobId, extra = '', client = b) => client.get(`/field/job?project=${projectId}&job=${jobId}&format=json${extra}`);
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, must, open, jobJson };
}
async function user(t, role, permissions) {
  seq += 1;
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `c${seq}@example.com`, hashPassword('longenough123'), `User ${seq}`, role]);
  if (permissions) {
    const r = await team.createRole(t.scope, { name: `Role ${seq}`, permissions });
    await team.setUserRole(t.scope, { user_id: u.insertId, role_id: r.id });
  }
  return { id: Number(u.insertId), b: createBrowser(app, { cookie: cookie(u.insertId, t.workspaceId) }) };
}
const contact = (t, name) => t.must('contacts', { action: 'create', name, email: `${name.toLowerCase().replace(/\W+/g, '')}@example.com`, phone: '(859) 555-0123' }).then((c) => Number(c.id));
async function job(t, code, contactId) {
  const r = await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, contact_id) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, code, contactId ?? null]);
  return Number(r.insertId);
}
async function withTexting(on, fn) { const was = config.crm.twilioEnabled; config.crm.twilioEnabled = on; try { return await fn(); } finally { config.crm.twilioEnabled = was; } }
const compose = async (t, jobId, kind = '', client) => { const r = await t.jobJson(jobId, `&tab=inbox${kind ? `&compose=${kind}` : ''}`, client); assert.equal(r.statusCode, 200, r.body); return r.json().extra; };
const conversations = async () => Number((await one('SELECT COUNT(*) AS n FROM crm_conversations')).n);

test('menu: email choices always, text choices only with texting set up; the New menu follows', async () => {
  const t = await tenant('menu@example.com');
  const j = await job(t, 'J-1', await contact(t, 'Menu Mia'));
  await withTexting(false, async () => {
    const e = await compose(t, j);
    assert.deepEqual(e.job_compose.menu.map((m) => m.key), ['email', 'email_template', 'note']);
    assert.deepEqual(e.new_menu.filter((m) => ['email', 'text'].includes(m.key)).map((m) => m.key), ['email']);
    assert.equal((await compose(t, j, 'text')).job_compose.kind, '', 'a text choice is ignored while texting is off');
    assert.ok(!/Text from/.test((await t.b.get(`/field/job?project=${t.projectId}&job=${j}&tab=inbox`)).body));
  });
  await withTexting(true, async () => {
    const e = await compose(t, j, 'text_template');
    assert.deepEqual(e.job_compose.menu.map((m) => m.key), ['email', 'email_template', 'text', 'text_template', 'note']);
    assert.deepEqual(e.new_menu.filter((m) => ['email', 'text'].includes(m.key)).map((m) => m.key), ['email', 'text']);
    assert.equal(e.job_compose.kind, 'text_template');
    assert.deepEqual(e.job_compose.contacts.map((c) => c.name), ['Menu Mia']);
  });
});

test('a compose through the existing open action is linked to the job and shows on the job Inbox', async () => {
  const t = await tenant('link@example.com');
  const cid = await contact(t, 'Link Lou');
  const j = await job(t, 'J-2', cid);
  const r = await t.open({ contact_id: cid, channel: 'email', job: j });
  assert.equal(r.statusCode, 200, r.body);
  const conv = Number(r.json().result.id);
  await t.must('conversations', { action: 'draft', conversation_id: conv, subject: 'Your roof', body: 'Hello from the job' });
  const panel = (await compose(t, j)).job_inbox;
  assert.deepEqual(panel.rows.map((x) => x.id), [conv]);
  assert.equal(panel.rows[0].contact_name, 'Link Lou');
  const draft = await one("SELECT id FROM crm_messages WHERE conversation_id=? AND direction='outbound'", [conv]);
  const sent = await t.must('conversations', { action: 'send', conversation_id: conv, message_id: draft.id });
  assert.ok(['blocked', 'queued', 'sent'].includes(sent.status), 'the existing guarded send decides, not the job page');
  const html = (await t.b.get(`/crm/conversations?project=${t.projectId}&c=${conv}&job=${j}&tpl=1`)).body;
  assert.match(html, /Back to the job/); assert.match(html, new RegExp(`name="job" value="${j}"`));
  assert.match(html, new RegExp(`href="/field/job\\?project=${t.projectId}&amp;job=${j}&amp;tab=inbox"`));
});

test('a contact that is not on the job, or is in another project or workspace, is refused and nothing is opened', async () => {
  const t = await tenant('guard@example.com');
  const onJob = await contact(t, 'On Job Olive'); const stranger = await contact(t, 'Stranger Sam');
  const j = await job(t, 'J-3', onJob);
  const other = await tenant('guard-other@example.com');
  const foreign = await contact(other, 'Foreign Fay');
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Brand 2', 'guard2.example']);
  const sibling = Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [t.workspaceId, Number(p2.insertId), 'Sibling Sid', 'sid@example.com'])).insertId);
  const before = await conversations();
  for (const cid of [stranger, foreign, sibling, 0, 'abc']) {
    const r = await t.open({ contact_id: cid, channel: 'email', job: j });
    assert.equal(r.statusCode, 404, `contact ${cid}: ${r.body}`);
  }
  assert.equal((await t.open({ contact_id: onJob, channel: 'email', job: 999999 })).statusCode, 404, 'a job that does not exist');
  assert.equal((await other.open({ contact_id: foreign, channel: 'email', job: j })).statusCode, 404, 'a job of another workspace');
  assert.equal((await t.open({ contact_id: onJob, channel: 'email', job: 'abc' })).statusCode, 400);
  assert.equal((await t.open({ contact_id: onJob, channel: 'chat', job: j })).statusCode, 400, 'only email or text from a job');
  assert.equal(await conversations(), before, 'nothing was opened');
  assert.equal((await t.open({ contact_id: onJob, channel: 'email', job: j })).statusCode, 200);
});

test('a job extra contact can be messaged; a text is refused while texting is off', async () => {
  const t = await tenant('extra@example.com');
  const cust = await contact(t, 'Cust Cy'); const adj = await contact(t, 'Adjuster Ada');
  const j = await job(t, 'J-4', cust);
  await q('INSERT INTO field_job_contacts (workspace_id, project_id, job_id, contact_id, label) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, j, adj, 'Adjuster']);
  await withTexting(false, async () => {
    assert.equal((await t.open({ contact_id: adj, channel: 'email', job: j })).statusCode, 200);
    const r = await t.open({ contact_id: adj, channel: 'sms', job: j });
    assert.equal(r.statusCode, 409, r.body); assert.match(r.body, /Texting is not configured/);
  });
  await withTexting(true, async () => {
    assert.equal((await t.open({ contact_id: cust, channel: 'sms', job: j })).statusCode, 200);
    assert.deepEqual((await compose(t, j, 'email')).job_compose.contacts.map((c) => c.name), ['Adjuster Ada', 'Cust Cy']);
  });
});

test('a viewer sees no compose choice and the server refuses the open', async () => {
  const t = await tenant('viewer@example.com');
  const cid = await contact(t, 'View Vic');
  const j = await job(t, 'J-5', cid);
  const viewer = await user(t, 'viewer');
  await withTexting(true, async () => {
    const e = await compose(t, j, 'email', viewer.b);
    assert.equal(e.job_compose.can_send, false); assert.deepEqual(e.job_compose.menu, []); assert.equal(e.job_compose.kind, ''); assert.deepEqual(e.job_compose.contacts, []);
    assert.ok(!e.new_menu.some((m) => ['email', 'text'].includes(m.key)));
    const html = (await viewer.b.get(`/field/job?project=${t.projectId}&job=${j}&tab=inbox&compose=email`)).body;
    assert.ok(!/id="job-compose"/.test(html), 'no compose UI for a viewer (the older jn107 "Email from this job" form is separate and the server refuses it)');
  });
  const before = await conversations();
  const r = await t.open({ contact_id: cid, channel: 'email', job: j }, viewer.b);
  assert.ok(r.statusCode === 403 || r.statusCode === 401, `${r.statusCode}: ${r.body}`);
  assert.equal(await conversations(), before);
});

test('a login limited to its own contacts cannot compose to a contact that is not theirs', async () => {
  const t = await tenant('own@example.com');
  const cid = await contact(t, 'Own Otto');
  const j = await job(t, 'J-6', cid);
  const limited = await user(t, 'member', ['jobs.view', 'crm.assigned_only']);
  const before = await conversations();
  const r = await t.open({ contact_id: cid, channel: 'email', job: j }, limited.b);
  assert.equal(r.statusCode, 404, r.body);
  assert.deepEqual((await compose(t, j, 'email', limited.b)).job_compose.contacts, []);
  assert.equal(await conversations(), before);
  await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [limited.id, cid]);
  assert.equal((await t.open({ contact_id: cid, channel: 'email', job: j }, limited.b)).statusCode, 200);
});

test('New message finds a job by address, limits recipients to that job, and saves formatted email with a plain alternative', async () => {
  const a = await tenant('composer-qa@example.com');
  const customer = await contact(a, 'River Customer'), offJob = await contact(a, 'Unrelated Contact');
  const roof = await job(a, 'ROOF-8', customer);
  await q('UPDATE field_jobs SET address=? WHERE id=?', ['29 Valley Lane', roof]);
  const base = '/crm/conversations?compose=1&project=' + a.projectId;
  const search = await a.b.get(base + '&compose_address=Valley');
  assert.match(search.body, /29 Valley Lane/);
  const selected = await a.b.get(base + '&compose_job=' + roof);
  const panel = selected.body.match(/<summary>New message<\/summary>([\s\S]*?)<\/details>/)[1];
  assert.match(panel, /River Customer/); assert.doesNotMatch(panel, /Unrelated Contact/);
  assert.equal((await a.open({job:roof, contact_id:offJob, channel:'email'})).statusCode, 404);
  const conv = await a.must('conversations', {action:'open',job:roof,contact_id:customer,channel:'email'});
  const draft = await a.must('conversations', {action:'draft',conversation_id:conv.id,body_style:'rich',body:'**Roof** *inspection* __today__ <b>tag</b>',subject:'Inspection'});
  const [saved] = await q('SELECT body, body_html, status FROM crm_messages WHERE id=?', [draft.id]);
  assert.equal(saved.status,'draft');
  assert.match(saved.body, /Roof inspection today <b>tag<\/b>/);
  assert.match(saved.body_html, /<strong>Roof<\/strong> <em>inspection<\/em> <u>today<\/u> &lt;b&gt;tag&lt;\/b&gt;/);
});
