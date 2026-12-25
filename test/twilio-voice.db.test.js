import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.CRM_TWILIO_ENABLED = '1'; // operator switch for this process only; the per-workspace switches below still start off
process.env.CRM_TWILIO_VOICE_AI = '1';
const ok = await dbAvailable();
const voice = await import('../src/ai/voice.js');
const { approvalVersion } = await import('../src/ai/twilio-voice.js');
const llm = await import('../src/ai/llm.js');
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { saveProjectConnection } = await import('../src/connections.js');
const P = await import('../src/crm/phone/store.js');
const R = await import('../src/crm/phone/rules.js');
const { setProviderFactory, createFake } = await import('../src/crm/phone/provider.js');
const { registerVoiceAiHandler } = await import('../src/crm/phone/voice-ai.js');


let app;
const fakes = new Map();
before(async () => {
  assert.ok(ok, 'test database must be available');
  app = await buildApp({ logger: false });
  setProviderFactory((creds) => { if (!fakes.has(creds.auth_token)) fakes.set(creds.auth_token, createFake({ authToken: creds.auth_token })); return fakes.get(creds.auth_token); });
});
after(async () => { setProviderFactory(null); registerVoiceAiHandler(null); await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); fakes.clear(); config.crm.twilioEnabled = true; config.crm.voiceBridge = true; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return member({ workspaceId, userId, projectId: p.insertId });
}
function member({ workspaceId, userId, projectId }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, userId, projectId, b, scope: { workspaceId, projectId, userId }, tok: `tok-${workspaceId}` };
}
async function addUser(t, role, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), role]);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}
async function phoneTenant(email, { live = true, number = '(502) 555-0100', route = 'forward', forward = '+15025559999', extra = {} } = {}) {
  const t = await tenant(email);
  await saveProjectConnection(t.workspaceId, t.projectId, 'twilio', { account_sid: `AC${'a'.repeat(32)}`, auth_token: t.tok });
  await q("INSERT INTO crm_workspace_settings (workspace_id, quiet_start, quiet_end, quiet_tz) VALUES (?,'00:00','00:00','America/New_York') ON DUPLICATE KEY UPDATE quiet_start='00:00', quiet_end='00:00'", [t.workspaceId]);
  if (number) {
    const { id } = await P.addNumber(t.scope, { e164: number, label: 'Main' });
    await P.updateNumber(t.scope, { number_id: id, route, ...(forward ? { forward_to: forward } : {}), ...extra });
    t.number = await P.getNumber(t.scope, id);
  }
  if (live) await P.saveSwitches(t.scope, { sms_live: 1, voice_live: 1, whatsapp_live: 1 });
  return t;
}
async function hook(num, kind, params, { tok, query = '', sig, token } = {}) {
  const path = `/hooks/phone/${token || num.token}/${kind}${query}`;
  const url = `${config.appUrl}${path}`;
  const key = tok || (num._tok);
  return app.inject({ method: 'POST', url: path, payload: new URLSearchParams(params).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', ...(sig === null ? {} : { 'x-twilio-signature': sig ?? R.twilioSignature(key, url, params) }) } });
}
let requests = [];
let reply = '';
llm.aiDeps.configured = () => true;
llm.aiDeps.complete = async ({ user }) => {
  requests.push(user);
  if (reply === 'fail') throw Error('upstream response private');
  return { text: reply || 'Open Monday & Friday.', usage: { input: 50, output: 10 }, model: 'claude-sonnet-5-5' };
};
async function setup() {
  reply = '';
  const t = await phoneTenant('owner@example.com', { route: 'voice_ai', extra: { record_calls: '0' } });
  await llm.saveAiSettings(t.scope, { enabled: '1' });
  const { id } = await voice.saveVoiceAgent(t.scope, { name: 'Team', instructions: 'We open on Monday and Friday.', transfer_number: '+15025559999', use_kb: '0' });
  const version = approvalVersion(await voice.readVoiceAgent(t.scope, id));
  const deploy = (member = t, extra = {}) => member.b.post('/crm/ai-employee?format=json&project=' + t.projectId, { action: 'voice-deploy', tab: 'voice', agent_id: id, number_id: t.number.id, approve_voice: '1', approval_version: version, ...extra });
  assert.equal((await deploy()).statusCode, 409);
  await voice.testVoiceAgent(t.scope, { agent_id: id, caller_says: 'Hi' });
  const admin = await addUser(t, 'admin', 'admin@example.com');
  assert.equal((await deploy(admin)).statusCode, 403);
  assert.equal((await deploy(t, { approve_voice: '' })).statusCode, 400);
  assert.equal((await deploy(t, { approval_version: 'stale' })).statusCode, 409);
  const result = await deploy();
  assert.equal(result.statusCode, 200, result.body);
  requests = [];
  const ask = async (sid, previous, params = {}, sig) => {
    const query = previous ? previous.match(/\?voice_step=[a-f0-9]{32}/)?.[0] : '';
    if (previous) assert.ok(query, previous);
    return hook(t.number, 'voice', { AccountSid: 'AC' + 'a'.repeat(32), From: '+15025550112', To: t.number.e164, CallSid: 'CA' + String(sid).padStart(32, '0'), ...params }, { tok: t.tok, query, sig });
  };
  return { t, ask, id, deploy, admin };
}

test('signed Twilio callback requires consent, one spend per turn and explicit safe handoff', async () => {
  const { ask } = await setup();
  const first = (await ask(1)).body;
  assert.match(first, /input="dtmf"/);
  assert.doesNotMatch(first, /<Record|<Dial/);
  assert.equal((await ask(1, first, { Digits: '1' }, 'forged')).statusCode, 403);
  assert.doesNotMatch((await ask(2, first, { Digits: '1' })).body, /speech dtmf/);
  const consent = (await ask(1, first, { Digits: '1' })).body;
  assert.match(consent, /input="speech dtmf"/);
  assert.equal(requests.length, 0);
  const calls = await Promise.all([1, 2].map(() => ask(1, consent, { SpeechResult: 'When are you open?' })));
  const answer = calls.find(r => r.body.includes('Monday &amp; Friday'))?.body;
  assert.ok(answer, calls.map(r => r.body).join(' '));
  assert.equal(requests.length, 1);
  const handoff = (await ask(1, answer, { Digits: '0' })).body;
  assert.match(handoff, /<Number>\+15025559999<\/Number>/);
  assert.doesNotMatch(handoff, /record/i);
  assert.doesNotMatch((await ask(1, answer, { Digits: '0' })).body, /<Dial/);
});
test('speech without consent, opted out callers and voice switch changes fail closed', async () => {
  const { ask, t } = await setup();
  const first = (await ask(1)).body;
  assert.doesNotMatch((await ask(1, first, { SpeechResult: 'Hi' })).body, /input="speech|<Dial|<Record/);
  const start = (await ask(2)).body;
  const consent = (await ask(2, start, { Digits: '1' })).body;
  assert.doesNotMatch((await ask(2, consent, { SpeechResult: 'stop' })).body, /<Gather|<Dial/);
  const third = (await ask(3)).body;
  await P.saveSwitches(t.scope, { voice_live: 0 });
  assert.doesNotMatch((await ask(3, third, { Digits: '0' })).body, /<Gather|<Dial|<Record/);
  assert.equal(requests.length, 0);
});

test('owner sees approved numbers and metadata, callbacks expire on archive or changed routing', async () => {
  const { t, ask, id, deploy, admin } = await setup();
  const url = '/crm/ai-employee?tab=voice&project=' + t.projectId;
  const first = (await ask(1)).body;
  const page = await t.b.get(url);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Latest inbound calls/);
  assert.match(page.body, /name="approve_voice"/);
  assert.ok(!page.body.includes(t.number.token));
  assert.doesNotMatch((await admin.b.get(url)).body, /name="approve_voice"/);
  await P.updateNumber(t.scope, { number_id: t.number.id, record_calls: 1 });
  assert.equal((await deploy()).statusCode, 409);
  assert.doesNotMatch((await ask(1, first, { Digits: '1' })).body, /<Record|<Gather/);
  await P.updateNumber(t.scope, { number_id: t.number.id, record_calls: 0, forward_to: '+15025559888' });
  assert.equal((await deploy()).statusCode, 409);
  assert.doesNotMatch((await ask(1, first, { Digits: '0' })).body, /<Dial/);
  await P.updateNumber(t.scope, { number_id: t.number.id, forward_to: '+15025559999' });
  await voice.archiveVoiceAgent(t.scope, { agent_id: id });
  assert.doesNotMatch((await ask(1, first, { Digits: '0' })).body, /<Dial/);
  assert.equal(requests.length, 0);
});

test('bounded AI replies, previous answer context, no transcript in the turn log or unanswered knowledge report', async () => {
  const { ask, t } = await setup();
  let xml = (await ask(1, (await ask(1)).body, { Digits: '1' })).body;
  for (let i = 0; i < 4; i++) xml = (await ask(1, xml, { SpeechResult: 'What about Sunday?' })).body;
  assert.equal(requests.length, 4);
  assert.match(requests[1], /Open Monday/);
  assert.match(xml, /input="dtmf"/);
  assert.doesNotMatch((await ask(1, xml, { SpeechResult: 'One more' })).body, /<Gather|<Dial/);
  assert.equal(requests.length, 4);
  const row = await one('SELECT * FROM crm_voice_turns WHERE workspace_id=?', [t.workspaceId]);
  assert.doesNotMatch(JSON.stringify(row), /Sunday/);
  assert.ok(row.consent_at);
  assert.equal(row.turns, 4);
  assert.equal((await one("SELECT COUNT(*) AS n FROM crm_ai_usage WHERE workspace_id=? AND ref LIKE 'voice-inbound:%'", [t.workspaceId])).n, 4);
  assert.equal((await one("SELECT COUNT(*) AS n FROM crm_ai_kb_gaps WHERE workspace_id=?", [t.workspaceId])).n, 0);
});

test('provider failures, blocked responses and AI off offer a person without exposing private content or dialing automatically', async () => {
  const { ask, t } = await setup();
  for (const [i, value] of ['fail', '<Dial>1234</Dial>', 'HANDOFF'].entries()) {
    const first = (await ask(i + 1)).body;
    const consent = (await ask(i + 1, first, { Digits: '1' })).body;
    reply = value;
    const held = (await ask(i + 1, consent, { SpeechResult: 'What are your hours?' })).body;
    assert.match(held, /input="dtmf"/);
    assert.doesNotMatch(held, /private|<Dial|HANDOFF|1234/);
  }
  const first = (await ask(5)).body;
  const consent = (await ask(5, first, { Digits: '1' })).body;
  await llm.saveAiSettings(t.scope, { enabled: '0' });
  const held = (await ask(5, consent, { SpeechResult: 'Hi' })).body;
  assert.match(held, /input="dtmf"/);
  assert.equal(requests.length, 3);
  assert.match((await ask(5, held, { Digits: '0' })).body, /<Dial/);
});

test('cross-project approval, deactivation, expired or ended calls and revoked membership stop processing', async () => {
  const { ask, t, deploy } = await setup();
  const other = await phoneTenant('other@example.com', { number: '+15025550010', route: 'voice_ai' });
  assert.notEqual((await deploy(t, { number_id: other.number.id })).statusCode, 200);
  const first = (await ask(1)).body;
  assert.doesNotMatch((await ask(1, first, { Digits: '0', From: '+15025550113' })).body, /<Dial/);
  await q('UPDATE crm_voice_turns SET started_at=DATE_SUB(NOW(),INTERVAL 15 MINUTE) WHERE workspace_id=?', [t.workspaceId]);
  assert.doesNotMatch((await ask(1, first, { Digits: '0' })).body, /<Dial/);
  const second = (await ask(2)).body;
  await q('UPDATE crm_call_sessions SET ended_at=NOW() WHERE workspace_id=?', [t.workspaceId]);
  assert.doesNotMatch((await ask(2, second, { Digits: '0' })).body, /<Dial/);
  const third = (await ask(3)).body;
  config.crm.voiceBridge = false;
  assert.doesNotMatch((await ask(3, third, { Digits: '0' })).body, /<Dial|<Record/);
  config.crm.voiceBridge = true;
  await q("UPDATE workspace_members SET role='member' WHERE workspace_id=?", [t.workspaceId]);
  assert.doesNotMatch((await ask(3, third, { Digits: '0' })).body, /<Dial/);
  assert.equal(requests.length, 0);
});

test('metering cap closes speech and a caller can request a bounded transfer before consent', async () => {
  const { ask, t } = await setup();
  const initial = (await ask(1)).body;
  const transfer = (await ask(1, initial, { Digits: '0' })).body;
  assert.match(transfer, /timeLimit="900"/);
  assert.doesNotMatch(transfer, /<Record|<Gather/);
  const first = (await ask(2)).body;
  const consent = (await ask(2, first, { Digits: '1' })).body;
  await llm.saveAiSettings(t.scope, { plan: 'capped', monthly_cap_dollars: '1' });
  await llm.recordUsage(t.scope, { feature: 'voice', costMicro: 1000000 });
  const held = (await ask(2, consent, { SpeechResult: 'Hello' })).body;
  assert.match(held, /input="dtmf"/);
  assert.equal(requests.length, 0);
});

test('signed requests with the wrong subaccount or line never open a CRM session', async () => {
  const { t, ask } = await setup();
  for (const params of [{ AccountSid: '' }, { AccountSid: 'AC' + 'b'.repeat(32) }, { To: '+15025550127' }]) {
    assert.equal((await ask(14, null, params)).statusCode, 403);
  }
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_call_sessions WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId])).n, 0);
  assert.equal(requests.length, 0);
});

test('Field pause or expired grant blocks paid voice and human transfers on a running call', async () => {
  const { t, ask } = await setup();
  const { setWorkspaceApps } = await import('../src/entitlements.js');
  await setWorkspaceApps(t.workspaceId, ['crm', 'field'], { source: 'owner' });
  const prompt = (await ask(10)).body;
  const accepted = (await ask(10, prompt, { Digits: '1' })).body;
  assert.match(accepted, /speech dtmf/);
  await setWorkspaceApps(t.workspaceId, ['field'], { status: 'past_due' });
  assert.doesNotMatch((await ask(10, accepted, { SpeechResult: 'What hours?' })).body, /Gather|Dial/);
  assert.equal(requests.length, 0);
  await setWorkspaceApps(t.workspaceId, ['field'], { source: 'owner' });
  const next = (await ask(11)).body;
  assert.match(next, /consent/);
  await q("UPDATE workspace_apps SET ends_at=DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE workspace_id=? AND app='field'", [t.workspaceId]);
  assert.doesNotMatch((await ask(11, next, { Digits: '0' })).body, /Dial/);
});

test('a model cannot quote prices, promise service or leak sensitive digits through speech', async () => {
  const { ask } = await setup();
  for (const [i, value] of ['It costs $240.', 'We will be there Friday.', 'The margin is thirty percent.', 'Phone 502-555-0112.', 'We open on Wednesday.'].entries()) {
    const start = (await ask(i + 1)).body;
    const accepted = (await ask(i + 1, start, { Digits: '1' })).body;
    reply = value;
    const result = (await ask(i + 1, accepted, { SpeechResult: 'What are your hours?' })).body;
    assert.match(result, /input="dtmf"/);
    assert.ok(!result.includes(value));
  }
  assert.equal(requests.length, 5);
});

test('caller financial and contact data never enters model input', async () => {
  const { ask } = await setup();
  for (const [i, value] of ['Phone 502-555-0112', 'My account is 1234 1234 1234 1234', 'My PIN is 7890'].entries()) {
    const start = (await ask(i + 1)).body;
    const accepted = (await ask(i + 1, start, { Digits: '1' })).body;
    assert.match((await ask(i + 1, accepted, { SpeechResult: value })).body, /input="dtmf"/);
  }
  assert.equal(requests.length, 0);
});

test('only the public answer is shared and spoken, never internal instructions', async () => {
  const { ask } = await setup();
  const prompt = (await ask(1)).body;
  const accepted = (await ask(1, prompt, { Digits: '1' })).body;
  reply = 'Open Monday and Friday.';
  assert.match((await ask(1, accepted, { SpeechResult: 'Which days?' })).body, /Open Monday and Friday/);
  assert.deepEqual(JSON.parse(requests[0]).facts, ['We open on Monday and Friday.']);
});
