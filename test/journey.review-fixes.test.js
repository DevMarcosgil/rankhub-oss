import { grantTestApps } from './helpers.js';
// test/journey.review-fixes.test.js: PR #142 second review. (1) No share token or recipient of a CRM report reaches a
// login without money.view through Schedules (?format=json), /api/v1/tools, MCP or /api/v1/reports. (2) The
// GHL-compatible API masks monetaryValue for a caller without money.view (session or API key). (3) Ruling 32: a move
// into a won or lost stage sets the deal's status; a move back to an open stage reopens it.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom, browserRequest, reportLink } from './helpers.js';

delete process.env.SMTP_HOST;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { resetRateLimits, createKey } = await import('../src/api/keys.js');
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); });

const MONEY = /12,345|1234500|12345/;
const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };

async function setup() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'o@example.com', password: 'longenough123', name: 'O', workspace: 'Roof Co' } });
  const ownerCookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "pro"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie: ownerCookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  const project = await one('SELECT * FROM projects'); const owner = await one('SELECT * FROM users');
  await grantTestApps(project.workspace_id, ['crm', 'field']);
  const s = { workspaceId: project.workspace_id, projectId: project.id, userId: owner.id };
  const team = await import('../src/field/team.js');
  const { hashPassword, signSession } = await import('../src/auth.js');
  await team.seedDefaultRoles(s);
  const member = async (email, roleId) => {
    const id = (await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [s.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], 'member'])).insertId;
    await team.setUserRole(s, { user_id: id, role_id: roleId });
    return { id, cookie: `rh_session=${signSession({ uid: id, wid: s.workspaceId, sv: 0, exp: Date.now() + 3600000 })}` };
  };
  const crewRole = await one("SELECT id FROM field_roles WHERE workspace_id=? AND name='Crew'", [s.workspaceId]);
  const crew = await member('crew@example.com', crewRole.id);
  // A custom role that sees and edits jobs but holds no money.view, and is not assigned-only.
  await team.createRole(s, { name: 'Office', permissions: ['jobs.view', 'jobs.edit'] });
  const officeRole = await one("SELECT id FROM field_roles WHERE workspace_id=? AND name='Office'", [s.workspaceId]);
  const office = await member('office@example.com', officeRole.id);
  return { project, owner, s, ownerCookie, crew, office };
}
const keyFor = async (s, userId) => `Bearer ${(await createKey({ workspaceId: s.workspaceId, userId, scopes: ['read', 'run', 'write'] })).raw}`;

test('blocker 1: a Crew login gets no share token or recipient of an owner CRM report from Schedules JSON, /api/v1/tools, MCP or /api/v1/reports', async () => {
  const t = await setup();
  const r = await browserRequest(app, { method: 'POST', url: '/x/reports/new', headers: { cookie: t.ownerCookie }, payload: { project: String(t.project.id), name: 'Owner CRM', widgets: ['crm/dashboard', 'crm/attribution'], recipient: 'boss@example.com' } });
  assert.equal(r.statusCode, 302, r.body);
  await q("UPDATE reports SET recipient='boss@example.com'");
  const rep = { ...(await one('SELECT * FROM reports')), share_token: await reportLink(app, t.ownerCookie, (await one('SELECT id FROM reports')).id) };
  assert.ok(rep.share_token);
  // The fixture bites: the owner sees the token-free schedule but the recipient; My Reports keeps the owner's link.
  const own = await app.inject({ method: 'GET', url: '/reports/schedules?format=json', headers: { cookie: t.ownerCookie } });
  assert.equal(own.statusCode, 200); assert.match(own.body, /boss@example\.com/);
  const crewKey = await keyFor(t.s, t.crew.id);
  const bodies = {
    page: (await app.inject({ method: 'GET', url: '/reports/schedules', headers: { cookie: t.crew.cookie } })),
    json: (await app.inject({ method: 'GET', url: '/reports/schedules?format=json', headers: { cookie: t.crew.cookie } })),
    myjson: (await app.inject({ method: 'GET', url: '/reports/my-reports?format=json', headers: { cookie: t.crew.cookie } })),
    tools: (await app.inject({ method: 'GET', url: '/api/v1/tools/reports/schedules', headers: { authorization: crewKey } })),
    toolsPost: (await app.inject({ method: 'POST', url: '/api/v1/tools/reports/schedules', headers: { authorization: crewKey }, payload: {} })),
    myTools: (await app.inject({ method: 'GET', url: '/api/v1/tools/reports/my-reports', headers: { authorization: crewKey } })),
    list: (await app.inject({ method: 'GET', url: '/api/v1/reports', headers: { authorization: crewKey } })),
    get: (await app.inject({ method: 'GET', url: `/api/v1/reports/${rep.id}`, headers: { authorization: crewKey } })),
    run: (await app.inject({ method: 'POST', url: `/api/v1/reports/${rep.id}/run`, headers: { authorization: crewKey }, payload: { run: true } })),
    mcp: (await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: crewKey, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_tool', arguments: { tool: 'reports/schedules' } } } })),
    mcpReport: (await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: crewKey, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'run_report', arguments: { report_id: rep.id } } } })),
  };
  for (const [k, res] of Object.entries(bodies)) {
    assert.ok(res.statusCode < 500, `${k} ${res.statusCode}`);
    assert.ok(!res.body.includes(rep.share_token), `${k}: no share token for the crew`);
    assert.ok(!res.body.includes('boss@example.com'), `${k}: no recipient for the crew`);
  }
  assert.equal(bodies.json.statusCode, 200); assert.equal(bodies.tools.statusCode, 200);
  for (const k of ['json', 'tools', 'toolsPost', 'mcp', 'list']) assert.match(bodies[k].body, /Owner CRM/, `${k}: the crew still sees the report exists (the path ran)`);
  // The owner's own API run never echoes the token either (the GET already strips it).
  const ownerKey = await keyFor(t.s, t.owner.id);
  const run = await app.inject({ method: 'POST', url: `/api/v1/reports/${rep.id}/run`, headers: { authorization: ownerKey }, payload: { run: true } });
  assert.equal(run.statusCode, 200); assert.ok(!run.body.includes(rep.share_token));
});

test('blocker 2: GHL opportunities mask monetaryValue for a session and a key without money.view; the owner key sees it', async () => {
  const t = await setup();
  const field = await import('../src/field/store.js');
  await field.createJobTx(t.s, { customer_name: 'Money Lane', price: '12345' });
  const deal = await one('SELECT id FROM crm_opportunities');
  assert.ok(deal, 'the job made its deal');
  const urls = [`/api/v1/ghl/opportunities/search?location_id=${t.project.id}`, `/api/v1/ghl/opportunities/${deal.id}`];
  const ownerKey = await keyFor(t.s, t.owner.id);
  for (const url of urls) {
    const r = await app.inject({ method: 'GET', url, headers: { authorization: ownerKey } });
    assert.equal(r.statusCode, 200, url); assert.match(r.body, /"monetaryValue":12345/, `owner key sees the value on ${url}`);
  }
  const officeKey = await keyFor(t.s, t.office.id);
  for (const [who, headers] of [['session', { cookie: t.office.cookie }], ['key', { authorization: officeKey }]]) {
    for (const url of urls) {
      const r = await app.inject({ method: 'GET', url, headers });
      assert.equal(r.statusCode, 200, `${who} ${url} ${r.body}`);
      assert.match(r.body, /"monetaryValue":null/, `${who} gets null on ${url}`);
      assert.doesNotMatch(r.body, MONEY, `${who}: no amount on ${url}`);
    }
    const post = await app.inject({ method: 'POST', url: `/api/v1/ghl/opportunities/search?location_id=${t.project.id}`, headers: { ...headers, 'content-type': 'application/json' }, payload: {} });
    if (post.statusCode === 200) assert.doesNotMatch(post.body, MONEY, `${who}: POST search masked`);
  }
});

test('ruling 32: a job Sold through the journey counts as Won on the Dashboard and in Attribution', async () => {
  const t = await setup();
  const field = await import('../src/field/store.js');
  const j = await field.createJobTx(t.s, { customer_name: 'Sold Later', price: '12345', status: 'Bid Submitted' });
  assert.equal((await one('SELECT status FROM crm_opportunities')).status, 'open');
  await field.moveJob(t.s, { job_id: j.id, status: 'Sold', expected_status: 'Bid Submitted' });
  const d = await one('SELECT o.status, s.journey_step FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id');
  assert.equal(d.journey_step, 'won'); assert.equal(d.status, 'won', 'a won stage sets status won');
  // A job created Sold makes its deal won at once.
  await field.createJobTx(t.s, { customer_name: 'Sold Now', price: '100', status: 'Sold' });
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_opportunities WHERE status='won'")).n), 2);
  const dash = await app.inject({ method: 'GET', url: `/crm/dashboard?project=${t.project.id}&format=json`, headers: { cookie: t.ownerCookie } });
  const won = dash.json().kpis.find(k => k.label === 'Won');
  assert.equal(won.sub, '2 deals by closing date'); // repair-09 (72e00b8): the Won card counts by closing date and says so
  assert.match(String(won.value), /12,445/);
  const att = await app.inject({ method: 'GET', url: `/crm/attribution?project=${t.project.id}&format=json`, headers: { cookie: t.ownerCookie } });
  assert.equal(att.json().kpis.find(k => k.label === 'Won deals').value, 2);
  // The job goes on to Scheduled (a won-kind step): the deal stays won.
  await field.moveJob(t.s, { job_id: j.id, status: 'Scheduled', expected_status: 'Sold' });
  assert.equal((await one('SELECT status FROM crm_opportunities WHERE title LIKE ?', ['%Sold Later'])).status, 'won');
});

test('ruling 32: a board move into Lost sets lost; a board move back to an open stage reopens it and clears the reason; bulk and GHL moves follow', async () => {
  const t = await setup();
  const crm = await import('../src/crm/store.js');
  const board = await crm.readPipeline(t.s, {});
  const st = (k) => board.stages.find(x => x.journey_step === k);
  const c = await crm.createContactTx(t.s, { name: 'Rae' });
  const d = await crm.createOpportunityTx(t.s, { contact_id: c.id, stage_id: st('bid_sent').id, title: 'Siding' });
  await crm.moveOpportunity(t.s, { opportunity_id: d.id, stage_id: st('lost').id, expected_stage_id: st('bid_sent').id });
  assert.equal((await one('SELECT status FROM crm_opportunities WHERE id=?', [d.id])).status, 'lost', 'board move into Lost');
  const reason = (await q('INSERT INTO crm_lost_reasons (workspace_id, project_id, name) VALUES (?,?,?)', [t.s.workspaceId, t.s.projectId, 'Price'])).insertId;
  await q('UPDATE crm_opportunities SET lost_reason_id=? WHERE id=?', [reason, d.id]);
  await crm.moveOpportunity(t.s, { opportunity_id: d.id, stage_id: st('contacted').id, expected_stage_id: st('lost').id });
  let row = await one('SELECT status, lost_reason_id FROM crm_opportunities WHERE id=?', [d.id]);
  assert.equal(row.status, 'open', 'Lost to open by a board move reopens'); assert.equal(row.lost_reason_id, null);
  // Bulk move into Won, then bulk back to an open stage.
  const depth = await import('../src/crm/depth.js');
  await depth.bulkDeals(t.s, { op: 'move', ids: [d.id], stage_id: st('won').id });
  assert.equal((await one('SELECT status FROM crm_opportunities WHERE id=?', [d.id])).status, 'won', 'bulk move into Won');
  await depth.bulkDeals(t.s, { op: 'move', ids: [d.id], stage_id: st('lost').id });
  assert.equal((await one('SELECT status FROM crm_opportunities WHERE id=?', [d.id])).status, 'lost', 'bulk move into Lost');
  // GHL PUT with a stage move.
  const ownerKey = await keyFor(t.s, t.owner.id);
  const put = await app.inject({ method: 'PUT', url: `/api/v1/ghl/opportunities/${d.id}`, headers: { authorization: ownerKey, 'content-type': 'application/json' }, payload: { pipelineStageId: String(st('bid_sent').id) } });
  assert.equal(put.statusCode, 200, put.body);
  row = await one('SELECT status FROM crm_opportunities WHERE id=?', [d.id]);
  assert.equal(row.status, 'open', 'a GHL move back to an open stage reopens');
  // An abandoned deal moved between open stages keeps its status (only won and lost reopen).
  await q("UPDATE crm_opportunities SET status='abandoned' WHERE id=?", [d.id]);
  await crm.moveOpportunity(t.s, { opportunity_id: d.id, stage_id: st('contacted').id, expected_stage_id: st('bid_sent').id });
  assert.equal((await one('SELECT status FROM crm_opportunities WHERE id=?', [d.id])).status, 'abandoned');
});
