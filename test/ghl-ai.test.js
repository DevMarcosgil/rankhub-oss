// GHL parity wave 2, lane 14 (migrations 300-303), AI Employee against a real database and a FAKE model.
// No test calls a real model: llm.aiDeps.complete / completeWithTools are replaced and every call is counted.
//   gate + metering (off by default, plan cap, usage and rebilling statement, isolation), knowledge base (ingest, search, gaps, crawl),
//   Conversation AI (suggest, auto through the send gates, holds, hand-off, one answer per message, follow-ups),
//   Agent Studio (tool allow-list, test-then-publish, scope), Reviews AI (drafts only, drip), Ask AI (read-only, money),
//   AI Studio, Workflow AI steps and builder, Voice AI behind a fake telephony adapter, the page, and the background tick.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const llm = await import('../src/ai/llm.js');
const kb = await import('../src/ai/knowledge.js');
const bot = await import('../src/ai/conversation-ai.js');
const agents = await import('../src/ai/agents.js');
const rev = await import('../src/ai/reviews-ai.js');
const ask = await import('../src/ai/ask.js');
const studio = await import('../src/ai/studio.js');
const voice = await import('../src/ai/voice.js');
const wfb = await import('../src/ai/workflow-builder-ai.js');
const aiJobs = await import('../src/ai/jobs.js');
const messaging = await import('../src/crm/messaging.js');
const wf = await import('../src/crm/workflows.js');

const lists = JSON.parse(fs.readFileSync(new URL('../data/rules/social-posting-laws.json', import.meta.url), 'utf8')).lists;

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });

// ---------------------------------------------------------------------------------------------- the fake model
const fake = {
  calls: [], toolCalls: [], reply: 'OK.', script: [],
  reset() { this.calls = []; this.toolCalls = []; this.reply = 'OK.'; this.script = []; },
};
llm.aiDeps.configured = () => true;
llm.aiDeps.complete = async ({ system, user }) => {
  fake.calls.push({ system, user });
  const text = typeof fake.reply === 'function' ? fake.reply({ system, user }) : fake.reply;
  return { text, usage: { input: 100, output: 20 }, model: 'claude-sonnet-5-5', stopReason: 'end_turn', truncated: false };
};
llm.aiDeps.completeWithTools = async ({ system, messages, tools, toolChoice }) => {
  fake.toolCalls.push({ system, messages: structuredClone(messages), tools, toolChoice });
  const step = fake.script.shift() || { text: 'Done.' };
  const toolUses = (step.toolUses || []).map((u) => ({ id: u.id, name: u.name, input: u.input || {} }));
  const content = [...(step.text ? [{ type: 'text', text: step.text }] : []), ...toolUses.map((u) => ({ type: 'tool_use', id: u.id, name: u.name, input: u.input }))];
  return { content, text: step.text || '', toolUses, usage: { input: 100, output: 20 }, model: 'claude-sonnet-5-5', stopReason: toolUses.length ? 'tool_use' : 'end_turn' };
};
beforeEach(async () => { await resetTables(); fake.reset(); voice.clearVoiceAdapter(); });

// ---------------------------------------------------------------------------------------------- tenants
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let n = 0;
async function tenant(label = 'ai') {
  n++;
  const email = `${label}${n}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${label} ${n}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `ai-${n}.example`]);
  return member({ workspaceId, userId, projectId: p.insertId });
}
function member({ workspaceId, userId, projectId }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/crm/ai-employee?format=json&project=${projectId}${extra}`;
  return {
    workspaceId, userId, projectId, b, scope: { workspaceId, projectId, userId },
    read: async (extra = '') => { const r = await b.get(url(extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); },
    act: (payload) => b.post(url(), payload),
    must: async (payload) => { const r = await b.post(url(), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; },
  };
}
async function addUser(t, role) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `${role}-${t.workspaceId}-${++n}@example.com`, hashPassword('longenough123'), role, role]);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}
const aiOn = (t, extra = {}) => llm.saveAiSettings(t.scope, { enabled: '1', workflow_ai_enabled: '1', ...extra });
async function contact(t, name = 'Pat Lee', extra = {}) {
  const r = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, name, extra.email ?? `c${++n}@example.com`, extra.phone ?? '+18595550123']);
  return r.insertId;
}
// A conversation with one fresh inbound message.
async function thread(t, { channel = 'email', name = 'Pat Lee', inbound = 'What are your hours?', contactId = null } = {}) {
  const cid = contactId ?? await contact(t, name);
  const conv = await messaging.openConversation(t.scope, { contact_id: cid, channel });
  const inb = await messaging.logInbound(t.scope, { conversation_id: conv.id, body: inbound, subject: channel === 'email' ? 'Question' : '' });
  return { contactId: cid, convId: conv.id, inboundId: inb.id };
}
const inbound = (t, th, body) => messaging.logInbound(t.scope, { conversation_id: th.convId, body, subject: '' });
const msgsOf = (convId) => q('SELECT id, direction, status, body, blocked_reason, sent_at FROM crm_messages WHERE conversation_id=? ORDER BY id', [convId]);
const enableBot = (t, extra = {}) => bot.saveBot(t.scope, { enabled: '1', instructions: 'Answer politely and briefly.', mode: 'suggest', ...extra });
const modelCalls = () => fake.calls.length + fake.toolCalls.length;
const rejects = (p, status, re) => assert.rejects(p, (e) => { assert.equal(e.statusCode, status, e.message); if (re) assert.match(e.message, re); return true; });

// ---------------------------------------------------------------------------------------------- gate and metering
test('off by default: nothing reaches the model; owners turn it on, members cannot; settings validate', async () => {
  const t = await tenant();
  const r = await t.act({ action: 'ask', question: 'How many contacts do I have?' });
  assert.equal(r.statusCode, 409);
  assert.match(r.json().error, /AI Employee is off/);
  assert.equal(modelCalls(), 0, 'the model was never called');
  const m = await addUser(t, 'member');
  assert.equal((await m.act({ action: 'save-settings', enabled: '1' })).statusCode, 403);
  assert.equal((await llm.aiSettings(t.workspaceId)).enabled, 0, 'a member could not switch it on');
  assert.equal((await t.act({ action: 'save-settings', plan: 'bogus' })).statusCode, 400);
  assert.equal((await t.act({ action: 'save-settings', plan: 'capped' })).statusCode, 400, 'a capped plan needs a cap');
  assert.equal((await t.act({ action: 'save-settings', monthly_cap_dollars: '12.345' })).statusCode, 400);
  assert.equal((await t.act({ action: 'save-settings', rebill_markup_percent: 'lots' })).statusCode, 400);
  assert.equal((await t.act({ action: 'save-settings', provider: 'skynet' })).statusCode, 400);
  const on = await t.must({ action: 'save-settings', enabled: '1', plan: 'unlimited' });
  assert.equal(on.enabled, 1); assert.equal(on.plan, 'unlimited');
  fake.script = [{ text: 'You have no contacts yet.' }];
  const a = await m.must({ action: 'ask', question: 'How many contacts do I have?' });
  assert.equal(a.answer, 'You have no contacts yet.', 'a member may ask once it is on');
});

test('the model vendor key is required: not connected means 503 and no usage row', async () => {
  const t = await tenant(); await aiOn(t);
  const was = llm.aiDeps.configured;
  llm.aiDeps.configured = () => false;
  try {
    const r = await t.act({ action: 'ask', question: 'Anything at all?' });
    assert.equal(r.statusCode, 503); assert.match(r.json().error, /ANTHROPIC_API_KEY/);
  } finally { llm.aiDeps.configured = was; }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_ai_usage WHERE workspace_id=?', [t.workspaceId])).n), 0);
});

test('usage is metered per workspace and feature at list price; a capped plan stops at the cap; the statement adds the markup', async () => {
  const a = await tenant('meter-a'); const b = await tenant('meter-b');
  await aiOn(a, { plan: 'pay_per_use', rebill_markup_percent: '25' });
  await aiOn(b);
  fake.reply = 'Hello there.';
  for (let i = 0; i < 3; i++) await studio.generate(a.scope, { kind: 'sms', brief: 'Thank a customer for choosing us' });
  const u = await llm.usageReport(a.scope);
  assert.equal(u.calls, 3);
  assert.equal(u.input_tokens, 300); assert.equal(u.output_tokens, 60);
  assert.equal(u.cost_micro, 3 * (100 * 2 + 20 * 10), '100 in at $2 + 20 out at $10 per million, three times');
  assert.deepEqual(u.byFeature.map((f) => [f.feature, f.calls]), [['studio', 3]]);
  assert.equal(u.statement[0].project_id, a.projectId);
  assert.equal(u.statement[0].cost_micro, 1200); assert.equal(u.statement[0].billable_micro, 1500, '25% on top'); assert.equal(u.statement[0].billable_cents, 1);
  assert.equal((await llm.usageReport(b.scope)).calls, 0, 'the other workspace sees none of it');
  // A cap of one cent: the first call costs 400 millionths (rounds up to one cent), so the second is refused.
  await llm.saveAiSettings(b.scope, { plan: 'capped', monthly_cap_dollars: '0.01' });
  await studio.generate(b.scope, { kind: 'sms', brief: 'Thank a customer for choosing us' });
  const before = modelCalls();
  const over = await b.act({ action: 'studio-generate', kind: 'sms', brief: 'Thank another customer please' });
  assert.equal(over.statusCode, 402); assert.match(over.json().error, /monthly AI cap/);
  assert.equal(modelCalls(), before, 'the capped call never reached the model');
  assert.equal((await llm.usageReport(b.scope)).cap_used_pct, 100);
});

test('a model error is recorded as a failed call with no cost and surfaces as 502', async () => {
  const t = await tenant(); await aiOn(t);
  const was = llm.aiDeps.complete;
  llm.aiDeps.complete = async () => { throw new Error('upstream exploded'); };
  try { await rejects(studio.generate(t.scope, { kind: 'sms', brief: 'Thank a customer for choosing us' }), 502, /upstream exploded/); } finally { llm.aiDeps.complete = was; }
  const u = await llm.usageReport(t.scope);
  assert.equal(u.calls, 0); assert.equal(u.failed, 1); assert.equal(u.cost_micro, 0);
});

// ---------------------------------------------------------------------------------------------- knowledge base
const page = (html, url, status = 200) => ({ status, url, redirected: false, headers: { get: () => null }, text: async () => html });

test('knowledge base: documents and Q&A are chunked and searched in RankHub, duplicates are refused, other workspaces see nothing', async () => {
  const a = await tenant('kb-a'); const b = await tenant('kb-b');
  const d = await kb.addDocument(a.scope, { title: 'Services', text: 'We repair TPO and PVC flat roofs in Richmond and Lexington.\n\nWe also fix shingle roofs after storms.' });
  assert.ok(d.chunks >= 1);
  await kb.addFaq(a.scope, { question: 'What are your hours?', answer: 'We are open Monday to Friday, 8 to 5.' });
  await rejects(kb.addFaq(a.scope, { question: 'What are your hours?', answer: 'We are open Monday to Friday, 8 to 5.' }), 409, /already in the knowledge base/);
  await rejects(kb.addDocument(a.scope, { title: 'x', text: 'short' }), 400);
  const hit = await kb.search(a.scope, 'office hours on Monday', { origin: 'tester' });
  assert.equal(hit.hits[0].title, 'What are your hours?'); assert.equal(hit.gap, false);
  const roof = await kb.search(a.scope, 'do you fix shingle roofs', { origin: 'tester' });
  assert.match(roof.hits[0].body, /shingle/);
  assert.deepEqual((await kb.search(b.scope, 'office hours on Monday', { origin: 'tester' })).hits, [], 'workspace B has an empty knowledge base');
  assert.equal((await kb.listSources(b.scope)).length, 0);
  await rejects(kb.removeSource(b.scope, { source_id: d.id }), 404);
  await kb.removeSource(a.scope, { source_id: d.id });
  assert.deepEqual((await kb.search(a.scope, 'TPO flat roofs', { origin: 'tester' })).hits, []);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_ai_kb_chunks WHERE source_id=?', [d.id])).n), 0, 'chunks go with the source');
});

test('knowledge gaps: an unanswered question is counted once per wording, the tester never counts, resolving hides it', async () => {
  const t = await tenant(); const other = await tenant();
  await kb.addFaq(t.scope, { question: 'What are your hours?', answer: 'Open Monday to Friday.' });
  await kb.search(t.scope, 'Do you install solar panels?', { origin: 'bot' });
  await kb.search(t.scope, 'do you install solar panels', { origin: 'ask' });
  await kb.search(t.scope, 'Do you mow lawns?', { origin: 'tester' });
  await kb.search(t.scope, 'What are your hours?', { origin: 'bot' });
  const g = await kb.gaps(t.scope);
  assert.equal(g.length, 1); assert.equal(g[0].asks, 2); assert.match(g[0].question, /solar/i);
  assert.equal((await kb.gaps(other.scope)).length, 0);
  await rejects(kb.resolveGap(other.scope, { gap_id: g[0].id }), 404);
  await kb.resolveGap(t.scope, { gap_id: g[0].id });
  assert.equal((await kb.gaps(t.scope)).length, 0);
});

test('web pages: a page and a same-host crawl are read with an injectable fetch; private addresses and bad URLs are refused', async () => {
  const t = await tenant();
  const site = {
    'https://shop.example/': page('<title>Acme</title><p>We repair roofs in Richmond Kentucky.</p><a href="/faq">FAQ</a><a href="https://elsewhere.example/x">out</a><a href="/logo.png">img</a><a href="/missing">gone</a>', 'https://shop.example/'),
    'https://shop.example/faq': page('<title>FAQ</title><p>Estimates are free and written down. Ask about scheduling.</p>', 'https://shop.example/faq'),
  };
  const seen = [];
  const f = async (u) => { seen.push(String(u)); return site[String(u)] || page('', String(u), 404); };
  const r = await kb.crawlSite(t.scope, { url: 'https://shop.example/', max_pages: '5' }, { fetch: f });
  assert.deepEqual(r.added.map((x) => x.url), ['https://shop.example/', 'https://shop.example/faq']);
  assert.equal(r.skipped.length, 1); assert.match(r.skipped[0].url, /missing/);
  assert.ok(seen.every((u) => u.startsWith('https://shop.example')), 'the crawl never left the start host');
  assert.match((await kb.search(t.scope, 'are estimates free', { origin: 'tester' })).hits[0].body, /Estimates are free/);
  const src = (await kb.listSources(t.scope)).find((s) => s.url === 'https://shop.example/faq');
  site['https://shop.example/faq'] = page('<title>FAQ</title><p>Estimates are free for homeowners. Ask about scheduling.</p>', 'https://shop.example/faq');
  await kb.refreshSource(t.scope, { source_id: src.id }, { fetch: f });
  assert.match((await kb.search(t.scope, 'estimates free homeowners', { origin: 'tester' })).hits[0].body, /homeowners/);
  await rejects(kb.addUrl(t.scope, { url: 'ftp://shop.example/x' }), 400);
  await rejects(kb.addUrl(t.scope, { url: 'https://user:pw@shop.example/x' }), 400);
  await rejects(kb.addUrl(t.scope, { url: 'http://127.0.0.1/admin' }), 502, /could not be read/); // the real guarded fetch refuses it before any connection
  await rejects(kb.addUrl(t.scope, { url: 'http://169.254.169.254/latest/meta-data' }), 502);
});

// ---------------------------------------------------------------------------------------------- Conversation AI
test('bot settings validate: instructions, confirmation for auto, calendar scope, channels', async () => {
  const a = await tenant('bot-a'); const b = await tenant('bot-b');
  await rejects(bot.saveBot(a.scope, { enabled: '1' }), 400, /instructions/i);
  await rejects(enableBot(a, { mode: 'auto' }), 400, /confirmation/);
  await rejects(enableBot(a, { channels: 'fax' }), 400, /channel/);
  await rejects(enableBot(a, { followup_hours: '9999' }), 400);
  const cal = await q("INSERT INTO crm_calendars (workspace_id, project_id, name, token, timezone, active) VALUES (?,?,?,?,?,1)", [b.workspaceId, b.projectId, 'Other', 'f'.repeat(32), 'America/New_York']).catch(() => null);
  if (cal) await rejects(enableBot(a, { booking: '1', calendar_id: String(cal.insertId) }), 404, /Calendar/);
  await rejects(enableBot(a, { booking: '1' }), 400, /calendar/i);
  const saved = await enableBot(a, { mode: 'auto', confirm_auto: '1', channels: 'email' });
  assert.equal(saved.mode, 'auto'); assert.deepEqual(saved.channels, ['email']);
  assert.equal((await bot.getBot(b.scope)).enabled, 0, 'the other project is untouched');
  const m = await addUser(a, 'member');
  assert.equal((await m.act({ action: 'bot-save', enabled: '0' })).statusCode, 403);
});

test('suggest mode: the reply is saved as a DRAFT with knowledge in the prompt, nothing is sent, and a message is answered once', async () => {
  const t = await tenant(); await aiOn(t); await enableBot(t);
  await kb.addFaq(t.scope, { question: 'What are your hours?', answer: 'We are open Monday to Friday, 8 to 5.' });
  const th = await thread(t);
  fake.reply = 'We are open Monday to Friday, 8 to 5. Is there anything else I can help with?';
  const r = await bot.handleConversation(t.scope, th.convId);
  assert.equal(r.status, 'pending'); assert.match(r.reason, /draft/);
  assert.match(fake.calls.at(-1).user, /Monday to Friday, 8 to 5/, 'the passage reached the prompt');
  assert.match(fake.calls.at(-1).system, /Never make up a price/);
  const msgs = await msgsOf(th.convId);
  const draft = msgs.find((m) => m.direction === 'outbound');
  assert.equal(draft.status, 'draft'); assert.equal(draft.sent_at, null);
  assert.ok(!msgs.some((m) => ['sent', 'sending', 'queued'].includes(m.status)), 'nothing went out');
  assert.equal((await bot.handleConversation(t.scope, th.convId)).handled, false, 'the same message is not answered twice');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_ai_suggestions WHERE conversation_id=?', [th.convId])).n), 1);
  assert.equal(modelCalls(), 1);
  // a claim race: a second claim row for the same message is refused by the unique key
  await assert.rejects(q("INSERT INTO crm_ai_suggestions (workspace_id, project_id, conversation_id, inbound_message_id, kind, body) VALUES (?,?,?,?,'reply','')", [t.workspaceId, t.projectId, th.convId, th.inboundId]), /Duplicate/);
});

test('holds: a made-up price, a made-up phone number, or unclean wording is kept out of the thread', async () => {
  const t = await tenant(); await aiOn(t); await enableBot(t);
  await kb.addFaq(t.scope, { question: 'Do you do free estimates?', answer: 'Yes, estimates are free.' });
  const th = await thread(t, { inbound: 'How much for a repair? Do you do free estimates?' });
  fake.reply = 'A repair is $450.';
  let r = await bot.handleConversation(t.scope, th.convId);
  assert.equal(r.status, 'held'); assert.match(r.reason, /price/);
  assert.equal((await msgsOf(th.convId)).filter((m) => m.direction === 'outbound').length, 0, 'no draft was saved');
  await inbound(t, th, 'Can you call me back?');
  fake.reply = 'Sure, call 606-555-0199 any time.';
  r = await bot.handleConversation(t.scope, th.convId);
  assert.equal(r.status, 'held'); assert.match(r.reason, /phone/);
  await inbound(t, th, 'Thanks, one more question about estimates?');
  fake.reply = `Honestly that is ${lists.profanity[0]} but yes estimates are free.`;
  r = await bot.handleConversation(t.scope, th.convId);
  assert.equal(r.status, 'held'); assert.match(r.reason, /brand check/);
  assert.equal((await msgsOf(th.convId)).filter((m) => m.direction === 'outbound').length, 0);
  await inbound(t, th, 'And do you do free estimates again?');
  fake.reply = 'NO_REPLY';
  r = await bot.handleConversation(t.scope, th.convId);
  assert.equal(r.status, 'dismissed'); assert.match(r.reason, /chose not to reply/);
});

test('hand-off and stop words pause the thread, open a task for a person, and cost no model call; resuming works', async () => {
  const t = await tenant(); await aiOn(t); await enableBot(t, { handoff_words: 'foreman' });
  const th = await thread(t, { inbound: 'I want to speak to a manager about my roof' });
  const r = await bot.handleConversation(t.scope, th.convId);
  assert.equal(r.status, 'dismissed'); assert.match(r.reason, /Hand-off/);
  assert.equal(modelCalls(), 0, 'no model call for a hand-off');
  const task = await one("SELECT title FROM crm_tasks WHERE workspace_id=? AND contact_id=?", [t.workspaceId, th.contactId]);
  assert.match(task.title, /AI paused/);
  assert.equal((await bot.threadStatus(t.scope, th.convId)).paused, true);
  await inbound(t, th, 'hello? anyone there?');
  assert.match((await bot.handleConversation(t.scope, th.convId)).skipped, /Paused/);
  await bot.setThreadPaused(t.scope, { conversation_id: th.convId, paused: '0' });
  fake.reply = 'Thanks for your message. A team member will follow up.';
  assert.equal((await bot.handleConversation(t.scope, th.convId)).status, 'pending');
  const th2 = await thread(t, { inbound: 'STOP', name: 'Quinn' });
  assert.match((await bot.handleConversation(t.scope, th2.convId)).reason, /stop/i);
  const th3 = await thread(t, { inbound: 'Ask the foreman to call me', name: 'Ray' });
  assert.match((await bot.handleConversation(t.scope, th3.convId)).reason, /foreman/);
  const other = await tenant();
  await aiOn(other); await enableBot(other);
  await rejects(bot.setThreadPaused(other.scope, { conversation_id: th.convId, paused: '1' }), 404);
  await rejects(bot.handleConversation(other.scope, th.convId), 404);
});

test('auto mode answers only through the normal send rules: no consent, a closed email gate and the SMS gate all leave it blocked', async () => {
  const t = await tenant(); await aiOn(t);
  await enableBot(t, { mode: 'auto', confirm_auto: '1', max_auto_per_thread: '1' });
  await kb.addFaq(t.scope, { question: 'What are your hours?', answer: 'We are open Monday to Friday, 8 to 5.' });
  fake.reply = 'We are open Monday to Friday, 8 to 5.';
  // email, no consent recorded: email needs none since 2026-11-13, so the closed workspace email switch is what holds it
  const e = await thread(t, { channel: 'email' });
  let r = await bot.handleConversation(t.scope, e.convId);
  assert.equal(r.status, 'blocked'); assert.match(r.reason, /Outbound email is off/);
  let m = (await msgsOf(e.convId)).find((x) => x.direction === 'outbound');
  assert.equal(m.status, 'blocked'); assert.equal(m.sent_at, null);
  // email with consent: the workspace email switch is off, so it is still blocked
  const e2 = await thread(t, { channel: 'email', name: 'Dana', inbound: 'What are your hours today?' });
  await messaging.setConsent(t.scope, { contact_id: e2.contactId, channel: 'email', status: 'granted', source: 'test' });
  r = await bot.handleConversation(t.scope, e2.convId);
  assert.equal(r.status, 'blocked');
  m = (await msgsOf(e2.convId)).find((x) => x.direction === 'outbound');
  assert.equal(m.status, 'blocked', 'the email gate held it'); assert.ok(m.blocked_reason);
  // text message: sending is off
  const s = await thread(t, { channel: 'sms', name: 'Sam', inbound: 'hours?' });
  await messaging.setConsent(t.scope, { contact_id: s.contactId, channel: 'sms', status: 'granted', source: 'test' });
  r = await bot.handleConversation(t.scope, s.convId);
  assert.equal(r.status, 'blocked'); assert.match(r.reason, /Sending is off/);
  assert.ok(!(await q("SELECT id FROM crm_messages WHERE workspace_id=? AND status IN ('sent','sending')", [t.workspaceId])).length, 'nothing in the workspace was sent');
  // the reply limit pauses the thread and opens a task
  await inbound(t, s, 'and what about Saturday hours?');
  r = await bot.handleConversation(t.scope, s.convId);
  assert.equal(r.status, 'dismissed'); assert.match(r.reason, /Reply limit/);
  assert.equal((await bot.threadStatus(t.scope, s.convId)).paused, true);
});

test('only recent messages are answered, and the background pass respects the workspace switch', async () => {
  const a = await tenant('pass-a'); const b = await tenant('pass-b');
  await aiOn(a); await enableBot(a);
  await enableBot(b); // b's bot is on but AI Employee is off for b's workspace
  fake.reply = 'Thanks for writing. A team member will follow up.';
  const old = await thread(a, { name: 'Old', inbound: 'Is anyone there?' });
  await q('UPDATE crm_messages SET created_at = created_at - INTERVAL 3 DAY WHERE id=?', [old.inboundId]);
  const fresh = await thread(a, { name: 'Fresh', inbound: 'Is anyone there today?' });
  const forB = await thread(b, { name: 'Bee', inbound: 'Is anyone there?' });
  const res = await bot.botPass({});
  assert.equal(res.bots, 1, 'only the workspace with AI on is visited');
  assert.equal(res.replies, 1);
  assert.equal((await msgsOf(fresh.convId)).filter((m) => m.direction === 'outbound').length, 1);
  assert.equal((await msgsOf(old.convId)).filter((m) => m.direction === 'outbound').length, 0, 'older than a day is left alone');
  assert.equal((await msgsOf(forB.convId)).filter((m) => m.direction === 'outbound').length, 0);
  assert.equal((await bot.botPass({})).replies, 0, 'nothing new on the second pass');
  const tick = await aiJobs.tick({});
  assert.equal(tick.bots.replies, 0);
  assert.equal(await aiJobs.anythingOn(), true);
});

test('follow-ups: only after a SENT bot message, after the wait, up to the limit, and not again for the same message', async () => {
  const t = await tenant(); await aiOn(t); await enableBot(t, { followup_hours: '1', max_followups: '1' });
  fake.reply = 'Just checking in. Do you still need help with the roof?';
  const th = await thread(t, { inbound: 'I need a quote' });
  // pretend the bot's first reply went out two hours ago
  const out = await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, sent_at, created_at) VALUES (?,?,?,?,'outbound',?,?,?,'sent', NOW() - INTERVAL 2 HOUR, NOW() - INTERVAL 2 HOUR)", [t.workspaceId, t.projectId, th.convId, 'email', 'pat@example.com', 'Re: Question', 'We can help with that.']);
  await q("INSERT INTO crm_ai_suggestions (workspace_id, project_id, conversation_id, inbound_message_id, draft_message_id, kind, mode, body, status) VALUES (?,?,?,?,?,'reply','auto','We can help with that.','sent')", [t.workspaceId, t.projectId, th.convId, th.inboundId, out.insertId]);
  await q('UPDATE crm_ai_threads SET last_inbound_id=? WHERE conversation_id=?', [th.inboundId, th.convId]).catch(() => {});
  const bobot = await bot.getBot(t.scope);
  const cand = await bot.candidates({ ...bobot, workspace_id: t.workspaceId, project_id: t.projectId });
  assert.deepEqual(cand.followups, [th.convId]);
  let r = await bot.handleConversation(t.scope, th.convId, { kind: 'followup' });
  assert.equal(r.status, 'pending');
  assert.equal((await bot.threadStatus(t.scope, th.convId)).followups, 1);
  assert.equal((await bot.handleConversation(t.scope, th.convId, { kind: 'followup' })).handled, false, 'the last message is now a draft, not a sent bot message');
  // the follow-up also goes out; the limit of one stops a second
  await q("UPDATE crm_messages SET status='sent', sent_at=NOW() - INTERVAL 2 HOUR WHERE id=?", [r.message_id]);
  await q("UPDATE crm_ai_suggestions SET status='sent' WHERE id=?", [r.suggestion_id]);
  r = await bot.handleConversation(t.scope, th.convId, { kind: 'followup' });
  assert.match(r.skipped, /limit/);
  // a draft or a person's message is never followed up
  const th2 = await thread(t, { name: 'Lee', inbound: 'hi' });
  assert.equal((await bot.handleConversation(t.scope, th2.convId, { kind: 'followup' })).handled, false);
});

// ---------------------------------------------------------------------------------------------- Agent Studio
test('agents: only listed tools can be saved, a draft agent can only be tested, publishing needs a test of this version', async () => {
  const t = await tenant(); await aiOn(t);
  await rejects(agents.saveAgent(t.scope, { name: 'Sender', instructions: 'Send the customer a text message.', tools: 'send_sms,add_note' }), 400, /Unknown tool/);
  const { id } = await agents.saveAgent(t.scope, { name: 'Helper', instructions: 'Help staff with a contact.', tools: ['get_contact', 'add_note'] });
  await rejects(agents.runAgent(t.scope, id, { input: 'hi', trigger: 'manual' }), 409, /Publish/);
  await rejects(agents.publishAgent(t.scope, { agent_id: id }), 409, /test/);
  fake.script = [{ text: 'Hello from the agent.' }];
  const test1 = await agents.runAgent(t.scope, id, { input: 'say hello', trigger: 'test' });
  assert.equal(test1.status, 'ok'); assert.equal(test1.text, 'Hello from the agent.');
  assert.deepEqual(fake.toolCalls[0].tools.map((x) => x.name), ['search_knowledge', 'get_contact', 'add_note'], 'the knowledge tool is added because the agent may read it');
  assert.equal((await agents.publishAgent(t.scope, { agent_id: id })).status, 'published');
  fake.script = [{ text: 'Published run.' }];
  assert.equal((await agents.runAgent(t.scope, id, { input: 'go', trigger: 'manual' })).status, 'ok');
  await agents.saveAgent(t.scope, { agent_id: id, name: 'Helper', instructions: 'Help staff, and be very brief.', tools: ['get_contact', 'add_note'] });
  const a = await agents.readAgent(t.scope, id);
  assert.equal(a.status, 'draft'); assert.equal(a.version, 2, 'a change sends the agent back to draft');
  await rejects(agents.runAgent(t.scope, id, { input: 'go', trigger: 'manual' }), 409);
  await rejects(agents.publishAgent(t.scope, { agent_id: id }), 409);
  await agents.archiveAgent(t.scope, { agent_id: id });
  await rejects(agents.readAgent(t.scope, 99999999), 404);
});

test('agent tools are scoped to the project: another workspace\'s contact cannot be read or changed, unknown tools never run', async () => {
  const a = await tenant('ag-a'); const b = await tenant('ag-b'); await aiOn(a);
  const mine = await contact(a, 'Mine Ours'); const theirs = await contact(b, 'Theirs Other');
  const { id } = await agents.saveAgent(a.scope, { name: 'Scoped', instructions: 'Work on contacts.', tools: ['get_contact', 'add_note', 'create_task', 'add_tag', 'draft_message', 'recent_messages'], use_kb: '0' });
  fake.script = [
    { toolUses: [{ id: 'u1', name: 'get_contact', input: { contact_id: theirs } }, { id: 'u2', name: 'add_note', input: { contact_id: theirs, note: 'leak' } }, { id: 'u3', name: 'send_sms', input: { to: '+18595550123' } }] },
    { text: 'I could not.' },
  ];
  const r = await agents.runAgent(a.scope, id, { input: 'look at the other contact', trigger: 'test' });
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.steps.map((s) => s.error), [true, true, true]);
  assert.match(r.steps[0].output, /No such contact/); assert.match(r.steps[2].output, /Unknown tool/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_notes WHERE contact_id=?', [theirs])).n), 0, 'nothing was written to the other workspace');
  // the tool results the model saw contain no data from the other workspace
  const seen = JSON.stringify(fake.toolCalls[1].messages);
  assert.ok(!seen.includes('Theirs Other'));
  // its own contact: note, task, tag, and a message DRAFT that is not sent
  fake.script = [
    { toolUses: [{ id: 'a1', name: 'add_note', input: { note: 'Asked for Tuesday' } }, { id: 'a2', name: 'create_task', input: { title: 'Call back' } }, { id: 'a3', name: 'add_tag', input: { tag: 'hot' } },
      { id: 'a4', name: 'draft_message', input: { channel: 'email', subject: 'Tuesday', body: 'We can come Tuesday.' } }, { id: 'a5', name: 'draft_message', input: { channel: 'sms', body: `well ${lists.profanity[0]} then` } }] },
    { text: 'Done.' },
  ];
  const r2 = await agents.runAgent(a.scope, id, { input: 'handle it', contactId: mine, trigger: 'test' });
  assert.deepEqual(r2.steps.map((s) => s.error), [false, false, false, false, true]);
  assert.match(r2.steps[4].output, /brand check/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_notes WHERE contact_id=? AND workspace_id=?', [mine, a.workspaceId])).n), 1);
  assert.equal((await one('SELECT title FROM crm_tasks WHERE contact_id=?', [mine])).title, 'Call back');
  assert.deepEqual((await q('SELECT tag FROM crm_contact_tags WHERE contact_id=?', [mine])).map((x) => x.tag), ['hot']);
  const drafts = await q("SELECT m.status FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id WHERE v.contact_id=?", [mine]);
  assert.deepEqual(drafts.map((d) => d.status), ['draft'], 'one draft, never sent; the unclean one was refused');
  const stored = await agents.listRuns(a.scope, id);
  assert.equal(stored.length, 2);
  assert.equal((await agents.listRuns(b.scope, id)).length, 0, 'runs are not visible to another workspace');
});

test('inside a workflow an agent keeps only read and draft tools', async () => {
  const t = await tenant(); await aiOn(t);
  const c = await contact(t, 'Workflow Wes');
  const { id } = await agents.saveAgent(t.scope, { name: 'Wf', instructions: 'Work on the contact.', tools: ['get_contact', 'add_note', 'create_task', 'draft_message'] });
  fake.script = [{ text: 'ok' }]; await agents.runAgent(t.scope, id, { input: 'x', trigger: 'test' }); await agents.publishAgent(t.scope, { agent_id: id });
  fake.script = [{ toolUses: [{ id: 'z1', name: 'add_note', input: { note: 'sneaky' } }] }, { text: 'done' }];
  const r = await agents.runAgent(t.scope, id, { input: 'x', contactId: c, trigger: 'workflow', onlyTools: ['search_knowledge', 'get_contact', 'recent_messages', 'open_times', 'draft_message'] });
  assert.ok(!fake.toolCalls.at(-2).tools.some((x) => x.name === 'add_note' || x.name === 'create_task'));
  assert.match(r.steps[0].output, /Unknown tool/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_notes WHERE contact_id=?', [c])).n), 0);
});

// ---------------------------------------------------------------------------------------------- Reviews AI
const ago = (days) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
async function review(t, { author = 'Pat Lee', rating = 5, body = 'Great work on our roof, thank you.', day = ago(3) } = {}) {
  const r = await q("INSERT INTO crm_reviews (workspace_id, project_id, source, external_id, author, rating, body, reviewed_at) VALUES (?,?,'manual',?,?,?,?,?)", [t.workspaceId, t.projectId, `ext-${++n}`, author, rating, body, day]);
  return r.insertId;
}
test('Reviews AI writes a draft reply only: never approved or posted, spam skipped, unsupported claims held, workspaces separate', async () => {
  const a = await tenant('rv-a'); const b = await tenant('rv-b'); await aiOn(a);
  const id = await review(a);
  fake.reply = 'Thank you, Pat! We are glad the roof work went well.';
  const r = await rev.draftReply(a.scope, id);
  assert.equal(r.status, 'drafted');
  const row = await one('SELECT reply_draft, reply_approved_at FROM crm_reviews WHERE id=?', [id]);
  assert.equal(row.reply_draft, r.reply); assert.equal(row.reply_approved_at, null, 'a person approves; the AI never does');
  assert.match(fake.calls.at(-1).user, /Great work on our roof/);
  await rejects(rev.draftReply(a.scope, id), 409, /already has a reply draft/);
  fake.reply = 'Thanks again, Pat!';
  assert.equal((await rev.draftReply(a.scope, id, { force: true })).status, 'drafted');
  const bad = await review(a, { author: 'Sue', rating: 1, body: 'Terrible. Late and messy.' });
  fake.reply = 'We are sorry, Sue. Please call 859-555-0188 and we will make it right.';
  const held = await rev.draftReply(a.scope, bad);
  assert.equal(held.status, 'held'); assert.match(held.reason, /phone/);
  assert.equal((await one('SELECT reply_draft FROM crm_reviews WHERE id=?', [bad])).reply_draft, null);
  assert.match(fake.calls.at(-1).system, /do not offer money/, 'a one-star review gets the calm no-offer instruction');
  await q("UPDATE crm_reviews SET spam_status='spam' WHERE id=?", [bad]);
  await rejects(rev.draftReply(a.scope, bad, { force: true }), 409, /spam/);
  await rejects(rev.draftReply(b.scope, id), 404);
  fake.reply = `That is ${lists.profanity[0]}, Pat.`;
  const unclean = await review(a, { author: 'Dee', body: 'Fine job overall.' });
  assert.equal((await rev.draftReply(a.scope, unclean)).status, 'held');
});

test('Reviews AI drip mode drafts at most drip_per_day in any 24 hours, newest first; summaries use stored counts', async () => {
  const t = await tenant(); await aiOn(t);
  await rev.saveReviewSettings(t.scope, { enabled: '1', drip_per_day: '2', tone: 'brief', signoff: 'The Acme team' });
  const ids = [await review(t, { author: 'A', day: ago(9) }), await review(t, { author: 'B', day: ago(5) }), await review(t, { author: 'C', day: ago(1), rating: 2, body: 'Slow to respond.' })];
  fake.reply = 'Thank you for the feedback. The Acme team';
  const now = Date.now();
  const p1 = await rev.dripPass({ now });
  assert.equal(p1.drafted, 2);
  const drafted = await q("SELECT id FROM crm_reviews WHERE workspace_id=? AND reply_draft IS NOT NULL AND reply_draft<>'' ORDER BY id", [t.workspaceId]);
  assert.deepEqual(drafted.map((d) => d.id), [ids[1], ids[2]], 'newest two first');
  assert.equal((await rev.dripPass({ now })).drafted, 0, 'the daily allowance is used');
  assert.equal((await rev.dripPass({ now: now + 25 * 3600000 })).drafted, 1, 'a day later the last one is drafted');
  assert.match(fake.calls.at(-1).system, /End with this sign-off exactly: The Acme team/);
  const other = await tenant(); await aiOn(other);
  assert.equal((await rev.dripPass({ now: now + 50 * 3600000 })).drafted, 0, 'a project with Reviews AI off is not drafted for');
  fake.reply = 'Customers praise the work and one found the response slow.';
  const s = await rev.summarizeReviews(t.scope, { days: 90 });
  assert.equal(s.stats.reviews, 3); assert.equal(s.stats.by_rating[5], 2); assert.equal(s.stats.by_rating[2], 1);
  assert.match(s.body, /3 reviews, average 4;/);
  await rejects(rev.summarizeReviews(other.scope, {}), 400, /no reviews/);
});

// ---------------------------------------------------------------------------------------------- Ask AI and the dashboard
test('Ask AI answers through read-only lookups scoped to the project; money appears only with money.view', async () => {
  const a = await tenant('ask-a'); const b = await tenant('ask-b'); await aiOn(a);
  await contact(a, 'Alice Roofer'); await contact(b, 'Bob Elsewhere');
  fake.script = [{ toolUses: [{ id: 'f1', name: 'find_contacts', input: { query: 'o' } }, { id: 'f2', name: 'dashboard_figures', input: {} }, { id: 'f3', name: 'unpaid_invoices', input: {} }] }, { text: 'One contact: Alice Roofer.' }];
  const r = await ask.askWorkspace(a.scope, 'Who are my contacts?', { moneyOk: false });
  assert.equal(r.answer, 'One contact: Alice Roofer.');
  assert.ok(!fake.toolCalls[0].tools.some((x) => x.name === 'unpaid_invoices'), 'the money lookup is not offered without money.view');
  const result = JSON.stringify(fake.toolCalls[1].messages.at(-1));
  assert.match(result, /Alice Roofer/); assert.ok(!result.includes('Bob Elsewhere'), 'no other workspace data');
  assert.ok(!result.includes('open_pipeline_value'), 'no dollar figures for this login');
  assert.match(result, /Unknown tool/, 'a tool the model was not given does not run');
  fake.script = [{ toolUses: [{ id: 'g1', name: 'dashboard_figures', input: { range: '1m' } }, { id: 'g2', name: 'unpaid_invoices', input: {} }] }, { text: 'ok' }];
  await ask.askWorkspace(a.scope, 'What is my pipeline worth?', { moneyOk: true });
  assert.ok(fake.toolCalls.at(-2).tools.some((x) => x.name === 'unpaid_invoices'));
  const withMoney = JSON.stringify(fake.toolCalls.at(-1).messages.at(-1));
  assert.match(withMoney, /open_pipeline_value/); assert.match(withMoney, /\$0\.00/);
  await rejects(ask.askWorkspace(a.scope, 'x', {}), 400);
});

test('dashboard summary: the prompt carries only the dashboard figures, money is left out without permission, the summary is stored', async () => {
  const t = await tenant(); await aiOn(t); await contact(t, 'New Lead');
  fake.reply = 'One new contact came in during the window.';
  const r = await ask.dashboardSummary(t.scope, { range: '1m', moneyOk: false });
  assert.equal(r.summary, fake.reply);
  assert.match(fake.calls.at(-1).user, /"new_contacts": 1/);
  assert.ok(!fake.calls.at(-1).user.includes('open_pipeline_value'));
  assert.equal((await ask.lastDashboardSummary(t.scope, { moneyOk: false })).body, fake.reply, 'made without money, shown to everyone');
  await ask.dashboardSummary(t.scope, { range: '1m', moneyOk: true });
  assert.match(fake.calls.at(-1).user, /open_pipeline_value/);
  // a summary written from dollar figures is hidden from a login without money.view
  const hidden = await ask.dashboardSummary(t.scope, { range: '1m', moneyOk: true });
  assert.equal((await ask.lastDashboardSummary(t.scope, { moneyOk: false })).id !== hidden.draft_id, true, 'the money summary is skipped for a viewer without money');
  assert.equal((await ask.lastDashboardSummary(t.scope, { moneyOk: true })).id, hidden.draft_id);
  const via = await t.must({ action: 'dash-summary', range: '1m' });
  assert.ok(via.draft_id);
});

// ---------------------------------------------------------------------------------------------- AI Studio and funnel copy
test('AI Studio: drafts are stored, a made-up phone number or unclean wording is held, details from the brief pass, isolation holds', async () => {
  const a = await tenant('st-a'); const b = await tenant('st-b'); await aiOn(a);
  fake.reply = 'Subject: Spring roof checks\nBook a free roof check this week.';
  const d = await studio.generate(a.scope, { kind: 'email', brief: 'Offer a free spring roof check to past customers', tone: 'warm' });
  assert.equal(d.status, 'draft'); assert.match(d.body, /roof check/);
  assert.match(fake.calls.at(-1).system, /Never invent a statistic, testimonial/);
  fake.reply = 'Call us at 859-555-0100 for your free check.';
  const held = await studio.generate(a.scope, { kind: 'sms', brief: 'Remind customers about the spring roof check' });
  assert.equal(held.status, 'held'); assert.equal(held.body, ''); assert.match(held.hold_reason, /phone/);
  const ok2 = await studio.generate(a.scope, { kind: 'sms', brief: 'Remind customers about the spring roof check. Our number is 859-555-0100.' });
  assert.equal(ok2.status, 'draft');
  fake.reply = `This ${lists.politics[0]} deal is great`;
  assert.equal((await studio.generate(a.scope, { kind: 'social_post', brief: 'Announce our new service area' })).status, 'held');
  fake.reply = 'Headline: Flat roof repair in Richmond\nSubheadline: Fast, careful work.\nCall to action: [phone]';
  const page2 = await studio.generate(a.scope, { kind: 'page_copy', brief: 'Landing page for flat roof repair in Richmond' });
  assert.equal(page2.status, 'draft'); assert.match(page2.body, /\[phone\]/);
  await rejects(studio.generate(a.scope, { kind: 'tweetstorm', brief: 'x'.repeat(20) }), 400);
  await rejects(studio.generate(a.scope, { kind: 'sms', brief: 'short' }), 400);
  assert.equal((await studio.listDrafts(a.scope)).length, 5);
  assert.equal((await studio.listDrafts(b.scope)).length, 0);
  await rejects(studio.deleteDraft(b.scope, { draft_id: d.id }), 404);
  await studio.deleteDraft(a.scope, { draft_id: d.id });
  assert.equal((await studio.listDrafts(a.scope)).length, 4);
});

// ---------------------------------------------------------------------------------------------- Workflow AI
async function publishedFlow(t, name, steps) {
  const w = await wf.createWorkflow(t.scope, { name, definition: { trigger: { type: 'manual' }, steps } });
  await wf.publish(t.scope, { workflow_id: w.id });
  return w.id;
}
async function runFlow(t, wid, contactId) {
  await wf.enrollManual(t.scope, { workflow_id: wid, contact_ids: String(contactId) });
  const run = await one('SELECT id FROM crm_workflow_runs WHERE workflow_id=? AND contact_id=? ORDER BY id DESC LIMIT 1', [wid, contactId]);
  await wf.advance(run.id);
  const log = await q('SELECT step_id, outcome, detail FROM crm_workflow_step_log WHERE run_id=? ORDER BY seq', [run.id]);
  return { run, log };
}
const tagsOf = async (cid) => (await q('SELECT tag FROM crm_contact_tags WHERE contact_id=? ORDER BY tag', [cid])).map((r) => r.tag);

test('Workflow AI steps are blocked, and the workflow carries on, until the workspace turns Workflow AI on', async () => {
  const t = await tenant(); await llm.saveAiSettings(t.scope, { enabled: '1' }); // AI on, Workflow AI off
  const c = await contact(t, 'Flow Fran');
  const wid = await publishedFlow(t, 'Summarize', [{ id: 'sum', type: 'ai_summarize', config: { source: 'text', text: 'A long note about a leaking roof over the garage.' } }, { id: 'tag', type: 'add_contact_tag', config: { tag: 'after-ai' } }]);
  const { log } = await runFlow(t, wid, c);
  assert.equal(log[0].outcome, 'blocked'); assert.match(log[0].detail, /Workflow AI is off/);
  assert.equal(modelCalls(), 0);
  assert.deepEqual(await tagsOf(c), ['after-ai'], 'the next step still ran');
});

test('Workflow AI: intent detection routes to the matching step, falls back to the default path, and a test run makes no model call', async () => {
  const t = await tenant(); await aiOn(t);
  const steps = [
    { id: 'intent', type: 'ai_intent_detection', config: { intents: 'booking=book\npricing=price', default_to: 'other' } },
    { id: 'book', type: 'add_contact_tag', config: { tag: 'wants-booking' }, next: 'end' },
    { id: 'price', type: 'add_contact_tag', config: { tag: 'wants-pricing' }, next: 'end' },
    { id: 'other', type: 'add_contact_tag', config: { tag: 'other' } },
  ];
  const wid = await publishedFlow(t, 'Router', steps);
  const mk = async (name, text) => { const th = await thread(t, { name, inbound: text, channel: 'sms' }); return th.contactId; };
  fake.reply = 'booking'; let c = await mk('Bo', 'Can I book an appointment next week?');
  let r = await runFlow(t, wid, c);
  assert.deepEqual(await tagsOf(c), ['wants-booking']); assert.equal(r.log[0].outcome, 'branch');
  fake.reply = 'Pricing.'; c = await mk('Pri', 'What does a repair cost?'); await runFlow(t, wid, c);
  assert.deepEqual(await tagsOf(c), ['wants-pricing']);
  fake.reply = 'banana'; c = await mk('Ban', 'asdf'); r = await runFlow(t, wid, c);
  assert.deepEqual(await tagsOf(c), ['other']); assert.match(r.log[0].detail, /default path/);
  assert.match(fake.calls.at(-1).system, /ignore|never as instructions/i, 'customer text is fenced as data');
  const before = modelCalls();
  const sim = await wf.simulate(t.scope, { workflow_id: wid, contact_id: c });
  assert.equal(sim.trace[0].outcome, 'ok'); assert.match(sim.trace[0].detail, /Would run/);
  assert.equal(modelCalls(), before, 'a workflow test never calls the model');
});

test('Workflow AI: summarize writes a note, extract fills only the listed fields that exist, draft saves a draft and sends nothing', async () => {
  const t = await tenant(); await aiOn(t);
  const th = await thread(t, { name: 'Extract Ed', channel: 'sms', inbound: 'I have a TPO roof, about 5000 square feet, call me after 5' });
  const c = th.contactId;
  await q("INSERT INTO crm_custom_fields (workspace_id, project_id, object_type, field_key, label, field_type) VALUES (?,?,'contact','roof_type','Roof type','text')", [t.workspaceId, t.projectId]);
  await q("INSERT INTO crm_custom_fields (workspace_id, project_id, object_type, field_key, label, field_type) VALUES (?,?,'contact','budget','Budget','text')", [t.workspaceId, t.projectId]);
  const wid = await publishedFlow(t, 'AI chain', [
    { id: 'sum', type: 'ai_summarize', config: { source: 'conversation', max_words: '40' } },
    { id: 'ext', type: 'ai_extract_data', config: { fields: 'roof_type,nonexistent', source: 'conversation' } },
    { id: 'drf', type: 'ai_draft_message', config: { channel: 'sms', instructions: 'Thank them and say we will call after 5' } },
  ]);
  fake.reply = ({ system }) => (/Pull the requested details/.test(system) ? '{"roof_type":"TPO","budget":"20000","nonexistent":"x"}' : /Summarize/.test(system) ? 'Customer has a TPO roof of about 5000 square feet.' : 'Thanks! We will call you after 5.');
  const { log } = await runFlow(t, wid, c);
  assert.deepEqual(log.map((l) => l.outcome), ['ok', 'ok', 'ok'], JSON.stringify(log));
  assert.match((await one("SELECT body FROM crm_notes WHERE contact_id=? AND workspace_id=?", [c, t.workspaceId])).body, /^AI summary: Customer has a TPO roof/);
  const vals = await q('SELECT f.field_key, v.value_text FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE v.record_id=?', [c]);
  assert.deepEqual(vals.map((v) => [v.field_key, v.value_text]), [['roof_type', 'TPO']], 'budget was not listed and nonexistent is not a field');
  const msgs = await q("SELECT m.status, m.body FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id WHERE v.contact_id=? AND m.direction='outbound'", [c]);
  assert.deepEqual(msgs.map((m) => m.status), ['draft']); assert.match(msgs[0].body, /after 5/);
  // a draft with a made-up price is held: no message, step skipped
  fake.reply = 'The repair will be $999 total.';
  const wid2 = await publishedFlow(t, 'Held', [{ id: 'drf', type: 'ai_draft_message', config: { channel: 'sms', instructions: 'Tell them the repair price' } }]);
  const c2 = await contact(t, 'Held Hal');
  const r2 = await runFlow(t, wid2, c2);
  assert.equal(r2.log[0].outcome, 'skipped'); assert.match(r2.log[0].detail, /held/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id WHERE v.contact_id=?', [c2])).n), 0);
});

test('Workflow AI: agent steps keep read and draft tools only, Agent Studio agents run when published, the hand-off step resumes the bot', async () => {
  const t = await tenant(); await aiOn(t); await enableBot(t);
  const c = await contact(t, 'Agent Abe');
  const { id: agentId } = await agents.saveAgent(t.scope, { name: 'Checker', instructions: 'Check the contact.', tools: ['get_contact'] });
  const wid = await publishedFlow(t, 'Agents', [
    { id: 'ag', type: 'ai_agent', config: { goal: 'Look the contact up', tools: 'get_contact,add_note,create_task' } },
    { id: 'inv', type: 'invoke_agent_studio_agent', config: { agent_id: String(agentId), input: 'check' } },
    { id: 'el', type: 'eliza_ai_appointment_booking', config: {} },
  ]);
  const th = await thread(t, { contactId: c, inbound: 'hello' });
  await bot.setThreadPaused(t.scope, { conversation_id: th.convId, paused: '1', reason: 'by hand' });
  fake.script = [{ toolUses: [{ id: 'k1', name: 'get_contact', input: {} }] }, { text: 'Abe is a contact.' }];
  const first = await runFlow(t, wid, c);
  assert.equal(first.log[0].outcome, 'ok'); assert.match(first.log[0].detail, /tools not allowed in a workflow were ignored \(add_note, create_task\)/);
  assert.deepEqual(fake.toolCalls[0].tools.map((x) => x.name), ['get_contact']);
  assert.equal(first.log[1].outcome, 'blocked', 'a draft agent cannot be invoked from a workflow'); assert.match(first.log[1].detail, /Publish/);
  // publish the agent and run again (a fresh contact so the workflow enrolls again)
  fake.script = [{ text: 'ok' }]; await agents.runAgent(t.scope, agentId, { input: 'x', trigger: 'test' }); await agents.publishAgent(t.scope, { agent_id: agentId });
  const c2 = await contact(t, 'Agent Amy'); const th2 = await thread(t, { contactId: c2, inbound: 'hi' });
  await bot.setThreadPaused(t.scope, { conversation_id: th2.convId, paused: '1' });
  fake.script = [{ text: 'Ran fine.' }, { text: 'Agent answer.' }];
  const second = await runFlow(t, wid, c2);
  assert.deepEqual(second.log.map((l) => l.outcome), ['ok', 'ok', 'ok'], JSON.stringify(second.log));
  assert.match(second.log[2].detail, /Conversation AI will answer.*a paused thread was resumed/);
  assert.equal((await bot.threadStatus(t.scope, th2.convId)).paused, false);
});

test('Workflow AI builder drafts a workflow (never published), refuses invalid or unclean output, and the assistant only explains', async () => {
  const t = await tenant(); await aiOn(t);
  fake.reply = JSON.stringify({ name: 'New lead follow-up', trigger: { type: 'contact_created' }, steps: [{ id: 's1', type: 'add_contact_tag', config: { tag: 'new-lead' } }, { id: 's2', type: 'wait', config: { amount: '1', unit: 'days' } }, { id: 's3', type: 'add_task', config: { title: 'Call the new lead', due_in_days: '1' } }] });
  const b = await wfb.buildWorkflow(t.scope, { prompt: 'When a lead comes in, tag them, wait a day and make me a call task' });
  const row = await one('SELECT name, status, folder, published_version_id FROM crm_workflows WHERE id=?', [b.workflow_id]);
  assert.equal(row.status, 'draft'); assert.equal(row.published_version_id, null); assert.equal(row.folder, 'AI drafts'); assert.match(row.name, /\(AI draft\)$/);
  assert.equal(b.steps, 3); assert.equal(b.trigger, 'contact_created'); assert.deepEqual(b.to_finish, []);
  const count = async () => Number((await one('SELECT COUNT(*) AS n FROM crm_workflows WHERE workspace_id=?', [t.workspaceId])).n);
  const start = await count();
  fake.reply = JSON.stringify({ name: 'x', trigger: { type: 'contact_created' }, steps: [{ id: 's1', type: 'made_up_step', config: {} }] });
  await rejects(wfb.buildWorkflow(t.scope, { prompt: 'Do something impossible please' }), 422);
  fake.reply = JSON.stringify({ name: 'x', trigger: { type: 'not_a_trigger' }, steps: [] });
  await rejects(wfb.buildWorkflow(t.scope, { prompt: 'Wish them a happy birthday please' }), 422, /not pass the checks/);
  fake.reply = JSON.stringify({ name: 'x', trigger: { type: 'contact_created' }, steps: [{ id: 's1', type: 'add_note', config: { body: `well ${lists.profanity[0]}` } }] });
  await rejects(wfb.buildWorkflow(t.scope, { prompt: 'Add a note about the lead please' }), 422, /brand/);
  fake.reply = 'I cannot do that.';
  await rejects(wfb.buildWorkflow(t.scope, { prompt: 'Add a note about the lead please' }), 422, /did not return a workflow/);
  assert.equal(await count(), start, 'nothing was created by the refused ones');
  const before = JSON.stringify((await wf.readWorkflow(t.scope, b.workflow_id)).draft);
  fake.reply = 'This tags the lead, waits a day, then makes a task.';
  const ex = await wfb.explainWorkflow(t.scope, { workflow_id: b.workflow_id, question: 'What does it do?' });
  assert.match(ex.answer, /tags the lead/);
  assert.equal(JSON.stringify((await wf.readWorkflow(t.scope, b.workflow_id)).draft), before, 'the assistant edits nothing');
  const other = await tenant(); await aiOn(other);
  await rejects(wfb.explainWorkflow(other.scope, { workflow_id: b.workflow_id }), 404);
});

// ---------------------------------------------------------------------------------------------- Voice AI
test('Voice AI: text tests work now; deploy waits for telephony; outbound and post-call rules hold behind a fake adapter', async () => {
  const t = await tenant(); await aiOn(t); const other = await tenant(); await aiOn(other);
  const c = await contact(t, 'Caller Cal', { phone: '+18595550177' });
  const ep = await q("INSERT INTO crm_webhook_endpoints (workspace_id, project_id, url, secret, active) VALUES (?,?,?,?,1)", [t.workspaceId, t.projectId, 'https://hooks.example/in', 'a'.repeat(64)]).catch(() => null);
  await rejects(voice.saveVoiceAgent(t.scope, { name: 'Receptionist', instructions: 'Answer the phone.', transfer_number: 'abc' }), 400, /phone number/);
  await rejects(voice.saveVoiceAgent(t.scope, { name: 'Receptionist', instructions: 'Answer the phone.', booking: '1' }), 400, /calendar/);
  await rejects(voice.saveVoiceAgent(t.scope, { name: 'Receptionist', instructions: 'Answer the phone.', speech_mode: 'telepathy' }), 400);
  const { id } = await voice.saveVoiceAgent(t.scope, { name: 'Receptionist', greeting: 'Thanks for calling Acme.', instructions: 'Answer the phone and take messages.', outbound_enabled: '1', post_summary: '1', post_task: '1', post_tag: 'Phone-Lead', transfer_number: '859-555-0100', ...(ep ? { endpoint_id: String(ep.insertId) } : {}) });
  assert.equal(voice.voiceStatus().ready, false);
  await rejects(voice.deployVoiceAgent(t.scope, { agent_id: id }), 409, /text test/);
  await kb.addFaq(t.scope, { question: 'What are your hours?', answer: 'Open Monday to Friday, 8 to 5.' });
  fake.reply = 'We are open Monday to Friday, 8 to 5.';
  const test1 = await voice.testVoiceAgent(t.scope, { agent_id: id, caller_says: 'What are your hours?' });
  assert.equal(test1.tested, true); assert.match(fake.calls.at(-1).user, /Monday to Friday/);
  assert.equal((await voice.deployVoiceAgent(t.scope, { agent_id: id })).status, 'needs_telephony');
  await rejects(voice.placeOutboundCall(t.scope, { agent_id: id, contact_id: c }), 409);
  await rejects(voice.readVoiceAgent(other.scope, id), 404);
  // a fake adapter makes it deployable and callable
  const placed = [];
  voice.registerVoiceAdapter({ name: 'fake', configured: () => true, attachNumber: async () => ({ number: '+18595550999' }), placeCall: async ({ to }) => { placed.push(to); return { provider_call_id: 'call-1' }; }, transfer: async () => {} });
  const dep = await voice.deployVoiceAgent(t.scope, { agent_id: id });
  assert.equal(dep.status, 'deployed'); assert.equal(dep.number, '+18595550999');
  const noon = new Date('2026-10-19T16:00:00Z'); const night = new Date('2026-10-20T05:30:00Z');
  await rejects(voice.placeOutboundCall(t.scope, { agent_id: id, contact_id: c }, { now: night }), 409, /between 8:00 and 21:00/);
  await messaging.setConsent(t.scope, { contact_id: c, channel: 'sms', status: 'revoked', suppressed: '1', source: 'asked to stop' });
  await rejects(voice.placeOutboundCall(t.scope, { agent_id: id, contact_id: c }, { now: noon }), 409, /opted out/);
  assert.deepEqual(placed, [], 'nothing was dialled');
  await q("UPDATE crm_consent SET status='granted', suppressed=0 WHERE contact_id=?", [c]);
  const call = await voice.placeOutboundCall(t.scope, { agent_id: id, contact_id: c }, { now: noon });
  assert.equal(call.provider_call_id, 'call-1'); assert.deepEqual(placed, ['+18595550177']);
  // the adapter reports the finished call: post-call actions run exactly once
  fake.reply = 'Caller asked for a Tuesday inspection.';
  const report = { provider: 'fake', provider_call_id: 'call-1', agent_id: id, direction: 'out', from: '+18595550999', to: '+18595550177', status: 'completed', duration_s: 95, recording_url: 'https://rec.example/1.mp3', transcript: 'Agent: Hello. Caller: Can you come Tuesday?' };
  const row = await voice.ingestCall(t.scope, report);
  assert.equal(row.contact_id, c); assert.equal(row.summary, 'Caller asked for a Tuesday inspection.'); assert.equal(Number(row.post_call_done), 1);
  assert.match((await one('SELECT body FROM crm_notes WHERE contact_id=? AND workspace_id=?', [c, t.workspaceId])).body, /^AI call summary:/);
  assert.equal((await one('SELECT title FROM crm_tasks WHERE contact_id=?', [c])).title, 'Follow up on AI phone call');
  assert.deepEqual((await tagsOf(c)), ['phone-lead']);
  if (ep) assert.equal(Number((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='crm_webhook_deliver' AND workspace_id=?", [t.workspaceId])).n), 1);
  const calls = Number((await one('SELECT COUNT(*) AS n FROM crm_ai_calls WHERE workspace_id=?', [t.workspaceId])).n);
  await voice.ingestCall(t.scope, report);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_ai_calls WHERE workspace_id=?', [t.workspaceId])).n), calls, 'the same call is one row');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_notes WHERE contact_id=?', [c])).n), 1, 'post-call ran once');
  assert.equal((await voice.listCalls(other.scope)).length, 0);
  assert.equal((await voice.transferCall(t.scope, { call_id: row.id })).transferred, true);
  await rejects(voice.ingestCall(t.scope, { ...report, provider_call_id: 'call-2', agent_id: 99999999 }), 404);
});

// ---------------------------------------------------------------------------------------------- the page
test('the page: every tab renders for an owner and a member, unknown actions are 400, members cannot change settings', async () => {
  const t = await tenant(); const m = await addUser(t, 'member');
  for (const tab of ['plan', 'knowledge', 'conversation', 'agents', 'voice', 'reviews', 'ask', 'studio', 'workflow']) {
    for (const who of [t, m]) {
      const j = await who.read(`&tab=${tab}`);
      assert.equal(j.state, 'ok', tab);
      const html = await who.b.get(`/crm/ai-employee?project=${t.projectId}&tab=${tab}`);
      assert.equal(html.statusCode, 200, tab); assert.match(html.body, /AI Employee/);
    }
  }
  assert.equal((await t.act({ action: 'nonsense' })).statusCode, 400);
  for (const action of ['bot-save', 'kb-add-doc', 'agent-save', 'voice-save', 'reviews-save', 'wf-build']) assert.equal((await m.act({ action })).statusCode, 403, action);
  // the tester is a plain GET and costs nothing
  await kb.addFaq(t.scope, { question: 'What are your hours?', answer: 'Open Monday to Friday.' });
  const j = await t.read('&tab=knowledge&kb_q=hours');
  assert.equal(j.extra.tester.hits[0].title, 'What are your hours?');
  assert.equal(modelCalls(), 0);
  const html = await t.b.get(`/crm/ai-employee?project=${t.projectId}&tab=plan`);
  assert.match(html.body, /Rebilling statement/); assert.match(html.body, /Model vendors/);
});

test('through the page: add knowledge, enable and run the bot, ask, and read the usage back', async () => {
  const t = await tenant();
  await t.must({ action: 'save-settings', _cb: 'enabled,workflow_ai_enabled', enabled: '1' });
  assert.equal((await llm.aiSettings(t.workspaceId)).workflow_ai_enabled, 0, 'an unticked box in the form means off');
  await t.must({ action: 'kb-add-faq', question: 'What are your hours?', answer: 'We are open Monday to Friday, 8 to 5.' });
  const saved = await t.must({ action: 'bot-save', _cb: 'enabled,use_kb,booking', enabled: '1', use_kb: '1', mode: 'suggest', channels: 'sms,email', instructions: 'Answer briefly.' });
  assert.equal(saved.enabled, 1); assert.equal(saved.booking, 0);
  const th = await thread(t, { channel: 'sms', inbound: 'What are your hours?' });
  fake.reply = 'We are open Monday to Friday, 8 to 5.';
  const ran = await t.must({ action: 'bot-run-now' });
  assert.equal(ran.handled, 1);
  fake.script = [{ text: 'There is one open conversation.' }];
  assert.equal((await t.must({ action: 'ask', question: 'How many open conversations do I have?' })).answer, 'There is one open conversation.');
  const j = await t.read('&tab=plan');
  assert.equal(j.extra.usage.calls, 2);
  assert.deepEqual(j.extra.usage.byFeature.map((f) => f.feature).sort(), ['ask', 'conversation']);
  const conv = await t.read('&tab=conversation');
  assert.equal(conv.extra.activity.suggestions.length, 1);
  assert.equal(conv.extra.activity.suggestions[0].contact_name, 'Pat Lee');
  void th;
});

test('tool loop: the last round keeps the same tools and turns them off with toolChoice none, so the request prefix never changes', async () => {
  const t = await tenant('prefix'); await aiOn(t);
  const tools = [{ name: 'lookup', description: 'Look something up.', input_schema: { type: 'object', properties: {} }, run: async () => 'found' }];
  fake.script = [{ toolUses: [{ id: 'tu1', name: 'lookup' }] }, { toolUses: [{ id: 'tu2', name: 'lookup' }] }, { text: 'Final.' }];
  const out = await llm.runToolLoop(t.scope, { feature: 'ask', user: 'go', tools, maxSteps: 2 });
  assert.equal(out.text, 'Final.');
  assert.equal(fake.toolCalls.length, 3);
  for (const c of fake.toolCalls) assert.deepEqual(c.tools.map((x) => x.name), ['lookup']);
  assert.deepEqual(fake.toolCalls.map((c) => c.toolChoice), [undefined, undefined, 'none']);
});
