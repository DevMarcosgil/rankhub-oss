// GHL parity wave 8 (W8.1), pass 3, against a real database. Four rows, each behind its own flag (all default off):
//   S-244      offer drafts: a draft is saved, listed by status and can never be granted (CRM_MEMBERSHIP_OFFER_DRAFTS)
//   D-A4-117   offer access window: a grant starts on a date and ends after a number of days (CRM_MEMBERSHIP_ACCESS_WINDOW)
//   GHL-209    a teacher-marked assignment that passes issues its own certificate (CRM_MEMBERSHIP_ASSIGNMENT_CERT)
//   D-A4-106   course tags: staff tag courses, the learner filters their courses by tag (CRM_MEMBERSHIP_COURSE_TAGS)
// Nothing here is emailed. Every name is invented.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';
import { dbAvailable, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const { config } = await import('../src/config.js');
const members = await import('../src/memberships/members.js');
const courses = await import('../src/memberships/courses.js');
const access = await import('../src/memberships/access.js');
const portal = await import('../src/memberships/portal.js');
const { tagList, LIVE_GRANT } = await import('../src/memberships/util.js');

const FLAGS = { offerDrafts: config.crm.membershipOfferDrafts, window: config.crm.membershipAccessWindow, cert: config.crm.membershipAssignmentCertificate, tags: config.crm.membershipCourseTags };
const setFlags = (on) => { config.crm.membershipOfferDrafts = on; config.crm.membershipAccessWindow = on; config.crm.membershipAssignmentCertificate = on; config.crm.membershipCourseTags = on; };

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => {
  config.crm.membershipOfferDrafts = FLAGS.offerDrafts; config.crm.membershipAccessWindow = FLAGS.window;
  config.crm.membershipAssignmentCertificate = FLAGS.cert; config.crm.membershipCourseTags = FLAGS.tags;
  await app?.close(); await closePool();
});
let wipe = null;
async function fastReset() {
  if (!wipe) {
    const rows = await q('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()');
    wipe = rows.map((r) => r.t || r.TABLE_NAME).filter((t) => !['schema_migrations', 'schema_migration_runs'].includes(t)).map((t) => `DELETE FROM \`${t}\``).join(';');
  }
  const c = await mysql.createConnection({ uri: process.env.DATABASE_URL, multipleStatements: true });
  try { await c.query(wipe); } finally { await c.end(); }
}
beforeEach(async () => { await fastReset(); resetRateLimits(); setFlags(true); });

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
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, act, must, read };
}
// A published course with one text lesson, an offer of it, and the named members granted the offer.
async function course(a, { title = 'Roof care basics', who = [], offerExtra = {} } = {}) {
  const c = await a.must({ action: 'save-course', title });
  const cat = await a.must({ action: 'save-category', course_id: c.id, title: 'Start here' });
  const lesson = await a.must({ action: 'save-lesson', course_id: c.id, category_id: cat.id, title: 'Lesson 1', kind: 'text', body: 'Words.' });
  await a.must({ action: 'set-course-status', course_id: c.id, status: 'published' });
  const offer = await a.must({ action: 'save-offer', title: `${title} offer`, course_ids: [String(c.id)], ...offerExtra });
  const ids = [];
  for (const name of who) {
    const m = await a.must({ action: 'add-member', name, email: `${name.toLowerCase().replace(/\s+/g, '.')}@example.com` });
    await a.must({ action: 'grant-offer', member_id: m.id, offer_id: offer.id });
    ids.push(m.id);
  }
  return { course: c, cat, lesson, offer, members: ids };
}
const member = (a, id) => members.readMember(a.scope, id);
// A member's own login link, opened as a browser would.
async function portalFor(a, memberId) {
  const link = await a.must({ action: 'make-link', member_id: memberId });
  const p = createBrowser(app, {});
  return { token: link.token, get: (path) => p.get(`/share/member/${link.token}${path}`) };
}

// ---------- pure rules ----------
test('tag lists are lower-cased, de-duplicated, capped at ten and refuse odd characters', () => {
  assert.deepEqual(tagList(' English, english ,, Roofing & Repair '), ['english', 'roofing & repair']);
  assert.deepEqual(tagList(['Beginner']), ['beginner']);
  assert.deepEqual(tagList(''), []);
  assert.throws(() => tagList('#bad'), /must start with a letter or number/);
  assert.throws(() => tagList('a'.repeat(41)), /must start with a letter or number|too long|40/);
  assert.throws(() => tagList(Array.from({ length: 11 }, (_, i) => `t${i}`)), /up to 10 tags/);
  assert.match(LIVE_GRANT, /starts_at <= NOW\(3\)/);
  assert.match(LIVE_GRANT, /ends_at > NOW\(3\)/);
});

// ---------- S-244 offer drafts ----------
test('a draft offer is saved, listed by status, and can never be granted', async () => {
  const a = await tenant('owner-draft@example.com');
  const c = await course(a, { who: ['Lee Learner'] });
  const draft = await a.must({ action: 'save-offer', title: 'Spring draft', course_ids: [String(c.course.id)], status: 'draft' });
  const lee = await member(a, c.members[0]);
  const refused = await a.act({ action: 'grant-offer', member_id: lee.id, offer_id: draft.id });
  assert.ok(refused.statusCode >= 400, refused.body);
  assert.match(refused.body, /still a draft/);
  const drafts = (await a.read('&tab=offers&status=draft')).extra.offers;
  assert.deepEqual(drafts.map((o) => o.title), ['Spring draft']);
  assert.equal((await a.read('&tab=offers&status=active')).extra.offers.length, 1, 'the active offer is listed alone under active');
  assert.equal((await a.read('&tab=offers')).extra.offers.length, 2, 'no filter lists both');
  const html = await a.b.get(`/crm/memberships?project=${a.projectId}&tab=offers&status=draft`);
  assert.match(html.body, /Spring draft/);
});

test('with the draft flag off, a draft cannot be saved, the filter is ignored, and an old draft stays ungrantable', async () => {
  const a = await tenant('owner-draft-off@example.com');
  const c = await course(a, { who: ['Lee Learner'] });
  setFlags(true);
  const draft = await a.must({ action: 'save-offer', title: 'Old draft', course_ids: [String(c.course.id)], status: 'draft' });
  setFlags(false);
  const r = await a.act({ action: 'save-offer', title: 'New draft', status: 'draft' });
  assert.equal(r.statusCode, 400, r.body);
  assert.match(r.body, /Status must be one of active, archived/);
  assert.equal((await a.read('&tab=offers&status=draft')).extra.offers.length, 2, 'the filter does nothing with the flag off');
  const lee = await member(a, c.members[0]);
  const refused = await a.act({ action: 'grant-offer', member_id: lee.id, offer_id: draft.id });
  assert.ok(refused.statusCode >= 400, 'a restriction already set stays in force');
});

// ---------- D-A4-117 access window ----------
test('a grant ends after the offer\'s access length, and the member loses the course when it lapses; a new grant renews it', async () => {
  const a = await tenant('owner-window@example.com');
  const c = await course(a, { offerExtra: { access_days: 30 } });
  const m = await a.must({ action: 'add-member', name: 'Lee Learner', email: 'lee.window@example.com' });
  await a.must({ action: 'grant-offer', member_id: m.id, offer_id: c.offer.id });
  const row = await one('SELECT ends_at, starts_at, (ends_at > NOW(3) + INTERVAL 29 DAY AND ends_at < NOW(3) + INTERVAL 31 DAY) AS near FROM mem_access WHERE member_id=? AND offer_id=?', [m.id, c.offer.id]);
  assert.equal(Number(row.near), 1, 'the end is about 30 days out');
  assert.equal(row.starts_at, null, 'no start date: open from the grant');
  const p = await portalFor(a, m.id);
  assert.equal((await p.get(`/course/${c.course.id}?format=json`)).statusCode, 200);
  await q('UPDATE mem_access SET ends_at = NOW(3) - INTERVAL 1 DAY WHERE member_id=? AND offer_id=?', [m.id, c.offer.id]);
  const lapsed = await p.get(`/course/${c.course.id}?format=json`);
  assert.equal(lapsed.statusCode, 404, 'a lapsed grant opens nothing');
  assert.equal((await a.read('&tab=offers')).extra.offers[0].holders, 0, 'a lapsed grant is not counted as a holder');
  const renewed = await a.must({ action: 'grant-offer', member_id: m.id, offer_id: c.offer.id });
  assert.equal(renewed.granted, true, 'a lapsed grant is renewed by granting again');
  assert.equal((await p.get(`/course/${c.course.id}?format=json`)).statusCode, 200);
});

test('an offer that opens on a later date gives no access until that day', async () => {
  const a = await tenant('owner-opens@example.com');
  const c = await course(a, { offerExtra: { opens_on: '2099-06-01' } });
  const m = await a.must({ action: 'add-member', name: 'Pat Pupil', email: 'pat.opens@example.com' });
  await a.must({ action: 'grant-offer', member_id: m.id, offer_id: c.offer.id });
  const row = await one("SELECT DATE_FORMAT(starts_at, '%Y-%m-%d') AS day, ends_at FROM mem_access WHERE member_id=? AND offer_id=?", [m.id, c.offer.id]);
  assert.equal(row.day, '2099-06-01');
  assert.equal(row.ends_at, null);
  const p = await portalFor(a, m.id);
  assert.equal((await p.get(`/course/${c.course.id}?format=json`)).statusCode, 404);
  const home = await p.get('?format=json');
  assert.equal(home.json().courses.length, 0, 'the course is not on the home page yet');
});

test('a window already set keeps applying when the window flag is later turned off', async () => {
  const a = await tenant('owner-window-off@example.com');
  const c = await course(a, { offerExtra: { access_days: 10 } });
  const m = await a.must({ action: 'add-member', name: 'Lee Learner', email: 'lee.off@example.com' });
  await a.must({ action: 'grant-offer', member_id: m.id, offer_id: c.offer.id });
  setFlags(false);
  const p = await portalFor(a, m.id);
  assert.equal((await p.get(`/course/${c.course.id}?format=json`)).statusCode, 200);
  await q('UPDATE mem_access SET ends_at = NOW(3) - INTERVAL 1 DAY WHERE member_id=? AND offer_id=?', [m.id, c.offer.id]);
  assert.equal((await p.get(`/course/${c.course.id}?format=json`)).statusCode, 404, 'the lapsed grant stays closed with the flag off');
  const r = await a.act({ action: 'save-offer', id: c.offer.id, title: 'Renamed offer', course_ids: [String(c.course.id)] });
  assert.equal(r.statusCode, 200, r.body);
  const kept = await one('SELECT access_days FROM mem_offers WHERE id=?', [c.offer.id]);
  assert.equal(Number(kept.access_days), 10, 'saving with the flag off does not clear the window');
});

// ---------- GHL-209 assignment certificate ----------
test('a teacher-marked assignment that passes issues its own certificate; a failed one does not', async () => {
  const a = await tenant('owner-assign@example.com');
  const c = await course(a, { who: ['Lee Learner', 'Pat Pupil'] });
  const tpl = await a.must({ action: 'save-template', name: 'Assignment design', heading: 'Assignment passed' });
  const asg = await a.must({ action: 'save-lesson', course_id: c.course.id, category_id: c.cat.id, title: 'Write a plan', kind: 'assignment', certificate_template_id: String(tpl.id) });
  const lee = await member(a, c.members[0]); const pat = await member(a, c.members[1]);
  const s1 = await courses.submitAssignment(a.scope, lee, asg.id, 'My plan');
  const s2 = await courses.submitAssignment(a.scope, pat, asg.id, 'My plan too');
  await a.must({ action: 'grade-submission', submission_id: s1.id, status: 'passed' });
  await a.must({ action: 'grade-submission', submission_id: s2.id, status: 'failed', feedback: 'Try again' });
  const certs = await q('SELECT member_id, lesson_id, template_id, title FROM mem_credentials WHERE lesson_id IS NOT NULL AND workspace_id=?', [a.workspaceId]);
  assert.equal(certs.length, 1, 'only the passed answer earns a certificate');
  assert.deepEqual([Number(certs[0].member_id), Number(certs[0].lesson_id), Number(certs[0].template_id), certs[0].title],
    [c.members[0], asg.id, tpl.id, 'Write a plan']);
});

test('one assignment does not block another assignment\'s certificate for the same learner', async () => {
  const a = await tenant('owner-assign-two@example.com');
  const c = await course(a, { who: ['Lee Learner'] });
  const tpl = await a.must({ action: 'save-template', name: 'Assignment design' });
  const one1 = await a.must({ action: 'save-lesson', course_id: c.course.id, category_id: c.cat.id, title: 'First task', kind: 'assignment', certificate_template_id: String(tpl.id) });
  const two = await a.must({ action: 'save-lesson', course_id: c.course.id, category_id: c.cat.id, title: 'Second task', kind: 'assignment', certificate_template_id: String(tpl.id) });
  const lee = await member(a, c.members[0]);
  for (const l of [one1, two]) {
    const s = await courses.submitAssignment(a.scope, lee, l.id, 'Done');
    await a.must({ action: 'grade-submission', submission_id: s.id, status: 'passed' });
  }
  const n = await one('SELECT COUNT(*) AS n FROM mem_credentials WHERE member_id=? AND lesson_id IS NOT NULL', [lee.id]);
  assert.equal(Number(n.n), 2);
});

test('with the assignment-certificate flag off, the design is not saved and nothing is issued', async () => {
  const a = await tenant('owner-assign-off@example.com');
  const c = await course(a, { who: ['Lee Learner'] });
  const tpl = await a.must({ action: 'save-template', name: 'Assignment design' });
  setFlags(false);
  const asg = await a.must({ action: 'save-lesson', course_id: c.course.id, category_id: c.cat.id, title: 'Write a plan', kind: 'assignment', certificate_template_id: String(tpl.id) });
  const row = await one('SELECT certificate_template_id FROM mem_lessons WHERE id=?', [asg.id]);
  assert.equal(row.certificate_template_id, null, 'the flag off drops the design field');
  const lee = await member(a, c.members[0]);
  const s = await courses.submitAssignment(a.scope, lee, asg.id, 'Done');
  await a.must({ action: 'grade-submission', submission_id: s.id, status: 'passed' });
  assert.equal((await one('SELECT COUNT(*) AS n FROM mem_credentials WHERE lesson_id IS NOT NULL'))?.n, 0);
});

// ---------- D-A4-106 course tags ----------
test('staff tag a course (replacing the set) and the course list filters by tag', async () => {
  const a = await tenant('owner-tags@example.com');
  const spanish = await course(a, { title: 'Spanish for crews' });
  const roofing = await course(a, { title: 'Roof care basics' });
  const set = await a.must({ action: 'save-course-tags', course_id: spanish.course.id, tags: 'Spanish, Beginner, beginner' });
  assert.deepEqual(set.tags, ['spanish', 'beginner']);
  await a.must({ action: 'save-course-tags', course_id: roofing.course.id, tags: 'advanced' });
  await a.must({ action: 'save-course-tags', course_id: spanish.course.id, tags: 'spanish' });
  const only = (await a.read('&tab=courses&tag=spanish')).extra.courses;
  assert.deepEqual(only.map((r) => r.title), ['Spanish for crews']);
  assert.deepEqual(only[0].tags, ['spanish'], 'the old tag was replaced');
  const bad = await a.act({ action: 'save-course-tags', course_id: roofing.course.id, tags: '#nope' });
  assert.equal(bad.statusCode, 400, bad.body);
});

test('a learner filters their own courses by tag; an unknown tag is ignored and shows everything they hold', async () => {
  const a = await tenant('owner-learner-tags@example.com');
  const es = await course(a, { title: 'Spanish for crews', who: ['Lee Learner'] });
  const roof = await course(a, { title: 'Roof care basics' });
  const lee = await member(a, es.members[0]);
  await a.must({ action: 'grant-offer', member_id: lee.id, offer_id: roof.offer.id });
  await a.must({ action: 'save-course-tags', course_id: es.course.id, tags: 'spanish' });
  await a.must({ action: 'save-course-tags', course_id: roof.course.id, tags: 'roofing' });
  const p = await portalFor(a, lee.id);
  const all = (await p.get('?format=json')).json();
  assert.deepEqual(all.tags, ['roofing', 'spanish'], 'the chips come from the learner\'s own courses');
  assert.equal(all.courses.length, 2);
  const narrow = (await p.get('?format=json&tag=spanish')).json();
  assert.deepEqual(narrow.courses.map((c) => c.title), ['Spanish for crews']);
  assert.equal(narrow.tag, 'spanish');
  const junk = (await p.get('?format=json&tag=nonsense')).json();
  assert.equal(junk.courses.length, 2);
  assert.equal(junk.tag, '');
  const html = await p.get('?tag=spanish');
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Filter courses by tag/);
});

test('with the tag flag off, tags cannot be saved and no tag keys appear anywhere', async () => {
  const a = await tenant('owner-tags-off@example.com');
  const c = await course(a, { who: ['Lee Learner'] });
  setFlags(false);
  const refused = await a.act({ action: 'save-course-tags', course_id: c.course.id, tags: 'spanish' });
  assert.equal(refused.statusCode, 403, refused.body);
  assert.equal(Object.hasOwn((await a.read('&tab=courses')).extra.courses[0], 'tags'), false);
  const p = await portalFor(a, c.members[0]);
  assert.equal(Object.hasOwn((await p.get('?format=json')).json(), 'tags'), false);
  assert.equal(Object.hasOwn((await p.get('?format=json')).json(), 'tag'), false);
});

// ---------- the new controls are shown only with their flags ----------
test('the new staff fields appear only with their own flags on', async () => {
  const a = await tenant('owner-ui@example.com');
  const c = await course(a, { who: [] });
  setFlags(false);
  const off = (await a.b.get(`/crm/memberships?project=${a.projectId}&tab=offers`)).body;
  assert.doesNotMatch(off, /name="access_days"|name="opens_on"|value="draft"/);
  const offCourse = (await a.b.get(`/crm/memberships?project=${a.projectId}&tab=courses&course=${c.course.id}`)).body;
  assert.doesNotMatch(offCourse, /name="tags"/);
  setFlags(true);
  const on = (await a.b.get(`/crm/memberships?project=${a.projectId}&tab=offers`)).body;
  assert.match(on, /name="access_days"/);
  assert.match(on, /value="draft"/);
  const onCourse = (await a.b.get(`/crm/memberships?project=${a.projectId}&tab=courses&course=${c.course.id}`)).body;
  assert.match(onCourse, /name="tags"/);
});

// ---------- tenant isolation on every new write and read ----------
test('another workspace or project can never tag, window, draft, or certify with this workspace\'s records', async () => {
  const a = await tenant('owner-iso-a@example.com');
  const other = await tenant('owner-iso-b@example.com');
  const c = await course(a, { who: ['Lee Learner'] });
  const tpl = await a.must({ action: 'save-template', name: 'Mine' });
  // another workspace: tags, a grant of this offer, and a template reference
  const t1 = await other.act({ action: 'save-course-tags', course_id: c.course.id, tags: 'hijack' });
  assert.ok(t1.statusCode >= 400, t1.body);
  const t2 = await other.act({ action: 'grant-offer', member_id: c.members[0], offer_id: c.offer.id });
  assert.ok(t2.statusCode >= 400, t2.body);
  const t3 = await other.act({ action: 'save-lesson', course_id: c.course.id, category_id: c.cat.id, title: 'Cross', kind: 'assignment', certificate_template_id: String(tpl.id) });
  assert.ok(t3.statusCode >= 400, t3.body);
  // another project in the same workspace
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second brand', 'second.example']);
  const same = await a.b.post(`/crm/memberships?format=json&project=${p2.insertId}`, { action: 'save-course-tags', course_id: c.course.id, tags: 'hijack' });
  assert.ok(same.statusCode >= 400, same.body);
  const grant2 = await a.b.post(`/crm/memberships?format=json&project=${p2.insertId}`, { action: 'grant-offer', member_id: c.members[0], offer_id: c.offer.id });
  assert.ok(grant2.statusCode >= 400, grant2.body);
  const tagsLeft = await q('SELECT COUNT(*) AS n FROM mem_course_tags WHERE tag=?', ['hijack']);
  assert.equal(Number(tagsLeft[0].n), 0);
  // the learner's grant and tags are untouched
  const grants = await q('SELECT COUNT(*) AS n FROM mem_access WHERE offer_id=? AND status=?', [c.offer.id, 'active']);
  assert.equal(Number(grants[0].n), 1);
  // an offer window set in this workspace is not visible from the other
  const list = (await other.read('&tab=offers')).extra.offers;
  assert.ok(!list.some((o) => o.id === c.offer.id), 'the other workspace does not list this offer');
});

// ---------- reviewer additions ----------
test('flags off: a grant with no window (every grant made before migration 423) opens, counts, lists and revokes exactly as before', async () => {
  const a = await tenant('owner-null-window@example.com');
  const c = await course(a, { who: ['Lee Learner'] });
  setFlags(false);
  const row = await one('SELECT starts_at, ends_at FROM mem_access WHERE member_id=? AND offer_id=?', [c.members[0], c.offer.id]);
  assert.equal(row.starts_at, null); assert.equal(row.ends_at, null);
  const p = await portalFor(a, c.members[0]);
  assert.equal((await p.get(`/course/${c.course.id}?format=json`)).statusCode, 200, 'course page');
  const home = (await p.get('?format=json')).json();
  assert.deepEqual(home.courses.map((x) => x.id), [c.course.id], 'portal home lists the held course');
  assert.equal('tags' in home.courses[0], false, 'no tag key with the flag off');
  const offers = (await a.read('&tab=offers')).extra.offers;
  assert.equal(offers[0].holders, 1, 'holder count');
  assert.equal(Number((await a.read('&tab=members')).extra.memberList[0].grants), 1, 'member grants count');
  assert.equal((await access.listOffers(a.scope)).length, 1);
  const again = await a.must({ action: 'grant-offer', member_id: c.members[0], offer_id: c.offer.id });
  assert.equal(again.granted, false, 'a live grant is left alone');
  const rev = await a.must({ action: 'revoke-offer', member_id: c.members[0], offer_id: c.offer.id });
  assert.equal(rev.revoked, true);
  assert.equal((await p.get(`/course/${c.course.id}?format=json`)).statusCode, 404, 'revoked: closed');
});

test('a draft offer saved with no status after the draft flag is turned off stays a draft', async () => {
  const a = await tenant('owner-draft-keep@example.com');
  const c = await course(a, { who: ['Lee Learner'] });
  const draft = await a.must({ action: 'save-offer', title: 'Hold me', course_ids: [String(c.course.id)], status: 'draft' });
  setFlags(false);
  await a.must({ action: 'save-offer', id: draft.id, title: 'Hold me, renamed', course_ids: [String(c.course.id)] });
  const row = await one('SELECT status FROM mem_offers WHERE id=? AND workspace_id=?', [draft.id, a.workspaceId]);
  assert.equal(row.status, 'draft');
  const refused = await a.act({ action: 'grant-offer', member_id: c.members[0], offer_id: draft.id });
  assert.ok(refused.statusCode >= 400, 'still cannot be granted');
});

test('a paid group closes when its offer is revoked even if another offer of the group has a lapsed grant', async () => {
  const a = await tenant('owner-lapsed-group@example.com');
  const c = await course(a, { who: ['Lee Learner'] });
  const paid = await a.must({ action: 'save-group', title: 'Paid club', access: 'paid', offer_id: c.offer.id });
  const other = await a.must({ action: 'save-offer', title: 'Second way in', course_ids: [String(c.course.id)], group_ids: [String(paid.id)] });
  const m = c.members[0];
  await a.must({ action: 'grant-offer', member_id: m, offer_id: other.id });
  await a.must({ action: 'join-group', member_id: m, group_id: paid.id }).catch(() => null);
  await q("INSERT IGNORE INTO mem_group_members (workspace_id, project_id, group_id, member_id, status) VALUES (?,?,?,?, 'active')", [a.workspaceId, a.projectId, paid.id, m]);
  await q('UPDATE mem_access SET ends_at = NOW(3) - INTERVAL 1 DAY WHERE member_id=? AND offer_id=?', [m, other.id]);
  await a.must({ action: 'revoke-offer', member_id: m, offer_id: c.offer.id });
  const left = await one("SELECT COUNT(*) AS n FROM mem_group_members WHERE group_id=? AND member_id=? AND status='active'", [paid.id, m]);
  assert.equal(Number(left.n), 0, 'a lapsed grant does not keep the member in the paid group');
});

test('grading one answer twice issues one certificate; an assignment certificate never blocks the workflow course certificate', async () => {
  const a = await tenant('owner-grade-twice@example.com');
  const c = await course(a, { who: ['Lee Learner'] });
  const tpl = await a.must({ action: 'save-template', name: 'Assignment design' });
  const asg = await a.must({ action: 'save-lesson', course_id: c.course.id, category_id: c.cat.id, title: 'Write a plan', kind: 'assignment', certificate_template_id: String(tpl.id) });
  const lee = await member(a, c.members[0]);
  const s = await courses.submitAssignment(a.scope, lee, asg.id, 'My plan');
  const both = await Promise.all([a.act({ action: 'grade-submission', submission_id: s.id, status: 'passed' }), a.act({ action: 'grade-submission', submission_id: s.id, status: 'passed' })]);
  assert.deepEqual(both.map((r) => r.statusCode).sort(), [200, 409], 'the second grading is refused');
  const n = await one('SELECT COUNT(*) AS n FROM mem_credentials WHERE member_id=? AND lesson_id IS NOT NULL AND workspace_id=?', [lee.id, a.workspaceId]);
  assert.equal(Number(n.n), 1, 'one assignment certificate');
  // The workflow Issue Certificate step looks for an earlier COURSE certificate; the assignment one is not it.
  const mem = await import('../src/memberships/workflow.js');
  const wfm = await import('../src/crm/store.js');
  const contact = { id: lee.contact_id, name: 'Lee Learner' };
  assert.ok(contact.id, 'the member has a contact');
  const was = config.crm.workflowIssueCertificate; config.crm.workflowIssueCertificate = true;
  try {
    const out = await wfm.tx((db) => mem.runMembershipAction(db, a.scope, { id: 1, seq: 0, workspace_id: a.workspaceId, project_id: a.projectId, workflow_id: 5, contact_id: contact.id, context: '{}' }, { id: 'c1', type: 'issue_certificate', config: { course_id: c.course.id } }, contact));
    assert.equal(out.outcome, 'ok', out.detail);
  } finally { config.crm.workflowIssueCertificate = was; }
  const course1 = await one('SELECT COUNT(*) AS n FROM mem_credentials WHERE member_id=? AND lesson_id IS NULL AND course_id=? AND workspace_id=?', [lee.id, c.course.id, a.workspaceId]);
  assert.equal(Number(course1.n), 1, 'the course certificate was issued');
});
