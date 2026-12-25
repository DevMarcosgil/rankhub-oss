// r12 track 1 (log privacy, migration 128, 2026-10-06). PR #122 residual: Job Log lines written when a commission is
// computed, changes status or is removed carried the amount, so any login with money.view and access to the job read
// every rep's commission there. Rule: the amount shows only to that rep, owner/admin and money.edit; everyone else
// reads "Commission for <rep>: amount hidden". This file probes every surface the Job Log reaches as rep B and counts
// rep A's amounts: zero. Every name and number is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
process.env.AI_INPUT_USD_PER_MILLION = '3';
process.env.AI_OUTPUT_USD_PER_MILLION = '15';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const team = await import('../src/field/team.js');
const field = await import('../src/field/store.js');
const bc = await import('../src/field/budget-commissions.js');
const reports = await import('../src/field/reports.js');
const cx = await import('../src/crm/contacts-extra.js');
const push = await import('../src/crm/push.js');
const webhooks = await import('../src/field/webhooks.js');
const lp = await import('../src/field/log-privacy.js').catch(() => ({})); // missing on main: only the helper test fails there

// The stubbed model (Field chat): every request body is recorded so the test can read what the model was sent.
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

let app; let pushed = [];
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { globalThis.fetch = realFetch; push.setPushTransport(null); reports.deps.mail = undefined; await app?.close(); await closePool(); });
beforeEach(async () => {
  await resetTables(); script = []; calls = []; pushed = []; push.resetPushKeyCache();
  push.setPushTransport(async (sub, payload) => { pushed.push(JSON.parse(payload)); return { statusCode: 201 }; });
});

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  return {
    b, userId, scope: { workspaceId, projectId, userId },
    get: (path) => b.get(path),
    read: async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); },
    post: (tool, payload) => b.post(`/field/${tool}?format=json&project=${projectId}`, payload),
  };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS logpriv' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'logpriv.example']);
  return { workspaceId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
async function member(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return client(r.insertId, t.workspaceId, t.projectId);
}
// Price $12,345.00. A: 10% = $1,234.50 (approved) and 5% = $617.25 (removed). B: 7% = $864.15 (approved) and 3% =
// $370.35 (removed). Each rep: computed, status changed, removed, so all three log line shapes exist for both.
const A_AMOUNTS = ['1,234.50', '617.25'];
const B_AMOUNTS = ['864.15', '370.35'];
const SALES = ['jobs.view', 'jobs.edit', 'money.view', 'documents.view'];
async function fixture() {
  const t = await tenant();
  const a = await member(t, 'rep-a@example.com', SALES);
  const b = await member(t, 'rep-b@example.com', SALES);
  const office = await member(t, 'office@example.com', team.PERMISSIONS.filter(p => p !== 'admin'));
  const crew = await member(t, 'crew@example.com', ['jobs.view', 'documents.view']);
  const wa = await field.createWorker(t.scope, { name: 'Ava Aster', user_id: a.userId });
  const wb = await field.createWorker(t.scope, { name: 'Bo Birch', user_id: b.userId });
  const job = await field.createJobTx(t.scope, { customer_name: 'Cy Cedar', price: '12,345', status: 'Sold' });
  const plan = async (name, pct) => bc.createPlan(t.scope, { name, basis: 'revenue', rate_pct: pct });
  const [p10, p7, p5, p3] = [await plan('Ten', '10'), await plan('Seven', '7'), await plan('Five', '5'), await plan('Three', '3')];
  const a1 = await bc.computeForJob(t.scope, { job_id: job.id, plan_id: p10.id, worker_id: wa.id });
  const b1 = await bc.computeForJob(t.scope, { job_id: job.id, plan_id: p7.id, worker_id: wb.id });
  const a2 = await bc.computeForJob(t.scope, { job_id: job.id, plan_id: p5.id, worker_id: wa.id });
  const b2 = await bc.computeForJob(t.scope, { job_id: job.id, plan_id: p3.id, worker_id: wb.id });
  for (const c of [a1, b1]) await bc.setCommissionStatus(t.scope, { commission_id: c.id, status: 'approved' });
  for (const c of [a2, b2]) await bc.removeCommission(t.scope, { commission_id: c.id });
  const contactId = Number((await one('SELECT contact_id FROM field_jobs WHERE id=?', [job.id])).contact_id);
  return { t, a, b, office, crew, wa, wb, job, contactId };
}
const hasAny = (text, list) => list.filter(x => String(text).includes(x));
const noneOf = (text, list, where) => assert.deepEqual(hasAny(text, list), [], `${where}: must not show ${list.join(' / ')}`);
const allOf = (text, list, where) => assert.deepEqual(hasAny(text, list), list, `${where}: must show ${list.join(' / ')}`);
// Texts inside an .xlsx / .zip (local headers carry the sizes; deflate or stored).
function unzipText(buf) {
  let out = ''; let off = 0;
  while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
    const method = buf.readUInt16LE(off + 8); const size = buf.readUInt32LE(off + 18);
    const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
    const body = buf.subarray(start, start + size);
    out += (method === 8 ? zlib.inflateRawSync(body) : body).toString('utf8');
    off = start + size;
  }
  return out;
}

test('log-privacy helpers: rep name kept, amount, basis and rate gone; fail closed without a viewer', () => {
  const lines = [
    'Commission for Ava Aster on plan "Ten": $1,234.50 (Revenue $12,345.00 x 10.00%), pending',
    'Commission for Ava Aster ($1,234.50): pending → approved',
    'Commission for Ava Aster ($617.25) removed',
    'Commission for Dee Dogwood ($-50.00) removed',
  ];
  for (const s of lines) {
    const r = lp.redactedText(s);
    assert.doesNotMatch(r, /\$|\d/, r);
    assert.match(r, /^Commission for (Ava Aster|Dee Dogwood): amount hidden$/);
  }
  assert.equal(lp.redactedText('something else'), 'Commission: amount hidden');
  const row = { kind: 'commission', said: lines[0], subject_worker_id: 7 };
  assert.equal(lp.canSeeCommissionLine({ all: false, workerIds: new Set([7]) }, row), true);
  assert.equal(lp.canSeeCommissionLine({ all: false, workerIds: new Set([8]) }, row), false);
  assert.equal(lp.canSeeCommissionLine({ all: false, workerIds: new Set([7]) }, { ...row, subject_worker_id: null }), false, 'free-text rep: hidden');
  assert.equal(lp.canSeeCommissionLine(null, row), false, 'no viewer: fail closed');
  assert.equal(lp.canSeeCommissionLine({ all: false, workerIds: new Set() }, { kind: 'note', said: '$5' }), true, 'other kinds untouched');
  assert.throws(() => lp.redactSql('l', 0));
});

test('the three commission writes record commission_id and subject_worker_id', async () => {
  const { t, wa, wb, job } = await fixture();
  const rows = await q("SELECT commission_id, subject_worker_id, said FROM field_log WHERE kind='commission' AND job_id=? ORDER BY id", [job.id]);
  assert.equal(rows.length, 8);
  assert.ok(rows.every(r => r.commission_id != null), 'every commission line names its commission');
  const ids = rows.map(r => Number(r.subject_worker_id));
  assert.deepEqual([...new Set(ids)].sort(), [wa.id, wb.id].map(Number).sort());
  const other = await one("SELECT commission_id, subject_worker_id FROM field_log WHERE kind<>'commission' AND workspace_id=? LIMIT 1", [t.workspaceId]);
  assert.equal(other.commission_id, null); assert.equal(other.subject_worker_id, null);
});

test('job page Log + Timeline (HTML and JSON), REST runTool and MCP: rep B sees only its own amounts', async () => {
  const { t, a, b, office, crew, job } = await fixture();
  for (const tab of ['log', 'timeline']) {
    const jb = JSON.stringify(await b.read('job', `&job=${job.id}&tab=${tab}`));
    noneOf(jb, A_AMOUNTS, `rep B ${tab} JSON`); allOf(jb, B_AMOUNTS, `rep B ${tab} JSON`);
    assert.match(jb, /Commission for Ava Aster: amount hidden/);
    const hb = await b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=${tab}`);
    assert.equal(hb.statusCode, 200);
    noneOf(hb.body, A_AMOUNTS, `rep B ${tab} HTML`); allOf(hb.body, B_AMOUNTS, `rep B ${tab} HTML`);
    const ja = JSON.stringify(await a.read('job', `&job=${job.id}&tab=${tab}`));
    noneOf(ja, B_AMOUNTS, `rep A ${tab}`); allOf(ja, A_AMOUNTS, `rep A ${tab}`);
    for (const [who, c] of [['owner', t], ['office (money.edit)', office]]) allOf(JSON.stringify(await c.read('job', `&job=${job.id}&tab=${tab}`)), [...A_AMOUNTS, ...B_AMOUNTS], `${who} ${tab}`);
    const jc = JSON.stringify(await crew.read('job', `&job=${job.id}&tab=${tab}`));
    noneOf(jc, [...A_AMOUNTS, ...B_AMOUNTS], `crew ${tab}`);
  }
  // REST (/api/v1/tools) and MCP (run_tool) with rep B's own key.
  const key = await createKey({ workspaceId: t.workspaceId, userId: b.userId, scopes: ['read'] });
  const H = { authorization: `Bearer ${key.raw}` };
  for (const tab of ['log', 'timeline']) {
    const rest = await app.inject({ method: 'POST', url: '/api/v1/tools/field/job', headers: H, payload: { project: t.projectId, job: job.id, tab } });
    assert.equal(rest.statusCode, 200, rest.body);
    noneOf(rest.body, A_AMOUNTS, `REST ${tab}`); allOf(rest.body, B_AMOUNTS, `REST ${tab}`);
    const mcp = await app.inject({ method: 'POST', url: '/mcp', headers: { ...H, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_tool', arguments: { tool: 'field/job', args: { project: t.projectId, job: job.id, tab } } } } });
    assert.equal(mcp.statusCode, 200, mcp.body);
    const text = mcp.json().result.content[0].text;
    noneOf(text, A_AMOUNTS, `MCP ${tab}`); allOf(text, B_AMOUNTS, `MCP ${tab}`);
  }
});

test('contact activity feed: rep B reads the job\'s commission lines without rep A\'s amounts', async () => {
  const { t, a, b, job, contactId } = await fixture();
  const feedB = JSON.stringify(await cx.contactFeed(b.scope, contactId));
  noneOf(feedB, A_AMOUNTS, 'contactFeed rep B'); allOf(feedB, B_AMOUNTS, 'contactFeed rep B');
  assert.match(feedB, /Commission for Ava Aster: amount hidden/);
  // A search for rep A's figure finds nothing (redaction happens before the search filter).
  assert.equal((await cx.contactFeed(b.scope, contactId, { search: '1,234.50' })).length, 0);
  const page = await b.get(`/crm/contacts?project=${t.projectId}&contact=${contactId}&format=json`);
  if (page.statusCode === 200) noneOf(page.body, A_AMOUNTS, '/crm/contacts JSON rep B');
  allOf(JSON.stringify(await cx.contactFeed(a.scope, contactId)), A_AMOUNTS, 'contactFeed rep A');
  allOf(JSON.stringify(await cx.contactFeed(t.scope, contactId)), [...A_AMOUNTS, ...B_AMOUNTS], 'contactFeed owner');
  assert.ok(job.id);
});

test('Report Builder Job Log: page, JSON, CSV, xlsx, filter, group, widget, scheduled CSV/xlsx; export.zip refused', async () => {
  const { t, b, job } = await fixture();
  const base = `/field/report-builder?project=${t.projectId}&record_type=log`;
  const jb = await b.read('report-builder', '&record_type=log');
  noneOf(JSON.stringify(jb), A_AMOUNTS, 'ad hoc JSON'); allOf(JSON.stringify(jb), B_AMOUNTS, 'ad hoc JSON');
  const html = await b.get(base); assert.equal(html.statusCode, 200); noneOf(html.body, A_AMOUNTS, 'ad hoc HTML');
  const csv = await b.get(`${base}&format=csv&table=0`); assert.equal(csv.statusCode, 200); noneOf(csv.body, A_AMOUNTS, 'CSV'); allOf(csv.body, B_AMOUNTS, 'CSV');
  const xlsx = await b.get(`/x/field/report.xlsx?project=${t.projectId}&record_type=log`);
  assert.equal(xlsx.statusCode, 200, xlsx.body);
  const xtext = unzipText(xlsx.rawPayload); noneOf(xtext, A_AMOUNTS, 'xlsx'); allOf(xtext, B_AMOUNTS, 'xlsx');
  // A filter on rep A's figure and a group by the entry text cannot reveal it either.
  const filtered = await b.read('report-builder', `&record_type=log&f1_field=said&f1_op=contains&f1_value=${encodeURIComponent('1,234.50')}`);
  assert.equal(filtered.extra.run.total, 0, 'a contains-filter on rep A\'s amount matches nothing for rep B');
  const grouped = await b.read('report-builder', '&record_type=log&group_field=said');
  noneOf(JSON.stringify(grouped.extra.run.groups), A_AMOUNTS, 'group by entry');
  // Saved report: dashboard widget (top10) and a scheduled export (CSV and xlsx) under rep B.
  const rep = await reports.createReport(b.scope, { name: 'My log', definition: { record_type: 'log', columns: ['created_at', 'job_code', 'kind', 'said'] } });
  await reports.addWidget(b.scope, { report_id: rep.id, kind: 'top10' });
  const tiles = await reports.renderWidgets(b.scope);
  noneOf(JSON.stringify(tiles), A_AMOUNTS, 'widget'); allOf(JSON.stringify(tiles), B_AMOUNTS.slice(0, 1), 'widget');
  const sent = [];
  reports.deps.mail = { isConfigured: () => true, sendMail: async m => { sent.push(m); return { sent: true }; } };
  try {
    for (const fmt of ['csv', 'xlsx']) {
      const s = await reports.addSchedule(b.scope, { report_id: rep.id, cadence: 'daily', file_format: fmt, recipients: 'rep-b@example.com' });
      await reports.sendScheduleNow(b.scope, { schedule_id: s.id });
    }
  } finally { reports.deps.mail = undefined; }
  assert.equal(sent.length, 2);
  const csvMail = String(sent[0].attachments[0].content); noneOf(csvMail, A_AMOUNTS, 'scheduled CSV'); allOf(csvMail, B_AMOUNTS, 'scheduled CSV');
  const xMail = unzipText(Buffer.from(sent[1].attachments[0].content)); noneOf(xMail, A_AMOUNTS, 'scheduled xlsx');
  // export.zip: admin + money.view only. Rep B is refused (and the owner's zip keeps every line, as the owner may).
  const zipB = await b.get(`/x/field/export.zip?project=${t.projectId}`);
  assert.equal(zipB.statusCode, 403); noneOf(zipB.body, A_AMOUNTS, 'export.zip refusal');
  const zipOwner = await t.get(`/x/field/export.zip?project=${t.projectId}`);
  assert.equal(zipOwner.statusCode, 200);
  allOf(unzipText(zipOwner.rawPayload), [...A_AMOUNTS, ...B_AMOUNTS], 'owner export.zip');
  // The owner's own ad hoc report still shows every amount.
  allOf(JSON.stringify(await t.read('report-builder', '&record_type=log')), [...A_AMOUNTS, ...B_AMOUNTS], 'owner report');
  assert.ok(job.id);
});

test('report alert on a Job Log report: rep B\'s value never counts rep A\'s amount; notification + push carry none', async () => {
  const { t, b } = await fixture();
  await push.subscribe({ workspaceId: t.workspaceId, userId: b.userId }, { subscription: (() => { const e = crypto.createECDH('prime256v1'); e.generateKeys(); return { endpoint: `https://fcm.googleapis.com/fcm/send/fake-${crypto.randomBytes(6).toString('hex')}`, keys: { p256dh: e.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } }; })() });
  reports.resetCaps?.();
  // 1. A filter on rep A's figure: the count rep B's alert reads is 0, so nothing fires (on main it read 1).
  const probe = await reports.createReport(b.scope, { name: 'Probe', definition: { record_type: 'log', columns: ['said'], filters: [{ field: 'said', op: 'contains', value: '1,234.50' }] } });
  await reports.addAlert(b.scope, { report_id: probe.id, metric: 'count', comparator: 'gt', threshold: '0' });
  // 2. Every log line: fires for rep B (its own alert, its own login).
  const all = await reports.createReport(b.scope, { name: 'All lines', definition: { record_type: 'log', columns: ['said'] } });
  await reports.addAlert(b.scope, { report_id: all.id, metric: 'count', comparator: 'gt', threshold: '0' });
  const out = await reports.checkAlerts();
  assert.equal(out.errors, 0);
  assert.equal(Number((await one('SELECT last_seen_value FROM field_report_alerts WHERE report_id=?', [probe.id])).last_seen_value), 0, 'rep A\'s amount is not in what rep B\'s alert counts');
  assert.equal(out.fired, 1);
  const notes = await q("SELECT id, title, body FROM crm_notifications WHERE workspace_id=? AND kind='report_alert'", [t.workspaceId]);
  assert.equal(notes.length, 1);
  noneOf(JSON.stringify(notes), A_AMOUNTS, 'crm_notifications');
  await push.deliver(notes.map(n => n.id));
  assert.equal(pushed.length, 1, 'the queued push went through the fake transport');
  noneOf(JSON.stringify(pushed), A_AMOUNTS, 'push payload');
  // The Job Log type is per-rep money: the shared Job Log line (no in-app recipient) carries no value.
  assert.equal(reports.isLimited(await reports.rowLimits(b.scope), 'log'), true);
  assert.equal(reports.isLimited(await reports.rowLimits(t.scope), 'log'), false);
});

test('Field chat context: the model never receives rep A\'s amount when rep B asks', async () => {
  const { t, b, job } = await fixture();
  const code = (await one('SELECT job_code FROM field_jobs WHERE id=?', [job.id])).job_code;
  script = [[use('find_jobs', { query: code })], [{ type: 'text', text: 'Found it.' }]];
  const r = await b.post('chat', { action: 'ask', run: '1', text: `what is on ${code}` });
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(calls.length >= 2);
  const sentToModel = JSON.stringify(calls);
  noneOf(sentToModel, A_AMOUNTS, 'model request');
  assert.match(sentToModel, /Commission for Ava Aster: amount hidden/);
  assert.equal(t.projectId > 0, true);
});

test('field webhooks carry no Job Log text (documented choice)', () => {
  assert.equal(webhooks.CARRIES_LOG_TEXT, false);
  assert.deepEqual(webhooks.FIELD_EVENTS, ['photo.created', 'photo.tagged', 'comment.created', 'report.final']);
  const keys = JSON.stringify([webhooks.photoData({ id: 1, job_id: 2, project_id: 3 }), webhooks.commentData({ id: 1, photo_id: 2, job_id: 3, body: 'x' }), webhooks.reportData({ id: 1, job_id: 2 })]);
  assert.doesNotMatch(keys, /said|log/i);
});
