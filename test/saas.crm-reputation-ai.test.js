// GHL parity wave 2, lane 18 (database): the new-review workflow trigger, AI summaries and reply drafts (fake model), drip
// mode, widget layouts, the listings plan and testimonial collectors, with roles and workspace isolation. Needs the test DB.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const wf = await import('../src/crm/workflows.js');
const rep = await import('../src/crm/reputation.js');
const rai = await import('../src/crm/review-ai.js');
const { setEngineFactory } = await import('../src/integrations/listings-engine.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Roofing Co', `${email.split('@')[0]}.example`]);
  return member({ workspaceId, userId, projectId: p.insertId });
}
function member({ workspaceId, userId, projectId }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, read, act, must, scope: { workspaceId, projectId, userId } };
}
async function addUser(t, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'member']);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}
const review = (a, extra) => a.must('reputation', { action: 'add-review', author: 'Ann Lee', rating: '5', body: 'Fixed our flashing, great crew', ...extra });
const rowBy = (author) => one('SELECT * FROM crm_reviews WHERE author=?', [author]);
const visitor = () => createBrowser(app);
const J = { accept: 'application/json' };

test('new_review_received: live in the catalogue with source and rating filters; a review for a customer starts a workflow once, spam and strangers do not', async () => {
  assert.ok(wf.builderCatalogue().triggers.some((t) => t.key === 'new_review_received'), 'offered on the canvas');
  assert.deepEqual(wf.TRIGGER_FILTERS.new_review_received, ['source', 'rating', 'rating_min']); // lane 9 added rating_min (at least this many stars)
  const a = await tenant('rev@example.com'); const b = await tenant('other@example.com');
  const w = await a.must('workflows', { action: 'create-workflow', name: 'Thank reviewers' });
  await a.must('workflows', { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify({ trigger: { type: 'new_review_received', filters: { rating: '5' } }, steps: [{ id: 't', type: 'add_task', config: { title: 'Thank them' } }] }) });
  await a.must('workflows', { action: 'publish', workflow_id: w.id });
  const c = await a.must('contacts', { action: 'create', name: 'Ann Lee', email: 'ann@example.com' });
  await review(a, { contact_id: c.id });
  const ev = await q("SELECT * FROM crm_workflow_events WHERE event_type='new_review_received'");
  assert.equal(ev.length, 1); assert.equal(Number(ev[0].workspace_id), a.workspaceId);
  const payload = typeof ev[0].payload === 'string' ? JSON.parse(ev[0].payload) : ev[0].payload;
  assert.equal(payload.rating, '5'); assert.equal(payload.source, 'manual');
  await review(a, { author: 'Bot', body: 'visit www.cheap-rank.biz', contact_id: c.id });
  await review(a, { author: 'Stranger', body: 'Nice work, thanks' });
  assert.equal((await q("SELECT 1 FROM crm_workflow_events WHERE event_type='new_review_received'")).length, 1, 'no event for spam or for a review with no customer');
  await b.must('reputation', { action: 'add-review', author: 'Zed', rating: '5', body: 'Other tenant review' });
  assert.equal((await q("SELECT 1 FROM crm_workflow_events WHERE event_type='new_review_received'")).length, 1, 'another workspace listens to nothing here');
});

test('AI summary and reply drafts: nothing is written without a model, drafts are never approved, spam and typed replies are protected, roles and tenants are enforced', async () => {
  const a = await tenant('rev@example.com'); const b = await tenant('other@example.com'); const m = await addUser(a, 'member@example.com');
  assert.equal((await a.act('reputation', { action: 'ai-summarize' })).statusCode, 409, 'no reviews yet');
  await review(a); await review(a, { author: 'Bo Ray', rating: '2', body: 'Late and messy' }); await review(a, { author: 'Bot', body: 'visit www.cheap-rank.biz now' });
  const off = await a.act('reputation', { action: 'ai-summarize' });
  assert.equal(off.statusCode, 409); assert.match(off.body, /AI is not connected/);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_review_summaries')).n), 0);
  const seen = [];
  const llm = async ({ system, user }) => { seen.push({ system, user }); return system.includes('Summarize') ? '```\nCustomers praise the crew.\n```' : '"Thanks Ann, we appreciate it."'; };
  const s = await rai.summarize(a.scope, { llm });
  assert.equal(s.review_count, 2, 'spam is left out'); assert.equal(s.average_rating, 3.5); assert.equal(s.body, 'Customers praise the crew.');
  assert.ok(!seen[0].user.includes('cheap-rank'));
  assert.equal((await rai.latestSummary(a.scope)).body, 'Customers praise the crew.');
  assert.equal((await b.read('reputation', '&tab=ai')).extra.ai.summary, null, 'another workspace sees no summary');
  // Agents.
  assert.equal((await m.act('reputation', { action: 'save-agent', name: 'Mine' })).statusCode, 403);
  const ag = await a.must('reputation', { action: 'save-agent', name: 'Friendly owner', tone: 'warm', instructions: 'Keep it short' });
  assert.equal((await a.act('reputation', { action: 'save-agent', name: 'Friendly owner' })).statusCode, 409, 'one name once');
  assert.equal((await a.act('reputation', { action: 'save-agent', name: 'X', tone: 'rude' })).statusCode, 400);
  assert.equal((await b.act('reputation', { action: 'save-agent', agent_id: ag.id, name: 'Hijack' })).statusCode, 404);
  const ann = await rowBy('Ann Lee'); const bot = await rowBy('Bot');
  const d = await rai.draftReply(a.scope, { review_id: ann.id, agent_id: ag.id }, { llm });
  assert.equal(d.reply_draft, 'Thanks Ann, we appreciate it.'); assert.equal(d.approved, false);
  const row = await rowBy('Ann Lee');
  assert.equal(row.reply_source, 'ai'); assert.equal(row.reply_approved_at, null); assert.equal(Number(row.reply_agent_id), ag.id);
  const last = seen.at(-1); assert.match(last.system, /Keep it short/); assert.match(last.user, /first name: Ann/); assert.doesNotMatch(last.user, /Lee/);
  await assert.rejects(() => rai.draftReply(a.scope, { review_id: ann.id, agent_id: ag.id }, { llm }), (e) => e.statusCode === 409 && /already has a reply/.test(e.message));
  await assert.rejects(() => rai.draftReply(a.scope, { review_id: bot.id, agent_id: ag.id }, { llm }), (e) => e.statusCode === 409 && /spam/.test(e.message));
  await assert.rejects(() => rai.draftReply(b.scope, { review_id: ann.id, agent_id: ag.id }, { llm }), (e) => e.statusCode === 404, 'another workspace cannot draft on this review');
  // A person typing while the model works keeps their words.
  const bo = await rowBy('Bo Ray');
  const racing = async () => { await q("UPDATE crm_reviews SET reply_draft='Typed by a person' WHERE id=?", [bo.id]); return 'Model words'; };
  await assert.rejects(() => rai.draftReply(a.scope, { review_id: bo.id, agent_id: ag.id }, { llm: racing }), (e) => e.statusCode === 409 && /Theirs was kept/.test(e.message));
  assert.equal((await rowBy('Bo Ray')).reply_draft, 'Typed by a person');
  // Approval still belongs to a person, and editing the AI draft clears the AI mark's approval.
  await a.must('reputation', { action: 'approve-reply', review_id: ann.id, reply_draft: d.reply_draft });
  assert.ok((await rowBy('Ann Lee')).reply_approved_at);
});

test('drip mode: only inside the agent\'s hours, oldest unanswered first, within the daily limit, and never twice', async () => {
  const a = await tenant('drip@example.com');
  const ag = await a.must('reputation', { action: 'save-agent', name: 'Drip', drip_enabled: '1', drip_min_age_days: '30', drip_per_day: '2', drip_start_hour: '9', drip_end_hour: '17' });
  for (const [author, days] of [['Old One', 90], ['Old Two', 60], ['Old Three', 45], ['Recent', 5]]) {
    await review(a, { author, reviewed_at: new Date(Date.now() - days * 86400000).toISOString().slice(0, 10), body: `Review text of ${author}` });
  }
  const llm = async () => 'Thank you for the kind words.';
  const { zonedParts } = await import('../src/crm/calendar-rules.js');
  const { tzFor } = await import('../src/field/settings.js');
  const tz = await tzFor({ workspaceId: a.workspaceId });
  // Find a moment today at noon and at 03:00 in the workspace zone.
  const dayStart = Date.now() - zonedParts(Date.now(), tz).minute * 60000;
  const noon = dayStart + 12 * 3600000; const night = dayStart + 3 * 3600000;
  assert.deepEqual(await rai.runDrip(a.scope, { now: night, llm }), { drafted: 0 }, 'outside the hours');
  assert.deepEqual(await rai.runDrip(a.scope, { now: noon, llm }), { drafted: 2 });
  assert.deepEqual((await q("SELECT author FROM crm_reviews WHERE reply_source='ai' ORDER BY author")).map((r) => r.author), ['Old One', 'Old Two'], 'the two oldest');
  assert.deepEqual(await rai.runDrip(a.scope, { now: noon, llm }), { drafted: 0 }, 'the daily limit is used up');
  assert.equal((await q("SELECT 1 FROM crm_reviews WHERE reply_approved_at IS NOT NULL")).length, 0, 'drip only drafts');
  await a.must('reputation', { action: 'save-agent', agent_id: ag.id, drip_enabled: '0' });
  assert.deepEqual(await rai.runDrip(a.scope, { now: noon, llm }), { drafted: 0, skipped: 'no drip agent' });
  // No model: the job says so and writes nothing.
  await a.must('reputation', { action: 'save-agent', agent_id: ag.id, drip_enabled: '1', drip_per_day: '5' });
  const r = await rai.runDrip(a.scope, { now: noon });
  assert.equal(r.drafted, 0); assert.equal(r.skipped, 'needs key');
  assert.equal(await rai.ensureReviewDripJobs({ now: noon }), 1);
});

test('widget layouts wall and summary render escaped, the summary layout carries the stored AI summary', async () => {
  const a = await tenant('wid@example.com'); const v = visitor();
  await review(a, { author: 'Ann <b>Lee</b>', body: '"><script>alert(1)</script>' });
  await a.must('reputation', { action: 'save-settings', review_url: 'https://g.page/r/x/review', channel: 'email', widget_layout: 'wall' });
  const token = (await rep.settings(a.scope)).widget_token;
  const wall = await v.get(`/w/${token}`);
  assert.match(wall.body, /<ul class="wall">/); assert.ok(!wall.body.includes('<script>alert'));
  assert.equal((await v.get(`/w/${token}.json?layout=summary`, J)).json().ai_summary, '', 'no summary stored yet');
  await rai.summarize(a.scope, { llm: async () => 'Customers like the <i>crew</i>.' });
  const j = (await v.get(`/w/${token}.json?layout=summary`, J)).json();
  assert.equal(j.layout, 'summary'); assert.equal(j.ai_summary, 'Customers like the <i>crew</i>.');
  const html = (await v.get(`/w/${token}?layout=summary`)).body;
  assert.ok(html.includes('Customers like the &lt;i&gt;crew&lt;/i&gt;.') && !html.includes('<i>crew</i>'));
  const other = await tenant('other@example.com'); await other.must('reputation', { action: 'save-settings', review_url: 'https://g.page/r/y/review', channel: 'email' });
  assert.equal((await v.get(`/w/${(await rep.settings(other.scope)).widget_token}.json?layout=summary`, J)).json().ai_summary, '', 'a summary never crosses workspaces');
  assert.equal((await v.get(`/w/${token}.json?layout=nope`, J)).json().layout, 'wall', 'an unknown layout falls back to the owner setting');
});

test('listings plan: the choice and resale price are saved (owner only); the recap says it needs a key, then renders from a fake engine', async () => {
  const a = await tenant('list@example.com'); const m = await addUser(a, 'member@example.com'); const b = await tenant('other@example.com');
  const plan = (await a.read('reputation', '&tab=listing-plan')).extra.listingPlan;
  assert.equal(plan.settings.engine, 'yext'); assert.equal(plan.recap.state, 'needs'); assert.match(plan.recap.message, /YEXT_API_KEY/);
  await a.must('reputation', { action: 'save-listing-settings', engine: 'uberall', resale_price: '49.99' });
  assert.equal((await m.act('reputation', { action: 'save-listing-settings', engine: 'yext' })).statusCode, 403);
  assert.equal((await a.act('reputation', { action: 'save-listing-settings', recap_cadence: 'weekly' })).statusCode, 400, 'a recap needs an address');
  const saved = (await a.read('reputation', '&tab=listing-plan')).extra.listingPlan;
  assert.equal(saved.settings.engine, 'uberall'); assert.equal(Number(saved.settings.resale_price_cents), 4999); assert.match(saved.recap.message, /UBERALL_API_KEY/);
  assert.equal((await b.read('reputation', '&tab=listing-plan')).extra.listingPlan.settings.engine, 'yext', 'another workspace keeps its own');
  setEngineFactory(() => ({ scorecard: async () => [{ site: 'Google', views: 200, clicks: 18, completeness: 90 }, { site: 'Bing', views: 0, clicks: 0 }] }));
  try {
    const r = await rai.listingRecap(a.scope);
    assert.equal(r.state, 'ok'); assert.equal(r.kpis.find((k) => k.label === 'Click-through').value, '9%');
    assert.deepEqual(r.tables[0].rows.map((x) => x.ctr), [9, '—']);
  } finally { setEngineFactory(null); }
});

test('testimonial collectors: a public link takes a https video link or a story into a pending queue; the owner approves; bots, bad links and other tenants are stopped', async () => {
  const a = await tenant('t@example.com'); const b = await tenant('other@example.com'); const m = await addUser(a, 'member@example.com'); const v = visitor();
  assert.equal((await m.act('reputation', { action: 'save-collector', title: 'Mine' })).statusCode, 403);
  await a.must('reputation', { action: 'save-collector', title: 'Tell us about your roof', prompt: 'How did it go?' });
  const [col] = await rai.listCollectors(a.scope);
  assert.match(col.path, /^\/q\/[a-f0-9]{32}$/);
  const page = await v.get(col.path); assert.equal(page.statusCode, 200); assert.ok(page.body.includes('Tell us about your roof') && page.body.includes('How did it go?'));
  const key = randomUUID();
  const post = (body) => v.post(col.path, { request_key: randomUUID(), ...body }, J);
  assert.equal((await v.post(col.path, { name: 'Pat', video_url: 'https://loom.example/share/abc', request_key: key }, J)).statusCode, 200);
  assert.equal((await v.post(col.path, { name: 'Pat', video_url: 'https://loom.example/share/abc', request_key: key }, J)).statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_testimonials')).n), 1, 'the same key stores one');
  assert.equal((await post({ name: 'Cy', story: 'Great crew, tidy yard' })).statusCode, 200);
  assert.equal((await post({ name: 'Bad', video_url: 'http://insecure.example' })).statusCode, 400);
  assert.equal((await post({ name: 'Bad', video_url: 'javascript:alert(1)' })).statusCode, 400);
  assert.equal((await post({ name: 'Empty' })).statusCode, 400);
  assert.equal((await v.post(col.path, { name: 'x', story: 'y' }, J)).statusCode, 400, 'missing key');
  assert.equal((await post({ name: 'Bot', story: 'buy now', website: 'spam' })).json().received, true);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_testimonials')).n), 2, 'the bot stored nothing');
  assert.equal((await v.get(`/q/${'0'.repeat(32)}`, J)).statusCode, 404);
  const items = (await a.read('reputation', '&tab=testimonials')).extra.testimonials.items;
  assert.deepEqual(items.map((t) => [t.name, t.status]).sort(), [['Cy', 'pending'], ['Pat', 'pending']]);
  assert.equal((await b.read('reputation', '&tab=testimonials')).extra.testimonials.items.length, 0);
  const pat = items.find((t) => t.name === 'Pat');
  assert.equal((await b.act('reputation', { action: 'set-testimonial', testimonial_id: pat.id, status: 'approved' })).statusCode, 404);
  assert.equal((await m.act('reputation', { action: 'set-testimonial', testimonial_id: pat.id, status: 'approved' })).statusCode, 403);
  assert.equal((await a.act('reputation', { action: 'set-testimonial', testimonial_id: pat.id, status: 'nope' })).statusCode, 400);
  await a.must('reputation', { action: 'set-testimonial', testimonial_id: pat.id, status: 'approved' });
  assert.equal((await one('SELECT status FROM crm_testimonials WHERE id=?', [pat.id])).status, 'approved');
  await a.must('reputation', { action: 'save-collector', collector_id: col.id, title: 'Tell us about your roof', active: '0' });
  assert.equal((await v.get(col.path, J)).statusCode, 404, 'a collector that is off disappears');
  const html = (await a.b.get(`/crm/reputation?project=${a.projectId}&tab=testimonials`)).body;
  assert.ok(html.includes('https://loom.example/share/abc'));
  for (const tab of ['ai', 'listing-plan']) assert.equal((await a.b.get(`/crm/reputation?project=${a.projectId}&tab=${tab}`)).statusCode, 200, tab);
});
