// GHL parity wave 8 (W8.1), courses against a real database: course, lesson, assessment and member reports, the course dashboard,
// the issued-credentials CSV, a certificate on passing a quiz, copying a course, and announcements to course members.
// Every number below is worked out by hand from the rows the test creates. Every name is invented. Nothing is emailed.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';
import { dbAvailable, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const members = await import('../src/memberships/members.js');
const courses = await import('../src/memberships/courses.js');
const reports = await import('../src/memberships/reports.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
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
async function tenant(email, projectName = 'Brand') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, projectName, `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const act = (payload) => b.post(url('memberships'), payload);
  const must = async (payload) => { const r = await act(payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const read = async (extra = '') => { const r = await b.get(url('memberships', extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const csv = async (table, tab = 'reports') => {
    const r = await b.get(`/crm/memberships?format=csv&project=${projectId}&tab=${tab}&table=${table}`);
    assert.equal(r.statusCode, 200, r.body);
    assert.match(r.headers['content-type'], /text\/csv/);
    return r.body;
  };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, act, must, read, csv };
}
// A published course with one text lesson, offered to the given members; returns the ids.
async function course(a, { title = 'Roof care basics', members: who = [], lessons = 1 } = {}) {
  const c = await a.must({ action: 'save-course', title });
  const cat = await a.must({ action: 'save-category', course_id: c.id, title: 'Start here' });
  const ls = [];
  for (let i = 0; i < lessons; i++) ls.push(await a.must({ action: 'save-lesson', course_id: c.id, category_id: cat.id, title: `Lesson ${i + 1}`, kind: 'text', body: 'Words.' }));
  await a.must({ action: 'set-course-status', course_id: c.id, status: 'published' });
  const offer = await a.must({ action: 'save-offer', title: `${title} offer`, course_ids: [String(c.id)] });
  const ids = [];
  for (const name of who) {
    const m = await a.must({ action: 'add-member', name, email: `${name.toLowerCase().replace(/\s+/g, '.')}@example.com` });
    await a.must({ action: 'grant-offer', member_id: m.id, offer_id: offer.id });
    ids.push(m.id);
  }
  return { course: c, cat, lessons: ls, offer, members: ids };
}
const member = async (a, id) => members.readMember(a.scope, id);

test('course progress counts learners, started and finished per course, and only this project', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await course(a, { members: ['Lee Learner', 'Pat Pupil'] });
  const other = await course(a, { title: 'Second project course', members: [] });
  await courses.completeLesson(a.scope, await member(a, c.members[0]), c.lessons[0].id);
  const rows = (await a.read('&tab=reports')).extra.reports.courses;
  const mine = rows.find((r) => r.id === c.course.id);
  assert.deepEqual({ learners: mine.learners, started: mine.started, not_started: mine.not_started, finished: mine.finished, finished_pct: mine.finished_pct },
    { learners: 2, started: 1, not_started: 1, finished: 1, finished_pct: 50 });
  assert.ok(rows.some((r) => r.id === other.course.id), 'the other course is listed too');
  // another project in the same workspace must not see these rows
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second brand', 'second.example']);
  const r2 = await a.b.get(`/crm/memberships?format=json&project=${p2.insertId}&tab=reports`);
  assert.equal(r2.statusCode, 200, r2.body);
  assert.equal(r2.json().extra.reports.courses.length, 0, 'project two has no courses of its own');
});

test('lesson progress counts starts and completions per published lesson', async () => {
  const a = await tenant('owner-lesson@example.com');
  const c = await course(a, { members: ['Lee Learner', 'Pat Pupil'], lessons: 2 });
  await courses.openLesson(a.scope, await member(a, c.members[0]), c.lessons[0].id);
  await courses.completeLesson(a.scope, await member(a, c.members[0]), c.lessons[0].id);
  await courses.openLesson(a.scope, await member(a, c.members[1]), c.lessons[0].id);
  const rows = await reports.lessonProgressRows(a.scope, { courseId: c.course.id });
  const first = rows.find((r) => r.id === c.lessons[0].id);
  const second = rows.find((r) => r.id === c.lessons[1].id);
  assert.deepEqual([first.started, first.completed], [2, 1]);
  assert.deepEqual([second.started, second.completed], [0, 0]);
});

test('assessment results give learners, passers, pass rate and average score per quiz', async () => {
  const a = await tenant('owner-quiz@example.com');
  const c = await course(a, { members: ['Lee Learner', 'Pat Pupil'] });
  const quizLesson = await a.must({ action: 'save-lesson', course_id: c.course.id, category_id: c.cat.id, title: 'Check', kind: 'quiz' });
  await a.must({ action: 'save-quiz', lesson_id: quizLesson.id, title: 'Quick check', pass_pct: 60, questions: JSON.stringify([
    { key: 'q1', type: 'choice', label: 'Pick the first', options: ['A', 'B'], correct: [0], points: 1 },
    { key: 'q2', type: 'truefalse', label: 'True?', correct: [0], points: 1 }]) });
  const lee = await member(a, c.members[0]); const pat = await member(a, c.members[1]);
  const pass = await courses.submitQuiz(a.scope, lee, quizLesson.id, { q1: 0, q2: 0 });
  const fail = await courses.submitQuiz(a.scope, pat, quizLesson.id, { q1: 1, q2: 1 });
  assert.equal(pass.passed, true); assert.equal(fail.passed, false);
  const z = (await reports.quizRows(a.scope)).find((r) => r.title === 'Quick check');
  assert.deepEqual({ attempts: z.attempts, takers: z.takers, passers: z.passers, pass_rate: z.pass_rate, avg_score: z.avg_score, course: z.course },
    { attempts: 2, takers: 2, passers: 1, pass_rate: 50, avg_score: 50, course: 'Roof care basics' });
});

test('member activity shows logins, lessons, courses finished and active offers for each member', async () => {
  const a = await tenant('owner-member@example.com');
  const c = await course(a, { members: ['Lee Learner'] });
  await courses.completeLesson(a.scope, await member(a, c.members[0]), c.lessons[0].id);
  const row = (await reports.memberRows(a.scope)).find((r) => r.name === 'Lee Learner');
  assert.deepEqual({ lessons_done: row.lessons_done, courses_done: row.courses_done, active_offers: row.active_offers, logins: row.logins, last_login_at: row.last_login_at },
    { lessons_done: 1, courses_done: 1, active_offers: 1, logins: 0, last_login_at: '' });
});

test('the course dashboard ranks courses and gives the progress funnel for the project', async () => {
  const a = await tenant('owner-dash@example.com');
  const c = await course(a, { title: 'Alpha course', members: ['Lee Learner', 'Pat Pupil'] });
  await course(a, { title: 'Beta course', members: [] });
  await courses.completeLesson(a.scope, await member(a, c.members[0]), c.lessons[0].id);
  const d = await reports.courseDashboard(a.scope);
  assert.equal(d.top_courses[0].title, 'Alpha course', 'the course with more finished learners comes first');
  assert.deepEqual(d.funnel, { granted: 2, started: 1, finished: 1, started_pct: 50, finished_pct: 50 });
});

test('issued certificates download as CSV, a turned-off one shows as revoked, and a notice carries its title', async () => {
  const a = await tenant('owner-csv@example.com');
  const c = await course(a, { members: ['Lee Learner'] });
  const issued = await a.must({ action: 'issue-certificate', member_id: c.members[0], course_id: c.course.id });
  const lines = (await a.csv(4)).trim().split('\r\n');
  assert.equal(lines[0], 'Code,Kind,Title,Member,Source,Issued,Status');
  assert.equal(lines.length, 2);
  assert.match(lines[1], new RegExp(`^${issued.code},certificate,Roof care basics,Lee Learner,staff,`));
  assert.ok(lines[1].endsWith(',valid'));
  const note = await q('SELECT title FROM mem_notifications WHERE member_id=? ORDER BY id DESC LIMIT 1', [c.members[0]]);
  assert.equal(note[0].title, 'Certificate issued: Roof care basics', 'the notice has its title (it was "undefined" before this change)');
  await a.must({ action: 'revoke-credential', credential_id: issued.id });
  assert.ok((await a.csv(4)).trim().split('\r\n')[1].endsWith(',revoked'));
});

test('a certificate on passing a quiz is issued per quiz, and a failed attempt issues nothing', async () => {
  const a = await tenant('owner-cert@example.com');
  const tpl = await a.must({ action: 'save-template', name: 'Quiz design', heading: 'Quiz certificate' });
  const c = await course(a, { members: ['Lee Learner', 'Pat Pupil'] });
  const q1 = await a.must({ action: 'save-lesson', course_id: c.course.id, category_id: c.cat.id, title: 'Check one', kind: 'quiz' });
  const q2 = await a.must({ action: 'save-lesson', course_id: c.course.id, category_id: c.cat.id, title: 'Check two', kind: 'quiz' });
  const qs = JSON.stringify([{ key: 'q1', type: 'truefalse', label: 'True?', correct: [0], points: 1 }]);
  await a.must({ action: 'save-quiz', lesson_id: q1.id, title: 'Check one', pass_pct: 50, certificate_template_id: tpl.id, questions: qs });
  await a.must({ action: 'save-quiz', lesson_id: q2.id, title: 'Check two', pass_pct: 50, certificate_template_id: tpl.id, questions: qs });
  const lee = await member(a, c.members[0]); const pat = await member(a, c.members[1]);
  await courses.submitQuiz(a.scope, lee, q1.id, { q1: 0 });
  await courses.submitQuiz(a.scope, lee, q2.id, { q1: 0 });
  await courses.submitQuiz(a.scope, pat, q1.id, { q1: 1 });
  const leeCerts = await q('SELECT quiz_id, template_id FROM mem_credentials WHERE member_id=? AND kind=? AND revoked_at IS NULL', [lee.id, 'certificate']);
  assert.equal(leeCerts.length, 2, 'one certificate for each quiz passed');
  assert.deepEqual(leeCerts.map((r) => Number(r.template_id)), [tpl.id, tpl.id]);
  const patCerts = await q('SELECT id FROM mem_credentials WHERE member_id=? AND kind=?', [pat.id, 'certificate']);
  assert.equal(patCerts.length, 0, 'a failed quiz issues no certificate');
  const readBack = await a.read(`&tab=courses&course=${c.course.id}`);
  assert.equal(readBack.extra.editor.categories[0].lessons.find((l) => l.id === q1.id).quiz_id != null, true);
});

test('copying a course keeps its sections, lessons and quizzes as a draft and copies no learners', async () => {
  const a = await tenant('owner-copy@example.com');
  const c = await course(a, { title: 'Original course', members: ['Lee Learner'] });
  const sub = await a.must({ action: 'save-category', course_id: c.course.id, parent_id: c.cat.id, title: 'Deep dive' });
  const quizLesson = await a.must({ action: 'save-lesson', course_id: c.course.id, category_id: sub.id, title: 'Check', kind: 'quiz' });
  await a.must({ action: 'save-quiz', lesson_id: quizLesson.id, title: 'Check', pass_pct: 60, questions: JSON.stringify([{ key: 'q1', type: 'truefalse', label: 'True?', correct: [0], points: 1 }]) });
  const copy = await a.must({ action: 'copy-course', course_id: c.course.id });
  assert.equal(copy.sections, 2); assert.equal(copy.lessons, 2); assert.equal(copy.quizzes, 1);
  const tree = await courses.readCourse(a.scope, copy.id);
  assert.equal(tree.course.title, 'Copy of Original course');
  assert.equal(tree.course.status, 'draft');
  const top = tree.categories.find((k) => k.parent_id == null);
  const child = tree.categories.find((k) => k.parent_id != null);
  assert.equal(child.parent_id, top.id, 'the sub-section points at the copied parent, not the original');
  assert.equal(child.lessons.length, 1);
  const copiedQuiz = await courses.quizOf(a.scope, child.lessons[0].id);
  assert.equal(copiedQuiz.questions.length, 1);
  const list = await courses.listCourses(a.scope);
  assert.equal(list.find((r) => r.id === copy.id).learners, 0, 'no learner is copied');
  assert.equal((await courses.listCourses(a.scope)).find((r) => r.id === c.course.id).learners, 1);
});

test('a course announcement reaches each member who can open the course, and nobody else', async () => {
  const a = await tenant('owner-ann@example.com');
  const c = await course(a, { title: 'Announced course', members: ['Lee Learner', 'Pat Pupil'] });
  await a.must({ action: 'add-member', name: 'Outsider Otto', email: 'otto@example.com' });
  const out = await a.must({ action: 'announce-course', course_id: c.course.id, title: 'New lesson is up', body: 'Have a look.' });
  assert.deepEqual(out, { portal_notices: 2, email_drafts: 0 });
  const rows = await q('SELECT m.display_name AS name, n.title, n.href FROM mem_notifications n JOIN mem_members m ON m.id=n.member_id WHERE n.workspace_id=? AND n.project_id=? AND n.title=? ORDER BY m.display_name',
    [a.workspaceId, a.projectId, 'New lesson is up']);
  assert.deepEqual(rows.map((r) => r.name), ['Lee Learner', 'Pat Pupil']);
  assert.equal(rows[0].href, `/course/${c.course.id}`);
  const sent = await q("SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=? AND project_id=? AND status='sent'", [a.workspaceId, a.projectId]);
  assert.equal(Number(sent[0].n), 0, 'nothing is sent');
});

test('reports and their CSV never show another workspace', async () => {
  const a = await tenant('owner-iso-a@example.com');
  const b = await tenant('owner-iso-b@example.com');
  const cb = await course(b, { title: 'Beta secret course', members: ['Bea Outsider'] });
  await courses.completeLesson(b.scope, await member(b, cb.members[0]), cb.lessons[0].id);
  await b.must({ action: 'issue-certificate', member_id: cb.members[0], course_id: cb.course.id });
  const ca = await course(a, { title: 'Alpha course', members: ['Al Member'] });
  const rep = (await a.read('&tab=reports')).extra.reports;
  assert.equal(rep.courses.length, 1);
  assert.equal(rep.courses[0].id, ca.course.id);
  assert.equal(rep.credentials, 0);
  const csvText = await a.csv(3) + await a.csv(4) + await a.csv(0);
  assert.ok(!csvText.includes('Bea Outsider') && !csvText.includes('Beta secret course'), 'workspace B names never reach workspace A');
  assert.ok(csvText.includes('Al Member'));
  const direct = await one('SELECT COUNT(*) AS n FROM mem_credentials WHERE workspace_id=?', [a.workspaceId]);
  assert.equal(Number(direct.n), 0);
});

test('a member outside the course cannot be announced to, and a course from another project is refused', async () => {
  const a = await tenant('owner-guard@example.com');
  const c = await course(a, { members: ['Lee Learner'] });
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Other brand', 'other.example']);
  const r = await a.b.post(`/crm/memberships?format=json&project=${p2.insertId}`, { action: 'announce-course', course_id: c.course.id, title: 'Hi' });
  assert.equal(r.statusCode, 404, r.body);
  const n = await q('SELECT COUNT(*) AS n FROM mem_notifications WHERE workspace_id=? AND title=?', [a.workspaceId, 'Hi']);
  assert.equal(Number(n[0].n), 0);
});
