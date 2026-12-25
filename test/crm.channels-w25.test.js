// test/crm.channels-w25.test.js: W2.5 (GHL parity: domains, number checks, default phone preferences, port-in, number moves, A2P filing). Needs MariaDB:
// TEST_DATABASE_URL=.../rankhub_test_x node --test --test-concurrency=1 test/crm.channels-w25.test.js. The carrier and the registrar are stand-ins that record
// every call; nothing reaches Twilio or Namecheap, nothing is bought or filed. All names, numbers and addresses are fixtures.
// Every feature is checked three ways: it works, another workspace (and another project of the same workspace) cannot reach it, and a login that
// is not an owner or admin (or is limited to "my contacts and deals only") cannot change it or see more than its own.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.CRM_TWILIO_ENABLED = '1';
process.env.CRM_SEND_ENABLED = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { saveProjectConnection } = await import('../src/connections.js');
const store = await import('../src/crm/store.js');
const msg = await import('../src/crm/messaging.js');
const P = await import('../src/crm/phone/store.js');
const R = await import('../src/crm/phone/rules.js');
const W = await import('../src/crm/phone/w25.js');
const D = await import('../src/crm/phone/w25-defaults.js');
const out = await import('../src/crm/email-out.js');
const team = await import('../src/field/team.js');
const DW = await import('../src/sites/domains-w25.js');
const { useRegistrar } = await import('../src/sites/registrar.js');
const { setProviderFactory, createFake, setFakePortStatus } = await import('../src/crm/phone/provider.js');

let app; const fakes = new Map(); let adapter; let adapterLog; let transferWord; let sent = [];
const fakeMail = async (m) => { sent.push(m); return { sent: true, response: '250 ok FAKE' }; };
before(async () => {
  assert.ok(ok, 'test database must be available');
  app = await buildApp({ logger: false });
  setProviderFactory((creds) => { if (!fakes.has(creds.auth_token)) fakes.set(creds.auth_token, createFake({ authToken: creds.auth_token })); return fakes.get(creds.auth_token); });
});
after(async () => { setProviderFactory(null); useRegistrar(null); out.setTransport(null); W.setMxResolver(null); await app?.close(); await closePool(); });
beforeEach(async () => {
  await resetTables(); fakes.clear(); sent = [];
  config.crm.twilioEnabled = true; config.crm.sendEnabled = true; config.crm.numberLookup = false; config.crm.a2pFiling = false;
  config.registrar.maxPriceCents = 3000;
  setFakePortStatus('port_in_in_progress'); transferWord = 'Transfer in progress'; adapterLog = [];
  adapter = {
    name: 'fake', status: () => ({ configured: true, sandbox: true }),
    async search(domain) { adapterLog.push(['search', domain]); return [{ domain, available: !/taken/.test(domain), price_cents: 1148, currency: 'USD' }]; },
    async purchase(a) { adapterLog.push(['purchase', a.domain, a.price_cents, a.registrant?.email]); return { domain: a.domain, order_id: `ORD-${adapterLog.length}`, charged_cents: a.price_cents, over_confirmed: false }; },
    async transferQuote(domain) { adapterLog.push(['quote', domain]); return { price_cents: 1298, currency: 'USD' }; },
    async transfer(a) { adapterLog.push(['transfer', a.domain, a.epp_code]); if (/broken/.test(a.domain)) throw Object.assign(new Error('Registrar refused: domain is locked'), { crm: true, statusCode: 502 }); return { transfer_id: `T-${adapterLog.length}`, order_id: `O-${adapterLog.length}` }; },
    async transferStatus(id) { adapterLog.push(['status', id]); return { status: transferWord }; },
  };
  useRegistrar(adapter);
  out.setTransport(fakeMail, { configured: true });
  W.setMxResolver(async (d) => { if (/^nomail\./.test(d)) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); return [{ exchange: `mx.${d}`, priority: 10 }]; });
});

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
function member({ workspaceId, userId, projectId, role }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); };
  const act = (payload) => b.post(url('channels'), payload);
  const must = async (payload) => { const r = await act(payload); assert.equal(r.statusCode, 200, r.body.slice(0, 400)); return r.json().result; };
  return { workspaceId, userId, projectId, role, b, read, act, must, scope: { workspaceId, projectId, userId, role }, tok: `tok-${workspaceId}` };
}
async function tenant(name = 'owner', { connect = true } = {}) {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `${name}${seq}@example.com`, password: 'longenough123', workspaceName: `WS ${name} ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w25-${seq}.example`]);
  const t = member({ workspaceId, userId, projectId: Number(p.insertId), role: 'owner' });
  if (connect) await saveProjectConnection(workspaceId, t.projectId, 'twilio', { account_sid: `AC${String(seq).padStart(32, 'b')}`, auth_token: t.tok });
  await q("INSERT INTO crm_workspace_settings (workspace_id, quiet_start, quiet_end, quiet_tz, outbound_email, track_opens, sender_email) VALUES (?,'00:00','00:00','America/New_York',1,0,'office@roof.example') ON DUPLICATE KEY UPDATE quiet_start='00:00', quiet_end='00:00', outbound_email=1, track_opens=0, sender_email='office@roof.example'", [workspaceId]);
  await P.saveSwitches(t.scope, { sms_live: 1, voice_live: 1 });
  return t;
}
async function addUser(t, role, name, permissions = null) {
  seq += 1;
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `m${seq}@example.com`, name, hashPassword('longenough123'), role]);
  const id = Number(r.insertId);
  if (permissions) { const fr = await team.createRole(t.scope, { name: `Role ${seq}`, permissions }); await team.setUserRole(t.scope, { user_id: id, role_id: fr.id }); }
  return member({ workspaceId: t.workspaceId, userId: id, projectId: t.projectId, role });
}
async function secondProject(t) {
  seq += 1;
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', `w25b-${seq}.example`]);
  return member({ workspaceId: t.workspaceId, userId: t.userId, projectId: Number(p.insertId), role: t.role });
}
const fake = (t) => { if (!fakes.has(t.tok)) fakes.set(t.tok, createFake({ authToken: t.tok })); return fakes.get(t.tok); };
const calls = (t, name) => fake(t).log.filter((l) => l.name === name);
async function number(t, e164 = '(502) 555-3000') { const { id } = await P.addNumber(t.scope, { e164, label: 'Main' }); return P.getNumber(t.scope, id); }
async function contact(t, name, phone, email = null) { return store.createContactTx(t.scope, { name, phone, ...(email ? { email } : {}) }); }
async function draft(t, c, channel = 'sms', extra = {}) {
  const { id: conversation_id } = await msg.openConversation(t.scope, { contact_id: c.id, channel });
  return (await msg.saveDraft(t.scope, { conversation_id, body: 'Hello from the shop', ...extra })).id;
}
const sid = (p, n) => `${p}${String(n).padStart(32, '0')}`;
const contactInfo = { first_name: 'Pat', last_name: 'Example', address1: '1 Main St', city: 'Richmond', state: 'KY', postal_code: '40475', country: 'US', phone: '(502) 555-3333', email: 'pat@example.com' };

// ---------------- default phone preferences (D-A1-112) ----------------
test('default phone preferences: a new number starts with them; numbers already there are untouched until pushed; owners and admins only', async () => {
  const a = await tenant('a'); const rep = await addUser(a, 'member', 'Riley Rep');
  const before = await number(a, '(502) 555-3001');
  assert.equal(before.forward_ring_seconds, 20, 'built-in value with no defaults saved');
  assert.equal((await rep.act({ action: 'save-defaults', forward_ring_seconds: 40 })).statusCode, 403);
  assert.equal((await a.act({ action: 'save-defaults', forward_ring_seconds: 99 })).statusCode, 400);
  assert.equal((await a.act({ action: 'save-defaults' })).statusCode, 400, 'nothing chosen');
  await a.must({ action: 'save-defaults', route: 'voicemail', forward_ring_seconds: 40, record_calls: 1, missed_call_textback: 1, textback_body: 'Sorry we missed you' });
  const n2 = await number(a, '(502) 555-3002');
  assert.deepEqual([n2.route, n2.forward_ring_seconds, n2.record_calls, n2.missed_call_textback, n2.textback_body], ['voicemail', 40, 1, 1, 'Sorry we missed you']);
  assert.equal((await P.getNumber(a.scope, before.id)).forward_ring_seconds, 20, 'an existing number is not rewritten');
  assert.equal((await a.act({ action: 'apply-defaults' })).statusCode, 400, 'pushing needs a confirm');
  const pushed = await a.must({ action: 'apply-defaults', confirm: 1 });
  assert.ok(pushed.updated >= 1);
  assert.equal((await P.getNumber(a.scope, before.id)).forward_ring_seconds, 40);
  const bought = await P.buyNumber(a.scope, { e164: '+15025550111', confirm: 1 });
  assert.equal((await P.getNumber(a.scope, bought.id)).record_calls, 1, 'a bought number gets them too');
  const view = await a.read('channels', '&tab=defaults');
  assert.equal(view.extra.defaults.source, 'own'); assert.equal(view.extra.defaults.effective.forward_ring_seconds, 40);
  await a.must({ action: 'clear-defaults' });
  assert.equal((await number(a, '(502) 555-3003')).forward_ring_seconds, 20);
});
test('default phone preferences: another workspace never sees or gets them; a sub-account inherits its agency\'s until it saves its own', async () => {
  const agency = await tenant('agency'); const other = await tenant('other'); const sub = await tenant('sub');
  await q('UPDATE workspaces SET parent_workspace_id=? WHERE id=?', [agency.workspaceId, sub.workspaceId]);
  await agency.must({ action: 'save-defaults', forward_ring_seconds: 45, whisper: 'Agency line' });
  assert.equal((await number(other, '(502) 555-3010')).forward_ring_seconds, 20);
  assert.equal((await other.read('channels', '&tab=defaults')).extra.defaults.source, 'none');
  const inherited = await number(sub, '(502) 555-3011');
  assert.deepEqual([inherited.forward_ring_seconds, inherited.whisper], [45, 'Agency line']);
  assert.equal((await sub.read('channels', '&tab=defaults')).extra.defaults.source, 'agency');
  await sub.must({ action: 'save-defaults', forward_ring_seconds: 10 });
  assert.equal((await number(sub, '(502) 555-3012')).forward_ring_seconds, 10, 'its own defaults win');
  assert.equal((await number(agency, '(502) 555-3013')).forward_ring_seconds, 45, 'and do not change the agency');
});

// ---------------- number checks (D-A1-103) and caller lookup (D-A1-109) ----------------
test('first-text check: off by default; on, a malformed number is held with its reason and a good one goes; replies and later texts are never checked', async () => {
  const t = await tenant('a'); await number(t);
  const bad = await contact(t, 'Bad Number', '(502) 555-0123'); const good = await contact(t, 'Good Number', '(502) 555-2345');
  for (const c of [bad, good]) await msg.setConsent(t.scope, { contact_id: c.id, channel: 'sms', status: 'granted', source: 'Signed form' });
  assert.equal((await msg.requestSend(t.scope, { message_id: await draft(t, bad) })).sent, true, 'off: today\'s behaviour');
  const rep = await addUser(t, 'member', 'Riley Rep');
  assert.equal((await rep.act({ action: 'save-checks', phone_check: 1 })).statusCode, 403);
  await t.must({ action: 'save-checks', phone_check: 1 });
  const bad2 = await contact(t, 'Bad Two', '(502) 111-2345'); await msg.setConsent(t.scope, { contact_id: bad2.id, channel: 'sms', status: 'granted', source: 'Signed form' });
  const held = await msg.requestSend(t.scope, { message_id: await draft(t, bad2) });
  assert.equal(held.status, 'blocked'); assert.match(held.reason, /cannot be texted \(invalid exchange\)/);
  assert.equal((await msg.requestSend(t.scope, { message_id: await draft(t, good) })).sent, true);
  assert.equal((await msg.requestSend(t.scope, { message_id: await draft(t, good, 'sms', { body: 'Second text' }) })).sent, true, 'only the first text to a contact is checked');
  assert.equal(calls(t, 'lookupNumber').length, 0, 'no carrier lookup while CRM_NUMBER_LOOKUP is off');
});
test('carrier lookup: needs the server flag, the Twilio connection and the daily limit; an answer is kept and never bought twice; a landline is held only when asked', async () => {
  const t = await tenant('a'); const none = await tenant('none', { connect: false }); await number(t);
  const lookup = (who, n, extra = {}) => who.must({ action: 'lookup-number', number: n, ...extra });
  assert.match((await lookup(t, '(502) 555-2222')).skipped, /CRM_NUMBER_LOOKUP/);
  assert.equal(calls(t, 'lookupNumber').length, 0);
  config.crm.numberLookup = true;
  assert.match((await lookup(none, '(502) 555-2222')).skipped, /no Twilio connection/);
  const r = await lookup(t, '(502) 555-2222');
  assert.deepEqual([r.line_type, r.caller_name, r.caller_type, r.spam_risk, r.fresh], ['mobile', 'ACME ROOFING', 'business', 'none', true]);
  assert.equal((await lookup(t, '(502) 555-2222')).fresh, false, 'the kept answer is reused');
  assert.equal(calls(t, 'lookupNumber').length, 1);
  assert.equal((await lookup(t, '(502) 555-2222', { refresh: 1 })).fresh, true); assert.equal(calls(t, 'lookupNumber').length, 2);
  assert.equal((await lookup(t, '(502) 555-9999')).spam_risk, 'high');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_number_lookups WHERE workspace_id=?', [none.workspaceId])).n), 0, 'another workspace holds none of it');
  await t.must({ action: 'save-checks', lookup_daily_cap: 2 });
  assert.match((await lookup(t, '(502) 555-4444')).skipped, /daily lookup limit \(2\)/);
  assert.equal((await t.act({ action: 'save-checks', lookup_daily_cap: 0 })).statusCode, 400);
  await t.must({ action: 'save-checks', lookup_daily_cap: 50, phone_check: 1, block_landline: 1 });
  const land = await contact(t, 'Landline Larry', '(502) 555-1111'); await msg.setConsent(t.scope, { contact_id: land.id, channel: 'sms', status: 'granted', source: 'Signed form' });
  const held = await msg.requestSend(t.scope, { message_id: await draft(t, land) });
  assert.equal(held.status, 'blocked'); assert.match(held.reason, /landline/);
  await t.must({ action: 'save-checks', block_landline: 0 });
  assert.equal((await msg.requestSend(t.scope, { message_id: held.id })).sent, true, 'with the landline option off it goes');
});
test('a lookup that fails never stops a text', async () => {
  const t = await tenant('a'); await number(t); config.crm.numberLookup = true;
  await t.must({ action: 'save-checks', phone_check: 1, block_landline: 1 });
  fake(t).lookupNumber = async () => { throw new Error('carrier down'); };
  const c = await contact(t, 'Casey', '(502) 555-2345'); await msg.setConsent(t.scope, { contact_id: c.id, channel: 'sms', status: 'granted', source: 'Signed form' });
  assert.equal((await msg.requestSend(t.scope, { message_id: await draft(t, c) })).sent, true);
});
test('first-email check: an address whose domain has no mail server is held; a good one goes; the answer is kept; later emails are not checked', async () => {
  const t = await tenant('a');
  const mk = async (name, email) => { const c = await contact(t, name, '(502) 555-2345', email); await msg.setConsent(t.scope, { contact_id: c.id, channel: 'email', status: 'granted', source: 'Signed form' }); return c; };
  const sendTo = async (c, body = 'Hi there') => { const id = await draft(t, c, 'email', { subject: 'Hello', body }); return out.deliver(t.workspaceId, id, { projectId: t.projectId }); };
  const nomail = await mk('No Mail', 'pat@nomail.example');
  assert.equal((await sendTo(nomail)).sent, true, 'off: today\'s behaviour');
  const nomail2 = await mk('No Mail Two', 'sam@nomail.example');
  await t.must({ action: 'save-checks', email_check: 1 });
  const held = await sendTo(nomail2);
  assert.equal(held.status, 'blocked'); assert.match(held.reason, /cannot be used.*no mail server/i);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_send_checks WHERE workspace_id=? AND channel='email' AND result='invalid'", [t.workspaceId])).n), 1);
  const good = await mk('Good Mail', 'ok@good.example');
  assert.equal((await sendTo(good)).sent, true);
  W.setMxResolver(async () => { throw Object.assign(new Error('dns down'), { code: 'ESERVFAIL' }); });
  assert.equal((await sendTo(good, 'Second email')).sent, true, 'only the first email is checked');
  const soft = await mk('Soft Fail', 'lee@soft.example');
  assert.equal((await sendTo(soft)).sent, true, 'a domain that cannot be checked right now is not held');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_send_checks WHERE workspace_id=? AND target=?', [t.workspaceId, 'lee@soft.example'])).n), 0, 'and is not remembered as checked');
});
test('inbound caller lookup: name and risk are stored only when switched on; the calls list shows them; another workspace and a restricted login see only what they own', async () => {
  const t = await tenant('a'); const other = await tenant('other'); config.crm.numberLookup = true;
  const num = await number(t); await P.updateNumber(t.scope, { number_id: num.id, route: 'forward', forward_to: '+15025559998' });
  const n = await P.getNumber(t.scope, num.id);
  const call = (from, n2) => app.inject({ method: 'POST', url: `/hooks/phone/${n.token}/voice`, payload: new URLSearchParams({ From: from, To: n.e164, CallSid: sid('CA', n2), CallStatus: 'ringing' }).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': R.twilioSignature(t.tok, `${config.appUrl}/hooks/phone/${n.token}/voice`, { From: from, To: n.e164, CallSid: sid('CA', n2), CallStatus: 'ringing' }) } });
  assert.equal((await call('+15025552222', 1)).statusCode, 200);
  assert.equal(calls(t, 'lookupNumber').length, 0, 'switch off: no lookup');
  await t.must({ action: 'save-checks', inbound_lookup: 1 });
  assert.equal((await call('+15025559999', 2)).statusCode, 200);
  const row = await one('SELECT * FROM crm_number_lookups WHERE workspace_id=? AND e164=?', [t.workspaceId, '+15025559999']);
  assert.equal(row.spam_risk, 'high');
  const callers = (await t.read('channels', '&tab=checks')).extra.callers;
  assert.deepEqual(callers.map((c) => [c.peer, c.spam_risk]).sort(), [['+15025552222', null], ['+15025559999', 'high']]);
  assert.equal((await other.read('channels', '&tab=checks')).extra.callers.length, 0);
  const rep = await addUser(t, 'member', 'Riley Rep', ['jobs.view', 'crm.assigned_only']);
  const repView = await rep.read('channels', '&tab=checks');
  assert.deepEqual([repView.extra.callers.length, repView.extra.canManage, repView.extra.settings], [0, false, null], 'a restricted login sees none of the callers, and no settings');
  const mine = await one('SELECT contact_id FROM crm_call_sessions WHERE workspace_id=? AND peer=?', [t.workspaceId, '+15025559999']);
  await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [rep.userId, mine.contact_id]);
  assert.deepEqual((await rep.read('channels', '&tab=checks')).extra.callers.map((c) => c.peer), ['+15025559999']);
  assert.equal((await rep.act({ action: 'lookup-number', number: '(502) 555-2222' })).statusCode, 403);
});

// ---------------- domains: buy (S-371), transfer in (S-372), pointing (GHL-129) ----------------
const buy = (t, domain, extra = {}) => t.act({ action: 'buy-domain', domain, confirm: 1, confirm_price_cents: 1148, ...contactInfo, ...extra });
test('buy a domain: nothing is bought without a registrar, a typed price that matches, a purchase limit and the owner\'s details', async () => {
  const t = await tenant('a'); const rep = await addUser(t, 'member', 'Riley Rep');
  useRegistrar(null);
  const noReg = await t.act({ action: 'search-domain', domain: 'newname.com' });
  assert.equal(noReg.statusCode, 409); assert.match(noReg.body, /No registrar/);
  useRegistrar(adapter);
  assert.equal((await rep.act({ action: 'search-domain', domain: 'newname.com' })).statusCode, 403);
  const found = await t.must({ action: 'search-domain', domain: 'newname.com' });
  assert.deepEqual([found.available, found.price_cents, found.within_ceiling], [true, 1148, true]);
  assert.equal((await t.act({ action: 'search-domain', domain: '127.0.0.1' })).statusCode, 400);
  assert.equal((await t.act({ action: 'search-domain', domain: 'x.localhost' })).statusCode, 400);
  assert.equal((await buy(t, 'newname.com', { confirm: '' })).statusCode, 400, 'no confirm');
  assert.equal((await buy(t, 'newname.com', { confirm_price_cents: '' })).statusCode, 400, 'no price');
  assert.equal((await buy(t, 'newname.com', { confirm_price_cents: 1000 })).statusCode, 409, 'the price changed');
  assert.equal((await buy(t, 'newname.com', { first_name: '' })).statusCode, 400, 'owner of record is required');
  assert.equal((await buy(t, 'taken-name.com')).statusCode, 409, 'not available');
  config.registrar.maxPriceCents = 1000;
  assert.match((await buy(t, 'newname.com')).body, /purchase limit/);
  config.registrar.maxPriceCents = 0;
  assert.match((await buy(t, 'newname.com')).body, /No purchase limit/);
  config.registrar.maxPriceCents = 3000;
  assert.equal(adapterLog.filter((l) => l[0] === 'purchase').length, 0, 'every refusal happened before the registrar was asked to charge');
  assert.equal((await rep.act({ action: 'buy-domain', domain: 'newname.com', confirm: 1, confirm_price_cents: 1148, ...contactInfo })).statusCode, 403);
  const done = await t.must({ action: 'buy-domain', domain: 'newname.com', confirm: 1, confirm_price_cents: 1148, ...contactInfo });
  assert.match(done.order_id, /^ORD-/); assert.ok(done.site_domain_id);
  assert.deepEqual(adapterLog.filter((l) => l[0] === 'purchase'), [['purchase', 'newname.com', 1148, 'pat@example.com']]);
  const dom = await one('SELECT * FROM site_domains WHERE id=?', [done.site_domain_id]);
  assert.deepEqual([dom.workspace_id, dom.project_id, dom.status, dom.domain], [t.workspaceId, t.projectId, 'pending', 'newname.com'], 'connected to this project, still waiting for the TXT proof');
  assert.equal((await buy(t, 'newname.com')).statusCode, 409, 'a second purchase of the same name is refused');
  const view = await t.read('channels');
  assert.equal(view.extra.purchases.length, 1); assert.equal(view.extra.purchases[0].price_cents, 1148);
});
test('buy a domain: five a day at most, and a name belongs to one account', async () => {
  const a = await tenant('a'); const b = await tenant('b');
  for (let i = 0; i < DW.MAX_PURCHASES_PER_DAY; i++) assert.equal((await buy(a, `shop${i}.com`)).statusCode, 200);
  assert.equal((await buy(a, 'shop-extra.com')).statusCode, 429);
  assert.equal((await buy(b, 'shop0.com')).statusCode, 409, 'already connected to an account');
  assert.equal((await buy(b, 'shop-b.com')).statusCode, 200);
  assert.equal((await b.read('channels')).extra.purchases.length, 1, 'another workspace sees only its own purchases');
  const second = await secondProject(b);
  assert.equal((await second.read('channels')).extra.purchases.length, 0, 'and another project of the same workspace sees none');
});
test('transfer a domain in: quote, typed price, the code is passed on and never stored, progress is read from the registrar and a finished transfer is connected', async () => {
  const t = await tenant('a'); const rep = await addUser(t, 'member', 'Riley Rep');
  const go = (extra = {}) => t.act({ action: 'start-transfer', domain: 'oldsite.com', epp_code: 'Ab12!xYzSecret', confirm_price_cents: 1298, confirm: 1, ...extra });
  assert.equal((await t.must({ action: 'quote-transfer', domain: 'oldsite.com' })).price_cents, 1298);
  assert.equal((await rep.act({ action: 'quote-transfer', domain: 'oldsite.com' })).statusCode, 403);
  assert.equal((await go({ confirm: '' })).statusCode, 400);
  assert.equal((await go({ epp_code: 'has space' })).statusCode, 400);
  assert.equal((await go({ confirm_price_cents: 1 })).statusCode, 409, 'the price changed');
  config.registrar.maxPriceCents = 1000; assert.equal((await go()).statusCode, 409); config.registrar.maxPriceCents = 3000;
  assert.equal(adapterLog.filter((l) => l[0] === 'transfer').length, 0);
  assert.equal((await rep.act({ action: 'start-transfer', domain: 'oldsite.com', epp_code: 'Ab12!xYzSecret', confirm_price_cents: 1298, confirm: 1 })).statusCode, 403);
  const started = await (async () => { const r = await go(); assert.equal(r.statusCode, 200, r.body); return r.json().result; })();
  assert.equal(started.status, 'submitted');
  assert.deepEqual(adapterLog.filter((l) => l[0] === 'transfer'), [['transfer', 'oldsite.com', 'Ab12!xYzSecret']]);
  const row = await one('SELECT * FROM site_domain_transfers WHERE id=?', [started.id]);
  assert.ok(!JSON.stringify(row).includes('Ab12!xYzSecret'), 'the authorization code is not stored');
  assert.equal((await go()).statusCode, 409, 'a second start while one is open');
  const r1 = await t.must({ action: 'refresh-transfer', transfer_id: started.id });
  assert.deepEqual([r1.status, r1.changed], ['pending', true]);
  const second = await secondProject(t);
  assert.equal((await second.act({ action: 'refresh-transfer', transfer_id: started.id })).statusCode, 404, 'another project cannot reach it');
  const other = await tenant('b');
  assert.equal((await other.act({ action: 'refresh-transfer', transfer_id: started.id })).statusCode, 404, 'nor another workspace');
  assert.equal((await other.read('channels')).extra.transfers.length, 0);
  transferWord = 'Transfer Completed';
  const r2 = await t.must({ action: 'refresh-transfer', transfer_id: started.id });
  assert.equal(r2.status, 'completed'); assert.ok(r2.site_domain_id);
  assert.equal((await one('SELECT status FROM site_domains WHERE id=?', [r2.site_domain_id])).status, 'pending', 'connected, still waiting for the TXT proof');
  assert.equal((await t.must({ action: 'refresh-transfer', transfer_id: started.id })).changed, false);
});
test('transfer a domain in: a refusal is recorded and can be retried; only an unaccepted transfer can be dropped', async () => {
  const t = await tenant('a');
  const r = await t.act({ action: 'start-transfer', domain: 'broken.com', epp_code: 'Ab12!xYz', confirm_price_cents: 1298, confirm: 1 });
  assert.equal(r.statusCode, 502); assert.match(r.body, /locked/);
  const row = await one("SELECT * FROM site_domain_transfers WHERE workspace_id=? AND domain='broken.com'", [t.workspaceId]);
  assert.deepEqual([row.status, /locked/.test(row.last_error)], ['failed', true]);
  assert.equal((await t.must({ action: 'cancel-transfer', transfer_id: row.id })).cancelled, true);
  const ok2 = await t.must({ action: 'start-transfer', domain: 'oldsite.com', epp_code: 'Ab12!xYz', confirm_price_cents: 1298, confirm: 1 });
  assert.equal((await t.act({ action: 'cancel-transfer', transfer_id: ok2.id })).statusCode, 409, 'an accepted transfer is cancelled at the registrar');
});
test('where a domain points: a private address is refused with the network guard; a CNAME or address match to this app counts; nothing else does', async () => {
  const t = await tenant('a'); const other = await tenant('b');
  const d = await t.must({ action: 'search-domain', domain: 'x.com' }); assert.ok(d);
  const { addDomain, appHost } = await import('../src/sites/domains.js');
  const dom = await addDomain(t.scope, { domain: 'www.pointer.com' });
  const res = (o) => ({ resolveCname: async () => { if (!o.cname) throw new Error('none'); return o.cname; }, resolve4: async (h) => (h === appHost() ? o.mine || [] : o.a || []), resolve6: async () => [] });
  assert.equal((await DW.checkPointing(t.scope, { domain_id: dom.id }, { resolver: res({ a: ['10.0.0.5'] }) })).points_here, false);
  assert.match((await DW.checkPointing(t.scope, { domain_id: dom.id }, { resolver: res({ a: ['10.0.0.5'] }) })).detail, /private or internal/);
  assert.match((await DW.checkPointing(t.scope, { domain_id: dom.id }, { resolver: res({ a: ['169.254.169.254'] }) })).detail, /private or internal/);
  assert.equal((await DW.checkPointing(t.scope, { domain_id: dom.id }, { resolver: res({ cname: [`${appHost()}.`] }) })).points_here, true);
  assert.equal((await DW.checkPointing(t.scope, { domain_id: dom.id }, { resolver: res({ a: ['203.0.113.7'], mine: ['203.0.113.7'] }) })).points_here, true);
  const away = await DW.checkPointing(t.scope, { domain_id: dom.id }, { resolver: res({ a: ['203.0.113.50'], mine: ['203.0.113.7'] }) });
  assert.deepEqual([away.points_here, /somewhere else/.test(away.detail)], [false, true]);
  assert.match((await DW.checkPointing(t.scope, { domain_id: dom.id }, { resolver: res({}) })).detail, /No address record/);
  await assert.rejects(DW.checkPointing(other.scope, { domain_id: dom.id }, { resolver: res({}) }), /not found/i);
});

// ---------------- port-in and number moves (D-A1-110) ----------------
const portForm = { action: 'save-port', e164: '(502) 555-3500', current_carrier: 'Old Carrier', account_name: 'Pat Example', service_address: '1 Main St, Richmond, KY 40475', account_number: 'ACCT-98765', pin: 'pin4321' };
test('port-in: the account number and PIN are sealed and never shown; the filing is recorded with the typed authorization; status comes from the carrier; the arrived number gets the defaults', async () => {
  const t = await tenant('a'); const rep = await addUser(t, 'member', 'Riley Rep');
  await t.must({ action: 'save-defaults', forward_ring_seconds: 33 });
  assert.equal((await rep.act(portForm)).statusCode, 403);
  assert.equal((await t.act({ ...portForm, pin: 'bad pin!' })).statusCode, 400);
  const saved = await t.must(portForm);
  const row = await one('SELECT * FROM crm_port_requests WHERE id=?', [saved.id]);
  assert.ok(row.secret && !row.secret.includes('ACCT-98765') && !row.secret.includes('pin4321'), 'sealed');
  const view = await t.read('channels', '&tab=numbers');
  assert.equal(view.extra.ports.length, 1); assert.equal(view.extra.ports[0].has_secret, true);
  assert.ok(!JSON.stringify(view).includes('ACCT-98765') && !JSON.stringify(view).includes('pin4321'), 'never returned');
  assert.equal((await t.act(portForm)).statusCode, 409, 'one open port per number');
  assert.equal((await t.act({ action: 'file-port', port_id: saved.id, provider_sid: 'KW' + 'a'.repeat(32) })).statusCode, 400, 'the typed authorization is required');
  assert.equal((await t.act({ action: 'file-port', port_id: saved.id, loa_name: 'Pat Example', provider_sid: 'x' })).statusCode, 400);
  assert.equal((await t.act({ action: 'refresh-port', port_id: saved.id })).statusCode, 200, 'a draft has nothing to check');
  assert.equal((await t.must({ action: 'file-port', port_id: saved.id, loa_name: 'Pat Example', provider_sid: 'KW' + 'a'.repeat(32) })).status, 'submitted');
  const filed = await one('SELECT * FROM crm_port_requests WHERE id=?', [saved.id]);
  assert.deepEqual([filed.loa_name, !!filed.loa_signed_at], ['Pat Example', true]);
  assert.equal((await t.act({ action: 'complete-port', port_id: saved.id })).statusCode, 409, 'not before the carrier says completed');
  assert.equal((await t.must({ action: 'refresh-port', port_id: saved.id })).status, 'in_review');
  assert.equal(calls(t, 'getPortStatus').length, 1);
  const other = await tenant('b'); const second = await secondProject(t);
  for (const who of [other, second]) assert.equal((await who.act({ action: 'refresh-port', port_id: saved.id })).statusCode, 404, 'another workspace or project cannot reach it');
  assert.equal((await other.read('channels', '&tab=numbers')).extra.ports.length, 0);
  setFakePortStatus('port_in_completed');
  assert.equal((await t.must({ action: 'refresh-port', port_id: saved.id })).status, 'completed');
  const done = await t.must({ action: 'complete-port', port_id: saved.id });
  const n = await P.getNumber(t.scope, done.number_id);
  assert.deepEqual([n.source, n.e164, n.forward_ring_seconds], ['ported', '+15025553500', 33]);
  assert.match(done.urls.voice, new RegExp(`/hooks/phone/${n.token}/voice$`));
  assert.equal((await t.act({ action: 'complete-port', port_id: saved.id })).statusCode, 409, 'added once');
});
test('port-in: a number already on the account cannot be moved in again, and a draft can be cancelled', async () => {
  const t = await tenant('a'); await number(t, '(502) 555-3600');
  assert.equal((await t.act({ ...portForm, e164: '(502) 555-3600' })).statusCode, 409);
  const s = await t.must(portForm);
  assert.equal((await t.must({ action: 'cancel-port', port_id: s.id })).cancelled, true);
  assert.equal((await t.must(portForm)).id > s.id, true, 'a cancelled port frees the number for a new one');
});
test('move a number: another project of the workspace, with a confirm; it leaves its pool and menu, takes a new webhook address, and other accounts are not revealed', async () => {
  const a = await tenant('a'); const second = await secondProject(a); const other = await tenant('other'); const rep = await addUser(a, 'member', 'Riley Rep');
  await saveProjectConnection(a.workspaceId, second.projectId, 'twilio', { account_sid: `AC${'c'.repeat(32)}`, auth_token: a.tok }); // the second project has its own connection, so the webhooks can be repointed
  const bought = await P.buyNumber(a.scope, { e164: '+15025550111', confirm: 1 });
  const before = await P.getNumber(a.scope, bought.id);
  await q('UPDATE crm_phone_numbers SET pool_id=NULL, ivr_id=NULL WHERE id=?', [bought.id]);
  const move = (who, extra = {}) => who.act({ action: 'move-number', number_id: bought.id, to_project_id: second.projectId, confirm: 1, ...extra });
  assert.equal((await move(rep)).statusCode, 403);
  assert.equal((await move(a, { confirm: '' })).statusCode, 400);
  assert.equal((await move(a, { to_project_id: a.projectId })).statusCode, 400, 'already there');
  assert.equal((await move(a, { to_project_id: other.projectId })).statusCode, 404, 'a project of another account looks like no project');
  assert.equal((await move(a, { to_project_id: 999999 })).statusCode, 404);
  const r = await move(a); assert.equal(r.statusCode, 200, r.body);
  const res = r.json().result;
  assert.deepEqual([res.moved, res.carrier, res.webhooks], [true, 'unchanged', 'updated']);
  const after = await one('SELECT * FROM crm_phone_numbers WHERE id=?', [bought.id]);
  assert.deepEqual([after.workspace_id, after.project_id, after.pool_id, after.ivr_id], [a.workspaceId, second.projectId, null, null]);
  assert.notEqual(after.token, before.token); assert.match(res.urls.sms, new RegExp(`/hooks/phone/${after.token}/sms$`));
  assert.equal(calls(a, 'configureNumber').length >= 1, true, 'the carrier\'s webhooks were pointed at the new address');
  assert.equal((await P.listNumbers(a.scope)).length, 0, 'gone from the first project');
  assert.equal((await P.listNumbers(second.scope)).length, 1);
  assert.equal((await a.act({ action: 'move-number', number_id: bought.id, to_project_id: a.projectId, confirm: 1 })).statusCode, 404, 'the first project no longer owns it');
});
test('move a number from an agency to its sub-account: both Twilio connections are needed; Twilio is asked to hand the number over; an unrelated account cannot be a target', async () => {
  const agency = await tenant('agency'); const sub = await tenant('sub'); const stranger = await tenant('stranger'); const bare = await tenant('bare', { connect: false });
  await q('UPDATE workspaces SET parent_workspace_id=? WHERE id IN (?,?)', [agency.workspaceId, sub.workspaceId, bare.workspaceId]);
  const bought = await P.buyNumber(agency.scope, { e164: '+15025550222', confirm: 1 });
  const view = await agency.read('channels', '&tab=numbers');
  assert.ok(view.extra.targets.some((x) => x.sub && x.id === sub.projectId), 'sub-accounts are offered as targets');
  assert.ok(!view.extra.targets.some((x) => x.id === stranger.projectId));
  const move = (to) => agency.act({ action: 'move-number', number_id: bought.id, to_project_id: to, confirm: 1 });
  assert.equal((await move(stranger.projectId)).statusCode, 404);
  assert.match((await move(bare.projectId)).body, /Both accounts need a Twilio connection/);
  assert.equal(calls(agency, 'moveNumberToAccount').length, 0);
  const r = await move(sub.projectId); assert.equal(r.statusCode, 200, r.body);
  assert.equal(calls(agency, 'moveNumberToAccount').length, 1);
  assert.match(calls(agency, 'moveNumberToAccount')[0].args.toAccountSid, /^AC/);
  const row = await one('SELECT workspace_id, project_id FROM crm_phone_numbers WHERE id=?', [bought.id]);
  assert.deepEqual([row.workspace_id, row.project_id], [sub.workspaceId, sub.projectId]);
  assert.equal((await sub.act({ action: 'move-number', number_id: bought.id, to_project_id: agency.projectId, confirm: 1 })).statusCode, 404, 'a sub-account cannot push a number up into its agency');
});

// ---------------- A2P filing (GHL-131) ----------------
const brand = { action: 'file-brand', customer_profile_sid: `BU${'1'.repeat(32)}`, a2p_profile_sid: `BU${'2'.repeat(32)}`, legal_name: 'Example Roofing LLC', confirm: 1 };
const campaign = { action: 'file-campaign', brand_sid: `BN${'3'.repeat(32)}`, messaging_service_sid: `MG${'4'.repeat(32)}`, use_case: 'CUSTOMER_CARE', description: 'Appointment reminders and job updates sent to customers who asked for them.', message_flow: 'Customers tick a box on our estimate form that agrees to receive texts.', message_samples: 'Hi Pat, your roof inspection is tomorrow at 9.\nReply STOP to opt out.', confirm: 1 };
test('A2P filing: off until the server flag is set; each filing needs a confirm; the registration is recorded as pending and refreshed from the carrier', async () => {
  const t = await tenant('a'); const rep = await addUser(t, 'member', 'Riley Rep'); const bare = await tenant('bare', { connect: false });
  assert.match((await t.act(brand)).body, /CRM_A2P_FILING/);
  assert.equal(calls(t, 'submitBrand').length, 0);
  config.crm.a2pFiling = true;
  assert.equal((await rep.act(brand)).statusCode, 403);
  assert.equal((await t.act({ ...brand, confirm: '' })).statusCode, 400);
  assert.equal((await t.act({ ...brand, a2p_profile_sid: 'nope' })).statusCode, 400);
  assert.match((await bare.act(brand)).body, /no Twilio connection/);
  const b = await t.must(brand);
  assert.match(b.brand_sid, /^BN/); assert.equal(b.status, 'pending');
  assert.deepEqual(calls(t, 'submitBrand')[0].args, { customer_profile_sid: brand.customer_profile_sid, a2p_profile_sid: brand.a2p_profile_sid, skip_automatic_vetting: false });
  assert.equal((await t.act({ ...campaign, confirm: '' })).statusCode, 400);
  assert.equal((await t.act({ ...campaign, use_case: 'SPAM' })).statusCode, 400);
  assert.equal((await t.act({ ...campaign, description: 'too short' })).statusCode, 400);
  const c = await t.must(campaign);
  assert.equal(c.status, 'pending');
  const regs = (await t.read('channels', '&tab=a2p')).extra.registrations;
  assert.deepEqual(regs.map((r) => [r.kind, r.status]), [['a2p_brand', 'pending'], ['a2p_campaign', 'pending']]);
  assert.equal(regs[1].provider_sid, campaign.messaging_service_sid, 'the campaign is read back by its messaging service');
  const refreshed = await P.refreshRegistrations(t.scope);
  assert.equal(refreshed.checked, 2);
  assert.equal((await P.listRegistrations(t.scope)).find((r) => r.kind === 'a2p_brand').status, 'approved', 'the status is whatever the carrier says');
  const other = await tenant('b');
  assert.deepEqual((await other.read('channels', '&tab=a2p')).extra.registrations.map((r) => r.status), ['not_started', 'not_started']);
});

// ---------------- the page ----------------
test('the page: every tab renders for an owner; a login that is not an owner or admin gets only the callers tab; unknown actions are refused', async () => {
  const t = await tenant('a'); const rep = await addUser(t, 'member', 'Riley Rep');
  for (const tab of ['domains', 'checks', 'defaults', 'numbers', 'a2p']) {
    const r = await t.b.get(`/crm/channels?project=${t.projectId}&tab=${tab}`);
    assert.equal(r.statusCode, 200, `${tab}: ${r.body.slice(0, 200)}`);
    assert.match(r.body, /Channel setup/); assert.match(r.body, /tool-foot/);
    assert.doesNotMatch(r.body, /[^.]confirm\(/, 'inline handlers use window.confirm');
  }
  const repPage = await rep.read('channels', '&tab=domains');
  assert.equal(repPage.extra.tab, 'checks'); assert.equal(repPage.extra.canManage, false);
  assert.equal((await t.act({ action: 'launch-missiles' })).statusCode, 400);
  assert.equal((await rep.act({ action: 'launch-missiles' })).statusCode, 400);
});
