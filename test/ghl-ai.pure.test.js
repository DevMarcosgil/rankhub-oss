// GHL parity wave 2, lane 14 (migrations 300-303): the AI Employee rules that need no database and no model.
// A fake model is never even needed here: these are the pure parts (chunking, ranking, brand and claims checks, prompts,
// money maths, the agent tool allow-list, the Workflow AI catalogue and the voice rules).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as T from '../src/ai/text.js';
import * as wfai from '../src/ai/workflow-ai.js';
import * as agents from '../src/ai/agents.js';
import * as bot from '../src/ai/conversation-ai.js';
import * as reviews from '../src/ai/reviews-ai.js';
import * as studio from '../src/ai/studio.js';
import * as voice from '../src/ai/voice.js';
import * as wf from '../src/crm/workflows.js';

const lists = JSON.parse(fs.readFileSync(new URL('../data/rules/social-posting-laws.json', import.meta.url), 'utf8')).lists;

test('chunkText: paragraphs pack up to the target, long text splits at sentences, empty input gives nothing', () => {
  assert.deepEqual(T.chunkText('   \n\n  '), []);
  const para = (n) => `Paragraph ${n}. ` + 'We repair flat roofs and sheet metal. '.repeat(10);
  const text = [1, 2, 3, 4, 5].map(para).join('\n\n');
  const chunks = T.chunkText(text, 900);
  assert.ok(chunks.length >= 2 && chunks.length <= 5);
  assert.ok(chunks.every((c) => c.length <= 900 + 40), 'no chunk is far over the target');
  assert.equal(chunks.join(' ').replace(/\s+/g, ' ').includes('Paragraph 3.'), true, 'nothing is dropped');
  const one = 'Word '.repeat(1000).trim();
  assert.ok(T.chunkText(one, 900).every((c) => c.length <= 900), 'a sentence with no break is cut');
  assert.ok(T.chunkText('x'.repeat(T.MAX_SOURCE_CHARS * 2)).join('').length <= T.MAX_SOURCE_CHARS);
});

test('rankChunks: the passage that answers ranks first, unrelated questions find nothing and count as a gap', () => {
  const chunks = [
    { id: 1, body: 'Our office hours are Monday to Friday from 8 to 5. Closed on weekends.' },
    { id: 2, body: 'We repair TPO and PVC flat roofs, shingle roofs and metal roofs in Richmond and Lexington.' },
    { id: 3, body: 'Payment is due within 30 days of the invoice date. We accept checks.' },
  ];
  const hours = T.rankChunks('What are your office hours on Monday?', chunks);
  assert.equal(hours[0].id, 1);
  assert.ok(hours[0].coverage >= 0.5 && !T.isGap(hours));
  const roofs = T.rankChunks('do you repair metal roofs', chunks);
  assert.equal(roofs[0].id, 2);
  const off = T.rankChunks('Do you offer lawn mowing?', chunks);
  assert.ok(T.isGap(off), 'no passage covers it');
  assert.deepEqual(T.rankChunks('', chunks), []);
  assert.deepEqual(T.rankChunks('hours', []), []);
  assert.ok(T.isGap([]));
});

test('htmlToText drops scripts and styles; sameHostLinks stays on the host and skips files and fragments', () => {
  const html = '<html><head><title>FAQ &amp; Pricing</title><style>p{}</style></head><body><script>alert(1)</script><h1>Hello</h1><p>Open&nbsp;daily</p>'
    + '<a href="/about#team">About</a><a href="https://other.example/x">Other</a><a href="/logo.png">Logo</a><a href="/about">Again</a><a href="mailto:a@b.co">Mail</a></body></html>';
  const text = T.htmlToText(html);
  assert.ok(text.includes('Hello') && text.includes('Open daily') && !text.includes('alert') && !text.includes('p{}'));
  assert.equal(T.titleOfHtml(html), 'FAQ & Pricing');
  assert.deepEqual(T.sameHostLinks(html, 'https://shop.example/faq'), ['https://shop.example/about']);
});

test('brandHits uses the real word lists: profanity, religion and politics are held, clean text passes, whole words only', () => {
  for (const kind of ['profanity', 'religion', 'politics']) {
    const word = lists[kind][0];
    const hits = T.brandHits(`We think the ${word} is fine here.`);
    assert.ok(hits.some((h) => h.kind === kind), `${kind}: "${word}" is found`);
    assert.equal(T.brandOk(`xx${word}yy`), true, 'only whole words match');
  }
  assert.equal(T.brandOk('Thanks for reaching out. We can come look at the roof on Tuesday.'), true);
});

test('handoffReason: stop words and hand-off words pause the bot, ordinary words do not', () => {
  assert.equal(T.handoffReason('STOP').kind, 'stop');
  assert.equal(T.handoffReason('please do not contact me again').kind, 'stop');
  assert.equal(T.handoffReason('Can I talk to a real person?').kind, 'handoff');
  assert.equal(T.handoffReason('I want a refund').word, 'refund');
  assert.equal(T.handoffReason('my guy is the foreman', 'foreman').word, 'foreman');
  assert.equal(T.handoffReason('The stopwatch broke but the roof is fine'), null);
  assert.equal(T.handoffReason('What time can you come on Tuesday?'), null);
});

test('unsupportedClaims: a price, phone number or link the model was not given is caught; given ones pass', () => {
  const allowed = 'Our line is (859) 555-0100. Visit example.com/book. Inspections cost $150.';
  assert.deepEqual(T.unsupportedClaims('An inspection is $150 and you can call 859-555-0100 or see example.com/book.', allowed), []);
  assert.deepEqual(T.unsupportedClaims('That will be $1,299.', allowed).map((c) => c.kind), ['price']);
  assert.deepEqual(T.unsupportedClaims('Call 606-555-0199 today.', allowed).map((c) => c.kind), ['phone']);
  assert.deepEqual(T.unsupportedClaims('See http://totally-made-up.com/deal now.', allowed).map((c) => c.kind), ['link']);
  assert.deepEqual(T.unsupportedClaims('We will be there at 3 pm on the 5th.', allowed), []);
});

test('pickLabel and parseChoices', () => {
  assert.equal(T.pickLabel('Booking', ['booking', 'pricing']), 'booking');
  assert.equal(T.pickLabel('"pricing".', ['booking', 'pricing']), 'pricing');
  assert.equal(T.pickLabel('I think this is about pricing, not booking', ['booking', 'pricing']), null, 'two labels in a sentence is ambiguous');
  assert.equal(T.pickLabel('none of these', ['booking', 'pricing']), null);
  assert.deepEqual(wfai.parseChoices('booking=ask_time\n pricing = end \nother'), [{ label: 'booking', to: 'ask_time' }, { label: 'pricing', to: 'end' }, { label: 'other', to: '' }]);
});

test('money maths is exact integer micro-dollars; markup and cents round up', () => {
  assert.equal(T.costMicro(1000, 500, { input: 2, output: 10 }), 7000);
  assert.equal(T.costMicro(1000, 500, null), null);
  assert.equal(T.costMicro(-1, 5, { input: 2, output: 10 }), null);
  assert.equal(T.withMarkup(7000, 2000), 8400);
  assert.equal(T.withMarkup(7000, 0), 7000);
  assert.equal(T.microToCents(8400), 1);
  assert.equal(T.microToCents(0), 0);
  assert.equal(T.microToCents(10001), 2);
});

test('the Conversation AI prompt carries the knowledge and the rules, fences nothing it should not, and differs by channel', () => {
  const hits = [{ title: 'Hours', body: 'Open Monday to Friday 8 to 5.' }];
  const base = { bot: { persona: 'Sam', instructions: 'Be brief.' }, business: 'Acme Roofing', contactName: 'Pat', messages: [{ direction: 'inbound', body: 'When are you open?' }], hits };
  const sms = bot.buildPrompt({ ...base, channel: 'sms' });
  assert.match(sms.system, /under 300 characters/);
  assert.match(sms.system, /Never make up a price, a date, a phone number/);
  assert.match(sms.system, /virtual assistant/);
  assert.match(sms.system, /Be brief\./);
  assert.match(sms.user, /Open Monday to Friday 8 to 5\./);
  assert.match(sms.user, /Customer: When are you open\?/);
  const email = bot.buildPrompt({ ...base, channel: 'email', kind: 'followup' });
  assert.match(email.system, /plain-text email/);
  assert.match(email.system, /follow-up/);
  const none = bot.buildPrompt({ ...base, channel: 'sms', hits: [] });
  assert.match(none.user, /none found/);
});

test('flow templates and guided setup invent no numbers, prices or contact details', () => {
  for (const t of bot.FLOW_TEMPLATES) assert.deepEqual(T.unsupportedClaims(t.instructions, ''), [], t.key);
  assert.ok(bot.FLOW_TEMPLATES.length >= 4 && new Set(bot.FLOW_TEMPLATES.map((t) => t.key)).size === bot.FLOW_TEMPLATES.length);
  const g = bot.guidedInstructions({ business_name: 'Acme Roofing', services: 'flat roof repair', service_area: 'Richmond', never_say: 'prices', handoff_when: 'they ask for the owner' });
  assert.match(g, /Acme Roofing/); assert.match(g, /flat roof repair/); assert.match(g, /Never discuss or promise: prices/); assert.match(g, /Never make up prices/);
});

test('agent tools: a fixed list with no way to send, post, charge or delete', () => {
  assert.ok(agents.TOOL_KEYS.length >= 6);
  for (const k of agents.TOOL_KEYS) {
    assert.doesNotMatch(k, /send|post|charge|pay|delete|remove|publish/, k);
    assert.ok(['read', 'internal write', 'draft only'].includes(agents.AGENT_TOOLS[k].effect), k);
  }
  assert.equal(agents.AGENT_TOOLS.draft_message.effect, 'draft only');
  const built = agents.buildTools({ workspaceId: 1, projectId: 1 }, ['search_knowledge', 'send_sms', 'add_note']);
  assert.deepEqual(built.map((t) => t.name), ['search_knowledge', 'add_note'], 'an unknown name is dropped, never run');
  assert.ok(built.every((t) => typeof t.run === 'function' && t.input_schema.type === 'object'));
});

test('Workflow AI catalogue: every AI step is a live action with settings, an executor and a publish check', () => {
  const live = new Map(wf.catalogue().actions.filter((a) => a.status === 'live').map((a) => [a.key, a]));
  const src = fs.readFileSync(new URL('../src/crm/workflows.js', import.meta.url), 'utf8');
  for (const k of wfai.AI_STEP_TYPES) {
    assert.ok(live.has(k), `${k} is live in the catalogue`);
    assert.ok(Array.isArray(wf.STEP_FIELDS[k]), `${k} has settings`);
    assert.ok(src.includes(`case '${k}'`), `${k} has an executor case`);
  }
  for (const k of ['ai_summarize', 'ai_draft_message', 'ai_extract_data', 'ai_intent_detection']) assert.ok(live.has(k), k);
  const def = wf.validateDefinition({ trigger: { type: 'manual' }, steps: [{ id: 'a', type: 'ai_decision_maker', config: { question: 'Is it urgent?' } }, { id: 'b', type: 'ai_translate', config: {} }] });
  const errs = wf.stepConfigErrors(def);
  assert.ok(errs.some((e) => /Step 1 .*Choices/.test(e)), errs.join('|'));
  assert.ok(errs.some((e) => /Step 2 .*Translate into is empty/.test(e)), errs.join('|'));
  assert.deepEqual(wf.stepConfigErrors(wf.validateDefinition({ trigger: { type: 'manual' }, steps: [{ id: 'a', type: 'ai_summarize', config: { source: 'conversation' } }] })), []);
});

test('Reviews AI and AI Studio prompts forbid inventing facts; a negative review gets the calm, no-offer instruction', () => {
  const review = { author: 'Pat Lee', rating: 1, source: 'google', body: 'Late and messy.' };
  const neg = reviews.replyPrompt({ review, settings: { tone: 'warm', instructions: '', signoff: 'The Acme team' }, business: 'Acme', negative: true });
  assert.match(neg.system, /do not offer money, discounts or free work/);
  assert.match(neg.system, /End with this sign-off exactly: The Acme team/);
  assert.match(neg.system, /Never invent facts/);
  const pos = reviews.replyPrompt({ review: { ...review, rating: 5 }, settings: { tone: 'brief', instructions: '', signoff: '' }, business: 'Acme', negative: false });
  assert.match(pos.system, /positive/);
  const sp = studio.studioPrompt({ kind: 'page_copy', brief: 'Roof repair landing page', tone: 'friendly', audience: '', business: 'Acme', hits: [] });
  assert.match(sp.system, /Never invent a statistic, testimonial/);
  assert.match(sp.system, /placeholder/);
  assert.match(sp.system, /no profanity, religion, politics/);
  assert.deepEqual(Object.keys(studio.KINDS), ['email', 'sms', 'social_post', 'ad_copy', 'page_copy']);
});

test('Voice AI: no adapter means not ready; a bad adapter is refused; call hours are 8 to 9 in the zone', () => {
  voice.clearVoiceAdapter();
  assert.equal(voice.voiceStatus().ready, false);
  assert.match(voice.voiceStatus().reason, /No telephony provider/);
  assert.throws(() => voice.registerVoiceAdapter({ name: 'x' }), /configured/);
  voice.registerVoiceAdapter({ name: 'fake', configured: () => false });
  assert.match(voice.voiceStatus().reason, /keys are not set/);
  voice.registerVoiceAdapter({ name: 'fake', configured: () => true });
  assert.equal(voice.voiceStatus().ready, true);
  voice.clearVoiceAdapter();
  const noon = new Date('2026-10-19T16:00:00Z'); // 12:00 in New York
  const late = new Date('2026-10-20T05:30:00Z'); // 01:30 in New York, 22:30 in Los Angeles
  assert.equal(voice.inCallHours(noon, 'America/New_York'), true);
  assert.equal(voice.inCallHours(late, 'America/New_York'), false);
  assert.equal(voice.inCallHours(late, 'America/Los_Angeles'), false);
  assert.deepEqual(voice.SPEECH_MODES, ['pipeline', 'speech_to_speech']);
});
