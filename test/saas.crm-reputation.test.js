// GHL lane batch B7: review requests (delay, daily cap, one open request per contact, drafted not sent, reminders),
// reviews by hand/CSV (duplicates skipped, conflicts refused), reply approval, widget feed, workflow step, roles.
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

test('requests: need a review link, one open per contact, daily cap spills to later days, drafted (not sent) with a reminder', async () => {
  const a = await tenant('owner-a@example.com');
  const c1 = await a.must('contacts', { action: 'create', name: 'Ann Happy', phone: '859-555-0111' });
  const c2 = await a.must('contacts', { action: 'create', name: 'Ben Happy', phone: '859-555-0112' });
  assert.equal((await a.act('reputation', { action: 'plan', contact_ids: String(c1.id) })).statusCode, 400, 'no review link yet');
  await a.must('reputation', { action: 'save-settings', review_url: 'https://g.page/r/example/review', channel: 'sms', delay_hours: '0', max_reminders: '1', reminder_days: '3', daily_cap: '1', sms_text: 'Hi {{contact.first_name}}, review us: {{review_link}}', widget_min_rating: '4' });
  const r = await a.must('reputation', { action: 'plan', contact_ids: [c1.id, c2.id] });
  assert.deepEqual(r, { planned: 2, skipped: 0 });
  const again = await a.must('reputation', { action: 'plan', contact_ids: String(c1.id) });
  assert.deepEqual(again, { planned: 0, skipped: 1 }, 'one open request per contact');
  const days = (await q('SELECT DATE(due_at) AS d FROM crm_review_requests ORDER BY id')).map(x => String(x.d instanceof Date ? x.d.toISOString() : x.d).slice(0, 10));
  assert.notEqual(days[0], days[1], 'daily cap of 1 pushes the second request to another day');
  await due(); await drain();
  const msgs = await q("SELECT body, status, destination FROM crm_messages WHERE channel='sms' ORDER BY id");
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].body, 'Hi Ann, review us: https://g.page/r/example/review'); assert.equal(msgs[0].status, 'blocked'); assert.equal(msgs[0].destination, '+18595550111');
  const reqs = await q('SELECT status, reminders FROM crm_review_requests ORDER BY id');
  assert.deepEqual(reqs.map(x => x.status), ['drafted', 'drafted']);
  // Reminder after the wait, then done (max 1).
  await due(); await drain();
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_messages WHERE channel='sms'")).n), 4);
  assert.deepEqual((await q('SELECT reminders FROM crm_review_requests ORDER BY id')).map(x => x.reminders), [1, 1]);
  await due(); await drain();
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_messages WHERE channel='sms'")).n), 4, 'no more reminders after the maximum');
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_messages WHERE status NOT IN ('blocked','draft')")).n), 0, 'nothing reached a sent state');
});

test('reviews: hand entry, CSV import skips identical rows and refuses conflicts, reply approval is owner-only, overview counts', async () => {
  const a = await tenant('owner-a@example.com');
  const m = await addUser(a, 'member', 'member@example.com');
  await m.must('reputation', { action: 'add-review', author: 'Carla Diaz', rating: '5', body: 'Fast and tidy crew', source: 'google', reviewed_at: '2026-09-20' });
  assert.equal((await m.act('reputation', { action: 'add-review', author: 'X', rating: '6' })).statusCode, 400);
  const csv = 'source,external_id,author,rating,body,reviewed_at\ngoogle,g1,"Dan, Smith",4,"Good, fair price",2026-09-01\ngoogle,g2,Eve Long,2,Late start,2026-08-15';
  assert.equal((await m.act('reputation', { action: 'import', csv })).statusCode, 403, 'members cannot import');
  assert.deepEqual(await a.must('reputation', { action: 'import', csv }), { created: 2, duplicate: 0 });
  assert.deepEqual(await a.must('reputation', { action: 'import', csv }), { created: 0, duplicate: 2 });
  assert.equal((await a.act('reputation', { action: 'import', csv: 'source,external_id,author,rating\ngoogle,g1,Dan Smith,1' })).statusCode, 409, 'conflicting content is refused');
  const reviews = (await a.read('reputation', '&tab=reviews')).extra.reviews;
  assert.equal(reviews.length, 3);
  const dan = reviews.find(r => r.external_id === 'g1');
  assert.equal(dan.author, 'Dan, Smith'); assert.equal(dan.body, 'Good, fair price');
  await m.must('reputation', { action: 'save-reply', review_id: dan.id, reply_draft: 'Thank you, Dan!' });
  assert.equal((await m.act('reputation', { action: 'approve-reply', review_id: dan.id, reply_draft: 'Thank you, Dan!' })).statusCode, 403);
  await a.must('reputation', { action: 'approve-reply', review_id: dan.id, reply_draft: 'Thank you, Dan!' });
  assert.ok((await one('SELECT reply_approved_at FROM crm_reviews WHERE id=?', [dan.id])).reply_approved_at);
  await m.must('reputation', { action: 'save-reply', review_id: dan.id, reply_draft: 'Edited' });
  assert.equal((await one('SELECT reply_approved_at FROM crm_reviews WHERE id=?', [dan.id])).reply_approved_at, null, 'editing clears the approval');
  const ov = (await a.read('reputation')).extra.overview;
  assert.equal(ov.total, 3); assert.equal(ov.average, 3.67); assert.deepEqual(ov.byRating, { 1: 0, 2: 1, 3: 0, 4: 1, 5: 1 });
});

test('widget shows visible reviews at or above the minimum, with short names; hidden ones disappear; unknown tokens 404', async () => {
  const a = await tenant('owner-a@example.com');
  await a.must('reputation', { action: 'add-review', author: 'Carla Diaz', rating: '5', body: 'Great <b>work</b>' });
  await a.must('reputation', { action: 'add-review', author: 'Eve Long', rating: '2', body: 'Late' });
  const hidden = await a.must('reputation', { action: 'add-review', author: 'Gus Hill', rating: '4', body: 'Solid' });
  const s = await rep.settings(a.scope);
  const gus = await one("SELECT id FROM crm_reviews WHERE author='Gus Hill'");
  await a.must('reputation', { action: 'visibility', review_id: gus.id, show: '0' });
  const v = createBrowser(app);
  const json = (await v.get(`/w/${s.widget_token}.json`)).json();
  assert.deepEqual(json.reviews.map(r => r.author), ['Carla D.']);
  const html = await v.get(`/w/${s.widget_token}`);
  assert.equal(html.statusCode, 200); assert.match(html.body, /Great &lt;b&gt;work&lt;\/b&gt;/, 'review text is escaped');
  assert.equal((await v.get(`/w/${'0'.repeat(32)}.json`)).statusCode, 404);
  assert.ok(hidden);
});

test('workflow step plans a review request; pages render with GHL-style tabs; tenants are isolated', async () => {
  const a = await tenant('owner-a@example.com');
  await a.must('reputation', { action: 'save-settings', review_url: 'https://g.page/r/example/review', channel: 'email', delay_hours: '0', max_reminders: '0', reminder_days: '3', daily_cap: '20', email_subject: 'Thanks', email_text: 'Review: {{review_link}}', widget_min_rating: '4' });
  const w = await a.must('workflows', { action: 'create-workflow', name: 'Ask for review' });
  await a.must('workflows', { action: 'save-json', workflow_id: w.id, definition: JSON.stringify({ trigger: { type: 'opportunity_status_changed', filters: { status: 'won' } }, steps: [{ id: 'r', type: 'send_review_request', config: {} }] }) });
  await a.must('workflows', { action: 'publish', workflow_id: w.id });
  const c = await a.must('contacts', { action: 'create', name: 'Won Customer', email: 'won@example.com' });
  const stage = (await a.read('pipelines')).extra.stages[0].id;
  const deal = await a.must('pipelines', { action: 'create-deal', title: 'Roof', contact_id: c.id, stage_id: stage });
  await a.must('pipelines', { action: 'set-status', opportunity_id: deal.id, status: 'won' });
  await drain(); await due(); await drain();
  const reqRow = await one('SELECT * FROM crm_review_requests');
  assert.equal(reqRow.source, 'workflow'); assert.equal(reqRow.status, 'drafted'); assert.equal(reqRow.channel, 'email');
  assert.equal((await one("SELECT body FROM crm_messages WHERE channel='email'")).body, 'Review: https://g.page/r/example/review');
  for (const tab of ['overview', 'requests', 'reviews', 'widgets', 'settings']) {
    const r = await a.b.get(`/crm/reputation?project=${a.projectId}&tab=${tab}`);
    assert.equal(r.statusCode, 200, tab); assert.match(r.body, /class="crm-head"/); assert.match(r.body, /Listings/);
  }
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.act('reputation', { action: 'cancel', request_id: reqRow.id })).statusCode, 404);
  assert.equal((await b.read('reputation', '&tab=requests')).extra.requests.length, 0);
});

test('live fix 2026-10-12: Google reviews fetched on Local count in the overview totals, rating and months', async () => {
  const a = await tenant('owner-g@example.com');
  const b = await tenant('owner-h@example.com');
  await q("INSERT INTO reviews (project_id, review_id, author, rating, text, review_time) VALUES (?,?,?,?,?,?), (?,?,?,?,?,?), (?,?,?,?,?,?)",
    [a.projectId, 'g-1', 'Gus', 5, 'Great', '2026-09-03 10:00:00', a.projectId, 'g-2', 'Hal', 4, 'Good', '2026-09-20 10:00:00', a.projectId, 'g-3', 'Ida', null, '', '2026-08-01 10:00:00']);
  await q("INSERT INTO reviews (project_id, review_id, author, rating, text, review_time) VALUES (?,?,?,?,?,?)", [b.projectId, 'g-9', 'Other', 1, 'Other tenant', '2026-09-03 10:00:00']);
  let ov = (await a.read('reputation')).extra.overview;
  assert.equal(ov.total, 2, 'two rated Google reviews and no CRM reviews');
  assert.equal(ov.average, 4.5);
  assert.deepEqual(ov.byRating, { 1: 0, 2: 0, 3: 0, 4: 1, 5: 1 });
  assert.deepEqual(ov.byMonth, [{ month: '2026-09', count: 2, average: 4.5 }]);
  await a.must('reputation', { action: 'add-review', author: 'Jo', rating: '3', body: 'Ok', source: 'manual', reviewed_at: '2026-09-25' });
  ov = (await a.read('reputation')).extra.overview;
  assert.equal(ov.total, 3); assert.equal(ov.average, 4); assert.deepEqual(ov.byMonth, [{ month: '2026-09', count: 3, average: 4 }]);
  const kp = (await a.read('reputation')).kpis;
  assert.ok(kp.some(k => String(k.value) === '3'), 'the KPI tiles show the combined count');
  assert.equal((await b.read('reputation')).extra.overview.total, 1, 'projects stay separate');
});
