// test/ghl-batch-p.db.test.js - GHL Batch P (43 portal + courses rows) against MariaDB. Every Batch P flag defaults
// off; tests turn flags on by writing config.crm directly, like the other flag suites. Nothing here sends: no provider
// is configured and every send-shaped path is asserted as a blocked draft (crm_messages status), never a queued send.
// Run one file at a time: TEST_DATABASE_URL=<test db> node --test test/ghl-batch-p.db.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { tx, createContact } = await import('../src/crm/store.js');
const courses = await import('../src/memberships/courses.js');
const members = await import('../src/memberships/members.js');
const access = await import('../src/memberships/access.js');
const community = await import('../src/memberships/community.js');
const portal = await import('../src/memberships/portal.js');
const reports = await import('../src/memberships/reports.js');
const memPush = await import('../src/memberships/push.js');
const memWf = await import('../src/memberships/workflow.js');
const welcome = await import('../src/memberships/welcome.js');
const domains = await import('../src/sites/domains.js');
const mergeW15 = await import('../src/crm/merge-w15.js');
const aff = await import('../src/crm/affiliates.js');
const calMod = await import('../src/crm/calendar.js');

const FLAGS = ['membershipLessonPages', 'membershipCourseImport', 'membershipCertStarters', 'membershipLessonCaptions',
  'membershipLessonAudio', 'membershipCourseFlow', 'membershipBadges', 'membershipCertLayout', 'membershipIssueEmail',
  'membershipReportsRevenue', 'membersPortalLogin', 'membersPortalDomain', 'membersPortalStrings', 'memberLoginToken',
  'membersPortalChat', 'membersPortalFiles', 'membersPortalBilling', 'membersPortalAccount', 'membersGroupLive',
  'membersPush', 'membersNotifyPrefs', 'membersNotifyAction', 'membersInvite', 'affiliateProductRates', 'affiliateTiers',
  'affiliateOutsideSite', 'affiliateTaxForms', 'affiliateBookingUtm', 'affiliateMedia', 'affiliateMoveOptions',
  'affiliateReferralAdmin', 'affiliateW85', 'membersPortalW84', 'membershipCourseTags'];
before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { for (const f of FLAGS) config.crm[f] = false; memPush.setMemberPushTransport(null); await closePool(); });
beforeEach(async () => { for (const f of FLAGS) config.crm[f] = false; await resetTables(); });
const on = (...fs) => { for (const f of fs) config.crm[f] = true; };

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = Number(p.insertId);
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId, role: 'owner' } };
}
const contact = (t, name, email = '') => tx((db) => createContact(db, t.scope, { name, email }));
const count = async (sql, args = []) => Number((await one(sql, args)).n);

// A published course with two text lessons and a member who holds it through an offer.
async function courseWithMember(t, { flow = false } = {}) {
  if (flow) on('membershipCourseFlow');
  const c = await courses.saveCourse(t.scope, { title: 'Roofing 101', ...(flow ? { auto_next: 1, in_order: 1 } : {}) });
  const cat = await courses.saveCategory(t.scope, { course_id: c.id, title: 'Start' });
  const l1 = await courses.saveLesson(t.scope, { course_id: c.id, category_id: cat.id, title: 'One', kind: 'text', body: 'first' });
  const l2 = await courses.saveLesson(t.scope, { course_id: c.id, category_id: cat.id, title: 'Two', kind: 'text', body: 'second' });
  await courses.setCourseStatus(t.scope, { course_id: c.id, status: 'published' });
  const offer = await access.saveOffer(t.scope, { title: 'All access', course_ids: [c.id] });
  const m = await members.addMember(t.scope, { name: 'Mia Member', email: `mia-${t.projectId}@example.com` });
  await tx((db) => access.grantOffer(db, t.scope, m.id, offer.id, { source: 'staff', welcome: false }));
  const member = await members.readMember(t.scope, m.id);
  return { course: c, cat, l1, l2, offer, member };
}

// ---------- the flags themselves ----------
test('all Batch P flags default off', async () => {
  for (const f of FLAGS) assert.equal(config.crm[f], false, `${f} must default off`);
});

// ---------- W8.1 courses ----------
test('GHL-214 page lessons: flag off refuses the kind; on, the site page is checked on save', async () => {
  const t = await tenant('page@example.com');
  const c = await courses.saveCourse(t.scope, { title: 'Pages' });
  const cat = await courses.saveCategory(t.scope, { course_id: c.id, title: 'S' });
  await assert.rejects(() => courses.saveLesson(t.scope, { course_id: c.id, category_id: cat.id, title: 'P', kind: 'page' }), /Lesson type/);
  on('membershipLessonPages');
  await assert.rejects(() => courses.saveLesson(t.scope, { course_id: c.id, category_id: cat.id, title: 'P', kind: 'page' }), /Choose the site page/);
  const site = await q('INSERT INTO site_sites (workspace_id, project_id, slug, name) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'main', 'Main']);
  const page = await q('INSERT INTO site_pages (workspace_id, project_id, site_id, slug, title) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, site.insertId, 'about', 'About']);
  await assert.rejects(() => courses.saveLesson(t.scope, { course_id: c.id, category_id: cat.id, title: 'P', kind: 'page', site_page_id: 999999 }), /Site page not found/);
  const l = await courses.saveLesson(t.scope, { course_id: c.id, category_id: cat.id, title: 'P', kind: 'page', site_page_id: Number(page.insertId) });
  const row = await one('SELECT site_page_id FROM mem_lessons WHERE id=?', [l.id]);
  assert.equal(Number(row.site_page_id), Number(page.insertId));
});

test('D-A4-107 audio lessons and thumbnails ride the same flag', async () => {
  const t = await tenant('audio@example.com');
  const c = await courses.saveCourse(t.scope, { title: 'Audio' });
  const cat = await courses.saveCategory(t.scope, { course_id: c.id, title: 'S' });
  await assert.rejects(() => courses.saveLesson(t.scope, { course_id: c.id, category_id: cat.id, title: 'A', kind: 'audio', media_url: 'https://cdn.example.com/a.mp3' }), /Lesson type/);
  on('membershipLessonAudio');
  const l = await courses.saveLesson(t.scope, { course_id: c.id, category_id: cat.id, title: 'A', kind: 'audio', media_url: 'https://cdn.example.com/a.mp3', thumbnail_url: 'https://cdn.example.com/t.png' });
  const row = await one('SELECT kind, thumbnail_url FROM mem_lessons WHERE id=?', [l.id]);
  assert.equal(row.kind, 'audio');
  assert.equal(row.thumbnail_url, 'https://cdn.example.com/t.png');
});

test('D-A4-102 captions: saved per language, checked as WebVTT, served back whole', async () => {
  const t = await tenant('caps@example.com');
  const { l1 } = await courseWithMember(t);
  const vtt = 'WEBVTT\n\n00:00.000 --> 00:02.000\nHello there\n';
  await assert.rejects(() => courses.saveCaptions(t.scope, { lesson_id: l1.id, captions: [{ language: 'en', vtt }] }), /not turned on/);
  on('membershipLessonCaptions');
  await assert.rejects(() => courses.saveCaptions(t.scope, { lesson_id: l1.id, captions: [{ language: 'en', vtt: 'not vtt' }] }), /WebVTT/);
  await courses.saveCaptions(t.scope, { lesson_id: l1.id, captions: [{ language: 'en', label: 'English', vtt }, { language: 'es', vtt }] });
  await assert.rejects(() => courses.saveCaptions(t.scope, { lesson_id: l1.id, captions: [{ language: 'en', vtt }, { language: 'EN', vtt }] }), /Two caption tracks/);
  const rows = await courses.listCaptions(t.scope, l1.id);
  assert.equal(rows.length, 2);
  const one1 = await courses.captionFor(t.scope, l1.id, rows[0].id);
  assert.match(one1.vtt, /Hello there/);
});

test('D-A4-108 course flow: in-order is enforced in the gate, auto-next names the next lesson', async () => {
  const t = await tenant('flow@example.com');
  const { l1, l2, member } = await courseWithMember(t, { flow: true });
  const g2 = await tx((db) => courses.gate(db, t.scope, member, l2.id));
  assert.equal(g2.orderBlocked, true);
  assert.equal(g2.open, false);
  await assert.rejects(() => courses.completeLesson(t.scope, member, l2.id), /Finish the lesson before this one first/);
  const done = await courses.completeLesson(t.scope, member, l1.id);
  assert.equal(done.completed, true);
  assert.equal(done.next_lesson_id, l2.id);
  const g2b = await tx((db) => courses.gate(db, t.scope, member, l2.id));
  assert.equal(g2b.open, true);
});

test('D-A4-108 with the flag off, a save never writes the flow settings', async () => {
  const t = await tenant('flowoff@example.com');
  const c = await courses.saveCourse(t.scope, { title: 'Plain', auto_next: 1, in_order: 1 });
  const row = await one('SELECT auto_next, in_order FROM mem_courses WHERE id=?', [c.id]);
  assert.equal(Number(row.auto_next), 0);
  assert.equal(Number(row.in_order), 0);
});

test('D-A4-111 badges: issued once per member and title; the workflow step and trigger follow the flag', async () => {
  const t = await tenant('badge@example.com');
  const { member } = await courseWithMember(t);
  on('membershipBadges');
  const first = await tx((db) => courses.issueBadgeByTitle(db, t.scope, member, { title: 'First Steps' }));
  assert.equal(first.existed, false);
  const again = await tx((db) => courses.issueBadgeByTitle(db, t.scope, member, { title: 'First Steps' }));
  assert.equal(again.existed, true);
  assert.equal(await count('SELECT COUNT(*) AS n FROM mem_credentials WHERE member_id=? AND kind=?', [member.id, 'badge']), 1);
  // the trigger flips live only with the flag on
  const trig = new Map([['badges_issued', { key: 'badges_issued', status: 'planned' }]]);
  config.crm.membershipBadges = false;
  memWf.activateCatalog(trig, new Map());
  assert.equal(trig.get('badges_issued').status, 'planned');
  config.crm.membershipBadges = true;
  memWf.activateCatalog(trig, new Map());
  assert.equal(trig.get('badges_issued').status, 'live');
  // the step: a member contact is issued; a second run is skipped; flag off the step is unknown (null)
  const run = { id: 1, project_id: t.projectId };
  const step = { id: 's1', type: 'issue_badge', config: { title: 'Helper' } };
  const cRow = await one('SELECT * FROM crm_contacts WHERE id=?', [member.contact_id]);
  const r1 = await tx((db) => memWf.runMembershipAction(db, t.scope, run, step, cRow, {}));
  assert.equal(r1.outcome, 'ok');
  const r2 = await tx((db) => memWf.runMembershipAction(db, t.scope, run, step, cRow, {}));
  assert.equal(r2.outcome, 'skipped');
  config.crm.membershipBadges = false;
  const r3 = await tx((db) => memWf.runMembershipAction(db, t.scope, run, step, cRow, {}));
  assert.equal(r3, null);
});

test('S-204 + D-A4-112 certificate starters and layouts: starter prefills, layout is checked and read back', async () => {
  const t = await tenant('cert@example.com');
  await assert.rejects(() => courses.saveTemplateFromStarter(t.scope, { starter: 'completion' }), /not turned on/);
  on('membershipCertStarters', 'membershipCertLayout');
  const tpl = await courses.saveTemplateFromStarter(t.scope, { starter: 'completion' });
  const row = await one('SELECT heading, body_text FROM mem_cert_templates WHERE id=?', [tpl.id]);
  assert.match(row.heading, /Certificate/);
  const layout = JSON.stringify({ boxes: [{ key: 'member', text: '{{member}}', x: 100, y: 200, size: 28, align: 'center' }], badge_shape: 'circle' });
  const t2 = await courses.saveTemplate(t.scope, { name: 'Framed', layout_json: layout, frame: 'double', signature_url: 'https://cdn.example.com/sig.png' });
  const row2 = await one('SELECT frame, signature_url FROM mem_cert_templates WHERE id=?', [t2.id]);
  assert.equal(row2.frame, 'double');
  assert.equal(row2.signature_url, 'https://cdn.example.com/sig.png');
  await assert.rejects(() => courses.saveTemplate(t.scope, { name: 'Bad', layout_json: JSON.stringify({ boxes: [{ key: 'member', text: 'X', x: 9000, y: 10 }] }) }), /./);
  // certificateText carries the layout for the PDF only with the flag on
  const { member } = await courseWithMember(t);
  const cred = await tx((db) => courses.issueCredential(db, t.scope, member, { kind: 'certificate', templateId: t2.id, title: 'Done' }));
  const credRow = await one('SELECT * FROM mem_credentials WHERE id=?', [cred.id]);
  const text = await tx((db) => courses.certificateText(db, t.scope, credRow));
  assert.equal(text.frame, 'double');
  assert.equal(text.layout.boxes.length, 1);
  config.crm.membershipCertLayout = false;
  const text2 = await tx((db) => courses.certificateText(db, t.scope, credRow));
  assert.equal(text2.layout, undefined);
});

test('D-A2-108 issue by email: finds or adds the member, issues, and the email lands as a blocked draft', async () => {
  const t = await tenant('issue@example.com');
  on('membershipCertStarters', 'membershipIssueEmail');
  const tpl = await courses.saveTemplateFromStarter(t.scope, { starter: 'training' });
  const out = await courses.issueByEmail(t.scope, { template_id: tpl.id, email: 'new.person@example.com', name: 'New Person' });
  assert.ok(out.credential_id);
  assert.equal(out.existed, false);
  assert.notEqual(out.email, 'queued', 'sending is off: the certificate email must not queue as a live send');
  const msgs = await q("SELECT status FROM crm_messages WHERE workspace_id=? AND project_id=? AND channel='email'", [t.workspaceId, t.projectId]);
  assert.ok(msgs.length >= 1, 'a message row exists');
  assert.ok(msgs.every((m) => m.status !== 'queued' && m.status !== 'sent'), 'no message is queued or sent');
  const again = await courses.issueByEmail(t.scope, { template_id: tpl.id, email: 'new.person@example.com' });
  assert.equal(again.existed, true);
});

test('S-234 + D-A4-119 revenue: offers and courses priced from paid order lines, refunds netted', async () => {
  const t = await tenant('rev@example.com');
  const prod = await q('INSERT INTO crm_products (workspace_id, project_id, name, price_cents) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'Course seat', 10000]);
  const price = await q('INSERT INTO crm_prices (workspace_id, project_id, product_id, label, amount_cents) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, prod.insertId, 'Seat', 10000]);
  const priceId = Number(price.insertId);
  const course = await courses.saveCourse(t.scope, { title: 'Paid course' });
  const offer = await access.saveOffer(t.scope, { title: 'Seat offer', price_id: priceId, course_ids: [course.id] });
  assert.ok(offer.id);
  const buyer = await contact(t, 'Buyer', 'buyer@example.com');
  let orderSeq = 0;
  const mkOrder = async (status, cents) => {
    const o = await q('INSERT INTO crm_orders (workspace_id, project_id, number, contact_id, status, request_key) VALUES (?,?,?,?,?,?)', [t.workspaceId, t.projectId, `O-${status}-${cents}-${++orderSeq}`, buyer.id, status, crypto.randomUUID()]);
    await q('INSERT INTO crm_order_lines (workspace_id, project_id, order_id, price_id, description, quantity_milli, unit_price_cents, line_total_cents) VALUES (?,?,?,?,?,?,?,?)',
      [t.workspaceId, t.projectId, o.insertId, priceId, 'Seat', 1000, cents, cents]);
  };
  await mkOrder('paid', 10000);
  await mkOrder('paid', 10000);
  await mkOrder('refunded', 5000);
  await mkOrder('pending', 7000);
  const rows = await reports.offerRevenueRows(t.scope);
  const mine = rows.find((r) => r.id === Number(offer.id));
  assert.deepEqual({ orders: mine.orders, gross: mine.gross_cents, refunds: mine.refund_cents, net: mine.net_cents, aov: mine.aov_cents },
    { orders: 2, gross: 20000, refunds: 5000, net: 15000, aov: 10000 });
  const byCourse = await reports.courseRevenueRows(t.scope);
  assert.equal(byCourse.length, 1);
  assert.equal(byCourse[0].net_cents, 15000);
  const off = await reports.buildReports(t.scope);
  assert.equal(off.dashboard.revenue, undefined);
  on('membershipReportsRevenue');
  const onRep = await reports.buildReports(t.scope);
  assert.equal(onRep.dashboard.revenue.length, 1);
  assert.equal(onRep.tables.length, off.tables.length + 2);
});

test('D-A4-106 course tags (already on main): the tag filter lists only tagged courses', async () => {
  const t = await tenant('tags@example.com');
  on('membershipCourseTags');
  const a = await courses.saveCourse(t.scope, { title: 'Tagged' });
  await courses.saveCourse(t.scope, { title: 'Untagged' });
  await courses.saveCourseTags(t.scope, { course_id: a.id, tags: 'safety, roofing' });
  const tagged = await courses.listCourses(t.scope, { tag: 'safety' });
  assert.deepEqual(tagged.map((c) => c.title), ['Tagged']);
  assert.equal((await courses.listCourses(t.scope)).length, 2);
});

test('GHL-216 import: a JSON course lands with its lessons and an api import-log row', async () => {
  const t = await tenant('import@example.com');
  const doc = { title: 'Imported', categories: [{ title: 'Part 1', lessons: [{ title: 'L1', kind: 'text', body: 'x' }, { title: 'L2', kind: 'video', media_url: 'https://cdn.example.com/v.mp4' }] }] };
  const out = await courses.importCourse(t.scope, { json: JSON.stringify(doc), source: 'api' });
  assert.equal(out.lessons, 2);
  const log = await one('SELECT source, lessons FROM mem_import_log WHERE course_id=?', [out.course_id]);
  assert.equal(log.source, 'api');
  assert.equal(Number(log.lessons), 2);
  await assert.rejects(() => courses.importCourse(t.scope, { json: '{"nope":1}' }), /categories/);
});

// ---------- W8.4 portal ----------
test('S-082 invites: any member can be invited; the counts separate invited, joined and never-opened', async () => {
  const t = await tenant('invite@example.com');
  const m = await members.addMember(t.scope, { name: 'Invy', email: 'invy@example.com' });
  await assert.rejects(() => members.sendInvite(t.scope, { member_id: m.id }), /not turned on/);
  on('membersInvite');
  const r = await members.sendInvite(t.scope, { member_id: m.id });
  assert.ok(r.sent || r.drafted, 'the invite went through the guarded path (drafted while sending is off)');
  const row = await one('SELECT invited_at FROM mem_members WHERE id=?', [m.id]);
  assert.ok(row.invited_at, 'invited_at stamped');
  const counts = await members.memberCounts(t.scope);
  assert.deepEqual(counts, { total: 1, invited: 1, joined: 0, never_opened: 1 });
});

test('GHL-226 + S-091 sign-in page: a link is minted only for a member, and the method switch can stop it', async () => {
  const t = await tenant('login@example.com');
  const m = await members.addMember(t.scope, { name: 'Linky', email: 'linky@example.com' });
  const links = () => count('SELECT COUNT(*) AS n FROM mem_member_links WHERE member_id=?', [m.id]);
  assert.deepEqual(await members.requestSignInLink(t.scope, 'linky@example.com'), { ok: true });
  assert.equal(await links(), 0, 'flag off: nothing minted');
  on('membersPortalLogin');
  await members.requestSignInLink(t.scope, 'nobody@example.com');
  assert.equal(await links(), 0, 'a non-member email mints nothing and the answer stays generic');
  await members.requestSignInLink(t.scope, 'linky@example.com');
  assert.equal(await links(), 1);
  on('membersPortalW84');
  await members.saveSettings(t.scope, { signin_email: 0 });
  await members.requestSignInLink(t.scope, 'linky@example.com');
  assert.equal(await links(), 1, 'the sign-in method switch stops emailed links');
});

test('S-086 portal domain: only a verified domain can be assigned, and portal links are built on it', async () => {
  const t = await tenant('domain@example.com');
  const d = await q('INSERT INTO site_domains (workspace_id, project_id, domain, kind, source, verify_token, status) VALUES (?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, 'members.example.com', 'custom', 'manual', 'tok123', 'pending']);
  await assert.rejects(() => domains.assignPortalDomain(t.scope, { domain_id: Number(d.insertId), portal: true }), /not turned on/);
  on('membersPortalDomain');
  await assert.rejects(() => domains.assignPortalDomain(t.scope, { domain_id: Number(d.insertId), portal: true }), /Verify the domain first/);
  await q("UPDATE site_domains SET status='verified' WHERE id=?", [d.insertId]);
  await domains.assignPortalDomain(t.scope, { domain_id: Number(d.insertId), portal: true });
  const got = await domains.portalDomainForProject(t.scope);
  assert.equal(got, 'members.example.com');
  const base = await tx((db) => welcome.portalBase(db, t.scope));
  assert.equal(base, 'https://members.example.com');
  config.crm.membersPortalDomain = false;
  const baseOff = await tx((db) => welcome.portalBase(db, t.scope));
  assert.equal(baseOff, config.appUrl);
});

test('D-A4-118 merge token: the login link resolves only with the flag on, a token in the text and an active member', async () => {
  const t = await tenant('merge@example.com');
  const m = await members.addMember(t.scope, { name: 'Tok', email: 'tok@example.com' });
  const tmpl = 'Sign in: {{member.login_link}}';
  const off = await mergeW15.loadMergeContext(t.scope, m.contact_id, { template: tmpl });
  assert.equal(off.member.login_link, undefined);
  on('memberLoginToken');
  const ctx = await mergeW15.loadMergeContext(t.scope, m.contact_id, { template: tmpl });
  assert.match(ctx.member.login_link, /\/share\/member\//);
  assert.equal(ctx.member.name, 'Tok');
  const noToken = await mergeW15.loadMergeContext(t.scope, m.contact_id, { template: 'no token here' });
  assert.equal(noToken.member.login_link, undefined, 'no token in the text, no link minted');
  const stranger = await contact(t, 'Stranger', 'stranger@example.com');
  const ctx2 = await mergeW15.loadMergeContext(t.scope, stranger.id, { template: tmpl });
  assert.equal(ctx2.member.login_link, undefined, 'a contact who is not a member gets no link');
});

test('D-A4-142 chat widget: the portal picks the widget named in settings, flag off means none', async () => {
  const t = await tenant('chat@example.com');
  const w = await q('INSERT INTO crm_webchat_widgets (workspace_id, project_id, name, token, active, allowed_origins) VALUES (?,?,?,?,1,?)', [t.workspaceId, t.projectId, 'Help', 'widgettoken123', '']);
  on('membersPortalW84');
  await members.saveSettings(t.scope, { chat_widget_id: Number(w.insertId) });
  const st = await members.settings(t.scope);
  assert.equal(await members.portalChatWidget(t.scope, st), null, 'flag off: no widget');
  on('membersPortalChat');
  const got = await members.portalChatWidget(t.scope, st);
  assert.equal(got.token, 'widgettoken123');
});

test('GHL-225 group live: start notices the members, end clears it, flag off refuses', async () => {
  const t = await tenant('live@example.com');
  const g = await community.saveGroup(t.scope, { title: 'Crew', access: 'open' });
  const m = await members.addMember(t.scope, { name: 'Gus', email: 'gus@example.com' });
  await community.addMemberToGroup(t.scope, { group_id: g.id, member_id: m.id });
  const noticesBefore = await count('SELECT COUNT(*) AS n FROM mem_notifications WHERE member_id=?', [m.id]);
  await assert.rejects(() => community.startLive(t.scope, { group_id: g.id, meeting_url: 'https://zoom.us/j/123' }), /not turned on/);
  on('membersGroupLive');
  const live = await community.startLive(t.scope, { group_id: g.id, title: 'Weekly', meeting_url: 'https://zoom.us/j/123' });
  assert.equal(live.meeting_url, 'https://zoom.us/j/123');
  assert.equal(live.noticed, 1);
  const now = await community.liveForGroup(t.scope, g.id);
  assert.equal(now.title, 'Weekly');
  assert.equal(await count('SELECT COUNT(*) AS n FROM mem_notifications WHERE member_id=?', [m.id]), noticesBefore + 1, 'starting the session adds exactly one notice');
  await community.endLive(t.scope, { group_id: g.id });
  assert.equal(await community.liveForGroup(t.scope, g.id), null);
  await assert.rejects(() => community.endLive(t.scope, { group_id: g.id }), /No live session/);
});

test('GHL-230 push: subscribe, deliver through the transport, a gone device is dropped', async () => {
  const t = await tenant('push@example.com');
  const m = await members.addMember(t.scope, { name: 'Pia', email: 'pia@example.com' });
  const member = await members.readMember(t.scope, m.id);
  await assert.rejects(() => memPush.subscribePush(t.scope, member, { endpoint: 'https://push.example.com/x', p256dh: 'k', auth: 'a' }), /not turned on/);
  on('membersPush');
  await memPush.subscribePush(t.scope, member, { endpoint: 'https://push.example.com/x', p256dh: 'k', auth: 'a' });
  assert.equal((await memPush.pushDevices(t.scope, m.id)).length, 1);
  memPush.setMemberPushTransport(async () => ({ statusCode: 201 }));
  const sent = await memPush.deliverMemberPush({ workspaceId: t.workspaceId, projectId: t.projectId, member_id: m.id, title: 'Hi', body: '', href: '' });
  assert.deepEqual(sent, { sent: 1, gone: 0 });
  memPush.setMemberPushTransport(async () => ({ statusCode: 410 }));
  const gone = await memPush.deliverMemberPush({ workspaceId: t.workspaceId, projectId: t.projectId, member_id: m.id, title: 'Hi', body: '', href: '' });
  assert.deepEqual(gone, { sent: 0, gone: 1 });
  assert.equal((await memPush.pushDevices(t.scope, m.id)).length, 0);
  // a notice queues one push job for a subscribed member
  await memPush.subscribePush(t.scope, member, { endpoint: 'https://push.example.com/y', p256dh: 'k', auth: 'a' });
  await tx((db) => members.notify(db, t.scope, m.id, { title: 'News', kind: 'general' }));
  assert.equal(await count("SELECT COUNT(*) AS n FROM jobs WHERE workspace_id=? AND type='member-push/deliver'", [t.workspaceId]), 1);
  await memPush.unsubscribePush(t.scope, member, { endpoint: 'https://push.example.com/y' });
  assert.equal((await memPush.pushDevices(t.scope, m.id)).length, 0);
  memPush.setMemberPushTransport(null);
});

test('D-A4-146 prefs: email follows only the kinds the member switched on, through the guarded path', async () => {
  const t = await tenant('prefs@example.com');
  const m = await members.addMember(t.scope, { name: 'Pam', email: 'pam@example.com' });
  await assert.rejects(() => members.savePrefs(t.scope, m.id, { email_course: '1' }), /not turned on/);
  on('membersNotifyPrefs');
  await members.savePrefs(t.scope, m.id, { email_course: '1' });
  const prefs = await members.getPrefs(t.scope, m.id);
  assert.equal(prefs.email.course, true);
  assert.equal(prefs.email.quiz, false);
  const before = await count('SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=?', [t.workspaceId]);
  await tx((db) => members.notify(db, t.scope, m.id, { title: 'New lesson', kind: 'course' }));
  await tx((db) => members.notify(db, t.scope, m.id, { title: 'Quiz time', kind: 'quiz' }));
  const after = await count('SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=?', [t.workspaceId]);
  assert.equal(after - before, 1, 'only the switched-on kind produced an email row');
  const row = await one('SELECT status FROM crm_messages WHERE workspace_id=? ORDER BY id DESC LIMIT 1', [t.workspaceId]);
  assert.notEqual(row.status, 'queued', 'sending is off: the notice email is a blocked draft, not a send');
});

test('D-A4-147 notify member step: members get the notice, non-members are skipped, flag off is unknown', async () => {
  const t = await tenant('notify@example.com');
  const m = await members.addMember(t.scope, { name: 'Ned', email: 'ned@example.com' });
  const stranger = await contact(t, 'Outsider', 'out@example.com');
  const run = { id: 1, project_id: t.projectId };
  const step = { id: 's1', type: 'notify_member', config: { title: 'Hello there' } };
  const cRow = await one('SELECT * FROM crm_contacts WHERE id=?', [m.contact_id]);
  const sRow = await one('SELECT * FROM crm_contacts WHERE id=?', [stranger.id]);
  assert.equal(await tx((db) => memWf.runMembershipAction(db, t.scope, run, step, cRow, {})), null, 'flag off: the step is not offered');
  on('membersNotifyAction');
  const r1 = await tx((db) => memWf.runMembershipAction(db, t.scope, run, step, cRow, {}));
  assert.equal(r1.outcome, 'ok');
  assert.equal(await count('SELECT COUNT(*) AS n FROM mem_notifications WHERE member_id=?', [m.id]), 1);
  const r2 = await tx((db) => memWf.runMembershipAction(db, t.scope, run, step, sRow, {}));
  assert.equal(r2.outcome, 'skipped');
});

test('D-A4-143 files: sharing is one-way visible, member uploads come back to staff', async () => {
  const t = await tenant('files@example.com');
  const m = await members.addMember(t.scope, { name: 'Fay', email: 'fay@example.com' });
  const member = await members.readMember(t.scope, m.id);
  const f = await q('INSERT INTO crm_contact_files (workspace_id, project_id, contact_id, filename, mime, bytes, sha256, storage_key) VALUES (?,?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, m.contact_id, 'plan.pdf', 'application/pdf', 10, 'a'.repeat(64), 'k/plan.pdf']);
  const fileId = Number(f.insertId);
  assert.equal((await members.memberFiles(t.scope, member)).length, 0, 'unshared files stay staff-only');
  await assert.rejects(() => members.setFileShared(t.scope, { file_id: fileId, shared: 1 }), /not turned on/);
  on('membersPortalFiles');
  await members.setFileShared(t.scope, { file_id: fileId, shared: 1 });
  const seen = await members.memberFiles(t.scope, member);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].filename, 'plan.pdf');
  assert.equal(await count('SELECT COUNT(*) AS n FROM mem_notifications WHERE member_id=?', [m.id]), 1, 'the member is noticed');
  await members.recordMemberUpload(t.scope, member, { filename: 'photo.jpg', mime: 'image/jpeg', bytes: 5, sha256: 'b'.repeat(64), storageKey: 'k/photo.jpg' });
  const staff = await members.contactFiles(t.scope, m.contact_id);
  assert.equal(staff.length, 2);
  assert.equal(staff.filter((x) => Number(x.member_upload) === 1).length, 1);
  // a member row with no contact cannot upload (the staff notice needs the contact)
  const orphan = await q('INSERT INTO mem_members (workspace_id, project_id, contact_id, display_name, email) VALUES (?,?,NULL,?,?)', [t.workspaceId, t.projectId, 'Orphan', 'orphan@example.com']);
  await assert.rejects(() => members.recordMemberUpload(t.scope, { id: Number(orphan.insertId) }, { filename: 'x.jpg', mime: 'image/jpeg', bytes: 1, sha256: 'c'.repeat(64), storageKey: 'k/x.jpg' }), /not linked to a contact/);
});

test('D-A4-144 billing + GHL-728 account + GHL-730 booking link', async () => {
  const t = await tenant('billing@example.com');
  const m = await members.addMember(t.scope, { name: 'Bill', email: 'bill@example.com' });
  const member = await members.readMember(t.scope, m.id);
  const doc = await q('INSERT INTO crm_documents (workspace_id, project_id, contact_id, kind, number, status, total_cents, public_token) VALUES (?,?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, m.contact_id, 'invoice', 'INV-9', 'paid', 4200, 'tokdoc123']);
  assert.ok(doc.insertId);
  const sub = await q('INSERT INTO crm_pay_subscriptions (workspace_id, project_id, contact_id, provider, description, amount_cents, status, interval_unit, interval_count, idem_key) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, m.contact_id, 'manual', 'Care plan', 9900, 'active', 'month', 1, `sub-${t.projectId}-1`]);
  const calMade = await calMod.createCalendar(t.scope, { name: 'Visits', duration_minutes: 30, active: 1, timezone: 'America/New_York' });
  const calRow = await one('SELECT id, token FROM crm_calendars WHERE id=?', [calMade.id]);
  const ctx = { scope: t.scope, member, settings: { booking_calendar_id: Number(calRow.id) }, link: null, actor: member };
  const bill = await portal.billingView(ctx);
  assert.equal(bill.documents.length, 1);
  assert.match(bill.documents[0].url, /\/d\/tokdoc123$/);
  assert.equal(bill.subscriptions.length, 1);
  const r1 = await portal.requestCancelSubscription(ctx, Number(sub.insertId));
  assert.equal(r1.requested, true);
  const subRow = await one('SELECT status FROM crm_pay_subscriptions WHERE id=?', [sub.insertId]);
  assert.equal(subRow.status, 'active', 'a cancel request never touches the subscription itself');
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_tasks WHERE contact_id=? AND completed_at IS NULL', [m.contact_id]), 1);
  const r2 = await portal.requestCancelSubscription(ctx, Number(sub.insertId));
  assert.equal(r2.already, true, 'a second request does not stack a second task');
  const link = await portal.bookingLink(ctx);
  assert.match(link, new RegExp(`/b/${calRow.token}\\?`));
  assert.match(link, /name=Bill/);
  assert.match(link, /email=bill%40example\.com/);
  const acct = await portal.accountView(ctx);
  assert.equal(acct.name, 'Bill');
  await portal.updateDisplayName(ctx, 'Bill Junior');
  assert.equal((await members.readMember(t.scope, m.id)).display_name, 'Bill Junior');
});

// ---------- W8.5 affiliates ----------
async function affSetup(t, { percent = 10, tier = null } = {}) {
  on('affiliateW85');
  const camp = await aff.saveCampaign(t.scope, { name: 'Referrals', event: 'sale', commission_kind: 'percent', percent, recurring: 1, cookie_days: 30, net_days: 0, landing_url: 'https://example.com/land', ...(tier != null ? { tier_percent: tier } : {}) });
  const a = await aff.addAffiliate(t.scope, { name: 'Andy Affiliate', email: `andy-${t.projectId}@example.com`, campaign_id: camp.id });
  return { camp, a };
}
async function referred(t, campId, affId, email) {
  const cust = await contact(t, 'Customer', email);
  await aff.recordLead(t.scope, { affiliate_id: affId, contact_id: cust.id, campaign_id: campId });
  return cust;
}
async function invoice(t, contactId, lines) {
  const total = lines.reduce((s, l) => s + l.total, 0);
  const doc = await q('INSERT INTO crm_documents (workspace_id, project_id, contact_id, kind, number, status, total_cents, public_token) VALUES (?,?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, contactId, 'invoice', `INV-${contactId}-${total}`, 'paid', total, `tok${contactId}${total}`]);
  let pos = 0;
  for (const l of lines) {
    await q('INSERT INTO crm_document_lines (workspace_id, project_id, document_id, position, product_id, price_id, description, quantity_milli, unit_price_cents, line_total_cents) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [t.workspaceId, t.projectId, doc.insertId, pos++, l.product_id ?? null, l.price_id ?? null, 'Line', l.qty ?? 1000, l.total, l.total]);
  }
  return { id: Number(doc.insertId), contact_id: contactId };
}
const pay = (t, doc, paymentId, amountCents) => tx((db) => aff.creditSaleForPayment(db, t.scope, doc, { paymentId, amountCents }));
const commissionsOf = (affiliateId) => q('SELECT * FROM crm_aff_commissions WHERE affiliate_id=? ORDER BY id', [affiliateId]);

test('D-A5-070 product rates: a payment is priced line by line, pro-rated on a part payment', async () => {
  const t = await tenant('prod@example.com');
  const { camp, a } = await affSetup(t);
  on('affiliateProductRates');
  const pa = await q('INSERT INTO crm_products (workspace_id, project_id, name, price_cents) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'Shingles', 10000]);
  const pb = await q('INSERT INTO crm_products (workspace_id, project_id, name, price_cents) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'Labour', 5000]);
  await aff.saveProductRate(t.scope, { campaign_id: camp.id, product_id: Number(pa.insertId), rate_kind: 'percent', percent: 20 });
  const rates = await aff.listProductRates(t.scope, camp.id);
  assert.equal(rates.length, 1);
  assert.equal(rates[0].percent_bp, 2000);
  // full payment: A pays 20% of 10000 = 2000, B pays the campaign 10% of 5000 = 500
  const c1 = await referred(t, camp.id, a.id, 'c1@example.com');
  const doc1 = await invoice(t, c1.id, [{ product_id: Number(pa.insertId), total: 10000 }, { product_id: Number(pb.insertId), total: 5000 }]);
  const made1 = await pay(t, doc1, 101, 15000);
  assert.equal(made1.length, 1);
  assert.equal(Number((await commissionsOf(a.id))[0].amount_cents), 2500);
  // part payment of half the invoice: half the commission
  const c2 = await referred(t, camp.id, a.id, 'c2@example.com');
  const doc2 = await invoice(t, c2.id, [{ product_id: Number(pa.insertId), total: 10000 }, { product_id: Number(pb.insertId), total: 5000 }]);
  await pay(t, doc2, 102, 7500);
  const rows = await commissionsOf(a.id);
  assert.equal(Number(rows[1].amount_cents), 1250);
  // flag off: the same invoice prices the old way, on the whole payment
  config.crm.affiliateProductRates = false;
  const c3 = await referred(t, camp.id, a.id, 'c3@example.com');
  const doc3 = await invoice(t, c3.id, [{ product_id: Number(pa.insertId), total: 10000 }]);
  await pay(t, doc3, 103, 10000);
  const rows3 = await commissionsOf(a.id);
  assert.equal(Number(rows3[2].amount_cents), 1000);
});

test('D-A5-073 a per-affiliate product override beats the campaign product rate', async () => {
  const t = await tenant('override@example.com');
  const { camp, a } = await affSetup(t);
  on('affiliateProductRates');
  const pa = await q('INSERT INTO crm_products (workspace_id, project_id, name, price_cents) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'Shingles', 10000]);
  await aff.saveProductRate(t.scope, { campaign_id: camp.id, product_id: Number(pa.insertId), rate_kind: 'percent', percent: 20 });
  await aff.saveProductOverride(t.scope, { campaign_id: camp.id, affiliate_id: a.id, product_id: Number(pa.insertId), rate_kind: 'percent', percent: 50 });
  const ovs = await aff.listProductOverrides(t.scope, camp.id, a.id);
  assert.equal(ovs.length, 1);
  assert.equal(ovs[0].percent_bp, 5000);
  const c1 = await referred(t, camp.id, a.id, 'ov1@example.com');
  const doc = await invoice(t, c1.id, [{ product_id: Number(pa.insertId), total: 10000 }]);
  await pay(t, doc, 201, 10000);
  assert.equal(Number((await commissionsOf(a.id))[0].amount_cents), 5000);
  await aff.deleteProductOverride(t.scope, ovs[0].id);
  assert.equal((await aff.listProductOverrides(t.scope, camp.id, a.id)).length, 0);
});

test('D-A5-071 tiers: the parent earns the tier rate on the sub commission; an own tier rate wins; loops refused', async () => {
  const t = await tenant('tier@example.com');
  on('affiliateTiers');
  const { camp, a: sub } = await affSetup(t, { tier: 10 });
  const campRow = await one('SELECT tier_percent_bp FROM crm_aff_campaigns WHERE id=?', [camp.id]);
  assert.equal(Number(campRow.tier_percent_bp), 1000);
  const parent = await aff.addAffiliate(t.scope, { name: 'Pat Parent', email: 'pat@example.com', campaign_id: camp.id });
  await aff.setAffiliateParent(t.scope, { affiliate_id: sub.id, parent_affiliate_id: parent.id });
  await assert.rejects(() => aff.setAffiliateParent(t.scope, { affiliate_id: parent.id, parent_affiliate_id: sub.id }), /loop/);
  const c1 = await referred(t, camp.id, sub.id, 'tc1@example.com');
  const doc1 = await invoice(t, c1.id, [{ product_id: null, total: 10000 }]);
  await pay(t, doc1, 301, 10000);
  const subRows = await commissionsOf(sub.id);
  assert.equal(Number(subRows[0].amount_cents), 1000);
  const parentRows = await commissionsOf(parent.id);
  assert.equal(parentRows.length, 1);
  assert.equal(Number(parentRows[0].amount_cents), 100, '10% of the sub commission of 1000');
  assert.equal(Number(parentRows[0].tier_of), Number(subRows[0].id));
  // the sub's own tier rate (20%) beats the campaign's for the next sale
  await aff.setEnrollmentTierRate(t.scope, { affiliate_id: sub.id, campaign_id: camp.id, tier_percent: 20 });
  const c2 = await referred(t, camp.id, sub.id, 'tc2@example.com');
  const doc2 = await invoice(t, c2.id, [{ product_id: null, total: 10000 }]);
  await pay(t, doc2, 302, 10000);
  const parentRows2 = await commissionsOf(parent.id);
  assert.equal(Number(parentRows2[1].amount_cents), 200);
});

test('D-A5-071 sub-affiliate sign-up from the parent link starts pending, under the parent', async () => {
  const t = await tenant('subsignup@example.com');
  const { a: parent } = await affSetup(t);
  await assert.rejects(() => aff.subSignup(parent.code, { name: 'Sub', email: 'sub@example.com' }), /not turned on/);
  on('affiliateTiers');
  const r = await aff.subSignup(parent.code, { name: 'Sub One', email: 'sub@example.com' });
  assert.deepEqual(r, { signed_up: true, status: 'pending' });
  const row = await one('SELECT a.status, a.parent_affiliate_id FROM crm_affiliates a JOIN crm_contacts c ON c.id=a.contact_id WHERE c.email=?', ['sub@example.com']);
  assert.equal(row.status, 'pending');
  assert.equal(Number(row.parent_affiliate_id), Number(parent.id));
});

test('GHL-315 referral admin: stop blocks new commissions only, move-all moves the book', async () => {
  const t = await tenant('refadmin@example.com');
  const { camp, a } = await affSetup(t);
  on('affiliateReferralAdmin');
  const other = await aff.addAffiliate(t.scope, { name: 'Ollie Other', email: 'ollie@example.com', campaign_id: camp.id });
  const c1 = await referred(t, camp.id, a.id, 'ra1@example.com');
  const doc1 = await invoice(t, c1.id, [{ product_id: null, total: 10000 }]);
  await aff.stopReferral(t.scope, { contact_id: c1.id, mode: 'stop' });
  assert.deepEqual(await pay(t, doc1, 401, 10000), [], 'a stopped referral earns nothing new');
  await aff.stopReferral(t.scope, { contact_id: c1.id, mode: 'resume' });
  const made = await pay(t, doc1, 402, 10000);
  assert.equal(made.length, 1, 'resumed, the next payment pays again');
  const c2 = await referred(t, camp.id, a.id, 'ra2@example.com');
  const moved = await aff.moveAllReferrals(t.scope, { from_affiliate_id: a.id, to_affiliate_id: other.id });
  assert.equal(moved.moved, 2);
  assert.deepEqual(moved.skipped, []);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_aff_referrals WHERE affiliate_id=?', [other.id]), 2);
  await aff.stopReferral(t.scope, { contact_id: c2.id, mode: 'remove' });
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_aff_referrals WHERE contact_id=?', [c2.id]), 0);
});

test('D-A5-080 move options: customers follow only when ticked; the terms email is queued through the guarded path', async () => {
  const t = await tenant('moveopt@example.com');
  const { camp, a } = await affSetup(t);
  const camp2 = await aff.saveCampaign(t.scope, { name: 'Premium', event: 'sale', commission_kind: 'percent', percent: 15, recurring: 1, cookie_days: 30, net_days: 0, landing_url: 'https://example.com/prem' });
  const c1 = await referred(t, camp.id, a.id, 'mo1@example.com');
  on('affiliateMoveOptions');
  const r1 = await aff.moveEnrollment(t.scope, { affiliate_id: a.id, from_campaign_id: camp.id, to_campaign_id: camp2.id, move_customers: '1', email_affiliate: '1' });
  assert.equal(Number(r1.customers_moved), 1);
  assert.ok(['drafted', 'skipped'].includes(r1.emailed), `the terms email went through the guarded path, got: ${r1.emailed}`);
  let ref = await one('SELECT campaign_id FROM crm_aff_referrals WHERE contact_id=?', [c1.id]);
  assert.equal(Number(ref.campaign_id), Number(camp2.id), 'ticked: the customer follows to the new campaign');
  const r2 = await aff.moveEnrollment(t.scope, { affiliate_id: a.id, from_campaign_id: camp2.id, to_campaign_id: camp.id });
  assert.equal(Number(r2.customers_moved), 0);
  ref = await one('SELECT campaign_id FROM crm_aff_referrals WHERE contact_id=?', [c1.id]);
  assert.equal(Number(ref.campaign_id), Number(camp2.id), 'not ticked: the customer stays with the campaign they were referred into');
});

test('D-A5-077 outside site: the lead endpoint credits the link affiliate; the script names the endpoint', async () => {
  const t = await tenant('outside@example.com');
  const { camp, a } = await affSetup(t);
  const link = await aff.createLink(t.scope, { affiliate_id: a.id, campaign_id: camp.id });
  await assert.rejects(() => aff.outsideLead({ code: link.code, campaign_id: camp.id, email: 'lead@example.com', name: 'Lead' }), /not turned on/);
  on('affiliateOutsideSite');
  const r = await aff.outsideLead({ code: link.code, campaign_id: camp.id, email: 'lead@example.com', name: 'Lead' });
  assert.deepEqual(r, { ok: true, referred: true });
  const ref = await one('SELECT source, affiliate_id FROM crm_aff_referrals WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId]);
  assert.equal(ref.source, 'outside');
  assert.equal(Number(ref.affiliate_id), Number(a.id));
  const again = await aff.outsideLead({ code: link.code, campaign_id: camp.id, email: 'lead@example.com', name: 'Lead' });
  assert.equal(again.referred, false, 'the same person is not referred twice');
  const script = aff.outsideScriptFor(t.scope, camp.id);
  assert.match(script, /\/affiliate\/lead/);
  assert.match(script, /rh_aff_/);
  assert.match(script, new RegExp(`CAMPAIGN = ${camp.id}\\b`));
});

test('D-A5-078 tax forms: a required tax form holds the payout until it is on file', async () => {
  const t = await tenant('taxform@example.com');
  const { camp, a } = await affSetup(t);
  on('affiliateTaxForms');
  await aff.saveSettings(t.scope, { payout_methods: [], require_tax_form: '1' });
  assert.equal((await aff.getSettings(t.scope)).require_tax_form, 1);
  const c1 = await referred(t, camp.id, a.id, 'tf1@example.com');
  const doc = await invoice(t, c1.id, [{ product_id: null, total: 10000 }]);
  const made = await pay(t, doc, 501, 10000);
  await aff.decideCommissions(t.scope, { commission_ids: made, status: 'approved' });
  await assert.rejects(() => aff.recordPayout(t.scope, { affiliate_id: a.id, commission_ids: made, method: 'check' }), /tax form/);
  const affRow = await one('SELECT * FROM crm_affiliates WHERE id=?', [a.id]);
  await aff.recordTaxForm(affRow, { filename: 'w9.pdf', storageKey: 'files/w9.pdf' });
  const got = await aff.taxFormOf(t.scope, a.id);
  assert.equal(got.tax_form_name, 'w9.pdf');
  const payout = await aff.recordPayout(t.scope, { affiliate_id: a.id, commission_ids: made, method: 'check' });
  assert.equal(payout.amount_cents, 1000);
  const row = await one('SELECT status FROM crm_aff_commissions WHERE id=?', [made[0]]);
  assert.equal(row.status, 'paid');
});

test('D-A5-083 campaign media: staff add banners, affiliates read them back, delete removes', async () => {
  const t = await tenant('media@example.com');
  const { camp } = await affSetup(t);
  await assert.rejects(() => aff.saveCampaignMedia(t.scope, { campaign_id: camp.id, title: 'Banner', url: 'https://cdn.example.com/b.png' }), /not turned on/);
  on('affiliateMedia');
  const m = await aff.saveCampaignMedia(t.scope, { campaign_id: camp.id, title: 'Banner', url: 'https://cdn.example.com/b.png' });
  const list = await aff.listCampaignMedia(t.scope, camp.id);
  assert.equal(list.length, 1);
  assert.equal(list[0].title, 'Banner');
  await aff.deleteCampaignMedia(t.scope, m.id);
  assert.equal((await aff.listCampaignMedia(t.scope, camp.id)).length, 0);
});

test('D-A5-079 booking utm: a public booking carrying the affiliate utm credits the affiliate', async () => {
  const t = await tenant('bookutm@example.com');
  const { camp, a } = await affSetup(t);
  const link = await aff.createLink(t.scope, { affiliate_id: a.id, campaign_id: camp.id });
  const everyDay = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, start: 540, end: 1020 }));
  const created = await calMod.createCalendar(t.scope, { name: 'Roof check', duration_minutes: 30, lead_minutes: 0, slot_interval_minutes: 30, availability: everyDay, active: 1, timezone: 'America/New_York' });
  const calRow = await one('SELECT * FROM crm_calendars WHERE id=?', [created.id]);
  const d = new Date(); d.setUTCDate(d.getUTCDate() + 3);
  while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1);
  const slots = await calMod.availability(calRow, d.toISOString().slice(0, 10));
  assert.ok(slots.items?.length, 'calendar has a bookable slot');
  const utm = { utm_source: 'affiliate', utm_medium: link.code, utm_campaign: '', utm_content: '', utm_term: '' };
  const b1 = await calMod.bookPublic(calRow, { name: 'No Credit', email: 'nocredit@example.com', phone: '8595550300', start_at: slots.items[0].start_at, request_key: crypto.randomUUID(), utm });
  const appt1 = await one('SELECT contact_id FROM crm_appointments WHERE id=?', [b1.id]);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_aff_referrals WHERE contact_id=?', [appt1.contact_id]), 0, 'flag off: the booking carries no credit');
  on('affiliateBookingUtm');
  const b2 = await calMod.bookPublic(calRow, { name: 'Credited', email: 'credited@example.com', phone: '8595550301', start_at: slots.items[1].start_at, request_key: crypto.randomUUID(), utm });
  const appt2 = await one('SELECT contact_id FROM crm_appointments WHERE id=?', [b2.id]);
  const ref = await one('SELECT affiliate_id FROM crm_aff_referrals WHERE contact_id=?', [appt2.contact_id]);
  assert.ok(ref, 'the referred booking made a referral');
  assert.equal(Number(ref.affiliate_id), Number(a.id));
});
