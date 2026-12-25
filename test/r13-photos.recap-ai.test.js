// test/r13-photos.recap-ai.test.js — round 13, track 6 (CC #77): the optional Daily Recap AI paragraph.
// Run on the Feed (a POST with the estimated cost shown first) or the owner's per-project opt-in with a monthly cap,
// used by the daily recap job only when the email will go out. One paragraph per project and day (a second Run is free),
// zero AI calls on GET, jobs.edit to run, never for (or shown to) an assigned-only login, owner-only opt-in, and the
// email's recipients/sending are unchanged (the saved paragraph is added to the body). Stubbed Anthropic and mailer.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
process.env.AI_INPUT_USD_PER_MILLION = '3';
process.env.AI_OUTPUT_USD_PER_MILLION = '15';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');
const photos = await import('../src/field/photos.js');
const recap = await import('../src/field/photo-recap-email.js');
const jobs = await import('../src/jobs.js');

const calls = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  if (String(url).startsWith('https://api.anthropic.com/')) {
    calls.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ model: 'claude-fable-5-1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Two jobs moved: tear-off started on one, the other is waiting on materials.' }], usage: { input_tokens: 800, output_tokens: 60 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return realFetch(url, init);
};
const sent = [];
recap.recapJobDeps.mailer = { isConfigured: () => true, sendMail: async (m) => { sent.push(m); return { sent: true }; } };

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { globalThis.fetch = realFetch; delete recap.recapJobDeps.mailer; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); calls.length = 0; sent.length = 0; });

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const browser = (userId, workspaceId) => createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
const DAY = '2026-10-04';
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS recap' });
  await q("UPDATE workspaces SET plan='internal' WHERE id=?", [workspaceId]);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'recap.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const job = await field.createJobTx(scope, { customer_name: 'Zinnia Zelda' });
  const photo = await photos.insertPhoto(scope, { client_uuid: crypto.randomUUID(), job_id: job.id, stage: 'during', thumb: JPEG, caption: 'Tear-off at the ridge, quoted $9,900' });
  await q('UPDATE field_photos SET created_at=?, taken_at=? WHERE id=?', [`${DAY} 16:00:00`, `${DAY} 16:00:00`, photo.id]);
  return { scope, pid: p.insertId, job, b: browser(userId, workspaceId) };
}
async function member(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.scope.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return { userId: r.insertId, b: browser(r.insertId, t.scope.workspaceId) };
}

test('Feed GET shows the Run button and cost; no model call', async () => {
  const t = await tenant();
  const r = await t.b.get(`/field/feed?project=${t.pid}&day=${DAY}`);
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(r.body.includes('Write AI summary'));
  assert.match(r.body, /Estimated cost: up to \$0\.\d+/);
  assert.equal(calls.length, 0);
});

test('Run writes one paragraph for the day; a second Run is served from the table at no cost', async () => {
  const t = await tenant();
  const r = await t.b.post('/field/feed', { project: String(t.pid), action: 'recap-ai', day: DAY });
  assert.equal(r.statusCode, 200, r.body);
  assert.match(r.body, new RegExp(`AI summary for ${DAY} written\\. Cost \\$0\\.\\d+`));
  assert.ok(r.body.includes('Two jobs moved'));
  assert.equal(calls.length, 1);
  assert.ok(JSON.stringify(calls[0]).includes('Tear-off at the ridge'), 'written from the day\'s captions');
  const row = await one('SELECT * FROM field_recap_ai WHERE project_id=?', [t.pid]);
  assert.equal(row.trigger_kind, 'run'); assert.ok(Number(row.cost_usd) > 0);
  const r2 = await t.b.post('/field/feed', { project: String(t.pid), action: 'recap-ai', day: DAY });
  assert.match(r2.body, /already written; no new cost/);
  assert.equal(calls.length, 1);
  // a day with nothing on it makes no call
  const r3 = await t.b.post('/field/feed', { project: String(t.pid), action: 'recap-ai', day: '2026-01-02' });
  assert.match(r3.body, /nothing to summarize/);
  assert.equal(calls.length, 1);
  // the saved paragraph is added to that day's recap email body (sending itself is unchanged)
  const built = await recap.buildRecap({ workspaceId: t.scope.workspaceId, projectId: t.pid }, { date: '2026-10-05' });
  assert.ok(built.text.includes('Summary (AI, check before acting): Two jobs moved'));
  assert.ok(built.html.includes('Two jobs moved'));
});

test('who may run or see it: crew 403, assigned-only 403 and hidden, opt-in owner-only', async () => {
  const t = await tenant();
  const crew = await member(t, 'crew@example.com', ['jobs.view']);
  assert.equal((await crew.b.post('/field/feed', { project: String(t.pid), action: 'recap-ai', day: DAY })).statusCode, 403);
  const lead = await member(t, 'lead@example.com', ['jobs.view', 'jobs.edit', 'jobs.assigned_only']);
  assert.equal((await lead.b.post('/field/feed', { project: String(t.pid), action: 'recap-ai', day: DAY })).statusCode, 403);
  await t.b.post('/field/feed', { project: String(t.pid), action: 'recap-ai', day: DAY });
  const leadPage = await lead.b.get(`/field/feed?project=${t.pid}&day=${DAY}`);
  assert.ok(!leadPage.body.includes('Two jobs moved') && !leadPage.body.includes('Daily recap: AI summary'), 'not shown to an assigned-only login');
  const admin = await member(t, 'office@example.com', ['jobs.view', 'jobs.edit', 'money.view', 'admin']);
  assert.equal((await admin.b.post('/field/feed', { project: String(t.pid), action: 'recap-ai-optin', on: '1', cap_usd: '3' })).statusCode, 403, 'opt-in is owner-only');
  assert.equal(calls.length, 1);
});

test('opt-in: the daily job writes the paragraph within the monthly cap, then emails; over the cap it skips', async () => {
  const t = await tenant();
  const on = await t.b.post('/field/feed', { project: String(t.pid), action: 'recap-ai-optin', on: '1', cap_usd: '1.50' });
  assert.match(on.body, /Automatic AI recap on, capped at \$1\.50 a month/);
  const s = await one('SELECT settings FROM projects WHERE id=?', [t.pid]);
  const settings = typeof s.settings === 'string' ? JSON.parse(s.settings) : s.settings;
  assert.deepEqual(settings.field.recap_ai, { on: true, cap_usd: 1.5 });
  settings['field.recap_email'] = 'owner@example.com';
  await q('UPDATE projects SET settings=? WHERE id=?', [JSON.stringify(settings), t.pid]);
  await jobs.enqueue('field/photo-recap-daily', { key: 'k1', projectId: t.pid, date: '2026-10-05' }, { workspaceId: t.scope.workspaceId });
  await jobs.tick({ budgetMs: 5000, limit: 5 });
  assert.equal(calls.length, 1, 'opted in: one paragraph written by the job');
  assert.equal((await one('SELECT trigger_kind FROM field_recap_ai WHERE project_id=?', [t.pid])).trigger_kind, 'auto');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, ['owner@example.com'], 'recipients unchanged');
  assert.ok(sent[0].text.includes('Two jobs moved'));
  // over the cap: the next day is skipped
  // The cap counts rows dated in the real current month (recapAiMonthSpend), so the spent row must sit in it; a fixed date went red on 2026-11-01.
  await q('UPDATE field_recap_ai SET cost_usd=1.49, day=? WHERE project_id=?', [new Date().toISOString().slice(0, 8) + '01', t.pid]);
  const p2 = await photos.insertPhoto(t.scope, { client_uuid: crypto.randomUUID(), job_id: t.job.id, stage: 'after', thumb: JPEG });
  await q('UPDATE field_photos SET created_at=?, taken_at=? WHERE id=?', ['2026-10-05 16:00:00', '2026-10-05 16:00:00', p2.id]);
  const skipped = await recap.runRecapAi({ workspaceId: t.scope.workspaceId, projectId: t.pid }, { day: '2026-10-05', trigger: 'auto' });
  assert.equal(skipped.state, 'skipped'); assert.equal(skipped.reason, 'cap');
  assert.equal(calls.length, 1);
});
