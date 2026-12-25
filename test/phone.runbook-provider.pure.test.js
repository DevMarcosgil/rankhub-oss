// Synthetic carrier payloads only. No network, customer records or Twilio account required.
import test from 'node:test';
import assert from 'node:assert/strict';
import { webhookUrl } from '../src/crm/phone/store.js';

const account = 'AC' + 'a'.repeat(32);
const parent = 'AC' + 'b'.repeat(32);
const credentials = { account_sid: account, auth_token: 'synthetic-only' };
const number = { provider_sid: 'PN' + 'c'.repeat(32), e164: '+15025550110', token: 'd'.repeat(32) };
const brandSid = 'BN' + 'e'.repeat(32);
const serviceSid = 'MG' + 'f'.repeat(32);
const acct = 'https://api.twilio.com/2010-04-01/Accounts/' + account;
const url = {
  account: acct + '.json',
  number: acct + '/IncomingPhoneNumbers/' + number.provider_sid + '.json',
  brand: 'https://messaging.twilio.com/v1/a2p/BrandRegistrations/' + brandSid,
  linked: 'https://messaging.twilio.com/v1/Services/' + serviceSid + '/PhoneNumbers/' + number.provider_sid,
  campaign: 'https://messaging.twilio.com/v1/Services/' + serviceSid + '/Compliance/Usa2p',
};
const empty = { subaccount: false, number: false, webhooks: false, brand: 'unknown', campaign: 'unknown', failed: false };
const verified = { ...empty, subaccount: true, number: true, webhooks: true, brand: 'approved', campaign: 'approved' };

function fixture() {
  const calls = [];
  const responses = {
    account: { sid: account, owner_account_sid: parent, status: 'active', auth_token: 'not-for-the-client' },
    number: {
      sid: number.provider_sid, account_sid: account, phone_number: number.e164, status: 'in-use',
      capabilities: { voice: true, sms: true },
      voice_url: webhookUrl(number, 'voice'), voice_method: 'POST',
      sms_url: webhookUrl(number, 'sms'), sms_method: 'POST',
      status_callback: webhookUrl(number, 'status'), status_callback_method: 'POST',
    },
    brand: { account_sid: account, sid: brandSid, status: 'APPROVED' },
    linked: { account_sid:account,service_sid:serviceSid,sid:number.provider_sid,phone_number:number.e164 },
    campaign: { compliance: [{ account_sid: account, sid: 'QE' + '1'.repeat(32), messaging_service_sid: serviceSid,
      brand_registration_sid: brandSid, campaign_status: 'VERIFIED' }] },
  };
  async function fetchImpl(address, options) {
    calls.push({ address, options });
    const key = Object.keys(url).find(k => url[k] === address);
    if (!key) throw new Error('Unexpected URL');
    return { ok: true, status: 200, json: async () => responses[key] };
  }
  return { calls, responses, args: { credentials, number, brandSid, serviceSid, fetchImpl } };
}

async function inspect(args) {
  const { inspectCarrier } = await import('../src/crm/phone/runbook-provider.js');
  return inspectCarrier(args);
}

test('only canonical GETs with bounded time and no redirects, returning no raw carrier fields', async t => {
  const { args, calls } = fixture();
  const timeout = t.mock.method(AbortSignal, 'timeout');
  assert.deepEqual(await inspect(args), verified);
  assert.deepEqual(calls.map(c => c.address).sort(), Object.values(url).sort());
  assert.ok(timeout.mock.callCount() > 0);
  for (const call of timeout.mock.calls) assert.ok(call.arguments[0] > 0 && call.arguments[0] <= 10000);
  for (const { options } of calls) {
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.body, undefined);
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(new Headers(options.headers).get('authorization'), 'Basic ' + Buffer.from(account + ':' + credentials.auth_token).toString('base64'));
  }
});

test('absent credentials or malformed account cannot reach the network', async () => {
  const { args, calls } = fixture();
  assert.deepEqual(await inspect({ ...args, credentials: null }), empty);
  for (const override of [{ account_sid: account + '/../../other' }, { auth_token: '' }, { account_sid: [account] }]) {
    assert.deepEqual(await inspect({ ...args, credentials: { ...credentials, ...override } }), { ...empty, failed: true });
  }
  assert.equal(calls.length, 0);
});

test('only an active child account matching the sealed account can authorize more reads', async () => {
  for (const [patch, failed] of [[{ owner_account_sid: account }, false], [{ owner_account_sid: null }, true],
    [{ owner_account_sid: 'AC' }, true], [{ sid: parent }, true], [{ status: 'suspended' }, false], [{ status: 'closed' }, false]]) {
    const { args, responses, calls } = fixture();
    Object.assign(responses.account, patch);
    const result = await inspect(args);
    assert.deepEqual(result, { ...empty, failed });
    assert.deepEqual(calls.map(c => c.address), [url.account]);
  }
});

test('a valid new subaccount is observable before any number or registration exists', async () => {
  const { args, calls } = fixture();
  assert.deepEqual(await inspect({ ...args, number: null, brandSid: '', serviceSid: null }), { ...empty, subaccount: true });
  assert.deepEqual(calls.map(c => c.address), [url.account]);
});

test('a foreign, unassigned, mismatched or incapable number never verifies', async () => {
  for (const patch of [{ account_sid: parent }, { sid: 'PN' + '3'.repeat(32) }, { phone_number: '+15025550111' },
    { status: 'released' }, { status: null }, { capabilities: { voice: true, sms: false } }, { capabilities: { voice: 'true', sms: true } }]) {
    const { args, responses } = fixture();
    Object.assign(responses.number, patch);
    const result = await inspect(args);
    assert.equal(result.number, false);
    assert.equal(result.webhooks, false);
  }
});

test('each exact phone POST hook matters and a TwiML application or trunk override disqualifies it', async () => {
  for (const patch of [{ sms_url: webhookUrl(number, 'voice') }, { voice_url: webhookUrl(number, 'voice') + '?other' },
    { status_callback: '' }, { status_callback_method: 'GET' }, { sms_method: 'GET' }, { voice_method: 'GET' },
    { sms_application_sid: 'AP' + '4'.repeat(32) }, { voice_application_sid: 'AP' + '5'.repeat(32) }, { trunk_sid: 'TK' + '6'.repeat(32) }]) {
    const { args, responses } = fixture();
    Object.assign(responses.number, patch);
    const result = await inspect(args);
    assert.equal(result.number, true);
    assert.equal(result.webhooks, false);
  }
});

test('A2P status is resource-specific and unknown provider values never imply approval', async () => {
  for (const [brand, campaign, b, c] of [['IN_REVIEW', 'IN_PROGRESS', 'pending', 'pending'], ['PENDING', 'PENDING', 'pending', 'pending'],
    ['SUSPENDED', 'FAILED', 'failed', 'failed'], ['FAILED', 'FAILED', 'failed', 'failed'], ['VERIFIED', 'APPROVED', 'unknown', 'unknown']]) {
    const { args, responses } = fixture();
    responses.brand.status = brand;
    responses.campaign.compliance[0].campaign_status = campaign;
    const result = await inspect(args);
    assert.equal(result.brand, b);
    assert.equal(result.campaign, c);
  }
});

test('A2P requires exact account, brand and service linkage, with no approval from unrelated records', async () => {
  for (const patch of [{ brand_registration_sid: 'BN' + '2'.repeat(32) }, { messaging_service_sid: 'MG' + '1'.repeat(32) },
    { account_sid: parent }, { brand_registration_sid: null }]) {
    const { args, responses } = fixture();
    Object.assign(responses.campaign.compliance[0], patch);
    assert.equal((await inspect(args)).campaign, 'unknown');
  }
  for (const change of ['duplicate', 'next-page', 'invalid-campaign']) {
    const { args, responses, calls } = fixture();
    const page = responses.campaign;
    if (change === 'duplicate') page.compliance.push({ ...page.compliance[0], campaign_status: 'FAILED' });
    if (change === 'next-page') page.meta = { next_page_url: 'https://example.test/untrusted' };
    if (change === 'invalid-campaign') page.compliance[0].sid = 'invalid';
    assert.deepEqual(await inspect(args), { ...verified, campaign: 'unknown', failed: true });
    assert.equal(calls.length, 4);
  }
  for (const patch of [{ account_sid: parent }, { sid: 'BN' + '2'.repeat(32) }]) {
    const { args, responses } = fixture();
    Object.assign(responses.brand, patch);
    const result = await inspect(args);
    assert.equal(result.brand, 'unknown');
    assert.equal(result.campaign, 'unknown');
  }
});

test('malformed resource IDs cannot alter request paths and the service alone never proves a campaign', async () => {
  for (const overrides of [{ number: { ...number, provider_sid: number.provider_sid + '/x' } }, { brandSid: brandSid + '?x' },
    { serviceSid: serviceSid + '/x' }, { brandSid: null }]) {
    const { args, calls } = fixture();
    const result = await inspect({ ...args, ...overrides });
    assert.ok(calls.every(c => Object.values(url).includes(c.address)));
    if (overrides.number) assert.equal(result.number, false);
    else assert.equal(result.campaign, 'unknown');
  }
});

test('transport errors, redirects and invalid JSON are sanitized and stop at the account check', async () => {
  for (const response of [() => { throw new Error(credentials.auth_token); },
    () => ({ ok: false, status: 401, json: async () => ({ message: number.e164 }) }),
    () => ({ ok: true, redirected: true, json: async () => ({ message: number.token }) }),
    () => ({ ok: true, json: async () => { throw new Error(credentials.auth_token); } })]) {
    const { args } = fixture();
    let attempts = 0;
    const result = await inspect({ ...args, fetchImpl: async () => { attempts++; return response(); } });
    assert.equal(attempts, 1);
    assert.deepEqual(result, { ...empty, failed: true });
  }
});

test('a verified campaign for another sender does not qualify this number',async()=>{
  for (const patch of [{sid:'PN'+'7'.repeat(32)},{account_sid:parent},{service_sid:'MG'+'9'.repeat(32)}]) {
    const {args,responses}=fixture();
    Object.assign(responses.linked,patch);
    const result=await inspect(args);
    assert.equal(result.failed,true);
    assert.equal(result.campaign,'unknown');
  }
});
