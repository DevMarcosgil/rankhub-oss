// test/crm.channels-w25.pure.test.js: W2.5 (GHL parity: domains, number checks, default phone preferences, port-in, A2P filing). No database, no real network,
// no server: plain functions and injected fetch stand-ins. Nothing here talks to Twilio or Namecheap. All names, numbers and addresses are fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as W from '../src/crm/phone/w25-rules.js';
import { createTwilio } from '../src/crm/phone/twilio.js';
import { createNamecheap, namecheapConfigured, cleanContact } from '../src/sites/registrar-namecheap.js';
import { noRegistrar, buyDomain } from '../src/sites/registrar.js';
import { probeTls } from '../src/sites/domains.js';

const CFG = { provider: 'namecheap', apiUser: 'apiuser', apiKey: 'KEY-SECRET-123', userName: 'someone', clientIp: '203.0.113.9', sandbox: true, maxPriceCents: 3000 };
const AC = `AC${'a'.repeat(32)}`;

// ---------------- default phone preferences (D-A1-112) ----------------
test('default phone preferences: only known keys, ring time 5 to 60, a route from the short list, capabilities from the known four', () => {
  const ok = W.cleanPhonePrefs({ route: 'voicemail', forward_ring_seconds: '25', record_calls: 'on', whisper: 'Roofing call', capabilities: 'sms, voice' });
  assert.deepEqual(ok.value, { route: 'voicemail', forward_ring_seconds: 25, record_calls: 1, whisper: 'Roofing call', capabilities: 'sms,voice' });
  assert.match(W.cleanPhonePrefs({ route: 'ivr' }).error, /Route is one of/);
  for (const s of [4, 61, 'x', 1.5]) assert.match(W.cleanPhonePrefs({ forward_ring_seconds: s }).error, /5 to 60/);
  assert.match(W.cleanPhonePrefs({ capabilities: 'sms,fax' }).error, /Capabilities/);
  assert.match(W.cleanPhonePrefs({ whisper: 'x'.repeat(201) }).error, /too long/);
  assert.deepEqual(W.cleanPhonePrefs({ bogus: 1, e164: '+15025550123' }).value, {}, 'unknown fields (a number, a project id) are ignored, never stored');
});
test('a new number starts from the built-in values, then the saved defaults on top', () => {
  assert.equal(W.applyDefaults({}).forward_ring_seconds, 20);
  const v = W.applyDefaults({ forward_ring_seconds: 35, missed_call_textback: 1, textback_body: 'Sorry we missed you' });
  assert.deepEqual([v.forward_ring_seconds, v.missed_call_textback, v.textback_body, v.voicemail_enabled], [35, 1, 'Sorry we missed you', 1]);
});

// ---------------- number intelligence (D-A1-103, D-A1-109) ----------------
test('line types and risk words: unknown stays unknown, never a clean bill of health', () => {
  assert.deepEqual(['mobile', 'landline', 'fixedVoip', 'nonFixedVoip', 'tollFree', 'premium', 'pager', null, 'weird'].map(W.lineTypeOf), ['mobile', 'landline', 'voip', 'voip', 'toll_free', 'other', 'other', 'unknown', 'unknown']);
  assert.deepEqual([null, undefined, '', 'x', 0, 49, 50, 74, 75, 100].map(W.spamRiskOf), ['unknown', 'unknown', 'unknown', 'unknown', 'none', 'none', 'medium', 'medium', 'high', 'high']);
});
test('a Twilio Lookup answer becomes our shape; missing parts stay empty', () => {
  const v = W.lookupFromTwilio({ valid: true, line_type_intelligence: { type: 'landline', carrier_name: 'Example Telecom' }, caller_name: { caller_name: 'ACME ROOFING', caller_type: 'BUSINESS' }, sms_pumping_risk: { sms_pumping_risk_score: 82 } });
  assert.deepEqual(v, { valid: 1, line_type: 'landline', carrier: 'Example Telecom', caller_name: 'ACME ROOFING', caller_type: 'business', risk_score: 82, spam_risk: 'high' });
  const empty = W.lookupFromTwilio({});
  assert.deepEqual([empty.line_type, empty.caller_name, empty.risk_score, empty.spam_risk], ['unknown', '', null, 'unknown']);
  assert.equal(W.lookupFromTwilio({ valid: false }).valid, 0);
});
test('first text: shape errors always hold; a landline holds only when asked; a lookup that is missing never holds', () => {
  assert.equal(W.textDecision({ phone: '(502) 555-2345' }).ok, true);
  for (const bad of ['', '123', '(502) 555-2345 99999', '(111) 555-2345', '(502) 111-2345', '(502) 555-0123']) assert.equal(W.textDecision({ phone: bad }).ok, false, bad);
  const land = { valid: 1, line_type: 'landline' };
  assert.equal(W.textDecision({ phone: '(502) 555-2345', lookup: land }).ok, true);
  assert.match(W.textDecision({ phone: '(502) 555-2345', lookup: land, blockLandline: true }).reason, /landline/);
  assert.equal(W.textDecision({ phone: '(502) 555-2345', lookup: { valid: 1, line_type: 'mobile' }, blockLandline: true }).ok, true);
  assert.match(W.textDecision({ phone: '(502) 555-2345', lookup: { valid: 0, line_type: 'unknown' } }).reason, /not a working/);
});
test('first email: only an address that cannot receive mail is held; risky and unknown go through', () => {
  assert.equal(W.emailDecision({ result: 'invalid', reason: 'no mail server' }).ok, false);
  for (const result of ['valid', 'risky', 'unknown', undefined]) assert.equal(W.emailDecision({ result }).ok, true);
});

// ---------------- port-in (D-A1-110) ----------------
const portIn = { e164: '(502) 555-0123', current_carrier: 'Old Carrier', account_name: 'Pat Example', service_address: '1 Main St, Richmond, KY 40475' };
test('port request: US and Canada numbers only, account details required, PIN letters and digits, the secret returned for sealing and not in the public shape', () => {
  const ok = W.cleanPort({ ...portIn, account_number: '12345', pin: 'ab12', target_date: '2026-12-15' });
  assert.deepEqual([ok.value.e164, ok.value.target_date, ok.value.secret], ['+15025550123', '2026-12-15', { account_number: '12345', pin: 'ab12' }]);
  assert.equal(W.cleanPort(portIn).value.secret, null);
  assert.match(W.cleanPort({ ...portIn, e164: '+442071234567' }).error, /US and Canada/);
  assert.match(W.cleanPort({ ...portIn, current_carrier: '' }).error, /carrier/);
  assert.match(W.cleanPort({ ...portIn, account_name: '' }).error, /name on the account/);
  assert.match(W.cleanPort({ ...portIn, service_address: '' }).error, /service address/);
  assert.match(W.cleanPort({ ...portIn, pin: '12 34!' }).error, /PIN/);
  assert.match(W.cleanPort({ ...portIn, target_date: '2026-02-30' }).error, /date/);
});
test('carrier port words map to ours; an unknown word is "in review", never "completed"', () => {
  assert.deepEqual(['port_in_completed', 'Completed', 'port_in_rejected', 'exception', 'canceled', 'foc_date_confirmed', 'submitted', 'something new', ''].map(W.portStateFrom), ['completed', 'completed', 'rejected', 'rejected', 'cancelled', 'scheduled', 'submitted', 'in_review', 'in_review']);
});

// ---------------- A2P filing (GHL-131) ----------------
test('A2P brand filing needs the two Trust Hub bundle SIDs in the right shape', () => {
  assert.equal(W.cleanBrandFiling({ customer_profile_sid: `BU${'1'.repeat(32)}`, a2p_profile_sid: `BU${'2'.repeat(32)}` }).value.customer_profile_sid, `BU${'1'.repeat(32)}`);
  assert.match(W.cleanBrandFiling({ customer_profile_sid: 'x', a2p_profile_sid: `BU${'2'.repeat(32)}` }).error, /customer profile/);
  assert.match(W.cleanBrandFiling({ customer_profile_sid: `BU${'1'.repeat(32)}`, a2p_profile_sid: 'BU1' }).error, /A2P profile/);
});
test('A2P campaign filing: brand and service SIDs, a known use case, real descriptions, 1 to 5 samples', () => {
  const good = { brand_sid: `BN${'3'.repeat(32)}`, messaging_service_sid: `MG${'4'.repeat(32)}`, use_case: 'customer_care', description: 'Appointment reminders and job updates sent to customers who asked for them.', message_flow: 'Customers tick a box on our estimate form that agrees to receive texts.', message_samples: 'Hi Pat, your roof inspection is tomorrow at 9.\nReply STOP to opt out.', has_embedded_links: '1' };
  const ok = W.cleanCampaignFiling(good);
  assert.deepEqual([ok.value.use_case, ok.value.message_samples.length, ok.value.has_embedded_links, ok.value.has_embedded_phone], ['CUSTOMER_CARE', 2, true, false]);
  assert.match(W.cleanCampaignFiling({ ...good, use_case: 'SPAM' }).error, /Use case/);
  assert.match(W.cleanCampaignFiling({ ...good, description: 'short' }).error, /40 characters/);
  assert.match(W.cleanCampaignFiling({ ...good, message_samples: '' }).error, /1 to 5/);
  assert.match(W.cleanCampaignFiling({ ...good, message_samples: 'a\nb\nc\nd\ne\nf' }).error, /1 to 5/);
  assert.match(W.cleanCampaignFiling({ ...good, brand_sid: 'BN1' }).error, /brand SID/);
});

// ---------------- Twilio request shapes (against an injected fetch; never the live API) ----------------
function twilioStub(reply = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return { status: 200, ok: true, json: async () => reply }; };
  return { calls, t: createTwilio({ account_sid: AC, auth_token: 'tok' }, { fetchImpl }) };
}
test('Twilio lookup asks for exactly the fields named and nothing else; the number is encoded', async () => {
  const { t, calls } = twilioStub({ valid: true });
  await t.lookupNumber({ e164: '+15025550123', fields: ['line_type_intelligence', 'bogus_field', 'caller_name'] });
  assert.equal(calls[0].url, 'https://lookups.twilio.com/v2/PhoneNumbers/%2B15025550123?Fields=line_type_intelligence,caller_name');
  assert.equal(calls[0].init.method, 'GET');
});
test('Twilio brand and campaign filings use the documented endpoints and form fields', async () => {
  const { t, calls } = twilioStub({ sid: 'BN1', status: 'PENDING', campaign_status: 'IN_PROGRESS' });
  await t.submitBrand({ customer_profile_sid: 'BU1', a2p_profile_sid: 'BU2' });
  assert.equal(calls[0].url, 'https://messaging.twilio.com/v1/a2p/BrandRegistrations');
  const f = new URLSearchParams(calls[0].init.body);
  assert.deepEqual([f.get('CustomerProfileBundleSid'), f.get('A2PProfileBundleSid'), f.get('BrandType')], ['BU1', 'BU2', 'STANDARD']);
  await t.submitCampaign({ brand_sid: 'BN1', messaging_service_sid: 'MG1', use_case: 'MIXED', description: 'd', message_flow: 'm', message_samples: ['one', 'two'], has_embedded_links: true, has_embedded_phone: false });
  assert.equal(calls[1].url, 'https://messaging.twilio.com/v1/Services/MG1/Compliance/Usa2p');
  const g = new URLSearchParams(calls[1].init.body);
  assert.deepEqual([g.getAll('MessageSamples'), g.get('HasEmbeddedLinks'), g.get('UsAppToPersonUsecase')], [['one', 'two'], 'true', 'MIXED']);
});
test('Twilio port status is read-only and the number move to a sub-account needs a real account SID', async () => {
  const { t, calls } = twilioStub({ port_in_request_status: 'port-in-in-progress', port_in_request_sid: 'KW1' });
  const r = await t.getPortStatus('KW1');
  assert.equal(calls[0].init.method, 'GET'); assert.equal(r.status, 'port-in-in-progress');
  await assert.rejects(() => t.moveNumberToAccount({ sid: 'PN1', toAccountSid: 'nope' }), /not valid/);
  await t.moveNumberToAccount({ sid: 'PN1', toAccountSid: AC });
  assert.equal(new URLSearchParams(calls[1].init.body).get('AccountSid'), AC);
});

// ---------------- domain transfer (S-372) ----------------
test('the authorization code: pasted as is, no spaces or control characters', () => {
  assert.equal(W.cleanEpp('  Ab12!xYz  ').value, 'Ab12!xYz');
  for (const bad of ['', 'abc', 'has space in it', 'tab\there', 'x'.repeat(81)]) assert.match(W.cleanEpp(bad).error, /authorization/i);
});
test('registrar transfer words: only a clear "complete" completes; a cancel is a cancel; the rest keeps waiting', () => {
  assert.deepEqual(['Transfer Completed', 'completed', 'Transferred', 'In Progress', 'Pending Admin Approval', 'Rejected by losing registrar', 'Cancelled', 'Expired', 'not completed yet', ''].map(W.transferStateFrom), ['completed', 'completed', 'completed', 'pending', 'pending', 'failed', 'cancelled', 'failed', 'pending', 'pending']);
});

// ---------------- Namecheap adapter (S-371 / S-372), against an injected fetch ----------------
function ncStub(xmlFor) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = new URLSearchParams(String(init.body)); calls.push({ url, body });
    const xml = xmlFor(body.get('Command'), body);
    return { ok: true, status: 200, text: async () => xml };
  };
  return { calls, nc: createNamecheap(CFG, { fetchImpl }) };
}
const ok = (inner) => `<?xml version="1.0"?><ApiResponse Status="OK"><CommandResponse>${inner}</CommandResponse></ApiResponse>`;
const contact = { first_name: 'Pat', last_name: 'Example', address1: '1 Main St', city: 'Richmond', state: 'KY', postal_code: '40475', country: 'US', phone: '(502) 555-0123', email: 'Pat@Example.com' };
test('Namecheap is off unless the provider is named and all four values are present', () => {
  assert.equal(namecheapConfigured({ ...CFG }), true);
  for (const k of ['apiUser', 'apiKey', 'userName', 'clientIp']) assert.equal(namecheapConfigured({ ...CFG, [k]: '' }), false, k);
  assert.equal(namecheapConfigured({ ...CFG, provider: '' }), false);
  assert.throws(() => createNamecheap({ ...CFG, provider: '' }), /not configured/);
});
test('Namecheap search: the sandbox host, the key only in the body, an available name carries the one-year price in cents; premium names are not offered', async () => {
  const { nc, calls } = ncStub((cmd) => (cmd === 'namecheap.domains.check' ? ok('<DomainCheckResult Domain="newname.com" Available="true" IsPremiumName="false"/>') : ok('<UserGetPricingResult><ProductType Name="domains"><ProductCategory Name="domains"><Product Name="com"><Price Duration="1" DurationType="YEAR" Price="12.98" YourPrice="11.48" Currency="USD"/></Product></ProductCategory></ProductType></UserGetPricingResult>')));
  const [r] = await nc.search('newname.com');
  assert.deepEqual([r.available, r.price_cents, r.currency], [true, 1148, 'USD']);
  assert.ok(calls.every((c) => c.url === 'https://api.sandbox.namecheap.com/xml.response' && c.body.get('ApiKey') === 'KEY-SECRET-123' && !c.url.includes('KEY-SECRET')));
  const { nc: pnc } = ncStub(() => ok('<DomainCheckResult Domain="gold.com" Available="true" IsPremiumName="true"/>'));
  const [p] = await pnc.search('gold.com');
  assert.deepEqual([p.available, p.premium], [false, true]);
});
test('Namecheap purchase sends the owner of record on every contact role and reports a charge above the confirmed price', async () => {
  const c = cleanContact(contact).value;
  const { nc, calls } = ncStub(() => ok('<DomainCreateResult Domain="newname.com" Registered="true" ChargedAmount="15.00" OrderID="777" TransactionID="888"/>'));
  const r = await nc.purchase({ domain: 'newname.com', price_cents: 1148, registrant: c });
  assert.deepEqual([r.order_id, r.charged_cents, r.over_confirmed], ['777', 1500, true]);
  const b = calls[0].body;
  assert.deepEqual([b.get('Command'), b.get('DomainName'), b.get('Years'), b.get('RegistrantEmailAddress'), b.get('AdminPhone'), b.get('TechCountry')], ['namecheap.domains.create', 'newname.com', '1', 'pat@example.com', '+1.5025550123', 'US']);
  await assert.rejects(() => nc.purchase({ domain: 'newname.com', price_cents: 1 }), /Registrant details/);
});
test('Namecheap transfer in and its status', async () => {
  const { nc, calls } = ncStub((cmd) => (cmd === 'namecheap.domains.transfer.create' ? ok('<DomainTransferCreateResult Domain="old.com" Transfer="true" TransferID="55" OrderID="66"/>') : ok('<DomainTransferGetStatusResult TransferID="55" Status="Transfer in progress" StatusID="3"/>')));
  assert.deepEqual(await nc.transfer({ domain: 'old.com', epp_code: 'Ab12!xYz' }), { transfer_id: '55', order_id: '66' });
  assert.equal(calls[0].body.get('EPPCode'), 'Ab12!xYz');
  assert.equal((await nc.transferStatus('55')).status, 'Transfer in progress');
});
test('a Namecheap error never repeats the API key, and an unreachable host says so plainly', async () => {
  const errNc = createNamecheap(CFG, { fetchImpl: async () => ({ ok: true, status: 200, text: async () => `<ApiResponse Status="ERROR"><Errors><Error Number="1011150">Invalid request IP; key KEY-SECRET-123 rejected</Error></Errors></ApiResponse>` }) });
  await assert.rejects(() => errNc.search('a.com'), (e) => /Namecheap refused/.test(e.message) && !e.message.includes('KEY-SECRET-123') && e.statusCode === 502);
  const downNc = createNamecheap(CFG, { fetchImpl: async () => { throw new Error('connect ECONNREFUSED KEY-SECRET-123'); } });
  await assert.rejects(() => downNc.search('a.com'), (e) => /could not be reached/.test(e.message) && !e.message.includes('KEY-SECRET-123'));
});
test('registrant details: every required part, a real email, a two-letter country', () => {
  assert.equal(cleanContact(contact).value.phone, '5025550123');
  for (const k of ['first_name', 'last_name', 'address1', 'city', 'state', 'postal_code']) assert.match(cleanContact({ ...contact, [k]: '' }).error, /required/, k);
  assert.match(cleanContact({ ...contact, email: 'nope' }).error, /email/);
  assert.match(cleanContact({ ...contact, country: 'USA' }).error, /two-letter/);
  assert.match(cleanContact({ ...contact, phone: '123' }).error, /phone/);
});
test('with no registrar connected nothing can be searched, bought or moved', async () => {
  await assert.rejects(() => noRegistrar.transferQuote('a.com'), /No registrar/);
  await assert.rejects(() => noRegistrar.transfer({}), /nothing was transferred/);
  await assert.rejects(() => buyDomain({ domain: 'a.com', confirm_price_cents: 1000 }, noRegistrar), /No registrar/);
  assert.equal(noRegistrar.status().configured, false);
});

// ---------------- domain checks go through the network guard (GHL-129) ----------------
test('the HTTPS probe refuses local names and private or internal addresses without connecting', async () => {
  for (const host of ['localhost', '127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.0.10', '::1']) {
    const r = await probeTls(host, { timeoutMs: 1500 });
    assert.equal(r.ok, false, host);
    assert.match(r.reason, /refused|SSRF/i, `${host}: ${r.reason}`);
  }
});
