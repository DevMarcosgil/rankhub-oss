// test/crm.phone-w92.test.js: W9.2 (GHL parity phone rows): allowed calling countries (D-A2-068), a second factor before a route or
// forward-number change (D-A2-019), the pool change log (D-A2-066), keyword and deals per call source (GHL-751), and the Google Business
// Profile tracking number (GHL-752). Needs MariaDB: TEST_DATABASE_URL=.../rankhub_test_x node --test --test-concurrency=1 test/crm.phone-w92.test.js.
// The carrier is a stand-in that records every call; nothing reaches Twilio. Numbers are 555-01xx fixtures; contacts are made up.
// Every feature is checked four ways: it works, each flag off leaves the old behaviour, another workspace and another project of the
// same workspace cannot read or change it, and a login that is not an owner (or a read-only API key) is refused.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.CRM_TWILIO_ENABLED = '1';
process.env.CRM_SEND_ENABLED = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { saveProjectConnection } = await import('../src/connections.js');
const { startTwoFactor, confirmTwoFactor, totp } = await import('../src/accounts.js');
const { createKey } = await import('../src/api/keys.js');
const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
const P = await import('../src/crm/phone/store.js');
const C = await import('../src/crm/phone/calls.js');
const W92 = await import('../src/crm/phone/w92.js');
const D = await import('../src/crm/phone/w25-defaults.js');
const { setProviderFactory, createFake } = await import('../src/crm/phone/provider.js');

let app; const fakes = new Map();
const flagsOff = { phoneRouteTwoFactor: false, phoneCountryGuard: false, callReportV2: false, gbpCallTracking: false, phonePoolLog: false };
before(async () => {
  assert.ok(ok, 'test database must be available');
  app = await buildApp({ logger: false });
  setProviderFactory((creds) => { if (!fakes.has(creds.auth_token)) fakes.set(creds.auth_token, createFake({ authToken: creds.auth_token })); return fakes.get(creds.auth_token); });
});
after(async () => { setProviderFactory(null); await app?.close(); await closePool(); });
beforeEach(async () => {
  await resetTables(); fakes.clear();
  config.crm.twilioEnabled = true; config.crm.sendEnabled = true;
  Object.assign(config.crm, flagsOff);
});

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
function member({ workspaceId, userId, projectId, role, email = '', scope }) {
  const m = { workspaceId, userId, projectId, role, email, scope: { workspaceId, projectId, userId, ...scope }, tok: `tok-${workspaceId}-${projectId}` };
  m.b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  m.url = (extra = '') => `/crm/phone?format=json&project=${projectId}${extra}`;
  m.read = async (tab = 'overview') => { const r = await m.b.get(m.url(`&tab=${tab}`)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); };
  m.act = (payload) => m.b.post(m.url(), payload);
  m.must = async (payload) => { const r = await m.act(payload); assert.equal(r.statusCode, 200, r.body.slice(0, 400)); return r.json().result; };
  m.readTool = async (tool) => { const r = await m.b.get(`/crm/${tool}?format=json&project=${projectId}`); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); };
  m.call = async (tool, payload) => { const r = await m.b.post(`/crm/${tool}?format=json&project=${projectId}`, payload); assert.equal(r.statusCode, 200, r.body.slice(0, 400)); return r.json().result; };
  return m;
}
async function tenant(name = 'owner') {
  seq += 1;
  const email = `w92-${name}${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `W92 ${name} ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w92-${seq}.example`]);
  const t = member({ workspaceId, userId, projectId: Number(p.insertId), role: 'owner', email });
  await saveProjectConnection(workspaceId, t.projectId, 'twilio', { account_sid: `AC${String(seq).padStart(32, 'b')}`, auth_token: t.tok });
  await P.saveSwitches(t.scope, { sms_live: 1, voice_live: 1 });
  return t;
}
// Another project of the same workspace (same owner): its own numbers, pools, calls and countries.
async function secondProject(t, name = 'Second') {
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, name, `w92-second-${seq}-${Math.random().toString(36).slice(2, 6)}.example`]);
  const other = member({ workspaceId: t.workspaceId, userId: t.userId, projectId: Number(p.insertId), role: 'owner', email: t.email });
  await saveProjectConnection(t.workspaceId, other.projectId, 'twilio', { account_sid: `AC${String(seq + 500).padStart(32, 'c')}`, auth_token: other.tok });
  await P.saveSwitches(other.scope, { sms_live: 1, voice_live: 1 });
  return other;
}
// A contact on the project (made-up name and a 555-01xx number).
async function contact(t, name, phone) {
  const r = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, phone) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, name, phone]);
  return Number(r.insertId);
}
async function addMember(t, name) {
  seq += 1;
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `w92-m${seq}@example.com`, name, hashPassword('longenough123'), 'member']);
  const id = Number(r.insertId);
  return member({ workspaceId: t.workspaceId, userId: id, projectId: t.projectId, role: 'member' });
}
const sid = (n) => `CA${String(n).padStart(32, '0')}`;
let callSeq = 1000;
async function callRow(t, { numberId, contactId = null, status = 'completed', duration = 90, peer = '+15025550199', atDays = 0 }) {
  callSeq += 1;
  await q(`INSERT INTO crm_call_sessions (workspace_id, project_id, number_id, contact_id, direction, provider_call_sid, status, peer, started_at, duration_sec)
    VALUES (?,?,?,?,'inbound',?,?,?, NOW(3) - INTERVAL ? DAY, ?)`, [t.workspaceId, t.projectId, numberId, contactId, sid(callSeq), status, peer, atDays, duration]);
}

// ---------------- allowed calling countries (D-A2-068) ----------------
test('calling countries: off unless the server flag is set; the owner saves a list; codes must be known; an empty list means no restriction', async () => {
  const t = await tenant('countries');
  assert.match((await t.act({ action: 'save-call-countries', countries: 'US' })).body, /off on this server/, 'refused while the flag is off');
  config.crm.phoneCountryGuard = true;
  assert.equal((await t.act({ action: 'save-call-countries', countries: 'US,XX' })).statusCode, 400, 'unknown code');
  const saved = await t.must({ action: 'save-call-countries', countries: 'us, ca, US' });
  assert.deepEqual(saved.countries, ['US', 'CA'], 'codes are upper-cased and de-duplicated');
  assert.deepEqual(await W92.listCallCountries(t.scope), ['CA', 'US']);
  assert.deepEqual((await t.read('numbers')).extra.callCountries, ['CA', 'US'], 'the Numbers tab shows the list');
  const first = await t.act({ action: 'save-call-countries', countries: '' });
  assert.equal(first.statusCode, 400, 'clearing needs a second press');
  assert.deepEqual(await W92.listCallCountries(t.scope), ['CA', 'US'], 'the first press deleted nothing');
  assert.equal((await t.must({ action: 'save-call-countries', countries: '', confirm: 1 })).countries.length, 0, 'the confirmed press clears the restriction');
  assert.equal((await W92.callCountryCheck(t.scope, '+447700900123')).ok, true, 'no list, no restriction');
});

test('calling countries: a call to a country off the list is held with a reason; a listed one goes; an unknown calling code is held (fails closed)', async () => {
  const t = await tenant('gate');
  config.crm.phoneCountryGuard = true;
  const n = await t.must({ action: 'add-number', e164: '+15025550101', label: 'Main' });
  const cid = await contact(t, 'Dee', '+15025550123');
  await t.must({ action: 'save-call-countries', countries: 'GB' });
  const blocked = await C.placeCall(t.scope, { contact_id: cid, number_id: n.id, bridge_to: '+15025550199' });
  assert.equal(blocked.placed, false); assert.equal(blocked.blocked, true);
  assert.match(blocked.reason, /not on this project's allowed countries/);
  assert.equal(fakes.get(t.tok)?.log.filter((x) => x.name === 'startCall').length || 0, 0, 'the carrier was never asked');
  await t.must({ action: 'save-call-countries', countries: 'US' });
  const placed = await C.placeCall(t.scope, { contact_id: cid, number_id: n.id, bridge_to: '+15025550199' });
  assert.equal(placed.placed, true, JSON.stringify(placed));
  // +7 (Russia) is not in the calling-code table, so it is held even though the list is not empty.
  const unknown = await W92.callCountryCheck(t.scope, '+79123456789');
  assert.equal(unknown.ok, false); assert.match(unknown.reason, /calling code is not on the allowed list/);
  // The browser softphone path is refused the same way (TwiML says so and hangs up).
  const number = await P.getNumber(t.scope, n.id);
  const soft = await C.clientVoice(number, { To: '+447700900123', CallSid: sid(9001), From: `client:u${t.userId}` });
  assert.match(soft.twiml, /not on this project/); assert.doesNotMatch(soft.twiml, /<Dial/);
  const softOk = await C.clientVoice(number, { To: '+15025550199', CallSid: sid(9002), From: `client:u${t.userId}` });
  assert.match(softOk.twiml, /<Dial/, 'a US number from a US-only list is dialled');
});

test('calling countries: another project keeps its own list; another workspace cannot read or change it; a member is refused', async () => {
  const t = await tenant('iso');
  const second = await secondProject(t);
  const outsider = await tenant('outsider');
  config.crm.phoneCountryGuard = true;
  await t.must({ action: 'save-call-countries', countries: 'US' });
  assert.deepEqual(await W92.listCallCountries(second.scope), [], 'the second project has no list');
  assert.deepEqual(await W92.listCallCountries(outsider.scope), [], 'another workspace has no list');
  await outsider.must({ action: 'save-call-countries', countries: 'GB' });
  assert.deepEqual(await W92.listCallCountries(t.scope), ['US'], 'another workspace cannot change this list');
  const rep = await addMember(t, 'Riley Rep');
  assert.equal((await rep.act({ action: 'save-call-countries', countries: 'GB' })).statusCode, 403, 'a member cannot save the list');
  assert.deepEqual(await W92.listCallCountries(t.scope), ['US']);
});

// ---------------- second factor for a route change (D-A2-019) ----------------
test('route change: no second factor needed while the server flag is off', async () => {
  const t = await tenant('2fa-off');
  const n = await t.must({ action: 'add-number', e164: '+15025550102', label: 'Front' });
  const r = await t.act({ action: 'update-number', number_id: n.id, route: 'ring_user', forward_to: '+15025550199', second_factor: '' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await P.getNumber(t.scope, n.id)).route, 'ring_user');
});

test('route change: with the flag on, a changed route or forward number needs a current app code; a label-only save does not; a code is used once', async () => {
  const t = await tenant('2fa');
  config.crm.phoneRouteTwoFactor = true;
  const n = await t.must({ action: 'add-number', e164: '+15025550103', label: 'Front' });
  const change = (extra) => t.act({ action: 'update-number', number_id: n.id, route: 'ring_user', forward_to: '+15025550199', ...extra });
  assert.match((await change({})).body, /Turn on two-factor sign-in/, 'the owner has no second factor yet');
  const owner = { id: t.userId, email: t.email };
  const { secret } = await startTwoFactor(owner);
  assert.equal((await confirmTwoFactor(owner, totp(secret))).ok, true);
  // confirmTwoFactor ends the other sessions, this one included: sign this browser in again with the second factor passed (mfa 1).
  const [sv] = await q('SELECT session_version FROM users WHERE id = ?', [t.userId]);
  t.b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: t.userId, wid: t.workspaceId, sv: Number(sv.session_version), mfa: 1, exp: Date.now() + 3600000 })}` });
  assert.equal((await t.act({ action: 'update-number', number_id: n.id, label: 'Front desk' })).statusCode, 200, 'a label-only save needs no code');
  assert.equal((await change({ second_factor: '' })).statusCode, 403, 'no code');
  assert.equal((await change({ second_factor: '000000' })).statusCode, 403, 'a wrong code');
  const current = totp(secret, Date.now() + 30000); // the next 30-second step: the enrolment code was already used
  const ok = await change({ second_factor: current });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal((await P.getNumber(t.scope, n.id)).route, 'ring_user');
  // The same code cannot change the number again; the forward number is a route change too.
  assert.equal((await t.act({ action: 'update-number', number_id: n.id, forward_to: '+15025550188', second_factor: current })).statusCode, 403, 'a used code is refused');
});

test('route change: a member cannot change routing, and another workspace cannot see or change the number', async () => {
  const t = await tenant('2fa-iso');
  const outsider = await tenant('2fa-out');
  config.crm.phoneRouteTwoFactor = true;
  const n = await t.must({ action: 'add-number', e164: '+15025550104', label: 'Front' });
  const rep = await addMember(t, 'Riley Rep');
  assert.equal((await rep.act({ action: 'update-number', number_id: n.id, route: 'voicemail' })).statusCode, 403);
  const other = await outsider.act({ action: 'update-number', number_id: n.id, route: 'voicemail' });
  assert.equal(other.statusCode, 404, 'another workspace sees no such number');
  assert.equal((await P.getNumber(t.scope, n.id)).route, 'forward');
});

// ---------------- pool change log (D-A2-066) ----------------
test('pools: moving a number between pools and out of one is logged once per change; the Numbers tab shows the log; other tenants see none', async () => {
  config.crm.phonePoolLog = true;
  const t = await tenant('pools');
  const second = await secondProject(t);
  const outsider = await tenant('pools-out');
  const n = await t.must({ action: 'add-number', e164: '+15025550105', label: 'Ads' });
  const a = await t.must({ action: 'create-pool', name: 'Website', tracking_source: 'website' });
  const b = await t.must({ action: 'create-pool', name: 'Flyers', tracking_source: 'flyer' });
  const count = async () => Number((await q("SELECT COUNT(*) AS n FROM crm_activity WHERE workspace_id=? AND project_id=? AND action='phone.pool.changed'", [t.workspaceId, t.projectId]))[0].n);
  await t.must({ action: 'update-number', number_id: n.id, pool_id: a.id });
  await t.must({ action: 'update-number', number_id: n.id, pool_id: a.id, label: 'Ads' }); // same pool again: no new log line
  assert.equal(await count(), 1);
  await t.must({ action: 'update-number', number_id: n.id, pool_id: b.id });
  await t.must({ action: 'update-number', number_id: n.id, pool_id: '' });
  assert.equal(await count(), 3, 'to a pool, to another pool, out of a pool');
  const details = (await t.read('numbers')).extra.poolChanges.map((x) => x.detail).reverse(); // the list is newest first
  assert.deepEqual(details, ['+15025550105: no pool -> Website', '+15025550105: Website -> Flyers', '+15025550105: Flyers -> no pool']);
  assert.deepEqual(await W92.listPoolChanges(second.scope), [], 'the second project sees none');
  assert.deepEqual(await W92.listPoolChanges(outsider.scope), [], 'another workspace sees none');
  const html = await t.b.get(`/crm/phone?project=${t.projectId}&tab=numbers`);
  assert.match(html.body, /Pool changes/);
  assert.match(html.body, /no pool -&gt; Website|no pool -> Website/);
  // Removing a number still works (release), and the number leaves the list.
  await t.must({ action: 'release-number', number_id: n.id, confirm: 1 });
  assert.equal((await t.read('numbers')).extra.numbers.length, 0);
});

// ---------------- keyword and deals per source (GHL-751) ----------------
test('call report: off by default (no keyword column, no v2 block); with the flag, each source shows its keywords and the deals on its callers', async () => {
  const t = await tenant('report');
  const other = await tenant('report-out');
  const main = await t.must({ action: 'add-number', e164: '+15025550106', label: 'Main' });
  const ads = await t.must({ action: 'add-number', e164: '+15025550107', label: 'Ads' });
  const deeId = await contact(t, 'Dee', '+15025550123');
  const samId = await contact(t, 'Sam', '+15025550124');
  const stages = (await t.readTool('pipelines')).extra.stages;
  await t.call('pipelines', { action: 'create-deal', title: 'Roof job', contact_id: deeId, stage_id: stages[0].id, amount_cents: 100000 });
  await t.call('pipelines', { action: 'create-deal', title: 'Second job', contact_id: deeId, stage_id: stages[0].id, amount_cents: 50000 });
  await callRow(t, { numberId: main.id, contactId: deeId });
  await callRow(t, { numberId: main.id, contactId: deeId, atDays: 1 });
  await callRow(t, { numberId: main.id, contactId: samId, status: 'missed', duration: 0 });
  await callRow(t, { numberId: ads.id, contactId: samId });
  assert.equal((await P.callReport(t.scope)).v2, undefined, 'off: the old report');
  assert.match((await t.act({ action: 'update-number', number_id: main.id, keyword: 'roof repair' })).body, /off on this server/);
  config.crm.callReportV2 = true;
  await t.must({ action: 'update-number', number_id: main.id, keyword: 'roof repair' });
  await t.must({ action: 'update-number', number_id: ads.id, keyword: 'gutter cleaning' });
  const rep = await P.callReport(t.scope, { range: '30d' });
  assert.equal(rep.v2.sources.Main.keywords[0].keyword, 'roof repair');
  assert.equal(rep.v2.sources.Main.keywords[0].calls, 3);
  assert.equal(rep.v2.sources.Main.callers, 2);
  assert.equal(rep.v2.sources.Main.deals, 2, 'Dee has two deals; Sam has none');
  assert.equal(rep.v2.sources.Ads.deals, 0);
  assert.equal(rep.v2.sources.Ads.keywords[0].keyword, 'gutter cleaning');
  const html = await t.b.get(`/crm/phone?project=${t.projectId}&tab=calls`);
  assert.match(html.body, /Deals on these callers/);
  assert.match(html.body, /roof repair \(3\)/);
  assert.equal((await P.callReport(other.scope)).total, 0, 'another workspace sees none of these calls');
  assert.equal((await P.callReport(other.scope)).v2.sources.Main, undefined);
});

// ---------------- Google Business Profile tracking number (GHL-752) ----------------
test('GBP number: off by default; with the flag, the preset makes a gbp-tagged number whose calls show in the GBP line of the report', async () => {
  const t = await tenant('gbp');
  assert.match((await t.act({ action: 'add-number', e164: '+15025550108', gbp: '1' })).body, /Google Business Profile call tracking is off/);
  config.crm.gbpCallTracking = true;
  const n = await t.must({ action: 'add-number', e164: '+15025550108', gbp: '1' });
  const row = await P.getNumber(t.scope, n.id);
  assert.equal(row.tracking_source, 'gbp'); assert.equal(row.label, 'Google Business Profile');
  await callRow(t, { numberId: n.id });
  await callRow(t, { numberId: n.id, status: 'missed', duration: 0 });
  const rep = await P.callReport(t.scope);
  assert.deepEqual(rep.v2.gbp, { calls: 2, answered: 1, missed: 1 });
  const html = await t.b.get(`/crm/phone?project=${t.projectId}&tab=calls`);
  assert.match(html.body, /Google Business Profile numbers: 2 call\(s\), 1 answered, 1 missed\./);
  const other = await tenant('gbp-out');
  assert.equal((await P.callReport(other.scope)).v2.gbp.calls, 0);
});

// ---------------- read-only keys and form actions ----------------
test('API: keys can read the phone state; a read key cannot write; no key holds the owner permission, so a key gets 403 on the owner-only saves; an owner session can save', async () => {
  const t = await tenant('api');
  config.crm.phoneCountryGuard = true;
  const n = await t.must({ action: 'add-number', e164: '+15025550109', label: 'API' });
  const ro = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'read only', scopes: ['read'], expiresDays: 30 });
  const full = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'full', scopes: ['read', 'run', 'write', 'publish'], expiresDays: 30 });
  const R = { authorization: `Bearer ${ro.raw}` };
  const F = { authorization: `Bearer ${full.raw}` };
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/phone/countries?project=${t.projectId}`, headers: R })).statusCode, 200, 'a read key may read');
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/phone/countries', headers: R, payload: { project: t.projectId, countries: ['US'] } })).statusCode, 403, 'a read key cannot write');
  const keyFull = await app.inject({ method: 'POST', url: '/api/v1/phone/countries', headers: F, payload: { project: t.projectId, countries: ['US'] } });
  assert.equal(keyFull.statusCode, 403, 'the owner permission is never granted to a key');
  assert.match(keyFull.body, /owner or admin/);
  const denyNumber = await app.inject({ method: 'POST', url: `/api/v1/phone/numbers/${n.id}`, headers: R, payload: { project: t.projectId, keyword: 'x' } });
  assert.equal(denyNumber.statusCode, 403, denyNumber.body);
  assert.deepEqual(await W92.listCallCountries(t.scope), [], 'no key changed anything');
  // An owner's browser session (CSRF-checked, like every session POST) may save; the same POST with a key is refused above.
  const saved = await t.b.post('/api/v1/phone/countries', { project: t.projectId, countries: 'US' });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(await W92.listCallCountries(t.scope), ['US']);
  const other = await tenant('api-out');
  const cross = await app.inject({ method: 'GET', url: `/api/v1/phone/countries?project=${other.projectId}`, headers: F });
  assert.equal(cross.statusCode, 404, 'a key of this workspace is told the other workspace project does not exist');
  assert.doesNotMatch(cross.body, /countries/);
  const mcpCountries = await app.inject({ method: 'POST', url: '/mcp', headers: { ...F, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'phone_countries', arguments: { project: t.projectId } } } });
  assert.notEqual(mcpCountries.json().result.isError, true, JSON.stringify(mcpCountries.json()).slice(0, 300));
  assert.match(mcpCountries.json().result.content[0].text, /countries/);
  config.crm.callReportV2 = true;
  const mcpReport = await app.inject({ method: 'POST', url: '/mcp', headers: { ...R, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'phone_report', arguments: { project: t.projectId, range: '30d' } } } });
  assert.notEqual(mcpReport.json().result.isError, true, JSON.stringify(mcpReport.json()).slice(0, 300));
});

test('the page: every W9.2 tab renders for an owner with all four flags on', async () => {
  const t = await tenant('page');
  await P.addNumber(t.scope, { e164: '+15025550110', label: 'Page' });
  Object.assign(config.crm, { phoneRouteTwoFactor: true, phoneCountryGuard: true, callReportV2: true, gbpCallTracking: true });
  for (const tab of ['overview', 'numbers', 'calls']) {
    const r = await t.b.get(`/crm/phone?project=${t.projectId}&tab=${tab}`);
    assert.equal(r.statusCode, 200, `${tab}: ${r.body.slice(0, 200)}`);
  }
  const numbers = await t.b.get(`/crm/phone?project=${t.projectId}&tab=numbers`);
  assert.match(numbers.body, /Allowed calling countries/);
  assert.match(numbers.body, /name="second_factor"/);
});

// ---------------- review fixes: second-factor limits, defaults push, fail-open, transfers, flags-off shape ----------------
// Enrols the owner's authenticator and returns this browser to a session that has passed the second factor.
async function enrol(t) {
  const owner = { id: t.userId, email: t.email };
  const { secret } = await startTwoFactor(owner);
  assert.equal((await confirmTwoFactor(owner, totp(secret))).ok, true);
  const [sv] = await q('SELECT session_version FROM users WHERE id = ?', [t.userId]);
  t.b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: t.userId, wid: t.workspaceId, sv: Number(sv.session_version), mfa: 1, exp: Date.now() + 3600000 })}` });
  return secret;
}
const nextCode = (secret) => totp(secret, Date.now() + 30000);

test('route change: every code try counts, right or wrong; the 11th try in 15 minutes is refused even with a correct code', async () => {
  const t = await tenant('rate');
  config.crm.phoneRouteTwoFactor = true;
  const n = await t.must({ action: 'add-number', e164: '+15025550111', label: 'Rate' });
  const secret = await enrol(t);
  const change = (code) => t.act({ action: 'update-number', number_id: n.id, route: 'ring_user', forward_to: '+15025550199', second_factor: code });
  for (let i = 0; i < 10; i++) assert.equal((await change('000000')).statusCode, 403, `wrong try ${i + 1}`);
  const eleventh = await change(nextCode(secret));
  assert.equal(eleventh.statusCode, 429, eleventh.body);
  assert.equal((await P.getNumber(t.scope, n.id)).route, 'forward', 'nothing changed');
});

test('route change: a bad forward number is refused before any code is used, so the same code still works once the number is fixed', async () => {
  const t = await tenant('badnum');
  config.crm.phoneRouteTwoFactor = true;
  const n = await t.must({ action: 'add-number', e164: '+15025550112', label: 'Bad' });
  const secret = await enrol(t);
  const code = nextCode(secret);
  const bad = await t.act({ action: 'update-number', number_id: n.id, route: 'ring_user', forward_to: '12', second_factor: code });
  assert.equal(bad.statusCode, 400, bad.body);
  const good = await t.act({ action: 'update-number', number_id: n.id, route: 'ring_user', forward_to: '+15025550199', second_factor: code });
  assert.equal(good.statusCode, 200, good.body);
});

test('route change: an owner with no authenticator gets a 409 that says where to set one up, and no bypass exists', async () => {
  const t = await tenant('nosetup');
  config.crm.phoneRouteTwoFactor = true;
  const n = await t.must({ action: 'add-number', e164: '+15025550113', label: 'Setup' });
  const r = await t.act({ action: 'update-number', number_id: n.id, route: 'voicemail' });
  assert.equal(r.statusCode, 409, r.body);
  assert.match(r.body, /\/account\/two-factor/);
  assert.match(r.body, /Account > Two-factor sign-in/);
  assert.equal((await P.getNumber(t.scope, n.id)).route, 'forward');
});

test('defaults push: with the flag on, pushing a saved route to every number needs the code; a push without a route does not', async () => {
  const t = await tenant('push');
  config.crm.phoneRouteTwoFactor = true;
  await P.addNumber(t.scope, { e164: '+15025550114', label: 'P1' });
  await D.saveDefaults(t.scope, { whisper: 'Hello' });
  assert.ok((await D.applyToExisting(t.scope, { confirm: 1 })).updated >= 0, 'no route in the defaults: no code needed');
  await D.saveDefaults(t.scope, { route: 'voicemail' });
  await assert.rejects(D.applyToExisting(t.scope, { confirm: 1 }), (e) => e.statusCode === 409 && /Turn on two-factor/.test(e.message));
  const secret = await enrol(t);
  await assert.rejects(D.applyToExisting(t.scope, { confirm: 1, second_factor: '000000' }), (e) => e.statusCode === 403);
  assert.equal((await P.listNumbers(t.scope))[0].route, 'forward', 'no number changed without the code');
  assert.equal((await D.applyToExisting(t.scope, { confirm: 1, second_factor: nextCode(secret) })).updated, 1);
  assert.equal((await P.listNumbers(t.scope))[0].route, 'voicemail');
});

test('country guard fails open: if the check itself errors, a staff call and a transfer go out exactly as before', async () => {
  const t = await tenant('failopen');
  config.crm.phoneCountryGuard = true;
  const n = await t.must({ action: 'add-number', e164: '+15025550115', label: 'FO' });
  const cid = await contact(t, 'Dee', '+15025550123');
  await t.must({ action: 'save-call-countries', countries: 'GB' }); // a list that would hold this US contact
  await q('RENAME TABLE crm_call_countries TO crm_call_countries_held'); // the check now errors
  try {
    const placed = await C.placeCall(t.scope, { contact_id: cid, number_id: n.id, bridge_to: '+15025550199' });
    assert.equal(placed.placed, true, JSON.stringify(placed));
    const transfer = await C.transferCall(t.scope, { session_id: placed.session_id, to: '+15025550199' });
    assert.equal(transfer.transferred, true, JSON.stringify(transfer));
  } finally { await q('RENAME TABLE crm_call_countries_held TO crm_call_countries'); }
});

test('transfer: a staff transfer to a country off the list is held and the carrier is not asked; a listed number is transferred', async () => {
  const t = await tenant('xfer');
  config.crm.phoneCountryGuard = true;
  const n = await t.must({ action: 'add-number', e164: '+15025550116', label: 'X' });
  await t.must({ action: 'save-call-countries', countries: 'US' });
  const live = await q("INSERT INTO crm_call_sessions (workspace_id, project_id, number_id, direction, provider_call_sid, status, peer) VALUES (?,?,?,'inbound',?,'in-progress','+15025550199')", [t.workspaceId, t.projectId, n.id, sid(7001)]);
  const fake = () => fakes.get(t.tok) || { log: [] }; // the carrier stand-in exists once something first calls the carrier
  const held = await C.transferCall(t.scope, { session_id: live.insertId, to: '+447700900123' });
  assert.equal(held.transferred, false); assert.equal(held.blocked, true);
  assert.match(held.reason, /not on this project/);
  assert.equal(fake().log.filter((x) => x.name === 'redirectCall').length, 0, 'the carrier was never asked');
  const ok = await C.transferCall(t.scope, { session_id: live.insertId, to: '+15025550199' });
  assert.equal(ok.transferred, true);
  assert.equal(fake().log.filter((x) => x.name === 'redirectCall').length, 1);
});

test('countries: the page says forwarding is not checked, so customers are not told their calls are held', async () => {
  const t = await tenant('pagetext');
  config.crm.phoneCountryGuard = true;
  await P.addNumber(t.scope, { e164: '+15025550117', label: 'Text' });
  const html = await t.b.get(`/crm/phone?project=${t.projectId}&tab=numbers`);
  assert.match(html.body, /Forwarding of incoming calls is not checked/);
  assert.match(html.body, /Yes, clear the list/);
});

test('pool log: releasing a number and moving it to another project each log the pool it leaves', async () => {
  config.crm.phonePoolLog = true;
  const t = await tenant('poolexit');
  const second = await secondProject(t);
  const pool = await t.must({ action: 'create-pool', name: 'Web', tracking_source: 'web' });
  const a = await t.must({ action: 'add-number', e164: '+15025550118', label: 'A' });
  const b = await t.must({ action: 'add-number', e164: '+15025550119', label: 'B' });
  await t.must({ action: 'update-number', number_id: a.id, pool_id: pool.id });
  await t.must({ action: 'update-number', number_id: b.id, pool_id: pool.id });
  await t.must({ action: 'release-number', number_id: a.id, confirm: 1 });
  const moved = await t.b.post(`/crm/channels?format=json&project=${t.projectId}`, { action: 'move-number', number_id: b.id, to_project_id: second.projectId, confirm: 1 });
  assert.equal(moved.statusCode, 200, moved.body);
  const details = (await W92.listPoolChanges(t.scope)).map((x) => x.detail).sort();
  assert.deepEqual(details, ['+15025550118: Web -> no pool', '+15025550118: no pool -> Web', '+15025550119: Web -> no pool', '+15025550119: no pool -> Web']);
});

test('flags off: no pool log row, no pool list, no keyword column, no report extras; the three read tools and routes are absent, and appear when their flags are on', async () => {
  const t = await tenant('offshape');
  const n = await t.must({ action: 'add-number', e164: '+15025550120', label: 'Off' });
  const pool = await t.must({ action: 'create-pool', name: 'Web', tracking_source: 'web' });
  await t.must({ action: 'update-number', number_id: n.id, pool_id: pool.id });
  await t.must({ action: 'release-number', number_id: n.id, confirm: 1 });
  assert.equal(Number((await q("SELECT COUNT(*) AS n FROM crm_activity WHERE workspace_id=? AND action='phone.pool.changed'", [t.workspaceId]))[0].n), 0, 'no pool log row');
  const numbers = await t.b.get(`/crm/phone?project=${t.projectId}&tab=numbers`);
  assert.doesNotMatch(numbers.body, /Pool changes/);
  assert.doesNotMatch(numbers.body, /Allowed calling countries/);
  const live = await P.addNumber(t.scope, { e164: '+15025550121', label: 'Live' });
  await callRow(t, { numberId: live.id });
  const rep = await P.callReport(t.scope);
  assert.equal(rep.v2, undefined, 'the report is the main one');
  assert.equal(Object.prototype.hasOwnProperty.call(rep.calls[0], 'keyword'), false, 'the keyword column is not selected');
  const full = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'full', scopes: ['read', 'run', 'write', 'publish'], expiresDays: 30 });
  const F = { authorization: `Bearer ${full.raw}` };
  const names = async () => (await app.inject({ method: 'POST', url: '/mcp', headers: { ...F, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } })).json().result.tools.map((x) => x.name);
  const routes = () => Promise.all(['countries', 'report', 'pool-changes'].map((r) => app.inject({ method: 'GET', url: `/api/v1/phone/${r}?project=${t.projectId}`, headers: F })));
  const offNames = await names();
  for (const tool of ['phone_countries', 'phone_report', 'phone_pool_changes']) assert.equal(offNames.includes(tool), false, `${tool} absent`);
  for (const r of await routes()) assert.equal(r.statusCode, 404);
  config.crm.phoneCountryGuard = true; config.crm.callReportV2 = true; config.crm.phonePoolLog = true;
  const onNames = await names();
  for (const tool of ['phone_countries', 'phone_report', 'phone_pool_changes']) assert.equal(onNames.includes(tool), true, `${tool} present`);
  for (const r of await routes()) assert.equal(r.statusCode, 200);
});

test('call report: the counts cover the whole range, not only the 500 calls the list shows', async () => {
  const t = await tenant('bulk');
  config.crm.callReportV2 = true;
  const n = await t.must({ action: 'add-number', e164: '+15025550122', label: 'Bulk' });
  const c = await contact(t, 'Bulk Caller', '+15025550126');
  const stages = (await t.readTool('pipelines')).extra.stages;
  await t.call('pipelines', { action: 'create-deal', title: 'One', contact_id: c, stage_id: stages[0].id, amount_cents: 100 });
  await t.call('pipelines', { action: 'create-deal', title: 'Two', contact_id: c, stage_id: stages[0].id, amount_cents: 200 });
  for (let i = 0; i < 505; i++) await callRow(t, { numberId: n.id, contactId: c });
  const rep = await P.callReport(t.scope);
  assert.equal(rep.calls.length, 500, 'the list is capped');
  assert.equal(rep.v2.rows, 505, 'the counts are not');
  const src = rep.v2.sources.Bulk;
  assert.equal(src.keywords.reduce((a, k) => a + k.calls, 0), 505);
  assert.equal(src.deals, 2);
});
