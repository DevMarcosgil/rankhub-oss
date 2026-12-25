// r12c reviewer probes for T1 log privacy, kept as regression tests. Fake fixtures only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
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
const { prePublishQA } = await import('../src/harvest/qa.js');
const { qaContextFor } = await import('../src/harvest/qa-db.js');

const realFetch = globalThis.fetch;
let script = []; let calls = [];
globalThis.fetch = async (url, opts = {}) => {
  if (!String(url).startsWith('https://api.anthropic.com/')) return realFetch(url, opts);
  const body = JSON.parse(opts.body);
  calls.push(body);
  const next = script.shift();
  if (!next) throw new Error('stub: no scripted reply left');
  return new Response(JSON.stringify({ id: `msg_${calls.length}`, model: body.model, stop_reason: next.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn', content: next, usage: { input_tokens: 500, output_tokens: 80 } }), { status: 200, headers: { 'content-type': 'application/json' } });
};
const use = (name, input) => ({ type: 'tool_use', id: `tu_${crypto.randomUUID().slice(0, 8)}`, name, input });
const say = text => [{ type: 'text', text }];

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { globalThis.fetch = realFetch; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); script = []; calls = []; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return {
    b, userId, scope: { workspaceId, projectId, userId },
    read: async (tool, extra = '') => { const r = await b.get(`/field/${tool}?format=json&project=${projectId}${extra}`); assert.equal(r.statusCode, 200, r.body); return r.json(); },
    chat: (payload) => b.post(`/field/chat?format=json&project=${projectId}`, payload),
  };
}
async function tenant(email = 'owner@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: 'WS probe' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'probe.example']);
  return { workspaceId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
async function member(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return client(r.insertId, t.workspaceId, t.projectId);
}
const SALES = ['jobs.view', 'jobs.edit', 'money.view', 'documents.view'];

async function fixture() {
  const t = await tenant();
  const a = await member(t, 'rep-a@example.com', SALES);
  const b = await member(t, 'rep-b@example.com', SALES);
  const mgr = await member(t, 'mgr@example.com', SALES); // money.view, no money.edit, no worker row
  const office = await member(t, 'office@example.com', ['jobs.view', 'money.view', 'money.edit']);
  const wa = await field.createWorker(t.scope, { name: 'José Núñez', user_id: a.userId });
  const wb = await field.createWorker(t.scope, { name: 'Bo Birch', user_id: b.userId });
  const job = await field.createJobTx(t.scope, { customer_name: 'Cy Cedar', price: '12,345', status: 'Sold' });
  const p10 = await bc.createPlan(t.scope, { name: 'Ten', basis: 'revenue', rate_pct: '10' });
  const p7 = await bc.createPlan(t.scope, { name: 'Seven', basis: 'revenue', rate_pct: '7' });
  await bc.computeForJob(t.scope, { job_id: job.id, plan_id: p10.id, worker_id: wa.id }); // 1,234.50
  await bc.computeForJob(t.scope, { job_id: job.id, plan_id: p7.id, worker_id: wb.id }); // 864.15
  await bc.computeForJob(t.scope, { job_id: job.id, plan_id: p7.id, sales_rep: 'Free Text Fay' }).catch(() => null);
  const contactId = Number((await one('SELECT contact_id FROM field_jobs WHERE id=?', [job.id])).contact_id);
  return { t, a, b, mgr, office, wa, wb, job, contactId };
}

test('P1 multibyte rep name: live write + backfill both match; others never see the amount', async () => {
  const { t, a, b, job, wa } = await fixture();
  const ja = JSON.stringify(await a.read('job', `&job=${job.id}&tab=log`));
  assert.match(ja, /1,234\.50/, 'José sees own');
  assert.ok(!ja.includes('864.15'), 'José does not see Bo');
  const jb = JSON.stringify(await b.read('job', `&job=${job.id}&tab=log`));
  assert.ok(!jb.includes('1,234.50'), 'Bo does not see José');
  assert.match(jb, /Commission for José Núñez: amount hidden/);
  // legacy backfill for a multibyte name
  await q("UPDATE field_log SET commission_id=NULL, subject_worker_id=NULL WHERE kind='commission'");
  const MIG = path.resolve(import.meta.dirname, '..', 'migrations', '128_r12_log_privacy.sql');
  const stmts = fs.readFileSync(MIG, 'utf8').split(/;\s*(?:\r?\n|$)/).map(s => s.replace(/^\s*--.*$/gm, '').trim()).filter(s => /^UPDATE/i.test(s));
  for (const s of stmts) await q(s);
  const rows = await q("SELECT said, subject_worker_id FROM field_log WHERE kind='commission' AND job_id=?", [job.id]);
  const jose = rows.filter(r => r.said.startsWith('Commission for José Núñez'));
  assert.ok(jose.length >= 1 && jose.every(r => Number(r.subject_worker_id) === Number(wa.id)), `multibyte backfill: ${JSON.stringify(rows)}`);
  assert.ok(t.projectId);
});

test('P2 money.view manager without a worker row sees no amounts; money.edit office and owner see all', async () => {
  const { t, mgr, office, job } = await fixture();
  const jm = JSON.stringify(await mgr.read('job', `&job=${job.id}&tab=log`));
  for (const amt of ['1,234.50', '864.15']) assert.ok(!jm.includes(amt), `manager must not see ${amt}`);
  const jo = JSON.stringify(await office.read('job', `&job=${job.id}&tab=log`));
  for (const amt of ['1,234.50', '864.15']) assert.ok(jo.includes(amt), `money.edit sees ${amt}`);
  const jt = JSON.stringify(await t.read('job', `&job=${job.id}&tab=log`));
  for (const amt of ['1,234.50', '864.15']) assert.ok(jt.includes(amt), `owner sees ${amt}`);
  // Timeline tab too
  const tl = JSON.stringify(await mgr.read('job', `&job=${job.id}&tab=timeline`));
  for (const amt of ['1,234.50', '864.15']) assert.ok(!tl.includes(amt), `manager timeline must not see ${amt}`);
});

test('P3 contact feed search is not an oracle for another rep\'s amount', async () => {
  const { b, contactId } = await fixture();
  const hit = await cx.contactFeed(b.scope, contactId, { kind: 'job', search: '1,234.50' });
  const items = hit.items || hit;
  assert.ok(!JSON.stringify(items).includes('1,234.50'), 'no amount text');
  assert.equal((Array.isArray(items) ? items : []).filter(i => i.kind === 'job' && /Commission/.test(i.text)).length, 0, `search on rep A's amount finds no commission line: ${JSON.stringify(items).slice(0, 400)}`);
  const own = await cx.contactFeed(b.scope, contactId, { kind: 'job', search: '864.15' });
  assert.ok(JSON.stringify(own).includes('864.15'), 'own amount searchable');
});

test('P4 chat: find_photos on a job of another project is refused; ask without run=1 is a 400 and never calls the model', async () => {
  const t = await tenant();
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Other', 'other.example']);
  const s2 = { workspaceId: t.workspaceId, projectId: p2.insertId, userId: t.userId };
  const otherJob = await field.createJobTx(s2, { customer_name: 'Zed Zinnia', price: '9,999', status: 'Sold' });
  await photos.insertPhoto(s2, { client_uuid: crypto.randomUUID(), job_id: otherJob.id, stage: 'after', caption: 'secret ridge' });
  script = [[use('find_photos', { job_id: otherJob.id }), use('job_details', { job_id: otherJob.id })], say('not here')];
  const r = await t.chat({ action: 'ask', run: '1', text: 'show after photos' });
  assert.equal(r.statusCode, 200, r.body);
  const res = calls.at(-1).messages.at(-1).content.filter(x => x.type === 'tool_result');
  assert.ok(res[0].is_error && res[1].is_error, JSON.stringify(res));
  assert.doesNotMatch(JSON.stringify(calls), /secret ridge|Zed Zinnia/);
  assert.equal((r.json().result?.photos || []).length, 0);
  calls = []; script = [];
  const r2 = await t.chat({ action: 'ask', text: 'what is left on 26-1' });
  assert.equal(r2.statusCode, 400, r2.body);
  assert.equal(calls.length, 0, 'no paid model call without run=1');
});

const FACTS = { phones: ['555-010-0100'], licences: [{ number: '900100', kind: 'real_estate', label: 'KY real estate licence', domains: ['acmeproperty.example'] }], domains: ['acmeproperty.example', 'acmeroofing.example'], mustAppear: [] };
const gate = (text, ctx = {}) => prePublishQA({ channel: 'facebook', text, mediaUrl: 'https://x.test/a.jpg' }, { siblings: [], facts: FACTS, ...ctx });
test('P5 gate edges: realty domain shapes pass; unscoped draft naming realty domain passes; phone digits no false positive; cross-workspace project not loaded', async () => {
  for (const domain of ['https://www.acmeproperty.example/', 'acmeproperty.example']) {
    const g = gate('Licensed KY broker, license #900100. acmeproperty.example', { project: { id: 2, name: 'Acme Property Group', domain, settings: null } });
    assert.ok(!g.failing.includes('PQ-03'), `realty ${domain}: ${g.failing}`);
  }
  assert.ok(!gate('Visit acmeproperty.example. License #900100.').failing.includes('PQ-03'), 'unscoped naming realty domain');
  assert.ok(gate('KY #900100. acmeroofing.example').failing.includes('PQ-03'), 'unscoped CRR bare');
  assert.ok(!gate('Call 555-010-0100 today. acmeroofing.example').failing.includes('PQ-03'), 'phone no PQ-03');
  assert.ok(!gate('Price 296,259 sqft? no.').failing.includes('PQ-03'), 'comma-split digits no PQ-03');
  // roofing project with settings as JSON string industry=roofing on realty domain still cannot state realty licence
  const g2 = gate('License #900100', { project: { id: 3, name: 'X', domain: 'acmeproperty.example', settings: '{"industry":"roofing"}' } });
  assert.ok(g2.failing.includes('PQ-03'), 'roofing-industry project never states real_estate licence');
  // qaContextFor: project of another workspace is not loaded
  const t1 = await tenant('o1@example.com');
  const t2 = await tenant('o2@example.com');
  const ctxCross = await qaContextFor({ projectId: t2.projectId, workspaceId: t1.workspaceId });
  assert.equal(ctxCross.project, undefined, 'cross-workspace project not loaded');
  const ctxOwn = await qaContextFor({ projectId: t1.projectId, workspaceId: t1.workspaceId });
  assert.equal(Number(ctxOwn.project?.id), Number(t1.projectId));
  const ctxNone = await qaContextFor({ projectId: 0, workspaceId: t1.workspaceId });
  assert.equal(ctxNone.project, undefined);
});
