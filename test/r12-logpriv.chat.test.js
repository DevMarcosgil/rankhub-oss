// r12 track 1, BQ-39 (2026-10-06): Field chat answers questions over job data ("what's left on 26-01-A", "show the after
// photos") with read-only tools (job_details, find_photos). Same masks as every other read: no money.view = masked
// amounts (in what the model is sent AND in the reply), per-rep commission lines redacted (log-privacy), assigned-only
// logins answered only about their own jobs. Also: the contact feed honours assigned-only (r12 log privacy). The
// model is stubbed at the HTTP layer; every request body is recorded. Fake fixtures only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
process.env.AI_INPUT_USD_PER_MILLION = '3';
process.env.AI_OUTPUT_USD_PER_MILLION = '15';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const field = await import('../src/field/store.js');
const bc = await import('../src/field/budget-commissions.js');
const photos = await import('../src/field/photos.js');
const cx = await import('../src/crm/contacts-extra.js');

const realFetch = globalThis.fetch;
let script = []; let calls = [];
globalThis.fetch = async (url, opts = {}) => {
  if (!String(url).startsWith('https://api.anthropic.com/')) return realFetch(url, opts);
  const body = JSON.parse(opts.body);
  calls.push(body);
  const next = script.shift();
  if (!next) throw new Error('stub: no scripted reply left');
  const content = typeof next === 'function' ? next(body) : next;
  return new Response(JSON.stringify({ id: `msg_${calls.length}`, model: body.model, stop_reason: content.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn', content, usage: { input_tokens: 500, output_tokens: 80 } }), { status: 200, headers: { 'content-type': 'application/json' } });
};
const use = (name, input) => ({ type: 'tool_use', id: `tu_${crypto.randomUUID().slice(0, 8)}`, name, input });
const say = text => [{ type: 'text', text }];
// The last tool_result the model was sent (parsed when it is JSON).
const lastResult = () => {
  const msgs = calls[calls.length - 1].messages; const last = msgs[msgs.length - 1];
  const r = (last.content || []).filter(b => b.type === 'tool_result').pop();
  try { return { ...r, data: JSON.parse(r.content) }; } catch { return { ...r, data: null }; }
};

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { globalThis.fetch = realFetch; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); script = []; calls = []; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const ask = async (text) => { const r = await b.post(`/field/chat?format=json&project=${projectId}`, { action: 'ask', run: '1', text }); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  return { b, userId, ask, scope: { workspaceId, projectId, userId } };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS chat qa' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'chatqa.example']);
  return { workspaceId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
async function member(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return client(r.insertId, t.workspaceId, t.projectId);
}
async function crewMember(t, email) {
  await team.seedDefaultRoles(t.scope);
  const crew = (await team.listRoles(t.scope)).find(r => r.name === 'Crew');
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'Casey Crew', 'member']);
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: crew.id });
  return client(r.insertId, t.workspaceId, t.projectId);
}
const codeOf = async id => (await one('SELECT job_code FROM field_jobs WHERE id=?', [id])).job_code;
// A job with a price, a payment, a checklist (one item done, two open) and after/before photos.
async function richJob(t, name = 'Cy Cedar') {
  const job = await field.createJobTx(t.scope, { customer_name: name, price: '12,345', status: 'Sold', address: '1 Elm St' });
  await field.addCost(t.scope, { job_id: job.id, revenue: '2,000' });
  const list = await field.addChecklistToJob(t.scope, { job_id: job.id, name: 'Tear-off' });
  const done = await field.addChecklistItem(t.scope, { checklist_id: list.id, text: 'Dumpster dropped' });
  await field.addChecklistItem(t.scope, { checklist_id: list.id, text: 'Ice and water shield' });
  await field.addChecklistItem(t.scope, { checklist_id: list.id, text: 'Ridge vent' });
  await q('UPDATE field_checklist_items SET done=1 WHERE id=?', [done.id]);
  for (const [stage, caption] of [['after', 'new ridge'], ['after', 'gutter line'], ['before', 'old shingles']]) await photos.insertPhoto(t.scope, { client_uuid: crypto.randomUUID(), job_id: job.id, stage, caption });
  return { ...job, code: await codeOf(job.id) };
}

test('BQ-39: "what\'s left" and "show the after photos" are answered read-only from job data', async () => {
  const t = await tenant();
  const job = await richJob(t);
  const before = { log: Number((await one('SELECT COUNT(*) AS n FROM field_log')).n), props: Number((await one('SELECT COUNT(*) AS n FROM field_chat_proposals')).n) };
  script = [[use('find_jobs', { query: job.code })], [use('job_details', { job_id: job.id })], say('Two items left: Ice and water shield, Ridge vent.')];
  const r1 = await t.ask(`what's left on ${job.code}`);
  const d = lastResult().data;
  assert.ok(d && d.whats_left, `job_details answered: ${JSON.stringify(lastResult()).slice(0, 300)}`);
  assert.equal(d.whats_left.open_items, 2);
  assert.deepEqual(d.whats_left.checklists[0].open_items, ['Ice and water shield', 'Ridge vent']);
  assert.equal(d.whats_left.checklists[0].progress, '1/3');
  assert.equal(d.money.price, '$12,345.00', 'the owner sees the price');
  assert.equal(d.photos_by_stage.after, 2);
  assert.match(r1.result.reply, /Ridge vent/);
  assert.equal(r1.result.proposals.length, 0, 'a question makes no card');

  script = [[use('find_photos', { job_id: job.id, stage: 'after' })], say('Here are the after photos.')];
  const r2 = await t.ask(`show the after photos on ${job.code}`);
  const p = lastResult().data;
  assert.equal(p.photos.length, 2);
  assert.ok(p.photos.every(x => x.stage === 'after' && /^\/field\/photo\?project=\d+&id=\d+$/.test(x.link)));
  assert.equal(r2.result.photos.length, 2, 'the answer carries the photo links for the page');
  // Read only: no Job Log line, no card.
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_log')).n), before.log);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_chat_proposals')).n), before.props);
});

test('BQ-39: a role without money.view asking a money question gets masked amounts, in the data and in the reply', async () => {
  const t = await tenant();
  const job = await richJob(t);
  await field.addNote(t.scope, { job_id: job.id, said: 'Customer paid $2,000.00 by check' });
  const viewer = await member(t, 'viewer@example.com', ['jobs.view', 'documents.view']);
  // The stub "model" repeats a figure it never received, to prove the reply is masked too.
  script = [[use('find_jobs', { query: job.code })], [use('job_details', { job_id: job.id })], say('The price is $12,345.00 and $2,000.00 came in.')];
  const r = await viewer.ask(`how much is left to collect on ${job.code}`);
  const d = lastResult().data;
  assert.ok(d && d.money, 'job_details answered');
  assert.deepEqual(Object.values(d.money), Array(4).fill('hidden for this role'));
  const sent = JSON.stringify(calls);
  assert.doesNotMatch(sent, /12,345|2,000\.00/, 'no amount reaches the model');
  assert.match(sent, /\$\*\*\*/, 'the masked log line is there');
  assert.doesNotMatch(r.result.reply, /12,345|2,000/);
  assert.match(r.result.reply, /\$\*\*\*/);
});

test('BQ-39: commission lines in job_details are redacted per rep', async () => {
  const t = await tenant();
  const sales = ['jobs.view', 'jobs.edit', 'money.view', 'documents.view'];
  const a = await member(t, 'rep-a@example.com', sales);
  const b = await member(t, 'rep-b@example.com', sales);
  const wa = await field.createWorker(t.scope, { name: 'Ava Aster', user_id: a.userId });
  const wb = await field.createWorker(t.scope, { name: 'Bo Birch', user_id: b.userId });
  const job = await richJob(t);
  const p10 = await bc.createPlan(t.scope, { name: 'Ten', basis: 'revenue', rate_pct: '10' });
  const p7 = await bc.createPlan(t.scope, { name: 'Seven', basis: 'revenue', rate_pct: '7' });
  await bc.computeForJob(t.scope, { job_id: job.id, plan_id: p10.id, worker_id: wa.id });
  await bc.computeForJob(t.scope, { job_id: job.id, plan_id: p7.id, worker_id: wb.id });
  script = [[use('job_details', { job_id: job.id })], say('Done.')];
  await b.ask(`what is my commission on ${job.code}`);
  const sent = JSON.stringify(calls);
  assert.doesNotMatch(sent, /1,234\.50/, 'rep A\'s amount never reaches the model');
  assert.match(sent, /864\.15/, 'rep B\'s own amount does');
  assert.match(sent, /Commission for Ava Aster: amount hidden/);
});

test('BQ-39: an assigned-only Crew login is answered about its own job and refused about another', async () => {
  const t = await tenant();
  const mine = await richJob(t, 'Mia Maple');
  const other = await richJob(t, 'Oscar Oak');
  const crew = await crewMember(t, 'crew@example.com');
  await team.assign(t.scope, { job_id: mine.id, user_id: crew.userId, role_label: 'crew' });
  script = [[use('job_details', { job_id: mine.id })], say('ok')];
  await crew.ask(`what's left on ${mine.code}`);
  assert.equal(lastResult().data?.whats_left?.open_items, 2, 'its own job is answered');
  calls = [];
  script = [[use('find_jobs', { query: 'Oscar' }), use('job_details', { job_id: other.id }), use('find_photos', { job_id: other.id })], say('I cannot see that job.')];
  const r = await crew.ask(`what's left on ${other.code}`);
  const results = calls[calls.length - 1].messages.at(-1).content.filter(x => x.type === 'tool_result');
  assert.equal(results.length, 3);
  assert.deepEqual(JSON.parse(results[0].content).jobs, [], 'find_jobs does not list the other job');
  assert.ok(results[1].is_error && /Job not found/.test(results[1].content), 'job_details refuses like a missing job');
  assert.ok(results[2].is_error && /Job not found/.test(results[2].content), 'find_photos refuses like a missing job');
  assert.doesNotMatch(JSON.stringify(calls), /Oscar Oak|gutter line|Ice and water/, 'nothing of the other job reaches the model');
  assert.equal(r.result.proposals.length, 0);
});

test('r12 log privacy: the contact feed honours assigned-only (no Job Log lines of a job the login cannot see)', async () => {
  const t = await tenant();
  const job = await richJob(t, 'Pia Pine');
  await field.addNote(t.scope, { job_id: job.id, said: 'Gate code 4321 for the side yard' });
  const contactId = Number((await one('SELECT contact_id FROM field_jobs WHERE id=?', [job.id])).contact_id);
  const crew = await crewMember(t, 'crew2@example.com');
  const feed = await cx.contactFeed(crew.scope, contactId);
  assert.equal(feed.filter(i => i.kind === 'job').length, 0, 'an unassigned job\'s log stays hidden');
  await team.assign(t.scope, { job_id: job.id, user_id: crew.userId, role_label: 'crew' });
  const crew2 = client(crew.userId, t.workspaceId, t.projectId); // fresh scope (job visibility is memoised per scope)
  assert.ok((await cx.contactFeed(crew2.scope, contactId)).some(i => /Gate code 4321/.test(i.text)), 'once assigned, the lines show');
});
