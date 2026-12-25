// Phone System (GHL parity lane 16), pure parts: rules, signature check, TwiML, IVR tree, Twilio request shapes (fake fetch),
// the Voice AI hook and the workflow catalogue. No database, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as R from '../src/crm/phone/rules.js';
import * as T from '../src/crm/phone/twiml.js';
import * as I from '../src/crm/phone/ivr.js';
import { createTwilio, ProviderError } from '../src/crm/phone/twilio.js';
import { registerVoiceAiHandler, runHandler } from '../src/crm/phone/voice-ai.js';
import { createFake } from '../src/crm/phone/provider.js';

const SID = `AC${'a'.repeat(32)}`;

test('numbers: E.164, display, local presence picks the matching area code', () => {
  assert.equal(R.toE164('(502) 555-0123'), '+15025550123');
  assert.equal(R.toE164('1-859-555-0100'), '+18595550100');
  assert.equal(R.toE164('whatsapp:+15025550123'), '+15025550123');
  assert.equal(R.toE164('555'), '');
  assert.equal(R.toE164(null), '');
  assert.equal(R.pretty('+15025550123'), '(502) 555-0123');
  const nums = [{ id: 1, e164: '+18595550001', status: 'active', capabilities: 'sms,voice' }, { id: 2, e164: '+15025550002', status: 'active', capabilities: 'sms,voice' }, { id: 3, e164: '+15025550003', status: 'released', capabilities: 'sms,voice' }, { id: 4, e164: '+15025550004', status: 'active', capabilities: 'sms' }];
  assert.equal(R.pickLocalPresence(nums, '+15025559999').id, 2, 'same area code, active, can voice');
  assert.equal(R.pickLocalPresence(nums, '+12125559999').id, 1, 'no match -> first usable number');
  assert.equal(R.pickLocalPresence(nums, '+15025559999', null, 'sms').id, 2);
  assert.equal(R.pickLocalPresence([], '+15025559999'), null);
});

test('gate: every switch must be on, and each failure says why', () => {
  const all = { twilioEnabled: true, sendEnabled: true, switches: { sms_live: 1, voice_live: 1, whatsapp_live: 1 }, hasCreds: true, hasNumber: true };
  for (const ch of ['sms', 'whatsapp', 'call']) assert.equal(R.gate(ch, all).on, true, ch);
  assert.match(R.gate('sms', { ...all, sendEnabled: false }).reason, /Sending is off.*saved as drafts/);
  assert.equal(R.gate('call', { ...all, sendEnabled: false }).on, true, 'a call is not a message: CRM_SEND_ENABLED does not gate it');
  assert.match(R.gate('sms', { ...all, twilioEnabled: false }).reason, /Phone calling isn't connected yet/);
  assert.match(R.gate('sms', { ...all, hasCreds: false }).reason, /No Twilio connection/);
  assert.match(R.gate('sms', { ...all, switches: { sms_live: 0 } }).reason, /SMS is not live/);
  assert.match(R.gate('whatsapp', { ...all, switches: { sms_live: 1 } }).reason, /WhatsApp is not live/);
  assert.match(R.gate('call', { ...all, switches: { sms_live: 1 } }).reason, /Calling is not live/);
  assert.match(R.gate('sms', { ...all, hasNumber: false }).reason, /No active phone number/);
  assert.equal(R.gate('fax', all).on, false);
  assert.equal(R.gate('sms', { twilioEnabled: true, sendEnabled: true, switches: {}, hasCreds: true, hasNumber: true }).on, false, 'switches default off');
});

test('webhook signature: Twilio documented example, tampering and junk headers', () => {
  const url = 'https://mycompany.com/myapp.php?foo=1&bar=2';
  const params = { CallSid: 'CA1234567890ABCDE', Caller: '+14158675309', Digits: '1234', From: '+14158675309', To: '+18005551212' };
  assert.equal(R.twilioSignature('12345', url, params), 'RSOYDt4T1cUTdK1PDd93/VVr8B8=');
  const sig = R.twilioSignature('12345', url, params);
  assert.equal(R.verifySignature('12345', url, params, sig), true);
  assert.equal(R.verifySignature('12345', url, { ...params, Digits: '9999' }, sig), false, 'a changed field fails');
  assert.equal(R.verifySignature('12345', `${url}x`, params, sig), false, 'a changed URL fails');
  assert.equal(R.verifySignature('other', url, params, sig), false, 'another account token fails');
  for (const bad of ['', undefined, null, 'x', 'a'.repeat(500)]) assert.equal(R.verifySignature('12345', url, params, bad), false);
  assert.equal(R.verifySignature('', url, params, sig), false, 'no token configured never validates');
});

test('keywords, segments, missed calls, registration words', () => {
  assert.equal(R.keywordOf(' STOP. '), 'stop'); assert.equal(R.keywordOf('Unsubscribe'), 'stop'); assert.equal(R.keywordOf('start'), 'start'); assert.equal(R.keywordOf('HELP'), 'help');
  assert.equal(R.keywordOf('please stop by tomorrow'), null); assert.equal(R.keywordOf('yes'), null); assert.equal(R.keywordOf(''), null);
  assert.deepEqual(R.segmentInfo('hello'), { encoding: 'GSM-7', length: 5, segments: 1 });
  assert.equal(R.segmentInfo('a'.repeat(161)).segments, 2); assert.equal(R.segmentInfo('é'.repeat(10)).encoding, 'GSM-7');
  assert.equal(R.segmentInfo('hi \u{1F600}').encoding, 'UCS-2'); assert.equal(R.segmentInfo('☃'.repeat(71)).segments, 2); assert.equal(R.segmentInfo('').segments, 0);
  assert.equal(R.isMissed({ direction: 'inbound', status: 'no-answer' }), true);
  assert.equal(R.isMissed({ direction: 'inbound', status: 'completed', answered: true }), false);
  assert.equal(R.isMissed({ direction: 'inbound', status: 'completed', answered: false }), true, 'hung up in the menu / nobody picked up');
  assert.equal(R.isMissed({ direction: 'inbound', status: 'completed', is_voicemail: 1, answered: true }), true);
  assert.equal(R.isMissed({ direction: 'outbound', status: 'no-answer' }), false, 'our own unanswered call is not a missed call');
  assert.equal(R.regStatusFrom('APPROVED'), 'approved'); assert.equal(R.regStatusFrom('TWILIO_REJECTED'), 'rejected'); assert.equal(R.regStatusFrom('IN_PROGRESS'), 'pending');
  assert.equal(R.regStatusFrom('SOMETHING_NEW'), 'pending', 'an unknown word is never read as approved'); assert.equal(R.regStatusFrom(undefined), 'pending');
  assert.equal(R.cleanCnam('central roof'), 'CENTRAL ROOF'); assert.throws(() => R.cleanCnam('x'.repeat(16))); assert.throws(() => R.cleanCnam('<b>'));
});

test('reporting: calls group by tracking source, pools are stable per visitor', () => {
  const g = R.groupBySource([{ tracking_source: 'gbp', status: 'completed', duration_sec: 60 }, { tracking_source: 'gbp', status: 'missed', duration_sec: 0 }, { label: 'Main', status: 'completed', duration_sec: 30, is_voicemail: 1 }, { e164: '+15025550001', status: 'completed', duration_sec: 5 }]);
  assert.deepEqual(g.find((x) => x.source === 'gbp'), { source: 'gbp', calls: 2, answered: 1, missed: 1, voicemails: 0, seconds: 60 });
  assert.equal(g.find((x) => x.source === 'Main').voicemails, 1); assert.ok(g.find((x) => x.source === '+15025550001'));
  const nums = [3, 1, 2].map((id) => ({ id, e164: `+1502555000${id}`, status: 'active' })).concat([{ id: 9, e164: '+15025559999', status: 'released' }]);
  const a = R.poolPick(nums, 'visitor-1'); assert.equal(R.poolPick(nums, 'visitor-1').id, a.id); assert.notEqual(a.id, 9);
  assert.equal(new Set(Array.from({ length: 60 }, (_, i) => R.poolPick(nums, `v${i}`).id)).size, 3, 'spreads over every live number');
  assert.equal(R.poolPick([], 'x'), null);
});

test('TwiML: text from people is escaped, verbs are well formed', () => {
  assert.equal(T.say('a <b> & "c"'), '<Say>a &lt;b&gt; &amp; &quot;c&quot;</Say>');
  const d = T.dial({ number: '+15025550123', callerId: '+15025550000', timeout: 20, action: 'https://x.test/a?b=1&c=2', record: true, recordingCallback: 'https://x.test/r', whisperUrl: 'https://x.test/w' });
  assert.match(d, /<Dial [^>]*callerId="\+15025550000"[^>]*action="https:\/\/x\.test\/a\?b=1&amp;c=2"/); assert.match(d, /record="record-from-answer-dual"/); assert.match(d, /<Number url="https:\/\/x\.test\/w" method="POST">\+15025550123<\/Number>/);
  assert.doesNotMatch(T.dial({ number: '+15025550123' }), /record=|url=/);
  assert.match(T.response(T.say('hi'), [T.hangup(), '']), /^<\?xml version="1.0" encoding="UTF-8"\?><Response><Say>hi<\/Say><Hangup\/><\/Response>$/);
  assert.match(T.record({ action: 'https://x/v', callback: 'https://x/c?vm=1' }), /<Record maxLength="120" playBeep="true" action="https:\/\/x\/v"/);
});

const MENU = { type: 'menu', say: 'Thanks for calling. Press 1 for service, 2 for sales.', options: { 1: { type: 'forward', to: '(502) 555-0123' }, 2: { type: 'menu', say: 'Sales. Press 1 to leave a message.', options: { 1: { type: 'voicemail', greeting: 'Leave your name and number.' } } }, 9: { type: 'say', say: 'Our hours are nine to five.', next: { type: 'hangup' } } } };

test('IVR: tree is validated and cleaned', () => {
  const t = I.normalizeTree(MENU);
  assert.equal(t.options['1'].to, '+15025550123'); assert.equal(t.timeout, 6); assert.equal(t.retries, 2);
  assert.throws(() => I.normalizeTree('{bad'), /not valid JSON/); assert.throws(() => I.normalizeTree([]), /JSON object/); assert.throws(() => I.normalizeTree({ type: 'laser' }), /type must be one of/);
  assert.throws(() => I.normalizeTree({ type: 'menu', say: 'x', options: {} }), /at least one option/);
  assert.throws(() => I.normalizeTree({ type: 'menu', say: 'x', options: { a: { type: 'hangup' } } }), /one of 0-9/);
  assert.throws(() => I.normalizeTree({ type: 'menu', options: { 1: { type: 'hangup' } } }), /something to say/);
  assert.throws(() => I.normalizeTree({ type: 'forward', to: '12' }), /needs a number/);
  assert.throws(() => I.normalizeTree({ type: 'say', say: 'x'.repeat(601) }), /over 600/);
  assert.throws(() => I.normalizeTree({ type: 'say', say: 'x', audio_url: 'http://insecure.test/a.mp3' }), /https/);
  assert.throws(() => I.normalizeTree({ type: 'menu', say: 'x', timeout: 99, options: { 1: { type: 'hangup' } } }), /timeout/);
  let deep = { type: 'hangup' }; for (let i = 0; i < 6; i++) deep = { type: 'menu', say: 'x', options: { 1: deep } };
  assert.throws(() => I.normalizeTree(deep), /levels deep/);
  const wide = { type: 'menu', say: 'x', options: Object.fromEntries('0123456789*#'.split('').map((k) => [k, { type: 'hangup' }])) };
  assert.doesNotThrow(() => I.normalizeTree(wide));
  const big = { type: 'say', say: 'x' }; let cur = big; for (let i = 0; i < 8; i++) { cur.next = { type: 'say', say: 'y' }; cur = cur.next; }
  assert.throws(() => I.normalizeTree(big), /levels deep/, 'a long chain is refused by the depth limit');
  assert.deepEqual(Object.keys(I.normalizeTree({ type: 'hangup', evil: '<script>', say: 'bye' })).sort(), ['say', 'type'], 'unknown keys are dropped');
  assert.deepEqual(I.summarize(t), { steps: 6, menus: 2, forwards: 1, voicemails: 1, workflows: 0 });
});

test('IVR: walk and render', () => {
  const t = I.normalizeTree(MENU);
  assert.equal(I.choose(t, '', '1'), '1'); assert.equal(I.choose(t, '', '2'), '2'); assert.equal(I.choose(t, '', '5'), null); assert.equal(I.choose(t, '', 'x'), null); assert.equal(I.choose(t, '', ''), null); assert.equal(I.choose(t, '2', '1'), '2>1');
  assert.equal(I.nodeAt(t, '2>1').type, 'voicemail'); assert.equal(I.nodeAt(t, '7'), null); assert.equal(I.nodeAt(t, '9>n').type, 'hangup');
  assert.ok(I.PATH_RE.test('2>1') && I.PATH_RE.test('') && !I.PATH_RE.test('2>>1') && !I.PATH_RE.test('<x>') && !I.PATH_RE.test('1>2>3>4>5>6>7>8>9>1>2'));
  const urls = { digits: (p) => `https://x.test/ivr?p=${encodeURIComponent(p)}`, render: (p, r) => `https://x.test/ivr?p=${encodeURIComponent(p)}&go=1&r=${r}`, dialStatus: 'https://x.test/dial', voicemail: 'https://x.test/vm', recording: 'https://x.test/rec', whisper: 'https://x.test/w' };
  const ctx = { urls, callerId: '+15025550000', record: false };
  const root = I.renderNode(t, '', ctx).twiml;
  assert.match(root, /<Gather input="dtmf" numDigits="1" timeout="6" action="https:\/\/x\.test\/ivr\?p=" method="POST"><Say>Thanks for calling/); assert.match(root, /<Redirect method="POST">https:\/\/x\.test\/ivr\?p=&amp;go=1&amp;r=1<\/Redirect>/);
  assert.match(I.renderNode(t, '', ctx, { retry: 2 }).twiml, /We did not get a selection\. Goodbye\.<\/Say><Hangup\/>/, 'retries used up -> goodbye');
  assert.match(I.renderNode(t, '1', ctx).twiml, /<Number url="https:\/\/x\.test\/w" method="POST">\+15025550123<\/Number>/);
  assert.match(I.renderNode(t, '2>1', ctx).twiml, /<Say>Leave your name and number\.<\/Say><Record /);
  assert.match(I.renderNode(t, '9', ctx).twiml, /<Say>Our hours[^<]*<\/Say><Redirect method="POST">https:\/\/x\.test\/ivr\?p=9%3En&amp;go=1&amp;r=0/);
  assert.match(I.renderNode(t, '4', ctx).twiml, /not available/);
  const wf = I.normalizeTree({ type: 'workflow', say: 'One moment.', next: { type: 'hangup' } });
  assert.equal(I.renderNode(wf, '', ctx).enterWorkflow, true); assert.equal(I.renderNode(t, '', ctx).enterWorkflow, false);
});

test('IVR from workflow steps (Play Message, Gather, Connect, End, Voicemail)', () => {
  const steps = [
    { id: 's1', type: 'play_message', config: { message: 'Welcome to Acme Roofing.' } },
    { id: 's2', type: 'gather_input_on_call', config: { prompt: 'Press 1 for service or 2 to leave a message.', routes: '1=s3,2=s4', retries: '1' } },
    { id: 's3', type: 'connect_to_call', config: { number: '+15025550123', ring_seconds: '25' } },
    { id: 's4', type: 'record_voicemail', config: { greeting: 'Leave a message.' } },
    { id: 's5', type: 'end_call', config: { message: 'Goodbye.' } },
  ];
  const t = I.treeFromSteps(steps);
  assert.equal(t.type, 'say'); assert.equal(t.next.type, 'menu'); assert.equal(t.next.retries, 1); assert.equal(t.next.options['1'].timeout, 25); assert.equal(t.next.options['2'].type, 'voicemail');
  assert.throws(() => I.treeFromSteps([{ id: 'a', type: 'add_note', config: {} }]), /no IVR steps/);
  assert.throws(() => I.treeFromSteps([{ id: 'a', type: 'gather_input_on_call', config: { prompt: 'x', routes: '1=zz' } }]), /does not exist/);
  assert.throws(() => I.treeFromSteps([{ id: 'a', type: 'gather_input_on_call', config: { prompt: 'x', routes: '1=a' } }]), /loops/);
  const skipped = I.treeFromSteps([{ id: 'n', type: 'add_note', config: {} }, { id: 'e', type: 'end_call', config: {} }]);
  assert.equal(skipped.type, 'hangup', 'non-IVR steps are skipped');
});

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => { const c = { url, method: init.method, headers: init.headers, body: init.body ? Object.fromEntries(new URLSearchParams(init.body)) : null, rawBody: init.body }; calls.push(c); const r = handler(c); return { ok: r.status < 400, status: r.status, json: async () => r.json }; };
  fn.calls = calls; return fn;
}

test('Twilio REST: request shapes, auth, errors never leak the token', async () => {
  const f = fakeFetch((c) => (/Messages\.json/.test(c.url) ? { status: 201, json: { sid: `SM${'1'.repeat(32)}`, status: 'queued', num_segments: '2' } } : /Calls\.json/.test(c.url) ? { status: 201, json: { sid: `CA${'2'.repeat(32)}`, status: 'queued' } } : /AvailablePhoneNumbers/.test(c.url) ? { status: 200, json: { available_phone_numbers: [{ phone_number: '+15025550111', locality: 'Louisville', region: 'KY', capabilities: { SMS: true, MMS: true, voice: true } }] } } : /IncomingPhoneNumbers/.test(c.url) ? { status: 201, json: { sid: `PN${'3'.repeat(32)}`, phone_number: '+15025550111' } } : { status: 400, json: { code: 21211, message: 'invalid number' } }));
  const tw = createTwilio({ account_sid: SID, auth_token: 'secret-token-value' }, { fetchImpl: f });
  const sms = await tw.sendMessage({ from: '+15025550000', to: '+15025550123', body: 'Hello there', mediaUrls: ['https://m.test/a.jpg'], statusCallback: 'https://app.test/hooks/phone/t/status' });
  assert.deepEqual(sms, { sid: `SM${'1'.repeat(32)}`, status: 'queued', segments: 2 });
  const c = f.calls[0];
  assert.equal(c.url, `https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`); assert.equal(c.method, 'POST');
  assert.equal(c.headers.Authorization, `Basic ${Buffer.from(`${SID}:secret-token-value`).toString('base64')}`);
  assert.deepEqual(c.body, { To: '+15025550123', Body: 'Hello there', StatusCallback: 'https://app.test/hooks/phone/t/status', From: '+15025550000', MediaUrl: 'https://m.test/a.jpg' });
  await tw.sendMessage({ from: '+15025550000', to: '+15025550123', body: 'wa', channel: 'whatsapp' });
  assert.equal(f.calls[1].body.To, 'whatsapp:+15025550123'); assert.equal(f.calls[1].body.From, 'whatsapp:+15025550000');
  await tw.sendMessage({ to: '+15025550123', body: 'svc', messagingServiceSid: `MG${'4'.repeat(32)}` });
  assert.equal(f.calls[2].body.MessagingServiceSid, `MG${'4'.repeat(32)}`); assert.equal(f.calls[2].body.From, undefined);
  const call = await tw.startCall({ from: '+15025550000', to: '+15025550123', url: 'https://app.test/hooks/phone/t/bridge', statusCallback: 'https://app.test/hooks/phone/t/status', record: true, machineDetection: true });
  assert.equal(call.sid, `CA${'2'.repeat(32)}`);
  assert.equal(f.calls[3].body.Record, 'true'); assert.equal(f.calls[3].body.MachineDetection, 'DetectMessageEnd'); assert.match(f.calls[3].rawBody, /StatusCallbackEvent=initiated&.*StatusCallbackEvent=completed/);
  const found = await tw.searchNumbers({ areaCode: '502', contains: '555' });
  assert.match(f.calls[4].url, /AvailablePhoneNumbers\/US\/Local\.json\?.*AreaCode=502.*Contains=555/); assert.deepEqual(found[0], { e164: '+15025550111', locality: 'Louisville', region: 'KY', capabilities: ['sms', 'mms', 'voice'] });
  const bought = await tw.buyNumber({ e164: '+15025550111', smsUrl: 'https://app.test/s', voiceUrl: 'https://app.test/v', statusUrl: 'https://app.test/st' });
  assert.equal(bought.sid, `PN${'3'.repeat(32)}`); assert.equal(f.calls[5].body.SmsUrl, 'https://app.test/s');
  await assert.rejects(tw.hangupCall('CAx'), (e) => e instanceof ProviderError && e.status === 400 && e.code === '21211' && !e.message.includes('secret-token-value'));
  assert.throws(() => createTwilio({ account_sid: 'nope', auth_token: 'x' }), ProviderError); assert.throws(() => createTwilio({}), ProviderError);
  const down = createTwilio({ account_sid: SID, auth_token: 'secret-token-value' }, { fetchImpl: async () => { throw new Error('ECONNREFUSED secret-token-value'); } });
  await assert.rejects(down.releaseNumber('PN1'), (e) => e instanceof ProviderError && /Could not reach Twilio/.test(e.message));
});

test('Twilio: softphone token is a valid HS256 JWT with a voice grant; webhook check uses the account token', () => {
  const tw = createTwilio({ account_sid: SID, auth_token: 'tok', api_key_sid: `SK${'5'.repeat(32)}`, api_key_secret: 'key-secret', twiml_app_sid: `AP${'6'.repeat(32)}` });
  const { token, identity } = tw.voiceAccessToken({ identity: 'u7' });
  const [h, p, s] = token.split('.');
  assert.equal(crypto.createHmac('sha256', 'key-secret').update(`${h}.${p}`).digest('base64url'), s);
  const body = JSON.parse(Buffer.from(p, 'base64url')); assert.equal(body.iss, `SK${'5'.repeat(32)}`); assert.equal(body.sub, SID); assert.equal(body.grants.identity, 'u7'); assert.equal(body.grants.voice.outgoing.application_sid, `AP${'6'.repeat(32)}`); assert.ok(body.exp - body.iat <= 3600); assert.equal(identity, 'u7');
  assert.throws(() => createTwilio({ account_sid: SID, auth_token: 'tok' }).voiceAccessToken({ identity: 'u1' }), /API key and a TwiML app/);
  const sig = R.twilioSignature('tok', 'https://a.test/x', { A: '1' });
  assert.equal(tw.validateWebhook({ url: 'https://a.test/x', params: { A: '1' }, signature: sig }), true); assert.equal(tw.validateWebhook({ url: 'https://a.test/x', params: { A: '2' }, signature: sig }), false);
});

test('fake provider: records calls and checks the real signature', async () => {
  const f = createFake({ authToken: 'abc' });
  await f.sendMessage({ to: '+1' }); await f.startCall({ to: '+1' });
  assert.deepEqual(f.log.map((l) => l.name), ['sendMessage', 'startCall']);
  assert.equal(f.validateWebhook({ url: 'https://a.test', params: { A: '1' }, signature: R.twilioSignature('abc', 'https://a.test', { A: '1' }) }), true);
  assert.equal(f.validateWebhook({ url: 'https://a.test', params: { A: '1' }, signature: 'nope' }), false);
  assert.rejects(createFake({ fail: 'sendMessage' }).sendMessage({}), /failed/);
});

test('Voice AI hook: a handler supplies TwiML; errors and junk fall back to null (voicemail)', async () => {
  registerVoiceAiHandler(null);
  assert.equal(await runHandler('inbound', {}), null);
  registerVoiceAiHandler({ inbound: async (ctx) => T.response(T.say(`hi ${ctx.number.id}`)) });
  assert.match(await runHandler('inbound', { number: { id: 4 } }), /hi 4/);
  assert.equal(await runHandler('outbound', {}), null, 'no outbound() on this handler');
  registerVoiceAiHandler({ inbound: async () => 'not xml' }); assert.equal(await runHandler('inbound', {}), null);
  registerVoiceAiHandler({ inbound: async () => { throw new Error('boom'); } }); assert.equal(await runHandler('inbound', {}), null);
  assert.throws(() => registerVoiceAiHandler({ nothing: 1 }), /inbound\(\) and\/or outbound\(\)/);
  registerVoiceAiHandler(null);
});

test('workflow catalogue: Communication and IVR rows are live, with fields and a reason that says what gates them', async () => {
  const wf = await import('../src/crm/workflows.js');
  for (const k of ['call', 'voicemail_ringless_drop', 'whatsapp', 'send_slack_message', 'send_live_chat_message', 'gather_input_on_call', 'play_message', 'connect_to_call', 'end_call', 'record_voicemail']) {
    assert.equal(wf.stepKind(k).status, 'live', k); assert.ok((wf.STEP_FIELDS[k] || []).length > 0, `${k} has settings`);
  }
  assert.equal(wf.catalogue().triggers.find((t) => t.key === 'start_ivr_trigger').status, 'live');
  assert.deepEqual(wf.TRIGGER_FILTERS.start_ivr_trigger, ['ivr_id']);
  assert.match(wf.blockedReason('call'), /Twilio connection and the workspace switch/); assert.match(wf.blockedReason('play_message'), /runs on a live call/); assert.equal(wf.blockedReason('send_live_chat_message'), '');
  // Still blocked: the Meta and AI rows this lane did not build.
  for (const k of ['messenger', 'instagram_dm', 'gmb_messaging', 'conversation_ai']) assert.equal(wf.stepKind(k)?.status, 'blocked', k);
  const def = wf.validateDefinition({ trigger: { type: 'start_ivr_trigger', filters: { ivr_id: '3', junk: 'x' } }, steps: [{ id: 'a', type: 'play_message', config: { message: 'Hi', evil: 1 } }, { id: 'b', type: 'whatsapp', config: { body: 'x' } }] });
  assert.deepEqual(def.trigger.filters, { ivr_id: '3' }); assert.deepEqual(def.steps[0].config, { message: 'Hi' });
  const errs = wf.stepConfigErrors({ steps: [{ id: 'a', type: 'gather_input_on_call', config: { prompt: 'x' } }, { id: 'b', type: 'connect_to_call', config: { number: '1', ring_seconds: 'abc' } }] });
  assert.ok(errs.some((e) => /Key routes is empty/.test(e)) && errs.some((e) => /Ring time.*whole number/.test(e)), errs.join('|'));
});
