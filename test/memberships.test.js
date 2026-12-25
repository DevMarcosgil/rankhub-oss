// GHL parity wave 2, lane 10 (migrations 284-287), memberships against a real database: courses (sections, lessons, drip, progress),
// quizzes (answers never sent to the member, attempt limits), assignments, certificates and badges (PDF, public check), offers and access,
// the member portal login link (expiry, revoke, block, portal off), communities (posts, comments, likes, points and levels, private channels,
// moderation, reports, unlock rules), workflow triggers and actions, and workspace isolation. Every name below is invented.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';
import { dbAvailable, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const members = await import('../src/memberships/members.js');
const courses = await import('../src/memberships/courses.js');
const access = await import('../src/memberships/access.js');
const community = await import('../src/memberships/community.js');
const gc = await import('../src/memberships/groups-core.js');
const { tx } = await import('../src/crm/store.js');
const wf = await import('../src/crm/workflows.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
// One round trip instead of one per table: the same wipe as resetTables, in a single multi-statement call.
let wipe = null;
async function fastReset() {
  if (!wipe) {
    const rows = await q('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()');
    wipe = rows.map((r) => r.t || r.TABLE_NAME).filter((t) => !['schema_migrations', 'schema_migration_runs'].includes(t)).map((t) => `DELETE FROM \`${t}\``).join(';');
  }
  const c = await mysql.createConnection({ uri: process.env.DATABASE_URL, multipleStatements: true });
  try { await c.query(wipe); } finally { await c.end(); }
}
beforeEach(async () => { await fastReset(); resetRateLimits(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const act = (payload) => b.post(url('memberships'), payload);
  const must = async (payload) => { const r = await act(payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const read = async (tab, extra = '') => { const r = await b.get(url('memberships', `&tab=${tab}${extra}`)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, act, must, read };
}
// The member's browser: no staff cookie, its own CSRF handshake.
const visitor = () => createBrowser(app);
const P = (token, path = '') => `/share/member/${token}${path}`;
const J = (path) => `${path}${path.includes('?') ? '&' : '?'}format=json`;
async function setup(a, { drip = null } = {}) {
  const course = await a.must({ action: 'save-course', title: 'Roof care basics' });
  const cat = await a.must({ action: 'save-category', course_id: course.id, title: 'Start here' });
  const l1 = await a.must({ action: 'save-lesson', course_id: course.id, category_id: cat.id, title: 'Welcome', kind: 'text', body: 'First paragraph.\n\nSecond paragraph.' });
  const l2 = await a.must({ action: 'save-lesson', course_id: course.id, category_id: cat.id, title: 'Check yourself', kind: 'quiz' });
  const l3 = await a.must({ action: 'save-lesson', course_id: course.id, category_id: cat.id, title: 'Write it up', kind: 'assignment', ...(drip ? { drip_days: drip } : {}) });
  await a.must({ action: 'save-quiz', lesson_id: l2.id, title: 'Quick check', pass_pct: 60, max_attempts: 2, questions: JSON.stringify([
    { key: 'q1', type: 'choice', label: 'Pick the first', options: ['A', 'B'], correct: [0], points: 1 },
    { key: 'q2', type: 'multi', label: 'Pick two', options: ['A', 'B', 'C'], correct: [0, 2], points: 1 },
    { key: 'q3', type: 'truefalse', label: 'True?', correct: [0], points: 1 }]) });
  const tpl = await a.must({ action: 'save-template', name: 'Plain', heading: 'Certificate of Completion', signer_name: 'Pat Example', signer_title: 'Director' });
  await a.must({ action: 'save-course', id: course.id, title: 'Roof care basics', certificate_template_id: tpl.id, welcome_badge: '1' });
  await a.must({ action: 'set-course-status', course_id: course.id, status: 'published' });
  const offer = await a.must({ action: 'save-offer', title: 'Roof care offer', course_ids: [String(course.id)] });
  const m = await a.must({ action: 'add-member', name: 'Lee Learner', email: 'lee@example.com' });
  await a.must({ action: 'grant-offer', member_id: m.id, offer_id: offer.id });
  const link = await a.must({ action: 'make-link', member_id: m.id });
  return { course, cat, l1, l2, l3, tpl, offer, m, link, token: link.token };
}
const events = (type) => q('SELECT * FROM crm_workflow_events WHERE event_type=? ORDER BY id', [type]);
const pl = (e) => (typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload);
async function listen(a, trigger, filters = {}) {
  const w = await a.b.post(`/crm/workflows?format=json&project=${a.projectId}`, { action: 'create-workflow', name: `on ${trigger}` });
  const wid = w.json().result.id;
  const r = await a.b.post(`/crm/workflows?format=json&project=${a.projectId}`, { action: 'save-json', workflow_id: wid, revision: 1, definition: JSON.stringify({ trigger: { type: trigger, filters }, steps: [{ id: 't', type: 'add_task', config: { title: `saw ${trigger}` } }] }) });
  assert.equal(r.statusCode, 200, r.body);
  const pub = await a.b.post(`/crm/workflows?format=json&project=${a.projectId}`, { action: 'publish', workflow_id: wid });
  assert.equal(pub.statusCode, 200, pub.body);
  return wid;
}

// ------------------------------------------------------------------------------------------------ catalogue
test('the course, community and certificate triggers and actions are live with their filters', () => {
  const live = wf.builderCatalogue();
  const trig = live.triggers.map((t) => t.key); const act = live.actions.filter((a) => a.status === 'live').map((a) => a.key);
  for (const k of ['category_started', 'category_completed', 'lesson_started', 'lesson_completed', 'new_signup', 'offer_access_granted', 'offer_access_removed', 'product_access_granted', 'product_access_removed',
    'product_started', 'product_completed', 'user_login', 'group_access_granted', 'group_access_revoked', 'private_channel_access_granted', 'private_channel_access_revoked', 'leaderboard_level_changed', 'certificates_issued']) assert.ok(trig.includes(k), `${k} is offered`);
  for (const k of ['course_grant_offer', 'course_revoke_offer', 'grant_group_access', 'revoke_group_access', 'grant_channel_access', 'revoke_channel_access']) { assert.ok(act.includes(k), `${k} is offered`); assert.ok(wf.STEP_FIELDS[k].length); }
  assert.deepEqual(wf.TRIGGER_FILTERS.lesson_completed, ['course_id', 'lesson_id']);
});

// ------------------------------------------------------------------------------------------------ courses and portal
test('a member opens the portal from a link, works through a course, and the answers never leave the server', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a);
  assert.match(s.token, /^[a-f0-9]{32}$/);
  assert.equal((await one('SELECT COUNT(*) AS n FROM mem_member_links WHERE token_hash=?', [s.token])).n, 0, 'the token itself is never stored');
  const v = visitor();
  const home = (await v.get(J(P(s.token)))).json();
  assert.equal(home.courses.length, 1);
  assert.equal(home.courses[0].pct, 0);
  assert.ok(home.credentials.some((c) => c.kind === 'badge'), 'the welcome badge was issued on enrolment');
  // text lesson
  const l1 = (await v.get(J(P(s.token, `/lesson/${s.l1.id}`)))).json();
  assert.deepEqual(l1.lesson.paragraphs, ['First paragraph.', 'Second paragraph.']);
  const done = await v.post(J(P(s.token, `/lesson/${s.l1.id}/complete`)), {});
  assert.equal(done.statusCode, 200, done.body);
  // quiz page carries no answers
  const qv = await v.get(J(P(s.token, `/lesson/${s.l2.id}`)));
  assert.ok(!/"correct"/.test(qv.body), 'correct answers are not in the page');
  assert.equal(qv.json().quiz.questions.length, 3);
  // fail, then pass on the second (last) attempt
  const bad = await v.post(J(P(s.token, `/lesson/${s.l2.id}/quiz`)), { answers: { q1: 1, q2: [0], q3: 1 } });
  assert.equal(bad.json().passed, false); assert.equal(bad.json().score_pct, 0); assert.equal(bad.json().attempts_left, 1);
  const good = await v.post(J(P(s.token, `/lesson/${s.l2.id}/quiz`)), { answers: { q1: 0, q2: [2, 0], q3: 0 } });
  assert.equal(good.json().passed, true); assert.equal(good.json().score_pct, 100);
  assert.equal((await v.post(J(P(s.token, `/lesson/${s.l2.id}/quiz`)), { answers: { q1: 0 } })).statusCode, 409, 'already passed');
  // the quiz lesson is complete; marking a quiz done by hand is refused
  assert.equal((await v.post(J(P(s.token, `/lesson/${s.l2.id}/complete`)), {})).statusCode, 409);
  const cv = (await v.get(J(P(s.token, `/course/${s.course.id}`)))).json();
  assert.equal(cv.progress.done, 2); assert.equal(cv.progress.total, 3); assert.equal(cv.progress.pct, 67);
  // assignment: submit, staff passes it, the course finishes and the certificate is issued
  assert.equal((await v.post(J(P(s.token, `/lesson/${s.l3.id}/complete`)), {})).statusCode, 409, 'a teacher marks assignments');
  assert.equal((await v.post(J(P(s.token, `/lesson/${s.l3.id}/assignment`)), { body: '' })).statusCode, 400);
  const sub = await v.post(J(P(s.token, `/lesson/${s.l3.id}/assignment`)), { body: 'Here is my answer.' });
  assert.equal(sub.statusCode, 200, sub.body);
  assert.equal((await v.post(J(P(s.token, `/lesson/${s.l3.id}/assignment`)), { body: 'again' })).statusCode, 409, 'one waiting answer at a time');
  const cert = await a.read('certificates');
  assert.equal(cert.extra.submissions.length, 1);
  await a.must({ action: 'grade-submission', submission_id: cert.extra.submissions[0].id, status: 'passed', feedback: 'Good work.' });
  const after = (await v.get(J(P(s.token, `/course/${s.course.id}`)))).json();
  assert.equal(after.progress.pct, 100);
  assert.equal(after.certificates.length, 1);
  const pdf = await v.get(P(s.token, `/credential/${after.certificates[0].id}/certificate.pdf`));
  assert.equal(pdf.statusCode, 200); assert.equal(pdf.headers['content-type'], 'application/pdf'); assert.ok(pdf.rawPayload.subarray(0, 5).toString() === '%PDF-');
  // public check of the code shows holder and title only
  const chk = await v.get(J(`/share/verify/${after.certificates[0].code}`));
  assert.equal(chk.statusCode, 200); assert.deepEqual(Object.keys(chk.json()).sort(), ['holder', 'issued', 'issuer', 'kind', 'title', 'valid']);
  assert.equal((await v.get(J('/share/verify/AAAAAAAAAAAAAAAA'))).statusCode, 404);
  // a second finish does not issue a second certificate
  assert.equal((await one("SELECT COUNT(*) AS n FROM mem_credentials WHERE kind='certificate' AND member_id=?", [s.m.id])).n, 1);
});

test('drip: a lesson is locked until its day, and cannot be opened, completed or answered early', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a, { drip: 5 });
  const v = visitor();
  const lv = (await v.get(J(P(s.token, `/lesson/${s.l3.id}`)))).json();
  assert.equal(lv.locked, true); assert.deepEqual(lv.lesson.paragraphs, []);
  const sub = await v.post(J(P(s.token, `/lesson/${s.l3.id}/assignment`)), { body: 'early' });
  assert.equal(sub.statusCode, 423);
  const cv = (await v.get(J(P(s.token, `/course/${s.course.id}`)))).json();
  assert.equal(cv.sections[0].lessons.find((l) => l.id === s.l3.id).locked, true);
  // moving the grant back 6 days opens it
  await q('UPDATE mem_access SET granted_at = DATE_SUB(NOW(3), INTERVAL 6 DAY) WHERE member_id=?', [s.m.id]);
  assert.equal((await v.get(J(P(s.token, `/lesson/${s.l3.id}`)))).json().locked, false);
  // a calendar-day rule and the later of two rules
  const { availableAt } = await import('../src/memberships/util.js');
  const granted = new Date('2026-01-01T00:00:00Z');
  assert.equal(availableAt([{ days: 3 }, { on: '2026-01-10' }], granted).toISOString().slice(0, 10), '2026-01-10');
  assert.equal(availableAt([{ days: 30 }, { on: '2026-01-10' }], granted).toISOString().slice(0, 10), '2026-01-31');
});

test('quiz attempts are limited, and two quick submits cannot beat the limit', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a);
  const v1 = visitor(); const v2 = visitor();
  const wrong = { answers: { q1: 1, q2: [1], q3: 1 } };
  const rs = await Promise.all([v1.post(J(P(s.token, `/lesson/${s.l2.id}/quiz`)), wrong), v2.post(J(P(s.token, `/lesson/${s.l2.id}/quiz`)), wrong), visitor().post(J(P(s.token, `/lesson/${s.l2.id}/quiz`)), wrong)]);
  const codes = rs.map((r) => r.statusCode).sort();
  assert.deepEqual(codes, [200, 200, 409], `exactly the two allowed attempts ran: ${codes}`);
  assert.equal((await one('SELECT COUNT(*) AS n FROM mem_quiz_attempts WHERE member_id=?', [s.m.id])).n, 2);
});

test('quiz questions are validated: an unmarked answer, a missing choice and a bad type are refused', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a);
  const put = (questions) => a.act({ action: 'save-quiz', lesson_id: s.l2.id, questions: JSON.stringify(questions) });
  assert.equal((await put([{ key: 'q1', type: 'choice', label: 'x', options: ['A', 'B'] }])).statusCode, 400);
  assert.equal((await put([{ key: 'q1', type: 'choice', label: 'x', options: ['A'], correct: [0] }])).statusCode, 400);
  assert.equal((await put([{ key: 'q1', type: 'essay', label: 'x', options: ['A', 'B'], correct: [0] }])).statusCode, 400);
  assert.equal((await put([{ key: 'q1', type: 'choice', label: 'x', options: ['A', 'B'], correct: [5] }])).statusCode, 400);
  assert.equal((await put([])).statusCode, 400);
  assert.equal((await a.act({ action: 'save-quiz', lesson_id: s.l1.id, questions: '[]' })).statusCode, 409, 'a text lesson takes no quiz');
  assert.equal((await a.act({ action: 'apply-quiz-template', lesson_id: s.l2.id, template: 'nope' })).statusCode, 404);
  assert.equal((await a.act({ action: 'apply-quiz-template', lesson_id: s.l2.id, template: 'knowledge-check' })).statusCode, 200);
});

test('a lesson link must be https, and embedded lessons need one', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a);
  const make = (extra) => a.act({ action: 'save-lesson', course_id: s.course.id, category_id: s.cat.id, title: 'Video', kind: 'video', ...extra });
  assert.equal((await make({ media_url: 'javascript:alert(1)' })).statusCode, 400);
  assert.equal((await make({ media_url: 'http://example.com/v' })).statusCode, 400);
  assert.equal((await make({ media_url: 'https://user:pw@example.com/v' })).statusCode, 400);
  assert.equal((await make({})).statusCode, 400, 'a video lesson needs a link');
  assert.equal((await make({ media_url: 'https://example.com/v' })).statusCode, 200);
  assert.equal((await a.act({ action: 'save-lesson', course_id: s.course.id, category_id: s.cat.id, title: 'Funnel page', kind: 'embed', media_url: 'https://example.com/landing' })).statusCode, 200, 'a funnel page as a lesson');
});

test('sections nest one level, move, and refuse deleting while they hold lessons; a lesson with progress is not deleted', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a);
  const sub = await a.must({ action: 'save-category', course_id: s.course.id, parent_id: s.cat.id, title: 'Extra' });
  assert.equal((await a.act({ action: 'save-category', course_id: s.course.id, parent_id: sub.id, title: 'Too deep' })).statusCode, 409);
  assert.equal((await a.act({ action: 'delete-category', category_id: s.cat.id })).statusCode, 409);
  const v = visitor();
  await v.post(J(P(s.token, `/lesson/${s.l1.id}/complete`)), {});
  assert.equal((await a.act({ action: 'delete-lesson', lesson_id: s.l1.id })).statusCode, 409, 'learners have progress here');
  await a.must({ action: 'move-item', kind: 'lesson', id: s.l3.id, dir: 'up' });
  const tree = (await a.read('courses', `&course=${s.course.id}`)).extra.editor;
  assert.deepEqual(tree.categories.find((c) => c.id === s.cat.id).lessons.map((l) => l.id), [s.l1.id, s.l3.id, s.l2.id]);
  assert.equal((await a.act({ action: 'delete-category', category_id: sub.id })).statusCode, 200);
});

test('importing a course from JSON makes a draft with its sections and lessons, and refuses bad files', async () => {
  const a = await tenant('owner-a@example.com');
  const doc = { title: 'Imported', categories: [{ title: 'One', lessons: [{ title: 'L1', kind: 'text', body: 'hi' }], categories: [{ title: 'One-a', lessons: [{ title: 'L2', kind: 'video', media_url: 'https://example.com/v' }] }] }] };
  const r = await a.must({ action: 'import-course', json: JSON.stringify(doc) });
  assert.equal(r.lessons, 2);
  const ed = (await a.read('courses', `&course=${r.course_id}`)).extra.editor;
  assert.equal(ed.course.status, 'draft'); assert.equal(ed.categories.length, 2); assert.equal(ed.lesson_count, 2);
  assert.equal((await a.act({ action: 'import-course', json: '{not json' })).statusCode, 400);
  assert.equal((await a.act({ action: 'import-course', json: JSON.stringify({ title: 'x' }) })).statusCode, 400);
  assert.equal((await a.act({ action: 'import-course', json: JSON.stringify({ title: 'x', categories: [{ title: 'bad', lessons: [{ title: 'v', kind: 'video' }] }] }) })).statusCode, 400, 'a video lesson without a link');
});

// ------------------------------------------------------------------------------------------------ login link
test('the login link: malformed, unknown, expired, revoked, blocked and portal-off links all answer the same 404', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a);
  const v = visitor();
  const status = async (t) => (await v.get(J(P(t)))).statusCode;
  assert.equal(await status(s.token), 200);
  assert.equal(await status('not-a-token'), 404);
  assert.equal(await status('0'.repeat(32)), 404);
  assert.equal(await status(s.token.toUpperCase()), 404);
  await q('UPDATE mem_member_links SET expires_at = DATE_SUB(NOW(3), INTERVAL 1 SECOND) WHERE member_id=?', [s.m.id]);
  assert.equal(await status(s.token), 404, 'expired');
  const fresh = await a.must({ action: 'make-link', member_id: s.m.id, days: '2' });
  assert.equal(await status(fresh.token), 200);
  await a.must({ action: 'revoke-links', member_id: s.m.id });
  assert.equal(await status(fresh.token), 404, 'revoked');
  const third = await a.must({ action: 'make-link', member_id: s.m.id });
  await a.must({ action: 'set-member-status', member_id: s.m.id, status: 'blocked' });
  assert.equal(await status(third.token), 404, 'blocked');
  assert.equal((await a.act({ action: 'make-link', member_id: s.m.id })).statusCode, 409, 'no link for a blocked member');
  await a.must({ action: 'set-member-status', member_id: s.m.id, status: 'active' });
  const fourth = await a.must({ action: 'make-link', member_id: s.m.id });
  assert.equal(await status(fourth.token), 200);
  await a.must({ action: 'save-settings', enabled: '', portal_name: 'Acme', accent: '#112233', link_days: '30' });
  assert.equal(await status(fourth.token), 404, 'portal off');
  assert.equal((await a.act({ action: 'make-link', member_id: s.m.id, days: '999' })).statusCode, 400, 'a link lives 1 to 180 days');
  // the response never sets a staff session or reveals another member
  const ok = await (async () => { await a.must({ action: 'save-settings', enabled: '1', portal_name: 'Acme', accent: '#112233', link_days: '30' }); return v.get(J(P(fourth.token))); })();
  assert.ok(!/set-cookie/i.test(JSON.stringify(Object.keys(ok.headers))) || !/rh_session/.test(String(ok.headers['set-cookie'] || '')));
});

test('a deleted contact turns the member link off', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a);
  const v = visitor();
  assert.equal((await v.get(J(P(s.token)))).statusCode, 200);
  await q('UPDATE crm_contacts SET deleted_at=NOW() WHERE id=?', [s.m.contact_id]);
  assert.equal((await v.get(J(P(s.token)))).statusCode, 404);
});

test('portal pages send a strict content policy, no cache, no indexing, and the install manifest uses the project name', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a);
  await a.must({ action: 'save-settings', enabled: '1', portal_name: 'Acme Academy', accent: '#aa3300', link_days: '30', logo_url: 'https://example.com/logo.png' });
  const v = visitor();
  const r = await v.get(P(s.token));
  assert.equal(r.statusCode, 200);
  assert.match(String(r.headers['content-security-policy']), /script-src 'none'/);
  assert.match(String(r.headers['cache-control']), /no-store/);
  assert.equal(r.headers['x-robots-tag'], 'noindex');
  assert.ok(r.body.includes('Acme Academy') && r.body.includes('manifest.webmanifest'));
  const man = (await v.get(P(s.token, '/manifest.webmanifest'))).json();
  assert.equal(man.name, 'Acme Academy'); assert.equal(man.theme_color, '#aa3300'); assert.equal(man.start_url, `/share/member/${s.token}/`);
  const icon = await v.get(P(s.token, '/icon.svg'));
  assert.equal(icon.headers['content-type'], 'image/svg+xml'); assert.ok(icon.body.includes('>A<'));
  assert.equal((await a.act({ action: 'save-settings', enabled: '1', portal_name: 'x', accent: 'red' })).statusCode, 400);
  assert.equal((await a.act({ action: 'save-settings', enabled: '1', portal_name: 'x', logo_url: 'http://example.com/l.png' })).statusCode, 400);
});

test('lesson text and community text are printed escaped, never as markup', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a);
  await a.must({ action: 'save-lesson', id: s.l1.id, course_id: s.course.id, category_id: s.cat.id, title: '<b>bold</b>', kind: 'text', body: '<script>alert(1)</script>' });
  const v = visitor();
  const html = (await v.get(P(s.token, `/lesson/${s.l1.id}`))).body;
  assert.ok(!html.includes('<script>alert(1)</script>') && html.includes('&lt;script&gt;'));
  assert.ok(!html.includes('<b>bold</b>'));
});

// ------------------------------------------------------------------------------------------------ offers and workflow events
test('granting and revoking an offer raises the events and is idempotent; a second offer keeps shared courses open', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a);
  for (const t of ['offer_access_granted', 'offer_access_removed', 'product_access_granted', 'product_access_removed', 'new_signup']) await listen(a, t);
  const other = await a.must({ action: 'save-offer', title: 'Second bundle', course_ids: [String(s.course.id)] });
  const m2 = await a.must({ action: 'add-member', name: 'Sam Second', email: 'sam@example.com' });
  const g1 = await a.must({ action: 'grant-offer', member_id: m2.id, offer_id: s.offer.id });
  assert.equal(g1.granted, true);
  assert.equal((await a.must({ action: 'grant-offer', member_id: m2.id, offer_id: s.offer.id })).granted, false, 'second grant does nothing');
  assert.equal((await events('new_signup')).length, 1);
  assert.equal((await events('offer_access_granted')).length, 1);
  assert.equal((await events('product_access_granted')).length, 1);
  assert.equal(pl((await events('product_access_granted'))[0]).course_id, s.course.id);
  await a.must({ action: 'grant-offer', member_id: m2.id, offer_id: other.id });
  assert.equal((await events('product_access_granted')).length, 1, 'the course was already open through the first offer');
  await a.must({ action: 'revoke-offer', member_id: m2.id, offer_id: s.offer.id });
  assert.equal((await events('offer_access_removed')).length, 1);
  assert.equal((await events('product_access_removed')).length, 0, 'still open through the second offer');
  await a.must({ action: 'revoke-offer', member_id: m2.id, offer_id: other.id });
  assert.equal((await events('product_access_removed')).length, 1);
  assert.equal((await a.must({ action: 'revoke-offer', member_id: m2.id, offer_id: other.id })).revoked, false);
  // with every grant gone the member's own link no longer opens the course
  const link = await a.must({ action: 'make-link', member_id: m2.id });
  assert.equal((await visitor().get(J(P(link.token, `/course/${s.course.id}`)))).statusCode, 404);
  // an archived offer cannot be granted
  await a.must({ action: 'save-offer', id: other.id, title: 'Second bundle', status: 'archived', course_ids: [String(s.course.id)] });
  assert.equal((await a.act({ action: 'grant-offer', member_id: m2.id, offer_id: other.id })).statusCode, 409);
});

test('progress and certificate events fire once each with the ids a workflow can filter on, and a workflow starts from them', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a);
  const wid = await listen(a, 'lesson_completed', { lesson_id: String(s.l1.id) });
  await listen(a, 'product_completed'); await listen(a, 'certificates_issued'); await listen(a, 'category_completed'); await listen(a, 'category_started'); await listen(a, 'product_started'); await listen(a, 'lesson_started'); await listen(a, 'user_login');
  const v = visitor();
  await v.get(J(P(s.token)));
  await v.get(J(P(s.token)));
  assert.equal((await events('user_login')).length, 1, 'User Login is raised once per half hour');
  await v.get(J(P(s.token, `/lesson/${s.l1.id}`)));
  await v.post(J(P(s.token, `/lesson/${s.l1.id}/complete`)), {});
  await v.post(J(P(s.token, `/lesson/${s.l1.id}/complete`)), {});
  assert.equal((await events('lesson_started')).length, 1);
  assert.equal((await events('category_started')).length, 1);
  assert.equal((await events('product_started')).length, 1);
  const lc = await events('lesson_completed');
  assert.equal(lc.length, 1); assert.equal(pl(lc[0]).lesson_id, s.l1.id); assert.equal(pl(lc[0]).course_id, s.course.id);
  await v.post(J(P(s.token, `/lesson/${s.l2.id}/quiz`)), { answers: { q1: 0, q2: [0, 2], q3: 0 } });
  await q("INSERT INTO mem_submissions (workspace_id, project_id, course_id, lesson_id, member_id, body) VALUES (?,?,?,?,?,'x')", [a.workspaceId, a.projectId, s.course.id, s.l3.id, s.m.id]);
  const sid = (await one('SELECT id FROM mem_submissions WHERE member_id=?', [s.m.id])).id;
  await a.must({ action: 'grade-submission', submission_id: sid, status: 'passed' });
  assert.equal((await events('category_completed')).length, 1);
  assert.equal((await events('product_completed')).length, 1);
  const ci = await events('certificates_issued');
  assert.equal(ci.length, 1); assert.equal(pl(ci[0]).course_id, s.course.id);
  // the workflow listening for that one lesson ran for the member's contact and for nobody else
  for (let i = 0; i < 6; i++) { const t = await tick({ budgetMs: 10000, limit: 50 }); if (!t.ran) break; }
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [wid])).n, 1);
  assert.equal((await one("SELECT COUNT(*) AS n FROM crm_tasks WHERE contact_id=? AND title='saw lesson_completed'", [s.m.contact_id])).n, 1);
  // a filter for another lesson does not start it
  const wid2 = await listen(a, 'lesson_completed', { lesson_id: '999999' });
  await v.post(J(P(s.token, `/lesson/${s.l1.id}/complete`)), {});
  for (let i = 0; i < 3; i++) { const t = await tick({ budgetMs: 10000, limit: 50 }); if (!t.ran) break; }
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [wid2])).n, 0);
});

test('workflow actions grant and revoke offers, groups and private channels for the run contact', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a);
  const group = await a.must({ action: 'save-group', title: 'Club', access: 'invite' });
  const chan = await a.must({ action: 'save-channel', group_id: group.id, name: 'vip', private: '1' });
  const second = await a.must({ action: 'save-offer', title: 'Extra', course_ids: [] });
  const c = await one('SELECT * FROM crm_contacts WHERE id=?', [s.m.contact_id]);
  const run = async (type, cfg) => tx(async (db) => wf.executeStep(db, a.scope, { project_id: a.projectId, workspace_id: a.workspaceId, contact_id: c.id, trigger_type: 'manual', id: 1, workflow_id: 1, seq: 0 }, { id: 's', type, config: cfg }, { steps: [{ id: 's', type, config: cfg }] }));
  assert.equal((await run('grant_group_access', { group_id: String(group.id) })).outcome, 'ok');
  assert.equal((await run('grant_group_access', { group_id: String(group.id) })).outcome, 'skipped');
  assert.equal((await run('grant_channel_access', { channel_id: String(chan.id) })).outcome, 'ok');
  assert.equal((await run('course_grant_offer', { offer_id: String(second.id) })).outcome, 'ok');
  assert.equal((await run('course_grant_offer', { offer_id: String(second.id) })).outcome, 'skipped');
  assert.equal((await run('course_revoke_offer', { offer_id: String(second.id) })).outcome, 'ok');
  assert.equal((await run('revoke_channel_access', { channel_id: String(chan.id) })).outcome, 'ok');
  assert.equal((await run('revoke_group_access', { group_id: String(group.id) })).outcome, 'ok');
  assert.equal((await run('revoke_group_access', { group_id: String(group.id) })).outcome, 'skipped');
  // another workspace's ids fail the step with a plain message, never touch the other workspace
  const b = await tenant('owner-b@example.com');
  const foreign = await b.must({ action: 'save-group', title: 'Foreign', access: 'open' });
  const r = await run('grant_group_access', { group_id: String(foreign.id) });
  assert.equal(r.outcome, 'failed'); assert.match(r.detail, /not found/i);
  assert.equal((await one('SELECT COUNT(*) AS n FROM mem_group_members WHERE group_id=?', [foreign.id])).n, 0);
  assert.equal((await run('grant_group_access', { group_id: '' })).outcome, 'failed');
  // publishing refuses a step with no target
  const w = await a.b.post(`/crm/workflows?format=json&project=${a.projectId}`, { action: 'create-workflow', name: 'bad' });
  await a.b.post(`/crm/workflows?format=json&project=${a.projectId}`, { action: 'save-json', workflow_id: w.json().result.id, revision: 1, definition: JSON.stringify({ trigger: { type: 'manual', filters: {} }, steps: [{ id: 'x', type: 'course_grant_offer', config: {} }] }) });
  const pub = await a.b.post(`/crm/workflows?format=json&project=${a.projectId}`, { action: 'publish', workflow_id: w.json().result.id });
  assert.equal(pub.statusCode, 400, pub.body);
});

// ------------------------------------------------------------------------------------------------ communities
async function community1(a, s, { hold = false } = {}) {
  const group = await a.must({ action: 'save-group', title: 'Neighbors', access: 'open', hold_posts: hold ? '1' : '' });
  const adm = (await a.read('communities', `&group=${group.id}`)).extra.admin;
  const general = adm.channels[0];
  const m2 = await a.must({ action: 'add-member', name: 'Mia Member', email: 'mia@example.com' });
  const l2 = await a.must({ action: 'make-link', member_id: m2.id });
  return { group, general, m2, t1: s.token, t2: l2.token, v1: visitor(), v2: visitor() };
}
test('members join, post, comment, like and report; points and levels follow; posting for points is capped', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a);
  const c = await community1(a, s);
  const g = c.group.id;
  const lvl = await listen(a, 'leaderboard_level_changed');
  await listen(a, 'group_access_granted');
  assert.equal((await c.v1.post(J(P(c.t1, `/group/${g}/join`)), {})).statusCode, 200);
  assert.equal((await c.v2.post(J(P(c.t2, `/group/${g}/join`)), {})).statusCode, 200);
  assert.equal((await events('group_access_granted')).length, 2);
  const post = (await c.v1.post(J(P(c.t1, `/group/${g}/post`)), { channel_id: c.general.id, title: 'Hello', body: 'First post' })).json();
  assert.equal(post.status, 'visible');
  const pid = post.id;
  assert.equal((await c.v2.post(J(P(c.t2, `/group/${g}/comment`)), { channel_id: c.general.id, post_id: pid, body: 'Welcome!' })).statusCode, 200);
  // likes: toggle on/off/on; the author earns one point from this liker only once
  const like = () => c.v2.post(J(P(c.t2, `/group/${g}/like`)), { channel_id: c.general.id, kind: 'post', id: pid });
  assert.equal((await like()).json().liked, true);
  assert.equal((await like()).json().liked, false);
  assert.equal((await like()).json().liked, true);
  const gm1 = await one('SELECT * FROM mem_group_members WHERE group_id=? AND member_id=?', [g, s.m.id]);
  assert.equal(gm1.points, 3, 'post 2 + one like 1, however many times it was toggled');
  assert.equal((await c.v1.post(J(P(c.t1, `/group/${g}/like`)), { channel_id: c.general.id, kind: 'post', id: pid })).json().liked, true);
  assert.equal((await one('SELECT points FROM mem_group_members WHERE group_id=? AND member_id=?', [g, s.m.id])).points, 3, 'liking your own post earns nothing');
  const view = (await c.v2.get(J(P(c.t2, `/group/${g}`)))).json();
  assert.equal(view.posts.length, 1); assert.equal(view.posts[0].comments.length, 1); assert.equal(view.posts[0].like_count, 2);
  assert.ok(view.posts[0].liked && !view.posts[0].mine);
  assert.equal(view.leaderboard[0].name, 'Lee Learner');
  // levels: push Lee over the first threshold and watch the event and the notice
  await tx(async (db) => { await gc.awardPoints(db, a.scope, { groupId: g, memberId: s.m.id, points: 12, reason: 'bonus', refKind: 'x', refId: 1 }); }); // 3 points so far + 12 = 15, the level 3 line (util.js LEVEL_POINTS)
  assert.equal((await one('SELECT level FROM mem_group_members WHERE group_id=? AND member_id=?', [g, s.m.id])).level, 3);
  const le = await events('leaderboard_level_changed');
  assert.ok(le.length >= 1); assert.equal(pl(le.at(-1)).level, 3); assert.equal(pl(le.at(-1)).from_level, 1);
  assert.ok(lvl);
  await tx(async (db) => { assert.equal((await gc.awardPoints(db, a.scope, { groupId: g, memberId: s.m.id, points: 10, reason: 'bonus', refKind: 'x', refId: 1 })).added, false, 'the same ledger key never counts twice'); });
  // report and moderate
  assert.equal((await c.v2.post(J(P(c.t2, `/group/${g}/report`)), { channel_id: c.general.id, kind: 'post', id: pid, reason: 'spam' })).json().reported, true);
  assert.equal((await c.v2.post(J(P(c.t2, `/group/${g}/report`)), { channel_id: c.general.id, kind: 'post', id: pid, reason: 'spam' })).json().reported, false, 'one report per person');
  assert.equal((await c.v1.post(J(P(c.t1, `/group/${g}/report`)), { channel_id: c.general.id, kind: 'post', id: pid })).statusCode, 409, 'not your own post');
  assert.equal((await c.v2.post(J(P(c.t2, `/group/${g}/moderate`)), { kind: 'post', id: pid, action: 'hide' })).statusCode, 404, 'a plain member cannot moderate');
  const adm = (await a.read('communities', `&group=${g}`)).extra.admin;
  assert.equal(adm.reports.length, 1);
  await a.must({ action: 'moderate', kind: 'post', id: pid, mod: 'hide', group: g });
  assert.equal((await c.v2.get(J(P(c.t2, `/group/${g}`)))).json().posts.length, 0, 'hidden posts leave the feed');
  assert.equal((await a.read('communities', `&group=${g}`)).extra.admin.reports.length, 0, 'hiding clears the report');
  await a.must({ action: 'moderate', kind: 'post', id: pid, mod: 'restore', group: g });
  assert.equal((await c.v2.get(J(P(c.t2, `/group/${g}`)))).json().posts.length, 1);
  // the daily cap
  await q('UPDATE mem_posts SET created_at = NOW(3) WHERE member_id=?', [s.m.id]);
  for (let i = 0; i < community.POSTS_PER_DAY - 1; i++) await q('INSERT INTO mem_posts (workspace_id, project_id, group_id, channel_id, member_id, body) VALUES (?,?,?,?,?,?)', [a.workspaceId, a.projectId, g, c.general.id, s.m.id, `p${i}`]);
  assert.equal((await c.v1.post(J(P(c.t1, `/group/${g}/post`)), { channel_id: c.general.id, body: 'one too many' })).statusCode, 429);
});

test('a moderator approves held posts; staff see the queue; a member cannot reach a group they are not in', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a);
  const c = await community1(a, s, { hold: true });
  const g = c.group.id;
  await c.v2.post(J(P(c.t2, `/group/${g}/join`)), {});
  const held = (await c.v2.post(J(P(c.t2, `/group/${g}/post`)), { channel_id: c.general.id, body: 'Hold me' })).json();
  assert.equal(held.status, 'pending');
  assert.equal((await c.v2.get(J(P(c.t2, `/group/${g}`)))).json().posts.length, 0);
  assert.equal((await a.read('communities', `&group=${g}`)).extra.admin.pending.length, 1);
  assert.equal((await one('SELECT points FROM mem_group_members WHERE group_id=? AND member_id=?', [g, c.m2.id])).points, 0, 'no points until approved');
  // Lee is not in the group at all
  assert.equal((await c.v1.get(J(P(c.t1, `/group/${g}`)))).statusCode, 404);
  assert.equal((await c.v1.post(J(P(c.t1, `/group/${g}/post`)), { channel_id: c.general.id, body: 'sneak' })).statusCode, 404);
  // make Lee a moderator; he approves
  await a.must({ action: 'add-group-member', group_id: g, member_id: s.m.id, role: 'moderator' });
  assert.equal((await c.v1.post(J(P(c.t1, `/group/${g}/moderate`)), { kind: 'post', id: held.id, action: 'approve' })).statusCode, 200);
  assert.equal((await c.v2.get(J(P(c.t2, `/group/${g}`)))).json().posts.length, 1);
  assert.equal((await one('SELECT points FROM mem_group_members WHERE group_id=? AND member_id=?', [g, c.m2.id])).points, 2);
  assert.equal((await c.v1.post(J(P(c.t1, `/group/${g}/moderate`)), { kind: 'post', id: held.id, action: 'approve' })).statusCode, 409, 'already approved');
});

test('private channels are visible only to members granted them; revoking closes them; invite and paid groups cannot be self-joined', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a);
  const c = await community1(a, s);
  const g = c.group.id;
  await c.v1.post(J(P(c.t1, `/group/${g}/join`)), {}); await c.v2.post(J(P(c.t2, `/group/${g}/join`)), {});
  const vip = await a.must({ action: 'save-channel', group_id: g, name: 'vip', private: '1' });
  const seen = async (v, t) => (await v.get(J(P(t, `/group/${g}`)))).json().channels.map((x) => x.name);
  assert.deepEqual(await seen(c.v1, c.t1), ['General']);
  await listen(a, 'private_channel_access_granted'); await listen(a, 'private_channel_access_revoked');
  await a.must({ action: 'grant-channel', member_id: s.m.id, channel_id: vip.id, group: g });
  assert.deepEqual(await seen(c.v1, c.t1), ['General', 'vip']);
  assert.deepEqual(await seen(c.v2, c.t2), ['General'], 'the other member still cannot see it');
  const p = await c.v1.post(J(P(c.t1, `/group/${g}/post`)), { channel_id: vip.id, body: 'secret' });
  assert.equal(p.statusCode, 200);
  assert.equal((await c.v2.post(J(P(c.t2, `/group/${g}/post`)), { channel_id: vip.id, body: 'peek' })).statusCode, 404);
  assert.equal((await c.v2.post(J(P(c.t2, `/group/${g}/like`)), { channel_id: vip.id, kind: 'post', id: p.json().id })).statusCode, 404, 'cannot like what you cannot see');
  assert.equal((await c.v2.post(J(P(c.t2, `/group/${g}/comment`)), { post_id: p.json().id, body: 'peek' })).statusCode, 404);
  assert.equal((await c.v2.get(J(P(c.t2, `/group/${g}?channel=${vip.id}`)))).json().posts.length, 0, 'asking for the channel shows the open one instead');
  assert.equal((await events('private_channel_access_granted')).length, 1);
  await a.must({ action: 'revoke-channel', member_id: s.m.id, channel_id: vip.id, group: g });
  assert.deepEqual(await seen(c.v1, c.t1), ['General']);
  assert.equal((await events('private_channel_access_revoked')).length, 1);
  assert.equal((await a.act({ action: 'grant-channel', member_id: s.m.id, channel_id: c.general.id })).statusCode, 409, 'an open channel needs no grant');
  // invite and paid groups
  const inv = await a.must({ action: 'save-group', title: 'Invite only', access: 'invite' });
  assert.equal((await c.v1.post(J(P(c.t1, `/group/${inv.id}/join`)), {})).statusCode, 404);
  assert.equal((await a.act({ action: 'save-group', title: 'Paid', access: 'paid' })).statusCode, 400, 'a paid group names its offer');
  const paid = await a.must({ action: 'save-group', title: 'Paid club', access: 'paid', offer_id: s.offer.id });
  assert.equal((await c.v2.post(J(P(c.t2, `/group/${paid.id}/join`)), {})).statusCode, 403, 'Mia does not hold the offer');
  assert.equal((await c.v1.post(J(P(c.t1, `/group/${paid.id}/join`)), {})).statusCode, 200, 'Lee holds it');
});

test('a paid group opens with its offer and closes when the offer is revoked; level rules unlock offers', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a);
  const paid = await a.must({ action: 'save-group', title: 'Paid club', access: 'paid', offer_id: s.offer.id });
  const offer = (await a.read('offers')).extra.offers.find((o) => o.id === s.offer.id);
  assert.deepEqual(offer.groups.map((x) => x.id), [paid.id], 'the paid group is linked to its offer');
  const m2 = await a.must({ action: 'add-member', name: 'Nia New', email: 'nia@example.com' });
  await a.must({ action: 'grant-offer', member_id: m2.id, offer_id: s.offer.id });
  assert.equal((await one("SELECT COUNT(*) AS n FROM mem_group_members WHERE group_id=? AND member_id=? AND status='active'", [paid.id, m2.id])).n, 1, 'granted into the group');
  await a.must({ action: 'revoke-offer', member_id: m2.id, offer_id: s.offer.id });
  assert.equal((await one("SELECT COUNT(*) AS n FROM mem_group_members WHERE group_id=? AND member_id=? AND status='active'", [paid.id, m2.id])).n, 0, 'removed with the offer');
  // an unlock rule: members of an open group get a bonus offer at level 2
  const bonus = await a.must({ action: 'save-offer', title: 'Bonus', course_ids: [String(s.course.id)] });
  const open = await a.must({ action: 'save-group', title: 'Open club', access: 'open' });
  await a.must({ action: 'save-unlock', group_id: open.id, offer_id: bonus.id, min_level: '2' });
  assert.equal((await a.act({ action: 'save-unlock', group_id: open.id, offer_id: bonus.id, min_level: '12' })).statusCode, 400);
  await a.must({ action: 'add-group-member', group_id: open.id, member_id: m2.id });
  const held = async () => Number((await one("SELECT COUNT(*) AS n FROM mem_access WHERE member_id=? AND offer_id=? AND status='active'", [m2.id, bonus.id])).n);
  assert.equal(await held(), 0, 'level 1 is not enough');
  await tx(async (db) => { await gc.awardPoints(db, a.scope, { groupId: open.id, memberId: m2.id, points: 6, reason: 'bonus', refKind: 'x', refId: 7 }); });
  assert.equal(await held(), 1, 'level 2 opened the bonus offer');
  assert.equal((await one("SELECT source FROM mem_access WHERE member_id=? AND offer_id=?", [m2.id, bonus.id])).source, 'unlock');
});

// ------------------------------------------------------------------------------------------------ isolation
test('another workspace can never read or change this workspace\'s courses, members, groups or credentials', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const s = await setup(a);
  const g = await a.must({ action: 'save-group', title: 'Private to A', access: 'open' });
  // staff of B asking for A's ids
  assert.equal((await b.b.get(b.b ? `/crm/memberships?format=json&project=${b.projectId}&tab=courses&course=${s.course.id}` : '')).json().extra.editor, undefined);
  assert.equal((await b.b.get(`/crm/memberships?format=json&project=${b.projectId}&tab=members&member=${s.m.id}`)).json().extra.member, undefined);
  assert.equal((await b.b.get(`/crm/memberships?format=json&project=${b.projectId}&tab=communities&group=${g.id}`)).json().extra.admin, undefined);
  for (const payload of [
    { action: 'save-lesson', course_id: s.course.id, category_id: s.cat.id, title: 'x' }, { action: 'set-course-status', course_id: s.course.id, status: 'archived' }, { action: 'grant-offer', member_id: s.m.id, offer_id: s.offer.id },
    { action: 'make-link', member_id: s.m.id }, { action: 'revoke-links', member_id: s.m.id }, { action: 'set-member-status', member_id: s.m.id, status: 'blocked' }, { action: 'add-group-member', group_id: g.id, member_id: s.m.id },
    { action: 'save-channel', group_id: g.id, name: 'x' }, { action: 'save-quiz', lesson_id: s.l2.id, questions: '[]' }, { action: 'issue-certificate', member_id: s.m.id, course_id: s.course.id },
    { action: 'grade-submission', submission_id: 1, status: 'passed' }, { action: 'move-item', kind: 'lesson', id: s.l1.id, dir: 'up' },
  ]) { const r = await b.act(payload); assert.ok([400, 403, 404].includes(r.statusCode), `${payload.action} -> ${r.statusCode}`); assert.notEqual(r.statusCode, 200, payload.action); }
  // an offer in B cannot name A's course or A's price
  assert.equal((await b.act({ action: 'save-offer', title: 'Steal', course_ids: [String(s.course.id)] })).statusCode, 404);
  // A's data is untouched
  assert.equal((await one('SELECT status FROM mem_courses WHERE id=?', [s.course.id])).status, 'published');
  assert.equal((await one('SELECT status FROM mem_members WHERE id=?', [s.m.id])).status, 'active');
  // the same project id space: B's member link opens only B's portal data
  const bm = await b.must({ action: 'add-member', name: 'Bea B', email: 'bea@example.com' });
  const bl = await b.must({ action: 'make-link', member_id: bm.id });
  const v = visitor();
  const home = (await v.get(J(P(bl.token)))).json();
  assert.deepEqual(home.courses, []); assert.deepEqual(home.credentials, []);
  assert.equal((await v.get(J(P(bl.token, `/course/${s.course.id}`)))).statusCode, 404);
  assert.equal((await v.get(J(P(bl.token, `/lesson/${s.l1.id}`)))).statusCode, 404);
  assert.equal((await v.post(J(P(bl.token, `/lesson/${s.l1.id}/complete`)), {})).statusCode, 404);
  assert.equal((await v.get(J(P(bl.token, `/group/${g.id}`)))).statusCode, 404);
  assert.equal((await v.post(J(P(bl.token, `/group/${g.id}/join`)), {})).statusCode, 404);
  // and the same workspace, another member: Lee's certificate is not Bea's, even in the same project
  const a2 = await a.must({ action: 'add-member', name: 'Other Lee', email: 'otherlee@example.com' });
  const al2 = await a.must({ action: 'make-link', member_id: a2.id });
  assert.equal((await visitor().get(J(P(al2.token, `/course/${s.course.id}`)))).statusCode, 404, 'a member without the offer cannot open the course');
  const cred = await one("SELECT id FROM mem_credentials WHERE member_id=? LIMIT 1", [s.m.id]);
  assert.equal((await visitor().get(P(al2.token, `/credential/${cred.id}/certificate.pdf`))).statusCode, 404);
});

test('public portal paths need no staff login, reject bad input, and limit posting per link', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a);
  const raw = await app.inject({ method: 'GET', url: P(s.token) });
  assert.equal(raw.statusCode, 200, 'no cookie needed');
  assert.equal((await app.inject({ method: 'POST', url: P(s.token, `/lesson/${s.l1.id}/complete`), payload: {} })).statusCode, 403, 'a post without the CSRF token is refused');
  const v = visitor();
  assert.equal((await v.get(J(P(s.token, '/lesson/abc')))).statusCode, 404);
  assert.equal((await v.get(J(P(s.token, '/course/0')))).statusCode, 404);
  assert.equal((await v.get(J(P(s.token, '/course/99999999999999999999')))).statusCode, 404);
  assert.equal((await v.post(J(P(s.token, '/offer/9999/request')), {})).statusCode, 404);
  const { MEMBER_POSTS_PER_MIN } = await import('../src/routes/member-share.js');
  let last = 0;
  for (let i = 0; i < MEMBER_POSTS_PER_MIN + 5; i++) last = (await v.post(J(P(s.token, `/lesson/${s.l1.id}/complete`)), {})).statusCode;
  assert.equal(last, 429);
  assert.notEqual((await visitor().post(J(P('1'.repeat(32), `/lesson/${s.l1.id}/complete`)), {})).statusCode, 429, 'a random token opens no window');
});

test('the upsell card makes one task for the team, only for an offer the member\'s own course suggests', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a);
  const next = await a.must({ action: 'save-offer', title: 'Advanced course', course_ids: [] });
  await a.must({ action: 'save-course', id: s.course.id, title: 'Roof care basics', upsell_offer_id: next.id, certificate_template_id: s.tpl.id });
  const v = visitor();
  const home = (await v.get(J(P(s.token)))).json();
  assert.deepEqual(home.upsells.map((u) => u.id), [next.id]);
  assert.equal((await v.post(J(P(s.token, `/offer/${next.id}/request`)), {})).json().requested, true);
  assert.equal((await v.post(J(P(s.token, `/offer/${next.id}/request`)), {})).json().already, true);
  assert.equal((await one("SELECT COUNT(*) AS n FROM crm_tasks WHERE contact_id=? AND title='Wants: Advanced course'", [s.m.contact_id])).n, 1);
  const unrelated = await a.must({ action: 'save-offer', title: 'Unrelated', course_ids: [] });
  assert.equal((await v.post(J(P(s.token, `/offer/${unrelated.id}/request`)), {})).statusCode, 404);
});

test('a quiz result email is a draft that is never sent', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a);
  await a.must({ action: 'save-quiz', lesson_id: s.l2.id, title: 'Quick check', pass_pct: 60, email_learner: '1', questions: JSON.stringify([{ key: 'q1', type: 'choice', label: 'x', options: ['A', 'B'], correct: [0] }]) });
  await visitor().post(J(P(s.token, `/lesson/${s.l2.id}/quiz`)), { answers: { q1: 0 } });
  const m = await one("SELECT * FROM crm_messages WHERE workspace_id=? AND subject LIKE 'Your result:%'", [a.workspaceId]);
  assert.ok(m); assert.equal(m.direction, 'outbound'); assert.equal(m.status, 'blocked'); assert.equal(m.destination, 'lee@example.com');
  assert.ok(!(await one("SELECT 1 AS x FROM crm_messages WHERE status='sent' AND workspace_id=?", [a.workspaceId])));
});

test('portal notices: staff send one, the member sees it unread and marks it read; certificates and badges can be turned off', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await setup(a);
  await a.must({ action: 'send-notice', member_id: s.m.id, title: 'Class moved', body: 'Now on Friday' });
  const v = visitor();
  const home = (await v.get(J(P(s.token)))).json();
  assert.ok(home.notices.some((n) => n.title === 'Class moved' && n.unread));
  await v.post(J(P(s.token, '/notices/read')), {});
  assert.equal((await v.get(J(P(s.token)))).json().unread, 0);
  assert.equal((await a.act({ action: 'send-notice', title: 'x' })).statusCode, 400, 'needs an audience');
  const cert = await a.must({ action: 'issue-certificate', member_id: s.m.id, course_id: s.course.id });
  assert.equal(cert.existed, false);
  assert.equal((await a.must({ action: 'issue-certificate', member_id: s.m.id, course_id: s.course.id })).existed, true, 'no duplicate');
  await a.must({ action: 'revoke-credential', credential_id: cert.id });
  assert.equal((await v.get(J(`/share/verify/${cert.code}`))).statusCode, 404, 'a turned-off certificate no longer checks out');
  assert.equal((await v.get(P(s.token, `/credential/${cert.id}/certificate.pdf`))).statusCode, 404);
});
