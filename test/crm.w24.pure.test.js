// test/crm.w24.pure.test.js — W2.4 (GHL parity: WhatsApp templates, interactive messages, scheduled template sends, Messenger and Instagram DMs,
// text opt-out line, email dashboard and revenue attribution). No database and no server: plain functions, and Meta/Cloudflare are fake fetches.
// All names, numbers and addresses are fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers.js';
import * as R from '../src/crm/wa-rules-w24.js';
import * as D from '../src/social/dm-rules-w24.js';
import * as S from '../src/crm/sender-w24.js';
import * as E from '../src/crm/email-dash-w24.js';
import * as WA from '../src/crm/whatsapp.js';
import { config } from '../src/config.js';

// ---------------- templates (D-A2-122) ----------------
const GOOD = { name: 'Order Update', language: 'en_US', category: 'utility', body: 'Hi {{1}}, your visit is on {{2}}. Reply here with questions.', examples: 'Sam\nMonday' };

test('template: name, language and kind are normalised and checked', () => {
  const ok = R.cleanTemplate(GOOD);
  assert.equal(ok.value.name, 'order_update');
  assert.equal(R.cleanTemplate({ ...GOOD, name: '9lives' }).error.includes('lowercase'), true);
  assert.match(R.cleanTemplate({ ...GOOD, language: 'english' }).error, /en_US/);
  assert.match(R.cleanTemplate({ ...GOOD, category: 'authentication' }).error, /utility or marketing/);
  assert.match(R.cleanTemplate({ ...GOOD, body: '' }).error, /message text/);
  assert.match(R.cleanTemplate({ ...GOOD, body: 'x'.repeat(1025) }).error, /1,024/);
});

test('template variables: numbered from 1, no gaps, never first or last, never side by side, an example for each', () => {
  assert.deepEqual(R.variablesOf('a {{1}} b {{ 2 }} c'), [1, 2]);
  assert.match(R.checkVariables('Hi {{2}} there'), /number its variables/);
  assert.match(R.checkVariables('{{1}} is here'), /start with a variable/);
  assert.match(R.checkVariables('Visit is on {{1}}'), /end with a variable/);
  assert.match(R.checkVariables('Hi {{1}}{{2}} there'), /next to each other/);
  assert.equal(R.checkVariables('Hi {{1}}, see you {{2}} soon'), '');
  assert.match(R.cleanTemplate({ ...GOOD, examples: 'Sam' }).error, /example for each of the 2 variables/);
  assert.match(R.cleanTemplate({ ...GOOD, body: 'Hi {{1}} and {{3}} ok' }).error, /number its variables/);
});

test('template header and footer rules', () => {
  assert.match(R.cleanTemplate({ ...GOOD, header_format: 'text', header_text: '' }).error, /header text/);
  assert.match(R.cleanTemplate({ ...GOOD, header_format: 'text', header_text: 'Hello {{1}}' }).error, /example for the header/);
  assert.equal(R.cleanTemplate({ ...GOOD, header_format: 'text', header_text: 'Hello {{1}}', header_example: 'Sam' }).value.spec.header.example, 'Sam');
  assert.match(R.cleanTemplate({ ...GOOD, header_format: 'image', header_example_url: 'http://x.example/a.png' }).error, /https/);
  assert.match(R.cleanTemplate({ ...GOOD, footer: 'Hi {{1}}' }).error, /footer cannot contain/);
});

test('template buttons: link variable only at the end, one call button, two link buttons, quick replies together, marketing gets the opt-out button', () => {
  const t = (buttons, extra = {}) => R.cleanTemplate({ ...GOOD, buttons, ...extra }, { optoutText: 'Stop promotions', appUrl: 'https://app.example.com' });
  assert.match(t([{ type: 'url', text: 'Open', url: 'http://x.example' }]).error, /https/);
  assert.match(t([{ type: 'url', text: 'Open', url: 'https://x.example/{{1}}/more' }]).error, /very end/);
  assert.equal(t([{ type: 'url', text: 'Open', url: 'https://x.example/p/{{1}}' }]).value.spec.buttons[0].example, 'example');
  assert.match(t([{ type: 'phone', text: 'Call', phone: '555' }]).error, /full phone number/);
  assert.match(t([{ type: 'phone', text: 'A', phone: '+15555550101' }, { type: 'phone', text: 'B', phone: '+15555550102' }]).error, /one call button/);
  assert.match(t([{ type: 'url', text: 'A', url: 'https://a.example' }, { type: 'url', text: 'B', url: 'https://b.example' }, { type: 'trigger_link', text: 'C', link_code: 'abcdef0123' }]).error, /2 link buttons/);
  assert.match(t([{ type: 'quick_reply', text: 'Yes' }, { type: 'phone', text: 'A', phone: '+15555550101' }, { type: 'quick_reply', text: 'No' }]).error, /together/);
  assert.match(t([{ type: 'quick_reply', text: '' }]).error, /text/);
  assert.match(t([{ type: 'sms', text: 'x' }]).error, /quick reply/);
  const mk = t([{ type: 'quick_reply', text: 'Yes' }], { category: 'marketing' });
  assert.deepEqual(mk.value.spec.buttons.map((b) => b.text), ['Yes', 'Stop promotions']);
  assert.equal(mk.value.spec.buttons[1].optout, true);
  assert.equal(t([], { category: 'utility' }).value.spec.buttons.length, 0, 'no opt-out button on a utility template');
  assert.equal(R.cleanTemplate({ ...GOOD, category: 'marketing' }, { marketingOptout: false }).value.spec.buttons.length, 0, 'the owner can turn the opt-out button off');
  const tl = t([{ type: 'trigger_link', text: 'Pay now', link_code: 'abcdef0123' }]).value.spec.buttons[0];
  assert.equal(tl.url, 'https://app.example.com/l/abcdef0123?k={{1}}', 'a tracked link button carries the contact key in the variable');
  assert.match(t([{ type: 'trigger_link', text: 'x', link_code: 'nope' }]).error, /trigger links/);
});

test('buildComponents gives Meta its shape, sendComponents fills one send (D-A2-122, 126, 127)', () => {
  const c = R.cleanTemplate({ ...GOOD, category: 'marketing', header_format: 'text', header_text: 'News {{1}}', header_example: 'Sam', footer: 'Central Roof', buttons: [{ type: 'trigger_link', text: 'Pay', link_code: 'abcdef0123' }, { type: 'quick_reply', text: 'Yes' }] }, { optoutText: 'Stop promotions', appUrl: 'https://app.example.com' }).value;
  const comps = R.buildComponents(c);
  assert.deepEqual(comps.map((x) => x.type), ['HEADER', 'BODY', 'FOOTER', 'BUTTONS']);
  assert.deepEqual(comps[1].example, { body_text: [['Sam', 'Monday']] });
  assert.equal(comps[3].buttons[0].type, 'URL'); assert.equal(comps[3].buttons[0].url, 'https://app.example.com/l/abcdef0123?k={{1}}');
  assert.deepEqual(comps[3].buttons.slice(1).map((b) => b.type), ['QUICK_REPLY', 'QUICK_REPLY']);
  const send = R.sendComponents(c, { variables: ['Sam', 'Tuesday'], headerVariable: 'Fall', contactKey: '7.abc' });
  assert.deepEqual(send.find((x) => x.type === 'body').parameters.map((p) => p.text), ['Sam', 'Tuesday']);
  assert.equal(send.find((x) => x.type === 'header').parameters[0].text, 'Fall');
  const btn = send.filter((x) => x.type === 'button');
  assert.deepEqual([btn[0].sub_type, btn[0].parameters[0].text], ['url', '7.abc']);
  assert.equal(btn[2].parameters[0].payload, R.OPTOUT_PAYLOAD, 'the opt-out button carries the payload that opts the contact out');
  assert.equal(btn[1].parameters[0].payload, 'rh_qr_1');
});

// ---------------- media and interactive (D-A2-123, 124, 125) ----------------
test('media: picture, video, audio, document; https only; captions except on audio', () => {
  assert.equal(R.cleanMedia({ kind: 'video', link: 'https://f.example/a.mp4', caption: 'Roof' }).value.caption, 'Roof');
  assert.equal(R.cleanMedia({ kind: 'audio', link: 'https://f.example/a.mp3', caption: 'ignored' }).value.caption, '');
  assert.match(R.cleanMedia({ kind: 'gif', link: 'https://f.example/a' }).error, /picture, video, audio or document/);
  assert.match(R.cleanMedia({ kind: 'image', link: 'http://f.example/a.png' }).error, /https/);
  assert.equal(R.cleanMedia({ kind: 'document', link: 'https://f.example/a.pdf', filename: 'a/b:c.pdf' }).value.filename, 'a_b_c.pdf');
  const body = R.messageBody({ to: '15025550123' }, { media: { kind: 'document', link: 'https://f.example/a.pdf', caption: 'Estimate', filename: 'est.pdf' } });
  assert.deepEqual(body.document, { link: 'https://f.example/a.pdf', caption: 'Estimate', filename: 'est.pdf' });
  assert.equal(R.messageBody({ to: '1' }, { media: { kind: 'audio', link: 'https://f.example/a.mp3', caption: 'x' } }).audio.caption, undefined);
});

test('interactive: reply buttons, list, link button, location, contact card, form', () => {
  const b = R.cleanInteractive({ kind: 'buttons', body: 'Ready?', buttons: 'Yes\nNo\nLater' });
  assert.deepEqual(b.value.buttons.map((x) => [x.id, x.title]), [['btn_1', 'Yes'], ['btn_2', 'No'], ['btn_3', 'Later']]);
  assert.match(R.cleanInteractive({ kind: 'buttons', body: 'x', buttons: 'a\nb\nc\nd' }).error, /1 to 3/);
  assert.match(R.cleanInteractive({ kind: 'buttons', body: 'x', buttons: 'a very long button title here' }).error, /20 characters/);
  assert.match(R.cleanInteractive({ kind: 'buttons', body: 'x', buttons: 'Yes\nyes' }).error, /own text/);
  const l = R.cleanInteractive({ kind: 'list', body: 'Pick', button: 'Choose', rows: 'Shingles|3 tab\nMetal' });
  assert.equal(l.value.sections[0].rows.length, 2);
  assert.match(R.cleanInteractive({ kind: 'list', body: 'Pick', button: 'Choose', rows: Array.from({ length: 11 }, (_, i) => `r${i}`).join('\n') }).error, /1 to 10 rows/);
  assert.match(R.cleanInteractive({ kind: 'list', body: 'Pick', rows: 'a' }).error, /opens the list/);
  assert.match(R.cleanInteractive({ kind: 'cta_url', body: 'x', display_text: 'Go', url: 'http://x.example' }).error, /https/);
  assert.match(R.cleanInteractive({ kind: 'location', latitude: '91', longitude: '0' }).error, /latitude/);
  assert.match(R.cleanInteractive({ kind: 'contact', contact_name: 'Sam', contact_phone: '12' }).error, /phone/);
  assert.match(R.cleanInteractive({ kind: 'flow', body: 'x', flow_id: 'abc' }).error, /saved form/);
  assert.match(R.cleanInteractive({ kind: 'poll' }).error, /Choose/);
  const meta = R.interactiveToMeta(b.value);
  assert.equal(meta.interactive.type, 'button'); assert.deepEqual(meta.interactive.action.buttons[0], { type: 'reply', reply: { id: 'btn_1', title: 'Yes' } });
  assert.equal(R.interactiveToMeta(l.value).interactive.action.sections[0].rows[0].description, '3 tab');
  assert.equal(R.interactiveToMeta(R.cleanInteractive({ kind: 'location', latitude: 37.7, longitude: -84.3, name: 'Shop' }).value).type, 'location');
  assert.equal(R.interactiveToMeta(R.cleanInteractive({ kind: 'contact', contact_name: 'Sam Roe', contact_phone: '+15555550123' }).value).contacts[0].phones[0].phone, '+15555550123');
  const fl = R.interactiveToMeta(R.cleanInteractive({ kind: 'flow', body: 'Fill in', flow_id: '123456', cta: 'Open' }).value, { flowToken: 'rh7.abc' });
  assert.deepEqual([fl.interactive.type, fl.interactive.action.parameters.flow_id, fl.interactive.action.parameters.flow_token], ['flow', '123456', 'rh7.abc']);
});

test('flows: questions parsed from lines, one screen of Flow JSON with a submit that returns every answer', () => {
  const f = R.cleanFlowFields('Your name:text\nEmail address:email\nAnything else:textarea:no');
  assert.deepEqual(f.value.map((x) => [x.key, x.type, x.required]), [['your_name', 'text', true], ['email_address', 'email', true], ['anything_else', 'textarea', false]]);
  assert.match(R.cleanFlowFields('Name:colour').error, /unknown type/);
  assert.match(R.cleanFlowFields('').error, /1 to 8/);
  assert.match(R.cleanFlowFields('A very long question label here:text').error, /20 characters/);
  const j = R.flowJson(f.value, { title: 'Quote', submit: 'Send' });
  const form = j.screens[0].layout.children[0];
  assert.equal(form.children.at(-1).type, 'Footer');
  assert.equal(form.children.at(-1)['on-click-action'].payload.your_name, '${form.your_name}');
  assert.equal(form.children[2].type, 'TextArea');
});

test('replies: a Flow answer, a button tap and a list pick are read from the webhook message', () => {
  const flow = R.replyOf({ type: 'interactive', interactive: { type: 'nfm_reply', nfm_reply: { response_json: JSON.stringify({ flow_token: 'rh3.xx', your_name: 'Sam', n: 5 }) } } });
  assert.deepEqual([flow.kind, flow.flowToken, flow.answers], ['flow', 'rh3.xx', { your_name: 'Sam', n: '5' }]);
  assert.deepEqual(R.replyOf({ type: 'interactive', interactive: { button_reply: { id: 'yes', title: 'Yes' } } }), { kind: 'choice', id: 'yes', title: 'Yes' });
  assert.equal(R.replyOf({ type: 'interactive', interactive: { list_reply: { id: 'row_2', title: 'Metal' } } }).id, 'row_2');
  assert.deepEqual(R.replyOf({ type: 'button', button: { payload: R.OPTOUT_PAYLOAD, text: 'Stop promotions' } }), { kind: 'choice', id: R.OPTOUT_PAYLOAD, title: 'Stop promotions' });
  assert.equal(R.replyOf({ type: 'text', text: { body: 'hi' } }), null);
});

test('webhook parsing carries the username and business-scoped user id, and a message with no phone number (D-A2-128)', () => {
  const p = WA.parseWebhook({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: { metadata: { phone_number_id: '1' }, contacts: [{ profile: { name: 'Sam', username: 'sam.roe' }, user_id: 'US.123', wa_id: '' }],
    messages: [{ from_user_id: 'US.123', id: 'wamid.1', type: 'interactive', interactive: { button_reply: { id: 'yes', title: 'Yes' } }, timestamp: '1700000000' }] } }] }] });
  const m = p.messages[0];
  assert.deepEqual([m.from, m.userId, m.username, m.name, m.body], ['', 'US.123', 'sam.roe', 'Sam', 'Yes']);
  assert.equal(m.raw.type, 'interactive');
  const q = WA.parseWebhook({ entry: [{ changes: [{ value: { messages: [{ from: '15025550123', id: 'w2', type: 'text', text: { body: 'hi' } }] } }] }] }).messages[0];
  assert.equal(q.raw, undefined); assert.equal(q.userId, undefined); assert.equal(q.from, '+15025550123');
});

// ---------------- sending through Meta (fake fetch) ----------------
const conn = { access_token: 'EAAB.test-token-0123456789abcdef', phone_number_id: '123456789012345', waba_id: '987654321098765' };
function fake() { const calls = []; const http = async (url, init = {}) => { calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null }); return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.OUT' }] }) }; }; return { calls, http }; }

test('sendFor: template components, media and interactive go to /messages; advanced types are refused while CRM_WA_ADVANCED is off', async () => {
  const f = fake();
  config.crm.waAdvanced = false; config.crm.waMmLite = false;
  await WA.sendFor(conn, { to: '+15025550123', body: 'x', template: 'order_update:en_US', payload: { components: [{ type: 'body', parameters: [{ type: 'text', text: 'Sam' }] }] } }, { http: f.http });
  assert.match(f.calls[0].url, /\/123456789012345\/messages$/);
  assert.deepEqual([f.calls[0].body.type, f.calls[0].body.to, f.calls[0].body.template.name, f.calls[0].body.template.components[0].type], ['template', '15025550123', 'order_update', 'body']);
  await assert.rejects(WA.sendFor(conn, { to: '+15025550123', body: 'x', payload: { media: { kind: 'video', link: 'https://f.example/a.mp4', caption: 'c' } } }, { http: f.http }), /CRM_WA_ADVANCED/);
  await assert.rejects(WA.sendFor(conn, { to: '', body: 'x', payload: { recipient: 'US.123' } }, { http: f.http }), /CRM_WA_ADVANCED/);
  assert.equal(f.calls.length, 1, 'nothing reached Meta for the refused ones');
  config.crm.waAdvanced = true;
  await WA.sendFor(conn, { to: '+15025550123', body: 'x', payload: { media: { kind: 'video', link: 'https://f.example/a.mp4', caption: 'c' } } }, { http: f.http });
  assert.deepEqual([f.calls[1].body.type, f.calls[1].body.video.caption], ['video', 'c']);
  await WA.sendFor(conn, { to: '+15025550123', body: 'x', payload: { interactive: R.cleanInteractive({ kind: 'buttons', body: 'Ready?', buttons: 'Yes\nNo' }).value } }, { http: f.http });
  assert.equal(f.calls[2].body.interactive.type, 'button');
  await WA.sendFor(conn, { to: '', body: 'x', payload: { recipient: 'US.123' } }, { http: f.http }).catch(() => {});
  config.crm.waAdvanced = false;
});

test('sendFor: a username recipient is sent as `recipient`, never `to`; the marketing endpoint is used only with CRM_WA_MM_LITE', async () => {
  config.crm.waAdvanced = true;
  const f = fake();
  await WA.sendFor(conn, { to: '', body: 'Hello', template: 'order_update:en_US', payload: { recipient: 'US.123', components: [] } }, { http: f.http });
  assert.deepEqual([f.calls[0].body.recipient, f.calls[0].body.to], ['US.123', undefined]);
  await WA.sendFor(conn, { to: 'US.123', body: 'Free text to a username', payload: { recipient: 'US.123' } }, { http: f.http });
  assert.deepEqual([f.calls[1].body.type, f.calls[1].body.recipient, f.calls[1].body.text.body], ['text', 'US.123', 'Free text to a username']);
  f.calls.shift();
  config.crm.waMmLite = false;
  await WA.sendFor(conn, { to: '+15025550123', body: 'x', template: 'spring_sale:en_US', payload: { components: [], marketing: true } }, { http: f.http });
  assert.match(f.calls[1].url, /\/messages$/);
  config.crm.waMmLite = true;
  await WA.sendFor(conn, { to: '+15025550123', body: 'x', template: 'spring_sale:en_US', payload: { components: [], marketing: true } }, { http: f.http });
  assert.match(f.calls[2].url, /\/marketing_messages$/);
  await WA.sendFor(conn, { to: '+15025550123', body: 'x', template: 'order_update:en_US', payload: { components: [], marketing: false } }, { http: f.http });
  assert.match(f.calls[3].url, /\/messages$/, 'a utility template never uses the marketing endpoint');
  config.crm.waAdvanced = false; config.crm.waMmLite = false;
});

test('scheduled send: a date in the past or beyond a year is refused', () => {
  const now = new Date('2026-11-07T12:00:00Z');
  const when = (v) => new Date(v);
  assert.match(R.cleanSchedule({ send_at: '2026-11-06T12:00:00Z' }, { now, when }).error, /passed/);
  assert.match(R.cleanSchedule({ send_at: '2028-01-01T12:00:00Z' }, { now, when }).error, /within a year/);
  assert.equal(R.cleanSchedule({ send_at: '2026-12-01T09:00:00Z' }, { now, when }).value.at.toISOString(), '2026-12-01T09:00:00.000Z');
  assert.match(R.cleanSchedule({ send_at: 'soon' }, { now, when }).error, /date and time/);
});

// ---------------- Messenger and Instagram (GHL-028, 029) ----------------
test('DM webhook: messages and quick-reply taps are read, echoes and delivery receipts are not', () => {
  const ev = D.parseMessaging({ object: 'page', entry: [{ id: 'PAGE1', messaging: [
    { sender: { id: 'U1' }, recipient: { id: 'PAGE1' }, timestamp: 1700000000000, message: { mid: 'm1', text: 'Hi there' } },
    { sender: { id: 'U1' }, recipient: { id: 'PAGE1' }, timestamp: 1700000001000, message: { mid: 'm2', text: 'Yes', quick_reply: { payload: 'yes' } } },
    { sender: { id: 'PAGE1' }, recipient: { id: 'U1' }, timestamp: 1700000002000, message: { mid: 'm3', text: 'Our reply', is_echo: true } },
    { sender: { id: 'U1' }, recipient: { id: 'PAGE1' }, timestamp: 1700000003000, delivery: { mids: ['m3'] } },
    { sender: { id: 'U1' }, recipient: { id: 'PAGE1' }, timestamp: 1700000004000, message: { mid: 'm4', attachments: [{ type: 'image' }] } },
  ] }] });
  assert.equal(ev.length, 4);
  assert.deepEqual([ev[0].network, ev[0].text, ev[1].quickPayload, ev[2].echo, D.bodyOf(ev[3])], ['facebook', 'Hi there', 'yes', true, '[image]']);
  assert.equal(D.parseMessaging({ object: 'instagram', entry: [{ id: 'IG1', messaging: [{ sender: { id: 'S' }, recipient: { id: 'IG1' }, message: { mid: 'i1', text: 'dm' } }] }] })[0].network, 'instagram');
  assert.deepEqual(D.parseMessaging({ object: 'user', entry: [] }), []);
  assert.deepEqual(D.NETWORKS, { facebook: 'fb', instagram: 'ig' });
});

test('DM quick replies: 1 to 13 buttons of up to 20 characters, ids from the text, the 24-hour window', () => {
  const o = D.cleanOptions('Yes\nNo thanks|no\nCall me');
  assert.deepEqual(o.value.map((x) => [x.title, x.payload]), [['Yes', 'yes'], ['No thanks', 'no'], ['Call me', 'call_me']]);
  assert.match(D.cleanOptions('').error, /at least one/);
  assert.match(D.cleanOptions(Array.from({ length: 14 }, (_, i) => `b${i}`).join('\n')).error, /13/);
  assert.match(D.cleanOptions('This button text is much too long').error, /20 characters/);
  assert.match(D.cleanOptions('Yes\nYES').error, /own text/);
  const body = D.sendBody('U1', 'Pick one', o.value);
  assert.deepEqual([body.recipient.id, body.messaging_type, body.message.quick_replies[0]], ['U1', 'RESPONSE', { content_type: 'text', title: 'Yes', payload: 'yes' }]);
  assert.equal(D.sendBody('U1', 'Plain').message.quick_replies, undefined);
  const now = new Date('2026-11-07T12:00:00Z');
  assert.equal(D.withinWindow(new Date(now.getTime() - 23 * 3600000), now), true);
  assert.equal(D.withinWindow(new Date(now.getTime() - 25 * 3600000), now), false);
  assert.equal(D.withinWindow(null, now), false);
});

// ---------------- text opt-out line (D-A1-104) ----------------
test('text compliance: the sender name goes first, the opt-out line last, never twice; first-text-only is honored', () => {
  const on = { enabled: 1, optout_text: 'Reply STOP to opt out.', sender_name: 'Central Roof', first_only: 0 };
  assert.equal(S.composeSms('Your estimate is ready.', on), 'Central Roof: Your estimate is ready.\nReply STOP to opt out.');
  assert.equal(S.composeSms('Central Roof: hi', on), 'Central Roof: hi\nReply STOP to opt out.', 'the name is not repeated');
  assert.equal(S.composeSms('Reply STOP to end.', on), 'Central Roof: Reply STOP to end.', 'a message that already says STOP gets no second line');
  assert.equal(S.composeSms('hello', { ...on, enabled: 0 }), 'hello');
  assert.equal(S.composeSms('hello', { ...on, first_only: 1 }, { first: false }), 'Central Roof: hello');
  assert.equal(S.composeSms('hello', { ...on, first_only: 1 }, { first: true }), 'Central Roof: hello\nReply STOP to opt out.');
  assert.equal(S.composeSms('hello', { ...on, sender_name: '' }), 'hello\nReply STOP to opt out.');
  assert.equal(S.composeSms('hello', null), 'hello');
});

test('text compliance settings: the line must say STOP and the name stays plain', () => {
  assert.match(S.cleanSmsSettings({ enabled: '1', optout_text: 'Tell us to go away' }).error, /STOP/);
  assert.match(S.cleanSmsSettings({ sender_name: '<b>x</b>' }).error, /sender name/);
  const ok = S.cleanSmsSettings({ enabled: '1', optout_text: 'Text STOP to unsubscribe', sender_name: "Marcos' Roofing", first_only: 'on' });
  assert.deepEqual(ok.value, { enabled: 1, optout_text: 'Text STOP to unsubscribe', sender_name: "Marcos' Roofing", first_only: 1 });
  assert.equal(S.cleanSmsSettings({}).value.optout_text, S.DEFAULT_OPTOUT);
});

// ---------------- email dashboard and attribution (GHL-302, D-A5-067) ----------------
const D1 = (d) => new Date(`2026-11-${String(d).padStart(2, '0')}T12:00:00Z`);
const mail = (id, contact, key, sent, extra = {}) => ({ id, contact_id: contact, key, label: key, kind: key.split(':')[0], sent_at: D1(sent), opened_at: null, clicked_at: null, ...extra });

test('attribution: a payment goes to the latest email touch inside the window, once, by the chosen rule', () => {
  const sends = [
    mail(1, 10, 'campaign:1', 1, { clicked_at: D1(1) }),
    mail(2, 10, 'workflow:Follow-up', 4, { clicked_at: D1(5), opened_at: D1(4) }),
    mail(3, 10, 'sequence:2', 6, { opened_at: D1(6) }),
    mail(4, 11, 'campaign:1', 2, {}),
  ];
  const pay = (id, contact, day, cents) => ({ kind: 'payment', id, contact_id: contact, at: D1(day), cents });
  const r = E.attribute([pay(1, 10, 7, 50000), pay(2, 11, 9, 20000), pay(3, 12, 9, 10000)], sends, { windowDays: 7, mode: 'click' });
  assert.equal(r.rows.length, 1);
  assert.deepEqual([r.rows[0].key, r.rows[0].cents], ['workflow:Follow-up', 50000], 'the latest CLICK before the payment wins, not the later open');
  assert.deepEqual([r.attributed, r.attributed_cents, r.unattributed, r.unattributed_cents, r.total_cents], [1, 50000, 2, 30000, 80000]);
  const open = E.attribute([pay(1, 10, 7, 50000)], sends, { windowDays: 7, mode: 'open' });
  assert.equal(open.rows[0].key, 'sequence:2', 'with "open or click" the later open wins');
  const sent = E.attribute([pay(2, 11, 9, 20000)], sends, { windowDays: 7, mode: 'sent' });
  assert.equal(sent.rows[0].key, 'campaign:1', 'with "any email sent" a bare send counts');
  const short = E.attribute([pay(1, 10, 7, 50000)], sends, { windowDays: 1, mode: 'click' });
  assert.equal(short.attributed, 0, 'a click 2 days before is outside a 1-day window');
  const after = E.attribute([pay(1, 10, 3, 100)], [mail(9, 10, 'campaign:9', 4, { clicked_at: D1(4) })], { windowDays: 30, mode: 'click' });
  assert.equal(after.attributed, 0, 'an email after the payment never gets the credit');
  assert.equal(E.attribute([], sends).total_cents, 0);
});

test('attribution: another contact\'s email never gets the credit, and no payment is counted twice', () => {
  const sends = [mail(1, 10, 'campaign:1', 1, { clicked_at: D1(1) }), mail(2, 10, 'campaign:2', 1, { clicked_at: D1(2) })];
  const r = E.attribute([{ kind: 'order', id: 1, contact_id: 99, at: D1(3), cents: 1000 }, { kind: 'order', id: 2, contact_id: 10, at: D1(3), cents: 2500 }], sends, { windowDays: 7 });
  assert.equal(r.attributed + r.unattributed, 2);
  assert.equal(r.rows.reduce((a, x) => a + x.cents, 0), 2500);
  assert.equal(r.rows[0].key, 'campaign:2');
});

test('dashboard range: presets, custom dates, bad input', () => {
  const now = new Date('2026-11-07T10:00:00Z');
  assert.deepEqual(E.rangeOf({}, now), { from: '2026-10-09', to: '2026-11-07', days: 30, preset: '30' });
  assert.equal(E.rangeOf({ days: '7' }, now).from, '2026-11-01');
  assert.equal(E.rangeOf({ days: '13' }, now).days, 30, 'an unknown preset falls back to 30');
  assert.deepEqual(E.rangeOf({ from: '2026-10-01', to: '2026-10-31' }, now), { from: '2026-10-01', to: '2026-10-31', days: 31, preset: '' });
  assert.throws(() => E.rangeOf({ from: '2026-11-02', to: '2026-11-01' }, now), /after the end date/);
  assert.throws(() => E.rangeOf({ from: '2020-01-01', to: '2026-11-01' }, now), /800 days/);
});

test('dashboard CSV: every cell is formula-safe and the days follow the table', () => {
  const shape = { sent: 10, delivered: 9, bounced: 1, opened: 4, clicked: 2, replied: 1, open_rate: 44.4, click_rate: 22.2 };
  const csv = E.dashboardCsv({ by_source: [{ kind: 'campaign', ...shape }], top: [{ kind: 'workflow', label: '=HYPERLINK("x")', ...shape }], days: [{ day: '2026-11-01', sent: 3, opened: 1, clicked: 0 }] });
  const lines = csv.trim().split('\r\n');
  assert.equal(lines[0], 'source,name,sent,delivered,bounced,opened,clicked,replied,open_rate_pct,click_rate_pct');
  assert.equal(lines[1].startsWith('Bulk campaigns,'), true);
  assert.equal(lines[2].includes('"=HYPERLINK'), false, 'a formula is neutralised');
  assert.ok(lines.includes('day,sent,opened,clicked') && lines.includes('2026-11-01,3,1,0'));
});

// ---------------- DNS records at Cloudflare (GHL-132) ----------------
test('DNS auto-setup refuses while CRM_DNS_AUTOSETUP is off, and a token needs the right shape', async () => {
  config.crm.dnsAutosetup = false;
  await assert.rejects(S.saveDnsConnection({ workspaceId: 1, projectId: 1, userId: 1, role: 'owner' }, { api_token: 'x'.repeat(30), zone_id: 'a'.repeat(32) }), /off on this server/);
  await assert.rejects(S.saveDnsConnection({ workspaceId: 1, projectId: 1, userId: 1, role: 'member' }, {}), /owner or admin/);
  config.crm.dnsAutosetup = true;
  await assert.rejects(S.saveDnsConnection({ workspaceId: 1, projectId: 1, userId: 1, role: 'owner' }, { api_token: 'short', zone_id: 'a'.repeat(32) }), /API token/);
  await assert.rejects(S.saveDnsConnection({ workspaceId: 1, projectId: 1, userId: 1, role: 'owner' }, { api_token: 'x'.repeat(30), zone_id: 'zzz' }), /32-character/);
  config.crm.dnsAutosetup = false;
});
