// Call tracking + lead-source attribution (CALL_TRACKING): the DB half. Number channels, the lead-source report's exact
// rollup over seeded calls / jobs / invoices, call-to-job links, DNI visit attribution storage, and the REST surface.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rh_ct_report node --test this file.
// The carrier is the fake provider; numbers are 555-01xx fixtures; contacts, jobs and invoices are made up.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.CRM_TWILIO_ENABLED = '1';
process.env.CRM_SEND_ENABLED = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { saveProjectConnection } = await import('../src/connections.js');
const { createKey } = await import('../src/api/keys.js');
const P = await import('../src/crm/phone/store.js');
const DNI = await import('../src/crm/phone/dni.js');
const CT = await import('../src/crm/phone/call-tracking.js');
const { setProviderFactory, createFake } = await import('../src/crm/phone/provider.js');

let app; const fakes = new Map();
before(async () => {
  assert.ok(ok, 'test database must be available');
  app = await buildApp({ logger: false });
  setProviderFactory((creds) => { if (!fakes.has(creds.auth_token)) fakes.set(creds.auth_token, createFake({ authToken: creds.auth_token })); return fakes.get(creds.auth_token); });
});
after(async () => { setProviderFactory(null); await app?.close(); await closePool(); });
beforeEach(async () => {
  await resetTables(); fakes.clear();
  config.crm.twilioEnabled = true; config.crm.sendEnabled = true;
  config.crm.callTracking = true; config.crm.phoneDni = false;
});

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function tenant(name = 'owner') {
  seq += 1;
  const email = `ct-${name}${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `CT ${name} ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `ct-${seq}.example`]);
  const t = { workspaceId, userId, projectId: Number(p.insertId), email, tok: `tok-${workspaceId}-${p.insertId}` };
  t.scope = { workspaceId, projectId: t.projectId, userId };
  t.b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  await saveProjectConnection(workspaceId, t.projectId, 'twilio', { account_sid: `AC${String(seq).padStart(32, 'b')}`, auth_token: t.tok });
  await P.saveSwitches(t.scope, { sms_live: 1, voice_live: 1 });
  return t;
}
async function secondProject(t) {
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', `ct-second-${seq}-${Math.random().toString(36).slice(2, 6)}.example`]);
  const other = { ...t, projectId: Number(p.insertId), tok: `tok-${t.workspaceId}-${p.insertId}` };
  other.scope = { workspaceId: t.workspaceId, projectId: other.projectId, userId: t.userId };
  await saveProjectConnection(t.workspaceId, other.projectId, 'twilio', { account_sid: `AC${String(seq + 500).padStart(32, 'c')}`, auth_token: other.tok });
  await P.saveSwitches(other.scope, { sms_live: 1, voice_live: 1 });
  return other;
}
const contact = async (t, name, phone) => Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name, phone) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, name, phone])).insertId);
const job = async (t, contactId, code, archived = false) => Number((await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, contact_id, archived_at) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, code, contactId, archived ? new Date() : null])).insertId);
const invoice = async (t, contactId, status, total, paid) => Number((await q('INSERT INTO crm_documents (workspace_id, project_id, kind, status, contact_id, total_cents, paid_cents, public_token) VALUES (?,?,?,?,?,?,?,?)', [t.workspaceId, t.projectId, 'invoice', status, contactId, total, paid, crypto.randomBytes(16).toString('hex')])).insertId);
let callSeq = 0;
const call = async (t, numberId, { contactId = null, peer = '+15025550199', status = 'completed', price = null, channel = '', daysAgo = 0, direction = 'inbound' } = {}) => {
  callSeq += 1;
  const sid = `CA${String(callSeq).padStart(32, '0')}`;
  const r = await q(`INSERT INTO crm_call_sessions (workspace_id, project_id, number_id, contact_id, direction, provider_call_sid, status, peer, price_cents, channel, started_at)
    VALUES (?,?,?,?,'${direction}',?,?,?, ?,?, DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY))`,
  [t.workspaceId, t.projectId, numberId, contactId, sid, status, peer, price, channel, daysAgo]);
  return Number(r.insertId);
};

test('setNumberChannel: set, clear, validation, flag and scope', async () => {
  const t = await tenant();
  const { id } = await P.addNumber(t.scope, { e164: '+15025550100', label: 'GBP line' });
  assert.deepEqual(await CT.setNumberChannel(t.scope, { number_id: id, channel: 'gbp' }), { id, channel: 'gbp' });
  assert.equal((await one('SELECT channel FROM crm_phone_numbers WHERE id=?', [id])).channel, 'gbp');
  assert.deepEqual(await CT.setNumberChannel(t.scope, { number_id: id, channel: '' }), { id, channel: '' });
  await assert.rejects(() => CT.setNumberChannel(t.scope, { number_id: id, channel: 'smoke-signals' }), (e) => e.statusCode === 400);
  // Another project of the same workspace, and another workspace, both read as not found.
  const other = await secondProject(t);
  await assert.rejects(() => CT.setNumberChannel(other.scope, { number_id: id, channel: 'gbp' }), (e) => e.statusCode === 404);
  const stranger = await tenant('stranger');
  await assert.rejects(() => CT.setNumberChannel(stranger.scope, { number_id: id, channel: 'gbp' }), (e) => e.statusCode === 404);
  // Flag off: refused, and the stored value does not move.
  config.crm.callTracking = false;
  await assert.rejects(() => CT.setNumberChannel(t.scope, { number_id: id, channel: 'lsa' }), (e) => e.statusCode === 409);
  assert.equal((await one('SELECT channel FROM crm_phone_numbers WHERE id=?', [id])).channel, '');
});

test('leadSourceReport: exact rollup over calls, jobs and invoices per channel', async () => {
  const t = await tenant();
  const gbp = await P.addNumber(t.scope, { e164: '+15025550100', label: 'GBP line' });
  await CT.setNumberChannel(t.scope, { number_id: gbp.id, channel: 'gbp' });
  const pool = await P.createPool(t.scope, { name: 'Website pool', tracking_source: 'website' });
  const web = await P.addNumber(t.scope, { e164: '+15025550101', label: 'Site line' });
  await P.updateNumber(t.scope, { number_id: web.id, pool_id: pool.id });
  const c1 = await contact(t, 'Ann', '+15025550101');
  const c2 = await contact(t, 'Bob', '+15025550102');
  const c3 = await contact(t, 'Cid', '+15025550104');
  await job(t, c1, '26-01'); await job(t, c1, '26-02'); await job(t, c1, '26-03', true); // archived: never counts
  await job(t, c2, '26-04');
  await job(t, c3, '26-05');
  await invoice(t, c1, 'paid', 500000, 500000);
  await invoice(t, c1, 'draft', 999999, 0); // a draft is not invoiced value
  await invoice(t, c2, 'partial', 120000, 20000);
  await invoice(t, c3, 'issued', 75000, 0);
  await invoice(t, c3, 'void', 44000, 0); // void never counts
  await call(t, gbp.id, { contactId: c1, peer: '+15025550101', status: 'completed', price: 3 });
  await call(t, gbp.id, { contactId: c1, peer: '+15025550101', status: 'missed' });
  await call(t, gbp.id, { contactId: c2, peer: '+15025550102', status: 'completed', price: 2 });
  await call(t, gbp.id, { contactId: null, peer: '+15025550103', status: 'missed' }); // unknown caller: an unlinked lead
  await call(t, gbp.id, { contactId: c2, peer: '+15025550102', status: 'completed', channel: 'lsa' }); // snapshot wins over the number
  await call(t, web.id, { contactId: c3, peer: '+15025550104', status: 'completed', price: 5 });
  await call(t, web.id, { contactId: c3, peer: '+15025550104', status: 'completed', price: 5 });
  await call(t, gbp.id, { contactId: c1, peer: '+15025550101', status: 'completed', price: 3, direction: 'outbound' }); // not a lead
  await call(t, gbp.id, { contactId: c1, peer: '+15025550101', status: 'completed', price: 3, daysAgo: 40 }); // outside 30d

  const rep = await CT.leadSourceReport(t.scope, { range: '30d' });
  const byId = Object.fromEntries(rep.channels.map((c) => [c.channel, c]));
  assert.deepEqual(rep.channels.map((c) => c.channel), ['gbp', 'website', 'lsa']); // most calls first
  const g = byId.gbp;
  assert.equal(g.calls, 4); assert.equal(g.answered, 2); assert.equal(g.missed, 2);
  assert.equal(g.unique_callers, 3); assert.equal(g.contacts, 2); assert.equal(g.unlinked, 1);
  assert.equal(g.jobs, 3); assert.equal(g.invoiced_cents, 620000); assert.equal(g.paid_cents, 520000);
  assert.equal(g.cost_cents, 5); assert.equal(g.cost_calls, 2); assert.equal(g.cost_per_won_job_cents, 2);
  const w = byId.website;
  assert.equal(w.calls, 2); assert.equal(w.jobs, 1); assert.equal(w.invoiced_cents, 75000); assert.equal(w.cost_per_won_job_cents, 10);
  const l = byId.lsa;
  assert.equal(l.calls, 1); assert.equal(l.jobs, 1); assert.equal(l.invoiced_cents, 120000); assert.equal(l.cost_per_won_job_cents, null);
  assert.equal(rep.totals.calls, 7); assert.equal(rep.totals.invoiced_cents, 815000); assert.equal(rep.totals.paid_cents, 540000); // totals sum the channels; Bob counts in both gbp and lsa, as in the W9.2 report
  assert.equal(rep.unlinked_calls, 1);
  assert.equal(rep.unlinked.length, 1); assert.equal(rep.unlinked[0].peer, '+15025550103'); assert.equal(rep.unlinked[0].channel, 'gbp');
  // A longer range picks up the 40-day-old call; another project sees none of it.
  const rep90 = await CT.leadSourceReport(t.scope, { range: '90d' });
  assert.equal(rep90.totals.calls, 8);
  const other = await secondProject(t);
  const repOther = await CT.leadSourceReport(other.scope, { range: '30d' });
  assert.equal(repOther.totals.calls, 0); assert.deepEqual(repOther.channels, []);
  config.crm.callTracking = false;
  await assert.rejects(() => CT.leadSourceReport(t.scope, {}), (e) => e.statusCode === 409);
});

test('linkCallToJob: link, contact backfill, unlink, and scope refusals', async () => {
  const t = await tenant();
  const n = await P.addNumber(t.scope, { e164: '+15025550100' });
  const c1 = await contact(t, 'Ann', '+15025550101');
  const j1 = await job(t, c1, '26-01');
  const sId = await call(t, n.id, { contactId: null, peer: '+15025550101' });
  assert.deepEqual(await CT.linkCallToJob(t.scope, { session_id: sId, job_id: j1 }), { session_id: sId, job_id: j1 });
  const row = await one('SELECT job_id, contact_id FROM crm_call_sessions WHERE id=?', [sId]);
  assert.equal(Number(row.job_id), j1); assert.equal(Number(row.contact_id), c1); // the job's contact fills the empty link
  assert.deepEqual(await CT.linkCallToJob(t.scope, { session_id: sId, job_id: null }), { session_id: sId, job_id: null });
  // A job of another project and a call of another workspace are both not found.
  const other = await secondProject(t);
  const jOther = await job(other, c1, '26-99');
  await assert.rejects(() => CT.linkCallToJob(t.scope, { session_id: sId, job_id: jOther }), (e) => e.statusCode === 404);
  const stranger = await tenant('stranger');
  await assert.rejects(() => CT.linkCallToJob(stranger.scope, { session_id: sId, job_id: j1 }), (e) => e.statusCode === 404);
  config.crm.callTracking = false;
  await assert.rejects(() => CT.linkCallToJob(t.scope, { session_id: sId, job_id: j1 }), (e) => e.statusCode === 409);
});

test('DNI visits keep the full attribution only while call tracking is on', async () => {
  const t = await tenant();
  config.crm.phoneDni = true;
  const pool = await P.createPool(t.scope, { name: 'Site pool', tracking_source: 'website' });
  const n = await P.addNumber(t.scope, { e164: '+15025550101' });
  await P.updateNumber(t.scope, { number_id: n.id, pool_id: pool.id });
  const { key_shown_once, ...made } = await DNI.createSnippet(t.scope, { pool_id: pool.id });
  assert.equal(key_shown_once, true);
  const key = made.snippet.match(/\/dni\/([a-f0-9]{32})\.js/)[1];
  const visit = { visitor: 'visitor-0001', keyword: 'roofers near me', source: 'google', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'Roofing Richmond', utm_term: 'roofers near me', gclid: 'EAIaIQobChMIx_9-2', referrer: 'https://www.google.com/search?q=roof', page: '/roof-repair' }; // keyword/source are what the snippet sends; the utm_* fields ride along
  const r = await DNI.visit(key, visit);
  assert.equal(r.body.number.e164, '+15025550101');
  const row = await one('SELECT * FROM crm_number_visits WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId]);
  assert.equal(row.utm_medium, 'cpc'); assert.equal(row.utm_campaign, 'roofing richmond');
  assert.equal(row.gclid, 'EAIaIQobChMIx_9-2'); assert.equal(row.referrer, 'www.google.com');
  assert.equal(row.keyword, 'roofers near me'); assert.equal(row.source, 'google');
  // Flag off: the visit is still recorded (DNI behaviour as on main) but no attribution columns are written.
  config.crm.callTracking = false;
  const r2 = await DNI.visit(key, { ...visit, visitor: 'visitor-0002', gclid: 'SHOULDNOTSTORE1' });
  assert.equal(r2.body.number.e164, '+15025550101');
  const row2 = await one('SELECT * FROM crm_number_visits WHERE workspace_id=? AND visitor_hash=?', [t.workspaceId, DNI.visitorHash(t.workspaceId, 'visitor-0002')]);
  assert.equal(row2.gclid, ''); assert.equal(row2.utm_medium, '');
});

test('REST: lead-sources reads with a key, writes need an owner session', async () => {
  const t = await tenant();
  const n = await P.addNumber(t.scope, { e164: '+15025550100' });
  await CT.setNumberChannel(t.scope, { number_id: n.id, channel: 'gbp' });
  const ro = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'ro', scopes: ['read'], expiresDays: 30 });
  const H = { authorization: `Bearer ${ro.raw}` };
  const read = await app.inject({ method: 'GET', url: `/api/v1/phone/lead-sources?project=${t.projectId}`, headers: H });
  assert.equal(read.statusCode, 200, read.body.slice(0, 300));
  assert.equal(read.json().channel_options.length, 6);
  assert.deepEqual(read.json().channels, []);
  assert.equal(read.json().totals.calls, 0);
  // A key never holds admin: the writes refuse it.
  const denied = await app.inject({ method: 'POST', url: '/api/v1/phone/number-channel', headers: H, payload: { project: t.projectId, number_id: n.id, channel: 'lsa' } });
  assert.equal(denied.statusCode, 403);
  // The owner session can write.
  const wrote = await t.b.post('/api/v1/phone/number-channel', { project: t.projectId, number_id: n.id, channel: 'lsa' });
  assert.equal(wrote.statusCode, 200, wrote.body.slice(0, 300));
  assert.equal(wrote.json().channel, 'lsa');
  // Another workspace's project is not visible through this key, and with the flag off everything is a 404.
  const stranger = await tenant('stranger');
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/phone/lead-sources?project=${stranger.projectId}`, headers: H })).statusCode, 404);
  config.crm.callTracking = false;
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/phone/lead-sources?project=${t.projectId}`, headers: H })).statusCode, 404);
});
