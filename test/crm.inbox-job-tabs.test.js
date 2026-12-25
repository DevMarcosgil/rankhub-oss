// Roofr RX-w5-23: the inbox's All / Emails / Texts tabs and per-job filter (kind=, job=). Real database, real app.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { cleanKind, cleanJobId } = await import('../src/crm/inbox-job-filter.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

test('pure: kind and job parameters are whitelisted', () => {
  assert.equal(cleanKind('emails'), 'emails'); assert.equal(cleanKind('TEXTS'), 'texts');
  assert.equal(cleanKind('all'), ''); assert.equal(cleanKind('chat'), ''); assert.equal(cleanKind(undefined), '');
  assert.equal(cleanJobId('42'), '42'); assert.equal(cleanJobId('0'), ''); assert.equal(cleanJobId('4x'), ''); assert.equal(cleanJobId("1' OR 1=1"), '');
});

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (extra = '') => { const r = await b.get(url('conversations', extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, read, must };
}
async function thread(t, name, channel) {
  const c = await t.must('contacts', { action: 'create', name, email: `${name.toLowerCase().replace(/\W+/g, '')}@example.com`, phone: '(859) 555-0123' });
  const conv = await t.must('conversations', { action: 'open', contact_id: c.id, channel });
  await t.must('conversations', { action: 'log-inbound', conversation_id: conv.id, subject: 'Hi', body: 'Need a quote' });
  return { contactId: Number(c.id), convId: Number(conv.id) };
}
async function job(t, code, contactId) {
  const r = await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, contact_id) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, code, contactId ?? null]);
  return Number(r.insertId);
}
const names = (r) => r.extra.conversations.map((c) => c.contact_name).sort();

test('job filter: the primary contact and the job contacts only; other jobs and other contacts stay out', async () => {
  const t = await tenant('owner@example.com');
  const owner = await thread(t, 'Owner Olive', 'email');
  const adjuster = await thread(t, 'Adjuster Ada', 'sms');
  await thread(t, 'Stranger Sam', 'email');
  const other = await thread(t, 'Other Job Oz', 'sms');
  const j1 = await job(t, 'J-1', owner.contactId);
  await job(t, 'J-2', other.contactId);
  await q('INSERT INTO field_job_contacts (workspace_id, project_id, job_id, contact_id, label) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, j1, adjuster.contactId, 'Adjuster']);
  assert.deepEqual(names(await t.read(`&filter=all&job=${j1}`)), ['Adjuster Ada', 'Owner Olive']);
  assert.equal((await t.read('&filter=all')).extra.conversations.length, 4, 'no job param: unchanged');
  assert.equal((await t.read(`&filter=all&job=${j1}`)).extra.job, String(j1));
});

test('job filter: a job from another workspace, a missing job and garbage give nothing', async () => {
  const a = await tenant('a@example.com'); const b = await tenant('b@example.com');
  const bc = await thread(b, 'Bee Contact', 'email');
  const bJob = await job(b, 'B-1', bc.contactId);
  await thread(a, 'Ay Contact', 'email');
  assert.equal((await a.read(`&filter=all&job=${bJob}`)).extra.conversations.length, 0, 'foreign job id');
  assert.equal((await a.read('&filter=all&job=999999')).extra.conversations.length, 0, 'missing job');
  assert.equal((await a.read('&filter=all&job=abc')).extra.conversations.length, 0, 'garbage never widens the list');
  assert.equal((await b.read(`&filter=all&job=${bJob}`)).extra.conversations.length, 1);
  const picker = (await a.read('&filter=all')).extra.jobs;
  assert.equal(picker.length, 0, 'the picker lists only this workspace');
});

test('tabs: Emails and Texts filter by channel, All shows both', async () => {
  const t = await tenant('tabs@example.com');
  await thread(t, 'Mail Mia', 'email'); await thread(t, 'Text Tom', 'sms');
  assert.deepEqual(names(await t.read('&filter=all&kind=emails')), ['Mail Mia']);
  assert.deepEqual(names(await t.read('&filter=all&kind=texts')), ['Text Tom']);
  assert.equal((await t.read('&filter=all&kind=all')).extra.conversations.length, 2);
  assert.equal((await t.read('&filter=all&kind=bogus')).extra.kind, '');
});

test('tabs and job combine with the existing direction and channel filters', async () => {
  const t = await tenant('combo@example.com');
  const mail = await thread(t, 'Mail Mia', 'email'); const text = await thread(t, 'Text Tom', 'sms'); await thread(t, 'Text Other', 'sms');
  const j = await job(t, 'J-9', mail.contactId);
  await q('INSERT INTO field_job_contacts (workspace_id, project_id, job_id, contact_id) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, j, text.contactId]);
  assert.deepEqual(names(await t.read(`&filter=all&job=${j}&kind=texts`)), ['Text Tom']);
  assert.deepEqual(names(await t.read(`&filter=all&job=${j}&direction=in`)), ['Mail Mia', 'Text Tom']);
  assert.deepEqual(names(await t.read(`&filter=all&job=${j}&kind=emails&direction=out`)), []);
  assert.deepEqual(names(await t.read(`&filter=all&kind=texts&channel=sms&direction=in`)), ['Text Other', 'Text Tom']);
  assert.deepEqual(names(await t.read(`&filter=all&kind=texts&channel=email`)), [], 'a tab and a channel that disagree match nothing');
  // the page keeps the state in its links
  const html = await (async () => { const r = await t.read(`&filter=all&job=${j}&kind=texts`); return r.extra; })();
  assert.equal(html.kind, 'texts'); assert.equal(html.job, String(j));
});

test('page: the tabs and the job picker render and keep kind and job in their links', async () => {
  const t = await tenant('page@example.com');
  const mail = await thread(t, 'Mail Mia', 'email');
  const j = await job(t, 'J-7', mail.contactId);
  const b = createBrowser(app, { cookie: `rh_session=${session(t.userId, t.workspaceId)}` });
  const r = await b.get(`/crm/conversations?project=${t.projectId}&filter=all&job=${j}&kind=emails`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /aria-label="Message type"/);
  assert.match(r.body, new RegExp(`<option value="${j}" selected>J-7`));
  assert.match(r.body, new RegExp(`filter=unread[^"]*kind=emails|kind=emails[^"]*filter=unread`), 'the folder tabs keep the type');
  assert.match(r.body, new RegExp(`job=${j}`));
  assert.match(r.body, /Mail Mia/);
});
