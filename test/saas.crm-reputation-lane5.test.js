// GHL parity lane 5 (Reputation): review links + request balancing, spam flag, negative-review queue and task, widget layouts
// and filters (output escaped, public overrides only narrow), tenant isolation. Needs the test database (CI).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const rep = await import('../src/crm/reputation.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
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
async function addUser(t, role, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), role]);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}
const due = () => q("UPDATE jobs SET run_after=DATE_SUB(NOW(), INTERVAL 1 DAY) WHERE type='crm_review_request_due'").then(() => q('UPDATE crm_review_requests SET due_at=DATE_SUB(NOW(), INTERVAL 1 DAY)'));
async function drain() { for (let i = 0; i < 4; i++) { const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; } }


const settingsBody = (extra = {}) => ({ action: 'save-settings', review_url: 'https://g.page/r/example/review', channel: 'email', delay_hours: '0', max_reminders: '1', reminder_days: '3', daily_cap: '50', email_subject: 'Thanks', email_text: 'Hi {{contact.first_name}}, review us: {{review_link}}\nAll: {{review_links}}', widget_min_rating: '1', ...extra });

test('links: balanced across platforms, the chosen link is kept for the reminder, email stays a draft while sending is off, bad links refused', async () => {
  const a = await tenant('owner-a@example.com');
  assert.equal((await a.act('reputation', settingsBody({ review_links: 'Google | not-a-link' }))).statusCode, 400);
  await a.must('reputation', settingsBody({ review_links: 'Google | https://g.page/r/example/review\nFacebook | https://www.facebook.com/example/reviews', balance_mode: 'rotate' }));
  const ids = [];
  for (const n of ['Ann', 'Ben', 'Cy', 'Di']) ids.push((await a.must('contacts', { action: 'create', name: `${n} Happy`, email: `${n.toLowerCase()}@example.com` })).id);
  assert.deepEqual(await a.must('reputation', { action: 'plan', contact_ids: ids }), { planned: 4, skipped: 0 });
  const reqs = await q('SELECT link_key, link_url FROM crm_review_requests ORDER BY id');
  assert.deepEqual(reqs.map(r => r.link_key), ['l1', 'l2', 'l1', 'l2'], 'even split across the two links');
  assert.match(reqs[1].link_url, /facebook\.com/);
  await due(); await drain();
  const msgs = await q("SELECT body, status FROM crm_messages WHERE channel='email' ORDER BY id");
  assert.equal(msgs.length, 4);
  assert.match(msgs[0].body, /review us: https:\/\/g\.page\/r\/example\/review\n/);
  assert.match(msgs[1].body, /review us: https:\/\/www\.facebook\.com\/example\/reviews\n/);
  assert.match(msgs[0].body, /All: Google: https:\/\/g\.page[^\n]*\nFacebook: https:\/\/www\.facebook\.com/, 'both links listed in one email');
  assert.ok(msgs.every(m => m.status === 'blocked'), 'outbound email is off: drafts only');
  await due(); await drain();
  const again = await q("SELECT body FROM crm_messages WHERE channel='email' ORDER BY id");
  assert.equal(again.length, 8);
  assert.equal(again.filter(m => /review us: https:\/\/www\.facebook\.com/.test(m.body)).length, 4, 'every reminder reuses its request link (2 requests x request + reminder)');
  // Another workspace's rotation never sees these counts.
  const b = await tenant('owner-b@example.com');
  await b.must('reputation', settingsBody({ review_links: 'Google | https://g.page/r/b/review\nYelp | https://www.yelp.com/biz/b', balance_mode: 'rotate' }));
  const bc = (await b.must('contacts', { action: 'create', name: 'Bea B', email: 'bea@example.com' })).id;
  await b.must('reputation', { action: 'plan', contact_ids: [bc] });
  assert.equal((await one('SELECT link_key FROM crm_review_requests WHERE workspace_id=?', [b.workspaceId])).link_key, 'l1');
  // A settings save that leaves the new fields out keeps them.
  await a.must('reputation', { action: 'save-settings', review_url: 'https://g.page/r/example/review', channel: 'email', widget_min_rating: '1' });
  const kept = await rep.settings(a.scope);
  assert.equal(kept.links.length, 2); assert.equal(kept.balance_mode, 'rotate');
});

test('fewest_reviews sends the next request to the platform with the fewest stored reviews', async () => {
  const a = await tenant('owner-a@example.com');
  await a.must('reputation', settingsBody({ review_links: 'Google | https://g.page/r/example/review\nFacebook | https://www.facebook.com/example/reviews', balance_mode: 'fewest_reviews' }));
  await a.must('reputation', { action: 'add-review', author: 'Gil Gee', rating: '5', body: 'Solid roof work', source: 'google' });
  const c = (await a.must('contacts', { action: 'create', name: 'Ann Happy', email: 'ann@example.com' })).id;
  await a.must('reputation', { action: 'plan', contact_ids: [c] });
  assert.equal((await one('SELECT link_key FROM crm_review_requests')).link_key, 'l2', 'Facebook has no reviews yet');
});

test('spam: rule-flagged on entry, kept out of widget and totals, owner can clear it, members cannot, other tenants cannot touch it', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const m = await addUser(a, 'member', 'member@example.com');
  await a.must('reputation', { action: 'add-review', author: 'Real Person', rating: '5', body: 'Fixed our flashing, great crew' });
  await a.must('reputation', { action: 'add-review', author: 'Bot One', rating: '5', body: 'Best SEO services at www.cheap-rank.biz call 859-555-0100' });
  const bot = await one("SELECT * FROM crm_reviews WHERE author='Bot One'");
  assert.equal(bot.spam_status, 'spam'); assert.match(bot.spam_reason, /web address/); assert.equal(bot.show_in_widget, 0);
  const s = await rep.settings(a.scope);
  const v = createBrowser(app);
  assert.deepEqual((await v.get(`/w/${s.widget_token}.json`)).json().reviews.map(r => r.author), ['Real P.']);
  const ov = (await a.read('reputation')).extra.overview;
  assert.equal(ov.total, 1); assert.equal(ov.attention.spam, 1);
  assert.equal((await a.read('reputation', '&tab=reviews&filter=spam')).extra.reviews.length, 1);
  assert.equal((await a.read('reputation', '&tab=reviews')).extra.reviews.length, 1, 'spam is out of the normal list');
  assert.equal((await a.act('reputation', { action: 'approve-reply', review_id: bot.id, reply_draft: 'Thanks' })).statusCode, 409, 'no reply approval on spam');
  assert.equal((await m.act('reputation', { action: 'mark-spam', review_id: bot.id, spam: '0' })).statusCode, 403);
  assert.equal((await b.act('reputation', { action: 'mark-spam', review_id: bot.id, spam: '0' })).statusCode, 404, 'another workspace cannot reach it');
  assert.equal((await one('SELECT spam_status FROM crm_reviews WHERE id=?', [bot.id])).spam_status, 'spam');
  await a.must('reputation', { action: 'mark-spam', review_id: bot.id, spam: '0' });
  assert.equal((await one('SELECT spam_status FROM crm_reviews WHERE id=?', [bot.id])).spam_status, 'clear');
  assert.equal((await a.read('reputation')).extra.overview.total, 2, 'a cleared review counts again');
  const real = await one("SELECT id FROM crm_reviews WHERE author='Real Person'");
  await a.must('reputation', { action: 'mark-spam', review_id: real.id, spam: '1' });
  assert.equal((await one('SELECT show_in_widget, spam_status FROM crm_reviews WHERE id=?', [real.id])).show_in_widget, 0);
});

test('negative reviews: a task opens for a linked customer, the queue lists them until handled, spam never opens one', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const c = await a.must('contacts', { action: 'create', name: 'Ned Upset', phone: '859-555-0199' });
  await a.must('reputation', { action: 'add-review', author: 'Ned Upset', rating: '1', body: 'Crew left a mess', contact_id: c.id });
  await a.must('reputation', { action: 'add-review', author: 'Pat Fine', rating: '5', body: 'Wonderful' });
  const task = await one('SELECT * FROM crm_tasks WHERE workspace_id=?', [a.workspaceId]);
  assert.match(task.title, /Respond to 1-star review from Ned Upset/); assert.equal(task.contact_id, c.id);
  const neg = await one("SELECT * FROM crm_reviews WHERE author='Ned Upset'");
  assert.equal(neg.task_id, task.id);
  await a.must('reputation', { action: 'add-review', author: 'Spam Bot', rating: '1', body: 'Click here www.x.example', contact_id: c.id });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_tasks')).n), 1, 'a spam review opens no task');
  let q1 = (await a.read('reputation', '&tab=reviews&filter=needs_response')).extra;
  assert.deepEqual(q1.reviews.map(r => r.author), ['Ned Upset']); assert.equal(q1.attention.negative_open, 1);
  assert.equal((await a.read('reputation', '&tab=reviews&rating=5')).extra.reviews.length, 1);
  assert.equal((await b.act('reputation', { action: 'handle', review_id: neg.id, note: 'x' })).statusCode, 404);
  await a.must('reputation', { action: 'handle', review_id: neg.id, note: 'Called him, sending a crew back' });
  q1 = (await a.read('reputation', '&tab=reviews&filter=needs_response')).extra;
  assert.equal(q1.reviews.length, 0); assert.equal(q1.attention.negative_open, 0);
  assert.equal((await one('SELECT handled_note FROM crm_reviews WHERE id=?', [neg.id])).handled_note, 'Called him, sending a crew back');
  assert.equal((await a.read('reputation', '&tab=reviews&filter=negative')).extra.reviews.length, 1, 'still listed as negative');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_tasks WHERE workspace_id=?', [b.workspaceId])).n), 0);
});

test('widget: layouts and source filter, output escaped in every layout, visitors can narrow but never widen, tokens are per workspace', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  await a.must('reputation', settingsBody({ widget_layout: 'grid', widget_sources: 'google,manual', widget_max: '2', widget_min_rating: '3' }));
  await a.must('reputation', { action: 'add-review', author: '<img src=x onerror=alert(1)> Zed', rating: '5', body: '"><script>alert(2)</script>', source: 'google', reviewed_at: '2026-09-03' });
  await a.must('reputation', { action: 'add-review', author: 'Amy Ray', rating: '4', body: 'Neat work', source: 'manual', reviewed_at: '2026-09-02' });
  await a.must('reputation', { action: 'add-review', author: 'Fay Fox', rating: '5', body: 'Facebook one', source: 'facebook', reviewed_at: '2026-09-04' });
  await a.must('reputation', { action: 'add-review', author: 'Max Many', rating: '5', body: 'Third allowed source', source: 'google', reviewed_at: '2026-09-01' });
  await b.must('reputation', { action: 'add-review', author: 'Other Tenant', rating: '5', body: 'Not yours', source: 'google' });
  const s = await rep.settings(a.scope); const v = createBrowser(app);
  const j = (await v.get(`/w/${s.widget_token}.json`)).json();
  assert.equal(j.layout, 'grid'); assert.deepEqual(j.sources, ['google', 'manual']);
  assert.equal(j.reviews.length, 2, 'capped at 2'); assert.ok(!j.reviews.some(r => r.source === 'facebook' || r.author.startsWith('Other')));
  assert.equal(j.summary.count, 3, 'summary counts every visible review, not just the page'); assert.equal(j.summary.average, 4.67);
  const html = (await v.get(`/w/${s.widget_token}`)).body;
  assert.match(html, /<ul class="grid">/); assert.ok(!html.includes('<script>alert') && !html.includes('<img src=x'), 'markup in reviews is escaped');
  assert.match(html, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
  const wider = (await v.get(`/w/${s.widget_token}.json?source=facebook&max=30&min=1`)).json();
  assert.equal(wider.reviews.length, 0, 'a visitor cannot add a source the owner excluded');
  const narrow = (await v.get(`/w/${s.widget_token}.json?source=manual&layout=carousel`)).json();
  assert.deepEqual(narrow.reviews.map(r => r.author), ['Amy R.']); assert.equal(narrow.layout, 'carousel');
  const badge = (await v.get(`/w/${s.widget_token}?layout=badge`)).body;
  assert.match(badge, /class="badge"/); assert.match(badge, /4\.7/); assert.match(badge, /3 reviews/);
  assert.match((await v.get(`/w/${s.widget_token}?layout=carousel`)).body, /<ul class="carousel">/);
  assert.match((await v.get(`/w/${s.widget_token}?layout=%3Cscript%3E`)).body, /<ul class="grid">/, 'unknown layout falls back to the owner setting');
  const sb = await rep.settings(b.scope);
  assert.deepEqual((await v.get(`/w/${sb.widget_token}.json`)).json().reviews.map(r => r.author), ['Other T.']);
  await a.must('reputation', settingsBody({ widget_layout: 'grid', widget_sources: '', widget_max: '30' }));
  assert.equal((await a.act('reputation', settingsBody({ widget_max: '40' }))).statusCode, 200, 'max is clamped, not refused');
  assert.equal((await rep.settings(a.scope)).widget_max, 30);
});

test('reputation pages render with the new controls', async () => {
  const a = await tenant('owner-a@example.com');
  await a.must('reputation', { action: 'add-review', author: 'Ned Upset', rating: '1', body: 'Crew left a mess' });
  await a.must('reputation', { action: 'add-review', author: 'Bot', rating: '5', body: 'visit www.spam.example' });
  for (const [tab, text] of [['settings', 'Which link each request gets'], ['reviews', 'Needs a response'], ['widgets', 'Spam is never shown'], ['overview', 'need a personal response']]) {
    const r = await a.b.get(`/crm/reputation?project=${a.projectId}&tab=${tab}`);
    assert.equal(r.statusCode, 200); assert.ok(r.body.includes(text), `${tab} shows "${text}"`);
  }
  const sp = await a.b.get(`/crm/reputation?project=${a.projectId}&tab=reviews&filter=spam`);
  assert.ok(sp.body.includes('This is a real review'));
});
